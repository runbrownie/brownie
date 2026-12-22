import { describe, expect, it } from "vitest";
import { type Layer, resolveCapabilities } from "./capabilities.ts";
import type { ConfigDoc } from "./config.ts";
import {
  DOCKER_TURNED_OFF,
  DOCKER_TURNED_ON,
  describeChanges,
  describeDocChanges,
  mergeChangeLines,
  summarizeChanges,
} from "./config-changes.ts";

const doc = (
  p: {
    yaml?: Record<string, unknown>;
    settings?: Record<string, unknown>;
    mcp?: Record<string, unknown>;
  } = {},
): ConfigDoc => ({
  yaml: p.yaml ?? {},
  settings: p.settings ?? {},
  mcp: { mcpServers: p.mcp ?? {} },
});
const diff = (a: Parameters<typeof doc>[0], b: Parameters<typeof doc>[0]) =>
  describeDocChanges(doc(a), doc(b));

describe("describeDocChanges", () => {
  it("shows a runner change (a human's switch, spec §7.1a)", () => {
    expect(
      diff({ yaml: { runner: "this-machine-docker" } }, { yaml: { runner: "this-machine-host" } }),
    ).toEqual(["runner: this-machine-docker → this-machine-host"]);
  });

  it("shows model and effort values", () => {
    expect(diff({ yaml: { model: "sonnet" } }, { yaml: { model: "opus" } })).toEqual([
      "model: sonnet → opus",
    ]);
    expect(diff({ yaml: { effort: "low" } }, { yaml: { effort: "high" } })).toEqual([
      "effort: low → high",
    ]);
  });

  it("shows numbers", () => {
    expect(
      diff({ yaml: { warm_window_minutes: 70 } }, { yaml: { warm_window_minutes: 30 } }),
    ).toEqual(["warm window: 70 → 30 min"]);
  });

  it("names added, removed and re-keyed secrets, never keys", () => {
    const lines = describeDocChanges(
      doc({ yaml: { secrets: { GH_TOKEN: "key-one", OLD: "k" } } }),
      doc({ yaml: { secrets: { GH_TOKEN: "key-two", NEW: "k" } } }),
    );
    expect(lines).toEqual(
      ["added secret NEW", "removed secret OLD", "secret GH_TOKEN now uses another key"].sort(),
    );
    expect(lines.join(" ")).not.toMatch(/key-/);
  });
  it("treats inherited property names as absent, not present", () => {
    const lines = describeDocChanges(
      doc({ yaml: { secrets: {} } }),
      doc({ yaml: { secrets: { constructor: "k" } } }),
    );
    expect(lines.join("\n")).toContain("added secret constructor");
  });

  it("names added and removed skills and secrets", () => {
    expect(
      diff(
        {
          yaml: { skills: ["tdd"], secrets: { GH_TOKEN: "a" } },
        },
        {
          yaml: { skills: ["release"], secrets: {} },
        },
      ),
    ).toEqual(["added skill release", "removed secret GH_TOKEN", "removed skill tdd"]);
  });

  it("shows permission rules in backticks and trust notes without a value", () => {
    const lines = diff(
      {
        settings: {
          permissions: { allow: [], deny: ["Bash(rm:*)"] },
          autoMode: { environment: [] },
        },
      },
      {
        settings: {
          permissions: { allow: ["Bash(git push:*)"], deny: [] },
          autoMode: { environment: ["prod key is sk-ant-api03-SECRETNOTE"] },
        },
      },
    );
    expect(lines).toEqual([
      "added allow rule `Bash(git push:*)`",
      "added trust note",
      "removed deny rule `Bash(rm:*)`",
    ]);
    expect(lines.join("\n")).not.toContain("sk-ant");
  });

  it("autoMode soft_deny and hard_deny are deny rules", () => {
    expect(
      diff(
        { settings: { autoMode: { soft_deny: ["a"] } } },
        { settings: { autoMode: { soft_deny: ["a", "b"], hard_deny: ["c"] } } },
      ),
    ).toEqual(["added deny rule `b`", "added deny rule `c`"]);
  });

  it("env changes name the variable and never its value", () => {
    const lines = diff(
      { yaml: { env: { LOG_LEVEL: "info", OLD: "ghp_oldSecretToken1234567890abcdef" } } },
      {
        yaml: {
          env: { LOG_LEVEL: "debug", NEW: "sk-ant-api03-newSecretValue0123456789" },
        },
      },
    );
    expect(lines).toEqual(["env LOG_LEVEL changed", "env NEW added", "env OLD removed"]);
    const text = lines.join("\n");
    for (const v of ["debug", "info", "ghp_", "sk-ant"]) expect(text).not.toContain(v);
  });

  it("names the credential, projects, may_spawn and permission mode changes", () => {
    expect(
      diff(
        { yaml: { credential: "work", projects: ["a"], may_spawn: ["dev"] } },
        {
          yaml: {
            credential: "team",
            projects: ["b"],
            may_spawn: ["designer"],
            permission_mode: "bypass",
          },
        },
      ),
    ).toEqual([
      "added project b",
      "credential: work → team",
      "may spawn: added designer",
      "may spawn: removed dev",
      "permission mode: default → bypass",
      "removed project a",
    ]);
  });

  it("a settings.json env is any other settings key: its name, never its value", () =>
    expect(diff({}, { settings: { env: { A: "sk-ant-x" } } })).toEqual([
      "settings key env changed",
    ]));

  it("MCP changes name the server and never command, args, URL or headers", () => {
    const lines = diff(
      {
        mcp: {
          github: {
            command: "npx",
            args: ["gh", "--token", "ghp_abcdefghijklmnopqrstuvwxyz0123456789"],
          },
          gone: { type: "http", url: "https://old.example.com/mcp" },
        },
      },
      {
        mcp: {
          github: {
            type: "http",
            url: "https://api.example.com/mcp",
            headers: { Authorization: "Bearer sk-ant-api03-abcdef" },
          },
          fresh: { command: "node", args: ["--token", "ghp_zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"] },
        },
      },
    );
    expect(lines).toEqual([
      "MCP server fresh added",
      "MCP server github changed",
      "MCP server gone removed",
    ]);
    const text = lines.join("\n");
    for (const v of ["https", "--token", "Bearer", "ghp_", "sk-ant", "npx"])
      expect(text).not.toContain(v);
  });

  it("an unknown settings key shows its name, never its value", () => {
    const lines = diff(
      { settings: { apiKeyHelper: "echo sk-ant-api03-one", hooks: { a: 1 } } },
      { settings: { apiKeyHelper: "echo sk-ant-api03-two", hooks: { a: 2 } } },
    );
    expect(lines).toEqual(["settings key apiKeyHelper changed", "settings key hooks changed"]);
    expect(lines.join("\n")).not.toContain("sk-ant");
  });

  it("other permissions and autoMode keys give a settings key line, not a value", () => {
    expect(
      diff(
        { settings: { permissions: { ask: ["Bash(a)"] } } },
        { settings: { permissions: { ask: ["Bash(b)"] }, autoMode: { custom: "x" } } },
      ),
    ).toEqual(["settings key autoMode changed", "settings key permissions changed"]);
  });

  it("shows image and permission mode", () => {
    expect(
      diff(
        { yaml: { image: "a", permission_mode: "auto" } },
        { yaml: { image: "b", permission_mode: "bypass" } },
      ),
    ).toEqual(["image: a → b", "permission mode: auto → bypass"]);
  });

  it("shows the Browser setting turned on or off (a restart-class change, spec §9)", () => {
    expect(diff({}, { yaml: { browser: { enabled: true } } })).toEqual(["browser: off → on"]);
    expect(
      diff({ yaml: { browser: { enabled: true } } }, { yaml: { browser: { enabled: false } } }),
    ).toEqual(["browser: on → off"]);
    expect(diff({ yaml: { browser: { enabled: true } } }, {})).toEqual(["browser: on → off"]);
    expect(diff({}, { yaml: { browser: { enabled: false } } })).toEqual([]);
  });

  it("shows the Docker inside setting turned on or off", () => {
    expect(diff({}, { yaml: { docker: { enabled: true } } })).toEqual(["docker inside: off → on"]);
    expect(
      diff({ yaml: { docker: { enabled: true } } }, { yaml: { docker: { enabled: false } } }),
    ).toEqual(["docker inside: on → off"]);
    expect(diff({ yaml: { docker: { enabled: true } } }, {})).toEqual(["docker inside: on → off"]);
    expect(diff({}, { yaml: { docker: { enabled: false } } })).toEqual([]);
  });

  it("names a browser proxy change without its server, username or secret", () => {
    const proxy = { server: "socks5://10.0.0.1:1080", username: "bob", password: "PW" };
    const on = (p?: Record<string, unknown>) => ({
      yaml: { browser: { enabled: true, ...(p ? { proxy: p } : {}) } },
    });
    expect(diff(on(), on(proxy))).toEqual(["browser proxy added"]);
    expect(diff(on(proxy), on())).toEqual(["browser proxy removed"]);
    const changed = diff(on(proxy), on({ ...proxy, server: "http://10.0.0.2:8080" }));
    expect(changed).toEqual(["browser proxy changed"]);
    expect(changed.join()).not.toMatch(/10\.0\.0|bob|PW/);
    expect(summarizeChanges(["browser: off → on", "browser proxy added"])).toBe(
      "browser, browser proxy",
    );
  });

  it("ignores keys that never reach a running agent", () => {
    expect(
      diff(
        {
          yaml: {
            name: "a",
            display_name: "A",
            description: "d",
          },
        },
        {
          yaml: {
            name: "b",
            display_name: "B",
            description: "e",
          },
        },
      ),
    ).toEqual([]);
  });

  it("gives [] for identical docs", () => {
    const d = doc({
      yaml: { model: "a", skills: ["x"] },
      settings: { env: { A: "1" }, permissions: { allow: ["R"] } },
      mcp: { s: { command: "c" } },
    });
    expect(describeDocChanges(d, structuredClone(d))).toEqual([]);
  });

  it("is sorted and stable", () => {
    const a = doc();
    const b = doc({
      yaml: { model: "m", skills: ["z", "a"] },
      settings: { env: { B: "1", A: "1" } },
    });
    const lines = describeDocChanges(a, b);
    expect(lines).toEqual([...lines].sort());
    expect(describeDocChanges(a, b)).toEqual(lines);
  });

  it("keeps a rule with a newline on one line", () => {
    const lines = diff({}, { settings: { permissions: { allow: ["a\nb"] } } });
    expect(lines).toEqual(["added allow rule `a b`"]);
  });
});

