import path from "node:path";
import { type Db, schema } from "@brownie/db";
import {
  checkForkedSession,
  claudeProjectDirName,
  cutClaudeSession,
  type ForkCheck,
  type ForkFrom,
  lastCompletedTurn,
} from "@brownie/harness";
import { BRIEF_MAX, type HarnessId, type SessionFrom } from "@brownie/shared";
import { mentionOf } from "@brownie/shared/mentions";
import { and, eq, inArray, max } from "drizzle-orm";
import { type AgentRuntime, FORK_LOST, type RuntimeLog } from "../agents/agent-runtime.ts";
import type { ConfigResolver } from "../agents/config-resolver.ts";
import { RecoveryRefusedError } from "../agents/errors.ts";
import type { EventStore, PendingRow } from "../agents/event-store.ts";
import type { AgentRuntimes } from "../agents/runtimes.ts";
import { ownerRef } from "../agents/workspace-owner.ts";
import type { OrgActions } from "../chief-of-staff/org-actions.ts";
import type { DriveClient } from "../drive/client.ts";
import { DriveFs } from "../drive/drive-fs.ts";
import { agentFolder } from "../drive/layout.ts";
import { ApiError } from "../errors.ts";
import type { HarnessRegistry } from "../harnesses/types.ts";
import type { SessionStarter } from "../messaging/peer-body.ts";
import type { Router, Sender } from "../messaging/router.ts";
import type { PublishPrincipal } from "../principals/principal-events.ts";
import {
  type AgentRecord,
  createPrincipal,
  type Principal,
  principalById,
} from "../principals/principal-store.ts";
import { resolveText } from "../principals/principal-text.ts";
import { type Viewer, viewerOfAgent } from "../principals/viewer.ts";
import { KeyedMutex } from "../workspace/lock.ts";
import { firstMessagesOf } from "./first-message.ts";
import { claimSessionHandle, type SessionHandleFailure, sessionDisplayName } from "./handle.ts";

/**
 * Spec §7.7 (Q91): a forked context at least this long (tokens, at the cut) is compacted around the brief first. Half
 * the model's context window when it is over 200k (the session file names it, `ForkFrom.contextWindow`), else 100k.
 */
export const compactThreshold = (window?: number): number =>
  window !== undefined && window > 200_000 ? Math.floor(window / 2) : 100_000;

/** Spec §7: a From-main start before main finished a turn. */
export const noCompletedTurn = (handle: string) =>
  `@${handle} can start sessions from main once it finishes a turn.`;
/** Spec §7: the cut of main's conversation failed (the person's sheet offers Start empty; the tool names `from: "empty"`). */
export const FORK_FAILED = "Couldn't start from main.";
/** `handle` is the agent whose session is forked; unknown only when the parent row itself is gone. */
export const anchorMissing = (handle?: string) =>
  `Couldn't find ${handle ? `@${handle}` : "the parent"}'s last completed turn.`;
const COPY_FAILED = "Couldn't copy the parent's session for the session; check the server log.";
const SHUTTING_DOWN = "Brownie is shutting down; start the session after it restarts.";

/** Who asked for the session: the agent calling `start_session` (main or one of its sessions), or the human of the request. */
export type Starter = Pick<Principal, "id" | "kind">;

export type StartSession = {
  /** The agent (main): the workspace owner, which the session reports to and whose conversation it may fork. */
  agent: AgentRecord;
  starter: Starter;
  /** `main`: a fork of main's current conversation; `empty`: a fresh one in the same workspace and memory. */
  from: SessionFrom;
  name?: string;
  /** Delivered as the starter's message and starts the session; with none, nothing is delivered and nothing starts. */
  firstMessage?: string;
  /** The `start_session` tool call, for the first message's link back to it. */
  callId?: string | null;
};

/** A cut of main's session: the fork to take, or why it can't be cut. */
/** M1: the kept snapshot serves only a lost fork or a failed copy, or a session that isn't errored; one that carried the parent's turn is cut again. */
const keepsSnapshot = (session: AgentRecord): boolean =>
  session.errorKind !== "fork_failed" ||
  session.lastError === FORK_LOST ||
  session.lastError === COPY_FAILED;

type Cut = { ok: true; from: ForkFrom } | { ok: false; reason: string };

/** What the locked part leaves for the start: the session, and its fork (none for an Empty session). */
type Prepared = {
  session: AgentRecord;
  peers: PendingRow[];
  fork: ForkFrom | undefined;
};

const refuse = (status: number, code: string, message: string, extra?: Record<string, unknown>) =>
  new ApiError(status, code, message, extra);
const unavailable = (message: string) => refuse(409, "sessions_unavailable", message);

