// biome-ignore-all lint/suspicious/noTemplateCurlyInString: MCP files reference secrets as ${NAME}.
import {
  type Actor,
  type ConfigDoc,
  HARNESS_FIXED,
  type HarnessId,
  HOST_RUNNERS_OFF,
  MCP_SECRET_MSG,
  RUNNER_FIXED,
} from "@brownie/shared";
import { describe, expect, test } from "vitest";
import { FIELD_MSG } from "../field-messages.ts";
import { RunnerRegistry } from "../runners/registry.ts";
import { createFakeRunner } from "../runners/testing/fake-runner.ts";
import { thisMachineTestRunners } from "../runners/testing/this-machine.ts";
import { harnessChangeIssue, validateConfigWrite } from "./config-validate.ts";

const runners = {
  on: thisMachineTestRunners(),
  off: thisMachineTestRunners({ allowHostRunners: () => false }),
};
const runnersWith = (hostOn: boolean) => (hostOn ? runners.on : runners.off);
/** This machine's two runners and an SSH Host runner, `gpu-box`: two runners that aren't sandboxed. */
const withSshHost = RunnerRegistry.fixed(
  [
    createFakeRunner({ isolation: "docker", name: "this-machine-docker" }),
    createFakeRunner({ isolation: "host", name: "this-machine-host" }),
    createFakeRunner({ isolation: "host", name: "gpu-box" }),
  ].map((runner) => ({ runner })),
);

const human: Actor = { kind: "human", ref: "k7x2m9qd", handle: "or" };
const agent: Actor = { kind: "agent", id: "a1", ref: "a1a1a1a1", handle: "hr" };

const doc = (yaml: Record<string, unknown>, over: Partial<ConfigDoc> = {}): ConfigDoc => ({
  yaml: { harness: "claude", runner: "this-machine-docker", ...yaml },
  settings: {},
  mcp: { mcpServers: {} },
  ...over,
});
const refs = () => ({
  credentials: new Map<string, HarnessId>([
    ["work", "claude"],
    ["openai-key", "codex"],
    ["google-key", "antigravity"],
    ["team-key", "codex"],
    ["team-max", "claude"],
  ]),
  profiles: new Set(["designer"]),
  secrets: new Set(["github-token"]),
  kits: new Set(["github", "acme"]),
});
// A persistent agent names a credential: fixtures that don't say otherwise get one (`credential: undefined` omits it).
const withCred = (d: ConfigDoc): ConfigDoc =>
  "credential" in d.yaml ? d : { ...d, yaml: { credential: "work", ...d.yaml } };
const check = (
  after: ConfigDoc,
  o: {
    actor?: Actor;
    before?: ConfigDoc | null;
    beforeRunner?: string | null;
    localKits?: string[];
    /** Whether This machine (Host) is on (the server's gate); default on. */
    hostOn?: boolean;
    /** The live runners; This machine's two (Host as `hostOn` says) by default. */
    runners?: RunnerRegistry;
    acknowledgedRisk?: string;
    persistent?: boolean;
    persona?: string;
    handle?: string;
    efforts?: (harness: HarnessId, model: string | undefined) => readonly string[];
  } = {},
) =>
  validateConfigWrite({
    ...(o.efforts ? { efforts: o.efforts } : {}),
    target: "agent",
    persistent: o.persistent ?? true,
    before: o.before === undefined ? doc({}) : o.before,
    after: withCred(after),
    ...(o.persona !== undefined ? { afterPersona: o.persona } : {}),
    ...(o.beforeRunner !== undefined ? { beforeRunner: o.beforeRunner } : {}),
    actor: o.actor ?? human,
    handle: o.handle ?? "dev",
    refs: refs(),
    localKits: new Set(o.localKits ?? []),
    runners: o.runners ?? runnersWith(o.hostOn ?? true),
    ...(o.acknowledgedRisk !== undefined ? { acknowledgedRisk: o.acknowledgedRisk } : {}),
  });
const messages = (...a: Parameters<typeof check>) => check(...a).map((i) => i.message);

