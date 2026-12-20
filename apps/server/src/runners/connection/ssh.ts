import { createHash, randomUUID } from "node:crypto";
import { Agent, type ClientRequest, type ClientRequestArgs } from "node:http";
import net from "node:net";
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
import {
  ChannelGate,
  type ChannelKind,
  type ChannelSlot,
  type ChannelStats,
  DEFAULT_SSH_MAX_SESSIONS,
} from "./channel-gate.ts";

const { Client } = ssh2;
type Client = ssh2.Client;
type ClientChannel = ssh2.ClientChannel;

// Copy (CPO clarification 49).
export const HOST_KEY_CHANGED = (name: string) =>
  `${name}'s host key has changed since you trusted it. If no one reinstalled or rekeyed ${name}, don't trust the new key.`;
export const KEY_REFUSED = (name: string, user: string) =>
  `${name} refused the key. Check it's in \`authorized_keys\` for ${user}.`;
export const CANT_REACH = (host: string, port: number) =>
  `Can't reach ${host}:${port}. Check the host, the port and any firewall in between.`;
export const TIMED_OUT = (name: string) => `${name} didn't answer within 15 s.`;
/** The host offers no host key type Brownie can check (Ed25519, ECDSA P-256, RSA). */
export const HOST_KEY_TYPE_UNSUPPORTED = (name: string) =>
  `${name} offers no host key type Brownie can use (Ed25519, ECDSA P-256 or RSA).`;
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
/** What an operation on a closed connection fails with. */
const CLOSED = "The SSH connection was closed.";
/** A short command's bound when the caller names none (as on this machine). */
const RUN_TIMEOUT_MS = 30_000;
const DOCKER_SOCKET = "/var/run/docker.sock";
const READY: ConnectionState = { state: "ready" };
/** How long a closing connection waits for the host to see it off before cutting the socket. */
const CLOSE_GRACE_MS = 2_000;
/** A channel the host refused ("open failed") is opened once more after this wait. */
const OPEN_RETRY_MS = 250;
/** The Docker API's channels: its calls share at most this many, and keep at most `DOCKER_POOL_IDLE` open idle. */
export const DOCKER_POOL = 4;
const DOCKER_POOL_IDLE = 2;
/** An extra connection (long sessions past the first's long limit) with no session left is closed after this. */
export const EXTRA_IDLE_MS = 30_000;
/** The most extra connections open at once besides the first; past it a long session waits on the first's gate. */
export const MAX_EXTRA_CONNECTIONS = 8;
/** SSH_OPEN_ADMINISTRATIVELY_PROHIBITED and SSH_OPEN_RESOURCE_SHORTAGE (RFC 4254 §5.1). */
const REFUSALS = new Set([1, 4]);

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

function pinnedOrder(type: string | undefined): HostKeyAlgorithm[] {
  const first = type === undefined ? undefined : ALGORITHM_OF_TYPE[type];
  return first
    ? [first, ...HOST_KEY_ALGORITHMS.filter((a) => a !== first)]
    : [...HOST_KEY_ALGORITHMS];
}

type SshError = Error & { level?: string; code?: string };

/** The handshake found no host key algorithm both sides know (ssh2's negotiation error). */
const noCommonHostKeyType = (err: SshError) =>
  err.level === "handshake" && /no matching host key/i.test(err.message);

/** The reason a connect failed, as the runner shows it. A changed host key is decided by the caller. */
function classify(err: SshError, t: { name: string; host: string; port: number; user: string }) {
  const { name, host, port, user } = t;
  if (err.level === "client-authentication") return KEY_REFUSED(name, user);
  if (noCommonHostKeyType(err)) return HOST_KEY_TYPE_UNSUPPORTED(name);
  // A handshake that didn't finish in time; a keepalive timeout is a drop and reads as one.
  if (err.level === "client-timeout" && !/keepalive/i.test(err.message)) return TIMED_OUT(name);
  if (err.code === "ETIMEDOUT") return TIMED_OUT(name);
  // Refused, reset, no route, no such name, or the socket closed before the handshake.
  return CANT_REACH(host, port);
}

/** Quotes one word for a POSIX shell (`/bin/sh`, never the login shell): single quotes, each `'` as `'\''`. */
export const shq = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PLAIN_REF = /^[A-Za-z0-9_-]+$/;
/** The pid and env files' folder, under the connection user's home. */
const RUN_DIR = '"$HOME/.brownie/run"';
/**
 * The process's own wrapper, started with an empty environment: it leads a new session (so its group is the pid it
 * writes), exports the env file's assignments (`$1`) and removes the file, writes its pid (`$2`), then becomes the
 * command. Arguments are argv entries, never interpolated.
 */
const IN_SESSION =
  'set -a; . "$1" || exit 127; set +a; /bin/rm -f "$1"; shift; echo $$ > "$1"; shift; exec "$@"';
/**
 * `/bin/sh` lines that read the pid file `file` (a shell word) into `$p`, only when that process leads its own session
 * (its sid is its pid, as the spawn wrapper's under `setsid`); anything else (no file, no number, a pid that isn't a
 * session leader: one a stale file names) exits 1, failing closed.
 */
const sessionLeaderFrom = (file: string) => [
  `p=$(/bin/cat -- ${file} 2>/dev/null) || exit 1`,
  "case $p in ''|*[!0-9]*|0|1) exit 1;; esac",
  's=$(/usr/bin/env -i PATH=/usr/bin:/bin LC_ALL=C ps -o sid= -p "$p" | /usr/bin/tr -d " ")',
  '[ "$s" = "$p" ] || exit 1',
];
/** Prints the pid in the pid file `$1` when it leads its own session (`sessionLeaderFrom`); exits 1 otherwise. */
export const SESSION_LEADER_OF = [...sessionLeaderFrom('"$1"'), 'echo "$p"'].join("\n");
/** Signals a spawned process's group by its pid file (`$1` the signal, `$2` the ref), only a session leader's. */
const SIGNAL_GROUP = [...sessionLeaderFrom(`${RUN_DIR}/"$2".pid`), 'kill -s "$1" -- "-$p"'].join(
  "\n",
);

/**
 * The exec request's command line for a `/bin/sh` script, whatever the user's login shell (sshd runs the line with
 * it): the script travels base64-encoded, which has no quote, backslash or `$` any shell would read, and `/bin/sh`
 * decodes and runs it. No argument or value appears as plain text on the line.
 */
export function remoteCommand(script: string): string {
  const b64 = Buffer.from(script, "utf8").toString("base64");
  return `/bin/sh -c 'eval "$(printf %s ${b64} | /usr/bin/base64 -d)"'`;
}

/**
 * The env file a spawned process starts with (`~/.brownie/run/<ref>.env`): one `NAME='value'` line each, read by
 * `/bin/sh`. It reaches the host on a run's stdin, never on a command line (a process's argv is world-readable).
 */
