import { mkdir } from "node:fs/promises";
import os from "node:os";
import type { AgentRuntimeSpec, Transport } from "@brownie/harness";
import type { HarnessId } from "@brownie/shared";
import type { EventStore } from "../../agents/event-store.ts";
import { ENV_ALLOWLIST } from "../../agents/runtime-spec.ts";
import { workspaceOwner } from "../../agents/workspace-owner.ts";
import type { AgentRecord } from "../../principals/principal-store.ts";
import { SYSTEM } from "../../principals/viewer.ts";
import { ProcessJournal } from "../../runtime/local/journal.ts";
import { agentWorkdir, hostBinDir } from "../../workspace/paths.ts";
import type {
  IsolationCapabilities,
  ProbeResult,
  ProcessTree,
  RunnerCheck,
  RunnerConnection,
  RunnerIsolation,
  StopResult,
  Workload,
  WorkloadInfo,
  WorkloadRef,
  WorkloadSpec,
} from "../types.ts";

const hasProcess = (j: AgentRecord["runtimeJournal"] | undefined) =>
  Boolean(j?.proc || j?.descendants?.length);

/**
 * Host isolation (spec §5.4, §12.1): the harness runs as the Connection's user, as today's local runtime. Its
 * processes are found again through the process journal (`runtime_journal`), reaped over the Connection.
 */
export class HostIsolation implements RunnerIsolation {
  readonly kind = "host" as const;
  /** This machine's Host: the host user's own home, its own zone, the browser on the host. */
  readonly capabilities: IsolationCapabilities = {
    sandboxed: false,
    image: false,
    dockerInside: false,
    browser: true,
    clock: "host",
    home: "user",
  };
  private readonly journal: Pick<ProcessJournal, "reap" | "snapshot">;
  readonly snapshot?: (harnessPid: number) => Promise<ProcessTree>;

  constructor(
    private readonly d: {
      connection: RunnerConnection;
      store: Pick<EventStore, "agentByIdSystem" | "listAgents">;
      brownieHome: string;
      /** The snapshots and the verified reap; by default a `ProcessJournal` whose `ps` runs over `connection`. */
      journal?: Pick<ProcessJournal, "reap" | "snapshot">;
      /** The server's env, whose allowlisted names start every harness process (`baseEnv`); default `process.env`. */
      serverEnv?: NodeJS.ProcessEnv;
      /**
       * Whether the harness processes are snapshotted into the journal (default true). Off with a test's fake driver:
       * a fake process's pid isn't ours, and must never be journaled or signalled.
       */
      trackProcesses?: boolean;
    },
  ) {
    const journal = d.journal ?? new ProcessJournal({ connection: d.connection });
    this.journal = journal;
    if (d.trackProcesses ?? true) this.snapshot = (pid) => journal.snapshot(pid);
  }

  /** The workspace owner's workdir (today's `agents/<ref>/workspace`, until PR4), made when missing. */
  async ensure(w: WorkloadSpec, signal: AbortSignal): Promise<Workload> {
    signal.throwIfAborted();
    const cwd = agentWorkdir(this.d.brownieHome, w.ownerRef);
    await mkdir(cwd, { recursive: true });
    return { ownerId: w.ownerId, ownerRef: w.ownerRef, cwd, driveRoot: cwd, home: os.homedir() };
  }

  /** The server's allowlisted names, with the folder holding the host `bwn` link first on PATH. */
  baseEnv(): Record<string, string> {
    const serverEnv = this.d.serverEnv ?? process.env;
    const env: Record<string, string> = {};
    for (const k of ENV_ALLOWLIST) {
      const v = serverEnv[k];
      if (v) env[k] = v;
    }
    const bin = hostBinDir(this.d.brownieHome);
    env.PATH = env.PATH ? `${bin}:${env.PATH}` : bin;
    return env;
  }

  /** The harness spawned on the Connection (today's `localTransport`): detached, with exactly the spec's env. */
  transport(_w: Workload, spec: AgentRuntimeSpec, args: string[]): Transport {
    return this.d.connection.spawn([spec.bin, ...args], { env: spec.env, cwd: spec.cwd });
  }

  /**
   * Spec §9.2 step 1, §12: reaps the processes the agent's `runtime_journal` names now, each only while its start time
   * still matches. `agentId` is the process that left; absent, the owner's own. Undefined when nothing was signalled.
   */
  async stop(owner: WorkloadRef, agentId: string = owner.ownerId): Promise<StopResult> {
    let j: AgentRecord["runtimeJournal"] | undefined;
    try {
      j = (await this.d.store.agentByIdSystem(agentId))?.runtimeJournal;
    } catch (err) {
      // The process did exit: what failed is the DB read, so nothing could be verified or reaped.
      throw new Error("Reading the runtime journal from the database failed; nothing was reaped", {
        cause: err,
      });
    }
    if (!j || !hasProcess(j)) return undefined;
    const killedProcesses = await this.journal.reap(j);
    return killedProcesses ? { killedProcesses } : undefined;
  }

  /**
   * The host user's home is never touched: removing a Host workload only stops it (the reap). There is nothing
   * stronger than the reap, so a forced remove (after a failed stop) removes nothing.
   */
  async remove(
    owner: WorkloadRef,
    o: { agentId?: string; force?: true } = {},
  ): Promise<StopResult> {
    if (o.force) return undefined;
    return this.stop(owner, o.agentId);
  }

  /** The workspace owners whose agents' journals still name processes (running as far as the journal knows). */
  async list(): Promise<WorkloadInfo[]> {
    const rows = await this.d.store.listAgents(SYSTEM);
    const byId = new Map(rows.map((a) => [a.id, a]));
    const owners = new Map<string, WorkloadInfo>();
    for (const a of rows) {
      if (!hasProcess(a.runtimeJournal)) continue;
      const owner = byId.get(workspaceOwner(a)) ?? a;
      owners.set(owner.id, {
        ownerId: owner.id,
        ownerRef: owner.ref,
        listedId: owner.id,
        running: true,
        complete: true,
      });
    }
    return [...owners.values()];
  }

  /** The per-runner harness probe is spec §12.3's (PR5): not answered here yet. */
  async probeHarness(_h: HarnessId, _image?: string): Promise<ProbeResult> {
    return { ok: false, reason: "The harness isn't probed on this runner yet." };
  }

  /** The runner page's checks are spec §13.3's (S1, PR8): none for This machine yet. */
  async check(): Promise<RunnerCheck[]> {
    return [];
  }
}
