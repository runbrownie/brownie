import type { DriverLog } from "../process-support.ts";
import type { HarnessDriver } from "../types.ts";
import { AcpProcess } from "./process.ts";
import type { AcpProfile } from "./profile.ts";

/** An ACP agent, as the profile runs it, over the transport each start hands it (the agent's runner). */
export function createAcpDriver(profile: AcpProfile, d: { log: DriverLog }): HarnessDriver {
  return {
    start(spec, opts) {
      if (opts.fork && !("sessionId" in opts.fork))
        throw new Error(
          `${profile.label} forks from a session, not a Claude Code snapshot or a Codex thread`,
        );
      return new AcpProcess(profile, spec, opts, opts.transport(spec, profile.args(spec)), d.log);
    },
  };
}