describe("validateConfigWrite", () => {
  test("a valid write has no issues", () => {
    expect(
      check(
        doc({
          model: "opus",
          credential: "work",
          may_spawn: ["designer"],
          secrets: { GH_TOKEN: "github-token" },
          env: { LOG_LEVEL: "debug" },
        }),
      ),
    ).toEqual([]);
  });

  describe("the credential", () => {
    const missing = { path: "credential", file: "agent.yaml", message: "Pick a credential." };
    test("a persistent agent without a credential gets the issue", () => {
      expect(check(doc({ credential: undefined }))).toEqual([{ severity: "error", ...missing }]);
    });
    test("a human changing the credential gets no issue", () => {
      expect(check(doc({ credential: "work" }), { before: doc({ credential: "other" }) })).toEqual(
        [],
      );
    });
    test("an agent changing an existing agent's credential gets no issue", () => {
      expect(
        check(doc({ credential: "work" }), { actor: agent, before: doc({ credential: "other" }) }),
      ).toEqual([]);
    });
    test("an agent actor creating with a credential gets no issue", () => {
      expect(check(doc({ credential: "work" }), { actor: agent, before: null })).toEqual([]);
    });
    test("a spawned agent's doc without a credential gets no issue", () => {
      expect(check(doc({ credential: undefined }), { persistent: false })).toEqual([]);
    });
  });

  describe("the harness", () => {
    test("agent.yaml without harness is refused with the field named", () => {
      const noHarness = {
        yaml: { runner: "this-machine-docker", credential: "work" },
        settings: {},
        mcp: { mcpServers: {} },
      };
      for (const actor of [human, agent]) {
        const issues = check(noHarness, { before: null, actor });
        expect(issues.map((i) => i.path)).toContain("harness");
        expect(issues.find((i) => i.path === "harness")).toMatchObject({
          severity: "error",
          file: "agent.yaml",
          message: expect.stringContaining("harness"),
        });
      }
    });
    test.each(["human", "agent"] as const)("a %s can't change an agent's harness", (who) => {
      const actor = who === "human" ? human : agent;
      const after = (yaml: Record<string, unknown>): ConfigDoc => ({
        yaml: { runner: "this-machine-docker", credential: "work", ...yaml },
        settings: {},
        mcp: { mcpServers: {} },
      });
      const before = doc({ harness: "claude" });
      for (const next of [after({}), after({ harness: "codex" }), after({ harness: 1 })])
        expect(check(next, { before, actor })).toEqual([
          { severity: "error", file: "agent.yaml", path: "harness", message: HARNESS_FIXED },
        ]);
      expect(check(doc({ harness: "claude", model: "opus" }), { before, actor })).toEqual([]);
    });
    test("a profile's harness is fixed too, and a profile.yaml without one is refused", () => {
      const write = (yaml: Record<string, unknown>, before: Record<string, unknown> | null) =>
        validateConfigWrite({
          target: "profile",
          persistent: false,
          before: before ? { yaml: before, settings: {}, mcp: { mcpServers: {} } } : null,
          after: { yaml, settings: {}, mcp: { mcpServers: {} } },
          actor: human,
          refs: refs(),
          localKits: new Set(),
          runners: runners.on,
        });
      const was = { harness: "claude", description: "D." };
      expect(write({ description: "D." }, was)).toEqual([
        { severity: "error", file: "profile.yaml", path: "harness", message: HARNESS_FIXED },
      ]);
      expect(write({ description: "D." }, null).map((i) => i.path)).toEqual(["harness"]);
      expect(write(was, was)).toEqual([]);
    });
  });

  test("an unknown key is an issue", () => {
    const issues = check(doc({ nope: 1 }));
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ severity: "error", file: "agent.yaml" });
  });

  test("settings.json with env is an issue", () => {
    const issues = check(doc({}, { settings: { env: { A: "1" } } }));
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ file: "settings.json", path: "env" });
  });

  test("settings.json with permissions.defaultMode is an issue, for a human too", () => {
    expect(check(doc({}, { settings: { permissions: { defaultMode: "plan" } } }))).toEqual([
      {
        severity: "error",
        file: "settings.json",
        path: "permissions.defaultMode",
        message: "permissions.defaultMode is set by Brownie.",
      },
    ]);
  });

  test("env.CLAUDE_CONFIG_DIR is a tier-1 issue for a human", () => {
    expect(check(doc({ env: { CLAUDE_CONFIG_DIR: "/x" } }))).toEqual([
      {
        severity: "error",
        file: "agent.yaml",
        path: "env.CLAUDE_CONFIG_DIR",
        message: "CLAUDE_CONFIG_DIR is set by Brownie.",
      },
    ]);
  });

  test("AGENT_BROWSER_CDP and AGENT_BROWSER_CDP_HEADERS are set by Brownie, in env and secrets", () => {
    for (const name of ["AGENT_BROWSER_CDP", "AGENT_BROWSER_CDP_HEADERS"]) {
      expect(check(doc({ env: { [name]: "x" } }))).toEqual([
        {
          severity: "error",
          file: "agent.yaml",
          path: `env.${name}`,
          message: `${name} is set by Brownie.`,
        },
      ]);
      expect(messages(doc({ secrets: { [name]: "github-token" } }))).toEqual([
        "Reserved by Brownie.",
      ]);
    }
  });

  test("an agent actor can't change browser; a human can; a copy that keeps it is fine", () => {
    const on = doc({ browser: { enabled: true } });
    expect(messages(on, { actor: agent })).toEqual(["The Browser setting is for humans."]);
    expect(
      messages(doc({ browser: { proxy: { server: "http://10.0.0.2:3128" } } }), { actor: agent }),
    ).toEqual(["The Browser setting is for humans."]);
    expect(messages(on)).toEqual([]);
    expect(messages(on, { actor: agent, before: on })).toEqual([]);
  });

  test("tier 1 covers process-critical names in env, secrets and MCP server env", () => {
    expect(
      messages(
        doc(
          { env: { HOME: "/x" } },
          { mcp: { mcpServers: { gh: { command: "gh", env: { LD_PRELOAD: "/x.so" } } } } },
        ),
      ),
    ).toEqual([
      "HOME can't be set in a configuration.",
      "LD_PRELOAD can't be set in a configuration.",
    ]);
  });

  test("env.HTTPS_PROXY is allowed for a human and refused for an agent", () => {
    const after = doc({ env: { HTTPS_PROXY: "http://proxy" } });
    expect(check(after)).toEqual([]);
    expect(messages(after, { actor: agent })).toContain("HTTPS_PROXY can only be set by a human.");
  });

  test("may_spawn naming a missing profile is an issue", () => {
    expect(messages(doc({ may_spawn: ["ghost"] }))).toEqual([
      "Profile ghost is missing or has errors.",
    ]);
  });

  test("projects is an unknown field", () => {
    expect(messages(doc({ projects: ["acme"] }))).toEqual(["Unknown field."]);
  });

  test("references: a missing credential and a missing secret", () => {
    expect(messages(doc({ credential: "gone", secrets: { NOPE_TOKEN: "nope" } }))).toEqual([
      "No such credential.",
      "No such secret.",
    ]);
  });

  describe("a token pasted as a secrets env name reaches no issue", () => {
    const GH36 = `ghp_${"abc123XYZ".repeat(4)}`.slice(0, 36);
    test.each(["sk-ant-x", "glpat-abcDEF123"])(
      "%s fails ENV_NAME: path is secrets, constant message",
      (token) => {
        for (const target of ["agent", "profile"] as const) {
          const issues = validateConfigWrite({
            target,
            persistent: false,
            before: doc({}),
            after: doc({
              ...(target === "profile" ? { description: "d" } : {}),
              secrets: { [token]: "github-token" },
            }),
            actor: human,
            refs: refs(),
            localKits: new Set(),
            runners: runners.on,
          });
          expect(issues.map((i) => [i.path, i.message])).toEqual([
            ["secrets", "Use A–Z, 0–9 and _."],
          ]);
          expect(JSON.stringify(issues)).not.toContain(token);
        }
      },
    );
    test("a token-shaped name that passes ENV_NAME is redacted in the path", () => {
      for (const secrets of [{ [GH36]: "nope" }]) {
        const issues = check(doc({ secrets }), { actor: agent });
        expect(issues.length).toBeGreaterThan(0);
        expect(JSON.stringify(issues)).not.toContain(GH36);
        expect(JSON.stringify(issues)).not.toContain("ghp_abc");
      }
    });
  });

  // Matches none of the redaction shapes: only the issue's shape keeps it out.
  test.each([
    ["env", { env: { "sk-proj-AbCdEf123": "x" } }],
    ["secrets", { secrets: { "sk-proj-AbCdEf123": "GH" } }],
    ["secrets", { secrets: { "sk-proj-AbCdEf123": "github-token" } }],
  ])("a token as a name in %s: reaches no path or message", (map, yaml) => {
    for (const target of ["agent", "profile"] as const) {
      const issues = validateConfigWrite({
        target,
        persistent: false,
        before: doc({}),
        after: doc({ ...(target === "profile" ? { description: "d" } : {}), ...yaml }),
        actor: human,
        refs: refs(),
        localKits: new Set(),
        runners: runners.on,
      });
      expect(issues.length).toBeGreaterThan(0);
      expect(issues.every((i) => i.path === map)).toBe(true);
      expect(JSON.stringify(issues)).not.toContain("sk-proj");
      expect(JSON.stringify(issues)).not.toContain("AbCdEf123");
    }
  });

  describe("secrets: ENV: key assignments", () => {
    test.each(["CLAUDE_CONFIG_DIR", "PATH", "HOME", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES"])(
      "a human mapping %s is refused with the constant tier-1 copy",
      (name) => {
        expect(check(doc({ secrets: { [name]: "github-token" } }))).toEqual([
          {
            severity: "error",
            file: "agent.yaml",
            path: `secrets.${name}`,
            message: "Reserved by Brownie.",
          },
        ]);
      },
    );

    test("an agent mapping a tier-1 name gets the tier-1 copy once, not the tier-2 one too", () => {
      expect(check(doc({ secrets: { PATH: "github-token" } }), { actor: agent })).toEqual([
        {
          severity: "error",
          file: "agent.yaml",
          path: "secrets.PATH",
          message: "Reserved by Brownie.",
        },
      ]);
    });

    test("HTTPS_PROXY: valid for a human, refused for an agent with a constant message", () => {
      const after = doc({ secrets: { HTTPS_PROXY: "github-token" } });
      expect(check(after)).toEqual([]);
      const issues = check(after, { actor: agent });
      expect(issues).toEqual([
        {
          severity: "error",
          file: "agent.yaml",
          path: "agent.secrets.HTTPS_PROXY",
          message: "Only a human can set this.",
        },
      ]);
    });

    test("an agent re-pointing a refused name a human set is refused; leaving it is not", () => {
      const human_ = doc({ secrets: { HTTPS_PROXY: "github-token" } });
      expect(check(human_, { actor: agent, before: human_ })).toEqual([]);
      expect(
        messages(doc({ secrets: { HTTPS_PROXY: "other" } }), { actor: agent, before: human_ }),
      ).toContain("Only a human can set this.");
    });

    test("a missing key is No such secret. at the entry's path", () => {
      expect(check(doc({ secrets: { NPM_TOKEN: "npm-token" } }))).toEqual([
        {
          severity: "error",
          file: "agent.yaml",
          path: "secrets.NPM_TOKEN",
          message: "No such secret.",
        },
      ]);
    });

    // Review Focus 2: a value pasted where a key goes never reaches a message.
    test.each(["ghpabc123", "ghp_abc123"])(
      "a pasted token as a key (%s) is refused and never echoed",
      (token) => {
        const issues = check(doc({ secrets: { GH_TOKEN: token } }));
        expect(issues).toHaveLength(1);
        expect(issues[0]).toMatchObject({ severity: "error", path: "secrets.GH_TOKEN" });
        expect(JSON.stringify(issues)).not.toContain(token);
        // Every secrets message is a constant: no env name in it either.
        expect(issues[0]?.message).not.toContain("GH_TOKEN");
      },
    );

    test("a syntactically valid pasted token is No such secret.", () => {
      expect(messages(doc({ secrets: { GH_TOKEN: "ghpabc123" } }))).toEqual(["No such secret."]);
    });

    test("the same name in env and secrets is the in-layer constant, without the name", () => {
      expect(check(doc({ env: { GH_TOKEN: "x" }, secrets: { GH_TOKEN: "github-token" } }))).toEqual(
        [
          {
            severity: "error",
            file: "agent.yaml",
            path: "secrets.GH_TOKEN",
            message: "Already set here: pick one.",
          },
        ],
      );
    });

    test("profile target: the same rules", () => {
      const p = (secrets: Record<string, string>, actor: Actor = human) =>
        validateConfigWrite({
          target: "profile",
          persistent: false,
          before: null,
          after: {
            yaml: { harness: "claude", description: "D.", secrets },
            settings: {},
            mcp: { mcpServers: {} },
          },
          actor,
          refs: refs(),
          localKits: new Set(),
          runners: runners.on,
        }).map((i) => [i.path, i.message]);
      expect(p({ CLAUDE_CONFIG_DIR: "github-token" })).toEqual([
        ["secrets.CLAUDE_CONFIG_DIR", "Reserved by Brownie."],
      ]);
      expect(p({ HTTPS_PROXY: "github-token" })).toEqual([]);
      expect(p({ HTTPS_PROXY: "github-token" }, agent)).toContainEqual([
        "profile.secrets.HTTPS_PROXY",
        "Only a human can set this.",
      ]);
      expect(p({ GH_TOKEN: "ghpabc123" })).toEqual([["secrets.GH_TOKEN", "No such secret."]]);
    });
  });

  test("a human may change the runner (Task 27), to Docker or to Host while the server allows it", () => {
    expect(messages(doc({ runner: "this-machine-host" }))).toEqual([]);
    expect(
      messages(doc({ runner: "this-machine-docker" }), {
        before: doc({ runner: "this-machine-host" }),
      }),
    ).toEqual([]);
  });

  test("a human switching to Host while it is turned off gets its reason; Docker and an unchanged Host are fine", () => {
    expect(messages(doc({ runner: "this-machine-host" }), { hostOn: false })).toEqual([
      HOST_RUNNERS_OFF,
    ]);
    expect(
      messages(doc({ runner: "this-machine-docker" }), {
        before: doc({ runner: "this-machine-host" }),
        hostOn: false,
      }),
    ).toEqual([]);
    expect(
      messages(doc({ runner: "this-machine-host", model: "opus" }), {
        before: doc({ runner: "this-machine-host" }),
        hostOn: false,
      }),
    ).toEqual([]);
  });

  test("bypass is refused on a runner that isn't sandboxed, whoever writes it", () => {
    expect(
      messages(doc({ runner: "this-machine-host", permission_mode: "bypass" }), { before: null }),
    ).toEqual([FIELD_MSG.bypassNeedsSandbox]);
    expect(
      messages(doc({ runner: "this-machine-host", permission_mode: "bypass" }), {
        before: doc({ runner: "this-machine-docker", permission_mode: "bypass" }),
      }),
    ).toEqual([FIELD_MSG.bypassNeedsSandbox]);
    expect(
      messages(doc({ runner: "this-machine-docker", permission_mode: "bypass" }), {
        before: doc({ runner: "this-machine-host" }),
      }),
    ).toEqual([]);
  });

  test("an agent actor changing the runner gets: Only people can change an agent's runner.", () => {
    expect(
      messages(doc({ runner: "this-machine-docker" }), {
        actor: agent,
        before: doc({ runner: "this-machine-docker" }),
      }),
    ).toEqual([]);
    const after = doc({ runner: "this-machine-host" });
    expect(messages(after, { actor: agent })).toEqual([
      RUNNER_FIXED,
      "Only people can change agents and profiles that run on a Host runner.",
    ]);
  });

  test("no before (a create) has no runner change, and the gate belongs to the create path", () => {
    expect(check(doc({ runner: "this-machine-host" }), { before: null })).toEqual([]);
    expect(check(doc({ runner: "this-machine-host" }), { before: null, hostOn: false })).toEqual(
      [],
    );
  });

  test("the runner rule reads beforeRunner when the other files don't parse (before null): agents are refused, a human may change it", () => {
    const after = doc({ runner: "this-machine-host" });
    expect(messages(after, { before: null, beforeRunner: "this-machine-docker" })).toEqual([]);
    expect(
      messages(after, { actor: agent, before: null, beforeRunner: "this-machine-docker" }),
    ).toEqual([
      RUNNER_FIXED,
      "Only people can change agents and profiles that run on a Host runner.",
    ]);
  });

  // ConfigService reads a stored agent.yaml with no `runner:` key as none (storedRunner); an after doc with no key reads
  // the same, so a save that leaves the runner alone is no runner change (the schema's own issue about the missing key
  // is the only one).
  test.each([
    ["regular agent", agent],
    ["Chief of Staff", { ...agent, actsFor: "u-or" } as Actor],
    ["human", human],
  ])(
    "agent.yaml with no runner key: a save that leaves it alone is no runner change, %s",
    (_n, actor) => {
      const noKey = (yaml: Record<string, unknown> = {}) => {
        const d = doc(yaml);
        delete d.yaml.runner;
        return d;
      };
      for (const after of [noKey({ model: "opus" }), noKey()]) {
        const out = messages(after, { actor, before: noKey(), beforeRunner: null });
        expect(out).not.toContain(RUNNER_FIXED);
        expect(out).toEqual(["runner: Invalid input: expected string, received undefined"]);
      }
    },
  );

  test("agent.yaml unreadable (beforeRunner null): a human may set the runner, an agent is judged as a create", () => {
    const after = doc({ runner: "this-machine-host" });
    expect(check(after, { before: null, beforeRunner: null })).toEqual([]);
    expect(messages(after, { actor: agent, before: null, beforeRunner: null })).toEqual([
      "runner can only be changed by a human.",
      "Only people can change agents and profiles that run on a Host runner.",
    ]);
  });

  test("Codex (spec §9.1): permission_mode is an unknown field, for a human too", () => {
    const codex = (yaml: Record<string, unknown> = {}) =>
      doc({ harness: "codex", credential: "openai-key", ...yaml });
    expect(check(codex({ permission_mode: "auto" }), { before: codex() })).toEqual([
      expect.objectContaining({
        file: "agent.yaml",
        path: "permission_mode",
        message: "Unknown field.",
      }),
    ]);
    expect(messages(codex(), { before: codex() })).toEqual([]);
  });

  test("Codex: an agent removing a forbidden command gets the loosens issue on codex.toml; adding one passes", () => {
    const codex = (forbidden: string[][]) =>
      doc(
        { harness: "codex", credential: "openai-key" },
        { settings: { forbidden_commands: forbidden } },
      );
    const two = codex([
      ["git", "push"],
      ["rm", "-rf"],
    ]);
    expect(check(codex([["git", "push"]]), { actor: agent, before: two })).toEqual([
      expect.objectContaining({
        file: "codex.toml",
        message: "Forbidden commands can only be removed by a human.",
      }),
    ]);
    expect(
      messages(codex([["git", "push"], ["rm", "-rf"], ["curl"]]), { actor: agent, before: two }),
    ).toEqual([]);
    expect(messages(codex([["git", "push"]]), { before: two })).toEqual([]);
  });

  test("Antigravity: an agent removing a deny rule gets the loosens issue on antigravity.json; adding one passes", () => {
    const agy = (deny: string[]) =>
      doc({ harness: "antigravity", credential: "google-key" }, { settings: { deny } });
    const two = agy(["command(git push)", "read_file(~/.ssh)"]);
    expect(check(agy(["command(git push)"]), { actor: agent, before: two })).toEqual([
      expect.objectContaining({
        file: "antigravity.json",
        message: "Deny rules can only be removed by a human.",
      }),
    ]);
    expect(
      messages(agy(["command(git push)", "read_file(~/.ssh)", "url(example.com)"]), {
        actor: agent,
        before: two,
      }),
    ).toEqual([]);
    expect(messages(agy(["command(git push)"]), { before: two })).toEqual([]);
  });

  test("an agent removing a deny rule is refused", () => {
    const before = doc({}, { settings: { permissions: { deny: ["Bash(rm:*)"] } } });
    expect(messages(doc({}), { actor: agent, before })).toEqual([
      "Deny rules can only be removed by a human.",
    ]);
  });

  test("an agent touching an agent on a runner that isn't sandboxed is refused; a human is not", () => {
    const before = doc({ runner: "this-machine-host" });
    const after = doc({ runner: "this-machine-host", model: "opus" });
    expect(check(after, { before })).toEqual([]);
    expect(messages(after, { actor: agent, before })).toEqual([
      "Only people can change agents and profiles that run on a Host runner.",
    ]);
  });

  test("the profile target: profile.yaml's schema, and no runner lock", () => {
    const profile = (yaml: Record<string, unknown>) =>
      validateConfigWrite({
        target: "profile",
        persistent: false,
        before: doc({ description: "D." }),
        after: doc(yaml),
        actor: human,
        refs: refs(),
        localKits: new Set(),
        runners: runners.on,
      });
    expect(profile({ description: "D.", runner: "this-machine-host" })).toEqual([]);
    expect(profile({ name: "x", description: "D." })).toEqual([
      { severity: "error", file: "profile.yaml", path: "name", message: "Unknown field." },
    ]);
    expect(profile({}).map((i) => i.message)).toEqual(["description: Add a one-line description."]);
  });

  test("an agent never changes an existing profile's runner: not to another sandboxed one, nor by removing it", () => {
    // `runner: null` stands for a profile.yaml with no runner key.
    const yaml = (y: Record<string, unknown>) => {
      const d = doc({ description: "D.", ...y });
      if (d.yaml.runner === null) delete d.yaml.runner;
      return d;
    };
    const profile = (before: Record<string, unknown>, after: Record<string, unknown>) =>
      validateConfigWrite({
        target: "profile",
        persistent: false,
        before: yaml(before),
        after: yaml(after),
        actor: agent,
        refs: refs(),
        localKits: new Set(),
        runners: runners.on,
      });
    expect(profile({}, { model: "opus" })).toEqual([]);
    expect(profile({ runner: null }, { runner: null, model: "opus" })).toEqual([]);
    expect(profile({}, { runner: null })).toEqual([
      { severity: "error", file: "profile.yaml", message: RUNNER_FIXED },
    ]);
    expect(profile({ runner: null }, {}).map((i) => i.message)).toEqual([RUNNER_FIXED]);
    // Another runner name is a change all the same.
    expect(profile({}, { runner: "gpu-docker" }).map((i) => i.message)).toContain(RUNNER_FIXED);
  });

  test("kits: a missing kit is `No such kit.` at its index; known kits pass", () => {
    expect(check(doc({ kits: ["github", "ghost"] }))).toEqual([
      { severity: "error", file: "agent.yaml", path: "kits.1", message: "No such kit." },
    ]);
    expect(check(doc({ kits: ["ghost"] }))).toEqual([
      { severity: "error", file: "agent.yaml", path: "kits.0", message: "No such kit." },
    ]);
    expect(check(doc({ kits: ["acme", "github"] }))).toEqual([]);
  });

  test("an agent actor adding a kit a local-runtime agent carries gets the local copy; a human doesn't", () => {
    const local = "Only people can change a kit whose profiles run on a Host runner.";
    expect(check(doc({ kits: ["github", "acme"] }), { actor: agent, localKits: ["acme"] })).toEqual(
      [{ severity: "error", file: "agent.yaml", path: "kits.1", message: local }],
    );
    expect(check(doc({ kits: ["acme"] }), { localKits: ["acme"] })).toEqual([]);
    // Already listed before: not an addition.
    expect(
      check(doc({ kits: ["acme"], model: "opus" }), {
        actor: agent,
        before: doc({ kits: ["acme"] }),
        localKits: ["acme"],
      }),
    ).toEqual([]);
  });

  test("a persona over the size limit is an issue", () => {
    expect(messages(doc({}), { persona: "x".repeat(256 * 1024 + 1) })).toEqual([
      "persona.md is over 256 KB.",
    ]);
  });
});

