// Spec §11.4: each escape an agent can plant in its writable workdir fails closed.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createFakeClaude, type FakeClaude } from "@brownie/harness/testing";
import { profileYamlSchema, resolveCapabilities } from "@brownie/shared";
import { beforeEach, expect, test } from "vitest";
import type { AgentRunConfig } from "../agents/config-resolver.ts";
import { ownCapabilities } from "../agents/testing/capabilities.ts";
import { FakeDriver } from "../agents/testing/fake-driver.ts";
import { testHarnesses } from "../agents/testing/harnesses.ts";
import { hostOnlyLibrary, writeHostSkill } from "../test/library.ts";
import { KeyedMutex } from "./lock.ts";
import { checkMounts, MountRefusedError } from "./mounts.ts";
import { claudeConfigDir } from "./paths.ts";
import { UnsafePathError } from "./safe-fs.ts";
import { Workspace } from "./workspace.ts";

const tmp = (p: string) => realpathSync(mkdtempSync(path.join(tmpdir(), p)));

let home: string;
let hostDir: string;
let secretFile: string;
let workdir: string;
let ws: Workspace;
let tpl: Parameters<Workspace["seedWorkspace"]>[1];
let configDir: string;
let prep: Parameters<Workspace["prepare"]>[0];
let _fake: FakeClaude;

