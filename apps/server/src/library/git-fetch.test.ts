import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createFakeDrive } from "../drive/testing/fake-drive.ts";
import { readInstall } from "./drive-sync.ts";
import { GitError, runGit } from "./git.ts";
import {
  CommitMismatchError,
  fetchCommit,
  installSkills,
  joinRepoPath,
  repoUrl,
  resolveRef,
  treeShas,
} from "./git-fetch.ts";
import { makeFixtureRepo } from "./testing/fixture-repo.ts";

vi.mock("./git.ts", async (orig) => {
  const m = await orig<typeof import("./git.ts")>();
  return { ...m, runGit: vi.fn(m.runGit) };
});

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "bwn-fetch-"));
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const o = { allowFile: true };
/** The whole repo: no subpath, every skill. */
const WHOLE = { subpath: "" };

test("repoUrl joins base, owner and repo", () => {
  expect(repoUrl("https://github.com", { owner: "acme", repo: "x" })).toBe(
    "https://github.com/acme/x.git",
  );
});

test("resolveRef takes the exact branch line, never a decoy that tail-matches", async () => {
  const f = await makeFixtureRepo(path.join(tmp, "r"), {
    commits: [{ a: "1" }, { a: "2" }],
    branches: { "x/refs/heads/main": 0 },
  });
  expect(await resolveRef(f.url, "main", o)).toEqual({ sha: f.shas[1], branch: "main" });
});

test("resolveRef refuses when only a decoy matches", async () => {
  const f = await makeFixtureRepo(path.join(tmp, "r"), {
    commits: [{ a: "1" }],
    defaultBranch: "dev",
    branches: { "x/refs/heads/main": 0 },
  });
  await expect(resolveRef(f.url, "main", { ...o, label: "acme/x" })).rejects.toThrow(
    "No branch main in acme/x.",
  );
});

test("resolveRef returns the default branch's name for null", async () => {
  const f = await makeFixtureRepo(path.join(tmp, "r"), {
    commits: [{ a: "1" }],
    defaultBranch: "dev",
  });
  expect(await resolveRef(f.url, null, o)).toEqual({ sha: f.shas[0], branch: "dev" });
});

test("fetchCommit returns date and subject and checks out the commit", async () => {
  const f = await makeFixtureRepo(path.join(tmp, "r"), {
    commits: [{ "s/SKILL.md": "one" }, { "s/SKILL.md": "two" }],
  });
  const co = path.join(tmp, "co");
  const r = await fetchCommit(f.url, f.shas[0] as string, co, WHOLE, o);
  expect(r.subject).toBe("commit 1");
  // #217: git's %cI prints UTC as "Z" or "+00:00" depending on the version: compare the instant.
  expect(Date.parse(r.committedAt)).toBe(Date.parse("2026-01-01T00:00:00Z"));
  expect(readFileSync(path.join(co, "s/SKILL.md"), "utf8")).toBe("one");
});

test("fetchCommit fails closed when git returns another commit", async () => {
  const f = await makeFixtureRepo(path.join(tmp, "r"), { commits: [{ a: "1" }] });
  const bin = path.join(tmp, "fakegit");
  writeFileSync(
    bin,
    `#!/bin/sh\nfor a in "$@"; do if [ "$a" = rev-parse ]; then echo ${"b".repeat(40)}; exit 0; fi; done\nexec git "$@"\n`,
  );
  chmodSync(bin, 0o755);
  const err = await fetchCommit(f.url, f.shas[0] as string, path.join(tmp, "co"), WHOLE, {
    ...o,
    gitBin: bin,
    label: "acme/x",
  }).catch((e) => e);
  expect(err).toBeInstanceOf(CommitMismatchError);
  expect(err.message).toBe(`acme/x didn't return commit ${(f.shas[0] as string).slice(0, 7)}.`);
});

test("fetchCommit and resolveRef stop at the operation budget", async () => {
  const f = await makeFixtureRepo(path.join(tmp, "r"), { commits: [{ a: "1" }] });
  const bin = path.join(tmp, "slowgit");
  writeFileSync(bin, "#!/bin/sh\nsleep 30\n");
  chmodSync(bin, 0o755);
  const slow = { ...o, gitBin: bin, budgetMs: 200 };
  const t0 = Date.now();
  await expect(resolveRef(f.url, "main", slow)).rejects.toThrow(/timed out/);
  await expect(
    fetchCommit(f.url, f.shas[0] as string, path.join(tmp, "co"), WHOLE, slow),
  ).rejects.toThrow(GitError);
  expect(Date.now() - t0).toBeLessThan(5000);
});