/**
 * Where a workspace's sessions keep their files (runners spec §7.7): the owner's drive folder, read and written through
 * a `DriveFs`, holds every process's config folder. Claude keys its transcripts by the workspace's cwd on its runner
 * (`projects/<encoded cwd>`), which `cwdOf` gives for the workspace owner.
 */
export type SessionFiles = {
  drive: DriveClient;
  harnesses: HarnessRegistry;
  /** The workspace's cwd on its runner (`RunnerIsolation.paths`); undefined when its runner isn't known. */
  cwdOf(owner: AgentRecord): Promise<string | undefined>;
};

/** One workspace's files on the drive: its `DriveFs`, a process's config folder in it, and Claude's project folder. */
export type WorkspaceFiles = {
  fs: DriveFs;
  /** A process's config folder (Claude's config dir, Codex's home), relative to the owner's folder. */
  configOf(ref: string, owner: boolean): string;
  /** `projects/<encoded cwd>`: where Claude keeps a conversation of this workspace, in any of its config folders. */
  project: string;
};

/** The files of the workspace `owner` owns, with `harness`'s config folders. Throws when its runner isn't known. */
export async function workspaceFiles(
  d: SessionFiles,
  owner: AgentRecord,
  harness: HarnessId,
): Promise<WorkspaceFiles> {
  const cwd = await d.cwdOf(owner);
  if (cwd === undefined) throw new Error(`@${owner.handle}'s runner isn't known`);
  const root = agentFolder(owner.ref);
  const adapter = d.harnesses.get(harness);
  return {
    fs: new DriveFs(d.drive, root),
    configOf: (ref, isOwner) => path.posix.relative(root, adapter.processDir(root, ref, isOwner)),
    project: path.posix.join("projects", claudeProjectDirName(cwd)),
  };
}

/**
 * `SessionService.start` (B2 §7.3): checks, the row, the snapshot of the source session at its last completed turn,
 * the session's files, the parent's passive note and the action rows, all inside the owner's workspace lock; then, in
 * the background, the fork start, an optional compaction around the brief, and the brief as the first message.
 */
export class SessionService {
  /** One Restart's fork check, re-fork and brief resend at a time per session, so two at once send the brief once. */
  private readonly restarts = new KeyedMutex();

  constructor(
    private readonly d: {
      db: Db;
      store: EventStore;
      workspace: { lock: { run<T>(key: string, fn: () => Promise<T>): Promise<T> } };
      harnesses: HarnessRegistry;
      resolver: Pick<ConfigResolver, "harnessOf">;
      runtimes: Pick<AgentRuntimes, "startedOf" | "load" | "byId">;
      router: Pick<Router, "persistPeerEvents" | "handOffRows" | "send">;
      actions: Pick<OrgActions, "chatRows">;
      drive: DriveClient;
      /** The workspace's cwd on its runner, which Claude's transcript folders are keyed by. */
      cwdOf(owner: AgentRecord): Promise<string | undefined>;
      log: RuntimeLog;
      publishPrincipal: PublishPrincipal;
      closing(): boolean;
    },
  ) {}

  /**
   * Starts a session. Returns once the snapshot is written (the tool's answer), with `started`: the background start,
   * which never rejects (a failure errors the session like any start). A refusal throws an `ApiError` with the spec §10
   * code and creates nothing: a From-main cut that fails is 422 `fork_failed` and leaves no session.
   */
  async start(i: StartSession): Promise<{ session: AgentRecord; started: Promise<void> }> {
    if (this.d.closing()) throw refuse(503, "shutting_down", SHUTTING_DOWN);
    const lockRef = await ownerRef(this.d.db, i.agent);
    const prepared = await this.d.workspace.lock.run(lockRef, () => this.locked(i));
    const { session } = prepared;
    // M2: the runtime holds the fork before anything can reach the session, so a message that comes once it is
    // published never finds it with no fork to take.
    const rt = await this.armFork(prepared);
    // The session exists from here: a failure to publish it is logged, never a reason to drop its first message.
    await this.d
      .publishPrincipal(session.id)
      .catch((err: unknown) =>
        this.d.log.error({ err, agent: session.handle }, "publishing a session failed"),
      );
    this.d.router.handOffRows(prepared.peers);
    await this.recordAction(i, session);
    const started = this.launch(i, prepared, rt).catch((err: unknown) =>
      this.d.log.error({ err, agent: session.handle }, "starting a session failed"),
    );
    return { session, started };
  }

  /**
   * The session's runtime with its fork set (`forkOnStart`; an Empty session has none). Undefined (logged) when the
   * runtime can't be loaded: the first message still queues, and a From-main session's first start refuses with
   * `FORK_LOST` until a Restart forks it again.
   */
  private async armFork(p: Prepared): Promise<AgentRuntime | undefined> {
    const rt = await this.d.runtimes.load(p.session.id).catch((err: unknown) => {
      this.d.log.error({ err, agent: p.session.handle }, "loading a session's runtime failed");
      return undefined;
    });
    if (rt && p.fork) rt.forkOnStart(p.fork);
    return rt;
  }

