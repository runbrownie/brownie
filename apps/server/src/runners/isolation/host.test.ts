import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { AgentStartError } from "../../agents/errors.ts";
import { EventStore } from "../../agents/event-store.ts";
import { insertAgent } from "../../agents/testing/rows.ts";
import { thisMachineBrowser } from "../../browser/testing/storage.ts";
import { FUSE_ALLOW_OTHER, hostMountPoint, MOUNT_FAILED } from "../../drive/mount-config.ts";
import { FakeDockerClient } from "../../runtime/docker/testing/fake-docker.ts";
import { ProcessJournal } from "../../runtime/local/journal.ts";
import { psListing } from "../../runtime/local/testing/ps.ts";
import { WorkspaceHosts } from "../../runtime/workspace-host.ts";
import { createTestDb } from "../../test/helpers.ts";
import { principalSql } from "../../test/principals.ts";
import { MINDMOUNT_DOCS_URL } from "../checks.ts";
import { ThisMachineConnection } from "../connection/this-machine.ts";
import { FakeConnection } from "../testing/fake-runner.ts";
import type { Workload, WorkloadSpec } from "../types.ts";
import { HostIsolation } from "./host.ts";
import { TOKEN_ROTATE_MS } from "./host-shared.ts";

/** A drive for a Host that never mounts in its test (a stop, the base env). */
const NO_MOUNT = {
  url: "http://127.0.0.1:7070",
  tokens: { workload: () => "tok" },
  mindmountBin: "/nonexistent/mindmount",
};

let t: Awaited<ReturnType<typeof createTestDb>>;
let store: EventStore;
beforeAll(async () => {
  t = await createTestDb();
  store = new EventStore(t.db);
  await t.sql.unsafe(principalSql("u1", "human", "or"));
  await t.sql`insert into users (id, name, email) values ('u1', 'Or', 'or@x.io')`;
});
afterAll(() => t.close());

test("a Host stop reaps the journaled processes whose start time still matches", async () => {
  await insertAgent(t.sql, { id: "agent-host", handle: "hoster" });
  const ref = await store.refOfAgent("agent-host");
  // 7000 is the harness, still running as journaled; 7001 still matches; 7002's pid was reused by a stranger.
  const alive = new Map<number, string>([
    [7000, "Wed Nov 19 10:00:00 2026"],
    [7001, "Wed Nov 19 10:00:01 2026"],
    [7002, "Thu Nov 20 09:00:00 2026"],
  ]);
  await store.setRuntimeJournal("agent-host", {
    proc: { pid: 7000, start: "Wed Nov 19 10:00:00 2026" },
    descendants: [
      { pid: 7001, start: "Wed  Nov 19 10:00:01 2026" },
      { pid: 7002, start: "Wed Nov 19 10:00:02 2026" },
    ],
    tasks: [],
    crons: [],
    takenAt: new Date().toISOString(),
  });
  // `ps -A` runs over the Connection: it lists what `alive` holds.
  const connection = new FakeConnection({
    onRun: () => ({ code: 0, stdout: psListing(alive), stderr: "" }),
  });
  const kills: [number, string][] = [];
  const journal = new ProcessJournal({
    connection,
    kill: (pid, sig) => {
      if (!alive.has(pid)) throw new Error("ESRCH");
      kills.push([pid, sig]);
      if (sig === "SIGKILL" || pid === 7000) alive.delete(pid); // the harness leaves on TERM; 7001 ignores it
    },
    sleep: async () => {},
  });
  const host = new HostIsolation({
    connection,
    store,
    bwnDir: "/nonexistent/bin",
    drive: NO_MOUNT,
    journal,
  });

  expect(await host.stop({ ownerId: "agent-host", ownerRef: ref }, "agent-host")).toEqual({
    killedProcesses: 2,
  });
  expect(kills).toEqual([
    [7000, "SIGTERM"],
    [7001, "SIGTERM"],
    [7001, "SIGKILL"],
  ]);
  // An empty journal reaps nothing.
  await store.setRuntimeJournal("agent-host", null);
  expect(await host.stop({ ownerId: "agent-host", ownerRef: ref }, "agent-host")).toBeUndefined();
});

test("a Host stop fails, signalling nothing, when this machine's processes can't be listed", async () => {
  await insertAgent(t.sql, { id: "agent-nops", handle: "nopser" });
  await store.setRuntimeJournal("agent-nops", {
    proc: { pid: 7000, start: "Wed Nov 19 10:00:00 2026" },
    descendants: [],
    tasks: [],
    crons: [],
    takenAt: new Date().toISOString(),
  });
  const connection = new FakeConnection({
    onRun: () => ({ code: 1, stdout: "", stderr: "fork: Resource temporarily unavailable" }),
  });
  const kills: number[] = [];
  const host = new HostIsolation({
    connection,
    store,
    bwnDir: "/nonexistent/bin",
    drive: NO_MOUNT,
    journal: new ProcessJournal({ connection, kill: (pid) => kills.push(pid) }),
  });
  const ownerRef = await store.refOfAgent("agent-nops");

  await expect(host.stop({ ownerId: "agent-nops", ownerRef }, "agent-nops")).rejects.toThrow(
    "couldn't check",
  );
  expect(kills).toEqual([]);
});

