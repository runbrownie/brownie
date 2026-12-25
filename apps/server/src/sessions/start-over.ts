import path from "node:path";
import { type Db, schema } from "@brownie/db";
import type { HarnessId, SessionEvent } from "@brownie/shared";
import { and, eq, lt, sql } from "drizzle-orm";
import type { RuntimeLog } from "../agents/agent-runtime.ts";
import type { ConfigResolver } from "../agents/config-resolver.ts";
import type { EventStore } from "../agents/event-store.ts";
import type { AgentRuntimes } from "../agents/runtimes.ts";
import { ownerRef } from "../agents/workspace-owner.ts";
import { type AgentRecord, createPrincipal } from "../principals/principal-store.ts";
import { claimSessionHandle, sessionDisplayName } from "./handle.ts";
import {
  findRollout,
  linkSessionMemory,
  type SessionFiles,
  workspaceFiles,
} from "./session-service.ts";

export type StartOverDeps = SessionFiles & {
  db: Db;
  store: Pick<EventStore, "append" | "agentByIdSystem">;
  workspace: { lock: { run<T>(key: string, fn: () => Promise<T>): Promise<T> } };
  resolver: Pick<ConfigResolver, "harnessOf">;
  runtimes: Pick<AgentRuntimes, "startedOf">;
  log: RuntimeLog;
};

/**
 * Spec §6.2 steps 1 and 2: main's broken conversation becomes an ended session of its own (the "ex-main"), kept whole.
 * Runs inside the runtime's API job, after main's process has exited. Returns the ex-main's row and main's `session_reset` marker (for the caller to publish).
 *
 * Step 1 is one transaction: the ex-main's principal and row first, then main's `session_reset` marker (its seq is the
 * boundary), then main's earlier events and all its turns re-keyed to the ex-main, and main's `session_id` cleared. A
 * failure leaves main exactly as it was. Step 2, after the commit and inside the owner's workspace lock, moves the
 * harness file on the drive through a `DriveFs` (one server-side, atomic move each); a failure is logged and left,
 * never moved back.
 */
export async function moveToEndedSession(
  d: StartOverDeps,
  main: AgentRecord,
  by: { id: string; mention: string },
  opts: { skipFile?: boolean } = {},
): Promise<{ ex: AgentRecord; marker: SessionEvent }> {
  const claimed = await claimSessionHandle(main.handle, undefined, (handle) =>
    insertEndedSession(d, main, by, handle),
  );
  // No name was given, so the only failure `claimSessionHandle` knows can't happen.
  if (!claimed.ok) throw new Error(claimed.message);
  const { ex, sessionId, marker } = claimed.claimed;
  if (opts.skipFile)
    d.log.warn({ agent: main.handle }, "start over: the process didn't exit; its file stays");
  else await moveHarnessFile(d, main, ex, sessionId);
  return { ex, marker };
}

