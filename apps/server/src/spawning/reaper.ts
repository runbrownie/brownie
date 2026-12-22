import { mentionOf } from "@brownie/shared/mentions";
import type { RuntimeLog } from "../agents/agent-runtime.ts";
import type { AgentService } from "../agents/agent-service.ts";
import type { EventStore } from "../agents/event-store.ts";
import { notices } from "../agents/notices.ts";
import type { AgentRuntimes } from "../agents/runtimes.ts";
import type { RunnerRegistry } from "../runners/registry.ts";
import type { Runner } from "../runners/types.ts";
import type { Workspace } from "../workspace/workspace.ts";
import {
  EPHEMERAL_TTL_MS,
  SESSION_IDLE_MS,
  SWEEP_INTERVAL_MS,
  WORKSPACE_GRACE_MS,
} from "./lifecycle.ts";
import type { TerminateService } from "./terminate-service.ts";

export interface ReaperDeps {
  store: Pick<
    EventStore,
    | "ttlCandidates"
    | "idleSessionCandidates"
    | "liveEphemeralReports"
    | "lastMessageBody"
    | "createNotice"
    | "pendingRow"
    | "stuckCandidates"
    | "terminatedAmong"
    | "workspaceCandidates"
    | "agentByIdSystem"
    | "refOfAgent"
    | "setWorkspaceDeleted"
  >;
  runtimes: Pick<AgentRuntimes, "load" | "recordedRunner" | "statusOf" | "deliver">;
  terminator: Pick<TerminateService, "terminate">;
  /** The idle session archive (B3 §8.1): Brownie is the actor, so it never needs `confirm`. */
  agents: Pick<AgentService, "archiveByServer">;
  workspace: Pick<Workspace, "deleteWorkspace">;
  /**
   * The live runners, each listed once per run through its isolation, so a terminated agent's leftover workload (a
   * container) is found however long ago it was terminated (S7 §8 step 5: a workload still listed for it is stuck).
   */
  runners: Pick<RunnerRegistry, "all">;
  log: RuntimeLog;
  /** Wall-clock time (spec §10.3, decision R9: downtime counts). Tests inject it. */
  now: () => number;
  interval?: number;
}

/**
 * The spawned-agent sweep (S7 §10.3): every `SWEEP_INTERVAL_MS`, plus one run at the end of boot. In order: the TTL,
 * idle sessions, stuck terminations, workspace deletion. One run at a time; a failure is logged and retried by the next run.
 */
export class Reaper {
  private timer: ReturnType<typeof setInterval> | undefined;
  private running: Promise<void> | undefined;
  private stopped = false;

  constructor(private readonly d: ReaperDeps) {}

  start(): void {
    if (this.stopped || this.timer) return;
    this.timer = setInterval(() => void this.run(), this.d.interval ?? SWEEP_INTERVAL_MS);
  }

  /** The closing latch: no further run starts, and a run in progress stops at its next agent. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Resolves once a run in progress (if any) has finished. */
  async idle(): Promise<void> {
    await this.running;
  }

  /** One sweep. A run requested while one is in progress joins it. Never rejects. */
  run(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (!this.running)
      this.running = this.sweep()
        .catch((err: unknown) => this.d.log.error({ err }, "the spawned-agent sweep failed"))
        .finally(() => {
          this.running = undefined;
        });
    return this.running;
  }

  private async sweep(): Promise<void> {
    const now = this.d.now();
    await this.ttl(now);
    await this.sessions(now);
    const { still, unchecked } = await this.stuck(now);
    await this.workspaces(now, still, unchecked);
  }

  /** Step 1: idle spawned agents past the TTL, each re-checked and latched inside its own job. */
  private async ttl(now: number) {
    const cutoff = now - EPHEMERAL_TTL_MS;
    for (const a of await this.d.store.ttlCandidates(new Date(cutoff), new Date(now))) {
      if (this.stopped) return;
      try {
        const rt = await this.d.runtimes.load(a.id);
        if (!rt || !(await rt.reaperCheck(cutoff))) continue;
      } catch (err) {
        this.d.log.error({ err, agent: a.handle }, "checking an idle spawned agent failed");
        continue;
      }
      // Latched inside the check job; terminate runs from step 2, outside the agent's jobs. On failure the service
      // itself undoes this latch (provisional latches are counted): never undo it here too.
      await this.d.terminator
        .terminate(a.id, null, { latched: true })
        .catch((err: unknown) =>
          this.d.log.error(
            { err, agent: a.handle },
            "terminating an idle spawned agent failed; retrying next sweep",
          ),
        );
    }
  }

