// biome-ignore-all lint/suspicious/noTemplateCurlyInString: MCP files reference secrets as ${NAME}.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  BROWNIE_ENV_NAMES,
  emptyDoc,
  MCP_SECRET_MSG,
  PROFILE_FILES,
  type ProfileFile,
} from "@brownie/shared";
import { describe, expect, test } from "vitest";
import { plannedTree, type TreeView } from "../drive/trees.ts";
import { thisMachineTestRunners } from "../runners/testing/this-machine.ts";
import { hostOnlyLibrary, writeHostSkill } from "../test/library.ts";
import {
  BYPASS_NEEDS_SANDBOX,
  type ProfileTexts,
  type SecretCheck,
  type ValidationContext,
  validateEffective,
  validateProfile,
} from "./validate.ts";

const claude = mkdtempSync(path.join(tmpdir(), "claude-"));
writeHostSkill(claude, "grilling");

const ctx: ValidationContext & { mode: SecretCheck } = {
  secrets: new Set(["github-token"]),
  credentials: new Map([
    ["team-key", "codex"],
    ["team-max", "claude"],
  ]),
  kits: new Set(["github"]),
  library: hostOnlyLibrary(claude),
  runners: thisMachineTestRunners(),
  mode: "write",
};
/** The same, with This machine (Host) turned off on the server. */
const hostOff = { ...ctx, runners: thisMachineTestRunners({ allowHostRunners: () => false }) };

/** A profile: its documents, and its trees (`skills/`, `files/`) as a drive folder would show them. */
type Fixture = { texts: ProfileTexts; tree: TreeView };

function dirWith(files: Record<string, string>): Fixture {
  const texts: ProfileTexts = {};
  const paths: string[] = [];
  for (const [f, c] of Object.entries(files)) {
    if ((PROFILE_FILES as readonly string[]).includes(f)) texts[f as ProfileFile] = c;
    else paths.push(f);
  }
  return { texts, tree: plannedTree(paths) };
}

/** A tree where `links` are links (a drive shows them as kind "link") over the files of `files`. */
function withLinks(f: Fixture, links: string[]): Fixture {
  const kindOf = (rel: string) => (links.includes(rel) ? ("link" as const) : undefined);
  return {
    texts: f.texts,
    tree: {
      stat: async (rel) => (kindOf(rel) ? { kind: "link" } : f.tree.stat(rel)),
      list: async (rel) => {
        const own = await f.tree.list(rel);
        const extra = links
          .filter((l) => l.slice(0, Math.max(l.lastIndexOf("/"), 0)) === rel)
          .map((l) => ({ name: l.slice(l.lastIndexOf("/") + 1), kind: "link" as const }));
        return [...own, ...extra];
      },
    },
  };
}

const check = (f: Fixture, name: string, c: ValidationContext & { mode: SecretCheck }) =>
  validateProfile(f.texts, f.tree, name, c);
const base = {
  "profile.yaml":
    "description: Leads.\ndisplay_name: Tech Lead\nharness: claude\nrunner: this-machine-host\n",
  "AGENTS.md": "# TL\n",
};

test("a clean profile", async () => {
  const r = await check(dirWith(base), "tech-lead", ctx);
  expect(r.issues).toEqual([]);
  expect(r.config?.runner).toBe("this-machine-host");
  expect(r.settings).toEqual({});
  expect(r.mcp).toEqual({ mcpServers: {} });
});

test.each([
  ["team-key", "codex", []],
  ["team-max", "codex", ["team-max is a Claude Code credential; profile tech-lead runs on Codex."]],
  ["gone", "codex", ["No such credential."]],
])("a profile naming credential %s on %s: %j", async (credential, harness, messages) => {
  const r = await check(
    dirWith({
      ...base,
      "profile.yaml": `description: Leads.\nharness: ${harness}\ncredential: ${credential}\n`,
    }),
    "tech-lead",
    ctx,
  );
  expect(r.issues.map((i) => i.message)).toEqual(messages);
  expect(r.config?.credential).toBe(credential);
});