describe("harnessChangeIssue (raw text)", () => {
  const was = "harness: claude\nrunner: this-machine-docker\n";
  test("a kept, edited or removed harness is judged on the mapping", () => {
    expect(harnessChangeIssue("agent.yaml", was, "harness: claude\nmodel: opus\n")).toBeNull();
    expect(harnessChangeIssue("agent.yaml", was, "harness: codex\n")).toMatchObject({
      path: "harness",
      message: HARNESS_FIXED,
    });
    expect(harnessChangeIssue("agent.yaml", was, "runner: this-machine-docker\n")).toMatchObject({
      message: HARNESS_FIXED,
    });
    expect(harnessChangeIssue("agent.yaml", was, "")).toMatchObject({ message: HARNESS_FIXED });
  });
  test("a text with a YAML syntax error is not a harness change: the parse error surfaces", () => {
    expect(harnessChangeIssue("agent.yaml", was, "harness: codex\ncredential: [\n")).toBeNull();
    expect(harnessChangeIssue("profile.yaml", was, "harness: claude\ndescription: [\n")).toBeNull();
  });
  test("nothing known before means nothing to keep", () => {
    expect(harnessChangeIssue("agent.yaml", null, "harness: codex\n")).toBeNull();
    expect(harnessChangeIssue("agent.yaml", "harness: codex\n", "x: [\n")).toBeNull();
  });
});