function envFile(env: Record<string, string>): string {
  for (const k of Object.keys(env))
    if (!ENV_NAME.test(k)) throw new Error(`Not an environment variable name: ${k}`);
  return Object.entries(env)
    .map(([k, v]) => `${k}=${shq(v)}\n`)
    .join("");
}

/**
 * Writes the env file (stdin) owner-only: the folder and the file are made under umask 077. A pid file of the ref is
 * removed first (one a reboot or a dead wrapper left), so once this step is done a pid file there is the new process's.
 */
const writeEnvFile = (ref: string) => [
  "/bin/sh",
  "-c",
  `umask 077 && /bin/mkdir -p ${RUN_DIR} && /bin/rm -f ${RUN_DIR}/${ref}.pid && /bin/cat > ${RUN_DIR}/${ref}.env`,
];

/**
 * The script of a spawned process: from `cwd`, with exactly the env file's environment (`env -i`, then the file), in
 * its own session with its pid in `~/.brownie/run/<ref>.pid`. The env file is gone once the process starts, the pid
 * file once it ends; both go if it can't start.
 */
function spawnScript(cmd: string[], cwd: string, ref: string): string {
  const pidFile = `${RUN_DIR}/${ref}.pid`;
  const envPath = `${RUN_DIR}/${ref}.env`;
  return [
    `cd ${shq(cwd)} || { /bin/rm -f ${envPath}; exit 127; }`,
    [
      "/usr/bin/env -i /usr/bin/setsid /bin/sh -c",
      shq(IN_SESSION),
      "sh",
      envPath,
      pidFile,
      ...cmd.map(shq),
    ].join(" "),
    "c=$?",
    `/bin/rm -f ${pidFile} ${envPath}`,
    'exit "$c"',
  ].join("\n");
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

/**
 * A channel open the host refused as OpenSSH refuses one past `MaxSessions` ("open failed", administratively
 * prohibited) or for want of resources: worth one more try a moment later, when another channel may have closed.
 */
function refused(err: unknown): boolean {
  const e = err as { message?: string; reason?: unknown };
  if (typeof e?.message !== "string" || !e.message.startsWith("(SSH) Channel open failure"))
    return false;
  return /: open failed$/.test(e.message) || REFUSALS.has(e.reason as number);
}

/**
 * A Docker API request that holds its connection for as long as something lives, or whose response its caller may never
 * read (which pins a pooled connection: Node frees one only once its response is read): an upgrade (a hijacked exec or
 * attach), an exec's start (a detached one's empty response is never read), a container wait, an image pull.
 */
function longLived(req: ClientRequest): boolean {
  if (req.getHeader("upgrade") !== undefined) return true;
  const p = req.path.split("?")[0] ?? "";
  return /\/exec\/[^/]+\/start$|\/containers\/[^/]+\/wait$|\/images\/create$/.test(p);
}

type AddRequest = (req: ClientRequest, options: ClientRequestArgs) => void;

/** Opens one channel of `kind` to the host's `docker.sock`; `wire` runs as soon as it is open. */
type DockerOpener = (
  kind: ChannelKind,
  wire?: (ch: ClientChannel) => void,
) => Promise<ClientChannel>;

/**
 * The `http.Agent` the Docker API goes through: each connection a streamlocal forward to the host's `docker.sock`
 * (`open`), kept alive in a small pool so the calls share at most `DOCKER_POOL` channels and keep at most
 * `DOCKER_POOL_IDLE` open idle. The limit is the pool's own (`permits`): Node's `maxSockets` counts a connection only
 * once it is made, and a channel is made asynchronously, so it would let every call open its own. A channel freed
 * while a call waits for a permit is closed, not kept, so the call gets its permit.
 *
 * A long-lived request (an upgrade, a wait) gets a channel of its own outside the pool, closed when its response ends
 * without an upgrade, so it never holds a pooled one (a kill or a remove that would end it never waits behind it).
 */
class DockerSocketPool extends Agent {
  /** A plain FIFO semaphore of `DOCKER_POOL` (every permit `short` and capped). */
  private readonly permits = new ChannelGate(DOCKER_POOL);

  constructor(private readonly open: DockerOpener) {
    super({ keepAlive: true, maxFreeSockets: DOCKER_POOL_IDLE });
  }

  override createConnection(
    _options: ClientRequestArgs,
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    const fail = (err: Error) => callback?.(err, undefined as unknown as Duplex);
    this.permits.acquire("short", { capped: true }).then((permit) => {
      this.open("short", (ch) => ch.once("close", () => permit.release())).then(
        (ch) => callback?.(null, asSocket(ch)),
        (err: Error) => {
          permit.release();
          fail(err);
        },
      );
    }, fail);
    return undefined;
  }

  // Node keeps a freed socket only when this returns true: nothing returned closes it.
  override keepSocketAlive(socket: Parameters<Agent["keepSocketAlive"]>[0]): void {
    if (this.permits.stats().queued > 0) return;
    // biome-ignore lint/correctness/noVoidTypeReturn: Node reads the result, which its types call void.
    return super.keepSocketAlive(socket);
  }

  // `addRequest` is the Agent's own (Node's), not in its types: a long-lived request skips the pool there.
  addRequest(req: ClientRequest, options: ClientRequestArgs): void {
    const pooled = (Agent.prototype as unknown as { addRequest: AddRequest }).addRequest;
    if (!longLived(req)) {
      pooled.call(this, req, options);
      return;
    }
    const onSocket = req.onSocket.bind(req) as (socket: unknown, err?: Error) => void;
    // Docker closes the connection once the response is out (no upgrade): the channel goes with it.
    if (req.getHeader("upgrade") === undefined && !req.headersSent)
      req.setHeader("connection", "close");
    this.open("long").then(
      (ch) => {
        const socket = asSocket(ch);
        // A response that ended without an upgrade frees its socket for reuse: this one isn't the pool's.
        socket.once("free", () => socket.destroy());
        // Docker is done with the stream (a hijacked exec's process ended, a response is out): this end closes too, or
        // the channel would stay open half-closed, holding its slot.
        socket.once("end", () => socket.end());
        onSocket(socket);
      },
      (err: Error) => onSocket(undefined, err),
    );
  }
}

/** Where a tunnel's stream goes on this machine: the server's agent listener or its drive. */
export type LocalTarget =
  | { kind: "unix"; path: string }
  | { kind: "tcp"; host: string; port: number };

/**
 * The server's ends of the reverse tunnel (runners spec §13.4), read at each stream: the agent listener's port is known
 * only once it is bound.
 */
export type SshTunnelTargets = { agent: () => LocalTarget; drive: () => LocalTarget };

/**
 * How the runner's agents reach Brownie: through the reverse tunnel (the default), or a typed address the relay
 * forwards to. The drive goes through the tunnel either way: it has no public address.
 */
export type SshServerAddress = { mode: "tunnel" } | { mode: "typed"; url: string };

/** Whether the reverse tunnel was made at the last connect; `reason` is the raw error, not copy. */
export type TunnelState = { ok: true } | { ok: false; reason: string };

/** The loopback address an SSH Host's reverse TCP forwards bind on the host: never anything but loopback. */
const LOOPBACK = "127.0.0.1";

/** The tunnel's socket files, in this server's folder (`<sid6>`) of the connection user's run folder. */
const AGENT_SOCK = "agent.sock";
const DRIVE_SOCK = "drive.sock";
/** A channel's caller no longer wants it (its run is done): nothing was opened. */
const CHANNEL_NOT_WANTED = "The channel is no longer wanted.";
/** A tunnel step's bound. */
const TUNNEL_RUN_TIMEOUT_MS = 10_000;

/** A server's sid6: the first 6 hex of its id. */
const SID6 = /^[0-9a-f]{6}$/;

/**
 * Makes this server's run folder ready for the tunnel's sockets, in `/bin/sh`: `~/.brownie`, `~/.brownie/run` and
 * `~/.brownie/run/<sid6>` (`$1`; each server on one SSH account has its own) must be real folders (never links) the
 * user owns, the run folders 0700, and each socket path (the rest of `$@`, plain names) is removed (`rm` removes a link
 * or a stale file, never what it points at) so the daemon binds a fresh socket there. Prints the user's uid, gid and
 * home, one per line.
 */
const TUNNEL_PREPARE = [
  "umask 077",
  'b="$HOME/.brownie"; r="$b/run"; d="$r/$1"; shift',
  '/bin/mkdir -p "$r" || exit 1',
  'for p in "$b" "$r"; do',
  '  if [ -L "$p" ] || [ ! -d "$p" ] || [ ! -O "$p" ]; then echo "$p is not a folder of the user" >&2; exit 1; fi',
  "done",
  '/bin/chmod 700 "$r" || exit 1',
  '/bin/mkdir -p "$d" || exit 1',
  'if [ -L "$d" ] || [ ! -d "$d" ] || [ ! -O "$d" ]; then echo "$d is not a folder of the user" >&2; exit 1; fi',
  '/bin/chmod 700 "$d" || exit 1',
  'for f in "$@"; do /bin/rm -f "$d/$f" || exit 1; done',
  '/usr/bin/id -u && /usr/bin/id -g && printf "%s\n" "$HOME"',
].join("\n");

/**
 * Checks each bound socket (`$@`, full paths): a socket, not a link, owned by the user, and makes it 0600 (a daemon
 * may bind looser than sshd's default mask; the folder is 0700, so no one else reaches it meanwhile).
 */
const TUNNEL_VERIFY = [
  'for p in "$@"; do',
  '  if [ -L "$p" ] || [ ! -S "$p" ] || [ ! -O "$p" ]; then echo "$p is not a socket of the user" >&2; exit 1; fi',
  '  /bin/chmod 600 "$p" || exit 1',
  "done",
].join("\n");

/** A tunnel not made yet: `makeTunnel` and `makeLoopback` fill it in. */
const emptyTunnel = (): Tunnel => ({
  id: randomUUID(),
  home: "",
  uid: -1,
  gid: -1,
  agentSocket: "",
  driveSocket: "",
  agentPort: 0,
  drivePort: 0,
  env: {},
  state: { ok: true },
});

/**
 * A typed address as an agent reaches it: its host and port (https 443, http 80 unless the URL names one) and the URL
 * itself, scheme and path kept, without a trailing slash.
 */
function typedEndpoint(url: string): ServerEndpoint & { kind: "tcp" } {
  const u = new URL(url);
  const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
  // An IPv6 literal without its brackets.
  const host = u.hostname.replace(/^\[(.*)\]$/, "$1");
  return { kind: "tcp", host, port, url: `${u.origin}${u.pathname.replace(/\/+$/, "")}` };
}

/** The tunnel as made at one connect. */
type Tunnel = {
  /** A fresh id per connect: the socket files are new, so a relay bound to the old ones is made again. */
  id: string;
  home: string;
  uid: number;
  gid: number;
  agentSocket: string;
  driveSocket: string;
  /** The loopback forwards' ports on the host (an SSH Host's); 0 when not made. */
  agentPort: number;
  drivePort: number;
  /** The SSH session's own environment, read at this connect (an SSH Host's base env comes from it). */
  env: Record<string, string>;
  state: TunnelState;
};

/** `env -0`'s output: NUL-separated `NAME=value` entries (a value may hold newlines). */
function parseEnv0(out: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const entry of out.split("\0")) {
    const i = entry.indexOf("=");
    if (i > 0) env[entry.slice(0, i)] = entry.slice(i + 1);
  }
  return env;
}

