import { type Db, schema } from "@brownie/db";
import { claudeProjectDirName } from "@brownie/harness";
import { runnerLabel } from "@brownie/shared";
import { mentionOf } from "@brownie/shared/mentions";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { parseDocument } from "yaml";
import { MovePendingError } from "../agents/errors.ts";
import { workspaceOwner } from "../agents/workspace-owner.ts";
import type { BrowserManager } from "../browser/manager.ts";
import { type AclSync, orgChangeJobs } from "../drive/acl-sync.ts";
import { type DriveClient, isOutsideFolder } from "../drive/client.ts";
import { agentFolder, claudeConfigFolder } from "../drive/layout.ts";
import type { AgentTokens } from "../mcp/tokens.ts";
import { type AgentRecord, agentRecords } from "../principals/principal-store.ts";
import { SYSTEM } from "../principals/viewer.ts";
import type { WorkspaceHosts } from "../runtime/workspace-host.ts";
import type { KeyedMutex } from "../workspace/lock.ts";
import type { RunnerRegistry } from "./registry.ts";
import type { Runner } from "./types.ts";

const { agents, principals } = schema;

type Log = {
  info(o: object, msg: string): void;
  warn(o: object, msg: string): void;
  error(o: object, msg: string): void;
};

export type MoveDeps = {
  /** The runner the workload lives on (`workload_runner_id`); undefined when this server has no such runner live. */
  from: Runner | undefined;
  to: Runner;
  drive: DriveClient;
  db: Db;
  acl: Pick<AclSync, "attempt">;
  tokens: Pick<AgentTokens, "revokeAgent">;
  /** Whether a runner is ready now (the registry's status); its Connection's state when absent. */
  ready?: (r: Runner) => boolean;
  /** Writes a spawned agent's agent.yaml `runner` (it runs on its spawner's runner, runners spec §5.3). */
  setRunner?: (child: AgentRecord, runner: string) => Promise<void>;
  /**
   * Stops a running spawned agent's process through its own runtime, recorded as stopped for the move (no crash), with
   * the runner it moves to and its spawner's mention (`by`). Resolves false when none ran there; the move then stops
   * it on the runner.
   */
  stopForMove?: (agentId: string, move: { runner: string; by: string }) => Promise<boolean>;
  /**
   * The built-in browsers: an agent's (and each session's) is closed and removed, then its profile deleted, before its
   * workload is removed.
   */
  browsers?: Pick<BrowserManager, "remove" | "deleteProfile">;
  log?: Log;
};

/**
 * Moves an agent's workload from one runner to another (runners spec §6.6). The caller holds the workspace lock and no
 * process of the workspace runs. Then:
 * 1. a ready `from` stops each live spawned agent's processes (a running one is stopped through its runtime, as a
 *    stop for the move, not waited for), then the workload; an unreachable one only forgets it (no more token writes);
 * 2. Claude's transcript folders follow the cwd: `projects/<enc(old cwd)>` → `projects/<enc(new cwd)>` in the owner's
 *    and every session's config folder, through the drive API (it is reachable even when `from` isn't), with a token for
 *    the agent's folder; a folder that token refuses is logged and left;
 * 3. the browsers of the agent and its sessions are closed and removed, and on a ready `from` their profile volumes
 *    deleted (a Host agent's sign-ins included); a ready `from` removes the workload; a `"user"` home (This machine
 *    (Host)) is the host user's own, and nothing of it is deleted;
 * 4. the drive generation is bumped and `to` recorded as the runner of record, and the listener tokens of the agent and
 *    its sessions are revoked; then every ACL naming the agent is rewritten under the new subject (its folder, its
 *    reports' folders, Everyone's and its projects' folders, the skills, its ChatGPT account), so a drive token of the
 *    old workload matches no entry. A list the drive refuses is retried (`AclSync`) and stops nothing here: the next
 *    start wouldn't repeat the move, since `to` is already recorded;
 * 5. each live spawned agent of the agent (or of its sessions) moves the same way, in the same operation, and only then
 *    its agent.yaml names `to`. One that fails here is logged and stops no other: it stays on `from`, by its config
 *    too (when only that write failed, it has moved and its start is refused), and its tokens are revoked. One
 *    on a third runner (an earlier move left it behind) isn't touched, and is logged. For one already on `to`, only
 *    its transcript folders are renamed (step 2), as that move may have renamed them, and only a failure is logged. A
 *    spawned agent whose process can't be stopped (step 1) still fails the whole move, before anything is recorded.
 * An unreachable `from` skips steps 1 and 3: its reconcile removes the old workload when it is back (spec §6.5).
 * The caller's start then runs on `to`.
 */
