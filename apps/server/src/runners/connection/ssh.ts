import { createHash, randomUUID } from "node:crypto";
import { Agent, type ClientRequestArgs } from "node:http";
import { createInterface } from "node:readline";
import type { Duplex, Readable } from "node:stream";
import {
  AsyncQueue,
  ProcessNotRunningError,
  type Transport,
  type TransportExit,
} from "@brownie/harness";
import ssh2 from "ssh2";
import { type DockerClient, dockerOverAgent } from "../../runtime/docker/client.ts";
import type { ConnectionState, RunnerConnection, RunResult, ServerEndpoint } from "../types.ts";

const { Client } = ssh2;
type Client = ssh2.Client;
type ClientChannel = ssh2.ClientChannel;

// Copy (CPO clarification 49).
export const HOST_KEY_CHANGED = (host: string) =>
  `${host}'s host key has changed since you trusted it. If no one reinstalled or rekeyed ${host}, don't trust the new key.`;
export const KEY_REFUSED = (host: string, user: string) =>
  `${host} refused the key. Check it's in \`authorized_keys\` for ${user}.`;
export const CANT_REACH = (host: string, port: number) =>
  `Can't reach ${host}:${port}. Check the host, the port and any firewall in between.`;
export const TIMED_OUT = (host: string) => `${host} didn't answer within 15 s.`;
// The runner's own states (CPO clarification 50); `name` is the runner's name, the label people read.
export const CONNECTING = (name: string) => `Connecting to ${name}…`;
export const HOST_KEY_NOT_TRUSTED = (name: string) =>
  `${name}'s host key isn't trusted yet. Open the runner to trust it.`;
export const KEY_UNREADABLE = (name: string) =>
  `Brownie can't read ${name}'s SSH key. Open the runner to make a new one.`;

/** The connect, handshake and authentication bound (the TIMED_OUT copy names it). */
const READY_TIMEOUT_MS = 15_000;
/** A silent drop is noticed after three unanswered keepalives. */
const KEEPALIVE_INTERVAL_MS = 15_000;
const KEEPALIVE_COUNT_MAX = 3;
const BACKOFF_FIRST_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;
/** A short command's bound when the caller names none (as on this machine). */
const RUN_TIMEOUT_MS = 30_000;
const DOCKER_SOCKET = "/var/run/docker.sock";
const READY: ConnectionState = { state: "ready" };

/**
 * The host-key algorithms asked for, in order of preference. The pinned key's own type goes first (`pinnedOrder`), so
 * a host offering several keys shows the one that was trusted.
 */
const HOST_KEY_ALGORITHMS = ["ssh-ed25519", "ecdsa-sha2-nistp256", "rsa-sha2-512"] as const;
type HostKeyAlgorithm = (typeof HOST_KEY_ALGORITHMS)[number];
/** The key type a host key blob names, to the signature algorithm that asks for it. */
const ALGORITHM_OF_TYPE: Record<string, HostKeyAlgorithm> = {
  "ssh-ed25519": "ssh-ed25519",
  "ecdsa-sha2-nistp256": "ecdsa-sha2-nistp256",
  "ssh-rsa": "rsa-sha2-512",
};

/** A host key as a person checks it: the type the host offered and its SHA256 (`ssh-keygen -lf` prints the same). */
export type HostKey = { type: string; sha256: string };

/** The fingerprint of a raw SSH public key blob (its first field names the type). */
export function hostKeyFingerprint(raw: Buffer): HostKey {
  const len = raw.readUInt32BE(0);
  const type = raw.subarray(4, 4 + len).toString("latin1");
  const sha = createHash("sha256").update(raw).digest("base64").replace(/=+$/, "");
  return { type, sha256: `SHA256:${sha}` };
}

/** The pin as stored in `runners.ssh_host_key`: `<type> SHA256:<base64, no padding>`. */
export const formatHostKey = (k: HostKey): string => `${k.type} ${k.sha256}`;