test("a local snapshot of a process with no pid takes nothing, and asks no journal", async () => {
  const asked: number[] = [];
  const host = new HostIsolation({
    connection: new FakeConnection(),
    store: { agentByIdSystem: async () => undefined, listAgents: async () => [] },
    bwnDir: "/nonexistent/bin",
    drive: NO_MOUNT,
    journal: {
      snapshot: async (pid) => {
        asked.push(pid);
        throw new Error(`process ${pid} is not running`);
      },
      reap: async () => 0,
    },
  });

  expect(await host.snapshot?.(undefined)).toBeUndefined();
  expect(asked).toEqual([]);
});

test.each([
  ["This machine's Host has today's browser", "this_machine", true],
  ["an SSH Host has no browser", "ssh", false],
] as const)("%s", (_, kind, has) => {
  const connection = Object.assign(new FakeConnection(), { kind });
  const browser = thisMachineBrowser(new FakeDockerClient());
  const host = new HostIsolation({
    connection,
    store: { agentByIdSystem: async () => undefined, listAgents: async () => [] },
    bwnDir: "/nonexistent/bin",
    drive: NO_MOUNT,
    browser,
  });
  expect(host.capabilities.browser).toBe(has);
  expect(host.browser).toBe(has ? browser : undefined);
  expect(host.browserSupport !== undefined).toBe(has);
});

test.each([
  [
    "a server running as root has none, and its Docker isn't asked",
    0,
    false,
    { ok: false, reason: "root" },
    [],
  ],
  ["a rootless Docker has none", 1000, true, { ok: false, reason: "rootless" }, ["info"]],
  ["otherwise it is supported", 1000, false, { ok: true }, ["info"]],
] as const)(
  "This machine's Host browser support: %s",
  async (_, serverUid, rootless, expected, ops) => {
    const docker = new FakeDockerClient();
    docker.rootless = rootless;
    const host = new HostIsolation({
      connection: new FakeConnection(),
      store: { agentByIdSystem: async () => undefined, listAgents: async () => [] },
      bwnDir: "/nonexistent/bin",
      drive: NO_MOUNT,
      browser: thisMachineBrowser(docker, undefined, serverUid),
    });
    expect(await host.browserSupport?.()).toEqual(expected);
    expect(docker.ops()).toEqual(ops);
  },
);

test("a Host stop names the database when the journal can't be read, and signals nothing", async () => {
  const kills: number[] = [];
  const host = new HostIsolation({
    connection: new FakeConnection(),
    store: {
      agentByIdSystem: async () => {
        throw new Error("db down");
      },
      listAgents: async () => [],
    },
    bwnDir: "/nonexistent/bin",
    drive: NO_MOUNT,
    journal: new ProcessJournal({ kill: (pid) => kills.push(pid), sleep: async () => {} }),
  });
  await expect(host.stop({ ownerId: "a", ownerRef: "r" }, "a")).rejects.toThrow(
    "Reading the runtime journal from the database failed; nothing was reaped",
  );
  expect(kills).toEqual([]);
});

test("a Host base env is the server's allowlisted names only, with the bwn folder first on PATH", () => {
  const host = new HostIsolation({
    connection: new FakeConnection(),
    store,
    bwnDir: "/bh/bin",
    drive: NO_MOUNT,
    serverEnv: {
      PATH: "/usr/bin",
      HOME: "/home/u",
      LANG: "en_US.UTF-8",
      DATABASE_URL: "postgres://server-only",
      BROWNIE_SECRET_KEY: "s".repeat(40),
      SSH_AUTH_SOCK: "/tmp/ssh",
      ANTHROPIC_API_KEY: "server-own",
      CLAUDE_CODE_OAUTH_TOKEN: "server-own",
      RANDOM_NEW_VAR: "x",
    },
  });
  expect(host.baseEnv()).toEqual({
    PATH: "/bh/bin:/usr/bin",
    HOME: "/home/u",
    LANG: "en_US.UTF-8",
  });
  // With no PATH of the server's own, PATH is the bwn folder alone.
  const bare = new HostIsolation({
    connection: new FakeConnection(),
    store,
    bwnDir: "/bh/bin",
    drive: NO_MOUNT,
    serverEnv: {},
  });
  expect(bare.baseEnv()).toEqual({ PATH: "/bh/bin" });
});

test("a command run as a Host agent gets the agent's environment, none of the server's own", async () => {
  vi.stubEnv("BWN_SERVER_ONLY", "server-secret");
  try {
    const host = new HostIsolation({
      connection: new ThisMachineConnection({ docker: {} as never, agentPort: () => 0 }),
      store,
      bwnDir: "/bh/bin",
      drive: NO_MOUNT,
      serverEnv: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", DATABASE_URL: "postgres://server-only" },
    });
    const r = await host.runAsAgent(
      { home: "/home/agent" } as Workload,
      ["/bin/sh", "-c", 'echo "$BWN_SERVER_ONLY|$DATABASE_URL|$PATH|$HOME|$LANG|$BROWNIE_URL"'],
      { env: { BROWNIE_URL: "http://brownie:7000" }, timeoutMs: 5000 },
    );
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe("||/bh/bin:/usr/bin:/bin|/home/agent|C.UTF-8|http://brownie:7000");
  } finally {
    vi.unstubAllEnvs();
  }
});

