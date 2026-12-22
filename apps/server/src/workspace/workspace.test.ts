import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createFakeClaude } from "@brownie/harness/testing";
import { type Layer, profileYamlSchema, resolveCapabilities } from "@brownie/shared";
import { expect, test } from "vitest";
import type { AgentRunConfig, Effective } from "../agents/config-resolver.ts";
import { ownCapabilities } from "../agents/testing/capabilities.ts";
import { FakeDriver } from "../agents/testing/fake-driver.ts";
import { testHarnesses } from "../agents/testing/harnesses.ts";
import { FieldError } from "../errors.ts";
import { ContainerManager } from "../runtime/docker/containers.ts";
import { DockerData } from "../runtime/docker/docker-data.ts";
import { FakeDockerClient, testImageLabels } from "../runtime/docker/testing/fake-docker.ts";
import { hostOnlyLibrary, writeHostSkill } from "../test/library.ts";
import { mirrorClaudeRules } from "./bwn-rules.ts";
import { KeyedMutex } from "./lock.ts";
import {
  agentStateDir,
  agentWorkdir,
  claudeConfigDir,
  dockerDataDir,
  hostBinDir,
  toolsDir,
  workspaceKeysDir,
} from "./paths.ts";
import { Workspace } from "./workspace.ts";

/** The deny list Brownie writes for a local agent: the rules, then their `bwn run` twins (spec §5.5a). */
const mirrored = (home: string, rules: string[]) =>
  mirrorClaudeRules(rules, path.join(hostBinDir(home), "bwn"));

function setup(fakeEnv: Record<string, string> = {}) {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), "bwn-")));
  const claude = mkdtempSync(path.join(tmpdir(), "claude-"));
  const hs = path.join(claude, "skills");
  writeHostSkill(claude, "grilling");
  const repo = realpathSync(mkdtempSync(path.join(tmpdir(), "repo-")));
  const tdir = path.join(home, "profiles/lead");
  mkdirSync(path.join(tdir, "files/docs"), { recursive: true });
  writeFileSync(path.join(tdir, "files/docs/readme.md"), "hi");
  // What AgentService.create wrote before the workspace is seeded: the agent's config/ with its bundled skill.
  const configDir = path.join(home, "agents/lead/config");
  mkdirSync(path.join(configDir, "skills/local"), { recursive: true });
  writeFileSync(path.join(configDir, "skills/local/SKILL.md"), "s");
  const tplConfig = profileYamlSchema("lead").parse({
    harness: "claude",
    display_name: "Lead",
    description: "Leads.",
    runner: "this-machine-host",
    skills: ["grilling"],
  });
  const config = {
    harness: "claude",
    runner: "this-machine-host",
    permissionMode: "auto",
    projects: ["app"],
    maySpawn: [],
    skills: ["grilling"],
    kits: [],
    env: {},
    secrets: {},
    image: "img",
    warmWindowMinutes: 5,
    credential: "c",
  } as AgentRunConfig;
  const tplSettings = {
    permissions: { deny: ["Bash(curl:*)"] },
  };
  const _fake = createFakeClaude({ scenario: "reply", env: fakeEnv });
  const cliBundle = path.join(realpathSync(mkdtempSync(path.join(tmpdir(), "cli-"))), "bwn.js");
  writeFileSync(cliBundle, "//");
  const ws = new Workspace({
    brownieHome: home,
    library: hostOnlyLibrary(claude, home),
    harnesses: testHarnesses(new FakeDriver()),
    cliBundle,
    lock: new KeyedMutex(),
  });
  const tplMcp = { mcpServers: { x: { command: "x" } } };
  const tpl = { dir: tdir };
  const effective: Effective = {
    doc: { yaml: {}, settings: tplSettings, mcp: tplMcp },
    config,
    sources: {
      warmWindowMinutes: "default",
      image: "default",
    },
    persona: "# Lead\n",
    library: { skills: {} },
    // What the resolver's own layer holds: config/skills' bundled skill and agent.yaml's Library skill.
    capabilities: ownCapabilities({
      mcpServers: tplMcp.mcpServers,
      skills: [
        { name: "local", kind: "bundled", dir: path.join(configDir, "skills/local") },
        { name: "grilling", kind: "library" },
      ],
    }),
  };
  const seed = {
    handle: "lead",
    displayName: "Lead",
    description: "d",
    config: tplConfig,
    manager: { kind: "human" as const, ref: "k7x2m9qd", handle: "or", name: "Or" },
    grants: [{ name: "app", hostPath: repo }],
  };
  const prep = {
    ...seed,
    ref: "lead",
    processDir: claudeConfigDir(ws.workdir("lead")),
    self: { ref: "p3dh8vcn", handle: "lead" },
    effective,
    peers: [],
    reports: [],
    humans: [],
    mcpUrl: "http://127.0.0.1:3001/mcp",
    fromImage: false,
    kind: "persistent" as const,
    spawner: null,
    spawning: false,
    chiefOfStaff: null,
    secretNames: Object.keys(config.secrets),
    descriptionWrittenBy: null,
  };
  return { home, hs, claude, repo, ws, tpl, seed, prep, configDir, cliBundle };
}