describe("the credential is for the agent's harness", () => {
  test("a credential of another harness is refused with both labels", () => {
    expect(messages(doc({ credential: "openai-key" }))).toEqual([
      "openai-key is a Codex credential; @dev runs on Claude Code.",
    ]);
    expect(
      messages(doc({ harness: "codex", credential: "work" }), {
        before: doc({ harness: "codex", credential: "openai-key" }),
      }),
    ).toEqual(["work is a Claude Code credential; @dev runs on Codex."]);
  });
  test("a credential of the agent's harness passes, for a human and an agent actor", () => {
    expect(
      check(doc({ harness: "codex", credential: "openai-key" }), {
        before: doc({ harness: "codex" }),
      }),
    ).toEqual([]);
    expect(check(doc({ credential: "work" }), { actor: agent })).toEqual([]);
  });
});

describe("effort per model (spec §13.6)", () => {
  const codex = (yaml: Record<string, unknown>) =>
    doc({ harness: "codex", credential: "openai-key", ...yaml });
  const efforts = (_h: HarnessId, model: string | undefined) =>
    model === "gpt-6-luna" ? ["low", "medium"] : model === undefined ? ["low", "ultra"] : [];

  test("an effort the model lacks is refused with the model's name", () => {
    expect(
      messages(codex({ model: "gpt-6-luna", effort: "ultra" }), { efforts, before: null }),
    ).toEqual(["gpt-6-luna doesn't support effort ultra."]);
  });
  test("an effort the model has passes", () => {
    expect(
      messages(codex({ model: "gpt-6-luna", effort: "low" }), { efforts, before: null }),
    ).toEqual([]);
  });
  test("with no model the default model's efforts decide", () => {
    expect(messages(codex({ effort: "ultra" }), { efforts, before: null })).toEqual([]);
    expect(messages(codex({ effort: "medium" }), { efforts, before: null })).toEqual([
      "Codex doesn't support effort medium.",
    ]);
  });
  test("a model whose efforts are unknown is not judged", () => {
    expect(
      messages(codex({ model: "mystery", effort: "ultra" }), { efforts, before: null }),
    ).toEqual([]);
  });
  test("Claude's efforts are judged the same way", () => {
    const claude = (_h: HarnessId) => ["low", "high"];
    expect(messages(doc({ effort: "max" }), { efforts: claude })).toEqual([
      "Claude Code doesn't support effort max.",
    ]);
  });
});

