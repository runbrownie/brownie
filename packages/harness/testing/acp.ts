import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** One thing the fake does while a prompt runs (or after one, `afterTurn`). `$SESSION` anywhere becomes the session id. */
export type FakeAcpStep =
  /** A `session/update` notification with this `update` body. */
  | { update: Record<string, unknown> }
  /** A server request; the fake waits for the client's answer (logged as `response`). */
  | { request: { method: string; params: unknown } }
  | { sleep: number }
  /** Stops here until `session/cancel`. */
  | { hang: true }
  /** POSTs this hook payload to `FAKE_ACP_HOOK_URL` when it is set. */
  | { hook: Record<string, unknown> }
  /** Stops here until the test calls `open(name)`. */
  | { gate: string }
  /** The process exits with this code. */
  | { exit: number };

/** How the fake answers `session/new`, `session/resume` or `session/fork`. */
export interface FakeAcpSessionAnswer {
  /** Merged into the default result. */
  result?: Record<string, unknown>;
  /** An error answer instead; the first `errorTimes` calls only, when given. */
  error?: { code: number; message: string; data?: unknown };
  errorTimes?: number;
  /** Sent right after a successful answer. */
  updates?: Record<string, unknown>[];
  /** Exit with this code instead of answering. */
  exit?: number;
}

export interface FakeAcpScenario {
  newSession?: FakeAcpSessionAnswer;
  resume?: FakeAcpSessionAnswer;
  fork?: FakeAcpSessionAnswer;
  /**
   * The steps of the n-th `session/prompt`. A prompt arriving while one is open answers the open one
   * at once (with its `results` entry), and the open steps go on, then the new prompt's steps, under the new prompt.
   */
  onPrompt: FakeAcpStep[][];
  /** Run once, after the first prompt that ends with its steps done, with no prompt open (a pushed wake-up). */
  afterTurn?: FakeAcpStep[];
  /** The n-th prompt's result, when it ends or is taken over; `{stopReason: "end_turn"}` by default. */
  results?: unknown[];
  /** Updates sent on `session/cancel` before the `cancelled` answer (a running tool's `failed` update). */
  onCancel?: { update: Record<string, unknown> }[];
}

export type FakeAcpLogEntry =
  | { kind: "start"; argv: string[]; env: Record<string, string> }
  /** A request or notification the client sent. */
  | { kind: "rpc"; jsonrpc?: string; id?: string | number; method: string; params: unknown }
  /** The client's answer to a server request. */
  | { kind: "response"; jsonrpc?: string; id: string | number; result?: unknown; error?: unknown }
  /** A notification the fake sent. */
  | { kind: "notify"; method: string; params: unknown }
  /** A `{hook}` step, as POSTed (or not, with no hook URL). */
  | { kind: "hook"; payload: Record<string, unknown> }
  /** The fake answered a `session/prompt`. */
  | { kind: "prompt_answered"; id: string | number; result: unknown }
  | { kind: "exit"; code: number };

export interface FakeAcp {
  /** An executable to pass as the spec's bin. */
  bin: string;
  dir: string;
  log(): FakeAcpLogEntry[];
  /** Lets a `{gate: name}` step go on. */
  open(gate: string): void;
  /** Removes the directory (its wrapper holds the test env in plaintext). Idempotent. */
  cleanup(): void;
}

const FAKE = fileURLToPath(new URL("./fake-acp.mjs", import.meta.url));

/** Writes a wrapper script that sets the fake's config and execs it (`<dir>/acp`). Needs no network and no key. */
export function createFakeAcp(
  scenario: FakeAcpScenario,
  opts: { env?: Record<string, string> } = {},
): FakeAcp {
  const dir = mkdtempSync(path.join(tmpdir(), "fake-acp-"));
  const scenarioPath = path.join(dir, "scenario.json");
  writeFileSync(scenarioPath, JSON.stringify(scenario));
  const bin = path.join(dir, "acp");
  const extraEnv = Object.entries(opts.env ?? {})
    .map(([k, v]) => `export ${k}='${v.replaceAll("'", "'\\''")}'\n`)
    .join("");
  writeFileSync(
    bin,
    `#!/bin/sh\n${extraEnv}FAKE_ACP_SCENARIO='${scenarioPath}' FAKE_ACP_DIR='${dir}' exec '${process.execPath}' '${FAKE}' "$@"\n`,
  );
  chmodSync(bin, 0o755);
  return {
    bin,
    dir,
    log: () => readLog(dir),
    open: (gate) => writeFileSync(path.join(dir, `gate-${gate}`), ""),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function readLog(dir: string): FakeAcpLogEntry[] {
  try {
    return readFileSync(path.join(dir, "log.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}