test.each([
  ["missing AGENTS.md", { "AGENTS.md": null }, /AGENTS\.md is missing/],
  ["yaml syntax", { "profile.yaml": "name: [" }, /YAML/],
  // An unknown key is never echoed in the message (it could be a pasted value); its path carries it.
  [
    "schema",
    { "profile.yaml": "harness: claude\ndescription: Leads.\ndisplay_name: X\nmodle: opus\n" },
    /^Unknown field\.$/,
  ],
  [
    "model that looks like a flag",
    {
      "profile.yaml":
        "harness: claude\ndescription: Leads.\ndisplay_name: X\nmodel: --dangerously-skip-permissions\n",
    },
    /Can't start with a dash\./,
  ],
  [
    "a profile.yaml without harness is invalid",
    { "profile.yaml": "description: Leads.\ndisplay_name: X\n" },
    /^harness: Use a harness id, like claude\.$/,
  ],
  ["a name key", { "profile.yaml": "name: tech-lead\ndescription: D.\n" }, /^Unknown field\.$/],
  [
    "a can_spawn key",
    { "profile.yaml": "harness: claude\ndescription: D.\ncan_spawn: [dev]\n" },
    /^Unknown field\.$/,
  ],
  [
    "no description",
    { "profile.yaml": "harness: claude\ndisplay_name: X\n" },
    /Add a one-line description\./,
  ],
  ["a multi-line description", { "profile.yaml": 'description: "one\\ntwo"\n' }, /One line only\./],
  [
    "a skill that hasn't been added",
    { "profile.yaml": "harness: claude\ndescription: Leads.\ndisplay_name: X\nskills: [nope]\n" },
    /^Skill nope hasn't been added in Skills\.$/,
  ],
  [
    "a skill both listed and bundled",
    {
      "profile.yaml": "harness: claude\ndescription: Leads.\ndisplay_name: X\nskills: [grilling]\n",
      "skills/grilling/SKILL.md": "x",
    },
    /^grilling is bundled here and listed from the Library: pick one\.$/,
  ],
  [
    "a projects key",
    { "profile.yaml": "harness: claude\ndescription: Leads.\ndisplay_name: X\nprojects: [web]\n" },
    /^Unknown field\.$/,
  ],
  [
    "env in settings.json",
    { "settings.json": '{"env":{"REGION":"eu"}}' },
    /^settings\.json can't hold "env": set environment in profile\.yaml\.$/,
  ],
  [
    "Brownie env in secrets",
    {
      "profile.yaml":
        "harness: claude\ndescription: Leads.\ndisplay_name: X\nsecrets:\n  BROWNIE_X: github-token\n",
    },
    /^Reserved by Brownie\.$/,
  ],
  [
    "a missing secret key, at write",
    {
      "profile.yaml":
        "harness: claude\ndescription: Leads.\ndisplay_name: X\nsecrets:\n  NPM_TOKEN: npm\n",
    },
    /^No such secret\.$/,
  ],
  ["mcp without mcpServers", { "mcp.json": "{}" }, /mcpServers/],
  ["reserved mcp server", { "mcp.json": '{"mcpServers":{"brownie":{}}}' }, /brownie/],
  ["reserved files entry", { "files/CLAUDE.md": "x" }, /files\/CLAUDE\.md/],
])("error: %s", async (_n, files, re) => {
  const dir = dirWith(
    Object.fromEntries(
      Object.entries({ ...base, ...files }).filter(([, v]) => v !== null),
    ) as Record<string, string>,
  );
  const issues = (await check(dir, "tech-lead", ctx)).issues;
  expect(issues.filter((i) => i.severity === "error").map((i) => i.message)).toContainEqual(
    expect.stringMatching(re),
  );
});

test.each([
  [
    "a missing secret key, at scan",
    {
      "profile.yaml":
        "harness: claude\ndescription: Leads.\ndisplay_name: X\nsecrets:\n  NPM_TOKEN: npm\n",
    },
    /^No such secret\.$/,
  ],
  [
    "unresolved MCP reference",
    { "mcp.json": '{"mcpServers":{"gh":{"url":"u","headers":{"A":"Bearer ${NOPE}"}}}}' },
    /^NOPE isn't a secret or env var here\.$/,
  ],
])("warning: %s", async (_n, files, re) => {
  const issues = (
    await check(dirWith({ ...base, ...files }), "tech-lead", { ...ctx, mode: "scan" })
  ).issues;
  expect(issues.filter((i) => i.severity === "warning").map((i) => i.message)).toContainEqual(
    expect.stringMatching(re),
  );
  expect(issues.filter((i) => i.severity === "error")).toEqual([]);
});