/** Step 1, in one transaction; a handle another principal holds throws `HandleTakenError` (the caller retries). */
async function insertEndedSession(
  d: StartOverDeps,
  main: AgentRecord,
  by: { id: string; mention: string },
  handle: string,
): Promise<{ ex: AgentRecord; sessionId: string | null; marker: SessionEvent }> {
  const made = await d.db.transaction(async (tx) => {
    const [cur] = await tx
      .select({
        sessionId: schema.agents.sessionId,
        lastError: schema.agents.lastError,
        errorKind: schema.agents.errorKind,
        displayName: schema.agents.displayName,
      })
      .from(schema.agents)
      .where(eq(schema.agents.id, main.id))
      .for("update");
    if (!cur) throw new Error(`the agent ${main.handle} no longer exists`);
    const principal = await createPrincipal(tx, "agent", handle);
    // `now()` is the database's clock, the one `messages.created_at` uses: these two bound the Chat windows. Both are
    // the transaction's one instant, so the row reads as "was main" (`was_main_until = archived_at`).
    await tx.insert(schema.agents).values({
      id: principal.id,
      displayName: sessionDisplayName(cur.displayName, null, handle),
      description: "",
      kind: "session",
      reportsTo: main.id,
      sessionName: null,
      startedBy: null,
      startedFrom: null,
      wasMainUntil: sql`now()`,
      archivedAt: sql`now()`,
      archivedBy: by.id,
      sessionId: cur.sessionId,
      lastError: cur.lastError,
      errorKind: cur.errorKind,
    });
    const marker = await d.store.append(
      main.id,
      null,
      { type: "session_reset", by: by.mention, endedSession: principal.ref },
      tx,
    );
    await tx
      .update(schema.sessionEvents)
      .set({ agentId: principal.id })
      .where(
        and(eq(schema.sessionEvents.agentId, main.id), lt(schema.sessionEvents.seq, marker.seq)),
      );
    // Every turn: main's process has exited, so none is open.
    await tx
      .update(schema.turns)
      .set({ agentId: principal.id })
      .where(eq(schema.turns.agentId, main.id));
    await tx.update(schema.agents).set({ sessionId: null }).where(eq(schema.agents.id, main.id));
    return { id: principal.id, sessionId: cur.sessionId, marker };
  });
  const ex = await d.store.agentByIdSystem(made.id);
  if (!ex) throw new Error(`the ended session ${handle} wasn't stored`);
  return { ex, sessionId: made.sessionId, marker: made.marker };
}

/** Step 2: a failure is logged and left (the ex-main's Restore then fails honestly). */
async function moveHarnessFile(
  d: StartOverDeps,
  main: AgentRecord,
  ex: AgentRecord,
  sessionId: string | null,
): Promise<void> {
  if (!sessionId) return;
  try {
    const harness = await d.resolver.harnessOf(main, d.runtimes.startedOf(main.id));
    if (!harness) {
      d.log.warn({ agent: main.handle }, "start over: main's harness is unknown; its file stays");
      return;
    }
    const lockRef = await ownerRef(d.db, main);
    await d.workspace.lock.run(lockRef, async () => {
      const moved = await moveFiles(d, main, ex, harness, sessionId);
      if (!moved)
        d.log.warn({ agent: main.handle, ended: ex.handle }, "start over: no session file to move");
      await linkSessionMemory(d, main, ex, harness);
    });
  } catch (err) {
    d.log.warn(
      { err, agent: main.handle, ended: ex.handle },
      "start over: moving the session file failed",
    );
  }
}

/**
 * Claude: `<cfg>/projects/<enc>/<sid>.jsonl` and `<sid>/`; Codex: the rollout; Antigravity: nothing. False when there
 * was no file.
 */
async function moveFiles(
  d: StartOverDeps,
  main: AgentRecord,
  ex: AgentRecord,
  harness: HarnessId,
  sessionId: string,
): Promise<boolean> {
  // agy's conversation store is its own undocumented files: Start over moves nothing; an ex-main restore starts a
  // new agy session.
  if (harness === "antigravity") return false;
  const { fs, configOf, project } = await workspaceFiles(d, main, harness);
  const from = configOf(main.ref, true);
  const to = configOf(ex.ref, false);
  if (harness === "codex") {
    const found = await findRollout(fs, path.posix.join(from, "sessions"), sessionId);
    if (!found) return false;
    return fs.move(
      path.posix.join(from, "sessions", found),
      path.posix.join(to, "sessions", found),
    );
  }
  const move = async (name: string, what: string) => {
    try {
      return await fs.move(
        path.posix.join(from, project, name),
        path.posix.join(to, project, name),
      );
    } catch (err) {
      d.log.warn(
        { err, agent: main.handle, ended: ex.handle },
        `start over: moving ${what} failed`,
      );
      return false;
    }
  };
  const file = await move(`${sessionId}.jsonl`, "the session file");
  // The sidecar (subagents' transcripts), when there is one.
  await move(sessionId, "the session's sidecar");
  return file;
}
