import type { Db } from "@brownie/db";
import { scanMentions } from "@brownie/shared/mentions";
import { type RuntimeLog, stopFailedMessage } from "../agents/agent-runtime.ts";
import type { EventStore } from "../agents/event-store.ts";
import { notices } from "../agents/notices.ts";
import type { AgentRuntimes } from "../agents/runtimes.ts";
import { workspaceOwner } from "../agents/workspace-owner.ts";
import { type Forward, factFor } from "../messaging/forwarder.ts";
import type { AgentRecord } from "../principals/principal-store.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { reconcileRunner } from "../runners/reconcile.ts";
import type { RunnerRegistry } from "../runners/registry.ts";
import type { Runner } from "../runners/types.ts";
import type { HandoffService } from "../viewports/handoffs.ts";
import type { Supervisor } from "./supervisor.ts";

export interface ReconcileDeps {
  store: Pick<
    EventStore,
    | "listAgents"
    | "closeDanglingTurns"
    | "append"
    | "failCutShortAttempts"
    | "createNotice"
    | "clearRuntimeJournals"
    | "pausedCredentials"
    | "bootWakes"
    | "setErrored"
    | "rejectPendingToTerminated"
    | "clearStaleWriteMarks"
    | "terminatedWithoutEvent"
    | "principalMention"
    | "openTakeovers"
    | "viewportSinceTakeover"
    | "principalNameByRef"
    | "closeTakeoverAtBoot"
  >;
  /**
   * The live runners: step 1 reaps a journal through the isolation of the runner it recorded (every runner when none),
   * step 2 lists each runner's workloads and stops or removes them through its isolation.
   */
  runners: Pick<RunnerRegistry, "all" | "byId">;
  /** The database `reconcileRunner` reads the agents' runners from, and this server's id (team settings). */
  db: Pick<Db, "select" | "update">;
  serverId: () => Promise<string>;
  supervisor: Pick<Supervisor, "pause">;
  runtimes: Pick<AgentRuntimes, "load" | "recordedRunner">;
  /** Viewport spec §5.7, §6: a takeover closed at boot resolves its open handoff request. */
  handoffs?: Pick<HandoffService, "resolveOpen" | "openRequests">;
  /**
   * Browser spec §4.6: the browser containers' boot reconcile, after the takeovers closed (so an open request is the
   * truth) and before any wake (so it never closes a browser a waking agent just started). Never throws.
   */
  browsers?: () => Promise<void>;
  /**
   * S6 §9.1: the Router's `forward`. Rows are persisted here; their hand-off to a manager waits for `bootDone()`, which
   * runs once this function has returned.
   */
  forward: (f: Forward) => Promise<void>;
  log: RuntimeLog;
}

/** The error of an agent whose attempt the server's stop cut short (spec §5.7 step 4), unless it already had one. */
export const ATTEMPT_CUT_SHORT = "Brownie restarted during a recovery attempt.";

const hasProcess = (j: AgentRecord["runtimeJournal"]) =>
  Boolean(j?.proc) || Boolean(j?.descendants?.length);

/**
 * Boot reconciliation (spec §5.7), in `buildApp` after the migrations and before the server listens, before any runtime
 * is constructed. Nothing from the previous run is left running, interrupted work gets its notice, and the wake queue
 * is rebuilt from the database. Never two processes for one session: every leftover is reaped or stopped before any
 * wake is requested. A terminated agent (S7 §12) gets steps 1 and 2 only (its leftovers reaped and removed, silently)
 * and its missing `terminated` event; it is never noticed, forwarded, errored or woken.
 */