test("schema issue carries the yaml line; json issue carries line and column", async () => {
  const r = await check(
    dirWith({
      ...base,
      "profile.yaml": "harness: claude\ndescription: Leads.\ndisplay_name: X\nskills:\n  - ..\n",
    }),
    "tech-lead",
    ctx,
  );
  expect(r.issues[0]).toMatchObject({ file: "profile.yaml", line: 5 });
  const j = await check(dirWith({ ...base, "settings.json": '{\n "a": 1,\n}' }), "tech-lead", ctx);
  expect(j.issues[0]).toMatchObject({ file: "settings.json", line: 3 });
});

test("an unknown key: the message stays constant, the path and line carry the key", async () => {
  const r = await check(
    dirWith({
      ...base,
      "profile.yaml": "harness: claude\ndescription: Leads.\ndisplay_name: X\nmodle: opus\n",
    }),
    "tech-lead",
    ctx,
  );
  expect(r.issues).toEqual([
    {
      severity: "error",
      file: "profile.yaml",
      message: "Unknown field.",
      path: "profile.modle",
      line: 4,
    },
  ]);
});

const issuesOf = async (files: Record<string, string>) =>
  (await check(dirWith({ ...base, ...files }), "tech-lead", ctx)).issues;
const _messages = (issues: { message: string }[]) => issues.map((i) => i.message);

test("plugin keys a human wrote in settings.json are accepted as they are", async () => {
  const settings = JSON.stringify({
    enabledPlugins: { "p@m": true, "q@m": false },
    extraKnownMarketplaces: { m: { source: { source: "github", repo: "o/m" } } },
    syncClaudeAiPlugins: true,
  });
  expect(await issuesOf({ "settings.json": settings })).toEqual([]);
});

test("reserved files entries match case-insensitively", async () => {
  const r = await check(dirWith({ ...base, "files/claude.md": "x" }), "tech-lead", ctx);
  expect(r.issues.map((i) => i.message)).toContainEqual(expect.stringMatching(/files\/claude\.md/));
});

test("a profile file named .brownie is reserved; .factory is an ordinary file", async () => {
  const reserved = await check(dirWith({ ...base, "files/.brownie": "x" }), "tech-lead", ctx);
  expect(reserved.issues.map((i) => i.message)).toContainEqual(
    expect.stringMatching(/files\/\.brownie/),
  );
  const ordinary = await check(dirWith({ ...base, "files/.factory": "x" }), "tech-lead", ctx);
  expect(ordinary.issues.map((i) => i.message)).not.toContainEqual(
    expect.stringMatching(/files\/\.factory/),
  );
});

test("gate off: validator warns on runner: this-machine-host", async () => {
  const r = await check(dirWith(base), "tech-lead", hostOff);
  expect(r.issues).toEqual([
    {
      severity: "warning",
      file: "profile.yaml",
      message: "Host runners are turned off on this server.",
      line: 4,
      path: "profile.runner",
    },
  ]);
  const docker = dirWith({
    ...base,
    "profile.yaml":
      "description: Leads.\ndisplay_name: Tech Lead\nharness: claude\nrunner: this-machine-docker\n",
  });
  expect((await check(docker, "tech-lead", hostOff)).issues).toEqual([]);
});

test("bypass is refused on a runner that isn't sandboxed", async () => {
  const profile = (runner: string) =>
    dirWith({
      ...base,
      "profile.yaml": `description: Leads.\ndisplay_name: X\nharness: claude\nrunner: ${runner}\npermission_mode: bypass\n`,
    });
  for (const runner of ["this-machine-host", "no-such-runner"]) {
    const r = await check(profile(runner), "tech-lead", ctx);
    expect(
      r.issues.filter((i) => i.severity === "error").map((i) => [i.path, i.message]),
      runner,
    ).toEqual([["profile.permission_mode", BYPASS_NEEDS_SANDBOX]]);
  }
  expect((await check(profile("this-machine-docker"), "tech-lead", ctx)).issues).toEqual([]);
});