test("a symlink arrives as a regular file and a gitlink as an empty dir", async () => {
  const f = await makeFixtureRepo(path.join(tmp, "r"), {
    commits: [{ real: "x", link: { symlink: "real" }, sub: { gitlink: true } }],
  });
  const co = path.join(tmp, "co");
  await fetchCommit(f.url, f.shas[0] as string, co, WHOLE, o);
  expect(lstatSync(path.join(co, "link")).isFile()).toBe(true);
  expect(lstatSync(path.join(co, "sub")).isDirectory()).toBe(true);
  expect(readdirSync(path.join(co, "sub"))).toEqual([]);
});

test("installSkills writes the picked skills to the drive without .git and records the executables", async () => {
  const f = await makeFixtureRepo(path.join(tmp, "r"), {
    commits: [
      {
        "skills/a/SKILL.md": "hi",
        "skills/a/run.sh": "#!/bin/sh\n",
        "skills/b/SKILL.md": "not picked",
        other: "no",
      },
    ],
  });
  const co = path.join(tmp, "co");
  await fetchCommit(f.url, f.shas[0] as string, co, WHOLE, o);
  chmodSync(path.join(co, "skills/a/run.sh"), 0o755);
  const drive = createFakeDrive();
  await installSkills(drive, co, "skills", "/library/src1", "src1", ["a"], "sha1");
  expect([...drive.files().keys()].sort()).toEqual([
    "/library/src1/.brownie-install.json",
    "/library/src1/a/SKILL.md",
    "/library/src1/a/run.sh",
  ]);
  expect((await drive.read("/library/src1/a/SKILL.md"))?.body.toString()).toBe("hi");
  const install = await readInstall(drive, "src1");
  expect(install?.commit).toBe("sha1");
  expect(Object.keys(install?.exec ?? {})).toEqual(["a/run.sh"]);
});

test("installSkills refuses a subpath that escapes, lexically or by realpath", async () => {
  const co = path.join(tmp, "co");
  mkdirSync(co);
  mkdirSync(path.join(tmp, "outside"));
  writeFileSync(path.join(tmp, "outside/secret"), "s");
  symlinkSync(path.join(tmp, "outside"), path.join(co, "esc"));
  const drive = createFakeDrive();
  for (const sub of ["../outside", "a/../../outside", "/etc", "esc"]) {
    await expect(installSkills(drive, co, sub, "/library/x", "x", [], "c")).rejects.toThrow(
      /inside/,
    );
  }
  expect(drive.files().size).toBe(0);
});

test("treeShas joins an empty subpath without a leading slash", async () => {
  const f = await makeFixtureRepo(path.join(tmp, "r"), {
    commits: [{ "skill/SKILL.md": "x", "pre/skill/SKILL.md": "y" }],
  });
  const co = path.join(tmp, "co");
  await fetchCommit(f.url, f.shas[0] as string, co, WHOLE, o);
  expect(joinRepoPath("", "skill")).toBe("skill");
  expect(joinRepoPath("pre", "skill")).toBe("pre/skill");
  const shas = await treeShas(co, f.shas[0] as string, [
    joinRepoPath("", "skill"),
    joinRepoPath("pre", "skill"),
  ]);
  expect(Object.keys(shas)).toEqual(["skill", "pre/skill"]);
  expect(shas.skill).toMatch(/^[0-9a-f]{40}$/);
  expect(shas.skill).not.toBe(shas["pre/skill"]);
});

test("treeShas fails closed on an answer that isn't an object id", async () => {
  const f = await makeFixtureRepo(path.join(tmp, "r"), { commits: [{ "skill/SKILL.md": "x" }] });
  const co = path.join(tmp, "co");
  await fetchCommit(f.url, f.shas[0] as string, co, WHOLE, o);
  const bin = path.join(tmp, "fakegit");
  writeFileSync(bin, "#!/bin/sh\necho not-a-sha\n");
  chmodSync(bin, 0o755);
  await expect(treeShas(co, f.shas[0] as string, ["skill"], { gitBin: bin })).rejects.toThrow(
    GitError,
  );
  await expect(treeShas(co, "HEAD", ["skill"])).rejects.toThrow(GitError);
});