// The drive mount: `BROWNIE_MINDMOUNT_BIN` is a fake script that does what the real one does at the edges.
const scratch = mkdtempSync(path.join(tmpdir(), "host-mount-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let n = 0;
const pidAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const started: { host: HostIsolation; hosts: WorkspaceHosts }[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const { host, hosts } of started.splice(0)) {
    for (const id of hosts.live("o1")) hosts.release("o1", id);
    await host.stop({ ownerId: "o1", ownerRef: "ada" });
  }
});

/** A fake `mindmount`: records its argv and pid, then runs `body`. */
function fakeMindmount(body: string) {
  const dir = path.join(scratch, `mm-${n++}`);
  mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, "mindmount");
  const argv = path.join(dir, "argv");
  const pid = path.join(dir, "pid");
  writeFileSync(bin, `#!/bin/sh\necho "$@" > "${argv}"\necho $$ > "${pid}"\nmp="$2"\n${body}\n`, {
    mode: 0o755,
  });
  return {
    bin,
    dir,
    argv: () => readFileSync(argv, "utf8").trim(),
    pid: () => Number(readFileSync(pid, "utf8")),
  };
}
const SERVE = `mkdir -p "$mp/.mindmount"
sleep 0.3
echo ok > "$mp/.mindmount/status"
trap 'exit 0' TERM
while kill -0 "$PPID" 2>/dev/null; do sleep 0.05; done`;

function hostWith(
  bin: string,
  tokens = { workload: (id: string, g: number) => `tok:${id}:g${g}` },
  extra: Partial<ConstructorParameters<typeof HostIsolation>[0]> = {},
) {
  const home = mkdtempSync(path.join(scratch, "home-"));
  const hosts = new WorkspaceHosts();
  const host = new HostIsolation({
    hosts,
    connection: new FakeConnection(),
    store: {
      agentByIdSystem: async () => ({ driveGeneration: 3 }) as never,
      listAgents: async () => [],
    },
    bwnDir: "/nonexistent/bin",
    home,
    serverEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    journal: new ProcessJournal({ sleep: async () => {} }),
    drive: { url: "http://127.0.0.1:7070", tokens, mindmountBin: bin },
    mountReadyMs: 3000,
    ...extra,
  });
  started.push({ host, hosts });
  return { host, home, hosts };
}
const spec = (): WorkloadSpec => ({
  ownerId: "o1",
  ownerRef: "ada",
  agentId: "o1",
  dockerInside: "off",
  env: {},
  driveToken: "",
});

test("a Host start waits for the mount's status file", async () => {
  const mm = fakeMindmount(SERVE);
  const { host, home } = hostWith(mm.bin);
  const t0 = Date.now();
  const w = await host.ensure(spec(), new AbortController().signal);
  const mp = hostMountPoint("ada", home);
  expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
  expect(statSync(path.join(mp, ".mindmount", "status")).isFile()).toBe(true);
  expect(w).toMatchObject({ cwd: path.join(mp, "agents", "ada"), driveRoot: mp, home });
  expect(statSync(w.cwd).isDirectory()).toBe(true);
  const tokenFile = path.join(home, ".brownie", "run", "ada.token");
  expect(readFileSync(tokenFile, "utf8")).toBe("tok:o1:g3");
  const argv = mm.argv();
  expect(argv).toContain(
    `mount ${mp} --server http://127.0.0.1:7070 --token-file ${tokenFile} --config `,
  );
  expect(argv).toContain(`--uid ${process.getuid?.()} --gid ${process.getgid?.()}`);
  // mindmount's own default cache (/var/cache/mindmount) isn't the host user's to create: the cache is in its home.
  const cache = path.join(home, ".cache", "brownie", "mindmount");
  expect(argv).toContain(`--cache-dir ${cache}`);
  expect(statSync(cache).isDirectory()).toBe(true);
  // A second ensure keeps the same mount process.
  const first = mm.pid();
  await host.ensure(spec(), new AbortController().signal);
  expect(mm.pid()).toBe(first);
});

/** A fake `fusermount3`: records its argv and its PATH, and leaves a marker. */
function fakeFusermount() {
  const dir = path.join(scratch, `fm-${n++}`);
  mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, "fusermount3");
  const argv = path.join(dir, "argv");
  writeFileSync(bin, `#!/bin/sh\necho "$@" > "${argv}"\necho "$PATH" > "${argv}.path"\n`, {
    mode: 0o755,
  });
  return {
    bin,
    argv: () => readFileSync(argv, "utf8").trim(),
    path: () => readFileSync(`${argv}.path`, "utf8").trim(),
    ran: () => existsSync(argv),
  };
}