test("a profile image is any Docker reference: a bare local tag or a registry one", async () => {
  for (const image of ["smoke", "docker.io/library/ubuntu"]) {
    const yaml = `description: Leads.\ndisplay_name: Tech Lead\nharness: claude\nrunner: this-machine-docker\nimage: ${image}\n`;
    const r = await check(dirWith({ ...base, "profile.yaml": yaml }), "tech-lead", ctx);
    expect(r.issues).toEqual([]);
  }
});

test("a settings.json defaultMode is an error", async () => {
  const r = await check(
    dirWith({ ...base, "settings.json": '{"permissions":{"defaultMode":"dontAsk"}}' }),
    "tech-lead",
    ctx,
  );
  expect(r.issues).toEqual([
    expect.objectContaining({ severity: "error", path: "settings.permissions.defaultMode" }),
  ]);
});

test("an MCP reference to a secret or env var raises nothing", async () => {
  const files = {
    ...base,
    "profile.yaml":
      "harness: claude\ndescription: Leads.\ndisplay_name: X\nsecrets:\n  GH_TOKEN: github-token\nenv:\n  REGION: eu\n",
    "mcp.json": '{"mcpServers":{"gh":{"command":"x","env":{"T":"${GH_TOKEN}","R":"${REGION}"}}}}',
  };
  expect((await check(dirWith(files), "tech-lead", ctx)).issues).toEqual([]);
});

test("a remote server's header naming a non-secret env var raises nothing", async () => {
  const files = {
    ...base,
    "profile.yaml":
      "harness: claude\ndescription: Leads.\ndisplay_name: X\nsecrets:\n  GH_TOKEN: github-token\nenv:\n  REGION: eu\n",
    "mcp.json":
      '{"mcpServers":{"r":{"url":"https://mcp.example.com","headers":{"A":"${REGION}"}}}}',
  };
  expect((await check(dirWith(files), "tech-lead", ctx)).issues).toEqual([]);
});

test("validateProfile returns the parsed profile.yaml object", async () => {
  const r = await check(dirWith(base), "tech-lead", ctx);
  expect(r.yaml).toEqual({
    harness: "claude",
    description: "Leads.",
    display_name: "Tech Lead",
    runner: "this-machine-host",
  });
});

test("a symlinked skill folder is an error", async () => {
  const dir = withLinks(dirWith({ ...base, "skills/keep/SKILL.md": "x" }), ["skills/x"]);
  const r = await check(dir, "tech-lead", ctx);
  expect(r.issues).toEqual([
    expect.objectContaining({
      severity: "error",
      file: "skills",
      message: "skills/x must be a folder, not a link.",
    }),
  ]);
});

test("a symlinked skills folder is an error", async () => {
  const dir = withLinks(dirWith(base), ["skills"]);
  const r = await check(dir, "tech-lead", ctx);
  expect(r.issues).toEqual([
    expect.objectContaining({
      severity: "error",
      file: "skills",
      message: "skills/ must be a folder, not a link.",
    }),
  ]);
});

test("real skill folders and dotfiles in skills/ are fine", async () => {
  const dir = dirWith({ ...base, "skills/a/SKILL.md": "x", "skills/.DS_Store": "x" });
  expect((await check(dir, "tech-lead", ctx)).issues).toEqual([]);
});

test("the real skill folders come back sorted, as bundledSkills", async () => {
  const dir = dirWith({ ...base, "skills/zeta/SKILL.md": "x", "skills/alpha/SKILL.md": "x" });
  expect((await check(dir, "tech-lead", ctx)).bundledSkills).toEqual(["alpha", "zeta"]);
  expect((await check(dirWith(base), "tech-lead", ctx)).bundledSkills).toEqual([]);
});

