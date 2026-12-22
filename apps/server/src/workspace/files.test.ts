import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { profileTargets, writeAtomic, writeTargets } from "./files.ts";

test("targets: files/ contents at the root; skills/ is linked, not copied", async () => {
  const t = mkdtempSync(path.join(tmpdir(), "t-"));
  mkdirSync(path.join(t, "skills/s1"), { recursive: true });
  writeFileSync(path.join(t, "skills/s1/SKILL.md"), "s");
  mkdirSync(path.join(t, "files/docs"), { recursive: true });
  writeFileSync(path.join(t, "files/docs/x.md"), "x");
  expect((await profileTargets(t)).map((x) => x.to).sort()).toEqual(["docs/x.md"]);
  const wd = mkdtempSync(path.join(tmpdir(), "wd-"));
  await writeTargets(wd, await profileTargets(t));
  expect(existsSync(path.join(wd, "docs/x.md"))).toBe(true);
});
test("writeAtomic writes the file", async () => {
  const wd = mkdtempSync(path.join(tmpdir(), "wd-"));
  await writeAtomic(path.join(wd, "a.json"), "{}");
  expect(readFileSync(path.join(wd, "a.json"), "utf8")).toBe("{}");
});

import { chmodSync, lstatSync, readdirSync, statSync, symlinkSync } from "node:fs";
import { WorkspaceError } from "./links.ts";

test("writeTargets never writes through symlinks in the destination", async () => {
  const t = mkdtempSync(path.join(tmpdir(), "t-"));
  const host = mkdtempSync(path.join(tmpdir(), "host-"));
  const repo = mkdtempSync(path.join(tmpdir(), "repo-"));
  writeFileSync(path.join(host, "SKILL.md"), "host original");
  mkdirSync(path.join(t, "files/.claude/skills/grilling"), { recursive: true });
  writeFileSync(path.join(t, "files/.claude/skills/grilling/SKILL.md"), "profile");
  const wd = mkdtempSync(path.join(tmpdir(), "wd-"));
  mkdirSync(path.join(wd, ".claude/skills"), { recursive: true });
  symlinkSync(host, path.join(wd, ".claude/skills/grilling"));
  await expect(writeTargets(wd, await profileTargets(t))).rejects.toBeInstanceOf(WorkspaceError);
  expect(readFileSync(path.join(host, "SKILL.md"), "utf8")).toBe("host original");

  const t2 = mkdtempSync(path.join(tmpdir(), "t-"));
  mkdirSync(path.join(t2, "files/projects/app"), { recursive: true });
  writeFileSync(path.join(t2, "files/projects/app/x"), "x");
  mkdirSync(path.join(wd, "projects"));
  symlinkSync(repo, path.join(wd, "projects/app"));
  await expect(writeTargets(wd, await profileTargets(t2))).rejects.toThrow(/link/);
  expect(readdirSync(repo)).toEqual([]);
});

test("writeTargets: read-only re-copy, mode masked, symlink targets, no real-file clobber", async () => {
  const t = mkdtempSync(path.join(tmpdir(), "t-"));
  const notes = path.join(t, "files/notes.md");
  mkdirSync(path.dirname(notes), { recursive: true });
  writeFileSync(notes, "v1");
  chmodSync(notes, 0o4444);
  const wd = mkdtempSync(path.join(tmpdir(), "wd-"));
  const targets = await profileTargets(t);
  await writeTargets(wd, targets);
  chmodSync(notes, 0o644);
  writeFileSync(notes, "v2");
  chmodSync(notes, 0o4444);
  await writeTargets(wd, targets);
  expect(readFileSync(path.join(wd, "notes.md"), "utf8")).toBe("v2");
  expect(statSync(path.join(wd, "notes.md")).mode & 0o7777).toBe(0o444);
  expect(readdirSync(wd).filter((n) => n.includes(".tmp-"))).toEqual([]);

  symlinkSync("notes.md", path.join(t, "files/link"));
  writeFileSync(path.join(wd, "link"), "precious");
  await expect(writeTargets(wd, await profileTargets(t))).rejects.toBeInstanceOf(WorkspaceError);
  expect(readFileSync(path.join(wd, "link"), "utf8")).toBe("precious");
  const wd2 = mkdtempSync(path.join(tmpdir(), "wd-"));
  await writeTargets(wd2, await profileTargets(t));
  expect(lstatSync(path.join(wd2, "link")).isSymbolicLink()).toBe(true);
});