/** A log the connection writes state changes to. The key is never passed to it. */
export type SshLog = {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
};

/**
 * `channelStats`: the first connection's counters at the top (every short run, forward and tunnel stream is there),
 * plus the connections open and each one's own counters.
 */
export type SshChannelStats = ChannelStats & {
  /** Connections open now, the first included, and the most at once since the last `resetChannelPeak`. */
  connections: number;
  peakConnections: number;
  /** Each open connection's counters, the first one first. */
  perConnection: ChannelStats[];
};

/** A connection opened for long sessions when every open one was at its long limit; its own gate of the same cap. */
type ExtraConnection = { client: Client; gate: ChannelGate; idle: unknown };

/** Timers for the reconnect backoff and an extra connection's idle close (a test passes fake ones). */
export type BackoffTimers = {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

export type SshTarget = { id: string; name: string; host: string; port: number; user: string };

/**
 * A spawned process on the host. `pidFileOwned` resolves true once its ref's pid file, whenever it is there, is this
 * process's own (the step before it starts removed any stale one), and false when that step failed (it never starts).
 */
export type SshTransport = Transport & { readonly pidFileOwned: Promise<boolean> };

/**
 * An SSH runner's machine (runners spec §13): one multiplexed `ssh2` client, kept connected while the server runs.
 * The private key is read from `privateKey` (the vault, opened in memory) at each connect and never stored or logged.
 * The host key must match the pin; with no pin nothing connects (`fetchHostKey` learns the key first). A failed or
 * dropped connection is retried after 1, 2, 4 … 60 s, except a refused key or a changed host key, which wait for
 * `connect`; a drop ends every process and run it carried.
 *
 * Long sessions (a `spawn`'s process) take at most `cap - 2` slots of a connection. When every open connection is at
 * that limit, a long session opens one more connection to the same host (the same user, key and pin; a host key that
 * doesn't match fails that open and changes nothing else) with its own gate, up to `MAX_EXTRA_CONNECTIONS`, and stays
 * on it. An extra connection with no session left closes after `EXTRA_IDLE_MS`; one that drops ends its own sessions
 * only, and is never retried (the next long session opens a new one). A drop of the first connection ends the extra
 * ones too, with their sessions (their terminate and signal paths run on the first). Short runs, the Docker API,
 * forwards and the tunnel stay on the first connection.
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
  /** The attempt in flight (a connect joins it); undefined between attempts. */
  private inFlight: Promise<ConnectionState> | undefined;
  private closed = false;
  private delay = BACKOFF_FIRST_MS;
  private retry: unknown;
  private readonly pendingRuns = new Set<(err: Error) => void>();
  private dockerClient: { client: Client; docker: DockerClient } | undefined;
  private readonly timers: BackoffTimers;
  /** The ready client's tunnel; undefined while unreachable, and when the connection has no tunnel. */
  private tunnel: Tunnel | undefined;
  /** Every channel this connection opens goes through it (see `ChannelGate`). */
  private readonly gate: ChannelGate;
  private readonly retryWait: (ms: number) => Promise<void>;
  /** The extra connections open now (long sessions past the first's long limit). */
  private readonly extras = new Set<ExtraConnection>();
  /** An extra connection being opened: long sessions that need one wait for it instead of opening their own. */
  private extraOpening: Promise<ExtraConnection> | undefined;
  /** Its client, while connecting (a close cuts it). */
  private extraAttempt: Client | undefined;
  private peakConnections = 1;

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
      /** The server's ends of the reverse tunnel; none, no tunnel is made. */
      tunnel?: SshTunnelTargets;
      /**
       * An SSH Host's way back instead of `tunnel` (runners spec §9.1, §13.4): reverse TCP forwards bound on the host's
       * loopback (`forwardIn("127.0.0.1", 0)`), one to the agent listener (unless the server address is typed) and one
       * to the drive, made at each connect and gone with it. Forwards, not exec sessions: they take no session slot.
       */
      loopback?: SshTunnelTargets;
      /** How the runner's agents reach Brownie; the tunnel by default. */
      serverAddress?: SshServerAddress;
      /** The exec sessions run at once (`BROWNIE_SSH_MAX_SESSIONS`, 3 or more); `DEFAULT_SSH_MAX_SESSIONS` by default. */
      maxSessions?: number;
      /** The wait before a refused channel is opened again (a test passes its own). */
      retryWait?: (ms: number) => Promise<void>;
      /**
       * This server's sid6 (the first 6 hex of its id): the tunnel's sockets are in its own folder of the run folder, so
       * two servers on one SSH account keep each other's. Needed with a tunnel.
       */
      serverSid6?: string;
      /** An idle extra connection's wait before it closes; `EXTRA_IDLE_MS` unless a test passes its own. */
      extraIdleMs?: number;
      /** The most extra connections at once; `MAX_EXTRA_CONNECTIONS` unless a test passes its own (0: none). */
      maxExtraConnections?: number;
    },
  ) {
    this.current = { state: "unreachable", reason: CONNECTING(d.runner.name) };
    this.pin = d.hostKey === undefined ? undefined : parseHostKey(d.hostKey);
    this.timers = d.timers ?? {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
    };
    this.gate = new ChannelGate(d.maxSessions ?? DEFAULT_SSH_MAX_SESSIONS);
    this.retryWait = d.retryWait ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /**
   * The channels open and waiting now, and their peaks (the measurements in `ssh-sessions.int.test.ts` and
   * `ssh-host.int.test.ts` read them): the first connection's, and each connection's with how many are open.
   */
  channelStats(): SshChannelStats {
    const first = this.gate.stats();
    return {
      ...first,
      connections: 1 + this.extras.size,
      peakConnections: this.peakConnections,
      perConnection: [first, ...[...this.extras].map((x) => x.gate.stats())],
    };
  }

  /** The peaks start again from what is open now. */
  resetChannelPeak(): void {
    this.gate.resetPeak();
    for (const x of this.extras) x.gate.resetPeak();
    this.peakConnections = 1 + this.extras.size;
  }

  /**
   * Opens one channel through the gate (an exec session `capped`: it may wait for a slot of `kind`; a forward is only
   * counted), then opens it (`open`, ssh2's call), once more
   * after a short wait when the host refuses it. The slot is held until the channel closes, or given back when the open
   * fails. `wire` runs in ssh2's callback, before any of the channel's events (an exec's `exit` may come in the same
   * packet as its open). `admit`, asked before each open, says whether the caller still wants the channel: when it no
   * longer does (a run that timed out or was dropped), the slot is given back and nothing is opened.
   */
  private async channel(
    kind: ChannelKind,
    capped: boolean,
    open: (cb: (err: Error | undefined, ch: ClientChannel) => void) => void,
    wire?: (ch: ClientChannel) => void,
    admit?: () => boolean,
  ): Promise<ClientChannel> {
    return this.openInSlot(await this.gate.acquire(kind, { capped }), open, wire, admit);
  }

  /** `channel`'s open, in a slot already held (of any connection's gate). */
  private async openInSlot(
    slot: ChannelSlot,
    open: (cb: (err: Error | undefined, ch: ClientChannel) => void) => void,
    wire?: (ch: ClientChannel) => void,
    admit?: () => boolean,
  ): Promise<ClientChannel> {
    const once = () =>
      new Promise<ClientChannel>((resolve, reject) => {
        if (admit && !admit()) return reject(new Error(CHANNEL_NOT_WANTED));
        try {
          open((err, ch) => {
            if (err) return reject(err);
            ch.once("close", () => slot.release());
            wire?.(ch);
            resolve(ch);
          });
        } catch (err) {
          // ssh2 throws for a client whose socket is gone.
          reject(err);
        }
      });
    try {
      return await once();
    } catch (err) {
      if (!refused(err)) {
        slot.release();
        throw err;
      }
    }
    try {
      await this.retryWait(OPEN_RETRY_MS);
      return await once();
    } catch (err) {
      slot.release();
      throw err;
    }
  }

  get state(): ConnectionState {
    return this.current;
  }

  onState(fn: (s: ConnectionState) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /**
   * Connects now unless it is ready: joins the attempt in flight, else cancels a pending retry, starts the backoff
   * again from 1 s and makes a fresh attempt (a person's Connect after authorizing the key). Resolves with the state
   * that attempt ends in.
   */
  connect(): Promise<ConnectionState> {
    if (this.closed || (this.client && this.current.state === "ready"))
      return Promise.resolve(this.current);
    if (this.inFlight) return this.inFlight;
    if (this.retry !== undefined) this.timers.clearTimeout(this.retry);
    this.retry = undefined;
    this.delay = BACKOFF_FIRST_MS;
    return this.attemptOnce();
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

  /**
   * How every client of this connection connects (the first and the extra ones): the runner's user and key, the
   * keepalives, and the host key checked against the pin. A key that isn't the pin is refused and passed to `mismatch`,
   * never trusted.
   */
  private connectConfig(
    pin: HostKey,
    privateKey: string,
    mismatch: (offered: HostKey) => void,
  ): ssh2.ConnectConfig {
    const { host, port, user } = this.d.runner;
    return {
      host,
      port,
      username: user,
      privateKey,
      tryKeyboard: false,
      readyTimeout: this.d.readyTimeoutMs ?? READY_TIMEOUT_MS,
      keepaliveInterval: KEEPALIVE_INTERVAL_MS,
      keepaliveCountMax: KEEPALIVE_COUNT_MAX,
      algorithms: { serverHostKey: pinnedOrder(pin.type) },
      hostVerifier: (key: Buffer) => {
        const offered = hostKeyFingerprint(key);
        if (sameKey(offered, pin)) return true;
        mismatch(offered);
        return false;
      },
    };
  }

  private attemptOnce(): Promise<ConnectionState> {
    const attempt = this.attemptPromise();
    this.inFlight = attempt;
    void attempt.then(() => {
      if (this.inFlight === attempt) this.inFlight = undefined;
    });
    return attempt;
  }

  /**
   * One connect. A failure on the way (refused, reset, timed out) or a later drop retries on the backoff; a refused
   * key or a changed host key doesn't (retrying a refused key looks like an attack to fail2ban): those wait for the
   * person's Connect, trust, re-pin or re-key.
   */
  private attemptPromise(): Promise<ConnectionState> {
    return new Promise((resolve) => {
      if (this.closed) return resolve(this.current);
      if (!this.pin) {
        // Nothing to check the host against: never connect (a trust rebuilds the connection with its pin).
        this.unreachable(HOST_KEY_NOT_TRUSTED(this.d.runner.name));
        return resolve(this.current);
      }
      const pin = this.pin;
      const { name, host, port, user } = this.d.runner;
      const client = new Client();
      this.attempt = client;
      let mismatch: HostKey | undefined;
      let failure: string | undefined;
      let refused = false;
      let gone = false;
      // The tunnel's streams, piped both ways: each ends with the connection.
      const piped = new Set<Duplex>();
      const targets = new Map<string, () => LocalTarget>();
      const pipeIn = (
        target: (() => LocalTarget) | undefined,
        accept: () => Duplex,
        reject: () => void,
      ) => {
        let local: net.Socket;
        try {
          if (!target || gone) throw new Error("no tunnel there");
          const t = target();
          local = t.kind === "unix" ? net.connect(t.path) : net.connect(t.port, t.host);
        } catch {
          return reject();
        }
        const ch = accept();
        piped.add(ch);
        piped.add(local);
        const uncount = this.gate.tunnelStream();
        const end = () => {
          uncount();
          ch.destroy();
          local.destroy();
          piped.delete(ch);
          piped.delete(local);
        };
        ch.on("error", end).on("close", end);
        local.on("error", end).on("close", end);
        ch.pipe(local).pipe(ch);
      };
      client.on("unix connection", (info, accept, reject) =>
        pipeIn(targets.get(info.socketPath), accept, reject),
      );
      // An SSH Host's loopback forwards, by the port the host bound (ssh2 passes only forwards this client asked for).
      client.on("tcp connection", (info, accept, reject) =>
        pipeIn(
          info.destIP === LOOPBACK ? targets.get(`tcp:${info.destPort}`) : undefined,
          accept,
          reject,
        ),
      );
      client.on("ready", () => {
        if (this.closed) {
          this.attempt = undefined;
          client.end();
          return resolve(this.current);
        }
        // The tunnel is made before the runner reads as ready (and again at every connect, a drop's included).
        void this.makeTunnel(client, targets).then((tunnel) => {
          if (gone || this.closed) {
            client.end();
            return resolve(this.current);
          }
          this.attempt = undefined;
          this.client = client;
          this.tunnel = tunnel;
          this.delay = BACKOFF_FIRST_MS;
          this.offeredHostKey = undefined;
          this.setState(READY);
          resolve(this.current);
        });
      });
      client.on("error", (err: SshError) => {
        if (err.level === "client-authentication") refused = true;
        failure ??= mismatch ? HOST_KEY_CHANGED(name) : classify(err, { name, host, port, user });
      });
      // The host's end of the socket closed: so is the connection (ssh2 may keep a half-open socket until then).
      client.on("end", () => client.destroy());
      client.on("close", () => {
        gone = true;
        for (const stream of piped) stream.destroy();
        piped.clear();
        if (this.attempt === client) this.attempt = undefined;
        const reason = failure ?? CANT_REACH(host, port);
        // The client's channels are gone with it, and an open waiting for one of its slots fails as its runs do.
        this.gate.reset(new Error(this.closed ? CLOSED : reason));
        if (this.client === client) {
          this.client = undefined;
          this.dockerClient = undefined;
          this.tunnel = undefined;
          this.dropExtras();
          this.dropped(reason);
        } else if (!this.closed) {
          if (mismatch) this.offeredHostKey = mismatch;
          this.unreachable(reason);
        }
        resolve(this.current);
        // Only a failure on the way or a drop retries (a refused or changed key is never set on a ready client).
        if (!refused && !mismatch) this.scheduleRetry();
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
        client.connect(
          this.connectConfig(pin, privateKey, (offered) => {
            mismatch = offered;
          }),
        );
      } catch {
        // ssh2 throws before any I/O for a key it can't parse; its message is never passed on (it may quote the key).
        this.attempt = undefined;
        this.unreachable(KEY_UNREADABLE(this.d.runner.name));
        resolve(this.current);
      }
    });
  }

  /**
   * The reverse tunnel (runners spec §13.4) on a client that just authenticated: reads the user's home and ids, readies
   * this server's run folder, asks the host to bind the sockets (`agent.sock` in tunnel mode, `drive.sock` always) and
   * checks them. A host that refuses leaves the connection usable, with the failure in the tunnel's state.
   */
  private async makeTunnel(
    client: Client,
    targets: Map<string, () => LocalTarget>,
  ): Promise<Tunnel | undefined> {
    targets.clear();
    if (this.d.loopback) return this.makeLoopback(client, targets, this.d.loopback);
    const t = this.d.tunnel;
    if (!t) return undefined;
    const viaTunnel = (this.d.serverAddress ?? { mode: "tunnel" }).mode === "tunnel";
    const names = viaTunnel ? [AGENT_SOCK, DRIVE_SOCK] : [DRIVE_SOCK];
    const tunnel = emptyTunnel();
    try {
      const sid6 = await this.prepareRunFolder(client, tunnel, names);
      const run = `${tunnel.home}/.brownie/run/${sid6}`;
      tunnel.agentSocket = `${run}/${AGENT_SOCK}`;
      tunnel.driveSocket = `${run}/${DRIVE_SOCK}`;
      const wanted: [string, () => LocalTarget][] = [
        ...(viaTunnel ? [[tunnel.agentSocket, t.agent] as [string, () => LocalTarget]] : []),
        [tunnel.driveSocket, t.drive],
      ];
      for (const [remote, target] of wanted) {
        targets.set(remote, target);
        await new Promise<void>((resolve, reject) =>
          client.openssh_forwardInStreamLocal(remote, (err) => (err ? reject(err) : resolve())),
        );
      }
      const verify = await this.runOn(
        client,
        ["/bin/sh", "-c", TUNNEL_VERIFY, "sh", ...wanted.map(([remote]) => remote)],
        { timeoutMs: TUNNEL_RUN_TIMEOUT_MS },
      );
      if (verify.code !== 0)
        throw new Error(
          verify.stderr.trim() || `The tunnel's sockets weren't checked (${verify.code}).`,
        );
    } catch (err) {
      tunnel.state = { ok: false, reason: (err as Error).message };
      const { id, host } = this.d.runner;
      this.d.log?.warn(
        { runner: id, host, reason: tunnel.state.reason },
        "ssh runner tunnel failed",
      );
    }
    return tunnel;
  }

  /**
   * Readies this server's run folder (`TUNNEL_PREPARE`, removing `names` there) and reads the user's ids and home into
   * `tunnel`. Returns the sid6.
   */
  private async prepareRunFolder(client: Client, tunnel: Tunnel, names: string[]): Promise<string> {
    const sid6 = this.d.serverSid6;
    if (!sid6 || !SID6.test(sid6)) throw new Error("The tunnel has no server sid6.");
    const prep = await this.runOn(client, ["/bin/sh", "-c", TUNNEL_PREPARE, "sh", sid6, ...names], {
      timeoutMs: TUNNEL_RUN_TIMEOUT_MS,
    });
    const [uid, gid, home] = prep.stdout.split("\n");
    if (prep.code !== 0 || !home?.startsWith("/") || !/^\d+$/.test(`${uid}${gid}`))
      throw new Error(prep.stderr.trim() || `The tunnel's folder wasn't made (${prep.code}).`);
    tunnel.home = home;
    tunnel.uid = Number(uid);
    tunnel.gid = Number(gid);
    return sid6;
  }

  /**
   * An SSH Host's way back (runners spec §13.4) on a client that just authenticated: reads the user's home, ids and
   * session env, then asks the host for the loopback forwards (`forwardIn("127.0.0.1", 0)`: the host picks each port),
   * the agent listener's (with the tunnel as the server address) and the drive's. A host that refuses leaves the
   * connection usable, with the failure in the tunnel's state.
   */
  private async makeLoopback(
    client: Client,
    targets: Map<string, () => LocalTarget>,
    t: SshTunnelTargets,
  ): Promise<Tunnel> {
    const tunnel = emptyTunnel();
    const viaTunnel = (this.d.serverAddress ?? { mode: "tunnel" }).mode === "tunnel";
    try {
      await this.prepareRunFolder(client, tunnel, []);
      const env = await this.runOn(client, ["/usr/bin/env", "-0"], {
        timeoutMs: TUNNEL_RUN_TIMEOUT_MS,
      });
      if (env.code !== 0)
        throw new Error(env.stderr.trim() || `The session's env wasn't read (${env.code}).`);
      tunnel.env = parseEnv0(env.stdout);
      const forward = (target: () => LocalTarget) =>
        new Promise<number>((resolve, reject) =>
          client.forwardIn(LOOPBACK, 0, (err, port) => {
            if (err) return reject(err);
            targets.set(`tcp:${port}`, target);
            resolve(port);
          }),
        );
      if (viaTunnel) tunnel.agentPort = await forward(t.agent);
      tunnel.drivePort = await forward(t.drive);
    } catch (err) {
      tunnel.state = { ok: false, reason: (err as Error).message };
      const { id, host } = this.d.runner;
      this.d.log?.warn(
        { runner: id, host, reason: tunnel.state.reason },
        "ssh runner loopback forwards failed",
      );
    }
    return tunnel;
  }

  private dropped(reason: string): void {
    if (!this.closed) this.unreachable(reason);
    const err = new Error(this.closed ? CLOSED : reason);
    for (const reject of [...this.pendingRuns]) reject(err);
    this.pendingRuns.clear();
  }

  /**
   * The first connection dropped: every extra connection goes with it (and one being opened), so their sessions end as
   * the first's do. Each one's own close handler then fails its waiters.
   */
  private dropExtras(): void {
    this.extraAttempt?.destroy();
    for (const x of this.extras) {
      this.keepExtra(x);
      x.client.destroy();
    }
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

  /**
   * One long session's channel (a `spawn`'s process): in a slot of the first connection when its gate takes one now,
   * else of an extra connection's (`longSlot`), and opened on that connection's client.
   */
  private async longChannel(
    first: Client,
    open: (on: Client) => (cb: (err: Error | undefined, ch: ClientChannel) => void) => void,
    wire: (ch: ClientChannel) => void,
  ): Promise<ClientChannel> {
    const { client, slot } = await this.longSlot(first);
    return this.openInSlot(slot, open(client), wire);
  }

  /**
   * A long session's slot and the client it opens on: the first connection's when its gate takes one now, else an extra
   * connection's that does, else a new extra connection's (one is opened at a time: the others that need one wait for
   * it, and fail with it). With `maxExtraConnections` open it waits on the first connection's gate, as with none.
   */
  private async longSlot(first: Client): Promise<{ client: Client; slot: ChannelSlot }> {
    const max = this.d.maxExtraConnections ?? MAX_EXTRA_CONNECTIONS;
    for (;;) {
      if (this.closed) throw new Error(CLOSED);
      // Each check and its acquire run in one go: a gate counts a slot as soon as it is asked for.
      if (this.gate.admitsNow("long"))
        return { client: first, slot: await this.gate.acquire("long", { capped: true }) };
      const extra = [...this.extras].find((x) => x.gate.admitsNow("long"));
      if (extra) return this.extraSlot(extra);
      if (this.extraOpening) {
        await this.extraOpening;
        continue;
      }
      if (this.extras.size >= max)
        return { client: first, slot: await this.gate.acquire("long", { capped: true }) };
      const opening = this.openExtra();
      this.extraOpening = opening;
      let opened: ExtraConnection;
      try {
        opened = await opening;
      } finally {
        if (this.extraOpening === opening) this.extraOpening = undefined;
      }
      // The session that opened it takes it (even if a slot of the first one freed meanwhile): an extra connection
      // never sits unused with no idle time running.
      if (this.extras.has(opened) && opened.gate.admitsNow("long")) return this.extraSlot(opened);
    }
  }

  /** A long slot of an extra connection; its release starts the connection's idle time when it was the last. */
  private async extraSlot(extra: ExtraConnection): Promise<{ client: Client; slot: ChannelSlot }> {
    this.keepExtra(extra);
    const slot = await extra.gate.acquire("long", { capped: true });
    return {
      client: extra.client,
      slot: {
        release: () => {
          slot.release();
          this.idleCheck(extra);
        },
      },
    };
  }

  /**
   * Opens one extra connection to the host, as the first one connects (`connectConfig`: the same user, key and pin).
   * A host key that isn't the pin fails it with the host-key reason, and nothing else changes: the first connection,
   * its state and the offered key stay as they are. A drop or close of it ends the sessions on it alone, and it isn't
   * retried.
   */
  private openExtra(): Promise<ExtraConnection> {
    return new Promise((resolve, reject) => {
      const { id, name, host, port, user } = this.d.runner;
      const pin = this.pin;
      if (!pin) return reject(new Error(HOST_KEY_NOT_TRUSTED(name)));
      const client = new Client();
      this.extraAttempt = client;
      let extra: ExtraConnection | undefined;
      let mismatch = false;
      let failure: string | undefined;
      client.on("ready", () => {
        if (this.extraAttempt === client) this.extraAttempt = undefined;
        // Closed, or the first connection dropped while this one was on its way: it goes too.
        try {
          this.ready();
        } catch (err) {
          client.end();
          return reject(err);
        }
        extra = { client, gate: new ChannelGate(this.gate.cap), idle: undefined };
        this.extras.add(extra);
        this.peakConnections = Math.max(this.peakConnections, 1 + this.extras.size);
        this.d.log?.info(
          { runner: id, host, connections: 1 + this.extras.size },
          "ssh runner extra connection opened",
        );
        resolve(extra);
      });
      client.on("error", (err: SshError) => {
        failure ??= mismatch ? HOST_KEY_CHANGED(name) : classify(err, { name, host, port, user });
      });
      client.on("end", () => client.destroy());
      client.on("close", () => {
        if (this.extraAttempt === client) this.extraAttempt = undefined;
        const reason = failure ?? CANT_REACH(host, port);
        if (!extra) {
          this.d.log?.warn({ runner: id, host, reason }, "ssh runner extra connection failed");
          return reject(new Error(this.closed ? CLOSED : reason));
        }
        this.keepExtra(extra);
        this.extras.delete(extra);
        // Its channels are gone with it (ssh2 closes each, which ends their processes); waiters fail as runs do.
        extra.gate.reset(new Error(this.closed ? CLOSED : reason));
        this.d.log?.info(
          { runner: id, host, connections: 1 + this.extras.size },
          "ssh runner extra connection closed",
        );
      });
      let privateKey: string;
      try {
        privateKey = this.d.privateKey();
      } catch {
        this.extraAttempt = undefined;
        return reject(new Error(KEY_UNREADABLE(name)));
      }
      try {
        client.connect(
          this.connectConfig(pin, privateKey, () => {
            mismatch = true;
          }),
        );
      } catch {
        // ssh2 throws before any I/O for a key it can't parse; its message is never passed on (it may quote the key).
        this.extraAttempt = undefined;
        reject(new Error(KEY_UNREADABLE(name)));
      }
    });
  }

  /** An extra connection with no channel open or waiting closes after its idle time, unless a session takes it. */
  private idleCheck(x: ExtraConnection): void {
    if (this.closed || !this.extras.has(x) || x.idle !== undefined) return;
    const st = x.gate.stats();
    if (st.open > 0 || st.queued > 0) return;
    x.idle = this.timers.setTimeout(() => {
      x.idle = undefined;
      const now = x.gate.stats();
      if (!this.extras.has(x) || now.open > 0 || now.queued > 0) return;
      // Out of the set before it is ended: a long session never picks a connection that is closing.
      this.extras.delete(x);
      void this.endClient(x.client);
    }, this.d.extraIdleMs ?? EXTRA_IDLE_MS);
  }

  /** Cancels an extra connection's idle close. */
  private keepExtra(x: ExtraConnection): void {
    if (x.idle === undefined) return;
    this.timers.clearTimeout(x.idle);
    x.idle = undefined;
  }

  /** Ends a ready client: says goodbye, and cuts it if the host doesn't answer within `CLOSE_GRACE_MS`. */
  private endClient(client: Client): Promise<void> {
    return new Promise<void>((resolve) => {
      const cut = setTimeout(() => client.destroy(), CLOSE_GRACE_MS);
      client.once("close", () => {
        clearTimeout(cut);
        resolve();
      });
      client.end();
    });
  }

  /** The ready client, or throws with the reason the runner is unreachable. */
  private ready(): Client {
    if (this.closed) throw new Error(CLOSED);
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
  ): SshTransport {
    if (cmd.length === 0) throw new Error("spawn needs a command.");
    const ref = o.ref ?? randomUUID();
    if (!PLAIN_REF.test(ref)) throw new Error("Not a plain ref for a pid file.");
    const env = envFile(o.env);
    const command = remoteCommand(spawnScript(cmd, o.cwd, ref));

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
    // The process's channel is held for its whole life: a long one, on an extra connection when the first is full.
    const exec = (first: Client) =>
      this.longChannel(
        first,
        (on) => (cb) => on.exec(command, cb),
        (ch) => {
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
        },
      ).then(
        (ch) => ch as ClientChannel | undefined,
        (err: Error) => {
          settle({ code: null, signal: null, spawnError: { message: err.message } });
          return undefined;
        },
      );
    // The env file first (on a run's stdin; the step removes a stale pid file too), then the process that reads and
    // removes it.
    const ready = client;
    const envWritten = (async () => {
      if (!ready) return false;
      try {
        const r = await this.run(writeEnvFile(ref), { stdin: env, timeoutMs: 10_000 });
        if (r.code !== 0)
          throw new Error(r.stderr.trim() || `The env file wasn't written (${r.code}).`);
        return true;
      } catch (err) {
        settle({ code: null, signal: null, spawnError: { message: (err as Error).message } });
        return false;
      }
    })();
    const opened = envWritten.then((ok) => (ok && ready ? exec(ready) : undefined));
    const signalGroup = async (sig: "TERM" | "KILL") => {
      // Never before the stale pid file is gone: the group it named may be anyone's now.
      if (!(await envWritten)) return false;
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
      pidFileOwned: envWritten,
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
    return this.runOn(client, cmd, o);
  }

  /** `run` on a given client (the tunnel's steps run on a client not ready yet). */
  private runOn(
    client: Client,
    cmd: string[],
    o: { stdin?: string; timeoutMs?: number },
  ): Promise<RunResult> {
    // `exec`: the command is the session's process, as a signal or a timeout's kill expects.
    const command = remoteCommand(`exec ${cmd.map(shq).join(" ")}`);
    return new Promise((resolve, reject) => {
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      const text = () => ({
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
      let channel: ClientChannel | undefined;
      let done = false;
      let timer: NodeJS.Timeout | undefined;
      const finish = (fn: () => void) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.pendingRuns.delete(onDrop);
        fn();
      };
      const onDrop = (e: Error) => finish(() => reject(e));
      this.pendingRuns.add(onDrop);
      // The bound starts once the gate lets the run in: time waiting for a slot doesn't count against it. A run done
      // by then (dropped, or timed out before a retried open) opens nothing, so its command never runs.
      const admit = () => {
        if (done) return false;
        timer ??= setTimeout(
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
        return true;
      };
      const opened = (ch: ClientChannel) => {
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
      };
      this.channel("short", true, (cb) => client.exec(command, cb), opened, admit).catch(
        (e: Error) => finish(() => reject(e)),
      );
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
    if (this.dockerClient?.client !== client) {
      // Forwards, never capped: the pool bounds the API calls' channels itself.
      const pool = new DockerSocketPool((kind, wire) =>
        this.channel(
          kind,
          false,
          (cb) => client.openssh_forwardOutStreamLocal(DOCKER_SOCKET, cb),
          wire,
        ),
      );
      this.dockerClient = { client, docker: dockerOverAgent(pool) };
    }
    return this.dockerClient.docker;
  }

  connectTcp(host: string, port: number): Promise<Duplex> {
    let client: Client;
    try {
      client = this.ready();
    } catch (err) {
      return Promise.reject(err);
    }
    // A forward: counted, never capped (sshd's `MaxSessions` doesn't count it).
    return this.channel("long", false, (cb) => client.forwardOut("127.0.0.1", 0, host, port, cb));
  }

  /**
   * Where the runner's agents reach Brownie: the tunnel's `agent.sock` on the host (the relay binds it), or the typed
   * address. Throws while the tunnel isn't made (not connected, or the host refused it).
   */
  serverEndpoint(): ServerEndpoint {
    const address = this.d.serverAddress ?? { mode: "tunnel" };
    if (address.mode === "typed") return typedEndpoint(address.url);
    const tunnel = this.madeTunnel();
    if (!tunnel.state.ok) throw new Error(`The reverse tunnel failed: ${tunnel.state.reason}`);
    // An SSH Host's agents reach the listener at its loopback forward on the host.
    if (this.d.loopback) return { kind: "tcp", host: LOOPBACK, port: tunnel.agentPort };
    return { kind: "unix", path: tunnel.agentSocket };
  }

  /** An SSH Host's drive address on the host: its loopback forward. Throws while the forwards aren't made. */
  driveLoopbackUrl(): string {
    const tunnel = this.madeTunnel();
    if (!tunnel.state.ok || tunnel.drivePort === 0)
      throw new Error(
        `The reverse tunnel failed: ${tunnel.state.ok ? "no drive forward" : tunnel.state.reason}`,
      );
    return `http://${LOOPBACK}:${tunnel.drivePort}`;
  }

  /** The SSH session's environment, read at this connect (an SSH Host's). Throws while not connected. */
  sessionEnv(): Record<string, string> {
    return { ...this.madeTunnel().env };
  }

  /** The tunnel's `drive.sock` on the host, which the relay binds for the drive. */
  driveSocketPath(): string {
    const tunnel = this.madeTunnel();
    if (!tunnel.state.ok) throw new Error(`The reverse tunnel failed: ${tunnel.state.reason}`);
    return tunnel.driveSocket;
  }

  /** The connection user's home on the host, read at this connect. */
  homeDir(): string {
    return this.madeTunnel().home;
  }

  /** The connection user's uid and gid on the host, read at this connect: the relay runs as them. */
  remoteIds(): { uid: number; gid: number } {
    const { uid, gid } = this.madeTunnel();
    return { uid, gid };
  }

  /** This connect's tunnel id: new at each connect, as the socket files are (a relay's spec hash includes it). */
  tunnelId(): string {
    return this.madeTunnel().id;
  }

  /** Whether the tunnel was made at this connect (the SSH forwarding check reads it). */
  tunnelState(): TunnelState {
    if (!this.client || !this.tunnel)
      return {
        ok: false,
        reason: "reason" in this.current ? this.current.reason : "The connection has no tunnel.",
      };
    return this.tunnel.state;
  }

  /** The ready connection's tunnel, or throws (not connected, or no tunnel asked for). */
  private madeTunnel(): Tunnel {
    this.ready();
    if (!this.tunnel || this.tunnel.home === "")
      throw new Error(
        this.tunnel?.state.ok === false
          ? `The reverse tunnel failed: ${this.tunnel.state.reason}`
          : "The connection has no tunnel.",
      );
    return this.tunnel;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.retry !== undefined) this.timers.clearTimeout(this.retry);
    this.retry = undefined;
    this.gate.reset(new Error(CLOSED));
    // An attempt still connecting goes at once (it could wait out its 15 s); a ready client says goodbye, and is cut if
    // the host doesn't answer it soon. The extra connections go with the first.
    this.attempt?.destroy();
    this.extraAttempt?.destroy();
    for (const x of this.extras) this.keepExtra(x);
    const ready = this.client;
    await Promise.all([
      ...(ready ? [this.endClient(ready)] : []),
      ...[...this.extras].map((x) => this.endClient(x.client)),
    ]);
    this.client = undefined;
    this.attempt = undefined;
    this.dockerClient = undefined;
    this.tunnel = undefined;
  }
}

/**
 * Learns the host key a host offers, without authenticating: the handshake stops at the key check, before any
 * credential is sent. Asks for the same algorithms, in the same order, as a connection pinned to `type` (none: the
 * default order), so a host with several keys shows the pinned type's.
 */
export function fetchHostKey(o: {
  /** The runner's name: the subject of the failure messages. */
  name: string;
  host: string;
  port: number;
  timeoutMs?: number;
  /** The pinned key's type (`ssh-ed25519`, `ecdsa-sha2-nistp256`, `ssh-rsa`): asked for first. */
  type?: string;
}): Promise<HostKey> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    let offered: HostKey | undefined;
    let failure: Error | undefined;
    client.on("error", (err: SshError) => {
      if (!offered)
        failure ??= new Error(
          classify(err, { name: o.name, host: o.host, port: o.port, user: "" }),
        );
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
      algorithms: { serverHostKey: pinnedOrder(o.type) },
      hostVerifier: (key: Buffer) => {
        offered = hostKeyFingerprint(key);
        return false;
      },
    });
  });
}