test("a mount point holding files fails the start and mounts nothing", async () => {
  const mm = fakeMindmount(SERVE);
  const fm = fakeFusermount();
  const { host, home } = hostWith(mm.bin, undefined, { fusermountBin: fm.bin });
  const mp = hostMountPoint("ada", home);
  mkdirSync(mp, { recursive: true });
  writeFileSync(path.join(mp, "keep"), "mine");
  const err = await host.ensure(spec(), new AbortController().signal).catch((e) => e);
  expect(err).toBeInstanceOf(AgentStartError);
  // The user's message stays the plain one; the log names the reason.
  expect(err.message).toBe(MOUNT_FAILED);
  expect(err.detail).toContain(mp);
  expect(err.detail).toMatch(/not empty/);
  expect(existsSync(mm.dir + "/argv")).toBe(false);
  expect(fm.ran()).toBe(false);
  expect(readFileSync(path.join(mp, "keep"), "utf8")).toBe("mine");

  // A file where the folder should be is refused the same way.
  const f = hostWith(mm.bin, undefined, { fusermountBin: fm.bin });
  const fmp = hostMountPoint("ada", f.home);
  mkdirSync(path.dirname(fmp), { recursive: true });
  writeFileSync(fmp, "x");
  const err2 = await f.host.ensure(spec(), new AbortController().signal).catch((e) => e);
  expect(err2.message).toBe(MOUNT_FAILED);
  expect(err2.detail).toMatch(/not a folder/);
  expect(existsSync(mm.dir + "/argv")).toBe(false);
  expect(readFileSync(fmp, "utf8")).toBe("x");
});

test("a dead mount at the mount point is unmounted before mounting", async () => {
  const mm = fakeMindmount(SERVE);
  const fm = fakeFusermount();
  // A dead FUSE mount can't be made here: `stat` fails with ENOTCONN until the fake fusermount3 has run.
  const dead = async (p: string) => {
    if (!fm.ran())
      throw Object.assign(new Error("Transport endpoint is not connected"), { code: "ENOTCONN" });
    return lstat(p);
  };
  const { host, home } = hostWith(mm.bin, undefined, {
    fusermountBin: fm.bin,
    lstat: dead as never,
  });
  const mp = hostMountPoint("ada", home);
  mkdirSync(mp, { recursive: true });
  await host.ensure(spec(), new AbortController().signal);
  expect(fm.argv()).toBe(`-uz ${mp}`);
  // It runs with a fixed system PATH, not the server's.
  expect(fm.path()).toBe("/usr/sbin:/usr/bin:/sbin:/bin");
  expect(mm.argv()).toContain(`mount ${mp} `);
});

test("an empty folder or a missing one is a good mount point, and the folder is made", async () => {
  const fm = fakeFusermount();
  const a = hostWith(fakeMindmount(SERVE).bin, undefined, { fusermountBin: fm.bin });
  const amp = hostMountPoint("ada", a.home);
  mkdirSync(amp, { recursive: true });
  await a.host.ensure(spec(), new AbortController().signal);
  expect(statSync(path.join(amp, ".mindmount", "status")).isFile()).toBe(true);
  const b = hostWith(fakeMindmount(SERVE).bin, undefined, { fusermountBin: fm.bin });
  await b.host.ensure(spec(), new AbortController().signal);
  expect(statSync(path.join(hostMountPoint("ada", b.home), ".mindmount", "status")).isFile()).toBe(
    true,
  );
  expect(fm.ran()).toBe(false);
});

test("a missing user_allow_other fails the start with the fuse.conf line", async () => {
  const mm = fakeMindmount(
    `echo "fusermount3: option allow_other only allowed if 'user_allow_other' is set in /etc/fuse.conf" >&2\nexit 1`,
  );
  const { host, home } = hostWith(mm.bin);
  const err = await host.ensure(spec(), new AbortController().signal).catch((e) => e);
  expect(err).toBeInstanceOf(AgentStartError);
  expect(err.message).toBe(FUSE_ALLOW_OTHER);
  // Nothing is left behind: no token, no mount process.
  expect(() => statSync(path.join(home, ".brownie", "run", "ada.token"))).toThrow();

  const other = hostWith(fakeMindmount(`echo "boom" >&2\nexit 2`).bin);
  const err2 = await other.host.ensure(spec(), new AbortController().signal).catch((e) => e);
  expect(err2.message).toBe(MOUNT_FAILED);
});

test("a failed start leaves no mount config and no empty mount point folder, and never touches a non-empty one", async () => {
  const { host, home } = hostWith(fakeMindmount(`echo "boom" >&2\nexit 2`).bin);
  const mp = hostMountPoint("ada", home);
  await host.ensure(spec(), new AbortController().signal).catch(() => {});
  expect(() => statSync(path.join(home, ".brownie", "run", "ada.mount.toml"))).toThrow();
  expect(() => statSync(path.join(home, ".brownie", "run", "ada.token"))).toThrow();
  expect(() => statSync(mp)).toThrow();

  // A folder with something in it (a live mount would look so) stays, with its contents.
  const busy = hostWith(fakeMindmount(`echo "boom" >&2\ntouch "$mp/keep"\nexit 2`).bin);
  const mp2 = hostMountPoint("ada", busy.home);
  await busy.host.ensure(spec(), new AbortController().signal).catch(() => {});
  expect(statSync(path.join(mp2, "keep")).isFile()).toBe(true);
  expect(() => statSync(path.join(busy.home, ".brownie", "run", "ada.mount.toml"))).toThrow();
});

