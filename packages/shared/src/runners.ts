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

/**
 * A row of `GET /api/runners`: the runner, how many agents name it, how many of its last check's rows warn and how
 * many failed (a failed row also makes the runner's status, its first one the reason), and when that check ran (null
 * before the first one). The counts and the page's rows are the same check's.
 */
export const runnerSummarySchema = runnerViewSchema.extend({
  agents: z.number().int().nonnegative(),
  warnings: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  lastCheckedAt: z.string().nullable(),
});
export type RunnerSummary = z.infer<typeof runnerSummarySchema>;

/** A row of the list: the summary and how the runner is reached, for the row's second line ("SSH · Docker · ubuntu@gpu-box.lan"). */
export const runnerListItemSchema = runnerSummarySchema.extend({
  kind: z.enum(["this_machine", "ssh"]),
  isolation: z.enum(["host", "docker"]),
  host: z.string().optional(),
  user: z.string().optional(),
  port: z.number().int().optional(),
});
export type RunnerListItem = z.infer<typeof runnerListItemSchema>;

/**
 * `GET /api/runners`: this machine's two rows first, then the rest by name. `defaultRunner` is the runner a new agent
 * gets when nothing else names one: the team's default, else This machine (Docker).
 */
export const runnerListSchema = z.object({
  runners: z.array(runnerListItemSchema),
  defaultRunner: z.string(),
});
export type RunnerList = z.infer<typeof runnerListSchema>;

/** One row of a runner's checks (runners spec §13.3): its status and the fix's copy. */
export const runnerCheckSchema = z.object({
  id: z.string(),
  /** The check's name (design C4): it leads the row; `title` is the name only when the row passed. */
  name: z.string(),
  status: z.enum(["ok", "warning", "failed"]),
  title: z.string(),
  fix: z.string().optional(),
  command: z.string().optional(),
  /** Text after the command, on the same line ("(again after each reboot)"). */
  commandNote: z.string().optional(),
  /** A docs link after the fix. */
  link: z.object({ text: z.string(), url: z.string() }).optional(),
});
export type RunnerCheckDto = z.infer<typeof runnerCheckSchema>;

/** A person or agent that names a runner, as the runner page links it. */
export const runnerAgentSchema = z.object({
  ref: z.string(),
  handle: z.string(),
  displayName: z.string(),
});
export type RunnerAgent = z.infer<typeof runnerAgentSchema>;

/** How agents reach the runner's machine: this machine has nothing to show; an SSH runner its address, key and host key. */
export const runnerConnectionSchema = z.object({
  kind: z.enum(["this_machine", "ssh"]),
  isolation: z.enum(["host", "docker"]),
  host: z.string().optional(),
  port: z.number().int().optional(),
  user: z.string().optional(),
  publicKey: z.string().optional(),
  /** The pinned host key; absent until the first connect. */
  hostKey: z.string().optional(),
  serverAddress: z
    .union([
      z.object({ mode: z.literal("tunnel") }),
      z.object({ mode: z.literal("typed"), url: z.string() }),
    ])
    .optional(),
});
export type RunnerConnectionDto = z.infer<typeof runnerConnectionSchema>;

/** Agents named by a runner are listed five at a time. */
export const RUNNER_AGENTS_PAGE = 5;

/**
 * `GET /api/runners/:name` (`?agentsOffset=` pages the agents by 5): the runner, its last check's rows (in the spec's
 * order; empty before the first), whether a check is running, and what names it. An agent the viewer can't see
 * (another person's Chief of Staff) is not among the agents: its owner's label is in `chiefsOfStaff` (vis §8).
 */
export const runnerDetailSchema = runnerSummarySchema.omit({ agents: true }).extend({
  checks: z.array(runnerCheckSchema),
  checking: z.boolean(),
  connection: runnerConnectionSchema,
  agents: z.object({
    total: z.number().int().nonnegative(),
    offset: z.number().int().nonnegative(),
    items: z.array(runnerAgentSchema),
  }),
  /** Owner labels ("Or's Chief of Staff") of the agents the viewer can't see; absent when there are none. */
  chiefsOfStaff: z.array(z.string()).optional(),
  profiles: z.array(z.string()),
  kits: z.array(z.string()),
});
export type RunnerDetail = z.infer<typeof runnerDetailSchema>;

const THIS_MACHINE_LABELS: Record<string, string> = {
  [THIS_MACHINE_DOCKER]: "This machine (Docker)",
  [THIS_MACHINE_HOST]: "This machine (Host)",
};

/** The label people read for a runner: This machine's two are named, capitalised everywhere; any other is its name. */
export const runnerLabel = (name: string): string => THIS_MACHINE_LABELS[name] ?? name;
