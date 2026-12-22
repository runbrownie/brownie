import type { DriverLog } from "../process-support.ts";
import type { HarnessDriver } from "../types.ts";
import { buildClaudeArgs } from "./args.ts";
import { ClaudeProcess } from "./process.ts";

/** Claude Code over the transport each start hands it (the agent's runner). */
export function createClaudeDriver(o: { log?: DriverLog } = {}): HarnessDriver {
  return {
    start(spec, opts) {
      const fork = opts.fork;
      if (fork && !("snapshotId" in fork))
        throw new Error("Claude Code forks from a snapshot, not a Codex thread");
      const argOpts = fork
        ? { resumeSessionId: fork.snapshotId, fork: true as const }
        : opts.resumeSessionId
          ? { resumeSessionId: opts.resumeSessionId }
          : {};
      return new ClaudeProcess(
        spec,
        argOpts,
        opts.transport(spec, buildClaudeArgs(spec, argOpts)),
        o.log,
      );
    },
  };
}
