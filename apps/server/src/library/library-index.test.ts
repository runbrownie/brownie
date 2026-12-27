import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { SkillSourceRow } from "@brownie/db";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const walked = vi.hoisted(() => ({ calls: 0 }));
vi.mock("./skill-files.ts", async (orig) => {
  const actual = await orig<typeof import("./skill-files.ts")>();
  return {
    ...actual,
    walkSkill: (...a: Parameters<typeof actual.walkSkill>) => {
      walked.calls++;
      return actual.walkSkill(...a);
    },
  };
});

import { createFakeDrive } from "../drive/testing/fake-drive.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { LibraryIndex, type LibraryStore, type ProfilesPort } from "./library-index.ts";

let tmp: string;
let claude: string;
let home: string;
let drive: ReturnType<typeof createFakeDrive>;
beforeEach(() => {
  drive = createFakeDrive();
  tmp = realpathSync(mkdtempSync(path.join(tmpdir(), "bwn-lib-")));
  claude = path.join(tmp, "claude");
  home = path.join(tmp, "home");
  mkdirSync(path.join(claude, "skills"), { recursive: true });
  mkdirSync(home);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const md = (dir: string, fm: string) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "SKILL.md"), `---\n${fm}\n---\n# x\n`);
  return dir;
};
/** A skill folder on the drive with a SKILL.md. */
const dmd = async (folder: string, fm: string) => {
  await drive.write(`${folder}/SKILL.md`, Buffer.from(`---\n${fm}\n---\n# x\n`));
  return folder;
};
const host = (name: string, fm = `name: ${name}\ndescription: about ${name}`) =>
  md(path.join(claude, "skills", name), fm);

const SHA = "a".repeat(40);
const source = (o: Partial<SkillSourceRow>): SkillSourceRow => ({
  id: "11111111-1111-4111-8111-111111111111",
  kind: "github",
  path: null,
  repo: "acme/x",
  subpath: "",
  branch: "main",
  commit: SHA,
  committedAt: null,
  subject: null,
  trees: null,
  updateCommit: null,
  updateAt: null,
  updateSubject: null,
  checkedAt: null,
  checkError: null,
  skills: ["tdd"],
  state: "ready",
  startedAt: new Date(0),
  addedById: "u-or",
  addedAt: new Date(0),
  deletedAt: null,
  ...o,
});

interface ProfileFixture {
  skills?: string[];
  bundled?: string[];
}
function make(
  o: {
    sources?: SkillSourceRow[];
    profiles?: Record<string, ProfileFixture>;
    agents?: { ref: string; handle: string; skills: string[] }[];
    checkingSince?: (id: string) => string | undefined;
  } = {},
) {
  const profiles = o.profiles ?? {};
  const port: ProfilesPort = {
    names: async () => Object.keys(profiles).sort(),
    bundledSkillsOf: async (n) => profiles[n]?.bundled ?? [],
    indexedConfigs: async () =>
      new Map(Object.entries(profiles).map(([n, p]) => [n, { skills: p.skills ?? [] }])),
  };
  const store: LibraryStore = {
    sources: async () => o.sources ?? [],
    agents: async () => o.agents ?? [],
  };
  return new LibraryIndex({
    db: undefined as never,
    readModel: undefined as never,
    store,
    hostClaudeDir: claude,
    drive,
    profiles: () => port,
    checkingSince: o.checkingSince,
  });
}

/** A GitHub source's skill folder on the drive, with the install record that says its pin is written. */
const githubDir = async (id: string, ...rest: string[]) => {
  await drive.write(
    `/library/${id}/.brownie-install.json`,
    Buffer.from(JSON.stringify({ commit: SHA, exec: {} })),
  );
  return `/library/${id}/${rest.join("/")}`;
};

test("host discovery skips zips, folders without SKILL.md and invalid names", async () => {
  host("good");
  writeFileSync(path.join(claude, "skills", "x.zip"), "z");
  mkdirSync(path.join(claude, "skills", "nomd"));
  host("bad name");
  host(".hidden");
  const groups = await make().skills(SYSTEM);
  expect(groups[0]).toMatchObject({ group: "host", kind: "host" });
  expect(groups[0]?.skills.map((s) => s.name)).toEqual(["good"]);
  expect(groups[0]?.skills[0]).toMatchObject({ description: "about good", state: "ok" });
});