export async function moveWorkload(
  d: MoveDeps,
  agent: AgentRecord,
  sessions: { id: string; ref: string }[],
): Promise<void> {
  const ready = d.from && (d.ready ? d.ready(d.from) : d.from.connection.state.state === "ready");
  const workload = { ownerId: agent.id, ownerRef: agent.ref };
  const spawned = await liveSpawnedOf(d.db, agent.id);
  // An earlier move may have left a spawned agent behind on another runner: this one has nothing of it to move.
  const elsewhere = (c: AgentRecord) =>
    d.from && c.workloadRunnerId !== d.from.id ? c.workloadRunnerId : null;
  if (d.from && ready) {
    // A running spawned agent is stopped, not waited for (spec §6.6), before anything of the move is renamed: each of
    // its processes leaves its workspace, so the last one out stops it (a workload stop alone leaves a live one). A
    // running one stops through its runtime, which records the exit as the move's; a stop under it would be a crash.
    for (const child of spawned) {
      if (elsewhere(child)) continue;
      // Its spawner: the agent, or one of its sessions (a session spawns on its owner's runner).
      const spawner =
        child.reportsTo === agent.id ? agent : sessions.find((s) => s.id === child.reportsTo);
      const move = { runner: d.to.name, by: mentionOf(spawner?.ref ?? agent.ref) };
      for (const id of [child.id, ...(await sessionsOf(d.db, child.id)).map((s) => s.id)])
        if (!(await d.stopForMove?.(id, move)))
          await d.from.isolation.stop({ ownerId: child.id, ownerRef: child.ref }, id);
    }
    await d.from.isolation.stop(workload);
  } else d.from?.isolation.forget?.(workload);
  if (d.from) await moveTranscripts(d, d.from, agent, sessions);
  else d.log?.warn({ agent: agent.id }, "moving a workload whose runner isn't live here");
  // The browsers hold the home and downloads volumes (Docker), and a running one would outlive its agent's move.
  const browserIds = [agent.id, ...sessions.map((s) => s.id)];
  // On the runner left (the agent's config may already name `to`): its browsers carry its runner label, and only its
  // own are removed. A `from` not live here is left to its reconcile.
  const on = d.from?.isolation.browser ? { runner: d.from.isolation.browser } : {};
  for (const id of browserIds)
    await d.browsers?.remove(id, "ended", on).catch((err: unknown) =>
      // The workload's remove takes a browser container that still holds its volumes.
      d.log?.warn({ err, agent: id }, "closing the browser of a moving agent failed"),
    );
  // The profiles go too, the sign-ins with them (spec §11): a profile is never shared with the next runner's browser,
  // which may run as another uid on the same Docker. Docker's remove would delete them with the home; Host's deletes
  // nothing of its home, so this is the one place a Host agent's profile goes on a move. Never throws (logged).
  if (d.from && ready) for (const id of browserIds) await d.browsers?.deleteProfile(id, on);
  if (d.from && ready && d.from.isolation.capabilities.home !== "user")
    await d.from.isolation.remove(workload);
  await d.db
    .update(agents)
    .set({ driveGeneration: sql`${agents.driveGeneration} + 1`, workloadRunnerId: d.to.id })
    .where(eq(agents.id, agent.id));
  // Before any list: nothing here waits for the drive.
  d.tokens.revokeAgent(agent.id);
  for (const s of sessions) d.tokens.revokeAgent(s.id);
  await d.acl.attempt(orgChangeJobs(agent.id, { reports: true, shared: true }));
  d.log?.info(
    { agent: agent.id, from: d.from?.name, to: d.to.name, ready: Boolean(ready) },
    "moved a workload",
  );
  const leftBehind = (child: AgentRecord, on: string) =>
    `@${child.handle} couldn't move with its spawner: it keeps its config and generation on ${on}, and can't start until its spawner, now on ${d.to.name}, is back there or spawns it again`;
  for (const child of spawned) {
    const about = { agent: child.id, handle: child.handle, spawnerRunner: d.to.name };
    const other = elsewhere(child);
    if (d.from && other === d.to.id) {
      // Its earlier move may have failed after its transcript folders were renamed.
      try {
        await moveTranscripts(d, d.from, child, await sessionsOf(d.db, child.id));
      } catch (err) {
        d.log?.error(
          { err, ...about, runner: d.to.name },
          `@${child.handle} is on the right runner, ${d.to.name}, but its conversation couldn't be brought back`,
        );
      }
      continue;
    }
    if (other) {
      // Only its id is known here.
      d.log?.error({ ...about, runner: other }, leftBehind(child, `runner ${other}`));
      continue;
    }
    const old = d.from?.name ?? "its old runner";
    let childSessions: { id: string; ref: string }[] = [];
    let moved = false;
    try {
      childSessions = await sessionsOf(d.db, child.id);
      await moveWorkload(d, child, childSessions);
      moved = true;
      await d.setRunner?.(child, d.to.name);
    } catch (err) {
      // Even when `from` can't be reached: its process may still run there.
      for (const { id } of [child, ...childSessions]) d.tokens.revokeAgent(id);
      d.log?.error(
        { err, ...about, runner: moved ? d.to.name : d.from?.name },
        moved
          ? `@${child.handle} moved from ${old} to ${d.to.name} with its spawner, but its agent.yaml couldn't be changed to name ${d.to.name}, so its start is refused`
          : leftBehind(child, old),
      );
    }
  }
}

