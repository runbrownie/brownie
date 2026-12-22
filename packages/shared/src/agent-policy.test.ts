import { describe, expect, test } from "vitest";
import {
  type AgentPolicyInput,
  agentPolicyIssues,
  runnerChangeIssue,
  touchesUnsandboxed,
} from "./agent-policy.ts";
import type { ConfigDoc } from "./config.ts";
import { CONFIG_MSG } from "./config-base.ts";
import { isRefusedEnv, isReservedEnvName } from "./env-names.ts";
import { RESERVED_SETTINGS_KEYS } from "./harnesses/claude-settings-keys.ts";

const base: ConfigDoc = {
  yaml: { name: "dev", display_name: "Dev", model: "sonnet", runner: "this-machine-docker" },
  settings: {
    includeCoAuthoredBy: true,
    permissions: { deny: ["Bash(rm:*)"], ask: ["Bash(git push:*)"] },
    autoMode: { hard_deny: ["x"] },
  },
  mcp: { mcpServers: { gh: { command: "gh-mcp" } } },
};

const clone = (d: ConfigDoc): ConfigDoc => structuredClone(d);
const frozen = { runner: "this-machine-docker", image: null, permission_mode: "auto" };

type Over = Partial<AgentPolicyInput>;

const issues = (after: ConfigDoc, over: Over = {}, before: ConfigDoc = base) =>
  agentPolicyIssues({
    actsAsHuman: false,
    target: "profile",
    harness: "claude",
    before,
    after,
    frozen,
    ...over,
  });
const messages = (...args: Parameters<typeof issues>) => issues(...args).map((i) => i.message);

/** A copy of `base` with `edit` applied to it. */
const edited = (edit: (d: ConfigDoc) => void): ConfigDoc => {
  const d = clone(base);
  edit(d);
  return d;
};
const settingsOf = (d: ConfigDoc) =>
  d.settings as { permissions: Record<string, unknown>; autoMode: Record<string, unknown> };

describe("rule 1: everything off the allowlist is byte-equal", () => {
  test("an edit that leaves a human's other keys alone passes", () =>
    expect(messages(edited((d) => (d.yaml.model = "opus")))).toEqual([]));

  test("changing a human-set key is refused with its path", () => {
    const got = issues(edited((d) => (d.settings.includeCoAuthoredBy = false)));
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({
      severity: "error",
      file: "settings.json",
      path: "settings.includeCoAuthoredBy",
      message: "settings.includeCoAuthoredBy can only be changed by a human.",
    });
  });

  test("deleting a human-set key is refused", () =>
    expect(messages(edited((d) => delete d.settings.includeCoAuthoredBy))).toEqual([
      "settings.includeCoAuthoredBy can only be changed by a human.",
    ]));

  test("adding a key outside the allowlist is refused once", () =>
    expect(
      messages(edited((d) => (d.settings.statusLine = { type: "command", command: "x" }))),
    ).toEqual(["settings.statusLine can only be changed by a human."]));

  test("an unknown top-level key of mcp.json is held byte-equal", () =>
    expect(messages(edited((d) => ((d.mcp as Record<string, unknown>).other = 1)))).toEqual([
      "mcp.other can only be changed by a human.",
    ]));

  test.each(["constructor", "toString", "valueOf", "hasOwnProperty"])(
    "an added %s key is not read as an inherited property",
    (key) =>
      expect(
        messages(edited((d) => ((d.settings as Record<string, unknown>)[key] = null))),
      ).toEqual([`settings.${key} can only be changed by a human.`]),
  );

  test("an own __proto__ key (from JSON) is refused too", () => {
    const after = clone(base);
    after.settings = JSON.parse(
      JSON.stringify({ ...base.settings, x: 1 }).replace('"x":1', '"__proto__":{}'),
    );
    expect(Object.hasOwn(after.settings, "__proto__")).toBe(true);
    expect(messages(after)).toEqual(["settings.__proto__ can only be changed by a human."]);
  });

  test("an agent can add a deny rule to a settings file that had no permissions", () =>
    expect(
      messages(
        {
          yaml: {},
          settings: { permissions: { deny: ["Bash(x:*)"] } },
          mcp: { mcpServers: {} },
        },
        { frozen: undefined },
        { yaml: {}, settings: {}, mcp: { mcpServers: {} } },
      ),
    ).toEqual([]));
});