test("an MCP server named brownie is refused as reserved; one named factory is accepted", async () => {
  const errorsOf = async (mcp: string) =>
    (await check(dirWith({ ...base, "mcp.json": mcp }), "tech-lead", ctx)).issues
      .filter((i) => i.severity === "error")
      .map((i) => i.message);
  expect(await errorsOf('{"mcpServers":{"brownie":{"command":"x"}}}')).toEqual([
    'The MCP server name "brownie" is reserved.',
  ]);
  expect(await errorsOf('{"mcpServers":{"factory":{"command":"x"}}}')).toEqual([]);
});

const baseDoc = () => ({
  ...emptyDoc(),
  yaml: {
    harness: "claude",
    description: "Dev.",
    display_name: "Dev",
    runner: "this-machine-host",
  },
});

test("validateEffective roots paths at profile., settings. and mcp.", () => {
  const doc = {
    yaml: { harness: "claude", description: "Dev.", display_name: "Dev", skills: ["nope"] },
    settings: { permissions: { defaultMode: "x" } },
    mcp: { mcpServers: { brownie: {} } },
  };
  return validateEffective(doc, ctx).then((issues) => {
    expect(issues.map((i) => i.path).sort()).toEqual([
      "mcp.mcpServers.brownie",
      "profile.skills.0",
      "settings.permissions.defaultMode",
    ]);
  });
});

test("a skill the Library lists but can't find in its folder is missing, whatever the reason", async () => {
  const library = {
    resolveSkill: async (name: string) =>
      name === "gone"
        ? { ok: false as const, reason: "missing" as const, detail: "Fetch again" }
        : { ok: false as const, reason: "not_added" as const },
  };
  const doc = {
    ...baseDoc(),
    yaml: { harness: "claude", description: "Dev.", display_name: "Dev", skills: ["gone"] },
  };
  const issues = await validateEffective(doc, { ...ctx, library });
  expect(issues.map((i) => [i.path, i.message])).toEqual([
    ["profile.skills.0", "Skill gone is missing from its folder."],
  ]);
});

test("a skill both listed and bundled is the in-layer pick-one issue (§7.2), and only that", async () => {
  const dir = dirWith({ ...base, "skills/grilling/SKILL.md": "x", "skills/mine/SKILL.md": "x" });
  const issues = await validateEffective(
    {
      ...baseDoc(),
      yaml: {
        harness: "claude",
        description: "Dev.",
        display_name: "Dev",
        skills: ["grilling", "mine", "nope"],
      },
    },
    { ...ctx, profileTree: dir.tree },
  );
  expect(issues.map((i) => [i.file, i.path, i.message])).toEqual([
    [
      "skills",
      "profile.skills.0",
      "grilling is bundled here and listed from the Library: pick one.",
    ],
    ["skills", "profile.skills.1", "mine is bundled here and listed from the Library: pick one."],
    ["profile.yaml", "profile.skills.2", "Skill nope hasn't been added in Skills."],
  ]);
});

test("validateEffective never echoes an env name that fails the name rule", async () => {
  const bad = "BROWNIE_sk-ant-SECRET0123";
  const issues = await validateEffective(
    { ...baseDoc(), yaml: { ...baseDoc().yaml, env: { [bad]: "v" } } },
    ctx,
  );
  expect(issues).toEqual([expect.objectContaining({ severity: "error", path: "profile.env" })]);
  expect(JSON.stringify(issues)).not.toContain("sk-ant");
});

// Claude Code's update switches are Brownie's. No profile can set them (a project's own settings `env` is refused
// at the start: workspace/agent-folders.test.ts runs every name in BROWNIE_ENV_NAMES).
test.each(["DISABLE_AUTOUPDATER", "DISABLE_UPDATES"])(
  "%s is a Brownie env name no profile can set",
  async (name) => {
    expect(BROWNIE_ENV_NAMES).toContain(name);
    const issues = await validateEffective(
      { ...baseDoc(), yaml: { ...baseDoc().yaml, env: { [name]: "1" } } },
      ctx,
    );
    expect(issues).toEqual([
      expect.objectContaining({ severity: "error", message: `${name} is set by Brownie.` }),
    ]);
  },
);