/**
 * Claude's transcript folders of an owner and its sessions, renamed from the cwd on `from` to the one on `to`, with a
 * token for the owner's folder. A folder that token refuses is logged and left.
 */
async function moveTranscripts(
  d: Pick<MoveDeps, "drive" | "to" | "log">,
  from: Runner,
  owner: { id: string; ref: string },
  sessions: { ref: string }[],
): Promise<void> {
  const oldCwd = from.isolation.paths(owner.ref).cwd;
  const newCwd = d.to.isolation.paths(owner.ref).cwd;
  if (oldCwd === newCwd) return;
  const own = d.drive.within([agentFolder(owner.ref)]);
  for (const session of [undefined, ...sessions.map((s) => s.ref)]) {
    const projects = `${claudeConfigFolder(owner.ref, session)}/projects`;
    try {
      await moveFolder(
        own,
        `${projects}/${claudeProjectDirName(oldCwd)}`,
        `${projects}/${claudeProjectDirName(newCwd)}`,
      );
    } catch (err) {
      if (!isOutsideFolder(err)) throw err;
      d.log?.warn({ err, agent: owner.id }, "a conversation folder wasn't moved");
    }
  }
}

/**
 * A folder renamed on the drive. A missing source is nothing to move; an existing target (a start on the new cwd
 * already wrote there) gets the source's entries it doesn't have yet, and what is left of the source stays.
 */
async function moveFolder(drive: DriveClient, from: string, to: string): Promise<void> {
  if (!(await drive.stat(from))) return;
  if (!(await drive.stat(to))) return drive.move(from, to);
  for (const e of await drive.list(from))
    if (!(await drive.stat(`${to}/${e.name}`))) await drive.move(e.path, `${to}/${e.name}`);
}

/** The owner's sessions that aren't deleted: each has its own config folder in the owner's folder. */
export async function sessionsOf(
  db: Pick<Db, "select">,
  ownerId: string,
): Promise<{ id: string; ref: string }[]> {
  return db
    .select({ id: agents.id, ref: principals.ref })
    .from(agents)
    .innerJoin(principals, eq(principals.id, agents.id))
    .where(and(eq(agents.reportsTo, ownerId), eq(agents.kind, "session"), isNull(agents.deletedAt)))
    .orderBy(asc(principals.ref));
}

/** The live spawned agents of the agent and of its sessions (a session spawns on its owner's runner). */
async function liveSpawnedOf(db: Db, agentId: string): Promise<AgentRecord[]> {
  return agentRecords(
    db,
    SYSTEM,
    and(
      or(
        eq(agents.reportsTo, agentId),
        inArray(
          agents.reportsTo,
          db
            .select({ id: agents.id })
            .from(agents)
            .where(and(eq(agents.reportsTo, agentId), eq(agents.kind, "session"))),
        ),
      ),
      eq(agents.kind, "ephemeral"),
      isNull(agents.terminatedAt),
      isNull(agents.archivedAt),
    ),
  ).orderBy(asc(agents.id));
}

/** The config reads and writes a move needs: the agent.yaml documents, by ref. */
export type MoveConfigs = {
  runnerOf(ref: string): Promise<string | undefined>;
  read(ref: string): Promise<{ "agent.yaml": { content: string | null; hash: string | null } }>;
  write(
    ref: string,
    changes: { "agent.yaml": { content: string; baseHash: string | null } },
  ): Promise<unknown>;
};