export async function reconcile(d: ReconcileDeps): Promise<void> {
  const rows = await d.store.listAgents(SYSTEM);

  // 1. Journaled leftovers (Host): the journaled Claude and its descendants, each signalled only while its start time
  // matches, through the isolation of the runner the journal recorded (every runner when none says, each idempotent).
  const killed = new Map<string, number>();
  // A reap that failed may have left a process running: its journal is kept (the next boot tries again) and the agent
  // isn't woken, so it never runs beside a leftover.
  const reapFailed = new Set<string>();
  const refs = new Map(rows.map((a) => [a.id, a.ref]));
  await Promise.all(
    rows
      .filter((a) => hasProcess(a.runtimeJournal))
      .map(async (a) => {
        const j = a.runtimeJournal;
        if (!j) return;
        const recorded = j.runnerId ? d.runners.byId(j.runnerId) : undefined;
        const ownerId = workspaceOwner(a);
        const owner = { ownerId, ownerRef: refs.get(ownerId) ?? a.ref };
        try {
          let n = 0;
          for (const r of recorded ? [recorded] : d.runners.all())
            n += (await r.isolation.stop(owner, a.id))?.killedProcesses ?? 0;
          killed.set(a.id, n);
        } catch (err) {
          reapFailed.add(a.id);
          d.log.error(
            { err, agent: a.handle },
            "reaping the previous run's processes failed; the agent isn't woken",
          );
        }
      }),
  );

  // 2. Workload leftovers (Docker: containers): our agents' running workloads are stopped (a Claude whose exec lost
  // its client keeps draining background work inside), a terminated agent's are removed, running or stopped;
  // workloads of agents this database doesn't know are left alone.
  const { stopped, unlisted } = rows.length
    ? await stopLeftoverWorkloads(d, rows)
    : { stopped: new Set<string>(), unlisted: new Set<string>() };

  // Viewport spec §5.7: a takeover lives in memory only, so one the previous run left open is handed back now. Ahead of
  // step 3, so a crash-window `terminated` event follows the hand-back as a live termination's does (§5.6).
  await closeOpenTakeovers(d, rows);

  // 3. Dangling state: open turns closed, then per affected agent `reconciled` and the lost work its journal recorded.
  const dangling = new Set(await d.store.closeDanglingTurns());
  // S7 §8 crash safety: a termination committed just before the server died has no `terminated` event yet. No runtime
  // exists at boot, so this direct append is the agent's only writer; the sweep's `ensureTerminatedEvent` then finds it.
  for (const a of await d.store.terminatedWithoutEvent()) {
    await d.store.append(a.id, null, { type: "terminated", by: a.by });
    // Its stop never ran, so a workload may be left. Its runner couldn't be listed: `stop_failed` keeps it a stuck
    // candidate and its workspace undeleted until a sweep has listed the workloads and removed any (§10.3). An
    // unknown runner (none recorded) may have been any that couldn't be listed.
    if (a.runnerId ? unlisted.has(a.runnerId) : unlisted.size > 0) await markStopFailed(d, a);
  }
  for (const a of rows) {
    if (a.terminatedAt) continue;
    const j = a.runtimeJournal;
    const lost = { tasks: j?.tasks ?? [], crons: j?.crons ?? [] };
    const anyLost = lost.tasks.length > 0 || lost.crons.length > 0;
    if (!hasProcess(j) && !stopped.has(a.id) && !dangling.has(a.id) && !anyLost) continue;
    await d.store.append(a.id, null, {
      type: "reconciled",
      killedProcesses: killed.get(a.id) ?? 0,
      stoppedContainer: stopped.has(a.id),
    });
    if (!anyLost) continue;
    await d.store.append(a.id, null, {
      type: "background_work_lost",
      reason: "server_restarted",
      ...lost,
    });
    await forward(d, a, "work_lost", {
      lost: {
        tasks: lost.tasks.map((t) => t.description || t.taskId),
        crons: lost.crons.map((c) => c.humanSchedule),
      },
    });
  }

  // 4. Attempts cut short: errored, not woken (a crash-looping server must not spend tokens on every boot).
  const cutShort = new Set(await d.store.failCutShortAttempts(ATTEMPT_CUT_SHORT));
  for (const a of rows)
    if (cutShort.has(a.id)) {
      d.log.info(
        { agent: a.handle },
        "an attempt was cut short by the restart; the agent is errored",
      );
      // Errored with no attempt pending (S6 §9.1), once per episode: a human retry cut short was inside an episode
      // already reported (`errored_reported`, set by the Router); a crash's automatic attempt or a boot_resume was not.
      if (!a.erroredReported)
        await forward(d, a, "errored", { text: a.lastError ?? ATTEMPT_CUT_SHORT });
    }

  // 5. Interrupted work (R2): the server-restarted notice, so the wake below resumes it (its single attempt). Task
  // 15b: a cut-off turn (a dangling turn row, or a journaled stop that cut one) gets the one `turn_cut_off` nudge
  // instead of the notice's cut-off part; one pending row per kind, so an exit that queued it already isn't doubled.
  // The nudge is queued for an errored or cut-short agent too: it isn't woken here, so the row waits for the human's
  // Restart and leads it (an attempt cut short mid-turn, or an errored exit whose own record failed).
  for (const a of rows) {
    if (a.archivedAt || a.terminatedAt) continue;
    const j = a.runtimeJournal;
    const tasks = j?.tasks ?? [];
    const cut = dangling.has(a.id) || Boolean(j?.turnWasOpen);
    const ambient = Boolean(j?.ambient);
    if (cut)
      await d.store.createNotice({
        toAgentId: a.id,
        notice: "turn_cut_off",
        body: notices.turnCutOff({ ambient }),
      });
    if (a.status === "errored" || cutShort.has(a.id)) continue;
    if (cut ? !tasks.length : !tasks.length && !ambient) continue;
    await d.store.createNotice({
      toAgentId: a.id,
      notice: "server_restarted",
      body: notices.serverRestarted({
        tasks: tasks.map((t) => t.description || t.taskId),
        cutOff: cut,
        ambient,
      }),
    });
  }

  // 7, ahead of 6: every journal was read and acted on. Cleared before any wake, so a process started below never
  // has its own fresh journal wiped.
  await d.store.clearRuntimeJournals([...reapFailed]);
  // S7 §8: a row that raced in during the crash window, after the termination rejected the rest, is rejected too.
  await d.store.rejectPendingToTerminated();
  // S9 §5: no runtime is loaded yet, so a pending row's write mark is stale; cleared so a firing can replace it again.
  await d.store.clearStaleWriteMarks();

  // Browser spec §4.6: every browser container closed, removed or (open request) kept, ahead of the wakes.
  await d
    .browsers?.()
    .catch((err: unknown) => d.log.error({ err }, "reconciling the browser containers failed"));

  // 6. Reset timers first (a wake on a paused credential must wait, not start a process that can't write its first
  // line); a window that already passed resets at once, creating the owed continue notices.
  for (const p of await d.store.pausedCredentials()) d.supervisor.pause(p.id, p.until, p.exact);
  // Then the wakes, by each agent's oldest pending item, one at a time so the queue keeps that order. Each runtime is
  // loaded first: the Supervisor only wakes a loaded runtime.
  for (const w of await d.store.bootWakes()) {
    if (reapFailed.has(w.id)) continue;
    try {
      const rt = await d.runtimes.load(w.id);
      await rt?.bootWake(w.resume ? "boot_resume" : "boot");
    } catch (err) {
      d.log.error({ err, agent: w.handle }, "boot wake failed");
    }
  }
  // Viewport spec §6 (D38): an agent with an open handoff request is loaded, so its pin and live `handoff` hold from boot
  // on; an ended one's request (its archive or termination cut short by the restart) resolves as `agent_ended`.
  await openHandoffs(d, rows, reapFailed);
}