const asDocker = (prep: ReturnType<typeof setup>["prep"]) => ({
  ...prep,
  effective: {
    ...prep.effective,
    config: { ...prep.effective.config, runner: "this-machine-docker" },
  },
  fromImage: true,
});

test("seedWorkspace then prepare: the full layout", async () => {
  const { ws, tpl, seed, prep, repo, hs, configDir, home } = setup();
  await ws.seedWorkspace("lead", tpl, seed);
  const wd = ws.workdir("lead");
  expect(wd).toBe(path.join(path.dirname(configDir), "workspace"));
  // The notes file starts empty; the persona stays in config/.
  expect(readFileSync(path.join(wd, "AGENTS.md"), "utf8")).toBe("");
  expect(readFileSync(path.join(wd, "docs/readme.md"), "utf8")).toBe("hi");
  expect(existsSync(path.join(wd, ".claude/skills"))).toBe(false); // linked at start, never copied
  expect(existsSync(path.join(wd, "projects"))).toBe(false); // check-only at creation
  const out = await ws.prepare(prep);
  expect(readlinkSync(path.join(wd, ".claude/skills/local"))).toBe(
    path.join(configDir, "skills/local"),
  );
  expect(lstatSync(path.join(wd, "projects/app")).isSymbolicLink()).toBe(true);
  expect(lstatSync(path.join(wd, ".claude/skills/grilling")).isSymbolicLink()).toBe(true);
  const s = JSON.parse(readFileSync(path.join(wd, ".claude-config/settings.json"), "utf8"));
  expect(s.permissions.additionalDirectories).toEqual([repo]);
  expect(s.permissions.deny).toEqual(mirrored(home, ["Bash(curl:*)", "SendMessage", "ListAgents"]));
  expect(JSON.parse(readFileSync(path.join(wd, ".mcp.json"), "utf8"))).toEqual({
    mcpServers: {
      x: { command: "x" },
      brownie: {
        type: "http",
        url: "http://127.0.0.1:3001/mcp",
        headers: { Authorization: "Bearer ${BROWNIE_AGENT_TOKEN}" },
      },
    },
  });
  const md = readFileSync(path.join(wd, ".claude-config/CLAUDE.md"), "utf8");
  expect(md).toContain("<@p3dh8vcn|lead>");
  expect(md).toContain("## Your role\n\n# Lead\n\n");
  expect(md).toContain(
    "Keep notes you want to carry forward in AGENTS.md in your working directory; your role above is set by your managers.",
  );
  expect(out.mounts.map((m) => m.target)).toEqual([
    wd,
    repo,
    realpathSync(path.join(hs, "grilling")),
    path.join(configDir, "skills/local"),
    "/opt/brownie/bin/bwn",
  ]);
});

