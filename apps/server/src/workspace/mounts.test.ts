import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, test } from "vitest";
import {
  buildMounts,
  checkMounts,
  dockerSocketPaths,
  type MountCheckContext,
  MountRefusedError,
} from "./mounts.ts";

const tmp = (p: string) => realpathSync(mkdtempSync(path.join(os.tmpdir(), p)));

test("path parity; the CLI bundle read-only at the fixed target", () => {
  expect(
    buildMounts({
      workdir: "/w",
      grantedPaths: ["/code/app"],
      skillPaths: ["/real/skills/grilling"],
      bundledSkillPaths: ["/fh/agents/a/config/skills/x"],
      cliBundle: "/repo/apps/cli/dist/bwn.js",
    }),
  ).toEqual([
    { source: "/w", target: "/w", readOnly: false },
    { source: "/code/app", target: "/code/app", readOnly: false },
    { source: "/real/skills/grilling", target: "/real/skills/grilling", readOnly: true },
    {
      source: "/fh/agents/a/config/skills/x",
      target: "/fh/agents/a/config/skills/x",
      readOnly: true,
    },
    {
      source: "/repo/apps/cli/dist/bwn.js",
      target: "/opt/brownie/bin/bwn",
      readOnly: true,
    },
  ]);
});

test("dockerSocketPaths: the defaults plus a DOCKER_HOST unix path", () => {
  expect(dockerSocketPaths({}, "/h")).toEqual([
    "/var/run/docker.sock",
    "/h/.docker/run/docker.sock",
  ]);
  expect(dockerSocketPaths({ DOCKER_HOST: "unix:///tmp/d.sock" }, "/h")).toContain("/tmp/d.sock");
  expect(dockerSocketPaths({ DOCKER_HOST: "tcp://1.2.3.4:2375" }, "/h")).toHaveLength(2);
});

let home: string;
let inputs: Parameters<typeof buildMounts>[0];
let ctx: MountCheckContext;

beforeEach(() => {
  home = tmp("bwn-mounts-");
  const workdir = path.join(home, "agents/lead/workspace");
  for (const d of [
    workdir,
    path.join(home, "agents/lead/config/skills/x"),
    path.join(home, "agents/other/workspace"),
    path.join(home, "state/agents/lead"),
    path.join(home, "profiles/t/skills/x"),
  ])
    mkdirSync(d, { recursive: true });
  const repo = tmp("repo-");
  const skill = tmp("skill-");
  const cliBundle = path.join(tmp("cli-"), "bwn.js");
  writeFileSync(cliBundle, "//");
  inputs = {
    workdir,
    grantedPaths: [repo],
    skillPaths: [skill],
    bundledSkillPaths: [],
    cliBundle,
  };
  ctx = {
    ...inputs,
    configDir: path.join(home, "agents/lead/config"),
    kits: [],
    brownieHome: home,
    home: os.homedir(),
    dockerSockets: dockerSocketPaths({}, os.homedir()),
  };
});

// Each source is also declared (rw and ro), so only its specific forbidden rule can refuse it.
test.each([
  ["/", "root", "it is the filesystem root"],
  [os.homedir(), "home", "it is the host home directory"],
  ["<home>", "BROWNIE_HOME", "it is BROWNIE_HOME"],
  ["<home>/state", "state", "it is Brownie's state directory"],
  ["<parent>", "ancestor of BROWNIE_HOME", "it contains BROWNIE_HOME"],
  ["<sock>", "docker socket", "it is a Docker socket"],
  [
    "<home>/agents/other/workspace",
    "another agent's workdir",
    "it is inside BROWNIE_HOME and isn't this agent's workdir or a registered skill",
  ],
  ["<home>/agents/lead/config", "this agent's config", "it is this agent's configuration"],
  [
    "<home>/agents/lead/config/skills/x",
    "an undeclared bundled skill",
    "it is inside this agent's configuration",
  ],
  ["<home>/profiles/t/skills/x", "a profile's skill", "it is inside BROWNIE_HOME/profiles"],
  ["<home>/state/agents/lead", "the agent's state", "it is inside Brownie's state directory"],
])("refuses %s (%s)", async (raw, _kind, reason) => {
  const sock = path.join(tmp("sock-"), "docker.sock");
  writeFileSync(sock, "");
  const src = raw
    .replace("<home>", home)
    .replace("<parent>", path.dirname(home))
    .replace("<sock>", sock);
  const declared = {
    ...ctx,
    grantedPaths: [src],
    skillPaths: [src],
    dockerSockets: [...ctx.dockerSockets, sock],
  };
  for (const readOnly of [true, false])
    await expect(checkMounts([{ source: src, target: src, readOnly }], declared)).rejects.toThrow(
      `Mount ${src} isn't allowed: ${reason}.`,
    );
});

