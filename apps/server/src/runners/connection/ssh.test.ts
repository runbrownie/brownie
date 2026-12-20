import { execFileSync, spawn } from "node:child_process";
import fs, { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Duplex } from "node:stream";
import ssh2 from "ssh2";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { listenerUrlOf } from "../server-url.ts";
import {
  type FakeSshServer,
  makeHostKey,
  opensshFingerprint,
  startFakeSshServer,
} from "../testing/fake-ssh-server.ts";
import {
  CANT_REACH,
  CONNECTING,
  EXTRA_IDLE_MS,
  fetchHostKey,
  formatHostKey,
  HOST_KEY_CHANGED,
  HOST_KEY_NOT_TRUSTED,
  HOST_KEY_TYPE_UNSUPPORTED,
  KEY_REFUSED,
  KEY_UNREADABLE,
  parseHostKey,
  SshConnection,
  type SshLog,
  type SshServerAddress,
  type SshTunnelTargets,
  TIMED_OUT,
} from "./ssh.ts";

/**
 * Every file write any module makes through `fs` while a test watches, named imports included: `node:fs` and
 * `fs/promises` are replaced, for this file, by the real modules with their write functions recorded.
 */
const fsWrites = vi.hoisted(() => {
  const calls: unknown[][] = [];
  const SYNC = ["writeFileSync", "appendFileSync", "writeSync", "writevSync", "createWriteStream"];
  const CALLBACK = ["writeFile", "appendFile", "write", "writev"];
  const PROMISES = ["writeFile", "appendFile"];
  type Mod = Record<string, unknown>;
  const recorded = (real: Mod, names: string[]): Mod => {
    const out: Mod = { ...real };
    for (const name of names) {
      const fn = real[name];
      if (typeof fn !== "function") continue;
      out[name] = (...args: unknown[]) => {
        calls.push([name, ...args]);
        return fn.apply(real, args);
      };
    }
    return out;
  };
  const withDefault = (m: Mod) => ({ ...m, default: m });
  return {
    calls,
    fs: (real: Mod) =>
      withDefault({
        ...recorded(real, [...SYNC, ...CALLBACK]),
        promises: recorded(real.promises as Mod, PROMISES),
      }),
    promises: (real: Mod) => withDefault(recorded(real, PROMISES)),
  };
});
vi.mock("node:fs", async (actual) => fsWrites.fs(await actual()));
vi.mock("fs", async (actual) => fsWrites.fs(await actual()));
vi.mock("node:fs/promises", async (actual) => fsWrites.promises(await actual()));
vi.mock("fs/promises", async (actual) => fsWrites.promises(await actual()));

const HOST = "127.0.0.1";
const NAME = "gpu-box";
const USER = "ubuntu";

/** Clearly fake keys, made for this file's run only: never written to disk, never committed. */
const clientKey = ssh2.utils.generateKeyPairSync("ed25519");
const otherClientKey = ssh2.utils.generateKeyPairSync("ed25519");
const hostKey = makeHostKey("ed25519");

/**
 * The key's secret lines, as they would appear anywhere it leaked: the PEM's base64 lines but the first (the header
 * every OpenSSH key shares, and the public key).
 */
const secretLines = (pem: string) =>
  pem
    .split("\n")
    .filter((l) => l && !l.startsWith("-----"))
    .slice(1);

let scratch: string;
const servers: FakeSshServer[] = [];
const connections: SshConnection[] = [];
const closers: (() => Promise<void> | void)[] = [];

beforeEach(() => {
  scratch = mkdtempSync(path.join(tmpdir(), "ssh-conn-test-"));
});

afterEach(async () => {
  for (const c of connections.splice(0)) await c.close();
  for (const s of servers.splice(0)) await s.close();
  for (const f of closers.splice(0)) await f();
  vi.restoreAllMocks();
  rmSync(scratch, { recursive: true, force: true });
});

async function server(o: Partial<Parameters<typeof startFakeSshServer>[0]> = {}) {
  const s = await startFakeSshServer({
    hostKey,
    user: USER,
    authorizedKey: clientKey.public,
    home: scratch,
    ...o,
  });
  servers.push(s);
  return s;
}

/** Fake timers for the reconnect backoff: each delay asked for is recorded, and the test fires it. */
function fakeTimers() {
  const delays: number[] = [];
  let pending: (() => void) | undefined;
  return {
    delays,
    get pending() {
      return pending;
    },
    setTimeout(fn: () => void, ms: number) {
      delays.push(ms);
      pending = fn;
      return fn;
    },
    clearTimeout(h: unknown) {
      if (h === pending) pending = undefined;
    },
    fire() {
      const fn = pending;
      pending = undefined;
      fn?.();
    },
  };
}

function connection(
  port: number,
  o: {
    privateKey?: string;
    hostKey?: string;
    timers?: ReturnType<typeof fakeTimers>;
    log?: SshLog;
    readyTimeoutMs?: number;
    tunnel?: SshTunnelTargets;
    loopback?: SshTunnelTargets;
    serverAddress?: SshServerAddress;
    maxSessions?: number;
    retryWait?: (ms: number) => Promise<void>;
    serverSid6?: string;
    maxExtraConnections?: number;
  } = {},
) {
  const c = new SshConnection({
    runner: { id: "r1", name: "gpu-box", host: HOST, port, user: USER },
    privateKey: () => o.privateKey ?? clientKey.private,
    hostKey: "hostKey" in o ? o.hostKey : opensshFingerprint(hostKey),
    timers: o.timers ?? fakeTimers(),
    log: o.log,
    readyTimeoutMs: o.readyTimeoutMs,
    tunnel: o.tunnel,
    loopback: o.loopback,
    serverAddress: o.serverAddress,
    maxSessions: o.maxSessions,
    retryWait: o.retryWait,
    serverSid6: o.serverSid6 ?? SID6,
    maxExtraConnections: o.maxExtraConnections,
  });
  connections.push(c);
  return c;
}

async function collect(it: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const l of it) out.push(l);
  return out;
}

test("a changed host key blocks the connection with the host-key message, and shows the key offered", async () => {
  const s = await server();
  const timers = fakeTimers();
  const pinned = opensshFingerprint(makeHostKey("ed25519"));
  const c = connection(s.port, { hostKey: pinned, timers });

  expect(await c.connect()).toEqual({ state: "unreachable", reason: HOST_KEY_CHANGED(NAME) });
  expect(c.offeredHostKey).toEqual(parseHostKey(opensshFingerprint(hostKey)));
  // Nothing was sent to a host that isn't the one trusted: no authentication was even tried.
  expect(s.authAttempts).toEqual([]);
  await expect(c.run(["true"])).rejects.toThrow(HOST_KEY_CHANGED(NAME));

  // Nothing retries on a timer: it waits for the person. A Connect tries again, and the reason sticks while the key is
  // still the other one.
  expect(timers.delays).toEqual([]);
  expect(await c.connect()).toEqual({ state: "unreachable", reason: HOST_KEY_CHANGED(NAME) });
  expect(s.connections).toBe(2);
  expect(timers.delays).toEqual([]);
});

test("with no host key trusted yet, nothing connects", async () => {
  const s = await server();
  const c = connection(s.port, { hostKey: undefined });

  expect(c.state).toEqual({ state: "unreachable", reason: "Connecting to gpu-box…" });
  expect(await c.connect()).toEqual({
    state: "unreachable",
    reason: "gpu-box's host key isn't trusted yet. Open the runner to trust it.",
  });
  expect(s.connections).toBe(0);
  await expect(c.run(["true"])).rejects.toThrow();
});

test("a key that can't be opened or parsed reads as unreadable, naming the runner", async () => {
  const s = await server();
  const unopenable = new SshConnection({
    runner: { id: "r1", name: "gpu-box", host: HOST, port: s.port, user: USER },
    // The vault refuses (garbage, or the wrong AAD).
    privateKey: () => {
      throw new Error("could not open");
    },
    hostKey: opensshFingerprint(hostKey),
    timers: fakeTimers(),
  });
  connections.push(unopenable);
  const unparsable = connection(s.port, { privateKey: "not a private key" });

  const expected = {
    state: "unreachable",
    reason: "Brownie can't read gpu-box's SSH key. Open the runner to make a new one.",
  };
  expect(await unopenable.connect()).toEqual(expected);
  expect(await unparsable.connect()).toEqual(expected);
  expect(s.connections).toBe(0);
});

test("the state reasons name the runner", () => {
  expect([CONNECTING("a"), HOST_KEY_NOT_TRUSTED("a"), KEY_UNREADABLE("a")]).toEqual([
    "Connecting to a…",
    "a's host key isn't trusted yet. Open the runner to trust it.",
    "Brownie can't read a's SSH key. Open the runner to make a new one.",
  ]);
});

test("a refused key gets the authorized_keys message naming the user", async () => {
  const s = await server();
  const c = connection(s.port, { privateKey: otherClientKey.private });

  const state = await c.connect();
  expect(state).toEqual({ state: "unreachable", reason: KEY_REFUSED(NAME, USER) });
  // The runner is the subject, not its host.
  expect(KEY_REFUSED(NAME, USER)).not.toContain(HOST);
  expect(s.authAttempts).toContain("publickey");
});

