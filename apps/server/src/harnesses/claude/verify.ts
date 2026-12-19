import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type HarnessDriver, localTransport } from "@brownie/harness";
import { FIELD_MSG } from "../../field-messages.ts";
import type { DockerClient } from "../../runtime/docker/client.ts";
import { runThrowaway, THROWAWAY_HOME } from "../throwaway.ts";
import type { VerifyResult } from "../types.ts";

const PROMPT = "Reply with the single word OK.";
const MODELS_URL = "https://api.anthropic.com/v1/models";
const ANTHROPIC_VERSION = "2023-06-01";
const TIMEOUT_MS = 60_000;

/** Runners spec §12.3 (exact copy): an OAuth token with no Docker and no Host runner on this machine. */
export const VERIFY_NEEDS_RUNNER = "Verifying needs Docker or the Host runner on this machine.";

/**
 * Where an OAuth token's one short turn runs on this machine (runners spec §12.3): a throwaway container of the base
 * image when This machine (Docker) is ready, else the host binary when Host runners are enabled, else nowhere.
 */
export type ClaudeVerifyPlace =
  | {
      kind: "docker";
      docker: DockerClient;
      image: string;
      /** The server's id, labelled on the throwaway (`sweepThrowaways`). */
      serverId: () => Promise<string>;
      /** The Claude binary in the image. */
      bin: string;
    }
  | { kind: "host" }
  | { kind: "none" };

type VerifyDeps = {
  driver: HarnessDriver;
  bin: string;
  serverEnv?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** The API-key check's HTTP client (tests fake it). */
  fetch?: typeof fetch;
  /** Unset: the host binary. */
  where?: () => ClaudeVerifyPlace;
};

const rejected = (kind: string): VerifyResult => ({
  ok: false,
  kind: "rejected",
  message: kind === "api_key" ? FIELD_MSG.apiKeyRejected : FIELD_MSG.tokenRejected,
});
const unreachable: VerifyResult = {
  ok: false,
  kind: "unreachable",
  message: FIELD_MSG.claudeUnreachable,
};

/**
 * A Claude credential's check (runners spec §12.3). An API key: the server's own `GET /v1/models`, no harness. An OAuth
 * token: one short turn on this machine (`ClaudeVerifyPlace`). The result carries fixed messages only: a response or
 * process output can echo the credential, so none of it is returned or logged.
 */
export async function verifyCredential(
  d: VerifyDeps,
  kind: string,
  value: string,
): Promise<VerifyResult> {
  if (kind === "api_key") return verifyApiKey(value, d.fetch ?? fetch);
  const place = d.where?.() ?? { kind: "host" };
  if (place.kind === "none")
    return { ok: false, kind: "unreachable", message: VERIFY_NEEDS_RUNNER };
  if (place.kind === "docker") return verifyInContainer(place, value, d.timeoutMs ?? TIMEOUT_MS);
  return verifyOnHost(d, kind, value);
}