test("allows exactly the declared kinds with the right read-only flags", async () => {
  await expect(checkMounts(buildMounts(inputs), ctx)).resolves.toEqual(buildMounts(inputs));
  expect(buildMounts(inputs).find((m) => m.target === "/opt/brownie/bin/bwn")).toMatchObject({
    readOnly: true,
  });
  expect(buildMounts(inputs).find((m) => m.source === inputs.workdir)).toMatchObject({
    readOnly: false,
  });
});

test("refuses a wrong read-only flag, a wrong target and an undeclared path", async () => {
  const [repo] = inputs.grantedPaths as [string];
  await expect(
    checkMounts([{ source: inputs.workdir, target: inputs.workdir, readOnly: true }], ctx),
  ).rejects.toThrow("it must be writable");
  await expect(
    checkMounts([{ source: repo, target: "/etc", readOnly: false }], ctx),
  ).rejects.toThrow("its target /etc isn't the allowed one");
  await expect(
    checkMounts([{ source: inputs.cliBundle, target: inputs.cliBundle, readOnly: true }], ctx),
  ).rejects.toThrow(MountRefusedError);
  const stray = tmp("stray-");
  await expect(
    checkMounts([{ source: stray, target: stray, readOnly: true }], ctx),
  ).rejects.toThrow("it isn't one of the agent's allowed mounts");
  await expect(
    checkMounts(
      [{ source: "/nonexistent/of-x", target: "/nonexistent/of-x", readOnly: true }],
      ctx,
    ),
  ).rejects.toThrow(MountRefusedError);
});

test("checkMounts resolves symlinks before checking", async () => {
  const link = path.join(tmp("link-"), "innocent");
  symlinkSync(os.homedir(), link);
  await expect(
    checkMounts([{ source: link, target: link, readOnly: false }], {
      ...ctx,
      grantedPaths: [link],
    }),
  ).rejects.toThrow(`Mount ${link} isn't allowed: it is the host home directory.`);
});

test("returns the realpath, so Docker binds the checked path and not a swappable link", async () => {
  const [repo] = inputs.grantedPaths as [string];
  const link = path.join(tmp("link-"), "app");
  symlinkSync(repo, link);
  await expect(
    checkMounts([{ source: link, target: link, readOnly: false }], {
      ...ctx,
      grantedPaths: [link],
    }),
  ).resolves.toEqual([{ source: repo, target: repo, readOnly: false }]);
  await expect(
    checkMounts(
      [{ source: inputs.cliBundle, target: "/opt/brownie/bin/bwn", readOnly: true }],
      ctx,
    ),
  ).resolves.toEqual([
    { source: inputs.cliBundle, target: "/opt/brownie/bin/bwn", readOnly: true },
  ]);
});

test("a not-yet-created socket under a linked prefix is still forbidden", async () => {
  const real = tmp("dh-");
  mkdirSync(path.join(real, "run"));
  const linkDir = path.join(tmp("dhl-"), "alias");
  symlinkSync(real, linkDir);
  const runDir = path.join(real, "run");
  await expect(
    checkMounts([{ source: runDir, target: runDir, readOnly: false }], {
      ...ctx,
      grantedPaths: [runDir],
      dockerSockets: [path.join(linkDir, "run/d.sock")],
    }),
  ).rejects.toThrow(`Mount ${runDir} isn't allowed: it contains a Docker socket.`);
});

test("refuses relative sources and targets", async () => {
  const [repo] = inputs.grantedPaths as [string];
  await expect(
    checkMounts([{ source: "mk", target: "mk", readOnly: true }], {
      ...ctx,
      skillPaths: ["mk"],
    }),
  ).rejects.toThrow("Mount mk isn't allowed: its source and target must be absolute paths.");
  await expect(
    checkMounts([{ source: repo, target: "app", readOnly: false }], ctx),
  ).rejects.toThrow("its source and target must be absolute paths");
});

test("forbids the account's home even when HOME points elsewhere", async () => {
  const real = os.userInfo().homedir;
  await expect(
    checkMounts([{ source: real, target: real, readOnly: false }], {
      ...ctx,
      home: tmp("fake-home-"),
      grantedPaths: [real],
    }),
  ).rejects.toThrow(`Mount ${real} isn't allowed: it is the host home directory.`);
});