describe("summarizeChanges", () => {
  it("gives the short form", () =>
    expect(
      summarizeChanges([
        "model: a → b",
        "added skill x",
        "added allow rule `a`",
        "removed deny rule `b`",
      ]),
    ).toBe("model, 1 skill, 2 rules"));

  it("names three kinds then counts the rest", () =>
    expect(
      summarizeChanges([
        "added allow rule `a`",
        "added secret S",
        "added skill s",
        "effort: a → b",
        "env A changed",
        "image: a → b",
      ]),
    ).toBe("1 rule, 1 secret, 1 skill and 3 more"));

  it("keeps multi-word scalar labels whole", () =>
    expect(
      summarizeChanges([
        "warm window: 70 → 30 min",
        "max live spawns: 5 → 1",
        "permission mode: auto → bypass",
      ]),
    ).toBe("warm window, max live spawns, permission mode"));

  it("names may spawn, project and persona kinds", () =>
    expect(summarizeChanges(["may spawn: added x", "added project p", "persona changed"])).toBe(
      "may spawn, 1 project, persona",
    ));

  it("is empty for no lines", () => expect(summarizeChanges([])).toBe(""));
});

describe("describeChanges with the Library", () => {
  const side = (skills: Record<string, string>, d = doc()) => ({ doc: d, library: { skills } });
  const sha = (c: string) => `github:${c.repeat(40)}`;

  it("shows a repin of a GitHub skill with short hashes", () => {
    expect(describeChanges(side({ x: sha("a") }), side({ x: sha("e") }))).toEqual([
      "skill x updated aaaaaaa → eeeeeee",
    ]);
  });

  it("shows a change of source kind", () => {
    expect(describeChanges(side({ x: "host" }), side({ x: sha("a") }))).toEqual([
      "skill x now from GitHub",
    ]);
    expect(describeChanges(side({ x: sha("a") }), side({ x: "folder" }))).toEqual([
      "skill x now from a folder",
    ]);
  });

  it("a library-only difference is non-empty while the docs are equal", () => {
    const same = doc({ yaml: { skills: ["x"] } });
    expect(describeDocChanges(same, same)).toEqual([]);
    expect(describeChanges(side({ x: sha("a") }, same), side({ x: sha("b") }, same))).not.toEqual(
      [],
    );
  });

  it("an unchanged ref, a skill that can't be resolved on a side and a one-sided name show nothing", () => {
    expect(describeChanges(side({ x: sha("a") }), side({ x: sha("a") }))).toEqual([]);
    expect(describeChanges(side({ x: sha("a") }), side({ x: "missing" }))).toEqual([]);
    expect(describeChanges(side({ x: "missing" }), side({ x: sha("a") }))).toEqual([]);
    expect(describeChanges(side({}), side({ x: sha("a") }))).toEqual([]);
  });

  it("merges the doc's lines with the library's, sorted", () => {
    const lines = describeChanges(
      side({ x: sha("a") }, doc({ yaml: { model: "a" } })),
      side({ x: sha("b") }, doc({ yaml: { model: "b" } })),
    );
    expect(lines).toEqual(["model: a → b", "skill x updated aaaaaaa → bbbbbbb"]);
  });

  it("names a persona change, never its text, when both sides carry one", () => {
    const withPersona = (persona: string | null) => ({ ...side({}), persona });
    expect(describeChanges(withPersona("You review UI."), withPersona("You write code."))).toEqual([
      "persona changed",
    ]);
    expect(describeChanges(withPersona(null), withPersona("x"))).toEqual(["persona changed"]);
    expect(describeChanges(withPersona("x"), withPersona("x"))).toEqual([]);
    expect(describeChanges(side({}), withPersona("x"))).toEqual([]);
  });

  it("summarizes library lines under skills", () => {
    expect(summarizeChanges(["skill x updated aaaaaaa → bbbbbbb", "skill y now from GitHub"])).toBe(
      "2 skills",
    );
  });
});