test("a frontmatter name that differs from the folder is still usable, under the folder's name", async () => {
  host("foo", "name: bar");
  const idx = make();
  expect(await idx.resolveSkill("foo")).toMatchObject({ ok: true, name: "foo" });
  expect((await idx.skills(SYSTEM))[0]?.skills[0]).toMatchObject({ name: "foo", state: "ok" });
});

test("a host skill resolves to its drive folder with ref host", async () => {
  host("alpha");
  expect(await make().resolveSkill("alpha")).toEqual({
    ok: true,
    name: "alpha",
    dir: "/library/host/alpha",
    ref: "host",
  });
  expect((await drive.read("/library/host/alpha/SKILL.md"))?.body.toString()).toContain(
    "name: alpha",
  );
});

test("an unknown name is not_added", async () => {
  expect(await make().resolveSkill("nope")).toEqual({ ok: false, reason: "not_added" });
});

test("a top-level host symlink is followed", async () => {
  const real = md(path.join(tmp, "elsewhere"), "name: linked");
  symlinkSync(real, path.join(claude, "skills", "linked"));
  expect(await make().resolveSkill("linked")).toMatchObject({
    ok: true,
    dir: "/library/host/linked",
  });
});

test("a picked folder-source skill replaced by a link is unusable, and a deleted one is missing", async () => {
  const src = path.join(tmp, "src");
  md(path.join(src, "a"), "name: a");
  md(path.join(src, "b"), "name: b");
  const idx = make({
    sources: [source({ kind: "folder", path: src, repo: null, skills: ["a", "b"] })],
  });
  expect(await idx.resolveSkill("a")).toMatchObject({
    ok: true,
    ref: "folder",
    dir: "/library/11111111-1111-4111-8111-111111111111/a",
  });

  const target = md(path.join(tmp, "other"), "name: a");
  rmSync(path.join(src, "a"), { recursive: true });
  symlinkSync(target, path.join(src, "a"));
  expect(await idx.resolveSkill("a")).toEqual({
    ok: false,
    reason: "unusable",
    detail: "It's a link",
  });

  rmSync(path.join(src, "b"), { recursive: true });
  expect(await idx.resolveSkill("b")).toMatchObject({ ok: false, reason: "missing" });
});

test("a one-skill folder source resolves at the path itself", async () => {
  const src = md(path.join(tmp, "solo"), "name: solo");
  const idx = make({
    sources: [source({ kind: "folder", path: src, repo: null, skills: ["solo"] })],
  });
  expect(await idx.resolveSkill("solo")).toMatchObject({
    ok: true,
    dir: "/library/11111111-1111-4111-8111-111111111111/solo",
    ref: "folder",
  });
});

test("a registered GitHub skill hides the host skill of the same name and resolves to the cache", async () => {
  host("tdd");
  const s = source({});
  const dir = await dmd(await githubDir(s.id, "tdd"), "name: tdd\ndescription: from github");
  const idx = make({ sources: [s] });
  expect(await idx.resolveSkill("tdd")).toEqual({
    ok: true,
    name: "tdd",
    dir,
    ref: `github:${SHA}`,
  });
  const groups = await idx.skills(SYSTEM);
  expect(groups.map((g) => g.group)).toEqual(["host", `source:${s.id}`]);
  expect(groups[0]?.skills[0]).toMatchObject({
    name: "tdd",
    state: "hidden",
    stateDetail: "the name is used by acme/x",
  });
  expect(groups[1]?.skills[0]).toMatchObject({
    name: "tdd",
    state: "ok",
    description: "from github",
  });
  expect(groups[1]).toMatchObject({
    kind: "source",
    source: { repo: "acme/x", pin: SHA, skillCount: 1 },
  });
});

test("a one-skill GitHub source resolves at its own skill folder", async () => {
  const s = source({ skills: ["solo"] });
  const dir = await dmd(await githubDir(s.id, "solo"), "name: solo");
  expect(await make({ sources: [s] }).resolveSkill("solo")).toMatchObject({ ok: true, dir });
});