describe("local Codex (spec §13.1)", () => {
  const codex = (yaml: Record<string, unknown> = {}) =>
    doc({ harness: "codex", credential: "openai-key", ...yaml });
  const ACK = "Running Codex on a Host runner needs your explicit acknowledgement.";

  test("a human's create or change to local needs the acknowledgement", () => {
    expect(messages(codex({ runner: "this-machine-host" }), { before: null })).toEqual([ACK]);
    expect(messages(codex({ runner: "this-machine-host" }), { before: codex() })).toEqual([ACK]);
    expect(
      messages(codex({ runner: "this-machine-host" }), {
        before: codex(),
        acknowledgedRisk: "claude-local",
      }),
    ).toEqual([ACK]);
  });
  test("with the acknowledgement it is accepted", () => {
    expect(
      messages(codex({ runner: "this-machine-host" }), {
        before: null,
        acknowledgedRisk: "codex-local",
      }),
    ).toEqual([]);
    expect(
      messages(codex({ runner: "this-machine-host" }), {
        before: codex(),
        acknowledgedRisk: "codex-local",
      }),
    ).toEqual([]);
  });
  test("a write that keeps an unsandboxed runner needs no new acknowledgement", () => {
    for (const runner of ["this-machine-host", "gpu-box"])
      expect(
        messages(codex({ runner, model: "x" }), {
          before: codex({ runner }),
          runners: withSshHost,
        }),
      ).toEqual([]);
  });
  test("a move from This machine (Host) to an SSH Host runner needs the acknowledgement", () => {
    const move = (acknowledgedRisk?: string) =>
      messages(codex({ runner: "gpu-box" }), {
        before: codex({ runner: "this-machine-host" }),
        runners: withSshHost,
        ...(acknowledgedRisk ? { acknowledgedRisk } : {}),
      });
    expect(move()).toEqual([ACK]);
    expect(move("codex-local")).toEqual([]);
  });
  test("docker never asks", () => {
    expect(
      messages(codex({ runner: "this-machine-docker" }), {
        before: codex({ runner: "this-machine-host" }),
      }),
    ).toEqual([]);
    expect(messages(codex(), { before: null })).toEqual([]);
  });
  test("a stored local file naming no harness fails closed: writing harness codex needs the acknowledgement", () => {
    const noHarness = { ...doc({}), yaml: { runner: "this-machine-host" } };
    expect(messages(codex({ runner: "this-machine-host" }), { before: noHarness })).toContain(ACK);
    expect(
      messages(codex({ runner: "this-machine-host" }), {
        before: noHarness,
        acknowledgedRisk: "codex-local",
      }),
    ).not.toContain(ACK);
  });
  test("Claude Code asks for nothing", () => {
    expect(messages(doc({ runner: "this-machine-host" }), { before: null })).toEqual([]);
  });
  test("an agent actor's local write is a human-only refusal", () => {
    expect(
      messages(codex({ runner: "this-machine-host" }), {
        actor: agent,
        before: codex({ runner: "this-machine-host" }),
        beforeRunner: "this-machine-host",
      }),
    ).toContain("Only a human can run Codex on a Host runner.");
  });
  test("Host turned off on the server is refused with its reason, with no second sentence", () => {
    expect(
      messages(codex({ runner: "this-machine-host" }), {
        before: codex(),
        hostOn: false,
      }),
    ).toEqual([HOST_RUNNERS_OFF]);
  });

  // A Chief of Staff of an enabled owner carries `actsFor` and changes another agent's runner as its human, through the
  // human's checks (CoS spec §3.3); one whose owner is disabled arrives without it (`agentActor`), so it is the same
  // actor as a regular agent: a plain agent never changes a runner.
  const cos: Actor = { ...agent, actsFor: "u-or" };
  const bySource = [
    ["regular agent", agent, false],
    ["Chief of Staff of a disabled owner", agent, false],
    ["Chief of Staff", cos, true],
  ] as const;
  test.each(bySource)("localRisk: a local Codex switch, %s", (_n, actor, asHuman) => {
    const write = (acknowledgedRisk?: string) =>
      messages(codex({ runner: "this-machine-host" }), {
        actor,
        before: codex(),
        beforeRunner: "this-machine-docker",
        ...(acknowledgedRisk ? { acknowledgedRisk } : {}),
      });
    if (asHuman) {
      expect(write()).toEqual([ACK]);
      expect(write("codex-local")).toEqual([]);
    } else {
      expect(write("codex-local")).toContain("Only a human can run Codex on a Host runner.");
      expect(write("codex-local")).not.toContain(ACK);
    }
  });
  test.each(bySource)("a Claude Code switch to local, %s", (_n, actor, asHuman) => {
    const out = messages(doc({ runner: "this-machine-host" }), {
      actor,
      before: doc({ runner: "this-machine-docker" }),
      beforeRunner: "this-machine-docker",
    });
    if (asHuman) expect(out).toEqual([]);
    else expect(out).toContain(RUNNER_FIXED);
  });
  test.each(bySource)(
    "Host off: a switch to Host while it is turned off, %s",
    (_n, actor, asHuman) => {
      const out = messages(codex({ runner: "this-machine-host" }), {
        actor,
        before: codex(),
        beforeRunner: "this-machine-docker",
        hostOn: false,
      });
      if (asHuman) expect(out).toEqual([HOST_RUNNERS_OFF]);
      else expect(out).toEqual([RUNNER_FIXED, "Only a human can run Codex on a Host runner."]);
    },
  );
});