// Tier 1 is the same rule as a kit's and an agent's: a profile that sets one would list as valid, yet every agent
// created from it would be refused.
test("tier 1 covers process-critical names in env and MCP server env", async () => {
  const issues = await validateEffective(
    {
      ...baseDoc(),
      yaml: { ...baseDoc().yaml, env: { PATH: "/x", LD_PRELOAD: "/x.so" } },
      mcp: { mcpServers: { gh: { command: "gh", env: { HOME: "/h", CODEX_HOME: "/c" } } } },
    },
    ctx,
  );
  expect(issues.map((i) => [i.path, i.message])).toEqual([
    ["profile.env.PATH", "PATH can't be set in a configuration."],
    ["profile.env.LD_PRELOAD", "LD_PRELOAD can't be set in a configuration."],
    ["mcp.mcpServers.gh.env.HOME", "HOME can't be set in a configuration."],
    ["mcp.mcpServers.gh.env.CODEX_HOME", "CODEX_HOME is set by Brownie."],
  ]);
});

test("a malformed secrets: name is the schema's issue alone, not also a tier-1 one", async () => {
  const issues = await validateEffective(
    { ...baseDoc(), yaml: { ...baseDoc().yaml, secrets: { "my-key": "github-token" } } },
    ctx,
  );
  expect(issues.map((i) => i.message)).not.toContain("Reserved by Brownie.");
});

test("schema issues are rooted like the semantic ones; a name key is an unknown field", async () => {
  const r = await check(
    dirWith({ ...base, "profile.yaml": "name: other\ndescription: D.\n" }),
    "tech-lead",
    ctx,
  );
  expect(r.issues.map((i) => [i.path, i.message])).toEqual([["profile.name", "Unknown field."]]);
  const z = await check(
    dirWith({
      ...base,
      "profile.yaml": "harness: claude\ndescription: Leads.\ndisplay_name: X\nmodle: o\n",
    }),
    "tech-lead",
    ctx,
  );
  expect(z.issues[0]?.path).toBe("profile.modle");
});