test("a refused key isn't retried on a timer, and a connect once the key is authorized connects at once", async () => {
  const s = await server({ authorizedKey: otherClientKey.public });
  const timers = fakeTimers();
  const c = connection(s.port, { timers });

  expect(await c.connect()).toEqual({ state: "unreachable", reason: KEY_REFUSED(NAME, USER) });
  // A host's fail2ban counts each refused attempt: none is made until the person connects again.
  expect(timers.delays).toEqual([]);
  expect(s.connections).toBe(1);

  s.authorize(clientKey.public);
  expect(await c.connect()).toEqual({ state: "ready" });
  expect(s.connections).toBe(2);
});

test("a connect while a retry waits tries at once, and the backoff starts again from 1 s", async () => {
  const s = await server();
  await s.stopListening();
  const timers = fakeTimers();
  const c = connection(s.port, { timers });

  expect(await c.connect()).toEqual({ state: "unreachable", reason: CANT_REACH(HOST, s.port) });
  timers.fire();
  await vi.waitFor(() => expect(timers.delays).toEqual([1000, 2000]));

  // A connect doesn't wait out the 2 s: it cancels that retry and tries now.
  expect(await c.connect()).toEqual({ state: "unreachable", reason: CANT_REACH(HOST, s.port) });
  expect(timers.delays).toEqual([1000, 2000, 1000]);
  await s.listenAgain();
  expect(await c.connect()).toEqual({ state: "ready" });
  // No retry is left waiting once it's connected.
  expect(timers.pending).toBeUndefined();
});

test("two connects at once make one attempt", async () => {
  const s = await server();
  const c = connection(s.port);

  const [a, b] = await Promise.all([c.connect(), c.connect()]);

  expect([a, b]).toEqual([{ state: "ready" }, { state: "ready" }]);
  expect(s.connections).toBe(1);
});

test.each([
  {
    case: "a closed port",
    start: async () => {
      const probe = net.createServer();
      await new Promise<void>((r) => probe.listen(0, HOST, () => r()));
      const port = (probe.address() as net.AddressInfo).port;
      await new Promise<void>((r) => probe.close(() => r()));
      return port;
    },
    reason: (port: number) => CANT_REACH(HOST, port),
  },
  {
    case: "a host that never answers",
    start: async () => {
      const silent = net.createServer(() => {});
      await new Promise<void>((r) => silent.listen(0, HOST, () => r()));
      closers.push(() => {
        silent.close();
      });
      return (silent.address() as net.AddressInfo).port;
    },
    reason: () => TIMED_OUT(NAME),
  },
])("$case is unreachable with its message", async ({ start, reason }) => {
  const port = await start();
  const c = connection(port, { readyTimeoutMs: 300 });
  expect(await c.connect()).toEqual({ state: "unreachable", reason: reason(port) });
});

test("a dropped connection ends its processes, rejects its pending runs and reconnects with capped backoff", async () => {
  const s = await server();
  const timers = fakeTimers();
  const c = connection(s.port, { timers });
  const states: string[] = [];
  c.onState((st) => states.push(st.state));
  expect(await c.connect()).toEqual({ state: "ready" });

  const proc = c.spawn(["cat"], { env: { PATH: "/usr/bin:/bin" }, cwd: scratch });
  const out = proc.stdout[Symbol.asyncIterator]();
  await proc.write("hello");
  expect((await out.next()).value).toBe("hello");

  // A run whose command never answers is pending when the network goes.
  const realExec = s.exec;
  s.exec = (command, channel, script) => {
    if (script.includes("never-answers")) return;
    realExec(command, channel, script);
  };
  const pending = c.run(["never-answers"]);
  await vi.waitFor(() => expect(s.scripts.some((x) => x.includes("never-answers"))).toBe(true));

  await s.stopListening();
  s.drop();

  expect(await proc.exit).toEqual({ code: null, signal: null });
  expect((await out.next()).done).toBe(true);
  await expect(pending).rejects.toThrow(CANT_REACH(HOST, s.port));
  await expect(proc.write("again")).rejects.toThrow();
  await vi.waitFor(() =>
    expect(c.state).toEqual({ state: "unreachable", reason: CANT_REACH(HOST, s.port) }),
  );

  // Each failed attempt doubles the wait, up to a minute.
  await vi.waitFor(() => expect(timers.delays).toEqual([1000]));
  for (let i = 0; i < 8; i++) {
    const n = timers.delays.length;
    timers.fire();
    await vi.waitFor(() => expect(timers.delays.length).toBe(n + 1));
  }
  expect(timers.delays).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]);

  // The host comes back: the next attempt connects, and a later drop starts the backoff from 1 s again.
  await s.listenAgain();
  timers.fire();
  await vi.waitFor(() => expect(c.state).toEqual({ state: "ready" }));
  expect((await c.run(["echo", "back"])).stdout).toBe("back\n");
  s.drop();
  await vi.waitFor(() => expect(timers.delays.at(-1)).toBe(1000));
  expect(states).toEqual(["ready", "unreachable", "ready", "unreachable"]);
});

test("a spawned process gets its arguments, exactly its env and its cwd, and a pid file while it runs", async () => {
  const s = await server();
  const c = connection(s.port);
  await c.connect();
  const cwd = path.join(scratch, "work dir");
  fs.mkdirSync(cwd);

  const tricky = `it's "$HOME" \`id\` ; echo no`;
  const proc = c.spawn(
    ["/bin/sh", "-c", 'printf "%s\\n" "$1" "$TRICKY" "$PWD" "home:$HOME"; read x', "sh", tricky],
    { env: { PATH: "/usr/bin:/bin", TRICKY: tricky }, cwd, ref: "agent-1" },
  );
  const lines = collect(proc.stdout);
  // The pid file is the process's own: read it from the (scratch) home while it runs.
  const pidFile = path.join(scratch, ".brownie", "run", "agent-1.pid");
  await vi.waitFor(() => expect(fs.existsSync(pidFile)).toBe(true));
  expect(Number(fs.readFileSync(pidFile, "utf8").trim())).toBeGreaterThan(1);
  await proc.write("");
  expect(await proc.exit).toEqual({ code: 0, signal: null });
  expect(await lines).toEqual([tricky, tricky, cwd, "home:"]);
  expect(fs.existsSync(pidFile)).toBe(false);
});

test("a spawned process's env reaches the host in an owner-only file, never on a command line, whatever the login shell", async () => {
  const s = await server();
  const c = connection(s.port);
  await c.connect();
  const secret = "sk-test-not-a-real-secret-0123";
  const arg = `it's "$HOME" \\ \`id\``;
  // The process itself is held back, so the env file can be looked at before the process removes it.
  const shell = s.exec;
  s.exec = (command, channel, script) => {
    if (!script.includes("setsid")) return shell(command, channel, script);
  };

  c.spawn(["/bin/echo", arg], {
    env: { PATH: "/usr/bin:/bin", API_KEY: secret },
    cwd: scratch,
    ref: "agent-3",
  });
  await vi.waitFor(() => expect(s.scripts.some((x) => x.includes("setsid"))).toBe(true));

  // `ps` on the host shows the command lines: no env value and no argument is on any of them, and each is a single
  // base64 word in single quotes that any login shell (sh, bash, fish, csh) passes to `/bin/sh` as it is.
  for (const line of s.commands) {
    expect(line).not.toContain(secret);
    expect(line).not.toContain("it's");
    expect(line).toMatch(
      /^\/bin\/sh -c 'eval "\$\(printf %s [A-Za-z0-9+/=]+ \| \/usr\/bin\/base64 -d\)"'$/,
    );
  }
  const envFile = path.join(scratch, ".brownie", "run", "agent-3.env");
  expect(fs.statSync(envFile).mode & 0o777).toBe(0o600);
  expect(fs.readFileSync(envFile, "utf8")).toContain(secret);
});

test("terminate signals the spawned process's group through its pid file", async () => {
  const s = await server();
  const c = connection(s.port);
  await c.connect();

  // `cat` reads the transport's stdin, so it also ends with the test process whatever happens.
  const proc = c.spawn(
    ["/bin/sh", "-c", "trap 'echo got-term; exit 7' TERM; exec 3<&0; cat <&3 & wait"],
    { env: { PATH: "/usr/bin:/bin" }, cwd: scratch, ref: "agent-2" },
  );
  const lines = collect(proc.stdout);
  await vi.waitFor(() =>
    expect(fs.existsSync(path.join(scratch, ".brownie", "run", "agent-2.pid"))).toBe(true),
  );
  expect(await proc.terminate()).toBe(true);
  expect(await proc.exit).toEqual({ code: 7, signal: null });
  expect(await lines).toEqual(["got-term"]);
});

/**
 * A process of this test that leads its own process group (perl's `setpgrp`), in this test's session or (`session`) in
 * a session of its own, as a stranger's login shell does. It ends when the test process does.
 */