// Spec §10.3. The default layout: BROWNIE_HOME is `<HOME>/brownie`, so the host home is its parent.
describe("bundled skills", () => {
  let hostHome: string;
  let configDir: string;
  let skill: string;
  let bctx: MountCheckContext;
  const mountOf = (source: string, readOnly = true) => ({ source, target: source, readOnly });
  const declare = (...p: string[]) => {
    bctx = { ...bctx, bundledSkillPaths: p };
  };
  const OUTSIDE = "it isn't one of the agent's allowed mounts";
  const IN_FACTORY =
    "it is inside BROWNIE_HOME and isn't this agent's workdir or a registered skill";
  const IN_CONFIG = "it is inside this agent's configuration";

  beforeEach(() => {
    hostHome = tmp("host-home-");
    const brownie = path.join(hostHome, "brownie");
    configDir = path.join(brownie, "agents/lead/config");
    skill = path.join(configDir, "skills/x");
    const workdir = path.join(brownie, "agents/lead/workspace");
    for (const d of [skill, workdir, path.join(brownie, "state/agents/bob")])
      mkdirSync(d, { recursive: true });
    writeFileSync(path.join(configDir, "avatar.svg"), "<svg/>");
    mkdirSync(path.join(hostHome, ".ssh"));
    const cliBundle = path.join(tmp("cli-"), "bwn.js");
    writeFileSync(cliBundle, "//");
    bctx = {
      workdir,
      grantedPaths: [],
      skillPaths: [],
      bundledSkillPaths: [skill],
      configDir,
      kits: [],
      cliBundle,
      brownieHome: brownie,
      home: hostHome,
      dockerSockets: [],
    };
  });

  test("a real bundled skill folder mounts read-only at its real path", async () => {
    await expect(checkMounts([mountOf(skill)], bctx)).resolves.toEqual([mountOf(skill)]);
    await expect(checkMounts([mountOf(skill, false)], bctx)).rejects.toThrow(IN_CONFIG);
  });

  // Spec §10.3 / Review Focus 4: never config/ itself, nor anything in it but the exact skill folders.
  test("config/, its files, skills/ and a deeper path are refused, declared in any kind", async () => {
    const nested = path.join(skill, "deep");
    mkdirSync(nested);
    for (const [p, why] of [
      [configDir, "it is this agent's configuration"],
      [path.join(configDir, "avatar.svg"), IN_CONFIG],
      [path.join(configDir, "skills"), IN_CONFIG],
      [nested, IN_CONFIG],
    ] as const)
      for (const readOnly of [true, false]) {
        const declared = { ...bctx, bundledSkillPaths: [p], skillPaths: [p], grantedPaths: [p] };
        await expect(checkMounts([mountOf(p, readOnly)], declared)).rejects.toThrow(
          `Mount ${p} isn't allowed: ${why}.`,
        );
      }
  });

  test("a symlink to config/ from outside BROWNIE_HOME is refused once resolved", async () => {
    const alias = path.join(tmp("alias-"), "cfg");
    symlinkSync(configDir, alias);
    await expect(
      checkMounts([mountOf(alias, false)], { ...bctx, grantedPaths: [alias] }),
    ).rejects.toThrow(`Mount ${alias} isn't allowed: it is this agent's configuration.`);
  });

  test("a mount that contains config/ (linked to a folder in a project) is refused", async () => {
    const project = tmp("proj-");
    mkdirSync(path.join(project, "cfg"));
    rmSync(configDir, { recursive: true });
    symlinkSync(path.join(project, "cfg"), configDir);
    await expect(
      checkMounts([mountOf(project, false)], {
        ...bctx,
        bundledSkillPaths: [],
        grantedPaths: [project],
      }),
    ).rejects.toThrow(`Mount ${project} isn't allowed: it contains this agent's configuration.`);
  });

  test("another agent's bundled skill is refused", async () => {
    const other = path.join(bctx.brownieHome, "agents/other/config/skills/x");
    mkdirSync(other, { recursive: true });
    declare(other);
    await expect(checkMounts([mountOf(other)], bctx)).rejects.toThrow(IN_FACTORY);
  });

  // Review Focus 4: a link planted at config/, config/skills or config/skills/<name>. The reasons are the general
  // rules': the exemption never applied.
  test.each([
    ["a skill entry symlinked to ~/.ssh", "entry", () => path.join(hostHome, ".ssh"), OUTSIDE],
    [
      "a skill entry symlinked to state/agents/bob",
      "entry",
      () => path.join(bctx.brownieHome, "state/agents/bob"),
      "it is inside Brownie's state directory",
    ],
    ["skills/ symlinked to ~/.ssh", "dir", () => path.join(hostHome, ".ssh"), OUTSIDE],
    [
      "skills/ symlinked to state/agents/bob",
      "dir",
      () => path.join(bctx.brownieHome, "state/agents/bob"),
      "it is inside Brownie's state directory",
    ],
    // A linked config/ makes its target count as the configuration: refused either way.
    ["config/ symlinked to ~/.ssh", "config", () => path.join(hostHome, ".ssh"), IN_CONFIG],
  ])("refuses %s at start", async (_n, what, target, reason) => {
    const to = target();
    mkdirSync(path.join(to, "skills/x"), { recursive: true });
    mkdirSync(path.join(to, "x"), { recursive: true });
    let declared: string;
    if (what === "entry") {
      rmSync(skill, { recursive: true });
      symlinkSync(path.join(to, "x"), skill);
      declared = path.join(to, "x");
    } else if (what === "dir") {
      rmSync(path.join(configDir, "skills"), { recursive: true });
      symlinkSync(to, path.join(configDir, "skills"));
      declared = path.join(to, "x");
    } else {
      rmSync(configDir, { recursive: true });
      symlinkSync(to, configDir);
      declared = path.join(to, "skills/x");
    }
    // Declared both as its real path and as the link's spelling: neither is allowed.
    for (const d of [declared, skill]) {
      declare(d);
      await expect(checkMounts([mountOf(d)], bctx)).rejects.toThrow(reason);
    }
  });

  test("agents/<ref> as a link to a folder elsewhere in BROWNIE_HOME voids the exemption", async () => {
    const brownie = bctx.brownieHome;
    const real = path.join(brownie, "profiles/t");
    mkdirSync(path.join(real, "config/skills/x"), { recursive: true });
    const agentDir = path.join(brownie, "agents/lead");
    rmSync(agentDir, { recursive: true });
    symlinkSync(real, agentDir);
    const p = path.join(real, "config/skills/x");
    declare(p);
    await expect(checkMounts([mountOf(p)], bctx)).rejects.toThrow(
      "it is inside BROWNIE_HOME/profiles",
    );
  });

  test("the host home, state, workdirs and their ancestors stay refused", async () => {
    const stateDir = path.join(bctx.brownieHome, "state");
    for (const [p, reason] of [
      [hostHome, "it is the host home directory"],
      [bctx.brownieHome, "it is BROWNIE_HOME"],
      [stateDir, "it is Brownie's state directory"],
      // Allowed only as the writable workdir: declaring it a bundled skill never makes it a read-only mount.
      [bctx.workdir, "it must be writable"],
    ] as const) {
      declare(p);
      await expect(checkMounts([mountOf(p)], bctx)).rejects.toThrow(`isn't allowed: ${reason}.`);
    }
  });
});