test("stop ends the mount process", async () => {
  const mm = fakeMindmount(SERVE);
  const { host, home } = hostWith(mm.bin);
  await host.ensure(spec(), new AbortController().signal);
  const pid = mm.pid();
  expect(pidAlive(pid)).toBe(true);
  await host.stop({ ownerId: "o1", ownerRef: "ada" });
  await vi.waitFor(() => expect(pidAlive(pid)).toBe(false));
  expect(() => statSync(path.join(home, ".brownie", "run", "ada.token"))).toThrow();
});

test("close ends every mount, whoever still runs in it", async () => {
  const mm = fakeMindmount(SERVE);
  const { host, home, hosts } = hostWith(mm.bin);
  hosts.acquire("o1", "o1");
  await host.ensure(spec(), new AbortController().signal);
  const pid = mm.pid();
  expect(pidAlive(pid)).toBe(true);
  await host.close();
  expect(pidAlive(pid)).toBe(false);
  expect(() => statSync(path.join(home, ".brownie", "run", "ada.token"))).toThrow();
});

test("a session leaving keeps the owner's mount", async () => {
  const mm = fakeMindmount(SERVE);
  const { host, hosts } = hostWith(mm.bin);
  hosts.acquire("o1", "o1");
  hosts.acquire("o1", "session-1");
  await host.ensure(spec(), new AbortController().signal);
  await host.stop({ ownerId: "o1", ownerRef: "ada" }, "session-1");
  expect(pidAlive(mm.pid())).toBe(true);
});

test("the owner leaving keeps the mount while a session runs in it, and the last one out ends it", async () => {
  const mm = fakeMindmount(SERVE);
  const { host, hosts } = hostWith(mm.bin);
  hosts.acquire("o1", "o1");
  hosts.acquire("o1", "session-1");
  await host.ensure(spec(), new AbortController().signal);
  const pid = mm.pid();

  await host.stop({ ownerId: "o1", ownerRef: "ada" }, "o1");
  hosts.release("o1", "o1"); // as the runtime does once its process left
  expect(pidAlive(pid)).toBe(true);
  // A stop with no process leaving (a reconcile's) keeps it too while the session runs.
  await host.stop({ ownerId: "o1", ownerRef: "ada" });
  expect(pidAlive(pid)).toBe(true);

  await host.stop({ ownerId: "o1", ownerRef: "ada" }, "session-1");
  await vi.waitFor(() => expect(pidAlive(pid)).toBe(false));
});

test("a mount a crashed server left is reaped before the next one starts", async () => {
  const mm = fakeMindmount(SERVE);
  const { host, home } = hostWith(mm.bin);
  const stray = spawn("sleep", ["60"], { stdio: "ignore" });
  try {
    const snap = await new ProcessJournal({}).snapshot(stray.pid as number);
    mkdirSync(path.join(home, ".brownie", "run"), { recursive: true });
    writeFileSync(path.join(home, ".brownie", "run", "ada.mount.json"), JSON.stringify(snap.proc));
    await host.ensure(spec(), new AbortController().signal);
    await vi.waitFor(() => expect(pidAlive(stray.pid as number)).toBe(false));
  } finally {
    stray.kill("SIGKILL");
  }
});

test("the token file is 0600 and rewritten on rotation", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const mm = fakeMindmount(SERVE);
  let issued = 0;
  const { host, home } = hostWith(mm.bin, { workload: (id, g) => `tok${++issued}:${id}:g${g}` });
  await host.ensure(spec(), new AbortController().signal);
  const file = path.join(home, ".brownie", "run", "ada.token");
  expect(readFileSync(file, "utf8")).toBe("tok1:o1:g3");
  expect(statSync(file).mode & 0o777).toBe(0o600);
  await vi.advanceTimersByTimeAsync(30 * 60_000);
  expect(readFileSync(file, "utf8")).toBe("tok2:o1:g3");
  expect(statSync(file).mode & 0o777).toBe(0o600);
});

test("a start while the last mount is still ending waits for it, and its exit leaves the new mount's files", async () => {
  // Each run logs its start and its exit; it takes 0.4 s to leave on SIGTERM, as a mount flushing its cache does.
  const dir = path.join(scratch, `mm-${n++}`);
  mkdirSync(dir, { recursive: true });
  const log = path.join(dir, "log");
  const bin = path.join(dir, "mindmount");
  writeFileSync(
    bin,
    `#!/bin/sh
mp="$2"
echo "start $$" >> "${log}"
mkdir -p "$mp/.mindmount"
echo ok > "$mp/.mindmount/status"
trap 'sleep 0.4; echo "exit $$" >> "${log}"; exit 0' TERM
while kill -0 "$PPID" 2>/dev/null; do sleep 0.05; done
`,
    { mode: 0o755 },
  );
  // The fake leaves its files in the folder; a real unmount leaves it empty.
  const { host, home, hosts } = hostWith(bin, undefined, { mountState: async () => "unmounted" });
  await host.ensure(spec(), new AbortController().signal);
  const stopping = host.stop({ ownerId: "o1", ownerRef: "ada" });
  await host.ensure(spec(), new AbortController().signal);
  await stopping;
  hosts.acquire("o1", "o1"); // the afterEach stop is the last one out
  const lines = readFileSync(log, "utf8").trim().split("\n");
  expect(lines.map((l) => l.split(" ")[0])).toEqual(["start", "exit", "start"]);
  const second = Number(lines[2]?.split(" ")[1]);
  expect(pidAlive(second)).toBe(true);
  const run = path.join(home, ".brownie", "run");
  expect(readFileSync(path.join(run, "ada.token"), "utf8")).toBe("tok:o1:g3");
  expect(JSON.parse(readFileSync(path.join(run, "ada.mount.json"), "utf8")).pid).toBe(second);
  hosts.release("o1", "o1");
});

