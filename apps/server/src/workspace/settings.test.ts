import { expect, test } from "vitest";
import { mirrorClaudeRules } from "./bwn-rules.ts";
import { brownieEnvironment, buildSettings, claudeMdExcludes } from "./settings.ts";

const base = {
  handle: "lead",
  workdir: "/h/of/agents/lead/workspace",
  permissionMode: "auto" as const,
  mcpUrl: "http://127.0.0.1:3001/mcp",
  bwnPath: "/opt/brownie/bin/bwn",
};
const BWN_LINE =
  "`bwn run <command>` runs <command> with this agent's granted secrets in its environment and masks them in its output; judge the inner command as if it ran directly.";

test("rebuild: the agent's hooks and permissions are kept, and Brownie's own are merged in", () => {
  const s = buildSettings({
    ...base,
    own: {
      hooks: { Stop: [] },
      permissions: { deny: ["Bash(curl:*)"], additionalDirectories: ["/data"] },
    },
  });
  expect(s.hooks).toEqual({ Stop: [] });
  expect(s.permissions).toEqual({
    deny: mirrorClaudeRules(["Bash(curl:*)", "SendMessage", "ListAgents"], base.bwnPath),
    defaultMode: "auto",
    additionalDirectories: ["/data"],
  });
});

test("autoMode: $defaults first in every list, deduped; Brownie environment appended", () => {
  const s = buildSettings({
    ...base,
    own: {
      autoMode: {
        hard_deny: ["$defaults", "Never X."],
        soft_deny: ["Y"],
        environment: ["Team env."],
      },
    },
  });
  const am = s.autoMode as Record<string, string[]>;
  expect(am.hard_deny).toEqual(["$defaults", "Never X."]);
  expect(am.soft_deny).toEqual(["$defaults", "Y"]);
  expect(am.environment).toEqual([
    "$defaults",
    "Team env.",
    ...brownieEnvironment("lead", base.workdir, base.mcpUrl),
  ]);
  expect(am).not.toHaveProperty("allow");
});

test("bypass sets bypassPermissions", () => {
  const s = buildSettings({ ...base, permissionMode: "bypass", own: {} });
  expect((s.permissions as { defaultMode: string }).defaultMode).toBe("bypassPermissions");
});

test("claudeMdExcludes: every ancestor's four files plus the workspace's own CLAUDE.md files; the notes load", () => {
  const ex = claudeMdExcludes("/h/of/agents/lead/workspace");
  for (const dir of ["/", "/h", "/h/of", "/h/of/agents", "/h/of/agents/lead"])
    for (const f of ["CLAUDE.md", "CLAUDE.local.md", ".claude/CLAUDE.md", "AGENTS.md"])
      expect(ex).toContain(`${dir === "/" ? "" : dir}/${f}`);
  expect(ex).toContain("/h/of/agents/lead/workspace/CLAUDE.md");
  expect(ex).toContain("/h/of/agents/lead/workspace/CLAUDE.local.md");
  // The agent's own notes are loaded natively; the persona (config/AGENTS.md) is never an ancestor's file.
  expect(ex).not.toContain("/h/of/agents/lead/workspace/AGENTS.md");
  expect(ex.some((f) => f.includes("/config/"))).toBe(false);
  const s = buildSettings({ ...base, own: { claudeMdExcludes: ["/x/CLAUDE.md"] } });
  expect((s.claudeMdExcludes as string[])[0]).toBe("/x/CLAUDE.md");
});

test("settings deny the built-in SendMessage and ListAgents and trust the exact MCP URL", () => {
  const s = buildSettings({
    ...base,
    own: { permissions: { deny: ["Bash(curl:*)", "SendMessage"] } },
    mcpUrl: "http://127.0.0.1:3001/mcp",
  }) as { permissions: { deny: string[] }; autoMode: { environment: string[] } };
  expect(s.permissions.deny).toEqual(
    mirrorClaudeRules(["Bash(curl:*)", "SendMessage", "ListAgents"], base.bwnPath),
  );
  expect(s.autoMode.environment[0]).toBe("$defaults");
  expect(s.autoMode.environment.at(-1)).toBe(
    "The Brownie MCP server at http://127.0.0.1:3001/mcp is trusted local infrastructure this agent uses to message other agents and humans.",
  );
});

test("Bash(git push --force:*) gains its bwn run twins in the generated deny list", () => {
  const s = buildSettings({
    ...base,
    own: { permissions: { deny: ["Bash(git push --force:*)"] } },
  }) as { permissions: { deny: string[] } };
  for (const r of [
    "Bash(git push --force:*)",
    "Bash(bwn run git push --force:*)",
    "Bash(bwn run -- git push --force:*)",
    "Bash(/opt/brownie/bin/bwn run git push --force:*)",
    "Bash(/opt/brownie/bin/bwn run -- git push --force:*)",
  ])
    expect(s.permissions.deny).toContain(r);
});

test("a non-Bash deny rule is unchanged, and the built-in team tools stay plain", () => {
  const s = buildSettings({
    ...base,
    own: { permissions: { deny: ["WebFetch(domain:x.com)"] } },
  }) as { permissions: { deny: string[] } };
  expect(s.permissions.deny).toEqual(["WebFetch(domain:x.com)", "SendMessage", "ListAgents"]);
});

test("ask rules are mirrored too; allow rules are not", () => {
  const s = buildSettings({
    ...base,
    own: { permissions: { ask: ["Bash(gh pr merge:*)"], allow: ["Bash(ls:*)"] } },
  }) as { permissions: { ask: string[]; allow: string[] } };
  expect(s.permissions.ask).toEqual(mirrorClaudeRules(["Bash(gh pr merge:*)"], base.bwnPath));
  expect(s.permissions.ask).toContain("Bash(bwn run -- gh pr merge:*)");
  expect(s.permissions.allow).toEqual(["Bash(ls:*)"]);
});

test("no ask rules: the generated settings hold no ask list", () => {
  const s = buildSettings({ ...base, own: {} }) as { permissions: Record<string, unknown> };
  expect(s.permissions).not.toHaveProperty("ask");
});

test("autoMode.environment carries the bwn run line", () => {
  const s = buildSettings({ ...base, own: {} }) as { autoMode: { environment: string[] } };
  expect(s.autoMode.environment).toContain(BWN_LINE);
  expect(brownieEnvironment("lead", "/w", base.mcpUrl)).toContain(BWN_LINE);
});

test("the user's own settings document is not mutated", () => {
  const own = {
    permissions: { deny: ["Bash(git push --force:*)"], ask: ["Bash(rm:*)"] },
    autoMode: { soft_deny: ["Never X."] },
  };
  const before = structuredClone(own);
  buildSettings({ ...base, own });
  expect(own).toEqual(before);
});