test("a missing GitHub cache dir is missing, with Fetch again", async () => {
  const s = source({});
  expect(await make({ sources: [s] }).resolveSkill("tdd")).toEqual({
    ok: false,
    reason: "missing",
    detail: "Fetch again",
  });
});

test("a GitHub skill whose cache holds no code is flagged fetchAgain on its row and detail", async () => {
  const s = source({});
  const idx = make({ sources: [s] });
  const row = (await idx.skills(SYSTEM)).find((g) => g.group === `source:${s.id}`)?.skills[0];
  expect(row).toMatchObject({ state: "missing", stateDetail: "Fetch again", fetchAgain: true });
  expect(await idx.detail(`source:${s.id}`, "tdd", SYSTEM)).toMatchObject({ fetchAgain: true });
});

test("a missing host skill is not flagged fetchAgain", async () => {
  const idx = make({ profiles: { dev: { skills: ["ghost"] } } });
  const d = await idx.detail("unknown", "ghost", SYSTEM);
  expect(d.state).toBe("missing");
  expect(d.fetchAgain).toBeUndefined();
});

test("bundled skills form a group per profile and never resolve", async () => {
  await dmd("/profiles/dev/skills/mine", "name: mine\ndescription: local one");
  const idx = make({ profiles: { dev: { bundled: ["mine"] }, ops: {} } });
  const groups = await idx.skills(SYSTEM);
  expect(groups.map((g) => g.group)).toEqual(["host", "profile:dev"]);
  expect(groups[1]).toMatchObject({ kind: "profile", profile: "dev" });
  expect(groups[1]?.skills[0]).toMatchObject({
    name: "mine",
    description: "local one",
    state: "ok",
  });
  expect(await idx.resolveSkill("mine")).toEqual({ ok: false, reason: "not_added" });
});

test("a bundled skill has no users of its own and does not take a same-named entry's", async () => {
  host("shared");
  await dmd("/profiles/dev/skills/shared", "name: shared");
  const idx = make({
    profiles: { dev: { bundled: ["shared"] }, ops: { skills: ["shared"] } },
    agents: [{ ref: "r-ann", handle: "ann", skills: ["shared"] }],
  });
  const groups = await idx.skills(SYSTEM);
  expect(groups.map((g) => g.group)).toEqual(["host", "profile:dev"]);
  expect(groups[0]?.skills[0]).toMatchObject({
    name: "shared",
    usedBy: { kits: 0, profiles: 1, agents: 1 },
  });
  expect(groups[1]?.skills[0]).toMatchObject({
    name: "shared",
    usedBy: { kits: 0, profiles: 0, agents: 0 },
  });
});

test("a name a profile lists that resolves nowhere is in the unknown group with its users", async () => {
  host("here");
  const idx = make({
    profiles: { dev: { skills: ["here", "gone"] }, ops: { skills: ["gone"] } },
    agents: [
      { ref: "r-ann", handle: "ann", skills: ["here", "gone"] },
      { ref: "r-bob", handle: "bob", skills: ["other"] },
      { ref: "r-cy", handle: "cy", skills: ["gone"] },
    ],
  });
  const groups = await idx.skills(SYSTEM);
  expect(groups.map((g) => g.group)).toEqual(["host", "unknown"]);
  const unknown = groups[1];
  expect(unknown?.skills).toEqual([
    {
      name: "gone",
      description: "",
      state: "missing",
      usedBy: { kits: 0, profiles: 2, agents: 2 },
    },
    {
      name: "other",
      description: "",
      state: "missing",
      usedBy: { kits: 0, profiles: 0, agents: 1 },
    },
  ]);
  expect(groups[0]?.skills[0]).toMatchObject({
    name: "here",
    usedBy: { kits: 0, profiles: 1, agents: 1 },
  });
});

test("usedBy lists the profiles that list a name and the agents whose agent.yaml lists it", async () => {
  const idx = make({
    profiles: { dev: { skills: ["x"] }, ops: { skills: ["y"] } },
    agents: [
      { ref: "r-ann", handle: "ann", skills: ["x"] },
      { ref: "r-bob", handle: "bob", skills: ["x", "y"] },
      // An agent's file is its whole skill list: no profile adds to it (spec §6.1).
      { ref: "r-cy", handle: "cy", skills: [] },
    ],
  });
  expect(await idx.usedBy("x", SYSTEM)).toEqual({
    kits: [],
    profiles: ["dev"],
    agents: ["ann", "bob"],
  });
  expect(await idx.usedBy("y", SYSTEM)).toEqual({ kits: [], profiles: ["ops"], agents: ["bob"] });
});