describe("describeChanges with capabilities (what kits add)", () => {
  const kit = (o: Partial<Omit<Layer, "source">> = {}, name = "github"): Layer => ({
    source: name === "default" ? { kind: "default" } : { kind: "kit", name },
    env: {},
    secrets: {},
    git: {},
    mcpServers: {},
    skills: [],
    projects: [],
    ...o,
  });
  const own = (o: Partial<Omit<Layer, "source">> = {}): Layer => ({
    ...kit(o),
    source: { kind: "own" },
  });
  const side = (...layers: Layer[]) => ({
    doc: doc(),
    library: { skills: {} },
    capabilities: resolveCapabilities(layers),
  });
  const VALUE = "lit-VALUE-never-shown";

  it("names a kit's added, removed and re-keyed secrets, its env, MCP servers, skills and projects by name only", () => {
    const before = side(
      kit({
        env: { KEEP: "a", GONE: VALUE, FLIP: VALUE },
        secrets: { OLD: "k1", MOVED: "k1" },
        mcpServers: { gh: { url: VALUE } },
        skills: [{ name: "tdd", kind: "library" }],
        projects: ["app"],
      }),
    );
    const after = side(
      kit({
        env: { KEEP: VALUE, ADDED: VALUE },
        secrets: { NEW: "k2", MOVED: "k2", FLIP: "k3" },
        mcpServers: { gh: { url: "zq-url" }, jira: { url: VALUE } },
        skills: [
          { name: "tdd", kind: "bundled", dir: "/x" },
          { name: "gh", kind: "library" },
        ],
        projects: ["web"],
      }),
    );
    const lines = describeChanges(before, after);
    expect(lines).toEqual(
      [
        "added secret NEW",
        "removed secret OLD",
        "secret MOVED now uses another key",
        "env FLIP changed",
        "env KEEP changed",
        "env ADDED added",
        "env GONE removed",
        "MCP server gh changed",
        "MCP server jira added",
        "added skill gh",
        "skill tdd now from another source",
        "added project web",
        "removed project app",
      ].sort(),
    );
    const text = lines.join("\n");
    for (const v of [VALUE, "k1", "k2", "k3", "zq-url", "/x"]) expect(text).not.toContain(v);
    expect(summarizeChanges(["added secret NEW"])).toBe("1 secret");
  });

  it("leaves a key the agent's own config wins on either side to the doc's lines", () => {
    const before = side(kit({ env: { X: "a" }, secrets: { S: "k" } }), own({ env: { X: "o" } }));
    const after = side(kit({ env: { X: "b" } }), own({ env: { X: "o" }, secrets: { S: "k" } }));
    expect(describeChanges(before, after)).toEqual([]);
  });

  it("a change of winning source alone is no line; one side without capabilities compares none", () => {
    const a = side(kit({ env: { X: "a" } }, "default"));
    const b = side(kit({ env: { X: "a" } }));
    expect(describeChanges(a, b)).toEqual([]);
    expect(describeChanges({ doc: doc(), library: { skills: {} } }, b)).toEqual([]);
  });
});