test("a live mount at the mount point that isn't this Host's is lazily unmounted, not mounted over", async () => {
  const mm = fakeMindmount(SERVE);
  const fm = fakeFusermount();
  const { host, home } = hostWith(mm.bin, undefined, {
    fusermountBin: fm.bin,
    mountState: async () => (fm.ran() ? "unmounted" : "mounted"),
  });
  const mp = hostMountPoint("ada", home);
  mkdirSync(mp, { recursive: true });
  await host.ensure(spec(), new AbortController().signal);
  expect(fm.argv()).toBe(`-uz ${mp}`);
  expect(fm.path()).toBe("/usr/sbin:/usr/bin:/sbin:/bin");
  expect(mm.argv()).toContain(`mount ${mp} `);

  // One that is still there after the unmount fails the start, and nothing is mounted over it.
  const mm2 = fakeMindmount(SERVE);
  const fm2 = fakeFusermount();
  const b = hostWith(mm2.bin, undefined, {
    fusermountBin: fm2.bin,
    mountState: async () => "mounted",
  });
  mkdirSync(hostMountPoint("ada", b.home), { recursive: true });
  const err = await b.host.ensure(spec(), new AbortController().signal).catch((e) => e);
  expect(err.message).toBe(MOUNT_FAILED);
  expect(err.detail).toMatch(/still mounted/);
  expect(fm2.ran()).toBe(true);
  expect(existsSync(path.join(mm2.dir, "argv"))).toBe(false);
});

test("a link at the mount point fails the start and isn't followed", async () => {
  const mm = fakeMindmount(SERVE);
  const warn = vi.fn();
  const { host, home } = hostWith(mm.bin, undefined, { log: { warn } });
  const mp = hostMountPoint("ada", home);
  const target = mkdtempSync(path.join(scratch, "target-"));
  mkdirSync(path.dirname(mp), { recursive: true });
  symlinkSync(target, mp);
  const err = await host.ensure(spec(), new AbortController().signal).catch((e) => e);
  expect(err.message).toBe(MOUNT_FAILED);
  expect(err.detail).toMatch(/is a link/);
  expect(existsSync(path.join(mm.dir, "argv"))).toBe(false);
  expect(readdirSync(target)).toEqual([]);
  // The reason goes to the server log too.
  expect(warn).toHaveBeenCalledWith(
    expect.objectContaining({ ref: "ada", detail: expect.stringMatching(/is a link/) }),
    expect.any(String),
  );
});

test("every start writes the bwn launcher again first", async () => {
  const ensureBwn = vi.fn(async () => {});
  const { host } = hostWith(fakeMindmount(SERVE).bin, undefined, { ensureBwn });
  await host.ensure(spec(), new AbortController().signal);
  await host.ensure(spec(), new AbortController().signal);
  expect(ensureBwn).toHaveBeenCalledTimes(2);
});

test("the drive's folders in the home are private", async () => {
  const { host, home } = hostWith(fakeMindmount(SERVE).bin);
  await host.ensure(spec(), new AbortController().signal);
  expect(statSync(path.join(home, ".brownie")).mode & 0o777).toBe(0o700);
  expect(statSync(path.join(home, ".brownie", "drive")).mode & 0o777).toBe(0o700);
});

test("close waits for a mount still starting, then ends it", async () => {
  const mm = fakeMindmount(SERVE);
  const { host } = hostWith(mm.bin);
  const starting = host.ensure(spec(), new AbortController().signal);
  await vi.waitFor(() => expect(existsSync(path.join(mm.dir, "pid"))).toBe(true));
  await host.close();
  await starting;
  expect(pidAlive(mm.pid())).toBe(false);
});

