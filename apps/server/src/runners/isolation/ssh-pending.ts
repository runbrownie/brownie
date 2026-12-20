import type { IsolationCapabilities } from "@brownie/shared";
import { sshChecks } from "../checks.ts";
import type { RunnerConnection, RunnerIsolation, StopResult, WorkloadInfo } from "../types.ts";

/**
 * Why an SSH runner can't be used until its isolation lands (S2: Docker, S3: Host): its unavailable reason, and what
 * its workload calls throw. Unruled copy; the stack merges with S2 and S3, which remove it.
 */
export const SSH_WORKLOADS_NOT_YET = "TODO-COPY: SSH runners can't run agents yet";

/**
 * An SSH runner's isolation before S2 (Docker) and S3 (Host): its check is the shared SSH rows (the connection, then
 * the Linux machine), and nothing can run on it. Every call that would make or reach a workload throws; the cleanups
 * that sweep every runner (list, stop, remove) find nothing, since nothing was ever made here. The registry keeps such
 * a runner unavailable, so no field offers it.
 */
export class SshPendingIsolation implements RunnerIsolation {
  readonly capabilities: IsolationCapabilities;

  constructor(
    readonly kind: "docker" | "host",
    private readonly connection: Pick<RunnerConnection, "state" | "run">,
  ) {
    this.capabilities = {
      sandboxed: kind === "docker",
      image: kind === "docker",
      dockerInside: false,
      browser: false,
      clock: kind === "docker" ? "utc" : "host",
      home: "owned",
    };
  }

  private notYet(): never {
    throw new Error(SSH_WORKLOADS_NOT_YET);
  }

  paths(): never {
    return this.notYet();
  }
  async ensure(): Promise<never> {
    return this.notYet();
  }
  transport(): never {
    return this.notYet();
  }
  async runAsAgent(): Promise<never> {
    return this.notYet();
  }
  async probeServer(): Promise<never> {
    return this.notYet();
  }
  async probeHarness(): Promise<never> {
    return this.notYet();
  }
  async stop(): Promise<StopResult> {
    return undefined;
  }
  async remove(): Promise<StopResult> {
    return undefined;
  }
  async list(): Promise<WorkloadInfo[]> {
    return [];
  }
  baseEnv(): Record<string, string> {
    return {};
  }
  check() {
    return sshChecks(this.connection);
  }
}