/** A spawned agent's agent.yaml `runner` set to its spawner's new runner, under the child's own lock. */
export function runnerWriter(
  configs: MoveConfigs,
  lock: KeyedMutex,
): (child: AgentRecord, runner: string) => Promise<void> {
  return (child, runner) =>
    lock.run(child.ref, async () => {
      const yaml = (await configs.read(child.ref))["agent.yaml"];
      if (yaml.content === null) return;
      const doc = parseDocument(yaml.content);
      if (doc.get("runner") === runner) return;
      doc.set("runner", runner);
      await configs.write(child.ref, {
        "agent.yaml": { content: doc.toString({ lineWidth: 0 }), baseHash: yaml.hash },
      });
    });
}

/**
 * The move a start runs first (runners spec §6.6: a runner change is a restart that moves). Under the workspace lock:
 * when the owner's agent.yaml names a runner other than its runner of record, the workload moves there. Nothing moves
 * when no runner is recorded yet (the first `ensure` records it), when the named runner isn't live (the start fails on
 * it), or for a spawned agent (it moves with its spawner). Another live process of the workspace refuses the start.
 */
export function createMoveOnStart(d: {
  db: Db;
  runners: Pick<RunnerRegistry, "get" | "byId" | "status">;
  lock: KeyedMutex;
  hosts?: Pick<WorkspaceHosts, "othersLive">;
  configs: MoveConfigs;
  drive: DriveClient;
  acl: MoveDeps["acl"];
  tokens: MoveDeps["tokens"];
  browsers?: MoveDeps["browsers"];
  stopForMove?: MoveDeps["stopForMove"];
  /** Wakes a spawned agent the move stopped (its runtime's `wakeAfterMove`); never awaited by the move. */
  wakeAfterMove?: (agentId: string) => Promise<void>;
  log?: Log;
}): (agent: AgentRecord) => Promise<void> {
  return async (agent) => {
    // The spawned agents (and their sessions) the move stopped while they ran: once it is done, or failed, each wakes
    // as after a Restart, so its cut turn's nudge is delivered (runners spec §6.6).
    const stopped: string[] = [];
    const stop = d.stopForMove;
    const stopForMove: MoveDeps["stopForMove"] =
      stop &&
      (async (id, move) => {
        const ran = await stop(id, move);
        if (ran) stopped.push(id);
        return ran;
      });
    try {
      await moveUnderLock(agent, stopForMove);
    } finally {
      // Outside the workspace lock, not awaited: a spawned agent's start is its own, in its own workspace.
      for (const id of stopped)
        d.wakeAfterMove?.(id).catch((err: unknown) =>
          d.log?.warn({ err, agent: id }, "waking a spawned agent after its spawner's move failed"),
        );
    }
  };

  async function moveUnderLock(agent: AgentRecord, stopForMove: MoveDeps["stopForMove"]) {
    if (agent.kind === "ephemeral") return;
    const ownerId = workspaceOwner(agent);
    const [owner] = await agentRecords(d.db, SYSTEM, eq(agents.id, ownerId));
    if (!owner) return;
    await d.lock.run(owner.ref, async () => {
      const [row] = await d.db
        .select({ workloadRunnerId: agents.workloadRunnerId })
        .from(agents)
        .where(eq(agents.id, ownerId));
      const recorded = row?.workloadRunnerId;
      const name = await d.configs.runnerOf(owner.ref);
      const to = name === undefined ? undefined : d.runners.get(name);
      if (!recorded || !to || to.id === recorded) return;
      const from = d.runners.byId(recorded);
      if (d.hosts?.othersLive(ownerId, agent.id))
        throw new MovePendingError(runnerLabel(to.name), from ? runnerLabel(from.name) : null);
      await moveWorkload(
        {
          from,
          to,
          drive: d.drive,
          db: d.db,
          acl: d.acl,
          tokens: d.tokens,
          ready: (r) => d.runners.status(r.name).state === "ready",
          setRunner: runnerWriter(d.configs, d.lock),
          ...(d.browsers ? { browsers: d.browsers } : {}),
          ...(stopForMove ? { stopForMove } : {}),
          ...(d.log ? { log: d.log } : {}),
        },
        owner,
        await sessionsOf(d.db, ownerId),
      );
    });
  }
}
