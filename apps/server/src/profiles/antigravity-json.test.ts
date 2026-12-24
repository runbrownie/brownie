import type { ProfileFile } from "@brownie/shared";
import { expect, test } from "vitest";
import { parseAntigravityJson } from "./antigravity-json.ts";

const run = (text: string) => {
  const issues: { file: ProfileFile; message: string; path?: string }[] = [];
  const settings = parseAntigravityJson(text, (file, message, path) =>
    issues.push({ file, message, ...(path ? { path } : {}) }),
  );
  return { settings, issues };
};

test("a valid antigravity.json is returned as it is", () => {
  const r = run('{"deny":["command(rm -rf)","read_file(src)"]}');
  expect(r.issues).toEqual([]);
  expect(r.settings).toEqual({ deny: ["command(rm -rf)", "read_file(src)"] });
});

test("antigravity.json with an unknown key is an issue", () => {
  const r = run('{"allow":["x"]}');
  expect(r.settings).toBeUndefined();
  expect(r.issues).toHaveLength(1);
  expect(r.issues[0]?.file).toBe("antigravity.json");
});

test("a deny rule that isn't action(target) is an issue at deny.<n>", () => {
  const r = run('{"deny":["command(ls)","rm -rf"]}');
  expect(r.issues).toEqual([
    {
      file: "antigravity.json",
      path: "deny.1",
      message: "Not an Antigravity rule: use action(target), like command(rm -rf).",
    },
  ]);
});

test("read_file(src/*.ts) is an issue: Use a folder path, not a glob.", () => {
  const r = run('{"deny":["read_file(src/*.ts)"]}');
  expect(r.issues).toEqual([
    { file: "antigravity.json", path: "deny.0", message: "Use a folder path, not a glob." },
  ]);
});

test("broken JSON is an issue naming the file", () => {
  const r = run("{");
  expect(r.settings).toBeUndefined();
  expect(r.issues[0]?.file).toBe("antigravity.json");
});
