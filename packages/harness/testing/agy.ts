import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FakeAcpLogEntry, FakeAcpScenario, FakeAcpSessionAnswer, FakeAcpStep } from "./acp.ts";

/** A slice of a probe fixture in `fixtures/agy/` (1-based, inclusive): agy's updates and bubbled requests in it. */
export type FakeAgyStep = FakeAcpStep | { emit: { fixture: string; lines: [number, number] } };

/**
 * PR 2's scenario, with fixture slices among the steps. The fake answers the handshake as agy 1.6.4 does (from
 * `fixtures/agy/handshake.jsonl`): `initialize`, `authenticate`, `session/new` with models and config options, then
 * `available_commands_update`; `{hook}` steps POST a `HarnessHookPayload` to `FAKE_AGY_HOOK_URL`.
 */
export interface FakeAgyScenario
  extends Omit<FakeAcpScenario, "onPrompt" | "afterTurn" | "onCancel"> {
  onPrompt: FakeAgyStep[][];
  afterTurn?: FakeAgyStep[];
  onCancel?: FakeAgyStep[];
  newSession?: FakeAcpSessionAnswer;
}

export type FakeAgyLogEntry = FakeAcpLogEntry;

export interface FakeAgy {
  /** An executable to pass as the spec's bin. */
  bin: string;
  dir: string;
  log(): FakeAgyLogEntry[];
  /** Lets a `{gate: name}` step go on. */
  open(gate: string): void;
  /** Removes the directory (its wrapper holds the test env in plaintext). Idempotent. */
  cleanup(): void;
}

const FAKE = fileURLToPath(new URL("./fake-agy.mjs", import.meta.url));
const SCENARIOS = fileURLToPath(new URL("./agy-scenarios/", import.meta.url));

/**
 * Writes a wrapper script that sets the fake's config and execs it (`<dir>/agy`). `scenario` is a file name in
 * `agy-scenarios/` or a scenario. `env` is exported by the wrapper (the agent env is an allowlist). Needs no network,
 * no account and no key.
 */
export function createFakeAgy(
  scenario: string | FakeAgyScenario,
  opts: { env?: Record<string, string> } = {},
): FakeAgy {
  const dir = mkdtempSync(path.join(tmpdir(), "fake-agy-"));
  const scenarioPath =
    typeof scenario === "string"
      ? path.join(SCENARIOS, `${scenario}.json`)
      : path.join(dir, "scenario.json");
  if (typeof scenario !== "string") writeFileSync(scenarioPath, JSON.stringify(scenario));
  const bin = path.join(dir, "agy");
  const extraEnv = Object.entries(opts.env ?? {})
    .map(([k, v]) => `export ${k}='${v.replaceAll("'", "'\\''")}'\n`)
    .join("");
  writeFileSync(
    bin,
    `#!/bin/sh\n${extraEnv}FAKE_AGY_SCENARIO='${scenarioPath}' FAKE_AGY_DIR='${dir}' exec '${process.execPath}' '${FAKE}' "$@"\n`,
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

function readLog(dir: string): FakeAgyLogEntry[] {
  try {
    return readFileSync(path.join(dir, "log.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}