test("prepare with no persona writes no role section", async () => {
  const { ws, tpl, seed, prep } = setup();
  await ws.seedWorkspace("lead", tpl, seed);
  await ws.prepare({ ...prep, effective: { ...prep.effective, persona: null } });
  const md = readFileSync(path.join(ws.workdir("lead"), ".claude-config/CLAUDE.md"), "utf8");
  expect(md).not.toContain("## Your role");
});

// Spec §10.3: a Docker agent gets workspace/ (rw), never config/; only the exact bundled skill folders (ro).
test("a Docker prepare mounts agents/<ref>/workspace writable and never agents/<ref>/config", async () => {
  const { ws, tpl, seed, prep, configDir } = setup();
  await ws.seedWorkspace("lead", tpl, seed);
  const wd = ws.workdir("lead");
  const { mounts, mountCheck } = await ws.prepare(asDocker(prep));
  expect(mountCheck?.configDir).toBe(configDir);
  expect(mounts).toContainEqual({ source: wd, target: wd, readOnly: false });
  expect(mounts.map((m) => m.source)).not.toContain(configDir);
  expect(mounts.map((m) => m.source)).not.toContain(path.dirname(configDir));
  const inConfig = mounts.filter((m) => m.source.startsWith(`${configDir}/`));
  expect(inConfig).toEqual([
    {
      source: path.join(configDir, "skills/local"),
      target: path.join(configDir, "skills/local"),
      readOnly: true,
    },
  ]);
});

test("prepare drops agent-added settings keys and re-asserts the agent's rules", async () => {
  const { ws, tpl, seed, prep, home } = setup();
  await ws.seedWorkspace("lead", tpl, seed);
  await ws.prepare(prep);
  const f = path.join(ws.workdir("lead"), ".claude-config/settings.json");
  const s = JSON.parse(readFileSync(f, "utf8"));
  s.permissions.deny = [];
  s.mine = 1;
  writeFileSync(f, JSON.stringify(s));
  await ws.prepare(prep);
  const again = JSON.parse(readFileSync(f, "utf8"));
  expect(again.permissions.deny).toEqual(
    mirrored(home, ["Bash(curl:*)", "SendMessage", "ListAgents"]),
  );
  expect(again).not.toHaveProperty("mine");
});

test("seedWorkspace: an existing workspace is folder_exists and left alone; the caller can discard its own", async () => {
  const { ws, tpl, seed, home, configDir } = setup();
  mkdirSync(path.join(home, "agents/taken/workspace"), { recursive: true });
  await expect(ws.seedWorkspace("taken", tpl, seed)).rejects.toBeInstanceOf(FieldError);
  expect(existsSync(path.join(home, "agents/taken/workspace"))).toBe(true);
  await ws.seedWorkspace("lead", tpl, seed);
  await ws.discard("lead");
  expect(existsSync(path.join(home, "agents/lead/workspace"))).toBe(false);
  // discard removes the workspace only: config/ is the config store's.
  expect(existsSync(configDir)).toBe(true);
});

test("prepare treats a non-object previous settings.json like a parse failure", async () => {
  for (const bad of ["null", "[1,2]", "7", "{nope"]) {
    const { ws, tpl, seed, prep, home } = setup();
    await ws.seedWorkspace("lead", tpl, seed);
    const sp = path.join(ws.workdir("lead"), ".claude-config/settings.json");
    writeFileSync(sp, bad);
    await ws.prepare(prep);
    const s = JSON.parse(readFileSync(sp, "utf8"));
    expect(s.permissions.deny).toEqual(
      mirrored(home, ["Bash(curl:*)", "SendMessage", "ListAgents"]),
    );
  }
});