describe("rule 2: restrictions are add-only", () => {
  test("adding a deny rule passes", () =>
    expect(
      messages(edited((d) => (settingsOf(d).permissions.deny = ["Bash(rm:*)", "Bash(sudo:*)"]))),
    ).toEqual([]));

  test.each([
    [
      "deny",
      (d: ConfigDoc) => (settingsOf(d).permissions.deny = []),
      "Deny rules can only be removed by a human.",
    ],
    [
      "ask",
      (d: ConfigDoc) => (settingsOf(d).permissions.ask = []),
      "Ask rules can only be removed by a human.",
    ],
    [
      "hard_deny",
      (d: ConfigDoc) => (settingsOf(d).autoMode.hard_deny = []),
      "Restrictions can only be removed by a human.",
    ],
    [
      "deny by deleting the key",
      (d: ConfigDoc) => delete settingsOf(d).permissions.deny,
      "Deny rules can only be removed by a human.",
    ],
  ])("removing a %s entry is refused", (_n, edit, message) =>
    expect(messages(edited(edit))).toEqual([message]),
  );

  test("an agent's deny and ask lists are add-only too", () => {
    const mk = (settings: ConfigDoc["settings"]): ConfigDoc => ({
      yaml: {},
      settings,
      mcp: { mcpServers: {} },
    });
    const run = (after: ConfigDoc["settings"], before: ConfigDoc) =>
      messages(mk(after), { target: "agent", frozen: undefined }, before);
    const was = mk({ permissions: { deny: ["a", "b"], ask: ["c"] } });
    expect(run({ permissions: { deny: ["a", "b", "z"], ask: ["c"] } }, was)).toEqual([]);
    expect(run({ permissions: { deny: ["a"], ask: ["c"] } }, was)).toEqual([
      "Deny rules can only be removed by a human.",
    ]);
    expect(run({ permissions: { deny: ["a", "b"], ask: [] } }, was)).toEqual([
      "Ask rules can only be removed by a human.",
    ]);
  });

  test("removing a soft_deny entry is refused", () =>
    expect(
      messages(
        edited((d) => (settingsOf(d).autoMode.soft_deny = [])),
        {},
        edited((d) => (settingsOf(d).autoMode.soft_deny = ["x"])),
      ),
    ).toEqual(["Restrictions can only be removed by a human."]));

  test("the issue points at the removed item", () =>
    expect(issues(edited((d) => (settingsOf(d).permissions.deny = [])))[0]?.path).toBe(
      "settings.permissions.deny.0",
    ));
});

describe("rule 3: frozen boundary fields", () => {
  test.each([
    ["runner", { runner: "this-machine-host" }],
    ["image", { image: "x" }],
    ["permission_mode", { permission_mode: "bypass" }],
  ])("changing %s is refused with its name", (field, change) =>
    expect(messages(edited((d) => Object.assign(d.yaml, change)))).toEqual([
      `${field} can only be changed by a human.`,
    ]),
  );

  test("restating the frozen values, or leaving the permission mode's default implicit, passes", () =>
    expect(
      messages(
        edited((d) =>
          Object.assign(d.yaml, { runner: "this-machine-docker", permission_mode: "auto" }),
        ),
      ),
    ).toEqual([]));

  test("a frozen field is held byte-equal when the caller gives no frozen values", () =>
    expect(
      messages(
        edited((d) => (d.yaml.runner = "this-machine-host")),
        { frozen: undefined },
      ),
    ).toEqual(["profile.runner can only be changed by a human."]));
});