test("each git command is bounded by the remaining operation budget, not the 60 s default", async () => {
  const f = await makeFixtureRepo(path.join(tmp, "r"), { commits: [{ a: "1" }] });
  vi.mocked(runGit).mockClear();
  await resolveRef(f.url, "main", { ...o, budgetMs: 180_000 });
  const t = vi.mocked(runGit).mock.calls[0]?.[1].timeoutMs as number;
  expect(t).toBeGreaterThan(170_000);
  expect(t).toBeLessThanOrEqual(180_000);
});

test.each(["..", "-x", "a.lock", "a b"])(
  "resolveRef refuses a remote default branch named %s",
  async (name) => {
    vi.mocked(runGit).mockResolvedValueOnce({
      stdout: `ref: refs/heads/${name}\tHEAD\n${"a".repeat(40)}\tHEAD\n`,
    });
    await expect(resolveRef("file:///x", null, { ...o, label: "acme/x" })).rejects.toThrow(
      "acme/x has no default branch.",
    );
  },
);

test("installSkills rejects a symlink in a picked skill and writes nothing of it", async () => {
  const co = path.join(tmp, "co");
  mkdirSync(path.join(co, "skills/d"), { recursive: true });
  writeFileSync(path.join(co, "skills/d/ok"), "x");
  symlinkSync("ok", path.join(co, "skills/d/link"));
  const drive = createFakeDrive();
  await expect(installSkills(drive, co, "skills", "/library/s", "s", ["d"], "c")).rejects.toThrow(
    /not a file or folder/,
  );
  expect(drive.files().size).toBe(0);
});

test("installSkills replaces the folder, and keepExisting adds to it", async () => {
  const co = path.join(tmp, "co");
  mkdirSync(path.join(co, "s/a"), { recursive: true });
  mkdirSync(path.join(co, "s/b"), { recursive: true });
  writeFileSync(path.join(co, "s/a/SKILL.md"), "a1");
  writeFileSync(path.join(co, "s/b/SKILL.md"), "b1");
  const drive = createFakeDrive();
  await installSkills(drive, co, "s", "/library/x", "x", ["a"], "c1");
  await installSkills(drive, co, "s", "/library/x", "x", ["b"], "c1", { keepExisting: true });
  expect([...drive.files().keys()].filter((k) => k.endsWith("SKILL.md")).sort()).toEqual([
    "/library/x/a/SKILL.md",
    "/library/x/b/SKILL.md",
  ]);
  writeFileSync(path.join(co, "s/a/SKILL.md"), "a2");
  await installSkills(drive, co, "s", "/library/x", "x", ["a"], "c2");
  expect([...drive.files().keys()].filter((k) => k.endsWith("SKILL.md"))).toEqual([
    "/library/x/a/SKILL.md",
  ]);
  expect((await drive.read("/library/x/a/SKILL.md"))?.body.toString()).toBe("a2");
});

test.each([".git", "x/.GIT", "a/../.Git/objects"])(
  "installSkills refuses subpath %s",
  async (sub) => {
    const co = path.join(tmp, "co");
    mkdirSync(path.join(co, ".git"), { recursive: true });
    mkdirSync(path.join(co, "x/.GIT"), { recursive: true });
    const drive = createFakeDrive();
    await expect(installSkills(drive, co, sub, "/library/d", "d", [], "c")).rejects.toThrow(
      /inside/,
    );
    expect(drive.files().size).toBe(0);
  },
);

/** Every file under `dir` but `.git`, by relative path, sorted. */
function filesIn(dir: string, rel = ""): string[] {
  const out: string[] = [];
  for (const e of readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    if (e.name === ".git" && rel === "") continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...filesIn(dir, r));
    else out.push(r);
  }
  return out.sort();
}

/** Bytes of the files under `dir`: what a fetch put on disk. */
function bytesIn(dir: string): number {
  let n = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    n += e.isDirectory() ? bytesIn(p) : statSync(p).size;
  }
  return n;
}

const BIG = 4 * 1024 * 1024;
/** A monorepo: skills in a folder beside a big app, and one skill at the top. */
const MONO = {
  README: "r",
  "top/SKILL.md": "top",
  "skills/a/SKILL.md": "a",
  "skills/a/sub/f": "f",
  "skills/b/SKILL.md": "b",
  "skills/b/data.bin": { bytes: BIG },
  "app/blob.bin": { bytes: BIG },
};