  private async locked(i: StartSession): Promise<Prepared> {
    const { db, store } = this.d;
    const parent = await store.agentByIdSystem(i.agent.id);
    if (!parent) throw refuse(404, "agent_not_found", "That agent no longer exists.");
    // §7.1: a live persistent agent that isn't a Chief of Staff. The source is always the agent (main).
    if (parent.archivedAt || parent.terminatedAt)
      throw unavailable(`@${parent.handle} has ended, so it can't have sessions.`);
    if (parent.chiefOfStaff || parent.kind !== "persistent")
      throw unavailable(`@${parent.handle} can't have sessions.`);
    const harness = await this.d.resolver.harnessOf(parent, this.d.runtimes.startedOf(parent.id));
    if (!harness) throw unavailable(`@${parent.handle}'s configuration can't be read.`);
    if (!this.d.harnesses.get(harness).harnessCapabilities.sessions)
      throw unavailable(`@${parent.handle} can't have sessions.`);
    // Review Focus 2: From main with no closed turn at all is a refusal and makes no row. A closed turn without an
    // anchor (one recorded before anchors, or not a clean end) is a failed cut, below. An Empty start needs no turn.
    if (i.from === "main") {
      const [closed] = await db
        .select({ at: max(schema.turns.endedAt) })
        .from(schema.turns)
        .where(eq(schema.turns.agentId, parent.id));
      if (!closed?.at) throw refuse(409, "no_completed_turn", noCompletedTurn(parent.handle));
      // Antigravity forks at a turn's last message (spec §9): closed turns that recorded none are nothing to fork
      // from yet either, never a fork at an undefined message (Review Focus 5).
      if (harness === "antigravity" && !(await store.lastForkCut(parent.id)))
        throw refuse(409, "no_completed_turn", noCompletedTurn(parent.handle));
    }
    await this.checkedFirstMessage(i);
    const named = await claimSessionHandle(parent.handle, i.name, (handle) =>
      this.insert(parent, handle, i.name, i.starter, i.from),
    );
    if (!named.ok) throw handleRefusal(named);
    const session = named.claimed;
    let fork: ForkFrom | undefined;
    try {
      if (i.from === "main") {
        const cut = await this.snapshot(parent, session, harness);
        if (!cut.ok) {
          this.d.log.warn({ agent: session.handle, reason: cut.reason }, "a session's fork failed");
          throw refuse(422, "fork_failed", FORK_FAILED);
        }
        fork = cut.from;
      } else await this.linkMemory(parent, session, harness);
    } catch (err) {
      // Nothing of a refused start stays: no row, no principal, no files.
      await this.discard(parent, session, harness);
      if (err instanceof ApiError) throw err;
      this.d.log.error({ err, agent: session.handle }, "preparing a session's files failed");
      if (i.from === "main") throw refuse(422, "fork_failed", FORK_FAILED);
      throw err;
    }
    // Step 5: the parent alone hears of it, passively (Q67): the session exists.
    const startedBy = await this.starterForNote(i, parent);
    const peers = await db.transaction((tx) =>
      this.d.router.persistPeerEvents(
        tx,
        session.id,
        { kind: "session_started", startedBy },
        { managerId: null, peerIds: [] },
      ),
    );
    return { session, peers, fork };
  }

  /** A refused start's leftovers: the session's row and principal, and its config folder on the drive. */
  private async discard(parent: AgentRecord, session: AgentRecord, harness: HarnessId) {
    await this.d.db
      .transaction(async (tx) => {
        await tx.delete(schema.agents).where(eq(schema.agents.id, session.id));
        await tx.delete(schema.principals).where(eq(schema.principals.id, session.id));
      })
      .catch((err: unknown) =>
        this.d.log.error({ err, agent: session.handle }, "removing a refused session failed"),
      );
    const root = agentFolder(parent.ref);
    const folder = this.d.harnesses.get(harness).processDir(root, session.ref, false);
    await new DriveFs(this.d.drive, root)
      .removeTree(path.posix.relative(root, folder))
      .catch((err: unknown) =>
        this.d.log.warn(
          { err, agent: session.handle },
          "removing a refused session's files failed",
        ),
      );
  }

