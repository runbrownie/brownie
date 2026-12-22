import { z } from "zod";

/** This machine's two runners (runners spec §6.2): upserted at every boot under these fixed names. */
export const THIS_MACHINE_DOCKER = "this-machine-docker";
export const THIS_MACHINE_HOST = "this-machine-host";

/** What a runner's Isolation can do (runners spec §5.2), read by callers instead of kind checks. */
export const isolationCapabilitiesSchema = z.object({
  /** False for Host: the operator opt-in, the risk note, no bypass on this runner, spawn rules. */
  sandboxed: z.boolean(),
  /** An agent picks a container image. */
  image: z.boolean(),
  /** Docker inside (Sysbox) can be on. */
  dockerInside: z.boolean(),
  /** The built-in browser can run for its agents. */
  browser: z.boolean(),
  /** The zone the harness's clock reads: containers run UTC, a host its own zone. */
  clock: z.enum(["utc", "host"]),
  /**
   * Whose home the workload uses: "owned" (a volume or folder Brownie made, deleted on terminate and move, so a move
   * confirms) or "user" (this machine's Host: the host user's own home, never deleted, no confirm).
   */
  home: z.enum(["owned", "user"]),
});
export type IsolationCapabilities = z.infer<typeof isolationCapabilitiesSchema>;

/** A runner's status (runners spec §6.4): `unreachable` is a lost connection, `unavailable` a missing precondition. */
export const runnerStatusSchema = z.enum(["ready", "unreachable", "unavailable"]);
export type RunnerStatus = z.infer<typeof runnerStatusSchema>;

/**
 * A runner as an agent, a profile or the runner list names it: its name, the label people read, its status with the
 * reason when it isn't ready, and what its isolation can do. The web reads capabilities, never a kind.
 */
export const runnerViewSchema = z.object({
  name: z.string(),
  label: z.string(),
  status: runnerStatusSchema,
  reason: z.string().optional(),
  capabilities: isolationCapabilitiesSchema,
});
export type RunnerView = z.infer<typeof runnerViewSchema>;

/** A row of `GET /api/runners`: the runner and how many agents name it. */
export const runnerSummarySchema = runnerViewSchema.extend({
  agents: z.number().int().nonnegative(),
});
export type RunnerSummary = z.infer<typeof runnerSummarySchema>;

/**
 * `GET /api/runners`: this machine's two rows first, then the rest by name. `defaultRunner` is the runner a new agent
 * gets when nothing else names one: the team's default, else This machine (Docker).
 */
export const runnerListSchema = z.object({
  runners: z.array(runnerSummarySchema),
  defaultRunner: z.string(),
});
export type RunnerList = z.infer<typeof runnerListSchema>;

const THIS_MACHINE_LABELS: Record<string, string> = {
  [THIS_MACHINE_DOCKER]: "This machine (Docker)",
  [THIS_MACHINE_HOST]: "This machine (Host)",
};

/** The label people read for a runner: This machine's two are named, capitalised everywhere; any other is its name. */
export const runnerLabel = (name: string): string => THIS_MACHINE_LABELS[name] ?? name;