const PIN = /^([a-z0-9][a-z0-9@.-]*) (SHA256:[A-Za-z0-9+/]+)$/;
/** A stored pin; undefined for anything else than a key type and a SHA256 fingerprint. */
export function parseHostKey(s: string): HostKey | undefined {
  const m = PIN.exec(s);
  return m?.[1] && m[2] ? { type: m[1], sha256: m[2] } : undefined;
}

const sameKey = (a: HostKey, b: HostKey) => a.type === b.type && a.sha256 === b.sha256;

function pinnedOrder(pin: HostKey | undefined): HostKeyAlgorithm[] {
  const first = pin && ALGORITHM_OF_TYPE[pin.type];
  return first
    ? [first, ...HOST_KEY_ALGORITHMS.filter((a) => a !== first)]
    : [...HOST_KEY_ALGORITHMS];
}

/** The reason a connect failed, as the runner shows it. A changed host key is decided by the caller. */
function classify(
  err: Error & { level?: string; code?: string },
  host: string,
  port: number,
  user: string,
) {
  if (err.level === "client-authentication") return KEY_REFUSED(host, user);
  // A handshake that didn't finish in time; a keepalive timeout is a drop and reads as one.
  if (err.level === "client-timeout" && !/keepalive/i.test(err.message)) return TIMED_OUT(host);
  if (err.code === "ETIMEDOUT") return TIMED_OUT(host);
  // Refused, reset, no route, no such name, or the socket closed before the handshake.
  return CANT_REACH(host, port);
}

/** Quotes one word for a POSIX shell (and fish): single quotes, each `'` as `'\''`. */
export const shq = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PLAIN_REF = /^[A-Za-z0-9_-]+$/;
/** The pid file's folder, under the connection user's home. */
const RUN_DIR = '"$HOME/.brownie/run"';
/**
 * The process's own wrapper: it leads a new session (so its group is the pid it writes) and writes that pid before it
 * becomes the command. Arguments are argv entries (`$1` the pid file, then the command), never interpolated.
 */
const IN_SESSION = 'echo $$ > "$1"; shift; exec "$@"';
/** Signals a spawned process's group by its pid file (`$1` the signal, `$2` the ref); fails closed on a bad pid. */
const SIGNAL_GROUP = `p=$(cat ${RUN_DIR}/"$2".pid 2>/dev/null) || exit 1; case $p in ''|*[!0-9]*|0|1) exit 1;; esac; kill -s "$1" -- "-$p"`;

/**
 * The remote command line for a spawned process: from `cwd`, with exactly `env` (assignments on `env -i`'s command
 * line: sshd refuses most `env` requests), in its own session with its pid in `~/.brownie/run/<ref>.pid`, removed when
 * it ends. The whole script runs under `/bin/sh`, whatever the user's login shell.
 */
function spawnCommand(
  cmd: string[],
  o: { env: Record<string, string>; cwd: string },
  ref: string,
): string {
  for (const k of Object.keys(o.env))
    if (!ENV_NAME.test(k)) throw new Error(`Not an environment variable name: ${k}`);
  const env = Object.entries(o.env).map(([k, v]) => shq(`${k}=${v}`));
  const pidFile = `${RUN_DIR}/${ref}.pid`;
  const script = [
    `/bin/mkdir -p ${RUN_DIR} || exit 127`,
    `cd ${shq(o.cwd)} || exit 127`,
    [
      "/usr/bin/env -i",
      ...env,
      "/usr/bin/setsid /bin/sh -c",
      shq(IN_SESSION),
      "sh",
      pidFile,
      ...cmd.map(shq),
    ].join(" "),
    "c=$?",
    `/bin/rm -f ${pidFile}`,
    'exit "$c"',
  ].join("\n");
  return `/bin/sh -c ${shq(script)}`;
}

const lines = (input: Readable, queue: AsyncQueue<string>) =>
  new Promise<void>((resolve) => {
    const rl = createInterface({ input });
    rl.on("line", (l) => queue.push(l));
    rl.on("close", resolve);
    rl.on("error", () => rl.close());
  });

