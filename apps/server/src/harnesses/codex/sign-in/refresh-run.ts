import { constants } from "node:fs";
import { chmod, mkdtemp, open, rm } from "node:fs/promises";
import path from "node:path";
import { type AgentRuntimeSpec, localTransport, RpcClient, type Transport } from "@brownie/harness";
import { z } from "zod";
import type { DockerClient } from "../../../runtime/docker/client.ts";
import { ensurePrivateDir, runtimeDir, writeSecretFile } from "../../../runtime-dir.ts";
import { runThrowaway, THROWAWAY_HOME } from "../../throwaway.ts";
import { isAccountId } from "./accounts.ts";

/**
 * What one run of Codex on a private copy of an account file came to (runners spec §10.3):
 * - `refreshed`: Codex answered with a token, and `auth` is the copy as it left it (new tokens when it refreshed);
 * - `lost`: Codex could no longer refresh (`refresh_token_reused`, `_expired` or `_invalidated`): `getAuthStatus`
 *   answers no token;
 * - `failed`: anything else (no answer, a timeout, an unreadable copy): nothing is known, the next sweep tries again.
 *   `reason` is a fixed word, never Codex's text. `copy` is the copy as Codex left it, when one could be read: Codex may
 *   have refreshed it before the call failed, and then it holds the only live refresh token.
 */
export type RefreshRun =
  | { kind: "refreshed"; auth: Buffer }
  | { kind: "lost" }
  | { kind: "failed"; reason: string; copy?: Buffer };

/** Runs Codex on a copy of one account file. The copy never outlives the call. */
export type RefreshRunner = (auth: Buffer) => Promise<RefreshRun>;

const ARGS = [
  "app-server",
  "--disable",
  "plugins",
  "--disable",
  "remote_plugin",
  "--disable",
  "apps",
];
const CONFIG_TOML = 'cli_auth_credentials_store = "file"\n';
const REQUEST_MS = 60_000;
/** A throwaway's time beyond the request's own: the container's start and the copy's way out. */
const THROWAWAY_MARGIN_MS = 60_000;
const KILL_GRACE_MS = 2_000;
const MAX_AUTH_BYTES = 64 * 1024;
const INITIALIZE = {
  clientInfo: { name: "brownie", title: "Brownie", version: "1" },
  capabilities: { experimentalApi: false },
};
/** `refreshToken` makes Codex refresh now; `includeToken` makes a dead sign-in show as no token. */
const AUTH_STATUS = { includeToken: true, refreshToken: true };

const token = z.string().min(1);
const authSchema = z
  .object({
    tokens: z.object({
      account_id: z.string().refine(isAccountId),
      access_token: token.optional(),
      refresh_token: token,
    }),
    last_refresh: z.string().optional(),
  })
  .passthrough();

/** What the server reads of an account file: never logged. Undefined when it isn't a usable sign-in. */
export type AuthTokens = {
  accountId: string;
  accessToken?: string;
  refreshToken: string;
  lastRefresh?: Date;
};

export function parseAuth(bytes: Buffer): AuthTokens | undefined {
  if (bytes.length > MAX_AUTH_BYTES) return undefined;
  try {
    const p = authSchema.safeParse(JSON.parse(bytes.toString("utf8")));
    if (!p.success) return undefined;
    const at = p.data.last_refresh ? new Date(p.data.last_refresh) : undefined;
    return {
      accountId: p.data.tokens.account_id,
      refreshToken: p.data.tokens.refresh_token,
      ...(p.data.tokens.access_token ? { accessToken: p.data.tokens.access_token } : {}),
      ...(at && !Number.isNaN(at.getTime()) ? { lastRefresh: at } : {}),
    };
  } catch {
    return undefined;
  }
}

/** The access token's `exp` (a JWT's payload, unverified: the server only schedules by it), or undefined. */
export function accessTokenExpiry(accessToken: string | undefined): Date | undefined {
  const payload = accessToken?.split(".")[1];
  if (!payload) return undefined;
  try {
    const exp = (
      JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { exp?: unknown }
    ).exp;
    return typeof exp === "number" && Number.isFinite(exp) ? new Date(exp * 1000) : undefined;
  } catch {
    return undefined;
  }
}

/** Reads `getAuthStatus`'s answer with the copy Codex left: a token is a live sign-in, none a dead one. */
function judge(status: unknown, copy: Buffer | undefined): RefreshRun {
  const r = (typeof status === "object" && status !== null ? status : {}) as Record<
    string,
    unknown
  >;
  if (r.requiresOpenaiAuth === false) return { kind: "failed", reason: "unexpected_answer" };
  if (typeof r.authToken !== "string" || r.authToken === "") return { kind: "lost" };
  if (!copy || !parseAuth(copy)) return { kind: "failed", reason: "unusable_copy" };
  return { kind: "refreshed", auth: copy };
}