describe("secrets: ENV: key assignments on profile.yaml", () => {
  const withSecrets = (secrets: string) =>
    dirWith({
      ...base,
      "profile.yaml": `harness: claude\ndescription: Leads.\ndisplay_name: X\nsecrets:\n${secrets}`,
    });

  test.each(["CLAUDE_CONFIG_DIR", "PATH", "HOME", "LD_PRELOAD"])(
    "%s is Reserved by Brownie. at its path, in both modes",
    async (name) => {
      for (const mode of ["write", "scan"] as const) {
        const r = await check(withSecrets(`  ${name}: github-token\n`), "tech-lead", {
          ...ctx,
          mode,
        });
        expect(r.issues).toEqual([
          expect.objectContaining({
            severity: "error",
            file: "profile.yaml",
            path: `profile.secrets.${name}`,
            message: "Reserved by Brownie.",
          }),
        ]);
      }
    },
  );

  test("HTTPS_PROXY is fine in the profile itself (tier 2 is the agent policy's)", async () => {
    const r = await check(withSecrets("  HTTPS_PROXY: github-token\n"), "tech-lead", ctx);
    expect(r.issues).toEqual([]);
  });

  test.each(["ghpabc123", "ghp_abc123"])(
    "a pasted token (%s) is refused at write and never echoed",
    async (token) => {
      const r = await check(withSecrets(`  GH_TOKEN: ${token}\n`), "tech-lead", ctx);
      const errors = r.issues.filter((i) => i.severity === "error");
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({ path: "profile.secrets.GH_TOKEN" });
      expect(errors[0]?.message).not.toContain("GH_TOKEN");
      expect(JSON.stringify(r.issues)).not.toContain(token);
    },
  );

  test.each(["sk-ant-x", "glpat-abcDEF123", `ghp_${"abc123XYZ".repeat(4)}`.slice(0, 36)])(
    "a token as an env name (%s) reaches no issue, in both modes",
    async (token) => {
      for (const mode of ["write", "scan"] as const) {
        const r = await check(withSecrets(`  ${token}: nope\n`), "tech-lead", {
          ...ctx,
          mode,
        });
        expect(r.issues.length).toBeGreaterThan(0);
        expect(JSON.stringify(r.issues)).not.toContain(token);
      }
    },
  );

  // Matches none of the redaction shapes: only the issue's shape keeps it out.
  test.each([
    ["secrets", "secrets:\n  sk-proj-AbCdEf123: GH\n"],
    ["secrets", "secrets:\n  sk-proj-AbCdEf123: github-token\n"],
    ["env", "env:\n  sk-proj-AbCdEf123: x\n"],
  ])("a token as a name in %s reaches no path or message", async (map, yaml) => {
    const dir = dirWith({
      ...base,
      "profile.yaml": `harness: claude\ndescription: Leads.\n${yaml}`,
    });
    for (const mode of ["write", "scan"] as const) {
      const r = await check(dir, "tech-lead", { ...ctx, mode });
      expect(r.issues.length).toBeGreaterThan(0);
      expect(r.issues.every((i) => i.path === `profile.${map}`)).toBe(true);
      expect(JSON.stringify(r.issues)).not.toContain("sk-proj");
      expect(JSON.stringify(r.issues)).not.toContain("AbCdEf123");
    }
  });

  test("write: a missing key is an error; scan: the same constant as a warning", async () => {
    const dir = withSecrets("  NPM_TOKEN: npm\n");
    const at = (mode: SecretCheck) =>
      check(dir, "tech-lead", { ...ctx, mode }).then((r) =>
        r.issues.map((i) => [i.severity, i.path, i.message]),
      );
    expect(await at("write")).toEqual([["error", "profile.secrets.NPM_TOKEN", "No such secret."]]);
    expect(await at("scan")).toEqual([["warning", "profile.secrets.NPM_TOKEN", "No such secret."]]);
  });

  test("the browser's proxy password names a secret: write errors, scan warns, the same constant", async () => {
    const dir = dirWith({
      ...base,
      "profile.yaml":
        "harness: claude\ndescription: Leads.\ndisplay_name: X\nbrowser:\n  enabled: true\n  proxy:\n    server: socks5://p.example.com:1080\n    password: nope\n",
    });
    const at = (mode: SecretCheck) =>
      check(dir, "tech-lead", { ...ctx, mode }).then((r) =>
        r.issues.map((i) => [i.severity, i.path, i.message]),
      );
    expect(await at("write")).toEqual([
      ["error", "profile.browser.proxy.password", "No such secret."],
    ]);
    expect(await at("scan")).toEqual([
      ["warning", "profile.browser.proxy.password", "No such secret."],
    ]);
    const known = dirWith({
      ...base,
      "profile.yaml":
        "harness: claude\ndescription: Leads.\ndisplay_name: X\nbrowser:\n  enabled: true\n  proxy:\n    server: socks5://p.example.com:1080\n    password: github-token\n",
    });
    expect((await check(known, "tech-lead", ctx)).issues).toEqual([]);
  });

  test("the same name in env and secrets is the in-layer constant", async () => {
    const r = await check(
      dirWith({
        ...base,
        "profile.yaml":
          "harness: claude\ndescription: Leads.\ndisplay_name: X\nenv:\n  GH_TOKEN: x\nsecrets:\n  GH_TOKEN: github-token\n",
      }),
      "tech-lead",
      ctx,
    );
    expect(r.issues.map((i) => [i.path, i.message])).toEqual([
      ["profile.secrets.GH_TOKEN", "Already set here: pick one."],
    ]);
  });
});

describe("kits: on profile.yaml", () => {
  test("write: a missing or invalid kit is `No such kit.` at its index; scan: the same as a warning", async () => {
    const dir = dirWith({
      ...base,
      "profile.yaml": "harness: claude\ndescription: Leads.\nkits: [github, ghost]\n",
    });
    const at = (mode: SecretCheck) =>
      check(dir, "tech-lead", { ...ctx, mode }).then((r) =>
        r.issues.map((i) => [i.severity, i.path, i.message, i.line]),
      );
    expect(await at("write")).toEqual([["error", "profile.kits.1", "No such kit.", 3]]);
    expect(await at("scan")).toEqual([["warning", "profile.kits.1", "No such kit.", 3]]);
  });

  test("a valid kit list has no issues", async () => {
    const dir = dirWith({
      ...base,
      "profile.yaml": "harness: claude\ndescription: Leads.\nkits: [github]\n",
    });
    expect((await check(dir, "tech-lead", ctx)).issues).toEqual([]);
  });
});