  /**
   * Q90: before a Restart of a session with no session and no fork to take (where a failed fork leaves it; one with a
   * session resumes it, D62), fork again: from its kept snapshot, else cut again at the parent's current last completed
   * turn. A fork that still fails keeps the session errored (`fork_failed`, with the reason) and refuses the Restart (409
   * `fork_failed`). A fork taken sends the brief again when the first one isn't still waiting (D59). Else: no-op.
   * The check, the re-fork and the resend are one step per session: a second Restart at the same time finds the fork
   * already taken and sends nothing.
   */
  forkBeforeRestart(
    agentId: string,
    rt: Pick<AgentRuntime, "needsFork" | "takenOver" | "forkFailed" | "refork">,
  ): Promise<void> {
    return this.restarts.run(agentId, async () => {
      const session = await this.d.store.agentByIdSystem(agentId);
      if (session?.kind !== "session" || session.archivedAt || session.terminatedAt) return;
      // Only a From-main session has a fork to take again; an Empty one starts fresh.
      if (session.startedFrom !== "main") return;
      if (rt.takenOver() || !rt.needsFork(session.sessionId)) return; // the Restart refuses or resumes by itself
      const fork = await this.refork(session);
      if (!fork.ok) {
        await rt.forkFailed(fork.reason);
        throw new RecoveryRefusedError("fork_failed", fork.reason);
      }
      await rt.refork(fork.from);
      await this.resendBrief(session);
    });
  }

  /**
   * A From-main session's start that finds no pending fork (it lived in memory only, a server restart before the first
   * start): the fork from its kept snapshot, as `refork` takes it. Undefined where there is none (no file, Codex, or a
   * snapshot that carried the parent's turn): the start then fails `FORK_LOST`.
   */
  async keptFork(agentId: string): Promise<ForkFrom | undefined> {
    const session = await this.d.store.agentByIdSystem(agentId);
    if (session?.kind !== "session" || !session.reportsTo || !keepsSnapshot(session))
      return undefined;
    const parent = await this.d.store.agentByIdSystem(session.reportsTo);
    if (!parent) return undefined;
    const harness = await this.d.resolver.harnessOf(parent, this.d.runtimes.startedOf(parent.id));
    if (!harness) return undefined;
    const lockRef = await ownerRef(this.d.db, parent);
    const kept = await this.d.workspace.lock
      .run(lockRef, () => this.keptSnapshot(parent, session, harness))
      .catch((err: unknown) => {
        this.d.log.error(
          { err, agent: session.handle },
          "reading a session's kept snapshot failed",
        );
        return undefined;
      });
    return kept?.ok ? kept.from : undefined;
  }

  /**
   * Q90's new fork, inside the owner's workspace lock: the kept snapshot, or a new cut of the parent's session. M1: the
   * kept snapshot only when the fork was lost (`FORK_LOST`) or its copy failed, or the session isn't errored; a fork that
   * carried the parent's turn (or any other failure) cuts again.
   */
  private async refork(session: AgentRecord): Promise<Cut> {
    const keep = keepsSnapshot(session);
    const parent = session.reportsTo
      ? await this.d.store.agentByIdSystem(session.reportsTo)
      : undefined;
    if (!parent) return { ok: false, reason: anchorMissing() };
    const harness = await this.d.resolver.harnessOf(parent, this.d.runtimes.startedOf(parent.id));
    if (!harness) return { ok: false, reason: COPY_FAILED };
    const lockRef = await ownerRef(this.d.db, parent);
    return this.d.workspace.lock
      .run(lockRef, async () => {
        const kept = keep ? await this.keptSnapshot(parent, session, harness) : undefined;
        return kept ?? (await this.snapshot(parent, session, harness));
      })
      .catch((err: unknown) => {
        this.d.log.error({ err, agent: session.handle }, "forking a session again failed");
        return { ok: false as const, reason: COPY_FAILED };
      });
  }

  /**
   * The snapshot a session's first fork wrote (Claude: `<session cfg>/projects/<encoded>/<session id>.jsonl`), as a fork:
   * its clean point is the anchor. Its source isn't known again, so the fork check compares with the parent's file.
   * Undefined when there is none, or for Codex, whose copied rollout is re-cut from the parent instead (its rollout dir
   * also holds the fork's own thread, so the copy isn't told apart by name).
   */
  private async keptSnapshot(
    parent: AgentRecord,
    session: AgentRecord,
    harness: HarnessId,
  ): Promise<Cut | undefined> {
    if (harness !== "claude") return undefined;
    const w = await workspaceFiles(this.d, parent, harness);
    const text = await w.fs.readText(
      path.posix.join(w.configOf(session.ref, false), w.project, `${session.id}.jsonl`),
    );
    if (!text) return undefined;
    // The snapshot ends at the clean point it was cut at, so cutting it again finds that same point.
    const cut = cutClaudeSession(text);
    if ("error" in cut) return undefined;
    return { ok: true, from: { snapshotId: session.id, ...sizeOf(cut), anchor: cut.anchor } };
  }