/**
 * Sends a `signal` request for the channel's process (sshd signals its process group). `Channel.signal` sends nothing
 * once our stdin end is closed, which a run always does, so this goes to the protocol (ssh2 1.17, pinned) directly.
 */
function killChannel(ch: ClientChannel): void {
  const c = ch as unknown as {
    outgoing?: { id: number; state: string };
    _client?: { _protocol?: { signal(id: number, name: string): void } };
  };
  if (c.outgoing && (c.outgoing.state === "open" || c.outgoing.state === "eof"))
    c._client?._protocol?.signal(c.outgoing.id, "KILL");
}

/** What `net.Socket` methods the HTTP client may call on its stream; an SSH channel needs none of them. */
function asSocket(ch: ClientChannel): Duplex {
  const s = ch as ClientChannel & Record<string, unknown>;
  for (const m of ["setNoDelay", "setKeepAlive", "ref", "unref"]) s[m] ??= () => s;
  s.setTimeout ??= () => s;
  return ch;
}

/** An `http.Agent` whose every connection is a new streamlocal forward to `path` on the SSH host. */
class StreamLocalAgent extends Agent {
  constructor(
    private readonly client: Client,
    private readonly path: string,
  ) {
    super({ keepAlive: false });
  }

  override createConnection(
    _options: ClientRequestArgs,
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    this.client.openssh_forwardOutStreamLocal(this.path, (err, ch) => {
      if (err) callback?.(err, undefined as unknown as Duplex);
      else callback?.(null, asSocket(ch));
    });
    return undefined;
  }
}

/** A log the connection writes state changes to. The key is never passed to it. */
export type SshLog = {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
};

