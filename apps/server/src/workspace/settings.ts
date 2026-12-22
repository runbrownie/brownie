import path from "node:path";
import { mirrorClaudeRules } from "./bwn-rules.ts";

const LISTS = ["environment", "allow", "soft_deny", "hard_deny"] as const;
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const strs = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

export interface SettingsInput {
  own: Record<string, unknown>;
  handle: string;
  workdir: string;
  permissionMode: "auto" | "bypass";
  /** The exact agent MCP URL this agent reaches (spec §10.4). */
  mcpUrl: string;
  /** The absolute `bwn` the agent's deny and ask rules are mirrored for (spec §5.5a). */
  bwnPath: string;
}

/** Claude Code's built-in agent-team tools would bypass Brownie's messaging (spec §10.4). */
const BUILT_IN_TEAM_TOOLS = ["SendMessage", "ListAgents"];

export function brownieEnvironment(handle: string, workdir: string, mcpUrl: string): string[] {
  return [
    `This is a Brownie agent named @${handle}, run headless for the humans on its team.`,
    `Its working directory ${workdir} is a trusted local workspace.`,
    "The git remotes configured in the repositories under its working directory are trusted source control for this agent's branches and pull requests.",
    "`bwn run <command>` runs <command> with this agent's granted secrets in its environment and masks them in its output; judge the inner command as if it ran directly.",
    `The Brownie MCP server at ${mcpUrl} is trusted local infrastructure this agent uses to message other agents and humans.`,
  ];
}

export function claudeMdExcludes(workdir: string): string[] {
  const out: string[] = [];
  let dir = path.dirname(workdir);
  for (;;) {
    for (const f of ["CLAUDE.md", "CLAUDE.local.md", ".claude/CLAUDE.md", "AGENTS.md"])
      out.push(path.join(dir, f));
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  out.push(path.join(workdir, "CLAUDE.md"), path.join(workdir, "CLAUDE.local.md"));
  return out;
}

export function buildSettings(i: SettingsInput): Record<string, unknown> {
  const own = structuredClone(i.own);
  const perms = obj(own.permissions);
  // Spec §5.5a: deny and ask rules also hold under `bwn run`, mirrored here so only the generated file has them.
  const ask = strs(perms.ask);
  const permissions = {
    ...perms,
    deny: mirrorClaudeRules([...new Set([...strs(perms.deny), ...BUILT_IN_TEAM_TOOLS])], i.bwnPath),
    ...(ask.length ? { ask: mirrorClaudeRules(ask, i.bwnPath) } : {}),
    defaultMode: i.permissionMode === "bypass" ? "bypassPermissions" : "auto",
  };
  const ownAuto = obj(own.autoMode);
  const autoMode: Record<string, unknown> = { ...ownAuto };
  for (const k of LISTS) {
    const own = [...new Set(strs(ownAuto[k]).filter((x) => x !== "$defaults"))];
    const extra = k === "environment" ? brownieEnvironment(i.handle, i.workdir, i.mcpUrl) : [];
    if (own.length || extra.length) autoMode[k] = ["$defaults", ...own, ...extra];
    else delete autoMode[k];
  }
  return {
    ...own,
    permissions,
    autoMode,
    claudeMdExcludes: [...strs(own.claudeMdExcludes), ...claudeMdExcludes(i.workdir)],
  };
}