  /**
   * Spec §7.5 step 5 (D49): the runtime's one read, after a fork's first turn, of the session's own harness session file. Codex
   * is never checked: `thread/fork` at `lastTurnId` writes the new thread from that turn, so nothing after it is carried.
   */
  async checkFork(i: {
    agent: AgentRecord;
    harness: HarnessId;
    sessionId: string;
    anchor: string;
    sourceId?: string;
  }): Promise<ForkCheck> {
    if (i.harness !== "claude") return "clean";
    const parent = i.agent.reportsTo
      ? await this.d.store.agentByIdSystem(i.agent.reportsTo)
      : undefined;
    if (!parent) return "unverifiable";
    const w = await workspaceFiles(this.d, parent, i.harness);
    const text = await w.fs.readText(
      path.posix.join(w.configOf(i.agent.ref, false), w.project, `${i.sessionId}.jsonl`),
    );
    if (text === undefined) return "unverifiable";
    // D61: the source's own session file, read once, for the uuids it wrote after the anchor.
    const source = await this.sourceFile(parent, w, i.sourceId);
    const sourceText = source ? await w.fs.readText(source) : undefined;
    if (sourceText === undefined)
      this.d.log.warn(
        { agent: i.agent.handle },
        "a session's source session wasn't found to check",
      );
    return checkForkedSession(text, i.anchor, i.sessionId, sourceText);
  }

  /**
   * The current session file of the fork's source: the agent the fork was cut from (the parent, or one of its sessions
   * for a sibling), else the parent. Undefined when it has no session, or is no longer the parent or one of its reports.
   * Found by the agent, never by a recorded turn: a cut's anchor (a compaction's summary) needn't be any turn's.
   */
  private async sourceFile(
    parent: AgentRecord,
    w: WorkspaceFiles,
    sourceId: string | undefined,
  ): Promise<string | undefined> {
    const source =
      sourceId && sourceId !== parent.id ? await this.d.store.agentByIdSystem(sourceId) : parent;
    if (!source?.sessionId || !(source.id === parent.id || source.reportsTo === parent.id))
      return undefined;
    const dir = w.configOf(source.ref, source.id === parent.id);
    return path.posix.join(dir, w.project, `${source.sessionId}.jsonl`);
  }

  /**
   * The first message: optional for a person (a blank one is none), required for an agent; at most 20,000 characters,
   * its mentions resolved as the starter sees them (an unknown ref refuses). Returns the text to deliver, if any.
   */
  private async checkedFirstMessage(i: StartSession): Promise<string | undefined> {
    const text = i.firstMessage;
    if (!text?.trim()) {
      if (i.starter.kind === "agent") throw refuse(400, "validation_error", "Write a brief.");
      return undefined;
    }
    if (text.length > BRIEF_MAX)
      throw refuse(400, "validation_error", `A brief can be at most ${BRIEF_MAX} characters.`);
    const viewer: Viewer =
      i.starter.kind === "human"
        ? { kind: "human", userId: i.starter.id }
        : await viewerOfAgent(this.d.db, i.starter.id);
    await resolveText(this.d.db, text, i.starter.kind, viewer);
    return text;
  }

  /** Step 2: the session's principal and row; a handle another principal holds throws `HandleTakenError` (retried). */
  private async insert(
    parent: AgentRecord,
    handle: string,
    name: string | undefined,
    starter: Starter,
    from: SessionFrom,
  ): Promise<AgentRecord> {
    const sessionName = name?.trim() ? name.trim() : null;
    const at = new Date();
    const id = await this.d.db.transaction(async (tx) => {
      // Lock order (§5.7), as a spawn locks its spawner: the parent's row `FOR NO KEY UPDATE` first. The session's FK
      // takes only `FOR KEY SHARE`, which an archive's lock doesn't wait on, so without this an archive committing after
      // the check in `locked` would leave a live session under an archived parent. Under the lock the parent is either
      // archived (refused here) or its archive waits and then sees this session among its live reports.
      const [p] = await tx
        .select({ archivedAt: schema.agents.archivedAt, terminatedAt: schema.agents.terminatedAt })
        .from(schema.agents)
        .where(eq(schema.agents.id, parent.id))
        .for("no key update");
      if (!p || p.archivedAt || p.terminatedAt)
        throw unavailable(`@${parent.handle} has ended, so it can't have sessions.`);
      const principal = await createPrincipal(tx, "agent", handle);
      await tx.insert(schema.agents).values({
        id: principal.id,
        displayName: sessionDisplayName(parent.displayName, sessionName, handle),
        description: "",
        kind: "session",
        reportsTo: parent.id,
        sessionName,
        startedBy: starter.id,
        startedFrom: from,
        lastActivityAt: at,
        createdAt: at,
      });
      return principal.id;
    });
    const row = await this.d.store.agentByIdSystem(id);
    if (!row) throw new Error(`the session ${handle} wasn't stored`);
    return row;
  }