/** Timers for the reconnect backoff (a test passes fake ones). */
export type BackoffTimers = {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

export type SshTarget = { id: string; name: string; host: string; port: number; user: string };

/**
 * An SSH runner's machine (runners spec §13): one multiplexed `ssh2` client, kept connected while the server runs.
 * The private key is read from `privateKey` (the vault, opened in memory) at each connect and never stored or logged.
 * The host key must match the pin; with no pin nothing connects (`fetchHostKey` learns the key first). A failed or
 * dropped connection is retried after 1, 2, 4 … 60 s; a drop ends every process and run it carried.
 */
export class SshConnection implements RunnerConnection {
  readonly kind = "ssh" as const;
  /** The key the host offered when it wasn't the pinned one (state `HOST_KEY_CHANGED`); undefined otherwise. */
  offeredHostKey: HostKey | undefined;
  private current: ConnectionState;
  private readonly listeners = new Set<(s: ConnectionState) => void>();
  private readonly pin: HostKey | undefined;
  /** The ready client; undefined while unreachable. */
  private client: Client | undefined;
  /** A connect in flight. */
  private attempt: Client | undefined;
  private started: Promise<ConnectionState> | undefined;
  private closed = false;
  private delay = BACKOFF_FIRST_MS;
  private retry: unknown;
  private readonly pendingRuns = new Set<(err: Error) => void>();
  private dockerClient: { client: Client; docker: DockerClient } | undefined;
  private readonly timers: BackoffTimers;

  constructor(
    private readonly d: {
      runner: SshTarget;
      /** The runner's private key (OpenSSH text), opened from the vault when asked: kept in memory only. */
      privateKey: () => string;
      /** `runners.ssh_host_key`; undefined until the person trusted it. */
      hostKey: string | undefined;
      log?: SshLog;
      timers?: BackoffTimers;
      /** The connect bound; 15 s (the copy says so) unless a test shortens it. */
      readyTimeoutMs?: number;
    },
  ) {
    this.current = { state: "unreachable", reason: CONNECTING(d.runner.name) };
    this.pin = d.hostKey === undefined ? undefined : parseHostKey(d.hostKey);
    this.timers = d.timers ?? {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
    };
  }

  get state(): ConnectionState {
    return this.current;
  }

  onState(fn: (s: ConnectionState) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Starts connecting (once); resolves with the state the first attempt ends in. */
  connect(): Promise<ConnectionState> {
    this.started ??= this.attemptOnce();
    return this.started;
  }

  private setState(s: ConnectionState): void {
    const prev = this.current;
    if (
      prev.state === s.state &&
      ("reason" in prev ? prev.reason : "") === ("reason" in s ? s.reason : "")
    )
      return;
    this.current = s;
    const { id, host } = this.d.runner;
    if (s.state === "ready") this.d.log?.info({ runner: id, host }, "ssh runner connected");
    else this.d.log?.warn({ runner: id, host, reason: s.reason }, "ssh runner unreachable");
    for (const fn of this.listeners) fn(s);
  }

  private unreachable(reason: string): void {
    this.setState({ state: "unreachable", reason });
  }

  private attemptOnce(): Promise<ConnectionState> {
    return new Promise((resolve) => {
      if (this.closed) return resolve(this.current);
      if (!this.pin) {
        // Nothing to check the host against: never connect (a trust rebuilds the connection with its pin).
        this.unreachable(HOST_KEY_NOT_TRUSTED(this.d.runner.name));
        return resolve(this.current);
      }
      const pin = this.pin;
      const { host, port, user } = this.d.runner;
      const client = new Client();
      this.attempt = client;
      let mismatch: HostKey | undefined;
      let failure: string | undefined;
      client.on("ready", () => {
        this.attempt = undefined;
        this.client = client;
        this.delay = BACKOFF_FIRST_MS;
        this.offeredHostKey = undefined;
        this.setState(READY);
        resolve(this.current);
      });
      client.on("error", (err: Error & { level?: string; code?: string }) => {
        failure ??= mismatch ? HOST_KEY_CHANGED(host) : classify(err, host, port, user);
      });
      // The host's end of the socket closed: so is the connection (ssh2 may keep a half-open socket until then).
      client.on("end", () => client.destroy());
      client.on("close", () => {
        if (this.attempt === client) this.attempt = undefined;
        const reason = failure ?? CANT_REACH(host, port);
        if (this.client === client) {
          this.client = undefined;
          this.dockerClient = undefined;
          this.dropped(reason);
        } else if (!this.closed) {
          if (mismatch) this.offeredHostKey = mismatch;
          this.unreachable(reason);
        }
        resolve(this.current);
        this.scheduleRetry();
      });
      let privateKey: string;
      try {
        privateKey = this.d.privateKey();
      } catch {
        this.attempt = undefined;
        this.unreachable(KEY_UNREADABLE(this.d.runner.name));
        return resolve(this.current);
      }
      try {
        client.connect({
          host,
          port,
          username: user,
          privateKey,
          tryKeyboard: false,
          readyTimeout: this.d.readyTimeoutMs ?? READY_TIMEOUT_MS,
          keepaliveInterval: KEEPALIVE_INTERVAL_MS,
          keepaliveCountMax: KEEPALIVE_COUNT_MAX,
          algorithms: { serverHostKey: pinnedOrder(pin) },
          hostVerifier: (key: Buffer) => {
            const offered = hostKeyFingerprint(key);
            if (sameKey(offered, pin)) return true;
            mismatch = offered;
            return false;
          },
        });
      } catch {
        // ssh2 throws before any I/O for a key it can't parse; its message is never passed on (it may quote the key).
        this.attempt = undefined;
        this.unreachable(KEY_UNREADABLE(this.d.runner.name));
        resolve(this.current);
      }
    });
  }

  private dropped(reason: string): void {
    if (!this.closed) this.unreachable(reason);
    const err = new Error(this.closed ? "The SSH connection was closed." : reason);
    for (const reject of [...this.pendingRuns]) reject(err);
    this.pendingRuns.clear();
  }

  private scheduleRetry(): void {
    if (this.closed || this.retry !== undefined) return;
    const ms = this.delay;
    this.delay = Math.min(this.delay * 2, BACKOFF_MAX_MS);
    this.retry = this.timers.setTimeout(() => {
      this.retry = undefined;
      void this.attemptOnce();
    }, ms);
  }

  /** The ready client, or throws with the reason the runner is unreachable. */
  private ready(): Client {
    if (this.closed) throw new Error("The SSH connection was closed.");
    if (!this.client)
      throw new Error(
        "reason" in this.current ? this.current.reason : CONNECTING(this.d.runner.name),
      );
    return this.client;
  }

  spawn(
    cmd: string[],
    o: {
      env: Record<string, string>;
      cwd: string;
      /** Names the pid file (`~/.brownie/run/<ref>.pid`); a fresh id when absent. */
      ref?: string;
    },
  ): Transport {
    if (cmd.length === 0) throw new Error("spawn needs a command.");
    const ref = o.ref ?? randomUUID();
    if (!PLAIN_REF.test(ref)) throw new Error("Not a plain ref for a pid file.");
    const command = spawnCommand(cmd, o, ref);

    const stdout = new AsyncQueue<string>();
    const stderr = new AsyncQueue<string>();
    let settled = false;
    let inputEnded = false;
    let resolveExit!: (e: TransportExit) => void;
    const exit = new Promise<TransportExit>((r) => {
      resolveExit = r;
    });
    const settle = (e: TransportExit) => {
      if (settled) return;
      settled = true;
      stdout.end();
      stderr.end();
      resolveExit(e);
    };

    let client: Client | undefined;
    try {
      client = this.ready();
    } catch (err) {
      settle({
        code: null,
        signal: null,
        spawnError: { code: "UNREACHABLE", message: (err as Error).message },
      });
    }
    const opened = new Promise<ClientChannel | undefined>((resolve) => {
      if (!client) return resolve(undefined);
      client.exec(command, (err, ch) => {
        if (err) {
          settle({ code: null, signal: null, spawnError: { message: err.message } });
          return resolve(undefined);
        }
        let code: number | null = null;
        let signal: string | null = null;
        ch.on("exit", (c: number | null, s?: string) => {
          code = typeof c === "number" ? c : null;
          signal = s ? `SIG${s}` : null;
        });
        // A drop closes the channel too (ssh2 closes every channel of a lost connection): the process has ended.
        const drained = Promise.all([lines(ch, stdout), lines(ch.stderr, stderr)]);
        ch.on("close", () => {
          void drained.then(() => settle({ code, signal }));
        });
        resolve(ch);
      });
    });
    const signalGroup = async (sig: "TERM" | "KILL") => {
      try {
        const r = await this.run(["/bin/sh", "-c", SIGNAL_GROUP, "sh", sig, ref], {
          timeoutMs: 5_000,
        });
        return r.code === 0;
      } catch {
        return false;
      }
    };
    return {
      // The process runs on the runner's machine: no local pid.
      pid: undefined,
      async write(line) {
        if (settled || inputEnded) throw new ProcessNotRunningError();
        const ch = await opened;
        if (!ch || settled || ch.writableEnded) throw new ProcessNotRunningError();
        await new Promise<void>((resolve, reject) =>
          ch.write(`${line}\n`, (err) => (err ? reject(err) : resolve())),
        );
      },
      endInput() {
        inputEnded = true;
        void opened.then((ch) => ch?.end());
      },
      stdout,
      stderr,
      exit,
      async terminate() {
        if (settled) return false;
        return signalGroup("TERM");
      },
      async forceKill() {
        if (settled) return;
        if (!(await signalGroup("KILL"))) (await opened)?.close();
      },
    };
  }

  run(cmd: string[], o: { stdin?: string; timeoutMs?: number } = {}): Promise<RunResult> {
    if (cmd.length === 0) return Promise.reject(new Error("run needs a command."));
    let client: Client;
    try {
      client = this.ready();
    } catch (err) {
      return Promise.reject(err);
    }
    const command = cmd.map(shq).join(" ");
    return new Promise((resolve, reject) => {
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      const text = () => ({
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
      let channel: ClientChannel | undefined;
      let done = false;
      const finish = (fn: () => void) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.pendingRuns.delete(onDrop);
        fn();
      };
      const onDrop = (e: Error) => finish(() => reject(e));
      this.pendingRuns.add(onDrop);
      const timer = setTimeout(
        () =>
          finish(() => {
            try {
              if (channel) killChannel(channel);
              channel?.close();
            } catch {
              // The channel is already gone.
            }
            resolve({ code: null, ...text(), timedOut: true });
          }),
        o.timeoutMs ?? RUN_TIMEOUT_MS,
      );
      client.exec(command, (e, ch) => {
        if (e) return finish(() => reject(e));
        if (done) return void ch.close();
        channel = ch;
        let code: number | null = null;
        ch.on("data", (b: Buffer) => out.push(b));
        ch.stderr.on("data", (b: Buffer) => err.push(b));
        ch.on("exit", (c: number | null) => {
          code = typeof c === "number" ? c : null;
        });
        ch.on("close", () => finish(() => resolve({ code, ...text() })));
        ch.end(o.stdin);
      });
    });
  }

  async readFile(path: string): Promise<string> {
    const r = await this.run(["/bin/cat", "--", path]);
    if (r.code !== 0) throw new Error(r.stderr.trim() || `Could not read ${path} on the runner.`);
    return r.stdout;
  }

  docker(): DockerClient | undefined {
    const client = this.client;
    if (!client || this.closed) return undefined;
    if (this.dockerClient?.client !== client)
      this.dockerClient = {
        client,
        docker: dockerOverAgent(new StreamLocalAgent(client, DOCKER_SOCKET)),
      };
    return this.dockerClient.docker;
  }

  connectTcp(host: string, port: number): Promise<Duplex> {
    let client: Client;
    try {
      client = this.ready();
    } catch (err) {
      return Promise.reject(err);
    }
    return new Promise((resolve, reject) => {
      client.forwardOut("127.0.0.1", 0, host, port, (err, ch) => (err ? reject(err) : resolve(ch)));
    });
  }

  serverEndpoint(): ServerEndpoint {
    throw new Error("An SSH runner's server endpoint (the reverse tunnel) isn't available yet.");
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.retry !== undefined) this.timers.clearTimeout(this.retry);
    this.retry = undefined;
    const ending = [this.client, this.attempt].filter((c): c is Client => c !== undefined);
    await Promise.all(
      ending.map(
        (c) =>
          new Promise<void>((resolve) => {
            c.once("close", () => resolve());
            c.end();
          }),
      ),
    );
    this.client = undefined;
    this.attempt = undefined;
    this.dockerClient = undefined;
  }
}

/**
 * Learns the host key a host offers, without authenticating: the handshake stops at the key check, before any
 * credential is sent. Asks for the same algorithms, in the same order, as a connection with no pin.
 */
export function fetchHostKey(o: {
  host: string;
  port: number;
  timeoutMs?: number;
}): Promise<HostKey> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    let offered: HostKey | undefined;
    let failure: Error | undefined;
    client.on("error", (err: Error & { level?: string; code?: string }) => {
      if (!offered) failure ??= new Error(classify(err, o.host, o.port, ""));
    });
    client.on("close", () => {
      if (offered) resolve(offered);
      else reject(failure ?? new Error(CANT_REACH(o.host, o.port)));
    });
    client.on("ready", () => client.end());
    client.connect({
      host: o.host,
      port: o.port,
      // Never used: the handshake ends at the host key.
      username: "brownie",
      readyTimeout: o.timeoutMs ?? READY_TIMEOUT_MS,
      algorithms: { serverHostKey: pinnedOrder(undefined) },
      hostVerifier: (key: Buffer) => {
        offered = hostKeyFingerprint(key);
        return false;
      },
    });
  });
}