test("this machine's Host runner reports FUSE mounts, mindmount and harness rows", async () => {
  // This machine's files and binaries, as its Connection reads and runs them.
  const files = new Map([["/etc/fuse.conf", "# mount_max = 1000\n#user_allow_other\n"]]);
  const bins = new Map([
    ["/usr/bin/fusermount3", ""],
    ["/opt/mm/mindmount", "mindmount 0.0.3-rc.1\n"],
    ["/opt/claude", "2.1.0 (Claude Code)\n"],
  ]);
  const connection = new FakeConnection({
    onReadFile: (p) => files.get(p),
    onRun: (cmd) => {
      const [bin = "", ...args] = cmd;
      if (bin === "/usr/bin/test")
        return { code: bins.has(args.at(-1) ?? "") ? 0 : 1, stdout: "", stderr: "" };
      const out = bins.get(bin);
      return out === undefined
        ? { code: 127, stdout: "", stderr: `${bin}: not found` }
        : { code: 0, stdout: out, stderr: "" };
    },
  });
  const host = new HostIsolation({
    connection,
    store,
    bwnDir: "/nonexistent/bin",
    drive: { ...NO_MOUNT, mindmountBin: "/opt/mm/mindmount" },
    installs: {
      user: "or",
      harnesses: [
        { id: "claude", bin: "/opt/claude" },
        { id: "codex", bin: "/opt/codex" },
      ],
    },
  });

  // No user_allow_other (a commented line isn't one); Codex missing while Claude Code is there warns.
  expect(await host.check()).toEqual([
    {
      id: "fusermount",
      name: "FUSE mounts",
      status: "failed",
      title: FUSE_ALLOW_OTHER,
      command: "echo user_allow_other | sudo tee -a /etc/fuse.conf",
    },
    { id: "mindmount", name: "mindmount", status: "ok", title: "mindmount" },
    { id: "harness_claude", name: "Claude Code", status: "ok", title: "Claude Code" },
    {
      id: "harness_codex",
      name: "Codex",
      status: "warning",
      title: "Codex isn't installed for or.",
      fix: "Agents here can't use Codex.",
    },
  ]);

  // fuse.conf set; another mindmount than the pinned one; neither harness: both harness rows fail.
  files.set("/etc/fuse.conf", "user_allow_other\n");
  bins.set("/opt/mm/mindmount", "mindmount 0.0.2\n");
  bins.delete("/opt/claude");
  const rows = await host.check();
  expect(rows.map(({ id, status, title }) => ({ id, status, title }))).toEqual([
    { id: "fusermount", status: "ok", title: "FUSE mounts" },
    { id: "mindmount", status: "failed", title: "mindmount 0.0.3-rc.1 isn't installed." },
    { id: "harness_claude", status: "failed", title: "Claude Code isn't installed for or." },
    { id: "harness_codex", status: "failed", title: "Codex isn't installed for or." },
  ]);
  expect(rows.map((r) => r.name)).toEqual(["FUSE mounts", "mindmount", "Claude Code", "Codex"]);
  expect(rows[2]?.fix).toBe("Agents here can't use Claude Code.");

  // No fusermount3 fails the row even with fuse.conf set, naming the machine and the package.
  bins.delete("/usr/bin/fusermount3");
  expect((await host.check())[0]).toEqual({
    id: "fusermount",
    name: "FUSE mounts",
    status: "failed",
    title: "This machine has no fusermount3.",
    fix: "Install fuse3:",
    command: "sudo apt install fuse3",
  });
});

test("an SSH host's missing fusermount3 names the host", async () => {
  const connection = new FakeConnection({
    onRun: () => ({ code: 1, stdout: "", stderr: "" }),
  });
  const host = new HostIsolation({
    connection,
    store,
    bwnDir: "/nonexistent/bin",
    drive: { ...NO_MOUNT, mindmountBin: "/opt/mm/mindmount" },
    machine: "gpu-box",
    installs: { user: "or", harnesses: [] },
  });
  expect((await host.check())[0]).toMatchObject({ title: "gpu-box has no fusermount3." });
});

test("mindmount takes the version from the second word of its --version line", async () => {
  const line = (out: string) =>
    new HostIsolation({
      connection: new FakeConnection({
        onRun: (cmd) =>
          cmd[0] === "/opt/mm/mindmount"
            ? { code: 0, stdout: out, stderr: "" }
            : { code: 0, stdout: "", stderr: "" },
        onReadFile: () => "user_allow_other\n",
      }),
      store,
      bwnDir: "/nonexistent/bin",
      drive: { ...NO_MOUNT, mindmountBin: "/opt/mm/mindmount" },
      installs: { user: "or", harnesses: [] },
    })
      .check()
      .then((rows) => rows.find((r) => r.id === "mindmount"));
  expect(await line("mindmount 0.0.3-rc.1 (commit 14701134c43e)\n")).toMatchObject({
    status: "ok",
  });
  expect(await line("mindmount 0.0.2 (commit 14701134c43e)\n")).toEqual({
    id: "mindmount",
    name: "mindmount",
    status: "failed",
    title: "mindmount 0.0.3-rc.1 isn't installed.",
    link: { text: "How to install mindmount", url: MINDMOUNT_DOCS_URL },
  });
  // The pinned version only counts as the version, not as any other word of the line.
  expect(await line("mindmount 0.0.4 (0.0.3-rc.1)\n")).toMatchObject({ status: "failed" });
});

test("a Host's paths home is the host user's home, and the harness runs with that HOME", () => {
  const connection = new FakeConnection();
  const spawn = vi.spyOn(connection, "spawn") as unknown as {
    mock: { calls: [string[], { env: Record<string, string> }][] };
  };
  const host = new HostIsolation({
    connection,
    store,
    bwnDir: "/bh/bin",
    home: "/home/hostuser",
    drive: NO_MOUNT,
    serverEnv: { PATH: "/usr/bin", HOME: "/somewhere/else" },
  });
  const { home } = host.paths("ada");
  expect(home).toBe("/home/hostuser");
  expect(host.paths("ada").realHome).toBeUndefined();
  const w = { ownerId: "o1", ownerRef: "ada", cwd: "/c", driveRoot: "/d", home } as Workload;
  host.transport(
    w,
    { env: { PATH: "/usr/bin", HOME: "/somewhere/else" }, bin: "claude", cwd: "/c" } as never,
    [],
  );
  expect(spawn.mock.calls[0]?.[1]).toMatchObject({ env: { HOME: home } });
});

