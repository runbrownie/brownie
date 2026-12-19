import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, test } from "vitest";
import { findExecutable } from "./find-executable.ts";

const base = mkdtempSync(path.join(tmpdir(), "bwn-which-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const file = (dir: string, name: string, mode: number) => {
  mkdirSync(dir, { recursive: true });
  const p = path.join(dir, name);
  writeFileSync(p, "#!/bin/sh\nexit 0\n");
  chmodSync(p, mode);
  return p;
};

test("a program is found first in the given places, then on PATH, by its absolute path", async () => {
  const first = file(path.join(base, "first"), "tool", 0o755);
  const onPath = file(path.join(base, "bin"), "tool", 0o755);
  const pathEnv = ["relative/bin", path.join(base, "bin")].join(path.delimiter);
  expect(await findExecutable("tool", { first: [first], pathEnv })).toBe(first);
  expect(await findExecutable("tool", { first: [path.join(base, "none")], pathEnv })).toBe(onPath);
});

test("a file that isn't executable, a folder, or nothing at all is not found", async () => {
  file(path.join(base, "noexec"), "tool2", 0o644);
  mkdirSync(path.join(base, "dirs", "tool2"), { recursive: true });
  const pathEnv = [path.join(base, "noexec"), path.join(base, "dirs")].join(path.delimiter);
  expect(await findExecutable("tool2", { pathEnv })).toBeUndefined();
  expect(await findExecutable("tool2", { pathEnv: "" })).toBeUndefined();
});

test("a path is checked as given", async () => {
  const p = file(path.join(base, "abs"), "tool3", 0o755);
  expect(await findExecutable(p)).toBe(p);
  expect(await findExecutable(path.join(base, "abs", "missing"))).toBeUndefined();
});