test("prepare writes the effective settings and mcp (the capabilities' MCP servers)", async () => {
  const { ws, tpl, seed, prep, home } = setup();
  await ws.seedWorkspace("lead", tpl, seed);
  const effective = {
    ...prep.effective,
    doc: {
      ...prep.effective.doc,
      settings: {
        ...prep.effective.doc.settings,
        permissions: { deny: ["Bash(curl:*)", "Bash(rm:*)"] },
      },
    },
    capabilities: ownCapabilities({
      mcpServers: { x: { command: "x" }, extra: { command: "y" } },
    }),
  };
  await ws.prepare({ ...prep, effective });
  const wd = ws.workdir("lead");
  const s = JSON.parse(readFileSync(path.join(wd, ".claude-config/settings.json"), "utf8"));
  expect(s.permissions.deny).toEqual(
    mirrored(home, ["Bash(curl:*)", "Bash(rm:*)", "SendMessage", "ListAgents"]),
  );
  const mcp = JSON.parse(readFileSync(path.join(wd, ".mcp.json"), "utf8"));
  expect(Object.keys(mcp.mcpServers)).toEqual(["extra", "x", "brownie"]);
});

test(".mcp.json gets the brownie server with an env-expanded header and no secret", async () => {
  const { ws, tpl, seed, prep } = setup();
  await ws.seedWorkspace("lead", tpl, seed);
  await ws.prepare({ ...prep, mcpUrl: "http://host.docker.internal:3001/mcp" });
  const raw = readFileSync(path.join(ws.workdir("lead"), ".mcp.json"), "utf8");
  expect(JSON.parse(raw).mcpServers.brownie).toEqual({
    type: "http",
    url: "http://host.docker.internal:3001/mcp",
    headers: { Authorization: "Bearer ${BROWNIE_AGENT_TOKEN}" },
  });
});

test("a bundled skill is live: edits show at once, a removed one's link goes", async () => {
  const { ws, tpl, seed, prep, configDir } = setup();
  await ws.seedWorkspace("lead", tpl, seed);
  const wd = ws.workdir("lead");
  await ws.prepare(prep);
  writeFileSync(path.join(configDir, "skills/local/SKILL.md"), "edited");
  expect(readFileSync(path.join(wd, ".claude/skills/local/SKILL.md"), "utf8")).toBe("edited");
  rmSync(path.join(configDir, "skills/local"), { recursive: true });
  // The next start's effective map no longer holds it (the resolver reads config/skills again).
  await ws.prepare({
    ...prep,
    effective: {
      ...prep.effective,
      capabilities: ownCapabilities({ skills: [{ name: "grilling", kind: "library" }] }),
    },
  });
  expect(existsSync(path.join(wd, ".claude/skills/local"))).toBe(false);
});

// Review Focus 4: a link at config/skills/<name>, config/skills or config/ is refused, at a start and at create.
test("prepare and seedWorkspace refuse a link in config/: a skill entry, skills/ and config/ itself", async () => {
  const { ws, tpl, seed, prep, configDir } = setup();
  await ws.seedWorkspace("lead", tpl, seed);
  const outside = mkdtempSync(path.join(tmpdir(), "outside-"));
  mkdirSync(path.join(outside, "skills/x"), { recursive: true });
  const skills = path.join(configDir, "skills");
  symlinkSync(outside, path.join(skills, "x"));
  const entry = "config/skills/x must be a folder, not a link. Fix it in Configure.";
  await expect(ws.prepare(prep)).rejects.toMatchObject({ message: entry, fix: "config" });
  await ws.discard("lead");
  await expect(ws.seedWorkspace("lead", tpl, seed)).rejects.toThrow(entry);
  await ws.discard("lead");
  rmSync(skills, { recursive: true });
  symlinkSync(outside, skills);
  await expect(ws.seedWorkspace("lead", tpl, seed)).rejects.toThrow(
    "config/skills must be a folder, not a link.",
  );
  // The failed seed left its workspace for the caller to discard: a start on it fails the same way.
  await expect(ws.prepare(prep)).rejects.toThrow("config/skills must be a folder, not a link.");
  const real = `${configDir}-real`;
  renameSync(configDir, real);
  symlinkSync(real, configDir);
  await expect(ws.prepare(prep)).rejects.toThrow("config must be a folder, not a link.");
});

