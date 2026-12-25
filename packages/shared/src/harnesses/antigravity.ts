import { z } from "zod";
import { strict } from "../config-base.ts";
import type { ProfileIssue } from "../profiles.ts";
import type { HarnessMeta, PermissionPolicy } from "./index.ts";

/** Antigravity (spec §10, §7): what Brownie knows of it without running it. */
export const ANTIGRAVITY: HarnessMeta = {
  id: "antigravity",
  label: "Antigravity",
  capabilities: {
    backgroundTasks: true,
    monitors: false,
    subagents: true,
    crons: true,
    compaction: true,
    slashCommands: true,
    interrupt: true,
    stopTask: false,
    rateLimitSignals: false,
    permissionDenials: true,
    midTurnInput: "steer",
    selfStartedTurns: true,
    sessions: true,
  },
  localRisk: "antigravity-local",
  credentialKinds: ["google", "api_key"],
  credentialHints: { google: "Free plan works", api_key: "Recommended for large fleets" },
  // The model decides (`antigravityEfforts`); this is the superset a config may name before a model is known.
  efforts: [],
  configFiles: ["antigravity.json"],
  permissionsFile: "antigravity.json",
  yamlKeys: [],
  // A removed rule is the policy's (`loosens`).
  agentEditable: ["deny"],
};

/** `antigravity.json` (spec §7): the only agy setting a config holds is its deny rules. */
export const antigravityJsonSchema = strict({
  deny: z.array(z.string().min(1).max(500)).max(200).optional(),
});

/** What Antigravity's permissions are: its deny rules, each `action(target)` (spec §7). */
export type AgyPerms = { deny: string[] };

export const AGY_ACTIONS = [
  "command",
  "read_file",
  "write_file",
  "read_url",
  "execute_url",
  "download_url",
  "mcp",
] as const;

const RULE = new RegExp(`^(${AGY_ACTIONS.join("|")})\\((.+)\\)$`);
const NOT_A_RULE = "Not an Antigravity rule: use action(target), like command(rm -rf).";
const BAD_REGEX = "This regex doesn't compile.";
/**
 * Whether a pattern uses what agy's RE2 lacks: lookaround (`(?=`, `(?!`, `(?<=`, `(?<!`) and backreferences (`\1`-`\9`,
 * `\k<`). Escaped characters are skipped (an escaped backslash before a digit is no backreference) and a character
 * class is skipped whole (`[(?=]` is literal characters). Inline flags (`(?i)`) and `a\12`-style references already
 * fail to compile in JS, so they are refused as "doesn't compile", which is fine.
 */
function notRe2(re: string): boolean {
  for (let i = 0; i < re.length; i++) {
    const c = re[i];
    if (c === "\\") {
      const n = re[i + 1];
      if ((n !== undefined && n >= "1" && n <= "9") || (n === "k" && re[i + 2] === "<"))
        return true;
      i++;
    } else if (c === "[") {
      for (i++; i < re.length && re[i] !== "]"; i++) if (re[i] === "\\") i++;
    } else if (c === "(" && re[i + 1] === "?") {
      const n = re[i + 2];
      if (n === "=" || n === "!" || (n === "<" && (re[i + 3] === "=" || re[i + 3] === "!")))
        return true;
    }
  }
  return false;
}
const FILE_ACTIONS: readonly string[] = ["read_file", "write_file"];

/** The problem with a rule, or undefined when it is valid (spec §16 S5). */
export function agyRuleProblem(rule: string): string | undefined {
  const m = RULE.exec(rule);
  if (!m) return NOT_A_RULE;
  const [, action, target] = m as unknown as [string, string, string];
  if (action === "command" && target.startsWith("regex:")) {
    try {
      const re = target.slice("regex:".length);
      new RegExp(re);
      // The `u` flag too: RE2 is as strict as it about stray escapes (`\Z`, `\u0041`-style letter escapes).
      new RegExp(re, "u");
      if (notRe2(re)) return BAD_REGEX;
    } catch {
      return BAD_REGEX;
    }
  }
  if (FILE_ACTIONS.includes(action)) {
    if (target !== "*" && target.includes("*")) return "Use a folder path, not a glob.";
    if (target.includes("~") && !(target.startsWith("~/") && !target.slice(1).includes("~")))
      return "Use ~/ or an absolute path.";
  }
  return undefined;
}

/** A well-formed rule as its action and target, or undefined (`~/` is expanded at the start of a session). */
export function parseAgyRule(
  rule: string,
): { action: (typeof AGY_ACTIONS)[number]; target: string } | undefined {
  if (agyRuleProblem(rule)) return undefined;
  const m = RULE.exec(rule);
  if (!m) return undefined;
  return { action: m[1] as (typeof AGY_ACTIONS)[number], target: m[2] as string };
}

const isRec = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Antigravity's permission policy: a removed deny rule loosens. The parsed `antigravity.json` is the config's
 * harness-owned file: the `settings` part of the doc.
 */
export const antigravityPermissions: PermissionPolicy<AgyPerms> = {
  read: (files) => {
    const json = isRec(files.settings) ? files.settings : {};
    const deny = Array.isArray(json.deny)
      ? json.deny.filter((r): r is string => typeof r === "string" && !!parseAgyRule(r))
      : [];
    return { deny };
  },
  loosens(before, after) {
    const out: ProfileIssue[] = [];
    const kept = new Set(after.deny);
    for (const [n, rule] of before.deny.entries())
      if (!kept.has(rule))
        out.push({
          severity: "error",
          file: "antigravity.json",
          path: `deny.${n}`,
          message: "Deny rules can only be removed by a human.",
        });
    return out;
  },
};

/** The efforts an Antigravity model supports (spec §10); none while the model is unknown. */
export const antigravityEfforts = (
  model: { efforts?: readonly string[] } | undefined,
): readonly string[] => model?.efforts ?? [];
