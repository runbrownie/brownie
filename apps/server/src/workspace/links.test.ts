import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { folderSource, localLibrary, writeHostSkill } from "../test/library.ts";
import {
  type BundledSkill,
  type LinkedSkill,
  linkProjects,
  linkSkills,
  refuseOwnClash,
  resolveBundledSkills,
  resolveSkills,
  scanBundledSkills,
  WorkspaceError,
} from "./links.ts";

const link = (
  workdir: string,
  skills: LinkedSkill[],
  opts: { checkOnly?: boolean; prefixes?: string[] } = {},
) => linkSkills(workdir, skills, { prefixes: [], ...opts });

const asLib = (xs: { name: string; dir: string }[]): LinkedSkill[] =>
  xs.map((s) => ({ ...s, kind: "library" }));
const asBundled = (xs: BundledSkill[]): LinkedSkill[] =>
  xs.map((s) => ({ name: s.name, kind: "bundled", dir: s.realDir }));

const tmp = (p: string) => mkdtempSync(path.join(tmpdir(), p));

/** A Library over `<claude>/skills` for resolving the names these tests link. */
function hostLib() {
  const claude = realpathSync(tmp("claude-"));
  return { claude, hs: path.join(claude, "skills"), lib: localLibrary(claude) };
}
const prefixesOf = (lib: ReturnType<typeof hostLib>["lib"]) => lib.linkPrefixes();

test("Library skills: resolved to real folders, linked, stale links removed, non-links never touched", async () => {
  const { claude, hs, lib } = hostLib();
  writeHostSkill(claude, "grilling");
  writeHostSkill(claude, "old");
  const real = realpathSync(tmp("real-"));
  writeFileSync(path.join(real, "SKILL.md"), "---\nname: linked\n---\n");
  symlinkSync(real, path.join(hs, "linked"));
  const wd = tmp("wd-");
  mkdirSync(path.join(wd, ".claude/skills"), { recursive: true });
  symlinkSync(path.join(hs, "old"), path.join(wd, ".claude/skills/old"));
  mkdirSync(path.join(wd, ".claude/skills/local-one"));
  const skills = await resolveSkills(lib, ["grilling", "linked"]);
  expect(skills).toEqual([
    { name: "grilling", dir: path.join(hs, "grilling") },
    { name: "linked", dir: real },
  ]);
  await link(wd, asLib(skills), { prefixes: await prefixesOf(lib) });
  expect(readlinkSync(path.join(wd, ".claude/skills/grilling"))).toBe(path.join(hs, "grilling"));
  expect(readlinkSync(path.join(wd, ".claude/skills/linked"))).toBe(real);
  expect(existsSync(path.join(wd, ".claude/skills/old"))).toBe(false);
  expect(lstatSync(path.join(wd, ".claude/skills/local-one")).isDirectory()).toBe(true);
  writeHostSkill(claude, "grilling2");
  mkdirSync(path.join(wd, ".claude/skills/grilling2"));
  await expect(
    link(wd, asLib(await resolveSkills(lib, ["grilling2"])), { prefixes: [] }),
  ).rejects.toBeInstanceOf(WorkspaceError);
});

test("resolveSkills fails with the Library's reason as the start's message, fixed in Configure", async () => {
  const { lib } = hostLib();
  await expect(resolveSkills(lib, ["nope"])).rejects.toMatchObject({
    name: "WorkspaceError",
    message: "Skill nope hasn't been added in Skills. Fix it in Configure.",
    diagnosis: "Skill nope hasn't been added in Skills.",
    fix: "config",
  });
  const missing = {
    resolveSkill: async () => ({ ok: false as const, reason: "missing" as const }),
  };
  await expect(resolveSkills(missing, ["gone"])).rejects.toMatchObject({
    diagnosis: "Skill gone is missing from its folder.",
  });
});

test("the drop-unlisted pass removes links under every known prefix and leaves a real folder and a foreign link", async () => {
  const claude = realpathSync(tmp("claude-"));
  const brownie = realpathSync(tmp("brownie-"));
  const folder = realpathSync(tmp("src-"));
  writeHostSkill(claude, "h");
  const mine = path.join(folder, "f");
  mkdirSync(mine);
  writeFileSync(path.join(mine, "SKILL.md"), "---\nname: f\n---\n");
  const gh = path.join(brownie, "state/library/github/id1/abc/g");
  mkdirSync(gh, { recursive: true });
  const lib = localLibrary(
    claude,
    [folderSource(folder, ["f"])],
    [path.join(brownie, "state/library/github")],
  );
  const wd = tmp("wd-");
  const sk = path.join(wd, ".claude/skills");
  mkdirSync(sk, { recursive: true });
  const foreign = realpathSync(tmp("foreign-"));
  symlinkSync(path.join(claude, "skills/h"), path.join(sk, "host"));
  symlinkSync(mine, path.join(sk, "folder"));
  symlinkSync(gh, path.join(sk, "github"));
  symlinkSync(foreign, path.join(sk, "foreign"));
  mkdirSync(path.join(sk, "real"));
  await link(wd, [], { prefixes: await prefixesOf(lib) });
  expect(readdirSync(sk).sort()).toEqual(["foreign", "real"]);
});