test("fetchCommit of a subpath downloads and checks out only that folder (and the files above it)", async () => {
  const f = await makeFixtureRepo(path.join(tmp, "r"), { commits: [MONO] });
  const co = path.join(tmp, "co");
  await fetchCommit(f.url, f.shas[0] as string, co, { subpath: "skills" }, o);
  expect(filesIn(co)).toEqual([
    "README",
    "skills/a/SKILL.md",
    "skills/a/sub/f",
    "skills/b/SKILL.md",
    "skills/b/data.bin",
  ]);
  // skills/b/data.bin came down; app/blob.bin, as big, never did.
  const fetched = bytesIn(path.join(co, ".git"));
  expect(fetched).toBeGreaterThan(BIG);
  expect(fetched).toBeLessThan(2 * BIG);
});

test.each([
  ["the picked skills of a subpath", "skills", ["a"], ["skills/a/SKILL.md", "skills/a/sub/f"]],
  ["picked skills at the top of the repo", "", ["top"], ["top/SKILL.md"]],
  [
    "a subpath that is itself the one skill",
    "skills/a",
    ["a"],
    ["skills/a/SKILL.md", "skills/a/sub/f"],
  ],
])("fetchCommit of %s downloads only those folders", async (_, subpath, skills, want) => {
  const f = await makeFixtureRepo(path.join(tmp, "r"), { commits: [MONO] });
  const co = path.join(tmp, "co");
  await fetchCommit(f.url, f.shas[0] as string, co, { subpath, skills }, o);
  expect(filesIn(co)).toEqual(["README", ...want].sort());
  expect(bytesIn(path.join(co, ".git"))).toBeLessThan(BIG);
});

test.each(["-dash", "glob*[x]?", "sp ace"])(
  "a subpath named %s is checked out as that folder, not read as an option or a pattern",
  async (name) => {
    const f = await makeFixtureRepo(path.join(tmp, "r"), {
      commits: [{ [`${name}/SKILL.md`]: "x", [`${name}x/f`]: "near", "other/f": "y" }],
    });
    const co = path.join(tmp, "co");
    await fetchCommit(f.url, f.shas[0] as string, co, { subpath: name }, o);
    expect(filesIn(co)).toEqual([`${name}/SKILL.md`]);
  },
);

test("installSkills refuses a picked skill holding a file over 72 MB, before it writes or removes anything", async () => {
  const co = path.join(tmp, "co");
  mkdirSync(path.join(co, "s/a"), { recursive: true });
  mkdirSync(path.join(co, "s/b/data"), { recursive: true });
  writeFileSync(path.join(co, "s/a/SKILL.md"), "a1");
  writeFileSync(path.join(co, "s/b/SKILL.md"), "b1");
  const drive = createFakeDrive();
  await installSkills(drive, co, "s", "/library/x", "x", ["a"], "c1");
  writeFileSync(path.join(co, "s/a/SKILL.md"), "a2");
  writeFileSync(path.join(co, "s/b/data/big.bin"), "");
  truncateSync(path.join(co, "s/b/data/big.bin"), 72 * 1024 * 1024 + 1);
  await expect(
    installSkills(drive, co, "s", "/library/x", "x", ["a", "b"], "c2"),
  ).rejects.toMatchObject({
    code: "file_too_large",
    message: "b/data/big.bin is over 72 MB, the drive's limit.",
  });
  // The earlier install is untouched: same files, same pin.
  expect([...drive.files().keys()].sort()).toEqual([
    "/library/x/.brownie-install.json",
    "/library/x/a/SKILL.md",
  ]);
  expect((await drive.read("/library/x/a/SKILL.md"))?.body.toString()).toBe("a1");
  expect((await readInstall(drive, "x"))?.commit).toBe("c1");
});

test("installSkills records whether the subpath itself is the one skill", async () => {
  const co = path.join(tmp, "co");
  mkdirSync(path.join(co, "one"), { recursive: true });
  mkdirSync(path.join(co, "many/a"), { recursive: true });
  writeFileSync(path.join(co, "one/SKILL.md"), "one");
  writeFileSync(path.join(co, "many/a/SKILL.md"), "a");
  const drive = createFakeDrive();
  await installSkills(drive, co, "one", "/library/o", "o", ["one"], "c1");
  await installSkills(drive, co, "many", "/library/m", "m", ["a"], "c1");
  expect((await readInstall(drive, "o"))?.one).toBe(true);
  expect((await readInstall(drive, "m"))?.one).toBe(false);
});