  /**
   * Steps 3–5: read main's current session file once, cut it at its last clean point found in that file (never by a
   * recorded turn id: a manual compact's turn records none, so a recorded id falls before the compaction), and write
   * the session's copy and memory link. The source is always main, never the caller's session. A file with no clean
   * point fails the fork loudly (Review Focus 1).
   */
  private async snapshot(
    source: AgentRecord,
    session: AgentRecord,
    harness: HarnessId,
  ): Promise<Cut> {
    const missing = { ok: false as const, reason: anchorMissing(source.handle) };
    if (!source.sessionId) return missing;
    // Antigravity (spec §9): agy's files are off-limits, so the cut is Brownie's own record of main's last turn, and
    // `session/fork` copies the session itself: nothing to write.
    if (harness === "antigravity") {
      const cut = await this.d.store.lastForkCut(source.id);
      if (!cut) return missing;
      return {
        ok: true,
        from: { sessionId: source.sessionId, messageId: cut.cutId, ...sizeOf(cut) },
      };
    }
    const { fs, configOf, project } = await workspaceFiles(this.d, source, harness);
    const sourceDir = configOf(source.ref, true);
    const sessionDir = configOf(session.ref, false);
    if (harness === "codex") {
      const sessions = path.posix.join(sourceDir, "sessions");
      const found = await findRollout(fs, sessions, source.sessionId);
      if (!found) return missing;
      const text = await fs.readText(path.posix.join(sessions, found));
      if (text === undefined) return missing;
      const last = lastCompletedTurn(text);
      if (!last) return missing;
      await fs.writeText(path.posix.join(sessionDir, "sessions", found), text);
      return {
        ok: true,
        from: { threadId: source.sessionId, lastTurnId: last.turnId, ...sizeOf(last) },
      };
    }
    const text = await fs.readText(
      path.posix.join(sourceDir, project, `${source.sessionId}.jsonl`),
    );
    if (text === undefined) return missing;
    const cut = cutClaudeSession(text);
    if ("error" in cut) {
      this.d.log.warn(
        { agent: session.handle, error: cut.error },
        "a session's source had no clean point",
      );
      return missing;
    }
    // Named by the session, so a Restart finds it (Q90); kept until the session is deleted.
    const snapshotId = session.id;
    const sessionProject = path.posix.join(sessionDir, project);
    await fs.writeText(path.posix.join(sessionProject, `${snapshotId}.jsonl`), cut.lines);
    // The session's sidecar folder (subagents' transcripts), when it has one: a server-side copy per file.
    await fs.copyTree(
      path.posix.join(sourceDir, project, source.sessionId),
      path.posix.join(sessionProject, snapshotId),
    );
    await this.linkMemory(source, session, harness);
    return {
      ok: true,
      from: { snapshotId, ...sizeOf(cut), anchor: cut.anchor, sourceId: source.id },
    };
  }

  private linkMemory(parent: AgentRecord, session: AgentRecord, harness: HarnessId) {
    return linkSessionMemory(this.d, parent, session, harness);
  }

  /** The parent's note names a human starter by name, a session by mention; the parent itself goes unnamed. */
  private async starterForNote(i: StartSession, parent: AgentRecord): Promise<SessionStarter> {
    if (i.starter.kind === "human")
      return { kind: "human", name: await this.humanName(i.starter.id) };
    if (i.starter.id === parent.id) return { kind: "parent" };
    const p = await principalById(this.d.db, i.starter.id);
    return p ? { kind: "session", mention: mentionOf(p.ref) } : { kind: "parent" };
  }

  private async humanName(userId: string): Promise<string> {
    const [u] = await this.d.db
      .select({ name: schema.users.name })
      .from(schema.users)
      .where(eq(schema.users.id, userId));
    return u?.name || "a person";
  }

  /** The human that started `agentId` (its `started_by`, when that is a person), if any. */
  private async humanStarterOf(agentId: string): Promise<string | undefined> {
    const [r] = await this.d.db
      .select({ id: schema.users.id })
      .from(schema.agents)
      .innerJoin(schema.users, eq(schema.users.id, schema.agents.startedBy))
      .where(eq(schema.agents.id, agentId));
    return r?.id;
  }

  /**
   * The `session_started` row in the parent's Chat (spec §10, Q79): with the human who started it; when the parent
   * started it, with every human whose message it received in its current loop; when a session started a sibling, with
   * that session's own human starter. Nobody else, and no fallback.
   */
  private async recordAction(i: StartSession, session: AgentRecord): Promise<void> {
    try {
      let humans: string[] = [];
      if (i.starter.kind === "human") humans = [i.starter.id];
      else if (i.starter.id === i.agent.id) {
        const since = this.d.runtimes.byId(i.agent.id)?.loopStartedAt();
        humans = since ? await this.d.store.humanSendersSince(i.agent.id, since) : [];
      } else {
        const human = await this.humanStarterOf(i.starter.id);
        humans = human ? [human] : [];
      }
      if (!humans.length) return;
      await this.d.actions.chatRows(
        { id: i.agent.id, ref: i.agent.ref },
        humans,
        { verb: "session_started", subjectKind: "agent", subject: session.ref },
        i.starter.kind === "human"
          ? { actor: { kind: "human", name: await this.humanName(i.starter.id) } }
          : {
              actor: { kind: "agent" },
              turnOf: i.starter.id === i.agent.id ? i.agent.id : undefined,
            },
      );
    } catch (err) {
      this.d.log.error({ err, agent: session.handle }, "recording a session's start failed");
    }
  }