test("a host skill is Hidden only by a ready source, the same rule the resolver uses", async () => {
  host("tdd");
  const idx = make({ sources: [source({ state: "adding", skills: ["tdd"] })] });
  expect((await idx.skills(SYSTEM))[0]?.skills[0]).toMatchObject({ name: "tdd", state: "ok" });
  expect(await idx.resolveSkill("tdd")).toMatchObject({ ok: true, ref: "host" });
  const ready = make({ sources: [source({ skills: ["tdd"] })] });
  expect((await ready.skills(SYSTEM))[0]?.skills[0]).toMatchObject({
    name: "tdd",
    state: "hidden",
  });
});

test("a host skill's detail has its row, files and SKILL.md; a link to it is followed", async () => {
  const dir = host("tdd");
  writeFileSync(path.join(dir, "notes.txt"), "n");
  const idx = make();
  const d = await idx.detail("host", "tdd", SYSTEM);
  expect(d).toMatchObject({ group: "host", name: "tdd", state: "ok", description: "about tdd" });
  expect(d.files).toEqual({ shown: 2, total: 2 });
  expect(d.frontmatter).toEqual([
    { key: "name", value: "tdd" },
    { key: "description", value: "about tdd" },
  ]);
  expect(d.frontmatterError).toBeNull();
  const files = await idx.skillFiles("host", "tdd", SYSTEM);
  expect(files.dir).toBe("/library/host/tdd");
  expect([...files.walk.shown].sort()).toEqual(["SKILL.md", "notes.txt"]);
});

test("a skill's detail carries its hooks and everyone who lists it, sorted", async () => {
  host(
    "x",
    "name: x\ndescription: d\nhooks:\n  PreToolUse:\n    - matcher: Bash\n      hooks:\n        - type: command\n          command: ./guard.sh",
  );
  const idx = make({
    profiles: { dev: { skills: ["x"] }, ops: { skills: [] } },
    sources: [],
    agents: [
      { ref: "r-bo", handle: "bo", skills: ["x"] },
      { ref: "r-ada", handle: "ada", skills: ["x"] },
      { ref: "r-cy", handle: "cy", skills: ["y"] },
    ],
  });
  const d = await idx.detail("host", "x", SYSTEM);
  expect(d.hooks).toEqual([{ event: "PreToolUse", matcher: "Bash", command: "./guard.sh" }]);
  expect(d.users).toEqual({
    agents: [
      { ref: "r-ada", handle: "ada" },
      { ref: "r-bo", handle: "bo" },
    ],
    profiles: ["dev"],
    kits: [],
  });
  expect(d.frontmatter.map((r) => r.key)).toEqual(["name", "description", "hooks"]);
});

test("a skill listed by a kit, a profile and agents names them all; a bundled skill has only its profile", async () => {
  host("x");
  await dmd("/profiles/dev/skills/x", "name: x");
  const idx = new LibraryIndex({
    db: undefined as never,
    readModel: undefined as never,
    store: {
      sources: async () => [],
      agents: async () => [
        { ref: "r-bo", handle: "bo", skills: ["x"] },
        { ref: "r-ada", handle: "ada", skills: ["x"] },
      ],
    },
    hostClaudeDir: claude,
    drive,
    profiles: () => ({
      names: async () => ["dev"],
      bundledSkillsOf: async () => ["x"],
      indexedConfigs: async () => new Map([["dev", { skills: ["x"] }]]),
    }),
    kits: () => ({
      indexed: async () => [{ name: "k1", config: { skills: ["x"] } }],
      bundledSkillsOf: async () => [],
    }),
  });
  expect((await idx.detail("host", "x", SYSTEM)).users).toEqual({
    agents: [
      { ref: "r-ada", handle: "ada" },
      { ref: "r-bo", handle: "bo" },
    ],
    profiles: ["dev"],
    kits: ["k1"],
  });
  expect((await idx.detail("profile:dev", "x", SYSTEM)).users).toEqual({
    agents: [],
    profiles: ["dev"],
    kits: [],
  });
});