  /**
   * B3 §8.1: sessions idle for `SESSION_IDLE_MS` are archived by Brownie and their parent told. A session whose
   * process isn't idle or hibernated, or with a spawned agent still working or waiting, is left for a later sweep.
   */
  private async sessions(now: number) {
    const cutoff = now - SESSION_IDLE_MS;
    // A stale persisted last_activity_at (a lost write) only delays or hastens the candidate read; the runtime is rechecked below.
    for (const b of await this.d.store.idleSessionCandidates(new Date(cutoff))) {
      if (this.stopped) return;
      try {
        if (!b.reportsTo) {
          this.d.log.warn({ agent: b.handle }, "an idle session has no parent; not archiving it");
          continue;
        }
        const kids = await this.d.store.liveEphemeralReports(b.id);
        // Read last, after the final await: input that arrived since the candidate read keeps the session.
        const status = this.d.runtimes.statusOf(b);
        if (status !== "idle" && status !== "hibernated") continue;
        if (
          kids.some((k) => {
            const s = this.d.runtimes.statusOf(k);
            return s === "working" || s === "waiting";
          })
        )
          continue;
        if (await this.d.agents.archiveByServer(b.id)) await this.tellParent(b.id, b.reportsTo);
      } catch (err) {
        this.d.log.error(
          { err, agent: b.handle },
          "archiving an idle session failed; retrying next sweep",
        );
      }
    }
  }

  /** The parent's `session_idle_archived` notice; it wakes the parent like a message. Logged, never thrown. */
  private async tellParent(sessionAgentId: string, parentId: string) {
    try {
      const notice = await this.d.store.createNotice({
        toAgentId: parentId,
        notice: "session_idle_archived",
        body: notices.sessionIdleEnded({
          session: mentionOf(await this.d.store.refOfAgent(sessionAgentId)),
          last: await this.d.store.lastMessageBody(sessionAgentId, parentId),
        }),
      });
      await this.d.runtimes.deliver(await this.d.store.pendingRow(notice.id), "agent");
    } catch (err) {
      this.d.log.error(
        { err, agent: sessionAgentId },
        "telling a parent its session was archived failed",
      );
    }
  }

  /**
   * Step 2: stuck terminations. The candidates are bounded: the store's (`stop_failed`, a kept journal, a recent
   * termination) plus the terminated agents among this run's listed workloads. Returns the ids still stuck or still
   * stopping, and the runners that couldn't be listed (a leftover workload there may then mount a workspace).
   */
  private async stuck(now: number): Promise<{ still: Set<string>; unchecked: Set<Runner> }> {
    const still = new Set<string>();
    /** The runners each agent has a workload listed on. */
    const listed = new Map<string, Runner[]>();
    const unchecked = new Set<Runner>();
    for (const runner of this.d.runners.all())
      try {
        for (const w of await runner.isolation.list())
          listed.set(w.ownerId, [...(listed.get(w.ownerId) ?? []), runner]);
      } catch (err) {
        unchecked.add(runner);
        this.d.log.info(
          { err, runner: runner.name },
          "a runner couldn't be listed; its leftover workloads were not checked",
        );
      }
    const candidates = await this.d.store.stuckCandidates(new Date(now - 2 * SWEEP_INTERVAL_MS));
    const known = new Set(candidates.map((a) => a.id));
    candidates.push(
      ...(await this.d.store.terminatedAmong([...listed.keys()].filter((id) => !known.has(id)))),
    );
    for (const a of candidates) {
      if (this.stopped) {
        still.add(a.id);
        continue;
      }
      try {
        const rt = await this.d.runtimes.load(a.id);
        if (!rt || (await rt.sweepStuck({ listedOn: listed.get(a.id) ?? [] })) === "still")
          still.add(a.id);
      } catch (err) {
        still.add(a.id);
        this.d.log.error({ err, agent: a.handle }, "cleaning up a stuck termination failed");
      }
    }
    return { still, unchecked };
  }

  /**
   * Step 3: workspaces past the grace, unless pinned or the agent is still stuck (a workload may mount it). An agent
   * whose runner couldn't be listed waits for a run that could list it.
   */
  private async workspaces(now: number, stillStuck: Set<string>, unchecked: Set<Runner>) {
    for (const a of await this.d.store.workspaceCandidates(new Date(now - WORKSPACE_GRACE_MS))) {
      if (this.stopped) return;
      if (stillStuck.has(a.id) || a.errorKind === "stop_failed" || a.runtimeJournal) continue;
      // Its workload may still mount it while its runner of record wasn't listed (unknown: it may be any that wasn't).
      if (unchecked.size) {
        const runner = await this.d.runtimes.recordedRunner(a.ref);
        if (runner ? unchecked.has(runner) : true) continue;
      }
      try {
        await this.d.workspace.deleteWorkspace(
          await this.d.store.refOfAgent(a.id),
          async () => {
            const r = await this.d.store.agentByIdSystem(a.id);
            return Boolean(r && !r.workspacePinned && !r.workspaceDeletedAt);
          },
          () => this.d.store.setWorkspaceDeleted(a.id, new Date(this.d.now())),
        );
      } catch (err) {
        this.d.log.error(
          { err, agent: a.handle },
          "deleting a workspace failed; retrying next sweep",
        );
      }
    }
  }
}
