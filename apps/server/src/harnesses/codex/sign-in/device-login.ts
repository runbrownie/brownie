import { randomBytes, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { type AgentRuntimeSpec, localTransport, RpcClient, type Transport } from "@brownie/harness";
import {
  CODEX_USER_CODE,
  CODEX_VERIFICATION_URL,
  type CodexAttemptView,
  type CodexSignInState,
  MSG,
} from "@brownie/shared";
import { ApiError } from "../../../errors.ts";
import type { DockerClient } from "../../../runtime/docker/client.ts";
import { findExecutable } from "../../../runtime/find-executable.ts";
import { ensurePrivateDir } from "../../../runtime-dir.ts";
import { sid6 } from "../../../settings/team-settings.ts";
import {
  readThrowawayFile,
  startThrowaway,
  THROWAWAY_HOME,
  throwawayTransport,
} from "../../throwaway.ts";
import { checkAuthBytes } from "./read-auth.ts";

// Spec §14. Nothing here logs or returns the user code or any auth content (the code goes only to the owner's view):
// log lines are `{ userId, attemptId, reason }` with a fixed reason, and every refusal is a fixed constant.

export const CODEX_LOGIN_TTL_MS = 5 * 60_000;
/** The refusal when This machine (Docker) isn't ready and this machine has no Codex binary to run (runners spec §12.3). */
export const CODEX_SIGN_IN_NEEDS_HOST =
  "Codex isn't installed on the Brownie server, so ChatGPT sign-in isn't available yet. Ask whoever runs the server to install it.";
/** Older than any attempt can live (its TTL, then the keep): a home this old is a crash's leftover. */
const STALE_MS = 15 * 60_000;
const CAP = 3;
const WAIT_MS = 50_000;
const KEEP_MS = 60_000;
const REQUEST_MS = 30_000;
const CANCEL_MS = 2_000;
const KILL_GRACE_MS = 2_000;
const CONFIG_TOML = 'cli_auth_credentials_store = "file"\n';
const ARGS = [
  "app-server",
  "--disable",
  "plugins",
  "--disable",
  "remote_plugin",
  "--disable",
  "apps",
];

/** Live attempts hold a slot against the global cap. */
export const isLiveCodex = (s: CodexSignInState) =>
  s === "starting" || s === "awaiting_approval" || s === "storing";

const isTerminal = (s: CodexSignInState) => s === "settled" || s === "expired" || s === "failed";

export type AuthRead = { ok: true; accountId: string; bytes: Buffer } | { ok: false };
export type StoreResult = { outcome: "added" | "updated"; name: string };

/** Where an attempt's app-server runs when This machine (Docker) is ready: a throwaway container of the base image. */
export type ContainerLogin = {
  docker: DockerClient;
  image: string;
  /** The server's id: the throwaway's label and name. */
  serverId: () => Promise<string>;
  /** The Codex binary in the image. */
  bin: string;
  log?: { warn(o: object, msg: string): void };
};

/** One attempt's app-server, wherever it runs (runners spec §12.3). */
interface LoginProcess {
  readonly transport: Transport;
  /** The auth.json Codex wrote once the login completed, checked; `{ ok: false }` on anything else. */
  readAuth(): Promise<AuthRead>;
  /** Removes what it left (its container, or its home). Runs once the process is stopped. */
  dispose(): Promise<void>;
}

/**
 * The throwaway's script (`/bin/sh -c SCRIPT sh <codex>`): Codex's config into the tmpfs `CODEX_HOME`, then app-server
 * in the shell's place, its stdin and stdout the attach stream's.
 */
export const CODEX_LOGIN_SCRIPT = [
  "set -eu",
  "umask 077",
  `printf '%s' '${CONFIG_TOML}' > "$CODEX_HOME/config.toml"`,
  `exec "$1" ${ARGS.join(" ")}`,
].join("\n");

interface Attempt {
  attemptId: string;
  userId: string;
  state: CodexSignInState;
  purpose: "create" | "replace";
  name?: string;
  want: { name?: string; replace?: string };
  /** The host app-server's home (only when it runs on the host). */
  home: string;
  /** Its app-server, once started. */
  proc?: LoginProcess;
  url?: string;
  code?: string;
  loginId?: string;
  outcome?: "added" | "updated";
  failure?: "name_taken" | "account_mismatch";
  rpc?: RpcClient;
  ttl?: ReturnType<typeof setTimeout>;
  drop?: ReturnType<typeof setTimeout>;
  /** Set once the attempt's process and home are being torn down. */
  cleanup?: Promise<void>;
  waiters: Set<() => void>;
  /** Set when the attempt is ended from outside (cancel, replace, close): waiters stop waiting. */
  ended?: boolean;
  /** The app-server's start (its home's creation, or its container's), so teardown never removes it before it exists. */
  setup?: Promise<void>;
  /** Rejects when the attempt is ended from outside, so a pending start step never outlives it. */
  halted: Promise<never>;
  halt: () => void;
}

const err = {
  state: () => new ApiError(409, "sign_in_state", MSG.signInState),
  notFound: () => new ApiError(404, "sign_in_not_found", MSG.signInNotFound),
  replaced: () => new ApiError(409, "sign_in_replaced", MSG.signInReplaced),
  busy: () => new ApiError(429, "sign_in_busy", MSG.signInBusy),
  startFailed: () => new ApiError(502, "sign_in_start_failed", MSG.signInStartFailed),
  needsCodex: () => new ApiError(503, "sign_in_needs_codex", CODEX_SIGN_IN_NEEDS_HOST),
};

export class CodexDeviceLogin {
  private readonly attempts = new Map<string, Attempt>();
  /** The id of each user's last attempt that ended, so cancelling it again is idempotent but a stranger's id is not. */
  private readonly gone = new Map<string, string>();
  private readonly setTimer: typeof setTimeout;
  private readonly clearTimer: typeof clearTimeout;

  constructor(
    private readonly d: {
      /** `config.harnessBins.codex.host`. */
      bin: string;
      /**
       * Looked up at each start: where app-server runs when This machine (Docker) is ready (a throwaway container,
       * runners spec §12.3). Undefined: the host binary.
       */
      container?(): ContainerLogin | undefined;
      /** `codex-login` in the server's private runtime folder, realpath-resolved: each attempt gets a 0700 home under it.
       *  Other servers of the same user share it, so the boot sweep takes only what no live attempt can still use. */
      loginDir: string;
      /** Reads and checks the file the host app-server wrote. */
      readAuthFile(file: string, owner: { uid: number }): Promise<AuthRead>;
      /** Task 3: keeps the login (adds or updates the credential row and the account file). */
      store(r: {
        userId: string;
        accountId: string;
        bytes: Buffer;
        name?: string;
        replace?: string;
      }): Promise<StoreResult>;
      transport?(args: string[], opts: { cwd: string; env: Record<string, string> }): Transport;
      /** The Codex binary's absolute path, looked up at each start; undefined: this machine has none. */
      findBin?(): Promise<string | undefined>;
      setTimer?: typeof setTimeout;
      clearTimer?: typeof clearTimeout;
      ttlMs?: number;
      cap?: number;
      waitMs?: number;
      keepMs?: number;
      newId?(): string;
      log: { info(o: object, m: string): void };
    },
  ) {
    this.setTimer = d.setTimer ?? setTimeout;
    this.clearTimer = d.clearTimer ?? clearTimeout;
  }

  /**
   * Removes throwaway homes a crash left under the login dir (one may hold a finished auth.json). Run once at boot.
   * Only direct children older than any attempt can live (`STALE_MS`) are removed, never followed through a symlink,
   * never outside the login dir.
   */
  async sweep(now = Date.now()): Promise<void> {
    const live = new Set([...this.attempts.values()].map((a) => path.basename(a.home)));
    let names: string[];
    try {
      names = await readdir(this.d.loginDir);
    } catch {
      return;
    }
    for (const n of names) {
      if (live.has(n)) continue;
      const p = path.join(this.d.loginDir, n);
      try {
        const st = await lstat(p);
        if (now - st.mtimeMs <= STALE_MS) continue;
        if (st.isSymbolicLink()) await rm(p, { force: true });
        else if (st.isDirectory()) await rm(p, { recursive: true, force: true });
      } catch {
        // Best effort: a leftover that can't be removed stays for the next boot.
      }
    }
  }

  view(userId: string): CodexAttemptView | null {
    const a = this.attempts.get(userId);
    return a ? this.toView(a) : null;
  }

  async start(userId: string, p: { name?: string; replace?: string }): Promise<CodexAttemptView> {
    // Everything up to the reservation is synchronous: a second Start sees `starting`.
    const old = this.attempts.get(userId);
    if (old && (old.state === "starting" || old.state === "storing")) throw err.state();
    let live = 0;
    for (const a of this.attempts.values()) if (a !== old && isLiveCodex(a.state)) live++;
    if (live >= (this.d.cap ?? CAP)) throw err.busy();

    const attemptId = (this.d.newId ?? randomUUID)();
    let halt!: () => void;
    const halted = new Promise<never>((_, reject) => {
      halt = () => reject(err.notFound());
    });
    halted.catch(() => {});
    const a: Attempt = {
      attemptId,
      userId,
      state: "starting",
      purpose: p.replace !== undefined ? "replace" : "create",
      ...(p.replace !== undefined || p.name !== undefined ? { name: p.replace ?? p.name } : {}),
      want: p,
      home: path.join(this.d.loginDir, attemptId),
      waiters: new Set(),
      halted,
      halt,
    };
    if (old) void this.end(old, "restarted");
    this.attempts.set(userId, a);
    this.log(a, "sign-in started", "started");

    // Looked up at each start, before anything is made: no binary is a clear refusal, never a spawn error.
    const container = this.d.container?.();
    let noBinary = false;
    a.setup = (async () => {
      if (container) {
        a.proc = await this.containerProcess(container);
        return;
      }
      const bin = await (this.d.findBin ?? (() => findExecutable(this.d.bin)))();
      if (bin === undefined) {
        noBinary = true;
        return;
      }
      a.proc = await this.hostProcess(a, bin);
    })();
    a.setup.catch(() => {});
    try {
      await a.setup;
      if (a.cleanup) throw err.notFound();
      if (noBinary || !a.proc) {
        await this.end(a, "no_codex_binary");
        throw err.needsCodex();
      }
      const transport = a.proc.transport;
      const rpc = new RpcClient(transport);
      a.rpc = rpc;
      void transport.exit.then(() => {
        rpc.close();
        this.onExit(a);
      });
      await Promise.race([
        rpc.request(
          "initialize",
          {
            clientInfo: { name: "brownie", title: "Brownie", version: "1" },
            capabilities: { experimentalApi: false },
          },
          REQUEST_MS,
        ),
        a.halted,
      ]);
      await rpc.notify("initialized", {});
      rpc.onNotification((method, params) => this.onNotification(a, method, params));
      const res = await Promise.race([
        rpc.request("account/login/start", { type: "chatgptDeviceCode" }, REQUEST_MS),
        a.halted,
      ]);
      return this.presented(a, res);
    } catch (e) {
      if (e instanceof ApiError && e.code === "sign_in_needs_codex") throw e;
      if (a.cleanup) throw err.notFound();
      await this.end(a, "start_failed");
      throw err.startFailed();
    }
  }

  /** The attempt once it ends, or as it stands after waitMs (the route answers 202). */
  async wait(userId: string, attemptId: string): Promise<CodexAttemptView> {
    const a = this.lookup(userId, attemptId);
    if (a.state === "starting") throw err.state();
    if (isTerminal(a.state)) return this.toView(a);
    if (a.ended) throw this.endedErr(a);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wake!: () => void;
    await new Promise<void>((resolve) => {
      wake = () => {
        if (isTerminal(a.state) || a.ended) resolve();
        else a.waiters.add(wake);
      };
      a.waiters.add(wake);
      timer = this.setTimer(resolve, this.d.waitMs ?? WAIT_MS);
    });
    a.waiters.delete(wake);
    if (timer) this.clearTimer(timer);
    if (a.ended) throw this.endedErr(a);
    return this.toView(a);
  }

  async cancel(userId: string, attemptId: string): Promise<void> {
    const a = this.attempts.get(userId);
    if (!a) {
      if (this.gone.get(userId) === attemptId) return; // already gone (dropped, or cancelled): idempotent
      throw err.notFound();
    }
    if (a.attemptId !== attemptId) throw err.replaced();
    if (a.state === "storing") throw err.state();
    await this.end(a, isLiveCodex(a.state) ? "cancelled" : "dropped");
  }

  /** Ends every attempt. One in `storing` may still save a credential after this starts; acceptable. */
  async close(): Promise<void> {
    await Promise.all([...this.attempts.values()].map((a) => this.end(a, "closed")));
  }

  // --- internals ---

  /**
   * app-server on the host binary, in a 0700 home of its own under the login dir (made again if a temp cleaner removed
   * it, and checked: never a link, never another user's); the home is deleted after the attempt.
   */
  private async hostProcess(a: Attempt, bin: string): Promise<LoginProcess> {
    await ensurePrivateDir(this.d.loginDir);
    // Never an existing folder: a home is this attempt's own.
    await mkdir(a.home, { mode: 0o700 });
    try {
      await chmod(a.home, 0o700);
      await writeFile(path.join(a.home, "config.toml"), CONFIG_TOML, { mode: 0o600 });
    } catch (e) {
      await rm(a.home, { recursive: true, force: true });
      throw e;
    }
    const env = { PATH: process.env.PATH ?? "", HOME: a.home, CODEX_HOME: a.home };
    const spawn =
      this.d.transport ??
      ((args: string[], o: { cwd: string; env: Record<string, string> }) =>
        localTransport({ bin, cwd: o.cwd, env: o.env } as AgentRuntimeSpec, args));
    return {
      transport: spawn(ARGS, { cwd: a.home, env }),
      readAuth: () =>
        this.d.readAuthFile(path.join(a.home, "auth.json"), { uid: process.getuid?.() ?? -1 }),
      dispose: () => rm(a.home, { recursive: true, force: true }),
    };
  }

  /**
   * app-server in a throwaway container of the base image (runners spec §12.3, `startThrowaway`): the §8.2 hardening,
   * a tmpfs `CODEX_HOME`, Docker's default bridge only, no drive, named with the server's prefix. The auth.json it
   * writes is read out of the running container, and the container is removed after the attempt.
   */
  private async containerProcess(c: ContainerLogin): Promise<LoginProcess> {
    const serverId = await c.serverId();
    const run = await startThrowaway(c.docker, {
      name: `brownie-${sid6(serverId)}-throwaway-${randomBytes(4).toString("hex")}`,
      image: c.image,
      serverId,
      cmd: ["/bin/sh", "-c", CODEX_LOGIN_SCRIPT, "sh", c.bin],
      env: [`CODEX_HOME=${THROWAWAY_HOME}`, `TMPDIR=${THROWAWAY_HOME}`],
    });
    return {
      transport: throwawayTransport(run),
      readAuth: async () => {
        const bytes = await readThrowawayFile(c.docker, run.id, `${THROWAWAY_HOME}/auth.json`);
        return bytes ? checkAuthBytes(bytes) : { ok: false };
      },
      dispose: () =>
        c.docker
          .remove(run.id, { force: true })
          .catch((e: unknown) => c.log?.warn({ err: e }, "removing a throwaway container failed")),
    };
  }

  private endedErr(a: Attempt) {
    const cur = this.attempts.get(a.userId);
    return cur && cur !== a ? err.replaced() : err.notFound();
  }

  private lookup(userId: string, attemptId: string): Attempt {
    const a = this.attempts.get(userId);
    if (!a) throw err.notFound();
    if (a.attemptId !== attemptId) throw err.replaced();
    return a;
  }

  /** The answer to `account/login/start`: checked, then shown. Anything unexpected fails the attempt. */
  private async presented(a: Attempt, res: unknown): Promise<CodexAttemptView> {
    const r = (typeof res === "object" && res !== null ? res : {}) as Record<string, unknown>;
    const ok =
      r.type === "chatgptDeviceCode" &&
      typeof r.loginId === "string" &&
      r.loginId !== "" &&
      r.verificationUrl === CODEX_VERIFICATION_URL &&
      typeof r.userCode === "string" &&
      CODEX_USER_CODE.test(r.userCode);
    if (!ok) {
      // Cancel the login only if the answer gave us an id to cancel.
      if (typeof r.loginId === "string") a.loginId = r.loginId;
      return this.fail(a, "unexpected_response");
    }
    a.loginId = r.loginId as string;
    a.url = CODEX_VERIFICATION_URL;
    a.code = r.userCode as string;
    this.setState(a, "awaiting_approval");
    a.ttl = this.setTimer(() => void this.expire(a), this.d.ttlMs ?? CODEX_LOGIN_TTL_MS);
    return this.toView(a);
  }

  private onNotification(a: Attempt, method: string, params: unknown) {
    if (method !== "account/login/completed" || a.state !== "awaiting_approval") return;
    const p = (typeof params === "object" && params !== null ? params : {}) as Record<
      string,
      unknown
    >;
    if (p.loginId !== null && p.loginId !== a.loginId) return;
    if (a.ttl) this.clearTimer(a.ttl);
    a.ttl = undefined;
    if (p.success !== true) {
      void this.fail(a, "login_failed");
      return;
    }
    this.setState(a, "storing");
    void this.store(a);
  }

  private async store(a: Attempt) {
    try {
      const read = (await a.proc?.readAuth()) ?? { ok: false as const };
      if (!read.ok) return void (await this.fail(a, "unusable_login"));
      const saved = await this.d.store({
        userId: a.userId,
        accountId: read.accountId,
        bytes: read.bytes,
        ...(a.want.name !== undefined ? { name: a.want.name } : {}),
        ...(a.want.replace !== undefined ? { replace: a.want.replace } : {}),
      });
      if (a.cleanup) return;
      a.name = saved.name;
      a.outcome = saved.outcome;
      await this.settle(a, "settled", "saved");
    } catch (e) {
      // Only the service's two fixed refusals get their own code; anything else is the generic failure.
      if (e instanceof ApiError) {
        if (e.code === "credential_exists") a.failure = "name_taken";
        else if (e.code === "credential_account_mismatch") a.failure = "account_mismatch";
      }
      await this.fail(a, "unusable_login");
    }
  }

  private onExit(a: Attempt) {
    // Our own kill sets `cleanup` first; anything else before the end of the login is a failure.
    // While `starting`, start()'s own catch reports it.
    if (a.cleanup || a.state !== "awaiting_approval") return;
    void this.fail(a, "exited");
  }

  private async expire(a: Attempt) {
    if (a.state !== "awaiting_approval") return;
    await this.settle(a, "expired", "expired");
  }

  private fail(a: Attempt, reason: string): Promise<CodexAttemptView> {
    return this.settle(a, "failed", reason).then(() => this.toView(a));
  }

  /** Ends the login in a terminal state the owner can still read for a minute. */
  private async settle(a: Attempt, state: CodexSignInState, reason: string) {
    if (a.cleanup) return;
    if (a.ttl) this.clearTimer(a.ttl);
    a.ttl = undefined;
    this.setState(a, state);
    this.log(a, "sign-in ended", reason);
    a.url = undefined;
    a.code = undefined;
    a.drop = this.setTimer(() => {
      if (this.attempts.get(a.userId) === a) this.forget(a);
    }, this.d.keepMs ?? KEEP_MS);
    await this.teardown(a, state !== "settled");
  }

  /** Ends the attempt now and forgets it. */
  private async end(a: Attempt, reason: string) {
    if (a.cleanup) return a.cleanup;
    a.ended = true;
    if (a.ttl) this.clearTimer(a.ttl);
    if (a.drop) this.clearTimer(a.drop);
    a.url = undefined;
    a.code = undefined;
    if (this.attempts.get(a.userId) === a) this.forget(a);
    if (reason !== "dropped") this.log(a, "sign-in ended", reason);
    a.halt();
    this.wake(a);
    return this.teardown(a, true);
  }

  /** Cancels the login (best effort), stops app-server, and removes what it left (its container or home). Runs once. */
  private teardown(a: Attempt, cancelLogin: boolean): Promise<void> {
    a.cleanup ??= (async () => {
      // The start finishes first: an app-server it started is stopped like any other.
      await a.setup?.catch(() => {});
      const { rpc, loginId } = a;
      const transport = a.proc?.transport;
      if (cancelLogin && rpc && loginId)
        await rpc.request("account/login/cancel", { loginId }, CANCEL_MS).catch(() => {});
      if (transport) {
        await transport.terminate().catch(() => false);
        let grace: ReturnType<typeof setTimeout> | undefined;
        const gone = await Promise.race([
          transport.exit.then(() => true),
          new Promise<boolean>((r) => {
            grace = setTimeout(() => r(false), KILL_GRACE_MS);
          }),
        ]);
        if (grace) clearTimeout(grace);
        if (!gone) {
          await transport.forceKill().catch(() => {});
          let bound: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            transport.exit,
            new Promise<void>((r) => {
              bound = setTimeout(r, KILL_GRACE_MS * 2);
            }),
          ]);
          if (bound) clearTimeout(bound);
        }
      }
      await a.proc?.dispose();
    })();
    return a.cleanup;
  }

  private forget(a: Attempt) {
    this.attempts.delete(a.userId);
    this.gone.set(a.userId, a.attemptId);
  }

  private setState(a: Attempt, state: CodexSignInState) {
    a.state = state;
    this.wake(a);
  }

  private wake(a: Attempt) {
    for (const w of [...a.waiters]) {
      a.waiters.delete(w);
      w();
    }
  }

  private toView(a: Attempt): CodexAttemptView {
    const shown = a.state === "awaiting_approval";
    return {
      attemptId: a.attemptId,
      state: a.state,
      ...(shown && a.url ? { verificationUrl: a.url } : {}),
      ...(shown && a.code ? { userCode: a.code } : {}),
      purpose: a.purpose,
      ...(a.name !== undefined ? { name: a.name } : {}),
      ...(a.outcome ? { outcome: a.outcome } : {}),
      ...(a.failure ? { failure: a.failure } : {}),
    };
  }

  private log(a: Attempt, message: "sign-in started" | "sign-in ended", reason: string) {
    this.d.log.info({ userId: a.userId, attemptId: a.attemptId, reason }, message);
  }
}