// Spec §5.1, §10.3: a carried kit's bundled skill mounts read-only at exactly `realpath(kits/<kit>/skills)/<name>`;
// nothing else under kits/ ever mounts.
describe("kit skills", () => {
  let hostHome: string;
  let brownie: string;
  let gh: string;
  let kctx: MountCheckContext;
  const mountOf = (source: string, readOnly = true) => ({ source, target: source, readOnly });
  const IN_KITS = "it is inside BROWNIE_HOME/kits";

  beforeEach(() => {
    hostHome = tmp("host-home-");
    brownie = path.join(hostHome, "brownie");
    gh = path.join(brownie, "kits/github/skills/gh");
    const workdir = path.join(brownie, "agents/lead/workspace");
    for (const d of [
      path.join(gh, "deep"),
      path.join(brownie, "kits/other/skills/o"),
      path.join(brownie, "kits/other/skills/gh"),
      path.join(brownie, "agents/lead/config/skills/x"),
      workdir,
    ])
      mkdirSync(d, { recursive: true });
    mkdirSync(path.join(hostHome, ".ssh"));
    const cliBundle = path.join(tmp("cli-"), "bwn.js");
    writeFileSync(cliBundle, "//");
    kctx = {
      workdir,
      grantedPaths: [],
      skillPaths: [],
      bundledSkillPaths: [gh],
      configDir: path.join(brownie, "agents/lead/config"),
      kits: ["default", "github"],
      cliBundle,
      brownieHome: brownie,
      home: hostHome,
      dockerSockets: [],
    };
  });

  test("a carried kit's bundled skill mounts read-only at its real path, never writable", async () => {
    await expect(checkMounts([mountOf(gh)], kctx)).resolves.toEqual([mountOf(gh)]);
    await expect(checkMounts([mountOf(gh, false)], kctx)).rejects.toThrow(IN_KITS);
  });

  test("kits/, the kit folder kits/github, its skills/, a file in it and a deeper path are refused, declared in any kind", async () => {
    writeFileSync(path.join(brownie, "kits/github/notes.md"), "x\n");
    for (const p of [
      path.join(brownie, "kits"),
      path.join(brownie, "kits/github"),
      path.join(brownie, "kits/github/skills"),
      path.join(brownie, "kits/github/notes.md"),
      path.join(gh, "deep"),
    ])
      for (const readOnly of [true, false]) {
        const declared = { ...kctx, bundledSkillPaths: [p], skillPaths: [p], grantedPaths: [p] };
        await expect(checkMounts([mountOf(p, readOnly)], declared)).rejects.toThrow(
          `Mount ${p} isn't allowed: ${IN_KITS}.`,
        );
      }
  });

  test("a kit the agent doesn't carry, or one only its sibling agent carries, is refused", async () => {
    const other = path.join(brownie, "kits/other/skills/o");
    await expect(
      checkMounts([mountOf(other)], { ...kctx, bundledSkillPaths: [other] }),
    ).rejects.toThrow(IN_KITS);
    await expect(checkMounts([mountOf(gh)], { ...kctx, kits: ["default"] })).rejects.toThrow(
      IN_KITS,
    );
  });

  // Review Focus 4: a link swapped in after the scan voids the exemption; the general rules then refuse it.
  test.each([
    ["the skill folder swapped for a link to ~/.ssh", "entry"],
    ["skills/ swapped for a link to another kit's skills/", "dir"],
    ["kits/github swapped for a link to another kit", "kit"],
  ])("refuses %s", async (_n, what) => {
    const kit = path.join(brownie, "kits/github");
    if (what === "entry") {
      rmSync(gh, { recursive: true });
      symlinkSync(path.join(hostHome, ".ssh"), gh);
    } else if (what === "dir") {
      rmSync(path.join(kit, "skills"), { recursive: true });
      symlinkSync(path.join(brownie, "kits/other/skills"), path.join(kit, "skills"));
    } else {
      rmSync(kit, { recursive: true });
      symlinkSync(path.join(brownie, "kits/other"), kit);
    }
    const real = realpathSync(gh, { encoding: "utf8" });
    for (const d of [gh, real]) {
      const c = { ...kctx, bundledSkillPaths: [d] };
      await expect(checkMounts([mountOf(d)], c)).rejects.toThrow(MountRefusedError);
    }
  });
});

