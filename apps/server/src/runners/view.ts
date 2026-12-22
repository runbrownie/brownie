import { type IsolationCapabilities, type RunnerView, runnerLabel } from "@brownie/shared";
import type { RunnerRegistry } from "./registry.ts";

/** A name with no runner behind it can do nothing; it reads as sandboxed so no risk is claimed for it. */
const NO_CAPABILITIES: IsolationCapabilities = {
  sandboxed: true,
  image: false,
  dockerInside: false,
  browser: false,
  clock: "utc",
  home: "owned",
};

/**
 * A runner as the payloads name it (runners spec §14): its label, its status with the reason when it isn't ready, and
 * its isolation's capabilities. A name this server has no runner for is unavailable with `UNKNOWN_RUNNER`.
 */
export function runnerView(
  runners: Pick<RunnerRegistry, "get" | "status"> & Partial<Pick<RunnerRegistry, "sshUser">>,
  name: string,
): RunnerView {
  const status = runners.status(name);
  const sshUser = runners.sshUser?.(name);
  return {
    name,
    label: runnerLabel(name),
    status: status.state,
    ...(status.state === "ready" ? {} : { reason: status.reason }),
    capabilities: runners.get(name)?.isolation.capabilities ?? NO_CAPABILITIES,
    ...(sshUser ? { sshUser } : {}),
  };
}