function stranger(o: { session?: boolean } = {}): number {
  const wait = 'while kill -0 "$1" 2>/dev/null; do sleep 0.2; done';
  const child = o.session
    ? spawn("/bin/sh", ["-c", wait, "sh", String(process.pid)], { stdio: "ignore", detached: true })
    : spawn(
        "/usr/bin/perl",
        ["-e", "setpgrp(0, 0); exec @ARGV", "/bin/sh", "-c", wait, "sh", String(process.pid)],
        { stdio: "ignore" },
      );
  closers.push(() => void child.kill("SIGKILL"));
  if (child.pid === undefined) throw new Error("no pid");
  return child.pid;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Holds every spawned process itself back (its env file is still written), as a host slow to start it would. */
function holdSpawns(s: FakeSshServer) {
  const shell = s.exec;
  s.exec = (command, channel, script) => {
    if (!script.includes("setsid")) return shell(command, channel, script);
  };
}

test("terminate never signals the group a stale pid file names", async () => {
  const s = await server();
  const c = connection(s.port);
  await c.connect();
  // A reboot left the pid file; its pid now leads someone else's session.
  const pidFile = path.join(scratch, ".brownie", "run", "agent-stale.pid");
  fs.mkdirSync(path.dirname(pidFile), { recursive: true });
  const other = stranger({ session: true });
  writeFileSync(pidFile, `${other}\n`);
  holdSpawns(s);

  const proc = c.spawn(["/bin/cat"], { env: {}, cwd: scratch, ref: "agent-stale" });

  expect(await proc.terminate()).toBe(false);
  expect(fs.existsSync(pidFile)).toBe(false);
  expect(alive(other)).toBe(true);
});

test("terminate never signals a group whose leader doesn't lead its own session", async () => {
  const s = await server();
  const c = connection(s.port);
  await c.connect();
  holdSpawns(s);
  const proc = c.spawn(["/bin/cat"], { env: {}, cwd: scratch, ref: "agent-group" });
  // Written once the spawn's own step is done: a pid the setsid wrapper couldn't have written.
  const run = path.join(scratch, ".brownie", "run");
  await vi.waitFor(() => expect(fs.existsSync(path.join(run, "agent-group.env"))).toBe(true));
  const other = stranger();
  writeFileSync(path.join(run, "agent-group.pid"), `${other}\n`);

  expect(await proc.terminate()).toBe(false);
  expect(alive(other)).toBe(true);
});

test("run collects the output and exit code, and passes stdin", async () => {
  const s = await server();
  const c = connection(s.port);
  await c.connect();

  expect(
    await c.run(["/bin/sh", "-c", 'read x; echo "out:$x"; echo err >&2; exit 3'], {
      stdin: "in\n",
    }),
  ).toEqual({
    code: 3,
    stdout: "out:in\n",
    stderr: "err\n",
  });
});

test("run times out with timedOut", async () => {
  const s = await server();
  const c = connection(s.port);
  await c.connect();
  s.exec = () => {};

  expect(await c.run(["sleep", "100"], { timeoutMs: 200 })).toEqual({
    code: null,
    stdout: "",
    stderr: "",
    timedOut: true,
  });
});

test("readFile reads a remote file through cat, and throws when cat fails", async () => {
  const s = await server();
  const c = connection(s.port);
  await c.connect();
  const file = path.join(scratch, "route's file");
  writeFileSync(file, "Iface\tDestination\neth0\t00000000\n");

  expect(await c.readFile(file)).toBe("Iface\tDestination\neth0\t00000000\n");
  expect(s.scripts.at(-1)).toContain("/bin/cat");
  await expect(c.readFile(path.join(scratch, "missing"))).rejects.toThrow();
});

test("the private key is never written to a file, nor shown in a state, an error or a log", async () => {
  const s = await server();
  fsWrites.calls.length = 0;
  // Dependencies loaded with `require` (ssh2) get the real module: its writes are watched there.
  const realFs = (await vi.importActual<{ default: typeof fs }>("node:fs")).default;
  const spies = (
    ["writeFileSync", "appendFileSync", "writeSync", "writeFile", "appendFile", "write"] as const
  ).map((name) => vi.spyOn(realFs, name));
  const logged: unknown[] = [];
  const log: SshLog = {
    info: (...a: unknown[]) => logged.push(a),
    warn: (...a: unknown[]) => logged.push(a),
  };

  const ok = connection(s.port, { log });
  expect(await ok.connect()).toEqual({ state: "ready" });
  expect((await ok.run(["echo", "hi"])).stdout).toBe("hi\n");
  // A key the host refuses, and a key that doesn't parse: neither shows in the state, an error or the logs.
  const refused = connection(s.port, { log, privateKey: otherClientKey.private });
  await refused.connect();
  const broken = connection(s.port, { log, privateKey: `${otherClientKey.private.slice(0, 200)}` });
  const brokenState = await broken.connect();
  const brokenRun = await broken.run(["true"]).catch((e: Error) => e);

  const seen = JSON.stringify(
    [
      fsWrites.calls,
      spies.map((sp) => sp.mock.calls),
      logged,
      refused.state,
      brokenState,
      brokenRun,
      ok.state,
    ],
    (_k, v) =>
      Buffer.isBuffer(v) || v instanceof Uint8Array
        ? Buffer.from(v).toString("utf8")
        : v instanceof Error
          ? `${v.message} ${v.stack}`
          : v,
  );
  for (const key of [clientKey.private, otherClientKey.private])
    for (const line of secretLines(key)) expect(seen).not.toContain(line);
});

test("the fingerprint names the key type the host offered", async () => {
  for (const type of ["ed25519", "ecdsa"] as const) {
    const key = makeHostKey(type);
    const s = await server({ hostKey: key });
    const offered = await fetchHostKey({ name: NAME, host: HOST, port: s.port, timeoutMs: 5000 });

    // What `ssh-keygen -lf /etc/ssh/ssh_host_<type>_key.pub` prints for the host's own public key.
    const parsed = ssh2.utils.parseKey(key);
    if (parsed instanceof Error) throw parsed;
    const pub = path.join(scratch, `host_${type}.pub`);
    writeFileSync(pub, `${parsed.type} ${parsed.getPublicSSH().toString("base64")}\n`);
    const [, sha256] = execFileSync("ssh-keygen", ["-lf", pub], { encoding: "utf8" }).split(" ");

    expect(offered).toEqual({
      type: type === "ed25519" ? "ssh-ed25519" : "ecdsa-sha2-nistp256",
      sha256,
    });
    // And a connection pinned to it connects.
    expect(await connection(s.port, { hostKey: formatHostKey(offered) }).connect()).toEqual({
      state: "ready",
    });
  }
});

test("a host with several keys shows the pinned type's, and a connection pinned to it connects", async () => {
  const ecdsa = makeHostKey("ecdsa");
  const s = await server({ hostKey, moreHostKeys: [ecdsa] });
  const pinned = parseHostKey(opensshFingerprint(ecdsa));

  expect(await fetchHostKey({ name: NAME, host: HOST, port: s.port, timeoutMs: 5000 })).toEqual(
    parseHostKey(opensshFingerprint(hostKey)),
  );
  expect(
    await fetchHostKey({
      name: NAME,
      host: HOST,
      port: s.port,
      timeoutMs: 5000,
      type: "ecdsa-sha2-nistp256",
    }),
  ).toEqual(pinned);
  expect(await connection(s.port, { hostKey: opensshFingerprint(ecdsa) }).connect()).toEqual({
    state: "ready",
  });
});

test("a host offering only a key type Brownie doesn't support says so, not that it can't be reached", async () => {
  const s = await server({ hostKey: makeHostKey("ecdsa-p384") });

  await expect(
    fetchHostKey({ name: NAME, host: HOST, port: s.port, timeoutMs: 5000 }),
  ).rejects.toThrow(HOST_KEY_TYPE_UNSUPPORTED(NAME));
  expect(await connection(s.port).connect()).toEqual({
    state: "unreachable",
    reason: HOST_KEY_TYPE_UNSUPPORTED(NAME),
  });
});

test("fetchHostKey learns the offered key without authenticating", async () => {
  const s = await server();
  expect(await fetchHostKey({ name: NAME, host: HOST, port: s.port, timeoutMs: 5000 })).toEqual(
    parseHostKey(opensshFingerprint(hostKey)),
  );
  expect(s.connections).toBe(1);
  expect(s.authAttempts).toEqual([]);
});

test("fetchHostKey from a closed port rejects with the can't-reach message", async () => {
  const s = await server();
  await s.stopListening();
  await expect(
    fetchHostKey({ name: NAME, host: HOST, port: s.port, timeoutMs: 5000 }),
  ).rejects.toThrow(CANT_REACH(HOST, s.port));
});

test("a pin that isn't a type and a SHA256 fingerprint is refused", () => {
  expect(parseHostKey("ssh-ed25519 SHA256:abc")).toEqual({
    type: "ssh-ed25519",
    sha256: "SHA256:abc",
  });
  for (const bad of ["", "SHA256:abc", "ssh-ed25519 MD5:aa:bb", "ssh-ed25519 SHA256:", "x y z"])
    expect(parseHostKey(bad)).toBeUndefined();
});

test("docker over the connection lists containers, and a hijacked exec carries stdin and stdout", async () => {
  const dockerSock = path.join(scratch, "docker.sock");
  const fake = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://docker");
    const p = url.pathname.replace(/^\/v[\d.]+/, "");
    res.setHeader("Content-Type", "application/json");
    if (req.method === "GET" && p === "/containers/json") {
      const filters = JSON.parse(url.searchParams.get("filters") ?? "{}");
      return res.end(
        JSON.stringify([
          { Id: "c1", State: "running", Labels: { [filters.label?.[0] ?? "none"]: "yes" } },
        ]),
      );
    }
    if (req.method === "POST" && p === "/containers/c1/exec") {
      res.statusCode = 201;
      return res.end(JSON.stringify({ Id: "e1" }));
    }
    if (req.method === "GET" && p === "/exec/e1/json")
      return res.end(JSON.stringify({ ExitCode: 0, Running: false }));
    res.statusCode = 404;
    res.end(JSON.stringify({ message: `no ${req.method} ${p}` }));
  });
  // The exec's start is hijacked: the raw stream echoes what came in on stdin, framed as stdout.
  fake.on("upgrade", (req, socket) => {
    if (!/\/exec\/e1\/start$/.test(req.url ?? "")) return socket.destroy();
    socket.write(
      "HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.raw-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n",
    );
    const chunks: Buffer[] = [];
    socket.on("data", (d: Buffer) => chunks.push(d));
    socket.on("end", () => {
      const body = Buffer.from(`got:${Buffer.concat(chunks).toString("utf8")}`);
      const header = Buffer.alloc(8);
      header[0] = 1;
      header.writeUInt32BE(body.length, 4);
      socket.end(Buffer.concat([header, body]));
    });
  });
  await new Promise<void>((r) => fake.listen(dockerSock, () => r()));
  closers.push(() => new Promise<void>((r) => fake.close(() => r())));

  const s = await server({
    streamlocal: (p) => (p === "/var/run/docker.sock" ? net.connect(dockerSock) : undefined),
  });
  const c = connection(s.port);
  expect(c.docker()).toBeUndefined();
  await c.connect();
  const docker = c.docker();
  if (!docker) throw new Error("no docker");

  expect(await docker.listByLabel("io.brownie.server")).toEqual([
    { id: "c1", running: true, labels: { "io.brownie.server": "yes" } },
  ]);
  expect(await docker.execRun("c1", { cmd: ["cat"], user: "1000", stdin: "secret-in" })).toEqual({
    code: 0,
    stdout: "got:secret-in",
  });
  expect(s.forwards.every((f) => f === "unix:/var/run/docker.sock")).toBe(true);
});