// Spec §6.5: the GitHub skill class `join(realpath(<FH>/state/library/github), <id>, <sha>[, <name>])`.
describe("GitHub skills", () => {
  let hostHome: string;
  let gh: string;
  let gctx: MountCheckContext;
  const mountOf = (source: string, readOnly = true) => ({ source, target: source, readOnly });
  const declare = (...p: string[]) => {
    gctx = { ...gctx, skillPaths: p };
  };
  const reason = (src: string, why: string) => `Mount ${src} isn't allowed: ${why}.`;
  const IN_FACTORY =
    "it is inside BROWNIE_HOME and isn't this agent's workdir or a registered skill";

  beforeEach(() => {
    hostHome = tmp("host-home-");
    const brownie = path.join(hostHome, "brownie");
    gh = path.join(brownie, "state/library/github");
    const workdir = path.join(brownie, "agents/lead/workspace");
    for (const d of [
      path.join(gh, "acme-skills/abc123/grilling"),
      workdir,
      path.join(brownie, "state/agents/bob/x"),
    ])
      mkdirSync(d, { recursive: true });
    mkdirSync(path.join(hostHome, ".ssh/acme-skills/abc123/grilling"), { recursive: true });
    const cliBundle = path.join(tmp("cli-"), "bwn.js");
    writeFileSync(cliBundle, "//");
    gctx = {
      workdir,
      grantedPaths: [],
      skillPaths: [],
      bundledSkillPaths: [],
      configDir: path.join(brownie, "agents/lead/config"),
      kits: [],
      cliBundle,
      brownieHome: brownie,
      home: hostHome,
      dockerSockets: [],
    };
  });

  test("a skill folder, and a whole-repo checkout, mount read-only at their real path", async () => {
    const named = path.join(gh, "acme-skills/abc123/grilling");
    const whole = path.join(gh, "acme-skills/abc123");
    for (const p of [named, whole]) {
      declare(p);
      await expect(checkMounts([mountOf(p)], gctx)).resolves.toEqual([mountOf(p)]);
      await expect(checkMounts([mountOf(p, false)], gctx)).rejects.toThrow(MountRefusedError);
    }
  });

  test("a github checkout that isn't a registered skill isn't mounted", async () => {
    const p = path.join(gh, "acme-skills/abc123/grilling");
    await expect(checkMounts([mountOf(p)], gctx)).rejects.toThrow(
      reason(p, "it isn't one of the agent's allowed mounts"),
    );
  });

  test("state/library/github replaced by a link to ~/.ssh is refused", async () => {
    rmSync(gh, { recursive: true });
    symlinkSync(path.join(hostHome, ".ssh"), gh);
    const p = path.join(gh, "acme-skills/abc123/grilling");
    declare(p);
    await expect(checkMounts([mountOf(p)], gctx)).rejects.toThrow(MountRefusedError);
  });

  test("state/library replaced by a link into state/agents is refused", async () => {
    const lib = path.join(gctx.brownieHome, "state/library");
    const bob = path.join(gctx.brownieHome, "state/agents/bob");
    mkdirSync(path.join(bob, "github/acme-skills/abc123/grilling"), { recursive: true });
    rmSync(lib, { recursive: true });
    symlinkSync(bob, lib);
    const p = path.join(lib, "github/acme-skills/abc123/grilling");
    declare(p);
    await expect(checkMounts([mountOf(p)], gctx)).rejects.toThrow(IN_FACTORY);
  });

  test("a <sha> dir replaced by a link to state/agents/bob is refused", async () => {
    const sha = path.join(gh, "acme-skills/abc123");
    rmSync(sha, { recursive: true });
    symlinkSync(path.join(gctx.brownieHome, "state/agents/bob"), sha);
    for (const p of [sha, path.join(sha, "x")]) {
      declare(p);
      await expect(checkMounts([mountOf(p)], gctx)).rejects.toThrow(IN_FACTORY);
    }
  });

  test("one level up (<id>), the github root, state/library and state/ are refused", async () => {
    const brownie = gctx.brownieHome;
    for (const [p, why] of [
      [path.join(gh, "acme-skills"), IN_FACTORY],
      [gh, IN_FACTORY],
      [path.join(brownie, "state/library"), "it is inside Brownie's state directory"],
      [path.join(brownie, "state"), "it is Brownie's state directory"],
      [path.join(gh, "acme-skills/abc123/grilling/deeper"), IN_FACTORY],
    ] as const) {
      mkdirSync(p, { recursive: true });
      declare(p);
      await expect(checkMounts([mountOf(p)], gctx)).rejects.toThrow(reason(p, why));
    }
  });
});