describe("the Docker inside change line", () => {
  it.each([
    ["on", { enabled: false }, { enabled: true }, DOCKER_TURNED_ON],
    ["off", { enabled: true }, { enabled: false }, DOCKER_TURNED_OFF],
  ])("turning it %s is summarised under the label docker inside", (_name, from, to, line) => {
    const lines = describeDocChanges(
      doc({ yaml: { docker: from } }),
      doc({ yaml: { docker: to } }),
    );
    expect(lines).toEqual([line]);
    expect(summarizeChanges(lines)).toBe("docker inside");
  });
});

describe("mergeChangeLines", () => {
  it.each([
    ["a setting turned on and off again", [DOCKER_TURNED_ON], [DOCKER_TURNED_OFF]],
    ["an image changed and changed back", ["image: a → b"], ["image: b → a"]],
    [
      "a unit-suffixed value changed back",
      ["warm window: 5 → 10 min"],
      ["warm window: 10 → 5 min"],
    ],
    [
      "a skill updated and updated back",
      ["skill x updated a1b2c3d → e4f5a6b"],
      ["skill x updated e4f5a6b → a1b2c3d"],
    ],
    ["a skill added then removed", ["added skill x"], ["removed skill x"]],
    ["an env added then removed", ["env K added"], ["env K removed"]],
    ["a proxy added then removed", ["browser proxy added"], ["browser proxy removed"]],
    ["a may-spawn entry added then removed", ["may spawn: added dev"], ["may spawn: removed dev"]],
  ])("drops %s, leaving nothing", (_, pending, incoming) => {
    expect(mergeChangeLines(pending, incoming)).toEqual([]);
  });

  it.each([
    ["an env added, changed, then removed", ["env K added"], ["env K changed", "env K removed"]],
    [
      "a secret added, re-keyed, then removed",
      ["added secret K"],
      ["secret K now uses another key", "removed secret K"],
    ],
    [
      "a skill added, updated, then removed",
      ["added skill x"],
      ["skill x now from GitHub", "removed skill x"],
    ],
  ])("drops %s, with the lines about it in between", (_, pending, incoming) => {
    expect(mergeChangeLines(pending, incoming)).toEqual([]);
  });

  it.each([
    ["trust notes, which name no note", ["added trust note"], ["removed trust note"]],
    ["deny rules, which name no list", ["added deny rule `x`"], ["removed deny rule `x`"]],
  ])("never cancels %s", (_, pending, incoming) => {
    expect(mergeChangeLines(pending, incoming)).toEqual([...pending, ...incoming].sort());
  });

  it("composes only lines of a known setting: other arrows unite as they are", () => {
    const lines = ["settings key a → b changed", "settings key c → d changed"];
    expect(mergeChangeLines([lines[0] ?? ""], [lines[1] ?? ""])).toEqual(lines);
  });

  it("compares a unit only on the setting that has it", () => {
    expect(mergeChangeLines(["model: x → y"], ["model: y → x min"])).toEqual(["model: x → x min"]);
  });

  it("composes two changes of one setting into its net change", () => {
    expect(mergeChangeLines(["model: a → b"], ["model: b → c"])).toEqual(["model: a → c"]);
  });

  it("keeps the other lines when one flip cancels out", () => {
    expect(
      mergeChangeLines([DOCKER_TURNED_ON, "added skill x"], [DOCKER_TURNED_OFF, "env K changed"]),
    ).toEqual(["added skill x", "env K changed"]);
  });

  it("keeps a removal followed by an addition, whose value may differ", () => {
    expect(mergeChangeLines(["removed skill x"], ["added skill x"])).toEqual([
      "added skill x",
      "removed skill x",
    ]);
  });

  it("unites lines that don't cancel, once each, sorted", () => {
    expect(mergeChangeLines(["b change", "a change"], ["c change", "a change"])).toEqual([
      "a change",
      "b change",
      "c change",
    ]);
  });
});