test("connectTcp forwards to an address as the host sees it", async () => {
  const echo = net.createServer((sock) => sock.pipe(sock));
  await new Promise<void>((r) => echo.listen(0, HOST, () => r()));
  closers.push(() => new Promise<void>((r) => echo.close(() => r())));
  const echoPort = (echo.address() as net.AddressInfo).port;
  const s = await server({
    tcp: (host, port) =>
      host === "10.0.0.5" && port === 9410 ? net.connect(echoPort, HOST) : undefined,
  });
  const c = connection(s.port);
  await c.connect();

  const stream = await c.connectTcp("10.0.0.5", 9410);
  const reply = new Promise<string>((r) => stream.once("data", (d: Buffer) => r(d.toString())));
  stream.write("ping");
  expect(await reply).toBe("ping");
  stream.destroy();
  expect(s.forwards).toEqual(["tcp:10.0.0.5:9410"]);
  await expect(c.connectTcp("10.0.0.6", 1)).rejects.toThrow();
});

test("close doesn't wait for an attempt still connecting", async () => {
  // A host that accepts the TCP connection and never answers: the attempt would wait out its 15 s.
  const silent = net.createServer(() => {});
  await new Promise<void>((r) => silent.listen(0, HOST, () => r()));
  closers.push(() => {
    silent.close();
  });
  const c = connection((silent.address() as net.AddressInfo).port, { readyTimeoutMs: 15_000 });
  const attempt = c.connect();

  const closed = await Promise.race([
    c.close().then(() => "closed"),
    new Promise((r) => setTimeout(() => r("still waiting"), 3_000)),
  ]);

  expect(closed).toBe("closed");
  expect((await attempt).state).toBe("unreachable");
});

test("close ends the connection and stops reconnecting", async () => {
  const s = await server();
  const timers = fakeTimers();
  const c = connection(s.port, { timers });
  await c.connect();
  await c.close();

  await expect(c.run(["true"])).rejects.toThrow();
  expect(timers.pending).toBeUndefined();
  expect(c.docker()).toBeUndefined();
});

/** The server's sid6: its tunnel sockets are in its own folder of the user's run folder. */
const SID6 = "abc123";
/** A remote path under this server's run folder (the fake host's home is the scratch folder). */
const remoteRun = (name: string, sid6 = SID6) => path.join(scratch, ".brownie", "run", sid6, name);

const listenOn = (srv: net.Server, socketPath: string) =>
  new Promise<void>((r) => srv.listen(socketPath, () => r()));

/**
 * The server's own ends of the tunnel, on this machine: an HTTP agent listener and a drive that echoes, each on a unix
 * socket. `driveConnections` is every connection the drive has open.
 */
async function localEnds() {
  const agentPath = path.join(scratch, "local-agent.sock");
  const drivePath = path.join(scratch, "local-drive.sock");
  const agent = http.createServer((req, res) => res.end(`agent:${req.url}`));
  const driveConnections = new Set<net.Socket>();
  const drive = net.createServer((sock) => {
    driveConnections.add(sock);
    sock.on("close", () => driveConnections.delete(sock));
    sock.pipe(sock);
  });
  await listenOn(agent, agentPath);
  await listenOn(drive, drivePath);
  closers.push(
    () =>
      new Promise<void>((r) => {
        agent.closeAllConnections();
        agent.close(() => r());
      }),
    () =>
      new Promise<void>((r) => {
        for (const sock of driveConnections) sock.destroy();
        drive.close(() => r());
      }),
  );
  const tunnel: SshTunnelTargets = {
    agent: () => ({ kind: "unix", path: agentPath }),
    drive: () => ({ kind: "unix", path: drivePath }),
  };
  return { tunnel, driveConnections };
}

/** A GET through a unix socket, as an agent's request through the relay would arrive. */
const get = (socketPath: string, p: string) =>
  new Promise<string>((resolve, reject) => {
    http
      .get({ socketPath, path: p, agent: false }, (res) => {
        let body = "";
        res.on("data", (d: Buffer) => {
          body += d.toString();
        });
        res.on("end", () => resolve(body));
      })
      .on("error", reject);
  });

/** One line sent through a unix socket and what comes back. */
const echo = (socketPath: string, msg: string) =>
  new Promise<string>((resolve, reject) => {
    const sock = net.connect(socketPath);
    sock.on("error", reject);
    sock.once("data", (d: Buffer) => {
      resolve(d.toString());
      sock.destroy();
    });
    sock.write(msg);
  });

test("a connection over the reverse socket reaches the agent listener", async () => {
  const s = await server();
  const { tunnel } = await localEnds();
  const c = connection(s.port, { tunnel });

  expect(() => c.serverEndpoint()).toThrow();
  expect(await c.connect()).toEqual({ state: "ready" });

  expect(c.serverEndpoint()).toEqual({ kind: "unix", path: remoteRun("agent.sock") });
  expect(c.driveSocketPath()).toBe(remoteRun("drive.sock"));
  expect(c.homeDir()).toBe(scratch);
  expect(c.remoteIds()).toEqual({ uid: process.getuid?.(), gid: process.getgid?.() });
  expect(c.tunnelState()).toEqual({ ok: true });
  expect(s.reverseForwards).toEqual([remoteRun("agent.sock"), remoteRun("drive.sock")]);
  // What the relay does on the host: it opens the socket, and the server's listener answers.
  expect(await get(remoteRun("agent.sock"), "/api/status")).toBe("agent:/api/status");
  expect(await echo(remoteRun("drive.sock"), "ping")).toBe("ping");
});

test("a typed address forwards the drive alone, and is the server endpoint", async () => {
  const s = await server();
  const { tunnel } = await localEnds();
  const c = connection(s.port, {
    tunnel,
    serverAddress: { mode: "typed", url: "https://brownie.example.com" },
  });
  const plain = connection(s.port, {
    tunnel,
    serverAddress: { mode: "typed", url: "http://10.0.0.9:8080/" },
  });

  expect(await c.connect()).toEqual({ state: "ready" });
  expect(await plain.connect()).toEqual({ state: "ready" });

  expect(c.serverEndpoint()).toMatchObject({ kind: "tcp", host: "brownie.example.com", port: 443 });
  expect(plain.serverEndpoint()).toMatchObject({ kind: "tcp", host: "10.0.0.9", port: 8080 });
  // The drive has no public address: it goes through the tunnel whatever the server address.
  expect(s.reverseForwards).toEqual([remoteRun("drive.sock"), remoteRun("drive.sock")]);
  expect(c.tunnelState()).toEqual({ ok: true });
  expect(await echo(remoteRun("drive.sock"), "ping")).toBe("ping");
});

test("a server that refuses streamlocal forwarding leaves the connection ready and reports the tunnel failure", async () => {
  const s = await server({ streamLocalForwarding: "refuse" });
  const { tunnel } = await localEnds();
  const c = connection(s.port, { tunnel });

  expect(await c.connect()).toEqual({ state: "ready" });

  const state = c.tunnelState();
  expect(state.ok).toBe(false);
  expect(state.ok ? "" : state.reason).toContain(remoteRun("agent.sock"));
  // Docker over direct-streamlocal may still work: the connection serves its runs.
  expect((await c.run(["echo", "still"])).stdout).toBe("still\n");
  expect(() => c.serverEndpoint()).toThrow();
});

