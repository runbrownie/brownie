import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Transport, TransportExit } from "@brownie/harness";
import { expect, onTestFinished, test } from "vitest";
import { hostCodexCaller, hostRefreshRunner } from "./refresh-run.ts";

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

/**
 * A fake app-server: answers `initialize`; on request 2 writes `refreshed` over its CODEX_HOME's auth.json (as Codex
 * saves a refresh) and then never answers.
 */
function refreshesThenHangs(refreshed: string, homes: string[]) {
  return (_args: string[], o: { cwd: string; env: Record<string, string> }): Transport => {
    homes.push(o.env.CODEX_HOME ?? "");
    const lines: string[] = [];
    let wake: (() => void) | undefined;
    let done = false;
    let exited: (e: TransportExit) => void = () => {};
    const exit = new Promise<TransportExit>((r) => {
      exited = r;
    });
    const end = () => {
      done = true;
      wake?.();
      exited({ code: 0, signal: null });
    };
    return {
      pid: undefined,
      write: async (line) => {
        const m = JSON.parse(line) as { id?: number };
        if (m.id === 1) lines.push(JSON.stringify({ id: 1, result: {} }));
        if (m.id === 2) writeFileSync(path.join(o.env.CODEX_HOME ?? "", "auth.json"), refreshed);
        wake?.();
      },
      endInput: () => {},
      stdout: {
        async *[Symbol.asyncIterator]() {
          while (!done) {
            const next = lines.shift();
            if (next !== undefined) yield next;
            else await new Promise<void>((r) => (wake = r));
          }
        },
      },
      stderr: { async *[Symbol.asyncIterator]() {} },
      exit,
      terminate: async () => {
        end();
        return true;
      },
      forceKill: async () => end(),
    };
  };
}

test("a host call that times out after Codex refreshed the copy still hands the copy back, and leaves no folder", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "bwn-call-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  chmodSync(root, 0o700);
  const refreshed = '{"tokens":{"account_id":"acct-1","refresh_token":"rt-NEW"}}';
  const homes: string[] = [];
  const call = hostCodexCaller({
    bin: "/nonexistent/codex",
    tmpRoot: root,
    transport: refreshesThenHangs(refreshed, homes),
  });

  const r = await call(AUTH, "model/list", {}, { timeoutMs: 200 });

  expect(r).toMatchObject({ kind: "failed", reason: "no_answer" });
  expect(r.copy?.toString("utf8")).toBe(refreshed);
  expect(homes).toHaveLength(1);
  expect(existsSync(homes[0] ?? "")).toBe(false);
});
