import { z } from "zod";
import { strict } from "../config-base.ts";
import type { ProfileIssue } from "../profiles.ts";
import type { HarnessMeta, PermissionPolicy } from "./index.ts";

/** Codex (spec §6.2): what Brownie knows of it without running it. */
export const CODEX: HarnessMeta = {
  id: "codex",
  label: "Codex",
  capabilities: {
    backgroundTasks: false,
    monitors: false,
    subagents: true,
    crons: false,
    compaction: true,
    slashCommands: false,
    interrupt: true,
    stopTask: false,
    rateLimitSignals: true,
    // No stable wire signal: a forbidden-rule block emits no item or notification (spike F11, spec 21.6);
    // only the model sees the rejection. Never parse model-visible text; instructions tell the agent to ask its manager.
    permissionDenials: false,
    midTurnInput: "steer",
    selfStartedTurns: false,
    // B0 passed on the real backend (2026-12-10, spike doc "Real backend").
    sessions: true,
  },
  localRisk: "codex-local",
  credentialKinds: ["api_key"],
  credentialHints: { api_key: "Recommended for large fleets" },
  // The model decides (`codexEfforts`); this is the superset a config may name before a model is known.
  efforts: [],
  configFiles: ["codex.toml"],
  permissionsFile: "codex.toml",
  yamlKeys: [],
  // A removed entry, or web search turned on, is the policy's (`loosens`).
  agentEditable: ["web_search", "forbidden_commands"],
};

/** `codex.toml` (spec §9.1): the only Codex settings a config holds. Sandbox, approvals, MCP, hooks, model and features are Brownie's. */
export const codexTomlSchema = strict({
  web_search: z.enum(["live", "disabled"]).optional(),
  forbidden_commands: z.array(z.array(z.string().min(1)).min(1)).optional(),
});

/** What Codex's permissions are: web search and the forbidden command prefixes (spec §9.1). */
export type CodexPerms = { webSearch: "live" | "disabled"; forbidden: string[][] };

const isRec = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Codex's permission policy: a removed forbidden command, or web search going from disabled to live, loosens. The
 * parsed `codex.toml` is the config's harness-owned file: the `settings` part of the doc.
 */
export const codexPermissions: PermissionPolicy<CodexPerms> = {
  read: (files) => {
    const toml = isRec(files.settings) ? files.settings : {};
    const forbidden = Array.isArray(toml.forbidden_commands)
      ? toml.forbidden_commands.filter(
          (a): a is string[] => Array.isArray(a) && a.every((t) => typeof t === "string"),
        )
      : [];
    return { webSearch: toml.web_search === "disabled" ? "disabled" : "live", forbidden };
  },
  loosens(before, after) {
    const out: ProfileIssue[] = [];
    const kept = new Set(after.forbidden.map((a) => JSON.stringify(a)));
    for (const [n, argv] of before.forbidden.entries())
      if (!kept.has(JSON.stringify(argv)))
        out.push({
          severity: "error",
          file: "codex.toml",
          path: `forbidden_commands.${n}`,
          message: "Forbidden commands can only be removed by a human.",
        });
    if (before.webSearch === "disabled" && after.webSearch === "live")
      out.push({
        severity: "error",
        file: "codex.toml",
        path: "web_search",
        message: "Web search can only be turned on by a human.",
      });
    return out;
  },
};

/**
 * App-server notifications the mapper drops on purpose, by method, with the reason (spec §13.3). `configWarning` and
 * `warning` are not here: they map to a notice.
 */
export const CODEX_IGNORED: Record<string, string> = {
  "thread/readState/changed": "housekeeping",
  "thread/status/changed": "housekeeping",
  "thread/settings/updated": "housekeeping",
  "remoteControl/status/changed": "not session content",
  "skills/changed": "not session content",
  "app/list/updated": "not session content",
  "account/updated": "not session content",
  "account/login/completed": "not session content",
  "turn/diff/updated": "the per-item diffs carry it",
  "item/commandExecution/outputDelta": "the final output arrives with the item",
  "serverRequest/resolved": "the driver already knows it answered the request",
  deprecationNotice: "Codex's own advice to its developers, not session content",
  "item/commandExecution/terminalInteraction":
    "keystrokes sent to a running command, shown with its output",
};

/** The efforts a Codex model supports (spec §13.6); none while the model is unknown. */
export const codexEfforts = (
  model: { efforts?: readonly string[] } | undefined,
): readonly string[] => model?.efforts ?? [];