describe("a harness credential file (spec §8.1)", () => {
  const target = () => path.join(inputs.workdir, ".codex-home/auth.json");
  const keyFile = () => path.join(home, "state/agents/lead/codex-auth.json");
  const declared = () => ({
    ...ctx,
    credentialFiles: [{ hostPath: keyFile(), mountTarget: target(), readOnly: true }],
  });
  const mount = (over: Partial<{ source: string; target: string; readOnly: boolean }> = {}) => ({
    source: keyFile(),
    target: target(),
    readOnly: true,
    ...over,
  });
  beforeEach(() => writeFileSync(keyFile(), ""));

  test("exactly that one file under state/ is allowed, at its declared target", async () => {
    await expect(checkMounts([mount()], declared())).resolves.toEqual([mount()]);
  });

  test("checkMounts accepts its own output with a symlinked BROWNIE_HOME (the launcher re-checks the real paths)", async () => {
    const link = path.join(tmp("bwn-link-"), "fh");
    symlinkSync(home, link);
    const via = (p: string) => path.join(link, path.relative(home, p));
    const linked: MountCheckContext = {
      ...ctx,
      brownieHome: link,
      configDir: via(ctx.configDir),
      workdir: via(inputs.workdir),
      credentialFiles: [{ hostPath: via(keyFile()), mountTarget: via(target()), readOnly: true }],
    };
    const first = await checkMounts(
      [{ source: via(keyFile()), target: via(target()), readOnly: true }],
      linked,
    );
    expect(first[0]?.source).toBe(realpathSync(keyFile()));
    expect(first[0]?.source).not.toBe(via(keyFile()));
    await expect(checkMounts(first, linked)).resolves.toEqual(first);
  });

  test("a mount whose read-only flag differs from the declared one is refused", async () => {
    await expect(checkMounts([mount({ readOnly: false })], declared())).rejects.toThrow(
      MountRefusedError,
    );
  });

  test("a writable declaration is accepted writable and refused read-only", async () => {
    const writable = {
      ...ctx,
      credentialFiles: [{ hostPath: keyFile(), mountTarget: target(), readOnly: false }],
    };
    await expect(checkMounts([mount({ readOnly: false })], writable)).resolves.toEqual([
      mount({ readOnly: false }),
    ]);
    await expect(checkMounts([mount()], writable)).rejects.toThrow(MountRefusedError);
  });

  test("state/ and the agent's state directory are still refused as directories, even with the file declared", async () => {
    for (const dir of [path.join(home, "state"), path.join(home, "state/agents/lead")])
      await expect(
        checkMounts([{ source: dir, target: dir, readOnly: false }], {
          ...declared(),
          grantedPaths: [dir],
        }),
      ).rejects.toThrow(MountRefusedError);
  });

  test("an undeclared file under state/, another agent's key and a different target are refused", async () => {
    mkdirSync(path.join(home, "state/agents/bob"), { recursive: true });
    const bob = path.join(home, "state/agents/bob/codex-auth.json");
    writeFileSync(bob, "");
    await expect(checkMounts([mount({ source: bob })], declared())).rejects.toThrow(
      MountRefusedError,
    );
    await expect(checkMounts([mount()], ctx)).rejects.toThrow(MountRefusedError);
    await expect(
      checkMounts([mount({ target: path.join(inputs.workdir, "elsewhere") })], declared()),
    ).rejects.toThrow(MountRefusedError);
  });

  test("a link in place of the file, or a declared key file of another agent, is refused", async () => {
    const real = path.join(home, "state/agents/lead/real.json");
    writeFileSync(real, "");
    rmSync(keyFile());
    symlinkSync(real, keyFile());
    await expect(checkMounts([mount()], declared())).rejects.toThrow(MountRefusedError);
    mkdirSync(path.join(home, "state/agents/bob"), { recursive: true });
    const bob = path.join(home, "state/agents/bob/codex-auth.json");
    writeFileSync(bob, "");
    await expect(
      checkMounts([mount({ source: bob })], {
        ...ctx,
        credentialFiles: [{ hostPath: bob, mountTarget: target(), readOnly: true }],
      }),
    ).rejects.toThrow(MountRefusedError);
  });

  test("a target outside the workdir is refused even when declared", async () => {
    const out = "/etc/passwd";
    await expect(
      checkMounts([mount({ target: out })], {
        ...ctx,
        credentialFiles: [{ hostPath: keyFile(), mountTarget: out, readOnly: true }],
      }),
    ).rejects.toThrow(MountRefusedError);
  });
});