/**
 * Viewport spec §5.7, one path for a crash and a graceful restart alike: each open takeover gets
 * `viewport_handback{reason: server_restart, by: @brownie}` and the hand-back notice (first in the queue, as
 * `toEnvelopes` orders it), which step 6's `bootWakes` then wakes the agent for; an errored agent's notice waits, as
 * at a live hand-back. The notice's skipped turns are the `viewport_turn_interrupted` rows since the takeover began
 * and its stopped tasks the row's `stoppedBackground` plus what an upgrade of it stopped (`viewportSinceTakeover`; the
 * runtime's lists were in memory). An archived or terminated agent (its archive or termination cut short by the
 * restart) gets `agent_ended`, with no notice (§5.6). A failure is logged and boot goes on: the takeover stays open in the log for the next boot, and
 * nothing holds the agent meanwhile.
 */
async function closeOpenTakeovers(d: ReconcileDeps, rows: AgentRecord[]): Promise<void> {
  const byId = new Map(rows.map((a) => [a.id, a]));
  const to = new Date();
  for (const o of await d.store.openTakeovers()) {
    const a = byId.get(o.agentId);
    if (!a) continue;
    const ended = Boolean(a.archivedAt || a.terminatedAt);
    const handback = {
      type: "viewport_handback" as const,
      by: "@brownie",
      driver: o.by,
      from: o.since.toISOString(),
      to: to.toISOString(),
      reason: ended ? ("agent_ended" as const) : ("server_restart" as const),
      ...(o.requestId ? { requestId: o.requestId } : {}),
    };
    try {
      if (ended) {
        await d.store.closeTakeoverAtBoot(a.id, handback);
        await d.handoffs?.resolveOpen(a.id, { by: "@brownie", resolution: "agent_ended" });
        continue;
      }
      const ref = scanMentions(o.by).tokens[0]?.ref;
      const driver = (ref && (await d.store.principalNameByRef(ref))) || o.by;
      const since = await d.store.viewportSinceTakeover(a.id, o.seq);
      await d.store.closeTakeoverAtBoot(
        a.id,
        handback,
        notices.viewportHandback({
          driver,
          reason: "server_restart",
          from: o.since,
          to,
          stopped: [...o.stoppedBackground, ...since.stopped],
          skipped: since.skipped,
        }),
      );
      // Spec §6.3: the hand-back resolves the open request, by Brownie.
      await d.handoffs?.resolveOpen(a.id, { by: "@brownie", resolution: "handed_back" });
    } catch (err) {
      d.log.error({ err, agent: a.handle }, "closing a takeover left open by the restart failed");
    }
  }
}