test.each([
  ["archived", { archivedAt: new Date() }, "@ada is archived"],
  ["terminated", { terminatedAt: new Date() }, "@ada was terminated"],
  ["gone", undefined, "No agent o1"],
] as const)(
  "a Host signs no drive token for an owner that is %s, read at each token",
  async (_, ended, why) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const mm = fakeMindmount(SERVE);
    const live = { handle: "ada", driveGeneration: 3 };
    let row: object | undefined = live;
    let issued = 0;
    const { host, home } = hostWith(
      mm.bin,
      { workload: () => `tok${++issued}` },
      { store: { agentByIdSystem: async () => row as never, listAgents: async () => [] } },
    );
    const start = () => host.ensure(spec(), new AbortController().signal);
    row = ended && { ...live, ...ended };
    await expect(start()).rejects.toThrow(why);
    expect(issued).toBe(0);
    expect(existsSync(path.join(mm.dir, "pid"))).toBe(false);

    row = live;
    await start();
    expect(issued).toBe(1);
    row = ended && { ...live, ...ended };
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    await expect(start()).rejects.toThrow(why);
    expect(issued).toBe(1);

    // Live again while its mount still runs: the mount stays, with a new token.
    row = live;
    const pid = mm.pid();
    await start();
    expect(mm.pid()).toBe(pid);
    expect(readFileSync(path.join(home, ".brownie", "run", "ada.token"), "utf8")).toBe("tok2");
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(issued).toBe(4);
  },
);

test("a stop ends the mount even when the journal can't be read", async () => {
  const mm = fakeMindmount(SERVE);
  let down = false;
  const { host } = hostWith(mm.bin, undefined, {
    store: {
      agentByIdSystem: async () => {
        if (down) throw new Error("db down");
        return { driveGeneration: 3 } as never;
      },
      listAgents: async () => [],
    },
  });
  await host.ensure(spec(), new AbortController().signal);
  down = true;
  await expect(host.stop({ ownerId: "o1", ownerRef: "ada" }, "o1")).rejects.toThrow(
    "nothing was reaped",
  );
  expect(pidAlive(mm.pid())).toBe(false);
  down = false;
});

test("a slow stop never reaps what a later start journaled, and that start has its own mount", async () => {
  // The mount ignores SIGTERM, so it is killed once `mountStopMs` passed.
  const mm = fakeMindmount(SERVE.replace("trap 'exit 0' TERM", "trap '' TERM"));
  const old = { proc: { pid: 7000, start: "old" }, descendants: [] };
  let journal = old;
  const reaped: unknown[] = [];
  const { host, hosts } = hostWith(mm.bin, undefined, {
    mountStopMs: 300,
    mountState: async () => "unmounted",
    store: {
      agentByIdSystem: async () => ({ driveGeneration: 3, runtimeJournal: journal }) as never,
      listAgents: async () => [],
    },
    journal: {
      snapshot: (pid) => new ProcessJournal({}).snapshot(pid),
      reap: async (j) => reaped.push(j) && 1,
    },
  });
  await host.ensure(spec(), new AbortController().signal);
  const first = mm.pid();
  const stopping = host.stop({ ownerId: "o1", ownerRef: "ada" }, "o1");
  await new Promise((r) => setTimeout(r, 50));
  journal = { proc: { pid: 8000, start: "new" }, descendants: [] };
  hosts.acquire("o1", "o1");
  await host.ensure(spec(), new AbortController().signal);
  await stopping;
  expect(reaped).toEqual([old]);
  expect(pidAlive(first)).toBe(false);
  expect(mm.pid()).not.toBe(first);
  expect(pidAlive(mm.pid())).toBe(true);
});

test("a refresh under way when the mount ends leaves no token file", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const mm = fakeMindmount(SERVE);
  const row = { handle: "ada", driveGeneration: 3 } as never;
  let read: Promise<never> | undefined;
  const { host, home } = hostWith(mm.bin, undefined, {
    store: {
      agentByIdSystem: async () => {
        const held = read;
        read = undefined;
        return held ?? row;
      },
      listAgents: async () => [],
    },
  });
  const file = path.join(home, ".brownie", "run", "ada.token");
  await host.ensure(spec(), new AbortController().signal);
  expect(existsSync(file)).toBe(true);
  let answer = (_: never) => {};
  read = new Promise<never>((r) => {
    answer = r;
  });
  await vi.advanceTimersByTimeAsync(TOKEN_ROTATE_MS);
  await host.stop({ ownerId: "o1", ownerRef: "ada" }, "o1");
  answer(row);
  await new Promise((r) => setTimeout(r, 50));
  expect(existsSync(file)).toBe(false);
});