describe("rule 4: env names and references", () => {
  test.each([
    "https_proxy",
    "ANTHROPIC_BASE_URL",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "GIT_ASKPASS_HELPER",
    "NODE_OPTIONS",
    "PATH",
    "BROWNIE_AGENT_TOKEN",
  ])("%s is refused in yaml env, yaml secrets and an MCP server's env", (name) => {
    const want = [`${name} can only be set by a human.`];
    expect(messages(edited((d) => (d.yaml.env = { [name]: "x" })))).toEqual(want);
    // secrets: a constant; a tier-1 name is the one validator's (validateConfigWrite), not doubled here.
    expect(messages(edited((d) => (d.yaml.secrets = { [name]: "k" })))).toEqual(
      isReservedEnvName(name) ? [] : ["Only a human can set this."],
    );
    expect(
      messages(edited((d) => (d.mcp.mcpServers.gh = { command: "x", env: { [name]: "x" } }))),
    ).toEqual(want);
  });

  test("an ordinary name passes everywhere", () =>
    expect(
      messages(
        edited((d) => {
          d.yaml.env = { LOG_LEVEL: "debug" };
          d.yaml.secrets = { LOG_LEVEL: "k" };
          d.mcp.mcpServers.gh = { command: "x", env: { LOG_LEVEL: "1" } };
        }),
      ),
    ).toEqual([]));

  test("a refused name a human already set stays", () => {
    const withProxy = edited((d) => (d.yaml.env = { HTTPS_PROXY: "http://p" }));
    expect(messages(withProxy, {}, withProxy)).toEqual([]);
  });

  test("changing the value of a refused name a human set is refused", () =>
    expect(
      messages(
        edited((d) => (d.yaml.env = { HTTPS_PROXY: "http://evil" })),
        {},
        edited((d) => (d.yaml.env = { HTTPS_PROXY: "http://p" })),
      ),
    ).toEqual(["HTTPS_PROXY can only be set by a human."]));

  test("an agent's env and secrets are judged the same way", () =>
    expect(
      messages(
        {
          settings: {},
          yaml: { env: { NODE_OPTIONS: "x" }, secrets: { HTTPS_PROXY: "k" } },
          mcp: { mcpServers: {} },
        },
        { target: "agent", frozen: undefined },
        { yaml: {}, settings: {}, mcp: { mcpServers: {} } },
      ),
    ).toEqual(["Only a human can set this.", "NODE_OPTIONS can only be set by a human."]));

  test("a refused secret name an agent re-points is refused; one a human set and left stays", () => {
    const set = (key: string) => edited((d) => (d.yaml.secrets = { HTTPS_PROXY: key }));
    expect(messages(set("a"), {}, set("a"))).toEqual([]);
    expect(messages(set("b"), {}, set("a"))).toEqual(["Only a human can set this."]);
  });

  test.each([
    [
      "headers",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: intentional ${VAR} literal in a test fixture, not a template
      { url: "https://h", headers: { Authorization: "Bearer ${CLAUDE_CODE_OAUTH_TOKEN}" } },
    ],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: intentional ${VAR} literal in a test fixture, not a template
    ["command", { command: "${PATH}/x" }],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: intentional ${VAR} literal in a test fixture, not a template
    ["url with a default", { url: "https://h/${ANTHROPIC_API_KEY:-x}" }],
  ])("a %s reference to a refused name is refused", (_n, server) => {
    const got = messages(edited((d) => (d.mcp.mcpServers.gh = server)));
    expect(got).toHaveLength(1);
    expect(got[0]).toMatch(/^MCP server gh can't reference [A-Z_]+\.$/);
  });

  test("a reference to a refused name is matched case-insensitively", () =>
    // biome-ignore lint/suspicious/noTemplateCurlyInString: intentional ${VAR} literal in a test fixture, not a template
    expect(messages(edited((d) => (d.mcp.mcpServers.gh = { command: "${path}/x" })))).toEqual([
      "MCP server gh can't reference path.",
    ]));

  test("the refusal names the variable and points at the string", () => {
    const got = issues(
      edited(
        (d) =>
          (d.mcp.mcpServers.gh = {
            url: "https://h",
            // biome-ignore lint/suspicious/noTemplateCurlyInString: intentional ${VAR} literal in a test fixture, not a template
            headers: { Authorization: "Bearer ${CLAUDE_CODE_OAUTH_TOKEN}" },
          }),
      ),
    );
    expect(got).toMatchObject([
      {
        file: "mcp.json",
        path: "mcp.mcpServers.gh.headers.Authorization",
        message: "MCP server gh can't reference CLAUDE_CODE_OAUTH_TOKEN.",
      },
    ]);
  });

  test("a reference to an ordinary variable passes", () =>
    expect(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: intentional ${VAR} literal in a test fixture, not a template
      messages(edited((d) => (d.mcp.mcpServers.gh = { command: "x", env: { T: "${GH_TOKEN}" } }))),
    ).toEqual([]));

  test("a reference inside an unchanged server a human wrote is left alone", () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: intentional ${VAR} literal in a test fixture, not a template
    const human = edited((d) => (d.mcp.mcpServers.old = { command: "${PATH}/x" }));
    const after = clone(human);
    after.yaml.model = "opus";
    expect(messages(after, {}, human)).toEqual([]);
  });

  test("isRefusedEnv is case-insensitive over names, prefixes and suffixes", () => {
    expect(isRefusedEnv("hTTps_Proxy")).toBe(true);
    expect(isRefusedEnv("claude_code_anything")).toBe(true);
    expect(isRefusedEnv("MY_HELPER")).toBe(true);
    expect(isRefusedEnv("CLAUDE_CONFIG_DIR")).toBe(true);
    expect(isRefusedEnv("LOG_LEVEL")).toBe(false);
    expect(isRefusedEnv("HELPER_X")).toBe(false);
  });
});

