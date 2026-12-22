import type { RunnerRegistry } from "../runners/registry.ts";

/** What the agent policy's rule 7 reads of the runners (spec §6.2): whether a named runner is sandboxed. */
export class PolicyInputs {
  constructor(private readonly d: { runners: Pick<RunnerRegistry, "get"> }) {}

  /**
   * The `sandboxed` capability of the runner an agent, profile or kit names (runners spec §5.3). None named is not
   * judged (true): a create seeds its runner from elsewhere, and judges that one. A name that isn't a live runner counts
   * as not sandboxed: the rule fails closed.
   */
  sandboxedOf(named: unknown): boolean {
    if (named === undefined || named === null) return true;
    if (typeof named !== "string") return false;
    return this.d.runners.get(named)?.isolation.capabilities.sandboxed ?? false;
  }
}