async function openHandoffs(
  d: ReconcileDeps,
  rows: AgentRecord[],
  skip: Set<string>,
): Promise<void> {
  if (!d.handoffs) return;
  const byId = new Map(rows.map((a) => [a.id, a]));
  let open: string[];
  try {
    open = await d.handoffs.openRequests();
  } catch (err) {
    d.log.error({ err }, "reading the open handoff requests failed");
    return;
  }
  for (const id of open) {
    const a = byId.get(id);
    if (!a || skip.has(id)) continue;
    try {
      if (a.archivedAt || a.terminatedAt)
        await d.handoffs.resolveOpen(id, { by: "@brownie", resolution: "agent_ended" });
      else await d.runtimes.load(id);
    } catch (err) {
      d.log.error({ err, agent: a.handle }, "loading an agent with an open handoff request failed");
    }
  }
}

/** A forwarding failure is logged: boot goes on, as for a failed wake (the fact is lost, the agent's state is not). */
async function forward(
  d: ReconcileDeps,
  a: AgentRecord,
  fact: "work_lost" | "errored",
  detail: Parameters<typeof factFor>[2],
): Promise<void> {
  if (a.archivedAt || a.terminatedAt) return;
  try {
    await d.forward({
      agentId: a.id,
      fact,
      body: factFor(fact, await d.store.principalMention(a.id), detail),
    });
  } catch (err) {
    // The fact is then not reported (for a cut-short attempt: its errored episode stays unreported); boot goes on.
    d.log.error({ err, agent: a.handle, fact }, "forwarding a fact to the manager failed");
  }
}

/**
 * S7 §8 step 5: a terminated agent whose leftovers boot couldn't clear; the sweep retries (§10.3). A failure to record
 * it is logged.
 */
async function markStopFailed(
  d: { store: Pick<ReconcileDeps["store"], "setErrored">; log: ReconcileDeps["log"] },
  a: { id: string; handle: string },
): Promise<void> {
  await d.store
    .setErrored(a.id, stopFailedMessage(undefined), "stop_failed")
    .catch((err: unknown) => d.log.error({ err, agent: a.handle }, "recording stop_failed failed"));
}

/**
 * Step 2, per runner (`reconcileRunner`, runners spec §10.3). A failed removal makes its agent `stop_failed`, so the
 * sweep's stuck pass retries it. A runner that can't be listed is skipped (`unlisted`): every start stops a workload
 * left running before it prepares anyway (spec §10), so a missed leftover never runs beside a new process, and the
 * sweep lists the workloads again on each run.
 */