describe("a Codex workspace's key folder (spec §8.1, B1)", () => {
  const target = () => path.join(inputs.workdir, ".bwn-keys");
  const keys = (owner = "lead") => path.join(home, "state/workspaces", owner, "keys");
  const declared = (hostPath = keys(), readOnly = true, mountTarget = target()) => ({
    ...ctx,
    credentialFiles: [
      {
        hostPath,
        mountTarget,
        readOnly,
        keys: { file: "lead.json", link: path.join(inputs.workdir, ".codex-home/auth.json") },
      },
    ],
  });
  const mount = (over: Partial<{ source: string; target: string; readOnly: boolean }> = {}) => ({
    source: keys(),
    target: target(),
    readOnly: true,
    ...over,
  });
  beforeEach(() => {
    mkdirSync(keys(), { recursive: true });
    writeFileSync(path.join(keys(), "lead.json"), "");
  });

  test("exactly the owner's keys/ folder is allowed, read-only, at <workdir>/.bwn-keys", async () => {
    await expect(checkMounts([mount()], declared())).resolves.toEqual([mount()]);
  });

  test("writable, undeclared, or at another target, it is refused", async () => {
    await expect(checkMounts([mount({ readOnly: false })], declared())).rejects.toThrow(
      MountRefusedError,
    );
    await expect(
      checkMounts([mount({ readOnly: false })], declared(keys(), false)),
    ).rejects.toThrow(MountRefusedError);
    await expect(checkMounts([mount()], ctx)).rejects.toThrow(MountRefusedError);
    for (const t of [
      path.join(inputs.workdir, "elsewhere"),
      path.join(inputs.workdir, ".codex-home/auth.json"),
      "/etc",
    ]) {
      await expect(checkMounts([mount({ target: t })], declared(keys(), true, t))).rejects.toThrow(
        MountRefusedError,
      );
    }
  });

  test("another workspace's keys/, its parent, one key file, or a link in its place is refused", async () => {
    mkdirSync(keys("bob"), { recursive: true });
    const file = path.join(keys(), "lead.json");
    for (const p of [keys("bob"), path.dirname(keys()), file])
      await expect(checkMounts([mount({ source: p })], declared(p))).rejects.toThrow(
        MountRefusedError,
      );
    const real = path.join(home, "state/workspaces/lead/real-keys");
    mkdirSync(real);
    rmSync(keys(), { recursive: true });
    symlinkSync(real, keys());
    await expect(checkMounts([mount()], declared())).rejects.toThrow(MountRefusedError);
  });
});

