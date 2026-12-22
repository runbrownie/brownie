import { lstatSync, readlinkSync, unlinkSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { runtimeRootPath } from "../../runtime-dir.ts";
import { hostBwnDir, writeHostBwn } from "./host-bin.ts";

test("each server has its own launcher, made again when it was removed or re-pointed", async () => {
  const a = await writeHostBwn("/opt/a/bwn.mjs", "aaaaaa");
  const b = await writeHostBwn("/opt/b/bwn.mjs", "bbbbbb");
  expect(a).toBe(path.join(runtimeRootPath(), "bin", "aaaaaa"));
  expect(hostBwnDir("aaaaaa")).toBe(a);
  expect(b).not.toBe(a);
  expect(readlinkSync(path.join(a, "bwn"))).toBe("/opt/a/bwn.mjs");
  expect(readlinkSync(path.join(b, "bwn"))).toBe("/opt/b/bwn.mjs");
  expect(lstatSync(a).mode & 0o777).toBe(0o700);

  unlinkSync(path.join(a, "bwn"));
  await writeHostBwn("/opt/a/bwn.mjs", "aaaaaa");
  expect(readlinkSync(path.join(a, "bwn"))).toBe("/opt/a/bwn.mjs");
  await writeHostBwn("/opt/a2/bwn.mjs", "aaaaaa");
  expect(readlinkSync(path.join(a, "bwn"))).toBe("/opt/a2/bwn.mjs");
});
