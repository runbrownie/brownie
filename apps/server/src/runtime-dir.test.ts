import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
  ensurePrivateDir,
  RuntimeDirError,
  runtimeRootPath,
  writeSecretFile,
} from "./runtime-dir.ts";

let base: string;
beforeEach(() => {
  base = mkdtempSync(path.join(os.tmpdir(), "bwn-rundir-"));
});
afterEach(() => {
  chmodSync(base, 0o700);
});

const modeOf = (p: string) => statSync(p).mode & 0o777;

test("a missing runtime folder is made 0700, its parents too", async () => {
  const dir = path.join(base, "a", "b");
  expect(await ensurePrivateDir(dir)).toBe(dir);
  expect(modeOf(dir)).toBe(0o700);
});

test("a runtime folder of ours that others may enter is tightened to 0700", async () => {
  const dir = path.join(base, "loose");
  mkdirSync(dir);
  chmodSync(dir, 0o777);
  await ensurePrivateDir(dir);
  expect(modeOf(dir)).toBe(0o700);
});

test("a runtime folder that is a link fails closed, and its target is left alone", async () => {
  const target = path.join(base, "elsewhere");
  mkdirSync(target);
  chmodSync(target, 0o755);
  const dir = path.join(base, "brownie-1000");
  symlinkSync(target, dir);
  await expect(ensurePrivateDir(dir)).rejects.toThrow(RuntimeDirError);
  await expect(ensurePrivateDir(dir)).rejects.toThrow(/is a link/);
  expect(modeOf(target)).toBe(0o755);
});

test("a runtime folder another user made first (0777) fails closed and is never changed", async () => {
  const dir = path.join(base, "theirs");
  mkdirSync(dir);
  chmodSync(dir, 0o777);
  const other = (process.getuid?.() ?? 0) + 1;
  await expect(ensurePrivateDir(dir, { uid: other })).rejects.toThrow(/belongs to another user/);
  expect(modeOf(dir)).toBe(0o777);
});

test("a file where the runtime folder should be fails closed", async () => {
  const dir = path.join(base, "file");
  writeFileSync(dir, "x");
  await expect(ensurePrivateDir(dir)).rejects.toThrow(/isn't a folder/);
});

test("$XDG_RUNTIME_DIR is preferred when it is a private folder of ours, else the temp folder", () => {
  const xdg = path.join(base, "xdg");
  mkdirSync(xdg, { mode: 0o700 });
  expect(runtimeRootPath({ XDG_RUNTIME_DIR: xdg })).toBe(path.join(xdg, "brownie"));
  const fallback = path.join(os.tmpdir(), `brownie-${process.getuid?.() ?? "user"}`);
  chmodSync(xdg, 0o777);
  expect(runtimeRootPath({ XDG_RUNTIME_DIR: xdg })).toBe(fallback);
  expect(runtimeRootPath({ XDG_RUNTIME_DIR: "relative/dir" })).toBe(fallback);
  expect(runtimeRootPath({ XDG_RUNTIME_DIR: path.join(base, "missing") })).toBe(fallback);
  expect(runtimeRootPath({})).toBe(fallback);
});

test("a secret file is written 0600 and never through a link or over a file already there", async () => {
  const file = path.join(base, "auth.json");
  await writeSecretFile(file, "secret");
  expect(readFileSync(file, "utf8")).toBe("secret");
  expect(modeOf(file)).toBe(0o600);
  await expect(writeSecretFile(file, "again")).rejects.toMatchObject({ code: "EEXIST" });

  const target = path.join(base, "target");
  writeFileSync(target, "untouched");
  const link = path.join(base, "link");
  symlinkSync(target, link);
  await expect(writeSecretFile(link, "secret")).rejects.toThrow();
  expect(readFileSync(target, "utf8")).toBe("untouched");
});