/** A GET to a TCP address on the host, as an SSH Host agent's request to its `BROWNIE_URL` would go. */
const getTcp = (port: number, p: string) =>
  new Promise<string>((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port, path: p, agent: false }, (res) => {
        let body = "";
        res.on("data", (d: Buffer) => {
          body += d.toString();
        });
        res.on("end", () => resolve(body));
      })
      .on("error", reject);
  });

/** One line sent to a TCP address on the host and what comes back. */
const echoTcp = (port: number, msg: string) =>
  new Promise<string>((resolve, reject) => {
    const sock = net.connect(port, "127.0.0.1");
    sock.on("error", reject);
    sock.once("data", (d: Buffer) => {
      resolve(d.toString());
      sock.destroy();
    });
    sock.write(msg);
  });

test("an SSH Host's loopback forwards are bound on the host's loopback and reach the agent listener and the drive", async () => {
  const s = await server();
  const { tunnel } = await localEnds();
  const c = connection(s.port, { loopback: tunnel });

  expect(await c.connect()).toEqual({ state: "ready" });

  const endpoint = c.serverEndpoint();
  if (endpoint.kind !== "tcp") throw new Error("not a TCP endpoint");
  expect(endpoint.host).toBe("127.0.0.1");
  const drive = new URL(c.driveLoopbackUrl());
  expect(drive.hostname).toBe("127.0.0.1");
  // Both bound on loopback only, at the ports the host picked; no socket forward is asked for.
  expect(s.tcpForwards).toEqual([`127.0.0.1:${endpoint.port}`, `127.0.0.1:${drive.port}`]);
  expect(s.reverseForwards).toEqual([]);
  expect(c.tunnelState()).toEqual({ ok: true });
  // What an agent on the host does: its requests reach the server's listener, its mount the drive.
  expect(await getTcp(endpoint.port, "/api/status")).toBe("agent:/api/status");
  expect(await echoTcp(Number(drive.port), "ping")).toBe("ping");
  // The session's own env, read at connect, is where an SSH Host's base env comes from.
  expect(c.sessionEnv().HOME).toBe(scratch);
  expect(c.homeDir()).toBe(scratch);
});

test("a typed https address reaches an SSH Host agent as https with its path", async () => {
  const s = await server();
  const { tunnel } = await localEnds();
  const c = connection(s.port, {
    loopback: tunnel,
    serverAddress: { mode: "typed", url: "https://brownie.example.com/x/" },
  });

  expect(await c.connect()).toEqual({ state: "ready" });

  expect(listenerUrlOf(c.serverEndpoint())).toBe("https://brownie.example.com/x");
});

test("the tunnel's loopback forward stays http://127.0.0.1:<port>", async () => {
  const s = await server();
  const { tunnel } = await localEnds();
  const c = connection(s.port, { loopback: tunnel });

  expect(await c.connect()).toEqual({ state: "ready" });

  const endpoint = c.serverEndpoint();
  if (endpoint.kind !== "tcp") throw new Error("not a TCP endpoint");
  expect(listenerUrlOf(endpoint)).toBe(`http://127.0.0.1:${endpoint.port}`);
});

test("a server that refuses TCP forwarding leaves an SSH Host's connection ready and reports the failure", async () => {
  const s = await server({ tcpForwarding: "refuse" });
  const { tunnel } = await localEnds();
  const c = connection(s.port, { loopback: tunnel });

  expect(await c.connect()).toEqual({ state: "ready" });

  expect(c.tunnelState().ok).toBe(false);
  expect((await c.run(["echo", "still"])).stdout).toBe("still\n");
  expect(() => c.serverEndpoint()).toThrow();
  expect(() => c.driveLoopbackUrl()).toThrow();
});

test("the remote sockets are 0600 and are replaced, never followed, when a stale file is there", async () => {
  const run = path.join(scratch, ".brownie", "run");
  fs.mkdirSync(path.join(run, SID6), { recursive: true, mode: 0o755 });
  fs.chmodSync(path.join(run, SID6), 0o755);
  // A stale regular file where agent.sock goes, and a link where drive.sock goes to a file outside the folder.
  writeFileSync(remoteRun("agent.sock"), "stale");
  const outside = path.join(scratch, "outside.txt");
  writeFileSync(outside, "keep");
  fs.chmodSync(outside, 0o644);
  fs.symlinkSync(outside, remoteRun("drive.sock"));
  // A daemon that binds its sockets looser than sshd's default mask.
  const s = await server({ socketMode: 0o666 });
  const { tunnel } = await localEnds();
  const c = connection(s.port, { tunnel });

  expect(await c.connect()).toEqual({ state: "ready" });

  expect(c.tunnelState()).toEqual({ ok: true });
  for (const name of ["agent.sock", "drive.sock"]) {
    const st = fs.lstatSync(remoteRun(name));
    expect(st.isSocket()).toBe(true);
    expect(st.mode & 0o777).toBe(0o600);
    expect(st.uid).toBe(process.getuid?.());
  }
  expect(fs.statSync(run).mode & 0o777).toBe(0o700);
  expect(fs.statSync(path.join(run, SID6)).mode & 0o777).toBe(0o700);
  // The link was removed, not followed: the file it pointed at is as it was.
  expect(fs.readFileSync(outside, "utf8")).toBe("keep");
  expect(fs.lstatSync(outside).isFile()).toBe(true);
  expect(fs.statSync(outside).mode & 0o777).toBe(0o644);
});

test("a run folder that is a link is never used for the tunnel", async () => {
  const elsewhere = path.join(scratch, "elsewhere");
  fs.mkdirSync(elsewhere);
  fs.mkdirSync(path.join(scratch, ".brownie"));
  fs.symlinkSync(elsewhere, path.join(scratch, ".brownie", "run"));
  const s = await server();
  const { tunnel } = await localEnds();
  const c = connection(s.port, { tunnel });

  expect(await c.connect()).toEqual({ state: "ready" });

  expect(c.tunnelState().ok).toBe(false);
  expect(s.reverseForwards).toEqual([]);
  expect(fs.readdirSync(elsewhere)).toEqual([]);
});

test("a server's folder that is a link is never used for the tunnel", async () => {
  const elsewhere = path.join(scratch, "elsewhere");
  fs.mkdirSync(elsewhere);
  fs.mkdirSync(path.join(scratch, ".brownie", "run"), { recursive: true });
  fs.symlinkSync(elsewhere, path.join(scratch, ".brownie", "run", SID6));
  const s = await server();
  const { tunnel } = await localEnds();
  const c = connection(s.port, { tunnel });

  expect(await c.connect()).toEqual({ state: "ready" });

  expect(c.tunnelState().ok).toBe(false);
  expect(s.reverseForwards).toEqual([]);
  expect(fs.readdirSync(elsewhere)).toEqual([]);
});

test("two servers on one SSH account keep each other's sockets", async () => {
  const s = await server();
  const { tunnel } = await localEnds();
  const one = connection(s.port, { tunnel });
  const other = connection(s.port, { tunnel, serverSid6: "def456" });

  expect(await one.connect()).toEqual({ state: "ready" });
  expect(await other.connect()).toEqual({ state: "ready" });

  expect(one.serverEndpoint()).toEqual({ kind: "unix", path: remoteRun("agent.sock") });
  expect(other.serverEndpoint()).toEqual({
    kind: "unix",
    path: remoteRun("agent.sock", "def456"),
  });
  // The second server's connect left the first one's sockets as they were.
  expect(await get(remoteRun("agent.sock"), "/one")).toBe("agent:/one");
  expect(await echo(remoteRun("drive.sock"), "one")).toBe("one");
});

test("a dropped tunnel is re-made on reconnect and the relay's sockets answer again", async () => {
  const s = await server();
  const timers = fakeTimers();
  const { tunnel, driveConnections } = await localEnds();
  const c = connection(s.port, { tunnel, timers });
  expect(await c.connect()).toEqual({ state: "ready" });
  const first = c.tunnelId();

  // A stream through the drive socket is open when the network goes.
  const held = net.connect(remoteRun("drive.sock"));
  held.on("error", () => {});
  const answered = new Promise<string>((r) => held.once("data", (d: Buffer) => r(d.toString())));
  held.write("held");
  expect(await answered).toBe("held");
  expect(driveConnections.size).toBe(1);

  await s.stopListening();
  s.drop();
  await vi.waitFor(() => expect(c.state.state).toBe("unreachable"));
  // The server's end of every piped stream is closed with it.
  await vi.waitFor(() => expect(driveConnections.size).toBe(0));
  expect(() => c.serverEndpoint()).toThrow();

  await s.listenAgain();
  timers.fire();
  await vi.waitFor(() => expect(c.state).toEqual({ state: "ready" }));

  expect(s.reverseForwards).toEqual([
    remoteRun("agent.sock"),
    remoteRun("drive.sock"),
    remoteRun("agent.sock"),
    remoteRun("drive.sock"),
  ]);
  // A new tunnel, so a relay bound to the old socket files is made again.
  expect(c.tunnelId()).not.toBe(first);
  expect(await get(remoteRun("agent.sock"), "/again")).toBe("agent:/again");
  expect(await echo(remoteRun("drive.sock"), "again")).toBe("again");
});