test("the detail of a skill over 2,000 files counts the rest", async () => {
  const dir = host("big");
  mkdirSync(path.join(dir, "d"));
  for (let i = 0; i < 2049; i++) writeFileSync(path.join(dir, "d", `f${i}.txt`), "");
  expect((await make().detail("host", "big", SYSTEM)).files).toEqual({ shown: 2000, total: 2050 });
});

test("a source skill and a bundled skill resolve in their own groups", async () => {
  const s = source({});
  await dmd(await githubDir(s.id, "tdd"), "name: tdd");
  await dmd("/profiles/dev/skills/mine", "name: mine");
  await drive.write("/profiles/dev/skills/mine/a.txt", Buffer.from("local"));
  const idx = make({ sources: [s], profiles: { dev: { bundled: ["mine"] } } });
  expect((await idx.detail(`source:${s.id}`, "tdd", SYSTEM)).files).toEqual({ shown: 1, total: 1 });
  expect([...(await idx.skillFiles("profile:dev", "mine", SYSTEM)).walk.shown].sort()).toEqual([
    "SKILL.md",
    "a.txt",
  ]);
});

test("a skill with no usable folder has no files, and a name the group lacks is a 404", async () => {
  const idx = make({ profiles: { dev: { skills: ["ghost"] } } });
  expect(await idx.detail("unknown", "ghost", SYSTEM)).toMatchObject({
    state: "missing",
    files: { shown: 0, total: 0 },
    frontmatter: [],
    frontmatterError: null,
  });
  await expect(idx.detail("host", "ghost", SYSTEM)).rejects.toMatchObject({
    status: 404,
    code: "skill_not_found",
  });
  await expect(idx.skillFiles("unknown", "ghost", SYSTEM)).rejects.toMatchObject({
    status: 409,
    code: "skill_unavailable",
  });
  await expect(idx.skillFiles("host", "ghost", SYSTEM)).rejects.toMatchObject({
    status: 404,
    code: "skill_not_found",
  });
});

test("a link picked inside a folder source never exposes its target's files", async () => {
  const root = path.join(tmp, "folder-src");
  md(path.join(tmp, "elsewhere"), "name: x");
  mkdirSync(root);
  symlinkSync(path.join(tmp, "elsewhere"), path.join(root, "x"));
  const idx = make({
    sources: [source({ kind: "folder", path: root, repo: null, skills: ["x"] })],
  });
  const id = "11111111-1111-4111-8111-111111111111";
  expect(await idx.detail(`source:${id}`, "x", SYSTEM)).toMatchObject({
    state: "unusable",
    files: { shown: 0, total: 0 },
    frontmatter: [],
  });
  await expect(idx.skillFiles(`source:${id}`, "x", SYSTEM)).rejects.toMatchObject({
    status: 409,
    code: "skill_unavailable",
    message: "It's a link",
  });
});

test("linkPrefixes: the Library's folder on the drive", async () => {
  expect(await make().linkPrefixes()).toEqual(["/library"]);
});

test("a source summary carries what the list needs for its state: the update, a failed check, when an add started, and a running check", async () => {
  const ids = [
    "11111111-1111-4111-8111-111111111111",
    "22222222-2222-4222-8222-222222222222",
    "33333333-3333-4333-8333-333333333333",
    "44444444-4444-4444-8444-444444444444",
  ] as const;
  const [plain, upd, failed, adding] = ids;
  const idx = make({
    sources: [
      source({ id: plain, addedAt: new Date(1) }),
      source({ id: upd, updateCommit: "b".repeat(40), addedAt: new Date(2) }),
      source({ id: failed, checkError: "git failed", addedAt: new Date(3) }),
      source({
        id: adding,
        state: "adding",
        skills: ["tdd"],
        startedAt: new Date("2026-11-24T10:00:00.000Z"),
        addedAt: new Date(4),
      }),
    ],
    checkingSince: (id) => (id === upd ? "2026-11-24T10:05:00.000Z" : undefined),
  });
  const summaries = (await idx.skills(SYSTEM))
    .filter((g) => g.kind === "source")
    .map((g) => (g.kind === "source" ? g.source : undefined));
  expect(
    summaries.map((s) => ({
      update: s?.update,
      failed: s?.checkFailed,
      since: s?.since,
      checking: s?.checking,
    })),
  ).toEqual([
    { update: false, failed: false, since: null, checking: null },
    { update: true, failed: false, since: null, checking: { since: "2026-11-24T10:05:00.000Z" } },
    { update: false, failed: true, since: null, checking: null },
    { update: false, failed: false, since: "2026-11-24T10:00:00.000Z", checking: null },
  ]);
});