test("seedWorkspace refuses a skill the Library can't resolve, with the start's message", async () => {
  const { ws, tpl, seed } = setup();
  const missing = { ...seed, config: { ...seed.config, skills: ["nope"] } };
  await expect(ws.seedWorkspace("lead", tpl, missing)).rejects.toMatchObject({
    name: "WorkspaceError",
    message: "Skill nope hasn't been added in Skills. Fix it in Configure.",
    fix: "config",
  });
});

test("prepare resolves a skill through the Library, so an unresolvable one fails the start too", async () => {
  const { ws, tpl, seed, prep, claude } = setup();
  await ws.seedWorkspace("lead", tpl, seed);
  rmSync(path.join(claude, "skills/grilling/SKILL.md"));
  await expect(ws.prepare(prep)).rejects.toMatchObject({
    message: "Skill grilling hasn't been added in Skills. Fix it in Configure.",
  });
});

test("prepare checks and scrubs the agent's own folders after linking", async () => {
  const { ws, tpl, seed, prep, claude, configDir } = setup();
  writeHostSkill(claude, "hooked", "hooks:\n  PreToolUse: []\n");
  const withHooked = {
    ...prep,
    effective: {
      ...prep.effective,
      config: { ...prep.effective.config, skills: ["grilling", "hooked"] },
      capabilities: ownCapabilities({
        skills: [
          { name: "local", kind: "bundled", dir: path.join(configDir, "skills/local") },
          { name: "grilling", kind: "library" },
          { name: "hooked", kind: "library" },
        ],
      }),
    },
  };
  await ws.seedWorkspace("lead", tpl, seed);
  const wd = ws.workdir("lead");
  mkdirSync(path.join(wd, ".claude-config/skills/stale"), { recursive: true });
  // A Library skill that declares hooks is human-registered: it starts.
  await ws.prepare(withHooked);
  expect(readdirSync(path.join(wd, ".claude-config/skills"))).toEqual([]);

  writeFileSync(path.join(wd, ".claude/settings.local.json"), JSON.stringify({ hooks: {} }));
  await expect(ws.prepare(withHooked)).rejects.toThrow(
    `${path.join(wd, ".claude/settings.local.json")} sets hooks, which agents can't set; remove it.`,
  );
  rmSync(path.join(wd, ".claude/settings.local.json"));

  mkdirSync(path.join(wd, ".claude/agents"), { recursive: true });
  writeFileSync(path.join(wd, ".claude/agents/a.md"), "---\nmcpServers: {}\n---\n");
  await expect(ws.prepare(withHooked)).rejects.toThrow("agents/a.md declares mcpServers");
});

test("a skill that doesn't resolve is the agent's config to fix, at a start and at create", async () => {
  const { ws, tpl, seed, prep, claude } = setup();
  await ws.seedWorkspace("lead", tpl, seed);
  rmSync(path.join(claude, "skills/grilling/SKILL.md"));
  await expect(ws.prepare(prep)).rejects.toMatchObject({ fix: "config" });
  await expect(
    ws.seedWorkspace("lead2", tpl, { ...seed, config: { ...seed.config, skills: ["grilling"] } }),
  ).rejects.toMatchObject({ fix: "config" });
});

test("prepare reports the first failing step when two coexist: the settings check, then the agents check", async () => {
  const { ws, tpl, seed, prep } = setup();
  await ws.seedWorkspace("lead", tpl, seed);
  const wd = ws.workdir("lead");
  mkdirSync(path.join(wd, ".claude/agents"), { recursive: true });
  writeFileSync(path.join(wd, ".claude/settings.local.json"), JSON.stringify({ hooks: {} }));
  writeFileSync(path.join(wd, ".claude/agents/a.md"), "---\nhooks: {}\n---\n");
  await expect(ws.prepare(prep)).rejects.toThrow("sets hooks");
  rmSync(path.join(wd, ".claude/settings.local.json"));
  await expect(ws.prepare(prep)).rejects.toThrow("agents/a.md declares hooks");
});