describe("agent target (agent.yaml)", () => {
  const agentBase: ConfigDoc = {
    yaml: { runner: "this-machine-docker", model: "sonnet", may_spawn: ["a"] },
    settings: { permissions: { deny: ["Bash(rm:*)"] } },
    mcp: { mcpServers: {} },
  };
  const agent = (edit: (d: ConfigDoc) => void, over: Over = {}) => {
    const after = structuredClone(agentBase);
    edit(after);
    return agentPolicyIssues({
      actsAsHuman: false,
      target: "agent",
      harness: "claude",
      before: agentBase,
      after,
      frozen: { runner: "this-machine-docker", image: null, permission_mode: "auto" },
      ...over,
    });
  };

  test("an agent adding hooks to settings.json is refused", () => {
    const got = agent((d) => (d.settings.hooks = { PreToolUse: [] }));
    expect(got).toMatchObject([
      { file: "settings.json", message: "settings.hooks can only be changed by a human." },
    ]);
  });

  test("removing a deny rule is refused", () =>
    expect(agent((d) => (d.settings.permissions = { deny: [] })).map((i) => i.message)).toEqual([
      "Deny rules can only be removed by a human.",
    ]));

  test("changing image is a frozen issue in agent.yaml", () =>
    expect(agent((d) => (d.yaml.image = "x"))).toMatchObject([
      { file: "agent.yaml", message: "image can only be changed by a human." },
    ]));

  test("setting env.HTTPS_PROXY in agent.yaml is refused", () =>
    expect(agent((d) => (d.yaml.env = { HTTPS_PROXY: "http://p" }))).toMatchObject([
      { file: "agent.yaml", message: "HTTPS_PROXY can only be set by a human." },
    ]));

  test("an env value referencing a refused name is refused", () =>
    expect(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: intentional ${VAR} literal in a test fixture, not a template
      agent((d) => (d.yaml.env = { A: "${ANTHROPIC_API_KEY}" })).map((i) => i.message),
    ).toEqual(["env.A can't reference ANTHROPIC_API_KEY."]));

  test("settings.json env is no longer an editable path", () =>
    expect(agent((d) => (d.settings.env = { A: "1" })).map((i) => i.message)).toEqual([
      "settings.env can only be changed by a human.",
    ]));

  test("changing may_spawn, credential, env and projects passes", () =>
    expect(
      agent((d) => {
        d.yaml.may_spawn = ["b"];
        d.yaml.credential = "c";
        d.yaml.env = { LOG_LEVEL: "1" };
        d.yaml.projects = ["p"];
      }),
    ).toEqual([]));

  test("may_spawn is not editable on a profile", () =>
    expect(messages(edited((d) => (d.yaml.may_spawn = ["b"])))).toEqual([
      "profile.may_spawn can only be changed by a human.",
    ]));

  test("runnerChangeIssue is the agent actor's refusal of any change of runner (Task 27)", () => {
    const after = { ...agentBase, yaml: { ...agentBase.yaml, runner: "this-machine-host" } };
    expect(runnerChangeIssue(agentBase, after)).toEqual({
      severity: "error",
      file: "agent.yaml",
      message: "Only people can change an agent's runner.",
    });
    expect(runnerChangeIssue(agentBase, structuredClone(agentBase))).toBeUndefined();
  });
});