describe("a ChatGPT account file (spec §8.1)", () => {
  const target = () => path.join(inputs.workdir, ".codex-home/auth.json");
  const acct = (id = "acct-1") => path.join(home, "state/credentials/codex", id, "auth.json");
  const declare = (source: string) => ({
    ...ctx,
    credentialFiles: [{ hostPath: source, mountTarget: target(), readOnly: false, account: true }],
  });
  const mount = (source: string) => ({ source, target: target(), readOnly: false });
  beforeEach(() => {
    mkdirSync(path.dirname(acct()), { recursive: true });
    writeFileSync(acct(), "{}");
  });

  test("accepts exactly the account file, read-write, at its declared target", async () => {
    await expect(checkMounts([mount(acct())], declare(acct()))).resolves.toEqual([
      mount(realpathSync(acct())),
    ]);
    await expect(
      checkMounts([{ ...mount(acct()), readOnly: true }], declare(acct())),
    ).rejects.toThrow(MountRefusedError);
  });

  test("refuses the account directory, another agent's key file and a path outside credentials/codex", async () => {
    mkdirSync(path.join(home, "state/agents/bob"), { recursive: true });
    const bob = path.join(home, "state/agents/bob/codex-auth.json");
    writeFileSync(bob, "");
    const other = path.join(home, "state/credentials/codex/acct-1/other.json");
    writeFileSync(other, "");
    const deep = path.join(home, "state/credentials/codex/acct-1/sub/auth.json");
    mkdirSync(path.dirname(deep), { recursive: true });
    writeFileSync(deep, "");
    for (const p of [path.dirname(acct()), bob, other, deep, path.join(home, "state/credentials")])
      await expect(checkMounts([mount(p)], declare(p))).rejects.toThrow(MountRefusedError);
    await expect(checkMounts([mount(acct())], ctx)).rejects.toThrow(MountRefusedError);
  });

  test("refuses a link in place of the file, a `..` spelling and an invalid account id", async () => {
    const real = path.join(home, "state/agents/lead-real.json");
    writeFileSync(real, "");
    rmSync(acct());
    symlinkSync(real, acct());
    await expect(checkMounts([mount(acct())], declare(acct()))).rejects.toThrow(MountRefusedError);
    rmSync(acct());
    writeFileSync(acct(), "{}");
    const dotted = `${home}/state/credentials/codex/acct-1/../acct-1/auth.json`;
    await expect(checkMounts([mount(dotted)], declare(dotted))).rejects.toThrow(MountRefusedError);
    const bad = path.join(home, "state/credentials/codex/has space/auth.json");
    mkdirSync(path.dirname(bad), { recursive: true });
    writeFileSync(bad, "");
    await expect(checkMounts([mount(bad)], declare(bad))).rejects.toThrow(MountRefusedError);
  });

  test("a missing or refused account file reads with a fixed message that never names the account id, fix credentials", async () => {
    const id = "acct-secret-id";
    const p = acct(id);
    const expectFixed = async (promise: Promise<unknown>) => {
      const err = await promise.then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(MountRefusedError);
      expect((err as Error).message).toBe(
        "The ChatGPT sign-in for this credential is missing. Sign in again.",
      );
      expect((err as Error).message).not.toContain(id);
      expect((err as { fix?: string }).fix).toBe("credentials");
    };
    // Missing file.
    await expectFixed(checkMounts([mount(p)], declare(p)));
    // Present, but the mount's flag differs from the declaration.
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, "{}");
    await expectFixed(checkMounts([{ ...mount(p), readOnly: true }], declare(p)));
  });

  test("the file must be the declared account's: a folder link to another account's file is refused", async () => {
    mkdirSync(path.dirname(acct("acct-2")), { recursive: true });
    writeFileSync(acct("acct-2"), "{}");
    rmSync(path.dirname(acct()), { recursive: true });
    symlinkSync(path.dirname(acct("acct-2")), path.dirname(acct()));
    await expect(checkMounts([mount(acct())], declare(acct()))).rejects.toThrow(MountRefusedError);
  });

  test("a target outside the workdir is refused", async () => {
    const out = "/etc/passwd";
    await expect(
      checkMounts([{ ...mount(acct()), target: out }], {
        ...ctx,
        credentialFiles: [{ hostPath: acct(), mountTarget: out, readOnly: false, account: true }],
      }),
    ).rejects.toThrow(MountRefusedError);
  });
});