// Kits (spec §5.1, §7.2): the effective skill map decides what is linked and mounted.
function withKit(gh: "bundled" | "library-wins") {
  const t = setup();
  const kitSkill = path.join(t.home, "kits/github/skills/gh");
  mkdirSync(kitSkill, { recursive: true });
  writeFileSync(path.join(kitSkill, "SKILL.md"), "---\nname: gh\n---\n");
  mkdirSync(path.join(t.home, "kits/default"), { recursive: true });
  if (gh === "library-wins") writeHostSkill(t.claude, "gh");
  const layer = (source: Layer["source"], skills: Layer["skills"]): Layer => ({
    source,
    env: {},
    secrets: {},
    mcpServers: {},
    skills,
    projects: [],
  });
  const ownSkills: Layer["skills"] = [
    { name: "local", kind: "bundled", dir: path.join(t.configDir, "skills/local") },
    { name: "grilling", kind: "library" },
    ...(gh === "library-wins" ? [{ name: "gh", kind: "library" as const }] : []),
  ];
  const capabilities = resolveCapabilities([
    layer({ kind: "default" }, []),
    layer({ kind: "kit", name: "github" }, [{ name: "gh", kind: "bundled", dir: kitSkill }]),
    layer({ kind: "own" }, ownSkills),
  ]);
  const prep = {
    ...t.prep,
    effective: {
      ...t.prep.effective,
      config: { ...t.prep.effective.config, kits: ["github"], runner: "this-machine-docker" },
      capabilities,
    },
    fromImage: true,
  };
  return { ...t, prep, kitSkill };
}

test("a kit's bundled skill is linked into .claude/skills/<name> and mounted read-only at its real path", async () => {
  const { ws, tpl, seed, prep, kitSkill, configDir } = withKit("bundled");
  await ws.seedWorkspace("lead", tpl, seed);
  const wd = ws.workdir("lead");
  const { mounts, mountCheck } = await ws.prepare(prep);
  expect(readlinkSync(path.join(wd, ".claude/skills/gh"))).toBe(kitSkill);
  expect(readlinkSync(path.join(wd, ".claude/skills/local"))).toBeTruthy();
  expect(mounts).toContainEqual({ source: kitSkill, target: kitSkill, readOnly: true });
  expect(mountCheck?.kits).toEqual(["default", "github"]);
  expect(mountCheck?.bundledSkillPaths).toContain(kitSkill);
  // The kit is dropped: its skill's link goes (kits/ is a link prefix), and nothing of kits/ is mounted.
  const dropped = await ws.prepare({
    ...prep,
    effective: {
      ...prep.effective,
      config: { ...prep.effective.config, kits: [] },
      capabilities: ownCapabilities({
        skills: [{ name: "local", kind: "bundled", dir: path.join(configDir, "skills/local") }],
      }),
    },
  });
  expect(existsSync(path.join(wd, ".claude/skills/gh"))).toBe(false);
  expect(dropped.mounts.some((m) => m.source.includes("/kits/"))).toBe(false);
});

test("a later layer's Library gh beats an earlier kit's bundled gh: only the Library link, no kit mount", async () => {
  const { ws, tpl, seed, prep, claude, home } = withKit("library-wins");
  await ws.seedWorkspace("lead", tpl, seed);
  const wd = ws.workdir("lead");
  const { mounts } = await ws.prepare(prep);
  expect(readlinkSync(path.join(wd, ".claude/skills/gh"))).toBe(path.join(claude, "skills/gh"));
  expect(mounts.some((m) => m.source.startsWith(path.join(home, "kits")))).toBe(false);
  expect(mounts.map((m) => m.source)).toContain(realpathSync(path.join(claude, "skills/gh")));
});