  /**
   * B3 §8.1: the `session_ended` row in the parent's Chat (spec §10, Q79), with no duplicates: the human who ended it;
   * the human who started it (`started_by`); and when the parent ended it, every human whose message the parent
   * received in its current loop. Nobody else, and no fallback. `by` null is Brownie (the idle end). Never throws.
   */
  recordEnded(
    sessionAgentId: string,
    parentId: string,
    ender: { kind: "human" | "agent"; id: string } | null,
  ): Promise<void> {
    return this.recordLifecycle("session_ended", sessionAgentId, parentId, ender);
  }

  /** B3 §8.2: the `session_restored` row, to the same audience as `session_ended` (Q79). Never throws. */
  recordRestored(
    sessionAgentId: string,
    parentId: string,
    restorer: { kind: "human" | "agent"; id: string },
  ): Promise<void> {
    return this.recordLifecycle("session_restored", sessionAgentId, parentId, restorer);
  }

  private async recordLifecycle(
    verb: "session_ended" | "session_restored",
    sessionAgentId: string,
    parentId: string,
    ender: { kind: "human" | "agent"; id: string } | null,
  ): Promise<void> {
    try {
      // A Chief of Staff acts for its owner: its end is the owner's, as the summary reads it (endedHow "human").
      const [chief] =
        ender?.kind === "agent"
          ? await this.d.db
              .select({ owner: schema.agents.reportsTo })
              .from(schema.agents)
              .where(and(eq(schema.agents.id, ender.id), eq(schema.agents.chiefOfStaff, true)))
          : [];
      const by = chief?.owner ? { kind: "human" as const, id: chief.owner } : ender;
      const humans: string[] = [];
      if (by?.kind === "human") humans.push(by.id);
      const starter = await this.humanStarterOf(sessionAgentId);
      if (starter) humans.push(starter);
      const parentActed = by?.kind === "agent" && by.id === parentId;
      if (parentActed) {
        const since = this.d.runtimes.byId(parentId)?.loopStartedAt();
        if (since) humans.push(...(await this.d.store.humanSendersSince(parentId, since)));
      }
      if (!humans.length) return;
      const [parent, session] = await Promise.all([
        principalById(this.d.db, parentId),
        principalById(this.d.db, sessionAgentId),
      ]);
      if (!parent || !session) return;
      await this.d.actions.chatRows(
        { id: parentId, ref: parent.ref },
        humans,
        { verb, subjectKind: "agent", subject: session.ref },
        by === null
          ? { actor: { kind: "system" } }
          : by.kind === "human"
            ? { actor: { kind: "human", name: await this.humanName(by.id) } }
            : { actor: { kind: "agent" }, turnOf: parentActed ? parentId : undefined },
      );
    } catch (err) {
      this.d.log.error(
        { err, agent: sessionAgentId, verb },
        "recording a session's end or restore failed",
      );
    }
  }

  /**
   * Step 7, after the lock and `armFork`: with a first message, a compaction around it when the context is large
   * (§7.7), then the message from the starter (a human's lands in their Chat, Q7). With none, nothing is delivered and
   * nothing starts: the session waits until someone writes to it (spec §4.1).
   */
  private async launch(i: StartSession, p: Prepared, rt: AgentRuntime | undefined): Promise<void> {
    const text = i.firstMessage?.trim() ? i.firstMessage : undefined;
    if (text === undefined) return;
    if (rt && p.fork && p.fork.contextTokens >= compactThreshold(p.fork.contextWindow)) {
      const [self, parent] = await Promise.all([
        this.d.store.agentMention(p.session.id),
        this.d.store.agentMention(i.agent.id),
      ]);
      const brief = text.trim();
      const end = /[.!?]$/.test(brief) ? "" : ".";
      await rt
        .compact({
          focus: `Keep what this new topic needs and drop the rest. You are now ${self}, an agent session of ${parent}, for this topic: ${brief}${end}`,
          by: await this.d.store.principalMention(i.starter.id),
        })
        // A start that fails here errors the session itself; the message still goes, for the retry.
        .catch((err: unknown) =>
          this.d.log.info({ err, agent: p.session.handle }, "a session's compaction wasn't queued"),
        );
    }
    await this.sendFirstMessage(i, p.session, text);
  }