describe("a secret an MCP server can't be given (spec 5.5)", () => {
  const mcpIssues = async (server: unknown) => {
    const doc = {
      ...baseDoc(),
      yaml: { ...baseDoc().yaml, secrets: { GH: "github-token" } },
      mcp: { mcpServers: { gh: server } },
    };
    return (await validateEffective(doc, { ...ctx, mode: "write" })).filter(
      (i) => i.file === "mcp.json",
    );
  };

  test("a secret in a remote header is a warning with the remote copy", async () => {
    expect(
      await mcpIssues({ url: "https://x.test/mcp", headers: { Authorization: "Bearer ${GH}" } }),
    ).toEqual([
      {
        severity: "warning",
        file: "mcp.json",
        path: "mcp.mcpServers.gh.headers.Authorization",
        message: MCP_SECRET_MSG.remote,
      },
    ]);
  });

  test("a secret in args is a warning with the placement copy", async () => {
    expect(await mcpIssues({ command: "x", args: ["--token=${GH}"] })).toEqual([
      {
        severity: "warning",
        file: "mcp.json",
        path: "mcp.mcpServers.gh.args.0",
        message: MCP_SECRET_MSG.placement,
      },
    ]);
  });

  test("a whole-value env reference is not an issue", async () => {
    expect(await mcpIssues({ command: "x", env: { TOKEN: "${GH}" } })).toEqual([]);
  });

  test("the warning never blocks a save", async () => {
    const issues = await mcpIssues({ command: "x", args: ["${GH}"] });
    expect(issues.map((i) => i.severity)).toEqual(["warning"]);
  });
});

describe("antigravity.json is an Antigravity agent's own file", () => {
  const agy =
    "description: Leads.\ndisplay_name: Tech Lead\nharness: antigravity\nrunner: this-machine-host\n";
  const agyIssues = async (files: Record<string, string>) =>
    (await check(dirWith({ ...base, "profile.yaml": agy, ...files }), "tech-lead", ctx)).issues;

  test("an antigravity profile with settings.json gets the foreign-file refusal", async () => {
    expect(await agyIssues({ "settings.json": "{}" })).toContainEqual({
      severity: "error",
      file: "settings.json",
      message:
        "Antigravity agents don't use settings.json. Their permissions are in antigravity.json.",
    });
  });

  test("a claude profile with antigravity.json is refused", async () => {
    const issues = await issuesOf({ "antigravity.json": "{}" });
    expect(issues).toContainEqual({
      severity: "error",
      file: "antigravity.json",
      message:
        "Claude Code agents don't use antigravity.json. Their permissions are in settings.json.",
    });
  });

  test("antigravity.json with an unknown key is an issue", async () => {
    const issues = await agyIssues({ "antigravity.json": '{"allow":[]}' });
    expect(issues.some((i) => i.file === "antigravity.json" && i.severity === "error")).toBe(true);
  });

  test("a deny rule that isn't action(target) is an issue at deny.<n>", async () => {
    const issues = await agyIssues({ "antigravity.json": '{"deny":["nope"]}' });
    expect(issues).toContainEqual({
      severity: "error",
      file: "antigravity.json",
      path: "deny.0",
      message: "Not an Antigravity rule: use action(target), like command(rm -rf).",
    });
  });

  test("read_file(src/*.ts) is an issue: Use a folder path, not a glob.", async () => {
    const issues = await agyIssues({ "antigravity.json": '{"deny":["read_file(src/*.ts)"]}' });
    expect(issues).toContainEqual({
      severity: "error",
      file: "antigravity.json",
      path: "deny.0",
      message: "Use a folder path, not a glob.",
    });
  });

  test("a valid antigravity.json becomes the doc's settings", async () => {
    const r = await check(
      dirWith({ ...base, "profile.yaml": agy, "antigravity.json": '{"deny":["command(rm -rf)"]}' }),
      "tech-lead",
      ctx,
    );
    expect(r.issues).toEqual([]);
    expect(r.settings).toEqual({ deny: ["command(rm -rf)"] });
  });
});