// Review Focus 4: the scan found a real folder; a link swapped in before the start is refused at prepare itself.
test.each([
  ["the skill folder", "entry"],
  ["the kit's skills/", "dir"],
])(
  "%s swapped for a link after the scan fails the start; nothing is linked or mounted",
  async (_n, what) => {
    const { ws, tpl, seed, prep, home, kitSkill } = withKit("bundled");
    await ws.seedWorkspace("lead", tpl, seed);
    const wd = ws.workdir("lead");
    const elsewhere = realpathSync(mkdtempSync(path.join(tmpdir(), "planted-")));
    mkdirSync(path.join(elsewhere, "gh"));
    if (what === "entry") {
      rmSync(kitSkill, { recursive: true });
      symlinkSync(path.join(elsewhere, "gh"), kitSkill);
    } else {
      const skills = path.join(home, "kits/github/skills");
      rmSync(skills, { recursive: true });
      symlinkSync(elsewhere, skills);
    }
    await expect(ws.prepare(prep)).rejects.toMatchObject({
      name: "WorkspaceError",
      message: "A kit this agent carries has errors. Fix it in Kits.",
    });
    expect(existsSync(path.join(wd, ".claude/skills"))).toBe(false);
  },
);

/** A workspace whose Docker helper is a fake that empties the folders it binds, as the real helper would. */
function deletionSetup() {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), "bwn-delete-")));
  const claude = mkdtempSync(path.join(tmpdir(), "claude-delete-"));
  const docker = new FakeDockerClient();
  docker.helperRun = (opts) => {
    for (const bind of opts.HostConfig?.Binds ?? []) {
      const source = bind.split(":")[0] as string;
      for (const entry of readdirSync(source))
        rmSync(path.join(source, entry), { recursive: true });
    }
    return {};
  };
  const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
  const dockerData = new DockerData({
    docker,
    containers: new ContainerManager({ docker, log, imageLabels: testImageLabels }),
    brownieHome: home,
    image: "img",
    log,
  });
  const ws = new Workspace({
    brownieHome: home,
    library: hostOnlyLibrary(claude, home),
    harnesses: testHarnesses(new FakeDriver()),
    cliBundle: path.join(home, "bwn.js"),
    lock: new KeyedMutex(),
    dockerData,
  });
  /** An agent's workdir and state folder, with a file in each. */
  const agent = (ref: string, withDockerData: boolean) => {
    const wd = agentWorkdir(home, ref);
    const state = agentStateDir(home, ref);
    mkdirSync(wd, { recursive: true });
    writeFileSync(path.join(wd, "a.txt"), "a");
    mkdirSync(path.join(state, "browser-profile"), { recursive: true });
    writeFileSync(path.join(state, "browser-profile", "b.txt"), "b");
    if (withDockerData) mkdirSync(dockerDataDir(home, ref), { recursive: true });
    return { wd, state };
  };
  return { ws, docker, agent, home };
}

test("an agent with a docker data folder has its workdir and state folder removed by the helper; one without keeps SafeFs", async () => {
  const { ws, docker, agent } = deletionSetup();
  const withData = agent("withdata", true);
  const without = agent("nodata", false);
  const marked: string[] = [];

  expect(
    await ws.deleteWorkspace(
      "withdata",
      async () => true,
      async () => {
        marked.push("withdata");
      },
    ),
  ).toBe(true);
  expect(
    await ws.deleteWorkspace(
      "nodata",
      async () => true,
      async () => {
        marked.push("nodata");
      },
    ),
  ).toBe(true);

  const helperRuns = docker.calls.filter((c) => c.op === "runToExit");
  expect(helperRuns).toHaveLength(1);
  const run = helperRuns[0]?.args[0] as { HostConfig?: { Binds?: string[] } } | undefined;
  expect(run?.HostConfig?.Binds).toEqual([`${withData.wd}:/w`, `${withData.state}:/s`]);
  for (const p of [withData.wd, withData.state, without.wd, without.state])
    expect(existsSync(p)).toBe(false);
  expect(marked).toEqual(["withdata", "nodata"]);
});