beforeEach(async () => {
  home = tmp("bwn-hard-");
  hostDir = tmp("host-");
  secretFile = path.join(tmp("secret-"), "id_ed25519");
  writeFileSync(secretFile, "PRIVATE KEY");
  const claude = tmp("claude-");
  const _hs = path.join(claude, "skills");
  writeHostSkill(claude, "grilling");
  const repo = tmp("repo-");
  const tdir = path.join(home, "profiles/lead");
  mkdirSync(tdir, { recursive: true });
  configDir = path.join(home, "agents/p3dh8vcn/config");
  mkdirSync(path.join(configDir, "skills/local"), { recursive: true });
  writeFileSync(path.join(configDir, "avatar.svg"), "<svg/>");
  writeFileSync(path.join(configDir, "skills/local/SKILL.md"), "s");
  const tplConfig = profileYamlSchema("lead").parse({
    harness: "claude",
    display_name: "Lead",
    description: "Leads.",
    runner: "this-machine-host",
    skills: ["grilling"],
  });
  _fake = createFakeClaude({ scenario: "reply" });
  const cliBundle = path.join(tmp("cli-"), "bwn.js");
  writeFileSync(cliBundle, "//");
  ws = new Workspace({
    brownieHome: home,
    library: hostOnlyLibrary(claude, home),
    harnesses: testHarnesses(new FakeDriver()),
    cliBundle,
    lock: new KeyedMutex(),
  });
  tpl = { dir: tdir };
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
  prep = {
    ref: "p3dh8vcn",
    processDir: claudeConfigDir(ws.workdir("p3dh8vcn")),
    handle: "lead",
    self: { ref: "p3dh8vcn", handle: "lead" },
    displayName: "Lead",
    description: "d",
    effective: {
      doc: { yaml: {}, settings: {}, mcp: { mcpServers: {} } },
      config,
      sources: {
        warmWindowMinutes: "default",
        image: "default",
      },
      persona: "# Lead\n",
      library: { skills: {} },
      capabilities: ownCapabilities({
        skills: [
          { name: "local", kind: "bundled", dir: path.join(configDir, "skills/local") },
          { name: "grilling", kind: "library" },
        ],
      }),
    },
    manager: { kind: "human" as const, ref: "k7x2m9qd", handle: "or", name: "Or" },
    grants: [{ name: "app", hostPath: repo }],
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
  await ws.seedWorkspace("p3dh8vcn", tpl, { ...prep, config: tplConfig });
  workdir = ws.workdir("p3dh8vcn");
});

const prepareAgent = () => ws.prepare(prep);

test("prepare fails closed when .claude-config is a symlink to a host dir", async () => {
  await rm(`${workdir}/.claude-config`, { recursive: true, force: true });
  await symlink(hostDir, `${workdir}/.claude-config`);
  await expect(prepareAgent()).rejects.toBeInstanceOf(UnsafePathError);
  await expect(prepareAgent()).rejects.toThrow(
    `${workdir}/.claude-config is a symlink; Brownie won't write through it.`,
  );
  expect(readdirSync(hostDir)).toEqual([]);
});

test("projects/ as a symlink to a directory fails the start", async () => {
  await rm(`${workdir}/projects`, { recursive: true, force: true });
  await symlink(hostDir, `${workdir}/projects`);
  await expect(prepareAgent()).rejects.toThrow(/is a symlink/);
  expect(readdirSync(hostDir)).toEqual([]);
});

test(".claude as a symlink fails the start, writing nothing through it", async () => {
  await rm(`${workdir}/.claude`, { recursive: true, force: true });
  await symlink(hostDir, `${workdir}/.claude`);
  await expect(prepareAgent()).rejects.toThrow(/is a symlink/);
  expect(readdirSync(hostDir)).toEqual([]);
});

test("a settings.json symlink to a host file is neither read nor written through", async () => {
  const hostJson = path.join(hostDir, "settings.json");
  const hostContent = JSON.stringify({
    leak: "/leak",
  });
  writeFileSync(hostJson, hostContent);
  await rm(`${workdir}/.claude-config/settings.json`, { force: true });
  await symlink(hostJson, `${workdir}/.claude-config/settings.json`);
  await prepareAgent();
  const written = readFileSync(`${workdir}/.claude-config/settings.json`, "utf8");
  expect(lstatSync(`${workdir}/.claude-config/settings.json`).isFile()).toBe(true);
  expect(written).not.toContain("/leak");
  expect(readFileSync(hostJson, "utf8")).toBe(hostContent);
});

test(".mcp.json and CLAUDE.md symlinks are replaced, never followed", async () => {
  const a = path.join(hostDir, "a");
  const b = path.join(hostDir, "b");
  writeFileSync(a, "host a");
  writeFileSync(b, "host b");
  await symlink(a, `${workdir}/.mcp.json`);
  await symlink(b, `${workdir}/.claude-config/CLAUDE.md`);
  await prepareAgent();
  expect(readFileSync(a, "utf8")).toBe("host a");
  expect(readFileSync(b, "utf8")).toBe("host b");
  expect(lstatSync(`${workdir}/.mcp.json`).isFile()).toBe(true);
});

test("a non-link at projects/<name> fails the start after the harness's writes and before the context file", async () => {
  await prepareAgent();
  await rm(`${workdir}/projects/app`, { recursive: true, force: true });
  mkdirSync(`${workdir}/projects/app`);
  await rm(`${workdir}/.mcp.json`, { force: true });
  await rm(`${workdir}/.claude-config/CLAUDE.md`, { force: true });
  await expect(prepareAgent()).rejects.toThrow(/isn't a link to the project folder/);
  // The order as implemented: the harness's checks and writes (.mcp.json) come first, linkProjects next, and the
  // generated context file last, so a failed link leaves no context file behind.
  expect(existsSync(`${workdir}/.mcp.json`)).toBe(true);
  expect(existsSync(`${workdir}/.claude-config/CLAUDE.md`)).toBe(false);
  expect(lstatSync(`${workdir}/projects/app`).isDirectory()).toBe(true);
});

test("create's rollback never follows a link inside the workdir", async () => {
  writeFileSync(path.join(hostDir, "keep"), "x");
  await symlink(hostDir, `${workdir}/escape`);
  await ws.discard("p3dh8vcn");
  expect(existsSync(workdir)).toBe(false);
  expect(readdirSync(hostDir)).toEqual(["keep"]);
});

// Spec §11.4 part 2: mounts come from Brownie-owned inputs only.
const asDocker = () => {
  prep = {
    ...prep,
    effective: {
      ...prep.effective,
      config: { ...prep.effective.config, runner: "this-machine-docker" },
    },
    fromImage: true,
  };
};

test("a Docker start's mounts pass checkMounts: the workdir writable, the CLI bundle read-only", async () => {
  asDocker();
  const { mounts } = await prepareAgent();
  expect(mounts).toContainEqual({ source: workdir, target: workdir, readOnly: false });
  expect(mounts.find((m) => m.target === "/opt/brownie/bin/bwn")).toMatchObject({
    readOnly: true,
  });
});

test("a granted project inside BROWNIE_HOME fails the Docker start", async () => {
  const other = path.join(home, "agents/other");
  mkdirSync(other, { recursive: true });
  prep = { ...prep, grants: [{ name: "app", hostPath: other }] };
  await expect(prepareAgent()).resolves.toBeDefined(); // local ignores mounts
  asDocker();
  await expect(prepareAgent()).rejects.toBeInstanceOf(MountRefusedError);
  await expect(prepareAgent()).rejects.toThrow(
    `Mount ${other} isn't allowed: it is inside BROWNIE_HOME and isn't this agent's workdir or a registered skill.`,
  );
});

test("a Docker prepare returns the realpath of a symlinked granted project", async () => {
  const real = prep.grants[0]?.hostPath as string;
  const link = path.join(tmp("plink-"), "app");
  await symlink(real, link);
  prep = { ...prep, grants: [{ name: "app", hostPath: link }] };
  asDocker();
  const { mounts, mountCheck } = await prepareAgent();
  expect(mounts).toContainEqual({ source: real, target: real, readOnly: false });
  expect(mounts.map((m) => m.source)).not.toContain(link);
  expect(mountCheck?.grantedPaths).toEqual([link]);
});

test("a granted project that contains BROWNIE_HOME fails the Docker start", async () => {
  const parent = path.dirname(home);
  prep = { ...prep, grants: [{ name: "app", hostPath: parent }] };
  asDocker();
  await expect(prepareAgent()).rejects.toThrow(
    `Mount ${parent} isn't allowed: it contains BROWNIE_HOME.`,
  );
});

test("a Docker start mounts each bundled skill read-only at its real path, and refuses a swapped-in link", async () => {
  asDocker();
  const real = path.join(configDir, "skills/local");
  const { mounts } = await prepareAgent();
  expect(mounts).toContainEqual({ source: real, target: real, readOnly: true });
  await rm(real, { recursive: true });
  await symlink(hostDir, real);
  await expect(prepareAgent()).rejects.toThrow("config/skills/local must be a folder, not a link.");
});

// Review Focus 4 and spec §10.3: config/ is never mounted, however a mount names it.
test("a mount of config/ or a file in it, even via a granted link, fails the Docker start", async () => {
  asDocker();
  const { mountCheck } = await prepareAgent();
  if (!mountCheck) throw new Error("no mount check");
  for (const src of [configDir, path.join(configDir, "avatar.svg")]) {
    const link = path.join(tmp("glink-"), "app");
    await symlink(src, link);
    await expect(
      checkMounts([{ source: link, target: link, readOnly: false }], {
        ...mountCheck,
        grantedPaths: [link],
      }),
    ).rejects.toThrow(MountRefusedError);
  }
  prep = { ...prep, grants: [{ name: "app", hostPath: configDir }] };
  await expect(prepareAgent()).rejects.toThrow(
    `Mount ${configDir} isn't allowed: it is this agent's configuration.`,
  );
});

// Kits (spec §5.1, §10.3): a carried kit's bundled skill is the only thing under kits/ a Docker start may mount.
const carryGithubKit = () => {
  const gh = path.join(home, "kits/github/skills/gh");
  mkdirSync(gh, { recursive: true });
  writeFileSync(path.join(gh, "SKILL.md"), "gh");
  const empty = { env: {}, secrets: {}, mcpServers: {}, projects: [] };
  prep = {
    ...prep,
    effective: {
      ...prep.effective,
      config: { ...prep.effective.config, kits: ["github"] },
      capabilities: resolveCapabilities([
        { source: { kind: "default" }, ...empty, skills: [] },
        {
          source: { kind: "kit", name: "github" },
          ...empty,
          skills: [{ name: "gh", kind: "bundled", dir: gh }],
        },
        { source: { kind: "own" }, ...empty, skills: [] },
      ]),
    },
  };
  return gh;
};

test("a Docker start mounts a carried kit's bundled skill read-only, and the pre-start re-check refuses a link swapped in", async () => {
  asDocker();
  const gh = carryGithubKit();
  const { mounts, mountCheck } = await prepareAgent();
  if (!mountCheck) throw new Error("no mount check");
  expect(mounts).toContainEqual({ source: gh, target: gh, readOnly: true });
  // The launcher's re-check right before the container starts: the skill folder is now a link to the host home.
  await rm(gh, { recursive: true });
  await symlink(hostDir, gh);
  await expect(checkMounts(mounts, mountCheck)).rejects.toThrow(MountRefusedError);
  await expect(prepareAgent()).rejects.toThrow(
    "A kit this agent carries has errors. Fix it in Kits.",
  );
});

test("kits/, a kit folder or its skills/, granted or declared, fail the Docker start", async () => {
  asDocker();
  const gh = carryGithubKit();
  for (const p of [path.join(home, "kits"), path.join(home, "kits/github"), path.dirname(gh)]) {
    prep = { ...prep, grants: [{ name: "app", hostPath: p }] };
    await expect(prepareAgent()).rejects.toThrow(
      `Mount ${p} isn't allowed: it is inside BROWNIE_HOME/kits.`,
    );
  }
});
