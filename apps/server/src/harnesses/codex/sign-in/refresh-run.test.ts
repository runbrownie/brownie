import { chmodSync, mkdirSync, mkdtempSync, readdirSync, statSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { hostRefreshRunner } from "./refresh-run.ts";

const AUTH = Buffer.from('{"tokens":{"account_id":"acct-1","refresh_token":"rt-FAKE"}}');

test("the host refresh never puts an account file in a runtime folder that is a link", async () => {
  const base = mkdtempSync(path.join(os.tmpdir(), "bwn-refresh-"));
  const target = path.join(base, "someone-elses");
  mkdirSync(target, { mode: 0o777 });
  chmodSync(target, 0o777);
  const root = path.join(base, "brownie-1000");
  symlinkSync(target, root);
  let ran = false;
  const run = hostRefreshRunner({
    bin: "/nonexistent/codex",
    tmpRoot: root,
    transport: () => {
      ran = true;
      throw new Error("not reached");
    },
  });

  await expect(run(AUTH)).rejects.toThrow(/is a link/);
  expect(ran).toBe(false);
  expect(readdirSync(target)).toEqual([]);
  expect(statSync(target).mode & 0o777).toBe(0o777);
});