describe("local Antigravity (spec §13.1, S6)", () => {
  const agy = (yaml: Record<string, unknown> = {}) =>
    doc({ harness: "antigravity", credential: "google-key", ...yaml });
  const ACK = "Running Antigravity on a Host runner needs your explicit acknowledgement.";

  test("a human's create or change to a Host runner needs the antigravity-local acknowledgement", () => {
    expect(messages(agy({ runner: "this-machine-host" }), { before: null })).toEqual([ACK]);
    expect(messages(agy({ runner: "this-machine-host" }), { before: agy() })).toEqual([ACK]);
    expect(
      messages(agy({ runner: "this-machine-host" }), {
        before: agy(),
        acknowledgedRisk: "codex-local",
      }),
    ).toEqual([ACK]);
    expect(
      messages(agy({ runner: "this-machine-host" }), {
        before: agy(),
        acknowledgedRisk: "antigravity-local",
      }),
    ).toEqual([]);
  });
  test("an agent actor's Host write is a human-only refusal", () => {
    expect(
      messages(agy({ runner: "this-machine-host" }), {
        actor: agent,
        before: agy({ runner: "this-machine-host" }),
        beforeRunner: "this-machine-host",
      }),
    ).toContain("Only a human can run Antigravity on a Host runner.");
  });
});