/** `GET /v1/models` with the key: 200 good, 401/403 rejected, anything else (or no answer) unreachable. */
async function verifyApiKey(key: string, fetchFn: typeof fetch): Promise<VerifyResult> {
  try {
    const res = await fetchFn(MODELS_URL, {
      method: "GET",
      headers: { "x-api-key": key, "anthropic-version": ANTHROPIC_VERSION },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 200) return { ok: true };
    if (res.status === 401 || res.status === 403) return rejected("api_key");
  } catch {
    // The error text is never used: it can carry the request.
  }
  return unreachable;
}

/**
 * The one turn's flags: the fixed prompt, one turn (`--max-turns 1`), no built-in tools (`--tools ""`) and no MCP
 * server (`--strict-mcp-config` with none given), so the model can run nothing with the token in reach.
 */
export const VERIFY_ARGS = [
  "-p",
  PROMPT,
  "--model",
  "haiku",
  "--max-turns",
  "1",
  "--tools",
  "",
  "--strict-mcp-config",
  "--output-format",
  "json",
] as const;

/**
 * The throwaway's script (`/bin/sh -c SCRIPT sh <claude> <VERIFY_ARGS…>`): the token is stdin's only line, read into
 * the process's env inside the container (Claude Code takes it from env alone), so it is never in the container's
 * config, which an inspect shows. Claude's stdin is `/dev/null`: a piped stdin would join the prompt. `<claude>` is the
 * image's absolute path (`BROWNIE_DOCKER_CLAUDE_BIN`).
 */
export const VERIFY_SCRIPT = [
  "set -eu",
  "IFS= read -r CLAUDE_CODE_OAUTH_TOKEN",
  "export CLAUDE_CODE_OAUTH_TOKEN",
  'bin="$1"',
  "shift",
  'exec "$bin" "$@" < /dev/null 2>/dev/null',
].join("\n");

/** One short turn in a throwaway container: §8.2 hardening, a tmpfs `HOME`, no drive (`runThrowaway`). */
async function verifyInContainer(
  p: Extract<ClaudeVerifyPlace, { kind: "docker" }>,
  token: string,
  timeoutMs: number,
): Promise<VerifyResult> {
  if (/[\r\n]/.test(token)) return rejected("oauth_token");
  let r: Awaited<ReturnType<typeof runThrowaway>>;
  try {
    r = await runThrowaway(p.docker, {
      image: p.image,
      serverId: await p.serverId(),
      cmd: ["/bin/sh", "-c", VERIFY_SCRIPT, "sh", p.bin, ...VERIFY_ARGS],
      env: [`CLAUDE_CONFIG_DIR=${THROWAWAY_HOME}/.claude`, `TMPDIR=${THROWAWAY_HOME}`],
      stdin: `${token}\n`,
      timeoutMs,
    });
  } catch {
    return unreachable;
  }
  if (r === "timeout") return unreachable;
  const result = lastResult(r.stdout);
  if (result?.is_error === false) return { ok: true };
  if (result?.api_error_status === 401 || result?.api_error_status === 403)
    return rejected("oauth_token");
  return unreachable;
}

/** The `result` object `--output-format json` prints, or undefined. */
function lastResult(stdout: string): Record<string, unknown> | undefined {
  let found: Record<string, unknown> | undefined;
  for (const line of stdout.split("\n")) {
    try {
      const m = JSON.parse(line) as unknown;
      if (typeof m === "object" && m !== null && (m as { type?: unknown }).type === "result")
        found = m as Record<string, unknown>;
    } catch {
      // Not the result.
    }
  }
  return found;
}

/** Runs one tiny real turn with the credential under a throwaway config dir, on the host binary. */
async function verifyOnHost(d: VerifyDeps, kind: string, value: string): Promise<VerifyResult> {
  const dir = await mkdtemp(path.join(tmpdir(), "bwn-verify-"));
  // The driver passes `--mcp-config <CLAUDE_CONFIG_DIR>/mcp.json --strict-mcp-config`: the one-turn check has none.
  await writeFile(path.join(dir, "mcp.json"), JSON.stringify({ mcpServers: {} }));
  // Exactly PATH, HOME, CLAUDE_CONFIG_DIR and the credential variable. Nothing else from the server env.
  const env: Record<string, string> = {
    CLAUDE_CONFIG_DIR: dir,
    [kind === "api_key" ? "ANTHROPIC_API_KEY" : "CLAUDE_CODE_OAUTH_TOKEN"]: value,
  };
  const source = d.serverEnv ?? process.env;
  for (const k of ["PATH", "HOME"] as const) {
    const v = source[k];
    if (v) env[k] = v;
  }
  let code: string | undefined;
  let status: number | undefined;
  let ok = false;
  let timer: NodeJS.Timeout | undefined;
  const proc = d.driver.start(
    {
      agentId: "verify",
      ref: "verify",
      cwd: dir,
      env,
      bin: d.bin,
      model: "haiku",
      harness: { id: "claude", permissionMode: "auto" },
      mounts: [],
    },
    // On the server's own machine (runners spec §12.3: Docker isn't ready and Host runners are enabled).
    { transport: localTransport },
  );
  // Partial messages are on for every process (U3 §11.1): drain them, nothing here reads them.
  if (proc.live) void drain(proc.live);
  const done = (async () => {
    for await (const e of proc.events) {
      if (e.type === "error" && e.code) code = e.code;
      if (e.type === "turn_end") {
        ok = !e.isError;
        status = e.apiErrorStatus;
        break;
      }
      if (e.type === "exited") break;
    }
  })();
  try {
    await proc
      .send([
        {
          id: "verify",
          from: "@brownie",
          fromKind: "system",
          kind: "message",
          urgent: false,
          body: PROMPT,
          parts: [{ id: "verify", body: PROMPT, createdAt: new Date().toISOString() }],
        },
      ])
      .catch(() => {});
    await Promise.race([
      done,
      new Promise((r) => {
        timer = setTimeout(r, d.timeoutMs ?? TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    await proc.stop({ graceMs: 1000, termWaitMs: 5000 }).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
  if (ok) return { ok: true };
  if (code === "authentication_failed" || status === 401 || status === 403) return rejected(kind);
  return unreachable;
}

/** Reads an iterable to its end, discarding what it yields. */
async function drain(items: AsyncIterable<unknown>) {
  for await (const _ of items) void _;
}