async function stopLeftoverWorkloads(
  d: ReconcileDeps,
  rows: AgentRecord[],
): Promise<{ stopped: Set<string>; unlisted: Set<string> }> {
  const stopped = new Set<string>();
  const unlisted = new Set<string>();
  const serverId = await d.serverId();
  const byId = new Map(rows.map((a) => [a.id, a]));
  // A failed listing is a warning only when an agent runs on the runner: otherwise nothing of ours can be left there.
  const recorded = await Promise.all(rows.map((a) => d.runtimes.recordedRunner(a.ref)));
  for (const runner of d.runners.all()) {
    const r = await reconcileRunner({
      runner,
      db: d.db,
      serverId,
      log: d.log,
      inUse: recorded.some((x) => x?.id === runner.id),
    });
    if (!r.listed) unlisted.add(runner.id);
    for (const id of r.stoppedOwners) stopped.add(id);
    for (const id of r.removalFailed) {
      const a = byId.get(id);
      if (a) await markStopFailed(d, a);
    }
  }
  return { stopped, unlisted };
}

/**
 * Every runner turning `ready` again (its Connection back, its Docker Engine found) is reconciled as at boot: a
 * workload left behind while it was away is stopped or, when its agent moved or ended, removed. A workload whose agent
 * has a live process is never stopped. Then each agent left on it is recovered (`recoverLeft`), which a runner already
 * ready gets once at the start. Returns the unsubscribe.
 */
export function reconcileOnReady(d: {
  runners: Pick<RunnerRegistry, "all" | "status" | "onChange">;
  db: Pick<Db, "select" | "update">;
  serverId: () => Promise<string>;
  store: Pick<ReconcileDeps["store"], "listAgents" | "setErrored">;
  /** Whether the agent has a live process on its workload. */
  live: (agentId: string) => boolean;
  /** `AgentRuntime.recover` for this agent: the cleanup its last process still needs on this runner. */
  recover: (agentId: string, runnerId: string) => Promise<void>;
  /** The runner's browsers, reconciled after its workloads. */
  browsers?: (runner: Runner) => Promise<void>;
  log: ReconcileDeps["log"];
}): () => void {
  const ready = new Set(
    d.runners
      .all()
      .filter((r) => d.runners.status(r.name).state === "ready")
      .map((r) => r.id),
  );
  /**
   * The agents left on this runner: those whose own journal names processes there, and those `stop_failed` there. By
   * agent, so a session is covered and a live owner of the same workspace hides none. Terminated ones are the sweep's.
   */
  const recoverLeft = async (runner: Runner): Promise<void> => {
    const rows = await d.store.listAgents(SYSTEM);
    const byId = new Map(rows.map((a) => [a.id, a]));
    const left = rows.filter((a) => {
      if (a.terminatedAt) return false;
      const j = a.runtimeJournal;
      if (hasProcess(j)) return j?.runnerId === runner.id;
      if (a.errorKind !== "stop_failed") return false;
      return (j?.runnerId ?? byId.get(workspaceOwner(a))?.workloadRunnerId) === runner.id;
    });
    await Promise.all(
      left.map((a) =>
        d
          .recover(a.id, runner.id)
          .catch((err: unknown) =>
            d.log.error({ err, agent: a.handle }, "recovering a left agent failed"),
          ),
      ),
    );
  };
  const run = async (runner: Runner): Promise<void> => {
    const r = await reconcileRunner({
      runner,
      db: d.db,
      serverId: await d.serverId(),
      log: d.log,
      live: d.live,
    });
    await d
      .browsers?.(runner)
      .catch((err: unknown) =>
        d.log.error({ err, runner: runner.name }, "reconciling a ready runner's browsers failed"),
      );
    if (r.removalFailed.length) {
      const rows = await d.store.listAgents(SYSTEM);
      for (const a of rows.filter((x) => r.removalFailed.includes(x.id)))
        await markStopFailed(d, a);
    }
    await recoverLeft(runner);
  };
  // One that turned ready between boot's reconcile and this subscription would otherwise be missed.
  for (const runner of d.runners.all())
    if (ready.has(runner.id))
      recoverLeft(runner).catch((err: unknown) =>
        d.log.error({ err, runner: runner.name }, "recovering a ready runner's agents failed"),
      );
  return d.runners.onChange(() => {
    for (const runner of d.runners.all()) {
      const isReady = d.runners.status(runner.name).state === "ready";
      const was = ready.has(runner.id);
      if (isReady) ready.add(runner.id);
      else ready.delete(runner.id);
      if (isReady && !was)
        run(runner).catch((err: unknown) =>
          d.log.error(
            { err, runner: runner.name },
            "reconciling a runner that turned ready failed",
          ),
        );
    }
  });
}