describe("a profile's credential", () => {
  const profile = (yaml: Record<string, unknown>, actor: Actor) =>
    validateConfigWrite({
      target: "profile",
      name: "designer",
      persistent: false,
      before: null,
      after: doc({ description: "Designs.", harness: "codex", ...yaml }),
      actor,
      refs: refs(),
      localKits: new Set(),
      runners: runners.on,
    });
  test.each([
    ["human", human],
    ["agent", agent],
  ])("a profile naming a credential of its own harness is accepted (%s)", (_w, actor) => {
    expect(profile({ credential: "team-key" }, actor)).toEqual([]);
  });
  test.each([
    ["human", human],
    ["agent", agent],
  ])(
    "a profile naming a credential of another harness is refused at credential (%s)",
    (_w, actor) => {
      expect(profile({ credential: "team-max" }, actor)).toEqual([
        {
          severity: "error",
          file: "profile.yaml",
          path: "credential",
          message: "team-max is a Claude Code credential; profile designer runs on Codex.",
        },
      ]);
    },
  );
  test("a profile naming a missing credential is refused without echoing it", () => {
    expect(profile({ credential: "gone" }, human)).toEqual([
      {
        severity: "error",
        file: "profile.yaml",
        path: "credential",
        message: "No such credential.",
      },
    ]);
  });
});