test("close ends the tunnel's streams", async () => {
  const s = await server();
  const { tunnel, driveConnections } = await localEnds();
  const c = connection(s.port, { tunnel });
  await c.connect();
  const held = net.connect(remoteRun("drive.sock"));
  held.on("error", () => {});
  const answered = new Promise<string>((r) => held.once("data", (d: Buffer) => r(d.toString())));
  held.write("held");
  expect(await answered).toBe("held");

  await c.close();

  await vi.waitFor(() => expect(driveConnections.size).toBe(0));
});

/**
 * Holds every exec whose script names `hold` open until `release` (as a slow command would), running the rest. Each
 * held command is recorded in arrival order.
 */
function holdExecs(s: FakeSshServer) {
  const real = s.exec;
  const held: { script: string; channel: ssh2.ServerChannel }[] = [];
  s.exec = (command, channel, script) => {
    if (!script.includes("hold")) return real(command, channel, script);
    held.push({ script, channel });
  };
  return {
    held,
    /** Ends the oldest held command with exit 0. */
    releaseOne() {
      const h = held.shift();
      h?.channel.exit(0);
      h?.channel.end();
    },
  };
}

/** A retry wait that records each wait and returns at once. */
function recordedWaits() {
  const waits: number[] = [];
  return { waits, wait: async (ms: number) => void waits.push(ms) };
}

test("exec sessions past the cap wait instead of failing", async () => {
  // The host refuses a fourth channel, as OpenSSH past MaxSessions does; the cap keeps the connection under it.
  const s = await server({ maxSessions: 3 });
  const hold = holdExecs(s);
  const c = connection(s.port, { maxSessions: 3 });
  await c.connect();

  const runs = [1, 2, 3, 4, 5].map((i) => c.run(["/bin/echo", `hold-${i}`]));
  await vi.waitFor(() => expect(hold.held).toHaveLength(3));
  expect(c.channelStats()).toMatchObject({ open: 3, queued: 2 });

  // Each closed channel lets a waiter in.
  hold.releaseOne();
  await vi.waitFor(() =>
    expect(hold.held.map((h) => h.script)).toContain("exec '/bin/echo' 'hold-4'"),
  );
  for (let i = 0; i < 4; i++) {
    await vi.waitFor(() => expect(hold.held.length).toBeGreaterThan(0));
    hold.releaseOne();
  }
  for (const r of runs) expect((await r).code).toBe(0);
  expect(s.refusedOpens).toBe(0);
  expect(s.peakChannels).toBe(3);
  expect(c.channelStats()).toMatchObject({ open: 0, peak: 3, queued: 0, peakQueued: 2 });
});

test("waiting opens are let in oldest first", async () => {
  const s = await server();
  const hold = holdExecs(s);
  const c = connection(s.port, { maxSessions: 3 });
  await c.connect();
  const first = [1, 2, 3].map((i) => c.run(["/bin/echo", `hold-${i}`]));
  await vi.waitFor(() => expect(hold.held).toHaveLength(3));
  const later = [4, 5, 6].map((i) => c.run(["/bin/echo", `hold-${i}`]));
  for (let i = 0; i < 6; i++) {
    await vi.waitFor(() => expect(hold.held.length).toBeGreaterThan(0));
    hold.releaseOne();
  }
  await Promise.all([...first, ...later]);
  expect(s.scripts.filter((x) => x.includes("hold")).map((x) => x.slice(-7))).toEqual(
    [1, 2, 3, 4, 5, 6].map((i) => `hold-${i}'`),
  );
});

test("a refused session is retried once", async () => {
  const s = await server();
  const retry = recordedWaits();
  const c = connection(s.port, { retryWait: retry.wait });
  await c.connect();

  s.refuseOpens(1);
  expect((await c.run(["echo", "hi"])).stdout).toBe("hi\n");
  expect(s.refusedOpens).toBe(1);
  expect(retry.waits).toEqual([250]);
});

test.each([
  {
    kind: "a TCP forward",
    open: async (c: SshConnection) => (await c.connectTcp("10.0.0.5", 9410)).destroy(),
  },
  {
    kind: "a Docker socket forward",
    open: async (c: SshConnection) => expect(await c.docker()?.listByLabel("x")).toEqual([]),
  },
])("a refused forward is retried once ($kind)", async ({ open }) => {
  const dockerSock = path.join(scratch, "docker.sock");
  const docker = http.createServer((_req, res) => res.end("[]"));
  await new Promise<void>((r) => docker.listen(dockerSock, () => r()));
  closers.push(() => new Promise<void>((r) => docker.close(() => r())));
  const echoServer = net.createServer((sock) => sock.pipe(sock));
  await new Promise<void>((r) => echoServer.listen(0, HOST, () => r()));
  closers.push(() => new Promise<void>((r) => echoServer.close(() => r())));
  const s = await server({
    streamlocal: (p) => (p === "/var/run/docker.sock" ? net.connect(dockerSock) : undefined),
    tcp: () => net.connect((echoServer.address() as net.AddressInfo).port, HOST),
  });
  const retry = recordedWaits();
  const c = connection(s.port, { retryWait: retry.wait });
  await c.connect();

  s.refuseOpens(1);
  await open(c);
  expect(s.refusedOpens).toBe(1);
  expect(retry.waits).toEqual([250]);
});

test("a session refused twice fails with the host's refusal", async () => {
  const s = await server();
  const retry = recordedWaits();
  const c = connection(s.port, { retryWait: retry.wait });
  await c.connect();

  s.refuseOpens(2);
  await expect(c.run(["echo", "hi"])).rejects.toThrow("open failed");
  expect(retry.waits).toEqual([250]);
  expect(c.channelStats()).toMatchObject({ open: 0, queued: 0 });
  // The slot went back: the next run goes through.
  expect((await c.run(["echo", "again"])).stdout).toBe("again\n");
});

test("a run's bound starts when it gets its channel: time waiting for one doesn't count", async () => {
  const s = await server();
  const hold = holdExecs(s);
  const c = connection(s.port, { maxSessions: 3 });
  await c.connect();
  const running = [1, 2, 3].map((i) => c.run(["/bin/echo", `hold-${i}`]));
  await vi.waitFor(() => expect(hold.held).toHaveLength(3));

  const marker = path.join(scratch, "ran");
  const waiting = c.run(["/usr/bin/touch", marker], { timeoutMs: 300 });
  // It waits well past its bound for a slot.
  await new Promise((r) => setTimeout(r, 600));
  expect(c.channelStats().queued).toBe(1);
  hold.releaseOne();

  expect(await waiting).toEqual({ code: 0, stdout: "", stderr: "" });
  expect(fs.existsSync(marker)).toBe(true);
  for (let i = 0; i < 2; i++) hold.releaseOne();
  await Promise.all(running);
});

test("a run that timed out before its channel opened never runs its command", async () => {
  const s = await server();
  // The host refuses the first open; the retry waits until the run has timed out.
  let retry!: () => void;
  const retried = new Promise<void>((r) => {
    retry = r;
  });
  const c = connection(s.port, { retryWait: () => retried });
  await c.connect();
  s.refuseOpens(1);

  const marker = path.join(scratch, "ran");
  const r = await c.run(["/usr/bin/touch", marker], { timeoutMs: 200 });
  expect(r).toMatchObject({ code: null, timedOut: true });
  retry();

  // The slot went back and nothing was run: the next run goes through, after any late exec would have.
  expect((await c.run(["echo", "after"])).stdout).toBe("after\n");
  expect(s.scripts.filter((x) => x.includes("touch"))).toEqual([]);
  expect(fs.existsSync(marker)).toBe(false);
  expect(c.channelStats()).toMatchObject({ open: 0, queued: 0 });
});

test("a channel the host refuses for another reason isn't retried", async () => {
  const s = await server();
  const retry = recordedWaits();
  const c = connection(s.port, { retryWait: retry.wait });
  await c.connect();
  await expect(c.connectTcp("10.0.0.6", 1)).rejects.toThrow();
  expect(retry.waits).toEqual([]);
});

test("a drop rejects every waiting open with the connection's error, and close does too", async () => {
  const s = await server();
  const hold = holdExecs(s);
  const c = connection(s.port, { maxSessions: 3 });
  await c.connect();
  const running = [1, 2, 3].map((i) => c.run(["/bin/echo", `hold-${i}`]));
  for (const r of running) r.catch(() => {});
  await vi.waitFor(() => expect(hold.held).toHaveLength(3));
  const waiting = [c.run(["echo", "waits"]), c.run(["echo", "waits too"])];
  await vi.waitFor(() => expect(c.channelStats().queued).toBe(2));

  await s.stopListening();
  s.drop();
  for (const w of waiting) await expect(w).rejects.toThrow(CANT_REACH(HOST, s.port));
  expect(c.channelStats()).toMatchObject({ open: 0, queued: 0 });

  // On a connection that is closed while opens wait.
  const s2 = await server();
  const hold2 = holdExecs(s2);
  const c2 = connection(s2.port, { maxSessions: 3 });
  await c2.connect();
  for (const i of [1, 2, 3]) c2.run(["/bin/echo", `hold-${i}`]).catch(() => {});
  await vi.waitFor(() => expect(hold2.held).toHaveLength(3));
  const waiting2 = c2.run(["echo", "waits"]);
  await vi.waitFor(() => expect(c2.channelStats().queued).toBe(1));
  const rejected = expect(waiting2).rejects.toThrow("The SSH connection was closed.");
  await c2.close();
  await rejected;
});