test("a second file list of the same skill within the TTL doesn't walk it again", async () => {
  host("tdd");
  const idx = make({});
  walked.calls = 0;
  await idx.skillFiles("host", "tdd", SYSTEM);
  await idx.skillFiles("host", "tdd", SYSTEM);
  await idx.detail("host", "tdd", SYSTEM);
  expect(walked.calls).toBe(1);
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(Date.now() + 10_000);
    await idx.skillFiles("host", "tdd", SYSTEM);
    expect(walked.calls).toBe(2);
  } finally {
    vi.useRealTimers();
  }
});

test("forgetWalks makes the next list walk again", async () => {
  host("tdd");
  const idx = make({});
  walked.calls = 0;
  await idx.skillFiles("host", "tdd", SYSTEM);
  idx.forgetWalks();
  await idx.skillFiles("host", "tdd", SYSTEM);
  expect(walked.calls).toBe(2);
});

test("detail and skillDir find a row as the listing builds it, in every group", async () => {
  host("plain");
  host("shared"); // also picked from the folder source: hidden on the host
  const pick = path.join(tmp, "picks");
  md(path.join(pick, "shared"), "name: shared\ndescription: picked");
  md(path.join(pick, "gone-later"), "name: gone-later\ndescription: g");
  await dmd("/profiles/dev/skills/mine", "name: mine\ndescription: local");
  await dmd("/kits/k1/skills/kitted", "name: kitted\ndescription: from a kit");
  const folder = source({
    id: "22222222-2222-4222-8222-222222222222",
    kind: "folder",
    path: pick,
    repo: null,
    skills: ["shared", "gone-later", "absent"],
  });
  const idx = new LibraryIndex({
    db: undefined as never,
    readModel: undefined as never,
    store: {
      sources: async () => [folder],
      agents: async () => [{ ref: "r-ada", handle: "ada", skills: ["plain", "ghost"] }],
    },
    hostClaudeDir: claude,
    drive,
    profiles: () => ({
      names: async () => ["dev"],
      bundledSkillsOf: async (p) => (p === "dev" ? ["mine"] : []),
      indexedConfigs: async () => new Map([["dev", { skills: ["shared"] }]]),
    }),
    kits: () => ({
      indexed: async () => [{ name: "k1", config: { skills: ["plain"] } }],
      bundledSkillsOf: async (k) => (k === "k1" ? ["kitted"] : []),
    }),
  });
  const groups = await idx.skills(SYSTEM);
  expect(groups.map((g) => g.group)).toEqual([
    "host",
    `source:${folder.id}`,
    "profile:dev",
    "kit:k1",
    "unknown",
  ]);
  for (const g of groups)
    for (const row of g.skills) {
      const d = await idx.detail(g.group, row.name, SYSTEM);
      expect({ ...d, group: g.group }, `${g.group} ${row.name}`).toMatchObject(row);
      // A hidden host skill is still readable: only the Library namespace prefers the picked one.
      if (row.state === "ok" || row.state === "hidden")
        expect(await idx.skillDir(g.group, row.name, SYSTEM)).toBeTruthy();
      else
        await expect(idx.skillDir(g.group, row.name, SYSTEM)).rejects.toMatchObject({
          code: "skill_unavailable",
        });
    }
  expect(groups[0]?.skills.find((s) => s.name === "shared")?.state).toBe("hidden");
  for (const [group, name] of [
    ["host", "nope"],
    ["kit:k1", "mine"],
    ["profile:dev", "kitted"],
    ["unknown", "plain"],
    [`source:${folder.id}`, "plain"],
  ] as const)
    await expect(idx.detail(group, name, SYSTEM)).rejects.toMatchObject({
      code: "skill_not_found",
    });
});