/** Where the throwaway's copy of the account file lives: `runThrowaway` hands it back, on a timeout too. */
const COPY = `${THROWAWAY_HOME}/auth.json`;

/**
 * The throwaway's script (`/bin/sh -c SCRIPT sh <codex>`): the first stdin line is the account file, written into the
 * tmpfs `CODEX_HOME`; the rest is fed to `codex app-server`, whose stdin stays open until its answer to request 2 is out
 * or `BROWNIE_CALL_TICKS` tenths of a second have passed. It prints that answer; the copy as Codex left it is read out
 * of the container after (`runThrowaway`'s `files`), so a copy Codex refreshed comes back even when the request had no
 * answer in time, or the throwaway hit its limit.
 */
export const CODEX_CALL_SCRIPT = [
  "set -eu",
  "umask 077",
  "IFS= read -r auth",
  'printf "%s\\n" "$auth" > "$CODEX_HOME/auth.json"',
  `printf '%s' '${CONFIG_TOML}' > "$CODEX_HOME/config.toml"`,
  ': > "$CODEX_HOME/rpc.out"',
  "{ /usr/bin/cat; i=0; " +
    `while [ "$i" -lt "$BROWNIE_CALL_TICKS" ] && ! /usr/bin/grep -q '"id":2' "$CODEX_HOME/rpc.out"; ` +
    "do /usr/bin/sleep 0.1; i=$((i+1)); done; } " +
    `| "$1" ${ARGS.join(" ")} > "$CODEX_HOME/rpc.out" 2>/dev/null || true`,
  `/usr/bin/grep '"id":2' "$CODEX_HOME/rpc.out" || true`,
].join("\n");

/** What the throwaway gets on stdin: the account file on one line, then `initialize`, `initialized` and request 2. */
export function codexCallInput(auth: Buffer, method: string, params: object): string {
  const lines = [
    JSON.stringify(JSON.parse(auth.toString("utf8"))),
    JSON.stringify({ id: 1, method: "initialize", params: INITIALIZE }),
    JSON.stringify({ method: "initialized", params: {} }),
    JSON.stringify({ id: 2, method, params }),
  ];
  return `${lines.join("\n")}\n`;
}

/**
 * One app-server request on a private copy of an account file (runners spec §12.3): its result, and the copy as Codex
 * left it (new tokens when Codex refreshed them on the way). `reason` is a fixed word, never Codex's text.
 */
export type CodexCall =
  | { kind: "answered"; result: unknown; copy: Buffer | undefined }
  | { kind: "failed"; reason: string; copy?: Buffer };

/**
 * Runs one app-server request on a copy of one account file. The copy never outlives the call. `timeoutMs`: how long
 * the request may take (a minute when unset).
 */
export type CodexCaller = (
  auth: Buffer,
  method: string,
  params: object,
  o?: { timeoutMs?: number },
) => Promise<CodexCall>;

/** A copy worth handing back: one with bytes. */
const withCopy = (copy: Buffer | undefined) => (copy?.length ? { copy } : {});

/** Request 2's answer from the throwaway's stdout, with the copy it handed back; a failed answer keeps the copy. */
function readOutput(stdout: string, copy: Buffer | undefined): CodexCall {
  let answer: Record<string, unknown> | undefined;
  for (const line of stdout.split("\n")) {
    try {
      const m = JSON.parse(line) as Record<string, unknown>;
      if (m.id === 2) answer = m;
    } catch {
      // Not the answer.
    }
  }
  if (!answer) return { kind: "failed", reason: "no_answer", ...withCopy(copy) };
  if (answer.error !== undefined)
    return { kind: "failed", reason: "error_answer", ...withCopy(copy) };
  return { kind: "answered", result: answer.result, copy };
}

/** Where Codex runs on this machine: a throwaway container when This machine (Docker) is ready, else the host binary. */
export type ContainerCodex = {
  docker: DockerClient;
  image: string;
  /** The server's id, labelled on the throwaway (`sweepThrowaways`). */
  serverId: () => Promise<string>;
  /** The Codex binary in the image. */
  bin: string;
  /** The whole throwaway's limit; unset: the request's own time plus a minute. */
  timeoutMs?: number;
  log?: { warn(o: object, msg: string): void };
};

/**
 * Codex in a throwaway container of the base image (runners spec §12.3), when This machine (Docker) is ready. The
 * account file goes in on stdin and comes back read out of the container's tmpfs (`runThrowaway`'s `files`), after the
 * call as after a timeout; it is never in env, on a disk or on the drive there. So a refresh Codex made comes back even
 * when the throwaway hits its limit, and the caller writes it back (`ChatgptRefresh`).
 */