test("projects: created, retargeted, revoked removed; missing folder fails; checkOnly writes nothing", async () => {
  const a = tmp("a-");
  const b = tmp("b-");
  const wd = tmp("wd-");
  await linkProjects(wd, [
    { name: "app", hostPath: a },
    { name: "web", hostPath: b },
  ]);
  await linkProjects(wd, [{ name: "app", hostPath: b }]);
  expect(readlinkSync(path.join(wd, "projects/app"))).toBe(b);
  expect(existsSync(path.join(wd, "projects/web"))).toBe(false);
  await expect(
    linkProjects(wd, [{ name: "gone", hostPath: path.join(a, "nope") }]),
  ).rejects.toThrow(/Project gone's folder .* is missing/);
  const wd2 = tmp("wd2-");
  await linkProjects(wd2, [{ name: "app", hostPath: a }], { checkOnly: true });
  expect(existsSync(path.join(wd2, "projects"))).toBe(false);
  writeFileSync(path.join(wd, "projects/real"), "x");
  await expect(linkProjects(wd, [{ name: "real", hostPath: a }])).rejects.toBeInstanceOf(
    WorkspaceError,
  );
});

test("links: an unnormalized prefix, symlinked or file parents, bad project names", async () => {
  const hs = tmp("hs-");
  mkdirSync(path.join(hs, "old"));
  const wd = tmp("wd-");
  mkdirSync(path.join(wd, ".claude/skills"), { recursive: true });
  symlinkSync(path.join(hs, "old"), path.join(wd, ".claude/skills/old"));
  await link(wd, [], { prefixes: [`${hs}/`] });
  expect(existsSync(path.join(wd, ".claude/skills/old"))).toBe(false);
  const outside = tmp("out-");
  const other = tmp("other-");
  symlinkSync(other, path.join(outside, "keep"));
  const wd2 = tmp("wd2-");
  symlinkSync(outside, path.join(wd2, "projects"));
  await expect(linkProjects(wd2, [])).rejects.toBeInstanceOf(WorkspaceError);
  expect(lstatSync(path.join(outside, "keep")).isSymbolicLink()).toBe(true);
  const wd3 = tmp("wd3-");
  writeFileSync(path.join(wd3, "projects"), "x");
  await expect(linkProjects(wd3, [])).rejects.toBeInstanceOf(WorkspaceError);
  await expect(
    linkProjects(tmp("wd4-"), [{ name: "../x", hostPath: other }]),
  ).rejects.toBeInstanceOf(WorkspaceError);
});

// Spec §10.3. The default layout puts BROWNIE_HOME under the host home.
function cfgLayout() {
  const home = realpathSync(tmp("home-"));
  const brownie = path.join(home, "brownie");
  const configDir = path.join(brownie, "agents/lead/config");
  mkdirSync(path.join(configDir, "skills/x"), { recursive: true });
  mkdirSync(path.join(configDir, "skills/y"), { recursive: true });
  writeFileSync(path.join(configDir, "skills/x/SKILL.md"), "x");
  const wd = path.join(brownie, "agents/lead/workspace");
  mkdirSync(wd);
  return { home, brownie, configDir, wd };
}

test("bundled skills: linked to <config>/skills/<name>; a removed one's link goes, own folders stay", async () => {
  const { configDir, wd } = cfgLayout();
  const prefixes = [path.join(configDir, "skills")];
  const skills = await scanBundledSkills(configDir);
  expect(skills).toEqual([
    { name: "x", realDir: path.join(configDir, "skills/x") },
    { name: "y", realDir: path.join(configDir, "skills/y") },
  ]);
  await link(wd, asBundled(skills), { prefixes });
  expect(readlinkSync(path.join(wd, ".claude/skills/x"))).toBe(path.join(configDir, "skills/x"));
  mkdirSync(path.join(wd, ".claude/skills/mine"));
  rmSync(path.join(configDir, "skills/y"), { recursive: true });
  await link(wd, asBundled(await scanBundledSkills(configDir)), { prefixes });
  expect(existsSync(path.join(wd, ".claude/skills/y"))).toBe(false);
  expect(lstatSync(path.join(wd, ".claude/skills/x")).isSymbolicLink()).toBe(true);
  expect(lstatSync(path.join(wd, ".claude/skills/mine")).isDirectory()).toBe(true);
  // skills/ removed from config: every bundled link goes.
  rmSync(path.join(configDir, "skills"), { recursive: true });
  await link(wd, asBundled(await scanBundledSkills(configDir)), { prefixes });
  expect(existsSync(path.join(wd, ".claude/skills/x"))).toBe(false);
});

test("bundled skills: a real folder with a bundled skill's name fails", async () => {
  const { configDir, wd } = cfgLayout();
  mkdirSync(path.join(wd, ".claude/skills/x"), { recursive: true });
  await expect(link(wd, asBundled(await scanBundledSkills(configDir)))).rejects.toThrow(
    `${wd}/.claude/skills/x isn't a link to the bundled skill; move it away.`,
  );
});

test("the agent's own config listing a Library skill and bundling one with the same name fails, naming the clash", async () => {
  const { configDir } = cfgLayout();
  const run = () =>
    refuseOwnClash(["x"], [{ name: "x", realDir: path.join(configDir, "skills/x") }]);
  expect(run).toThrow(WorkspaceError);
  try {
    run();
  } catch (err) {
    expect(err).toMatchObject({
      message: "Skill x is both a Library skill and a bundled skill. Fix it in Configure.",
      diagnosis: "Skill x is both a Library skill and a bundled skill.",
      fix: "config",
    });
  }
  expect(() => refuseOwnClash(["z"], [{ name: "x", realDir: "/x" }])).not.toThrow();
});

test("linkSkills links exactly the effective winners it is given, one per name, and never a duplicate", async () => {
  const { configDir, wd } = cfgLayout();
  const { claude, lib } = hostLib();
  writeHostSkill(claude, "x");
  // The resolver picked the Library x over a bundled x (another layer): only that link is made, no clash error.
  await link(wd, asLib(await resolveSkills(lib, ["x"])), {
    prefixes: [...(await prefixesOf(lib)), path.join(configDir, "skills")],
  });
  expect(readlinkSync(path.join(wd, ".claude/skills/x"))).toBe(path.join(claude, "skills/x"));
  await expect(
    link(wd, [
      { name: "x", kind: "library", dir: path.join(claude, "skills/x") },
      { name: "x", kind: "bundled", dir: path.join(configDir, "skills/x") },
    ]),
  ).rejects.toBeInstanceOf(WorkspaceError);
});

// Review Focus 4: a link at config/, config/skills or config/skills/<name> is refused and never followed.
test.each([
  [
    "a skill entry symlinked to ~/.ssh",
    "entry",
    ".ssh",
    "config/skills/z must be a folder, not a link.",
  ],
  [
    "a skill entry symlinked to state/agents/bob",
    "entry",
    "state",
    "config/skills/z must be a folder, not a link.",
  ],
  ["skills/ symlinked to ~/.ssh", "dir", ".ssh", "config/skills must be a folder, not a link."],
  [
    "skills/ symlinked to state/agents/bob",
    "dir",
    "state",
    "config/skills must be a folder, not a link.",
  ],
  ["config/ symlinked to ~/.ssh", "config", ".ssh", "config must be a folder, not a link."],
])("scanBundledSkills refuses %s", async (_n, what, to, message) => {
  const { home, brownie, configDir } = cfgLayout();
  const target = to === ".ssh" ? path.join(home, ".ssh") : path.join(brownie, "state/agents/bob");
  mkdirSync(path.join(target, "skills/x"), { recursive: true });
  if (what === "entry") symlinkSync(target, path.join(configDir, "skills/z"));
  else if (what === "dir") {
    rmSync(path.join(configDir, "skills"), { recursive: true });
    symlinkSync(target, path.join(configDir, "skills"));
  } else {
    rmSync(configDir, { recursive: true });
    symlinkSync(target, configDir);
  }
  await expect(scanBundledSkills(configDir)).rejects.toMatchObject({
    message: `${message} Fix it in Configure.`,
    fix: "config",
  });
});

test("scanBundledSkills: a file entry is refused, hidden files and a missing skills/ or config/ are fine", async () => {
  const { configDir } = cfgLayout();
  writeFileSync(path.join(configDir, "skills/.DS_Store"), "");
  expect((await scanBundledSkills(configDir)).map((s) => s.name)).toEqual(["x", "y"]);
  writeFileSync(path.join(configDir, "skills/README.md"), "");
  await expect(scanBundledSkills(configDir)).rejects.toThrow(
    "config/skills/README.md must be a folder, not a link.",
  );
  expect(await scanBundledSkills(tmp("empty-"))).toEqual([]);
  expect(await scanBundledSkills(path.join(tmp("none-"), "config"))).toEqual([]);
});

// Kits (spec §5.1, §7.2) and Review Focus 4 at the start: every effective bundled winner is re-checked when the start
// links it, never trusted from the scan that found it.
function kitLayout() {
  const { home, brownie, configDir, wd } = cfgLayout();
  const kitSkills = path.join(brownie, "kits/github/skills");
  mkdirSync(path.join(kitSkills, "gh"), { recursive: true });
  writeFileSync(path.join(kitSkills, "gh/SKILL.md"), "gh");
  const gh = path.join(kitSkills, "gh");
  const winner = { name: "gh", dir: gh, source: { kind: "kit" as const, name: "github" } };
  return { home, brownie, configDir, wd, kitSkills, gh, winner };
}
const KIT_COPY = {
  name: "WorkspaceError",
  message: "A kit this agent carries has errors. Fix it in Kits.",
  diagnosis: "A kit this agent carries has errors.",
};

test("resolveBundledSkills: a kit's and the agent's own bundled winners resolve to their exact real folders", async () => {
  const { brownie, configDir, winner, gh } = kitLayout();
  mkdirSync(path.join(brownie, "kits/default/skills/d"), { recursive: true });
  const own = {
    name: "x",
    dir: path.join(configDir, "skills/x"),
    source: { kind: "own" as const },
  };
  const def = {
    name: "d",
    dir: path.join(brownie, "kits/default/skills/d"),
    source: { kind: "default" as const },
  };
  expect(await resolveBundledSkills(brownie, "lead", [def, winner, own])).toEqual([
    { name: "d", realDir: def.dir },
    { name: "gh", realDir: gh },
    { name: "x", realDir: own.dir },
  ]);
});

test.each([
  ["the skill folder swapped for a link to ~/.ssh", "entry"],
  ["skills/ swapped for a link to a copy", "dir"],
  ["the kit folder swapped for a link to a copy", "kit"],
  ["the skill folder removed", "gone"],
  ["a dir that isn't the kit's exact skill folder", "elsewhere"],
  ["a dir naming kits/github/skills itself", "root"],
])(
  "resolveBundledSkills refuses a kit skill with %s, with the constant kit copy",
  async (_n, what) => {
    const { home, brownie, kitSkills, gh, winner } = kitLayout();
    const ssh = path.join(home, ".ssh");
    mkdirSync(ssh, { recursive: true });
    let w = winner;
    const kit = path.dirname(kitSkills);
    if (what === "entry") {
      rmSync(gh, { recursive: true });
      symlinkSync(ssh, gh);
    } else if (what === "dir") {
      const copy = path.join(home, "copy-skills");
      mkdirSync(path.join(copy, "gh"), { recursive: true });
      rmSync(kitSkills, { recursive: true });
      symlinkSync(copy, kitSkills);
    } else if (what === "kit") {
      const copy = path.join(home, "copy-kit");
      mkdirSync(path.join(copy, "skills/gh"), { recursive: true });
      rmSync(kit, { recursive: true });
      symlinkSync(copy, kit);
    } else if (what === "gone") {
      rmSync(gh, { recursive: true });
    } else if (what === "elsewhere") {
      w = { ...winner, dir: ssh };
    } else {
      w = { ...winner, name: "..", dir: kitSkills };
    }
    await expect(resolveBundledSkills(brownie, "lead", [w])).rejects.toMatchObject(KIT_COPY);
  },
);

test("resolveBundledSkills refuses the agent's own skill swapped for a link since the scan, fixed in Configure", async () => {
  const { home, brownie, configDir } = cfgLayout();
  const x = path.join(configDir, "skills/x");
  const own = { name: "x", dir: x, source: { kind: "own" as const } };
  mkdirSync(path.join(home, ".ssh"));
  rmSync(x, { recursive: true });
  symlinkSync(path.join(home, ".ssh"), x);
  await expect(resolveBundledSkills(brownie, "lead", [own])).rejects.toMatchObject({
    message: "config/skills/x must be a folder, not a link. Fix it in Configure.",
    fix: "config",
  });
});