describe("a secret an MCP server can't be given (spec 5.5)", () => {
  const withServer = (server: unknown) =>
    doc({ secrets: { GH: "github-token" } }, { mcp: { mcpServers: { gh: server } } });
  const mcpIssues = (server: unknown) =>
    check(withServer(server)).filter((i) => i.file === "mcp.json");

  test("a secret in a remote header is a warning with the remote copy", () => {
    expect(
      mcpIssues({ url: "https://x.test/mcp", headers: { Authorization: "Bearer ${GH}" } }),
    ).toEqual([
      {
        severity: "warning",
        file: "mcp.json",
        path: "mcpServers.gh.headers.Authorization",
        message: MCP_SECRET_MSG.remote,
      },
    ]);
  });

  test("a secret in args is a warning with the placement copy", () => {
    expect(mcpIssues({ command: "x", args: ["--token=${GH}"] })).toEqual([
      {
        severity: "warning",
        file: "mcp.json",
        path: "mcpServers.gh.args.0",
        message: MCP_SECRET_MSG.placement,
      },
    ]);
  });

  test("a whole-value env reference is not an issue", () => {
    expect(mcpIssues({ command: "x", env: { TOKEN: "${GH}" } })).toEqual([]);
  });

  test("the warning never blocks a save", () => {
    const issues = check(withServer({ command: "x", args: ["${GH}"] }));
    expect(issues.map((i) => i.severity)).toEqual(["warning"]);
  });
});