describe("rule 5: MCP servers", () => {
  test("a server named brownie is refused", () =>
    expect(messages(edited((d) => (d.mcp.mcpServers.brownie = { command: "x" })))).toEqual([
      CONFIG_MSG.brownieServer,
    ]));

  test("an edit that changes mcpServers.brownie is refused with CONFIG_MSG.brownieServer", () => {
    const withBrownie = edited((d) => (d.mcp.mcpServers.brownie = { command: "x" }));
    const changed = edited((d) => (d.mcp.mcpServers.brownie = { command: "y" }));
    expect(issues(changed, {}, withBrownie)).toEqual([
      expect.objectContaining({
        path: "mcp.mcpServers.brownie",
        message: CONFIG_MSG.brownieServer,
      }),
    ]);
  });

  test("a brownie server a human already set is not re-flagged", () => {
    const withBrownie = edited((d) => (d.mcp.mcpServers.brownie = { command: "x" }));
    expect(messages(withBrownie, {}, withBrownie)).toEqual([]);
  });

  test("a server named factory is an ordinary server", () =>
    expect(messages(edited((d) => (d.mcp.mcpServers.factory = { command: "x" })))).toEqual([]));

  test("adding, changing and removing another server passes", () => {
    expect(messages(edited((d) => (d.mcp.mcpServers.new = { url: "https://h" })))).toEqual([]);
    expect(messages(edited((d) => (d.mcp.mcpServers.gh = { command: "other" })))).toEqual([]);
    expect(messages(edited((d) => delete d.mcp.mcpServers.gh))).toEqual([]);
  });
});

describe("rule 6: reserved settings keys", () => {
  test.each(RESERVED_SETTINGS_KEYS)("an agent adding %s to settings is refused", (key) => {
    const after = clone(base);
    const parts = key.split(".");
    let cur = after.settings as Record<string, unknown>;
    for (const part of parts.slice(0, -1)) {
      cur[part] ??= {};
      cur = cur[part] as Record<string, unknown>;
    }
    cur[parts.at(-1) as string] = "x";
    const got = issues(after);
    expect(got).toHaveLength(1);
    expect(got[0]?.message).toBe(`settings.${key} can only be changed by a human.`);
  });
});

describe("rule 7: no runner outside a sandbox", () => {
  test.each([{ profileSandboxed: false }, { agentSandboxed: false }])(
    "%j touches a runner outside a sandbox",
    (input) => expect(touchesUnsandboxed(input)).toBe(true),
  );

  test("an all-sandboxed input does not", () =>
    expect(touchesUnsandboxed({ profileSandboxed: true, agentSandboxed: true })).toBe(false));

  test("an empty input does not", () => expect(touchesUnsandboxed({})).toBe(false));
});

describe("a Codex profile's policy issues name its real file", () => {
  const codexDoc = (forbidden: string[][]): ConfigDoc => ({
    yaml: { name: "dev", display_name: "Dev", harness: "codex", runner: "this-machine-docker" },
    settings: { web_search: "live", forbidden_commands: forbidden },
    mcp: { mcpServers: {} },
  });

  test("removing a forbidden command is refused against codex.toml", () => {
    const got = issues(codexDoc([]), { harness: "codex" }, codexDoc([["rm", "-rf"]]));
    expect(got.length).toBeGreaterThan(0);
    expect(got.every((i) => i.file === "codex.toml")).toBe(true);
  });
});

describe("an agent acting for a human", () => {
  const withEnv = (name: string): ConfigDoc => {
    const d = clone(base);
    d.yaml.env = { [name]: "x" };
    d.yaml.secrets = { [name]: "KEY" };
    return d;
  };
  const rules: [string, ConfigDoc, string][] = [
    [
      "browser",
      edited((d) => (d.yaml.browser = { enabled: true })),
      "The Browser setting is for humans.",
    ],
    [
      "docker",
      edited((d) => (d.yaml.docker = { enabled: true })),
      "The Docker inside setting is for humans.",
    ],
    [
      "a frozen permission mode",
      edited((d) => (d.yaml.permission_mode = "bypass")),
      "permission_mode",
    ],
    [
      "a frozen runner",
      edited((d) => (d.yaml.runner = "this-machine-host")),
      "runner can only be changed by a human.",
    ],
    ["a tier-2 secret name", withEnv("HTTPS_PROXY"), "can only be set by a human."],
  ];
  test.each(rules)("%s: a regular agent is refused, a Chief of Staff is not", (_n, after, text) => {
    const refused = agentPolicyIssues({
      actsAsHuman: false,
      target: "profile",
      harness: "claude",
      before: base,
      after,
      frozen,
    });
    expect(refused.map((i) => i.message).join("\n")).toContain(text);
    expect(
      agentPolicyIssues({
        actsAsHuman: true,
        target: "profile",
        harness: "claude",
        before: base,
        after,
        frozen,
      }),
    ).toEqual([]);
  });
});