  /** The first message as a message from the starter: a human's lands in their Chat (Q7). A refusal is logged. */
  private async sendFirstMessage(i: StartSession, session: AgentRecord, text: string) {
    const from: Sender =
      i.starter.kind === "human"
        ? {
            userId: i.starter.id,
            handle: (await principalById(this.d.db, i.starter.id))?.handle ?? "",
          }
        : { agentId: i.starter.id, callId: i.callId ?? null };
    const sent = await this.d.router.send(from, [mentionOf(session.ref)], text, false);
    for (const r of sent.results) {
      if (r.status === "refused") {
        this.d.log.error(
          { agent: session.handle, reason: r.reason },
          "a session's first message was refused",
        );
      }
    }
  }

  /**
   * D59: a re-fork's new session hasn't seen the first message (it went to the dropped one), so it goes again, once, as
   * a message from its original sender (a human's lands in their Chat). Not when that message is still waiting: the
   * start delivers it. A session with no first message gets nothing.
   */
  private async resendBrief(session: AgentRecord): Promise<void> {
    const first = (await firstMessagesOf(this.d.db, [session.id])).get(session.id);
    if (!first) {
      this.d.log.info(
        { agent: session.handle },
        "a re-forked session has no first message to send",
      );
      return;
    }
    const m = schema.messages;
    const [waiting] = await this.d.db
      .select({ id: m.id })
      .from(m)
      .where(
        and(
          eq(m.toId, session.id),
          eq(m.kind, "message"),
          eq(m.fromId, first.fromId),
          eq(m.body, first.body),
          inArray(m.state, ["pending", "loop_held"]),
        ),
      )
      .limit(1);
    if (waiting) return;
    const from = await principalById(this.d.db, first.fromId);
    if (!from) return;
    const sender: Sender =
      from.kind === "human"
        ? { userId: from.id, handle: from.handle }
        : { agentId: from.id, callId: null };
    const sent = await this.d.router.send(sender, [mentionOf(session.ref)], first.body, false);
    for (const r of sent.results)
      if (r.status === "refused")
        this.d.log.error(
          { agent: session.handle, reason: r.reason },
          "a session's first message wasn't sent again",
        );
  }
}

/** The refusal for a name over the limit: 422 `name_too_long` with the limit. */
function handleRefusal(f: SessionHandleFailure): ApiError {
  return refuse(422, "name_too_long", f.message, { limit: f.limit });
}

/**
 * Shared memory (Q1, Claude only: Brownie runs Codex with its memories feature off, `--disable memories`, so there is
 * no folder to share): the session's memory folder is a server link to the owner's, which is created if missing (a
 * link's target must exist). The mount shows it as a link relative to its folder, so it holds on every runner.
 */
export async function linkSessionMemory(
  d: SessionFiles,
  parent: AgentRecord,
  session: AgentRecord,
  harness: HarnessId,
): Promise<void> {
  if (harness !== "claude") return;
  const { fs, configOf, project } = await workspaceFiles(d, parent, harness);
  const ownerMemory = path.posix.join(configOf(parent.ref, true), project, "memory");
  await fs.mkdirOff(ownerMemory);
  await fs.link(
    path.posix.join(configOf(session.ref, false), project, "memory"),
    fs.abs(ownerMemory),
  );
}

/** A cut's context size, and the model's window when the session file names it (Q91). */
const sizeOf = (c: { contextTokens: number; contextWindow?: number }) => ({
  contextTokens: c.contextTokens,
  ...(c.contextWindow !== undefined ? { contextWindow: c.contextWindow } : {}),
});

/**
 * `<sessions>/<Y>/<M>/<D>/rollout-*-<threadId>.jsonl` (Codex's fixed layout), relative to `sessions` (itself relative
 * to the `DriveFs` root), listed through the drive; undefined when there is none. I1: the agent can write these
 * folders, so each level must be a real folder; a link (at `sessions` or any level) is never followed or listed.
 */
export async function findRollout(
  fs: DriveFs,
  sessions: string,
  threadId: string,
): Promise<string | undefined> {
  const list = (rel: string) => fs.list(path.posix.join(sessions, rel)).catch(() => []);
  let level = [""];
  for (let depth = 0; depth < 3; depth++) {
    const next: string[] = [];
    // A listed entry is its own kind: a link is never a folder here.
    for (const dir of level)
      for (const e of await list(dir))
        if (e.kind === "dir") next.push(path.posix.join(dir, e.name));
    level = next;
  }
  for (const dir of level)
    for (const e of await list(dir))
      if (
        e.kind === "file" &&
        e.name.startsWith("rollout-") &&
        e.name.endsWith(`-${threadId}.jsonl`)
      )
        return path.posix.join(dir, e.name);
  return undefined;
}
