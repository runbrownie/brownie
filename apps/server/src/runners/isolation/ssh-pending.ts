import type { IsolationCapabilities } from "@brownie/shared";
import { sshChecks } from "../checks.ts";
import type { RunnerConnection, RunnerIsolation, StopResult, WorkloadInfo } from "../types.ts";

/**
 * Why an SSH Host runner can't be used until its isolation lands (S3): its unavailable reason, and what its workload
 * calls throw (internal: no SSH Host runner can be added before S3). S3 removes it with this isolation.
 */
export const SSH_HOST_WORKLOADS_NOT_YET = "Agents can't run on SSH Host runners yet.";

/**
 * An SSH Host runner's isolation before S3: its check is the shared SSH rows (the connection, then the Linux machine),
 * and nothing can run on it. Every call that would make or reach a workload throws; the cleanups that sweep every
 * runner (list, stop, remove) find nothing, since nothing was ever made here. The registry keeps such a runner
 * unavailable, so no field offers it.
 */
export class SshPendingIsolation implements RunnerIsolation {
  readonly kind = "host" as const;
  readonly capabilities: IsolationCapabilities = {
    sandboxed: false,
    image: false,
    dockerInside: false,
    browser: false,
    clock: "host",
    home: "owned",
  };

  constructor(private readonly connection: Pick<RunnerConnection, "state" | "run">) {}

  private notYet(): never {
    throw new Error(SSH_HOST_WORKLOADS_NOT_YET);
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