export function containerCodexCaller(o: ContainerCodex): CodexCaller {
  return async (auth, method, params, call) => {
    const requestMs = call?.timeoutMs ?? REQUEST_MS;
    let input: string;
    try {
      input = codexCallInput(auth, method, params);
    } catch {
      return { kind: "failed", reason: "unusable_file" };
    }
    const { result: r, files } = await runThrowaway(o.docker, {
      image: o.image,
      serverId: await o.serverId(),
      cmd: ["/bin/sh", "-c", CODEX_CALL_SCRIPT, "sh", o.bin],
      env: [
        `CODEX_HOME=${THROWAWAY_HOME}`,
        `TMPDIR=${THROWAWAY_HOME}`,
        `BROWNIE_CALL_TICKS=${Math.ceil(requestMs / 100)}`,
      ],
      stdin: input,
      timeoutMs: o.timeoutMs ?? requestMs + THROWAWAY_MARGIN_MS,
      files: [COPY],
      ...(o.log ? { log: o.log } : {}),
    });
    const copy = files.get(COPY);
    if (r === "timeout") return { kind: "failed", reason: "timeout", ...withCopy(copy) };
    return readOutput(r.stdout, copy);
  };
}

export type HostCodex = {
  bin: string;
  /** Tests: the app-server process (a fake Codex). */
  transport?(args: string[], opts: { cwd: string; env: Record<string, string> }): Transport;
  tmpRoot?: string;
};

/**
 * Codex as the host binary (runners spec §12.3), when Docker isn't ready: in a private `CODEX_HOME` made 0700 under
 * the server's checked runtime folder (`runtimeDir`), deleted after the call whatever happens. The copy is read once
 * Codex has stopped, before the folder goes, so a failed or timed-out request still hands back a copy Codex refreshed.
 */
export function hostCodexCaller(o: HostCodex): CodexCaller {
  const spawn = (args: string[], s: { cwd: string; env: Record<string, string> }) =>
    localTransport({ bin: o.bin, cwd: s.cwd, env: s.env } as AgentRuntimeSpec, args);
  return async (auth, method, params, call) => {
    const requestMs = call?.timeoutMs ?? REQUEST_MS;
    const root = o.tmpRoot ? await ensurePrivateDir(o.tmpRoot) : await runtimeDir();
    const home = await mkdtemp(path.join(root, "codex-call-"));
    let transport: Transport | undefined;
    try {
      await chmod(home, 0o700);
      await writeSecretFile(path.join(home, "auth.json"), auth);
      await writeSecretFile(path.join(home, "config.toml"), CONFIG_TOML);
      transport = (o.transport ?? spawn)(ARGS, {
        cwd: home,
        env: { PATH: process.env.PATH ?? "", HOME: home, CODEX_HOME: home },
      });
      const rpc = new RpcClient(transport);
      void transport.exit.then(() => rpc.close());
      let result: unknown;
      let answered = true;
      try {
        await rpc.request("initialize", INITIALIZE, requestMs);
        await rpc.notify("initialized", {});
        result = await rpc.request(method, params, requestMs);
      } catch {
        answered = false;
      }
      // Codex stops first, so the copy read is the one it left, not one it is still writing.
      await stopProcess(transport);
      transport = undefined;
      const copy = await readCopy(path.join(home, "auth.json"));
      return answered
        ? { kind: "answered", result, copy }
        : { kind: "failed", reason: "no_answer", ...withCopy(copy) };
    } finally {
      if (transport) await stopProcess(transport);
      await rm(home, { recursive: true, force: true });
    }
  };
}

/** A refresh (`getAuthStatus { refreshToken: true }`) through either caller. */
export function refreshRunnerOf(call: CodexCaller): RefreshRunner {
  return async (auth) => {
    const r = await call(auth, "getAuthStatus", AUTH_STATUS);
    if (r.kind === "failed") return r;
    const judged = judge(r.result, r.copy);
    return judged.kind === "failed" ? { ...judged, ...withCopy(r.copy) } : judged;
  };
}

export const containerRefreshRunner = (o: ContainerCodex): RefreshRunner =>
  refreshRunnerOf(containerCodexCaller(o));

export const hostRefreshRunner = (o: HostCodex): RefreshRunner =>
  refreshRunnerOf(hostCodexCaller(o));

/** Ends app-server: a terminate, then a kill when it hasn't exited within the grace. */
async function stopProcess(t: Transport): Promise<void> {
  await t.terminate().catch(() => false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const gone = await Promise.race([
    t.exit.then(() => true),
    new Promise<boolean>((r) => {
      timer = setTimeout(() => r(false), KILL_GRACE_MS);
    }),
  ]);
  clearTimeout(timer);
  if (!gone) await t.forceKill().catch(() => {});
}

/** The copy Codex left, never through a link. */
async function readCopy(file: string): Promise<Buffer | undefined> {
  try {
    const fh = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = await fh.stat();
      if (!st.isFile() || st.size > MAX_AUTH_BYTES) return undefined;
      return await fh.readFile();
    } finally {
      await fh.close();
    }
  } catch {
    return undefined;
  }
}