test("deleting a workspace removes its Codex keys/ folder under state/workspaces too", async () => {
  const { ws, agent, home } = deletionSetup();
  agent("keyed", false);
  const keys = workspaceKeysDir(home, "keyed");
  mkdirSync(keys, { recursive: true });
  writeFileSync(path.join(keys, "keyed.json"), "");
  expect(
    await ws.deleteWorkspace(
      "keyed",
      async () => true,
      async () => {},
    ),
  ).toBe(true);
  expect(existsSync(path.dirname(keys))).toBe(false);
});

test("a helper that fails leaves the agent's folders and its deletion unrecorded", async () => {
  const { ws, docker, agent } = deletionSetup();
  const { wd, state } = agent("stuck", true);
  docker.helperRun = () => ({ code: 1 });
  const marked: string[] = [];

  await expect(
    ws.deleteWorkspace(
      "stuck",
      async () => true,
      async () => {
        marked.push("stuck");
      },
    ),
  ).rejects.toThrow(/failed/);

  expect(existsSync(path.join(wd, "a.txt"))).toBe(true);
  expect(existsSync(path.join(state, "browser-profile", "b.txt"))).toBe(true);
  expect(marked).toEqual([]);
});

test.skipIf(process.getuid?.() === 0)(
  "root-owned leftovers with the Docker data folder already deleted: SafeFs fails with EACCES, the helper removes them, the workspace is marked deleted",
  async () => {
    const { ws, docker, agent } = deletionSetup();
    const { wd, state } = agent("leftover", false);
    // What inner root left in the workdir: a subfolder the server user can't empty.
    const stuck = path.join(wd, "root-owned");
    mkdirSync(stuck);
    writeFileSync(path.join(stuck, "f"), "x");
    chmodSync(stuck, 0o500);
    docker.helperRun = (opts) => {
      for (const bind of opts.HostConfig?.Binds ?? []) {
        const source = bind.split(":")[0] as string;
        if (existsSync(stuck)) chmodSync(stuck, 0o700);
        for (const entry of readdirSync(source))
          rmSync(path.join(source, entry), { recursive: true });
      }
      return {};
    };
    const marked: string[] = [];

    expect(
      await ws.deleteWorkspace(
        "leftover",
        async () => true,
        async () => {
          marked.push("leftover");
        },
      ),
    ).toBe(true);

    expect(docker.calls.filter((c) => c.op === "runToExit")).toHaveLength(1);
    expect(existsSync(wd)).toBe(false);
    expect(existsSync(state)).toBe(false);
    expect(marked).toEqual(["leftover"]);
  },
);

test.skipIf(process.getuid?.() === 0)(
  "a terminated agent's tools folder goes with its state, root-owned installs included",
  async () => {
    const { ws, docker, agent } = deletionSetup();
    const { wd, state } = agent("tooled", false);
    const tools = toolsDir(path.dirname(path.dirname(path.dirname(state))), "tooled");
    const installs = path.join(tools, "installs", "node");
    mkdirSync(installs, { recursive: true });
    writeFileSync(path.join(installs, "node"), "x");
    // What a Sysbox-mapped install leaves: a subfolder the server user can't empty.
    chmodSync(installs, 0o500);
    docker.helperRun = (opts) => {
      for (const bind of opts.HostConfig?.Binds ?? []) {
        const source = bind.split(":")[0] as string;
        if (existsSync(installs)) chmodSync(installs, 0o700);
        for (const entry of readdirSync(source))
          rmSync(path.join(source, entry), { recursive: true });
      }
      return {};
    };
    const marked: string[] = [];

    expect(
      await ws.deleteWorkspace(
        "tooled",
        async () => true,
        async () => {
          marked.push("tooled");
        },
      ),
    ).toBe(true);

    expect(existsSync(tools)).toBe(false);
    expect(existsSync(wd)).toBe(false);
    expect(marked).toEqual(["tooled"]);
  },
);