test("long-lived channels leave room for short runs", async () => {
  const s = await server({ maxSessions: 4 });
  // No extra connection may open: long sessions past the limit wait on this one.
  const c = connection(s.port, { maxSessions: 4, maxExtraConnections: 0 });
  await c.connect();

  // Two processes take the two slots long channels may hold.
  const procs = [1, 2].map(() =>
    c.spawn(["cat"], { env: { PATH: "/usr/bin:/bin" }, cwd: scratch }),
  );
  for (const p of procs) {
    await p.write("up");
    const out = p.stdout[Symbol.asyncIterator]();
    expect((await out.next()).value).toBe("up");
  }
  // A third process waits; runs still go through, two at a time.
  const third = c.spawn(["cat"], { env: { PATH: "/usr/bin:/bin" }, cwd: scratch });
  const thirdUp = third.write("up");
  await vi.waitFor(() => expect(c.channelStats().queued).toBe(1));
  const runs = await Promise.all([1, 2, 3].map((i) => c.run(["echo", `${i}`])));
  expect(runs.map((r) => r.stdout)).toEqual(["1\n", "2\n", "3\n"]);
  expect(c.channelStats().queued).toBe(1);

  // A process ends: the third one starts.
  (procs[0] as (typeof procs)[number]).endInput();
  await (procs[0] as (typeof procs)[number]).exit;
  await thirdUp;
  third.endInput();
  (procs[1] as (typeof procs)[number]).endInput();
  await Promise.all([third.exit, (procs[1] as (typeof procs)[number]).exit]);
  expect(s.refusedOpens).toBe(0);
});

test("the Docker socket pool keeps at most 4 channels across 10 calls at once", async () => {
  const dockerSock = path.join(scratch, "docker.sock");
  let open = 0;
  let peak = 0;
  const fake = http.createServer((_req, res) => {
    // Slow enough that the calls overlap.
    setTimeout(() => res.end("[]"), 30);
  });
  fake.on("connection", (sock) => {
    open++;
    peak = Math.max(peak, open);
    sock.on("close", () => open--);
  });
  await new Promise<void>((r) => fake.listen(dockerSock, () => r()));
  closers.push(
    () =>
      new Promise<void>((r) => {
        fake.closeAllConnections();
        fake.close(() => r());
      }),
  );
  const s = await server({
    streamlocal: (p) => (p === "/var/run/docker.sock" ? net.connect(dockerSock) : undefined),
  });
  const c = connection(s.port);
  await c.connect();
  const docker = c.docker();
  if (!docker) throw new Error("no docker");

  const all = await Promise.all(Array.from({ length: 10 }, () => docker.listByLabel("x")));
  expect(all).toEqual(Array.from({ length: 10 }, () => []));
  expect(peak).toBe(4);
  expect(s.peakChannels).toBe(4);
  // Two stay for the next calls; the rest close.
  await vi.waitFor(() => expect(c.channelStats().open).toBe(2));
});

test("the channel counters follow sessions, forwards and the tunnel's streams", async () => {
  const s = await server();
  const { tunnel } = await localEnds();
  const c = connection(s.port, { tunnel });
  await c.connect();
  c.resetChannelPeak();
  expect(c.channelStats()).toMatchObject({ open: 0, peak: 0, tunnel: 0 });

  expect(await echo(remoteRun("drive.sock"), "one")).toBe("one");
  await Promise.all([c.run(["echo", "a"]), c.run(["echo", "b"])]);
  await vi.waitFor(() => expect(c.channelStats()).toMatchObject({ open: 0, tunnel: 0 }));
  expect(c.channelStats()).toMatchObject({
    peak: 2,
    peakSessions: 2,
    peakTunnel: 1,
    queued: 0,
    peakQueued: 0,
  });
});

test("container waits take channels of their own, so the pool still answers while they wait", async () => {
  const dockerSock = path.join(scratch, "docker.sock");
  const waits: http.ServerResponse[] = [];
  const fake = http.createServer((req, res) => {
    if (/\/wait$/.test(new URL(req.url ?? "/", "http://docker").pathname)) {
      waits.push(res);
      return;
    }
    res.end("[]");
  });
  await new Promise<void>((r) => fake.listen(dockerSock, () => r()));
  closers.push(
    () =>
      new Promise<void>((r) => {
        fake.closeAllConnections();
        fake.close(() => r());
      }),
  );
  const s = await server({
    streamlocal: (p) => (p === "/var/run/docker.sock" ? net.connect(dockerSock) : undefined),
  });
  const c = connection(s.port, { maxSessions: 8 });
  await c.connect();
  const docker = c.docker();
  if (!docker) throw new Error("no docker");

  const waiting = [1, 2, 3, 4, 5].map((i) => docker.wait(`c${i}`, 10_000));
  await vi.waitFor(() => expect(waits).toHaveLength(5));
  expect(await docker.listByLabel("x")).toEqual([]);

  for (const res of waits) res.end(JSON.stringify({ StatusCode: 0 }));
  expect(await Promise.all(waiting)).toEqual(["exited", "exited", "exited", "exited", "exited"]);
  // Each wait's channel closes with its response; the call's pooled one stays.
  await vi.waitFor(() => expect(c.channelStats().open).toBe(1));
});

test("a hijacked exec's channel closes when the exec ends", async () => {
  const dockerSock = path.join(scratch, "docker.sock");
  let open = 0;
  const fake = http.createServer((req, res) => {
    const p = new URL(req.url ?? "/", "http://docker").pathname.replace(/^\/v[\d.]+/, "");
    res.setHeader("Content-Type", "application/json");
    if (req.method === "POST" && p === "/containers/c1/exec") {
      res.statusCode = 201;
      return res.end(JSON.stringify({ Id: "e1" }));
    }
    if (req.method === "GET" && p === "/exec/e1/json")
      return res.end(JSON.stringify({ ExitCode: 0, Running: false }));
    // A detached start: an empty answer no one reads.
    if (req.method === "POST" && p === "/exec/e1/start") return res.end();
    res.statusCode = 404;
    res.end("{}");
  });
  fake.on("connection", (sock) => {
    open++;
    sock.on("close", () => open--);
  });
  // A hijacked start whose process prints and ends at once (no stdin): Docker ends the stream, and waits for ours.
  fake.on("upgrade", (_req, socket) => {
    socket.write(
      "HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.raw-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n",
    );
    const body = Buffer.from("done");
    const header = Buffer.alloc(8);
    header[0] = 1;
    header.writeUInt32BE(body.length, 4);
    socket.allowHalfOpen = true;
    socket.end(Buffer.concat([header, body]));
  });
  await new Promise<void>((r) => fake.listen(dockerSock, () => r()));
  closers.push(
    () =>
      new Promise<void>((r) => {
        fake.closeAllConnections();
        fake.close(() => r());
      }),
  );
  const s = await server({
    streamlocal: (p) => (p === "/var/run/docker.sock" ? net.connect(dockerSock) : undefined),
  });
  const c = connection(s.port);
  await c.connect();
  const docker = c.docker();
  if (!docker) throw new Error("no docker");

  for (let i = 0; i < 10; i++) {
    expect(await docker.execRun("c1", { cmd: ["true"], user: "1000" })).toEqual({
      code: 0,
      stdout: "done",
    });
    await docker.execDetached("c1", { cmd: ["sleep", "1"], user: "1000" });
  }
  // Only the pool's idle channels stay.
  await vi.waitFor(() => expect(c.channelStats().open).toBeLessThanOrEqual(2));
  await vi.waitFor(() => expect(open).toBeLessThanOrEqual(2));
  await vi.waitFor(() => expect(s.openChannels).toBeLessThanOrEqual(2));
  // Twenty execs through the fake host's proxied channels take about 6 s.
}, 15_000);

test("a hijacked exec's channel closes when the exec is aborted", async () => {
  const dockerSock = path.join(scratch, "docker.sock");
  const fake = http.createServer((req, res) => {
    const p = new URL(req.url ?? "/", "http://docker").pathname.replace(/^\/v[\d.]+/, "");
    res.setHeader("Content-Type", "application/json");
    if (req.method === "POST" && p === "/containers/c1/exec") {
      res.statusCode = 201;
      return res.end(JSON.stringify({ Id: "e1" }));
    }
    if (req.method === "GET" && p === "/exec/e1/json")
      return res.end(JSON.stringify({ ExitCode: 137, Running: false }));
    res.statusCode = 404;
    res.end("{}");
  });
  // A hijacked start whose process keeps running: the stream stays open until our side ends it.
  const upgraded: Duplex[] = [];
  fake.on("upgrade", (_req, socket) => {
    upgraded.push(socket);
    socket.write(
      "HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.raw-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n",
    );
  });
  await new Promise<void>((r) => fake.listen(dockerSock, () => r()));
  closers.push(
    () =>
      new Promise<void>((r) => {
        for (const u of upgraded) u.destroy();
        fake.closeAllConnections();
        fake.close(() => r());
      }),
  );
  const s = await server({
    streamlocal: (p) => (p === "/var/run/docker.sock" ? net.connect(dockerSock) : undefined),
  });
  const c = connection(s.port);
  await c.connect();
  const docker = c.docker();
  if (!docker) throw new Error("no docker");

  const stream = await docker.execStream("c1", {
    cmd: ["sleep", "100"],
    user: "1000",
    workdir: "/",
    env: [],
  });
  await vi.waitFor(() => expect(c.channelStats().open).toBeGreaterThanOrEqual(1));
  const busy = c.channelStats().open;

  // The abort: this end destroys the stream; the channel must not stay open holding its slot.
  stream.stdin.destroy();
  await stream.exit;
  await vi.waitFor(() => expect(c.channelStats().open).toBeLessThan(busy));
  await vi.waitFor(() => expect(s.openChannels).toBeLessThanOrEqual(2));
});

