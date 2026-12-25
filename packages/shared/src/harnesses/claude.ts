import { canonicalJson } from "../config-merge.ts";
import type { ProfileIssue } from "../profiles.ts";
import type { HarnessMeta, PermissionPolicy } from "./index.ts";

/** Claude Code (spec §6.2): what Brownie knows of it without running it. */
export const CLAUDE_HARNESS: HarnessMeta = {
  id: "claude",
  label: "Claude Code",
  capabilities: {
    backgroundTasks: true,
    monitors: true,
    subagents: true,
    crons: true,
    compaction: true,
    slashCommands: true,
    interrupt: true,
    stopTask: true,
    rateLimitSignals: true,
    permissionDenials: true,
    midTurnInput: "tool-boundary",
    selfStartedTurns: true,
    sessions: true,
  },
  credentialKinds: ["oauth_token", "api_key"],
  efforts: ["low", "medium", "high", "xhigh", "max"],
  configFiles: ["settings.json"],
  permissionsFile: "settings.json",
  yamlKeys: ["permission_mode"],
  agentEditable: [
    "permissions.allow",
    "permissions.ask",
    "permissions.deny",
    "autoMode.environment",
    "autoMode.soft_deny",
    "autoMode.hard_deny",
  ],
};

/** Settings lists an agent can add to but never remove from (ADR 0025), by dotted path. */
const ADD_ONLY: readonly string[] = [
  "permissions.deny",
  "permissions.ask",
  "autoMode.soft_deny",
  "autoMode.hard_deny",
];

/** The refusal sentence for a removed restriction, by list. */
const REMOVED: Record<string, string> = {
  "permissions.deny": "Deny rules can only be removed by a human.",
  "permissions.ask": "Ask rules can only be removed by a human.",
  "autoMode.soft_deny": "Restrictions can only be removed by a human.",
  "autoMode.hard_deny": "Restrictions can only be removed by a human.",
};

/** What Claude Code's permissions are: the permission mode and each add-only list of `settings.json`, by dotted path. */
export type ClaudePermissions = {
  permissionMode: string;
  restrictions: Record<string, unknown[] | undefined>;
};

const isRec = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const listAt = (settings: unknown, path: string): unknown[] | undefined => {
  let cur: unknown = settings;
  for (const seg of path.split(".")) {
    if (!isRec(cur) || !Object.hasOwn(cur, seg)) return undefined;
    cur = cur[seg];
  }
  return Array.isArray(cur) ? cur : undefined;
};

/**
 * Claude Code's permission policy: `permission_mode` is frozen (a different value is a loosening or a change of
 * boundary, for a human), and the restriction lists are add-only (ADR 0025).
 */
export const claudePermissions: PermissionPolicy<ClaudePermissions> = {
  read: (files) => ({
    permissionMode:
      typeof files.yaml.permission_mode === "string" ? files.yaml.permission_mode : "auto",
    restrictions: Object.fromEntries(ADD_ONLY.map((p) => [p, listAt(files.settings, p)])),
  }),
  loosens(before, after) {
    const out: ProfileIssue[] = [];
    if (before.permissionMode !== after.permissionMode)
      out.push({
        severity: "error",
        file: "profile.yaml",
        path: "permission_mode",
        message: "permission_mode can only be changed by a human.",
      });
    for (const list of ADD_ONLY) {
      const was = before.restrictions[list];
      if (!was) continue;
      const kept = new Set((after.restrictions[list] ?? []).map(canonicalJson));
      for (const [n, item] of was.entries())
        if (!kept.has(canonicalJson(item)))
          out.push({
            severity: "error",
            file: "settings.json",
            path: `settings.${list}.${n}`,
            message: REMOVED[list] as string,
          });
    }
    return out;
  },
};
