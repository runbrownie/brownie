import type { ConfigDoc } from "../config.ts";
import type { ProfileIssue } from "../profiles.ts";
import { ANTIGRAVITY, antigravityPermissions } from "./antigravity.ts";
import { CLAUDE_HARNESS, claudePermissions } from "./claude.ts";
import { CODEX, codexPermissions } from "./codex.ts";
import type { CredentialKind } from "./credential-kind.ts";

import { type HarnessId, harnessIdSchema } from "./id.ts";

export {
  AGY_ACTIONS,
  type AgyPerms,
  ANTIGRAVITY,
  agyRuleProblem,
  antigravityEfforts,
  antigravityJsonSchema,
  antigravityPermissions,
  parseAgyRule,
} from "./antigravity.ts";
export {
  CODEX,
  CODEX_IGNORED,
  type CodexPerms,
  codexEfforts,
  codexPermissions,
  codexTomlSchema,
} from "./codex.ts";
export { type HarnessId, harnessIdSchema };

/** What a harness supports (spec §6.2): the UI, the tools and the instructions offer only these. */
export type HarnessCapabilities = {
  /** Tasks that outlive the turn and wake the agent (Waiting). */
  backgroundTasks: boolean;
  monitors: boolean;
  /** The harness's own subagents (the subagent card). */
  subagents: boolean;
  /** In-session crons (the crons popover, CronCreate in the instructions). */
  crons: boolean;
  /** Manual compact. */
  compaction: boolean;
  /** The harness's own command list in the composer. */
  slashCommands: boolean;
  interrupt: boolean;
  /** One background task can be stopped on its own (`stop_task`); without it only a whole-turn cancel exists. */
  stopTask: boolean;
  /** Per-credential limit status Brownie can pause on. */
  rateLimitSignals: boolean;
  /** The harness reports denials Brownie can show and forward. */
  permissionDenials: boolean;
  midTurnInput: "tool-boundary" | "steer";
  /** Turns the harness starts by itself (cron, task notification). */
  selfStartedTurns: boolean;
  /** An agent can start agent sessions: a fork of its session at its last completed turn (spec §7.5). */
  sessions: boolean;
};

export type HarnessMeta = {
  id: HarnessId;
  /** "Claude Code": plain muted text in the UI, never bare "Claude". */
  label: string;
  capabilities: HarnessCapabilities;
  /**
   * Set when running this harness locally widens what an agent can touch (spec §13.1): a human's write that creates or
   * switches an agent or profile to `local` must carry this id as `acknowledgedRisk`, and no agent may write it.
   */
  localRisk?: string;
  credentialKinds: readonly CredentialKind[];
  /** A one-line note beside a kind in the Add credential form (spec §17.3). */
  credentialHints?: Partial<Record<CredentialKind, string>>;
  efforts: readonly string[];
  /** The harness-owned files in `config/`. */
  configFiles: readonly string[];
  /** The one of them a config's `settings` part (its permissions) is read from and written to. */
  permissionsFile: "settings.json" | "codex.toml" | "antigravity.json";
  /** The agent.yaml / profile.yaml keys only this harness takes, beyond the neutral set. */
  yamlKeys: readonly string[];
  /** The dotted paths of its config file an agent actor may change (spec §6.3 rule 1); `loosens` judges the rest. */
  agentEditable: readonly string[];
};

/**
 * What a harness's permissions are and when an edit loosens them (spec §9.1-9.2). `read` takes the permission-bearing
 * parts of a config; `loosens` names every restriction `after` lacks that `before` had, as issues against the
 * config files: a `profile.yaml` issue is written for whichever yaml the target is (the caller relabels it).
 */
export type PermissionPolicy<C> = {
  read(files: ConfigDoc): C;
  loosens(before: C, after: C): ProfileIssue[];
};

export const HARNESSES: Record<HarnessId, HarnessMeta> = {
  claude: CLAUDE_HARNESS,
  codex: CODEX,
  antigravity: ANTIGRAVITY,
};

/**
 * Spec §9.1: a yaml key only another harness takes is "Unknown field." on this one (`permission_mode` on Codex). A
 * value naming no known harness is judged by the schema's own `harness` issue.
 */
export const isForeignYamlKey = (key: string, yaml: Record<string, unknown>): boolean => {
  const h = harnessIdSchema.safeParse(yaml.harness);
  if (!h.success || HARNESSES[h.data].yamlKeys.includes(key)) return false;
  return Object.values(HARNESSES).some((m) => m.yamlKeys.includes(key));
};

/**
 * The refusal of a harness-owned file in another harness's config folder (spec §9.1), worded from the registry:
 * "Codex agents don't use settings.json. Their permissions are in codex.toml."
 */
export const foreignConfigFile = (harness: HarnessId, file: string): string =>
  `${HARNESSES[harness].label} agents don't use ${file}. Their permissions are in ${HARNESSES[harness].configFiles[0]}.`;

/** Every harness-owned config file name: an agent's folder holds its own harness's and none of the others'. */
export const HARNESS_CONFIG_FILES: readonly string[] = [
  ...new Set(Object.values(HARNESSES).flatMap((m) => m.configFiles)),
];

export const HARNESS_POLICIES: Record<HarnessId, PermissionPolicy<unknown>> = {
  claude: claudePermissions,
  codex: codexPermissions,
  antigravity: antigravityPermissions,
};

/**
 * The refusal of a human's Host runner write without the acknowledgement (spec §13.1): "Running Codex on a Host runner
 * needs …".
 */
export const localRiskUnacknowledged = (label: string): string =>
  `Running ${label} on a Host runner needs your explicit acknowledgement.`;
/** The refusal of an agent actor's Host runner write for a harness with a `localRisk`. */
export const localRiskHumanOnly = (label: string): string =>
  `Only a human can run ${label} on a Host runner.`;

/** `send_command` to an agent whose harness has no slash commands (spec §15): only its capability commands run. */
export const noSlashCommands = (label: string): string =>
  `${label} has no slash commands; send a message instead.`;

/** The refusal of any write that changes an agent's or a profile's `harness`, for every actor (spec §16). */
export const HARNESS_FIXED = "An agent's harness can't change.";
export * from "./api.ts";