test("forwarded streams aren't held by the session cap", async () => {
  // The cap is at its smallest (3) and filled with held sessions (OpenSSH's MaxSessions doesn't count forwards): a
  // Docker API call and TCP forwards still go through.
  const dockerSock = path.join(scratch, "docker.sock");
  const docker = http.createServer((_req, res) => res.end("[]"));
  await new Promise<void>((r) => docker.listen(dockerSock, () => r()));
  closers.push(() => new Promise<void>((r) => docker.close(() => r())));
  const echoServer = net.createServer((sock) => sock.pipe(sock));
  await new Promise<void>((r) => echoServer.listen(0, HOST, () => r()));
  closers.push(() => new Promise<void>((r) => echoServer.close(() => r())));
  const s = await server({
    maxSessions: 3,
    streamlocal: (p) => (p === "/var/run/docker.sock" ? net.connect(dockerSock) : undefined),
    tcp: () => net.connect((echoServer.address() as net.AddressInfo).port, HOST),
  });
  const hold = holdExecs(s);
  const c = connection(s.port, { maxSessions: 3 });
  await c.connect();
  const runs = [1, 2, 3].map((i) => c.run(["/bin/echo", `hold-${i}`]));
  await vi.waitFor(() => expect(hold.held).toHaveLength(3));

  expect(await c.docker()?.listByLabel("x")).toEqual([]);
  const streams = await Promise.all([1, 2, 3].map(() => c.connectTcp("10.0.0.5", 9410)));
  expect(c.channelStats()).toMatchObject({ sessions: 3, queued: 0 });
  expect(c.channelStats().open).toBeGreaterThanOrEqual(6);
  expect(s.refusedOpens).toBe(0);
  for (const st of streams) st.destroy();
  for (let i = 0; i < 3; i++) hold.releaseOne();
  await Promise.all(runs);
});

/** Spawns `cat` and waits until it answers: its long session is open. */
async function catUp(c: SshConnection) {
  const p = c.spawn(["cat"], { env: { PATH: "/usr/bin:/bin" }, cwd: scratch });
  const out = p.stdout[Symbol.asyncIterator]();
  await p.write("up");
  expect((await out.next()).value).toBe("up");
  return { p, out };
}

test("a long session past the long limit opens a second connection instead of waiting", async () => {
  // A cap of 3 lets one long session in per connection.
  const s = await server({ maxSessions: 3 });
  const c = connection(s.port, { maxSessions: 3 });
  await c.connect();

  const first = await catUp(c);
  const second = await catUp(c);

  expect(s.connections).toBe(2);
  expect(c.channelStats()).toMatchObject({
    connections: 2,
    queued: 0,
    perConnection: [{ sessions: 1 }, { sessions: 1 }],
  });
  // Short runs stay on the first connection, in the slots kept for them.
  expect((await c.run(["echo", "hi"])).stdout).toBe("hi\n");
  expect(s.connections).toBe(2);
  expect(s.refusedOpens).toBe(0);
  first.p.endInput();
  second.p.endInput();
  await Promise.all([first.p.exit, second.p.exit]);
});

test("an extra connection with no sessions closes after its idle time", async () => {
  const s = await server({ maxSessions: 3 });
  const timers = fakeTimers();
  const c = connection(s.port, { maxSessions: 3, timers });
  await c.connect();
  const first = await catUp(c);
  const second = await catUp(c);

  second.p.endInput();
  await second.p.exit;
  await vi.waitFor(() => expect(timers.delays).toEqual([EXTRA_IDLE_MS]));
  expect(c.channelStats().connections).toBe(2);

  timers.fire();
  await vi.waitFor(() => expect(s.openConnections).toBe(1));
  expect(c.channelStats().connections).toBe(1);
  await first.p.write("still");
  expect((await first.out.next()).value).toBe("still");
  first.p.endInput();
  await first.p.exit;
});

test("an extra connection whose idle time is up is closed, and no session picks it meanwhile", async () => {
  const s = await server({ maxSessions: 3 });
  const timers = fakeTimers();
  const c = connection(s.port, { maxSessions: 3, timers });
  await c.connect();
  const first = await catUp(c);
  const second = await catUp(c);
  second.p.endInput();
  await second.p.exit;
  await vi.waitFor(() => expect(timers.delays).toEqual([EXTRA_IDLE_MS]));

  timers.fire();

  // Closing from the moment its time is up, before the host has seen it off.
  expect(c.channelStats().connections).toBe(1);
  const third = await catUp(c);
  expect(s.connections).toBe(3);
  for (const x of [first, third]) x.p.endInput();
  await Promise.all([first.p.exit, third.p.exit]);
});

test("an extra connection is taken by the session that opened it, even when the first one freed a slot meanwhile", async () => {
  const s = await server({ maxSessions: 3 });
  const timers = fakeTimers();
  const c = connection(s.port, { maxSessions: 3, timers });
  await c.connect();
  const first = await catUp(c);
  // The first connection is full: the second session opens an extra one, slow to be ready.
  const release = s.holdAuth();
  const attempts = s.authAttempts.length;
  const second = c.spawn(["cat"], { env: { PATH: "/usr/bin:/bin" }, cwd: scratch });
  await vi.waitFor(() => expect(s.authAttempts.length).toBeGreaterThan(attempts));
  // Meanwhile the first one's session ends: a slot there is free when the extra one is ready.
  first.p.endInput();
  await first.p.exit;

  release();
  const out = second.stdout[Symbol.asyncIterator]();
  await second.write("up");
  expect((await out.next()).value).toBe("up");
  expect(c.channelStats().perConnection.map((g) => g.sessions)).toEqual([0, 1]);

  // So it is never left open with nothing to close it: its idle time runs once its session ends.
  second.endInput();
  await second.exit;
  await vi.waitFor(() => expect(timers.delays).toEqual([EXTRA_IDLE_MS]));
  timers.fire();
  await vi.waitFor(() => expect(s.openConnections).toBe(1));
});

test("an extra connection checks the pinned host key", async () => {
  const s = await server({ maxSessions: 3 });
  const timers = fakeTimers();
  const c = connection(s.port, { maxSessions: 3, timers });
  await c.connect();
  const first = await catUp(c);

  // Another host now answers at the address with another key; the first connection stays up.
  await s.stopListening();
  const other = await server({ hostKey: makeHostKey("ed25519"), port: s.port });
  const second = c.spawn(["cat"], { env: { PATH: "/usr/bin:/bin" }, cwd: scratch });

  expect(await second.exit).toEqual({
    code: null,
    signal: null,
    spawnError: { message: HOST_KEY_CHANGED(NAME) },
  });
  expect(other.connections).toBe(1);
  // Nothing was sent to it, and its key is neither shown nor taken for the pin.
  expect(other.authAttempts).toEqual([]);
  expect(c.offeredHostKey).toBeUndefined();
  expect(c.state).toEqual({ state: "ready" });
  expect(c.channelStats().connections).toBe(1);
  expect(timers.delays).toEqual([]);
  await first.p.write("still");
  expect((await first.out.next()).value).toBe("still");
  expect((await c.run(["echo", "ok"])).stdout).toBe("ok\n");
  first.p.endInput();
  await first.p.exit;
});

test("a dropped extra connection ends its own sessions only, and isn't retried", async () => {
  const s = await server({ maxSessions: 3 });
  const timers = fakeTimers();
  const c = connection(s.port, { maxSessions: 3, timers });
  const states: string[] = [];
  c.onState((st) => states.push(st.state));
  await c.connect();
  const first = await catUp(c);
  const second = await catUp(c);

  s.dropConnection(2);

  expect(await second.p.exit).toEqual({ code: null, signal: null });
  await vi.waitFor(() => expect(c.channelStats().connections).toBe(1));
  expect(states).toEqual(["ready"]);
  expect(c.state).toEqual({ state: "ready" });
  await first.p.write("still");
  expect((await first.out.next()).value).toBe("still");
  expect((await c.run(["echo", "ok"])).stdout).toBe("ok\n");
  expect(timers.delays).toEqual([]);
  expect(s.connections).toBe(2);
  first.p.endInput();
  await first.p.exit;
});

test("a dropped first connection ends the sessions on the extra connections too", async () => {
  const s = await server({ maxSessions: 3 });
  const timers = fakeTimers();
  const c = connection(s.port, { maxSessions: 3, timers });
  await c.connect();
  const first = await catUp(c);
  const second = await catUp(c);
  expect(c.channelStats().connections).toBe(2);

  s.dropConnection(1);

  // Both sessions end as a drop ends them, the extra connection's with the first's.
  expect(await first.p.exit).toEqual({ code: null, signal: null });
  expect(await second.p.exit).toEqual({ code: null, signal: null });
  await vi.waitFor(() => expect(s.openConnections).toBe(0));
  expect(c.channelStats().connections).toBe(1);
  expect(c.state.state).toBe("unreachable");
});