test("a folder source is mirrored to the drive at each read: an edit lands, a deleted file goes, a link and a rejected name are left out", async () => {
  const src = path.join(tmp, "mirror");
  const dir = md(path.join(src, "a"), "name: a\ndescription: v1");
  writeFileSync(path.join(dir, "old.txt"), "old");
  writeFileSync(path.join(dir, "x.swp"), "editor leftover");
  symlinkSync(path.join(tmp, "elsewhere"), path.join(dir, "ln"));
  const id = "11111111-1111-4111-8111-111111111111";
  const idx = make({ sources: [source({ kind: "folder", path: src, repo: null, skills: ["a"] })] });
  await idx.resolveSkill("a");
  expect([...drive.files().keys()].sort()).toEqual([
    `/library/${id}/a/SKILL.md`,
    `/library/${id}/a/old.txt`,
  ]);

  md(dir, "name: a\ndescription: v2");
  rmSync(path.join(dir, "old.txt"));
  const groups = await idx.skills(SYSTEM);
  expect(groups[1]?.skills[0]).toMatchObject({ name: "a", description: "v2" });
  expect([...drive.files().keys()]).toEqual([`/library/${id}/a/SKILL.md`]);
});

test("a mirrored skill's script made executable is written again as executable", async () => {
  const src = path.join(tmp, "mirror-mode");
  const dir = md(path.join(src, "a"), "name: a\ndescription: v1");
  writeFileSync(path.join(dir, "run.sh"), "#!/bin/sh\n", { mode: 0o644 });
  const id = "11111111-1111-4111-8111-111111111111";
  const idx = make({ sources: [source({ kind: "folder", path: src, repo: null, skills: ["a"] })] });
  await idx.resolveSkill("a");
  expect(await drive.stat(`/library/${id}/a/run.sh`)).toMatchObject({ executable: false });

  chmodSync(path.join(dir, "run.sh"), 0o755);
  await idx.skills(SYSTEM);
  expect(await drive.stat(`/library/${id}/a/run.sh`)).toMatchObject({ executable: true });
});

test("a host or folder skill holding a file over 72 MB is unusable, naming the file, and nothing of it is mirrored", async () => {
  const big = (dir: string) => {
    writeFileSync(path.join(dir, "big.bin"), "");
    truncateSync(path.join(dir, "big.bin"), 72 * 1024 * 1024 + 1);
  };
  big(host("h"));
  const src = path.join(tmp, "folder");
  big(md(path.join(src, "a"), "name: a\ndescription: d"));
  const idx = make({ sources: [source({ kind: "folder", path: src, repo: null, skills: ["a"] })] });
  const groups = await idx.skills(SYSTEM);
  expect(groups[0]?.skills[0]).toMatchObject({
    name: "h",
    state: "unusable",
    stateDetail: "h/big.bin is over 72 MB, the drive's limit.",
  });
  expect(groups[1]?.skills[0]).toMatchObject({
    name: "a",
    state: "unusable",
    stateDetail: "a/big.bin is over 72 MB, the drive's limit.",
  });
  expect(await idx.resolveSkill("a")).toMatchObject({ ok: false, reason: "unusable" });
  expect(drive.files().size).toBe(0);
});

test.each([
  ["a one-skill subpath", { commit: SHA, exec: {}, one: true }, true],
  ["a folder of skills", { commit: SHA, exec: {}, one: false }, false],
  ["an install of another commit", { commit: "b".repeat(40), exec: {}, one: true }, null],
])(
  "a GitHub source's summary says whether its subpath is the one skill: %s",
  async (_, install, want) => {
    const id = "11111111-1111-4111-8111-111111111111";
    await drive.write(`/library/${id}/.brownie-install.json`, Buffer.from(JSON.stringify(install)));
    const groups = await make({ sources: [source({ subpath: "skills/tdd" })] }).skills(SYSTEM);
    const g = groups.find((x) => x.kind === "source");
    expect(g?.kind === "source" && g.source.oneSkill).toBe(want);
  },
);
