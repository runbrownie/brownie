import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentRuntimeSpec } from "@brownie/harness";
import { HARNESSES } from "@brownie/shared";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { ARCHIVED_STOP_MS } from "../../agents/agent-runtime.ts";
import { EventStore } from "../../agents/event-store.ts";
import { ev } from "../../agents/testing/fake-driver.ts";
import { insertAgent } from "../../agents/testing/rows.ts";
import { RuntimeHarness } from "../../agents/testing/runtime-harness.ts";
import { ProcessJournal } from "../../runtime/local/journal.ts";
import { WorkspaceHosts } from "../../runtime/workspace-host.ts";
import { createTestDb } from "../../test/helpers.ts";
import { principalSql } from "../../test/principals.ts";
import { SshConnection, type SshTunnelTargets } from "../connection/ssh.ts";
import { ed25519KeyPair } from "../key-pair.ts";
import { fakeFusermount, fakeMindmount } from "../testing/fake-mindmount.ts";
import {
  type FakeSshServer,
  makeHostKey,
  opensshFingerprint,
  startFakeSshServer,
} from "../testing/fake-ssh-server.ts";
import type { Workload, WorkloadSpec } from "../types.ts";
import { TOKEN_ROTATE_MS } from "./host-shared.ts";
import { AGENT_GITCONFIG, SshHostIsolation } from "./ssh-host.ts";

// SshHostIsolation over the in-process ssh2 server: its "host" is this machine, with HOME at a scratch folder, so what
// the isolation makes there is checked on disk.

const USER = "ubuntu";
const clientKey = ed25519KeyPair();
const hostKey = makeHostKey("ed25519");

let t: Awaited<ReturnType<typeof createTestDb>>;
let store: EventStore;
beforeAll(async () => {
  t = await createTestDb();
  store = new EventStore(t.db);
  await t.sql.unsafe(principalSql("u1", "human", "or"));
  await t.sql`insert into users (id, name, email) values ('u1', 'Or', 'or@x.io')`;
});
afterAll(() => t.close());

let scratch: string;
const closers: (() => Promise<unknown> | unknown)[] = [];
beforeEach(() => {
  scratch = mkdtempSync(path.join(tmpdir(), "ssh-host-test-"));
});
afterEach(async () => {
  try {
    for (const f of closers.splice(0).reverse()) await f();
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  // A mount the test left running (a server gone, a machine that stopped answering) ends with the test's folder.
  const processes = () => execFileSync("ps", ["-eo", "args="], { encoding: "utf8" });
  await vi.waitFor(() => expect(processes()).not.toContain(`${scratch}/bin/mindmount mount`), {
    timeout: 5000,
  });
});

/** The server's ends of the loopback forwards: an agent listener and a drive that echoes, each on a unix socket. */
async function localEnds(): Promise<SshTunnelTargets> {
  const agentPath = path.join(scratch, "local-agent.sock");
  const drivePath = path.join(scratch, "local-drive.sock");
  const agent = http.createServer((req, res) => res.end(`agent:${req.url}`));
  const drive = net.createServer((sock) => sock.pipe(sock));
  await new Promise<void>((r) => agent.listen(agentPath, () => r()));
  await new Promise<void>((r) => drive.listen(drivePath, () => r()));
  closers.push(
    () => new Promise((r) => agent.close(r)),
    () => new Promise((r) => drive.close(r)),
  );
  return {
    agent: () => ({ kind: "unix", path: agentPath }),
    drive: () => ({ kind: "unix", path: drivePath }),
  };
}

/** The fake host and a connection to it with its loopback forwards made, as an SSH Host runner's. */
async function connected(): Promise<{ s: FakeSshServer; c: SshConnection }> {
  const s = await startFakeSshServer({
    hostKey,
    user: USER,
    authorizedKey: clientKey.public,
    home: scratch,
  });
  closers.push(() => s.close());
  const c = new SshConnection({
    runner: { id: "r1", name: "gpu-box", host: "127.0.0.1", port: s.port, user: USER },
    privateKey: () => clientKey.private,
    hostKey: opensshFingerprint(hostKey),
    loopback: await localEnds(),
    serverSid6: "abc123",
  });
  closers.push(() => c.close());
  expect(await c.connect()).toEqual({ state: "ready" });
  return { s, c };
}

/** This server's CLI bundle with `text` (a script here, so the host's `bwn` can be run), outside the host's home. */
function cliBundle(text: string): string {
  const dir = path.join(scratch, "server");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "bwn.js");
  writeFileSync(file, text);
  return file;
}

function isolation(
  c: SshConnection,
  o: Partial<ConstructorParameters<typeof SshHostIsolation>[0]> = {},
): SshHostIsolation {
  const mindmountBin = fakeMindmount(path.join(scratch, "bin"));
  return new SshHostIsolation({
    connection: c,
    runnerId: "r1",
    machine: "gpu-box",
    store,
    tokens: { workload: (id) => `drive-token-of-${id}` },
    mindmountBin,
    fusermountBin: fakeFusermount(mindmountBin),
    installs: {
      harnesses: [
        { id: "claude", bin: "/nonexistent/claude" },
        { id: "codex", bin: "/nonexistent/codex" },
      ],
      user: USER,
    },
    cliBundle: o.cliBundle ?? cliBundle("#!/bin/sh\necho bwn\n"),
    serverSid6: "abc123",
    mountReadyMs: 10_000,
    ...o,
  });
}

async function agent(id: string, handle: string) {
  await insertAgent(t.sql, { id, handle });
  const ownerRef = await store.refOfAgent(id);
  const spec: WorkloadSpec = {
    ownerId: id,
    ownerRef,
    agentId: id,
    dockerInside: "off",
    env: {},
    driveToken: "",
  };
  return { owner: { ownerId: id, ownerRef }, spec };
}

const homeOf = (ref: string) => path.join(scratch, ".brownie", "homes", ref);

test.each([
  ["terminate", { agentId: "a-term" }, "a-term", "termer"],
  ["move", {}, "a-move", "mover"],
] as const)(
  "an SSH Host workload's home is removed on terminate and move (%s)",
  async (_, o, id, handle) => {
    const { c } = await connected();
    const host = isolation(c);
    const { owner, spec } = await agent(id, handle);

    const w = await host.ensure(spec, new AbortController().signal);
    expect(w.home).toBe(homeOf(owner.ownerRef));
    expect(statSync(w.home).mode & 0o777).toBe(0o700);
    expect(readFileSync(path.join(w.home, ".gitconfig"), "utf8")).toBe(AGENT_GITCONFIG);
    // What the agent made there (a clone): a stop keeps it.
    mkdirSync(path.join(w.home, "repo"));
    writeFileSync(path.join(w.home, "repo", "README"), "work");
    await host.stop(owner, id);
    expect(readFileSync(path.join(w.home, "repo", "README"), "utf8")).toBe("work");

    await host.remove(owner, o);

    expect(existsSync(w.home)).toBe(false);
    expect(existsSync(path.join(scratch, ".brownie", "run", `${owner.ownerRef}.token`))).toBe(
      false,
    );
  },
);

test("a remove refuses an owner ref that isn't a plain name, and deletes nothing", async () => {
  const { c } = await connected();
  const host = isolation(c);
  const kept = path.join(scratch, ".brownie", "homes", "other");
  mkdirSync(kept, { recursive: true });

  for (const ownerRef of ["..", "../homes", "a/b", "*", ""])
    await expect(host.remove({ ownerId: "x", ownerRef })).rejects.toThrow("Not a plain ref");

  expect(existsSync(kept)).toBe(true);
});

test("the remote token file is 0600", async () => {
  const { s, c } = await connected();
  const host = isolation(c);
  const { owner, spec } = await agent("a-token", "tokener");

  await host.ensure(spec, new AbortController().signal);

  const run = path.join(scratch, ".brownie", "run");
  const tokenFile = path.join(run, `${owner.ownerRef}.token`);
  expect(readFileSync(tokenFile, "utf8")).toBe("drive-token-of-a-token");
  expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
  expect(statSync(path.join(run, `${owner.ownerRef}.mount.toml`)).mode & 0o777).toBe(0o600);
  // It reached the host on stdin: no command line carried it.
  expect(s.commands.join("\n")).not.toContain("drive-token-of");
  expect(s.scripts.join("\n")).not.toContain("drive-token-of");
  // The mount's end takes its token file with it.
  await host.stop(owner, "a-token");
  expect(existsSync(tokenFile)).toBe(false);
});

test("a token rotation and a start writing the token at once each write their own temp file", async () => {
  const { s, c } = await connected();
  // The rotation's tick, run by the test instead of after half an hour.
  const ticks: (() => void)[] = [];
  const setInterval = globalThis.setInterval;
  vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms: number) => {
    if (ms === TOKEN_ROTATE_MS) ticks.push(fn);
    return setInterval(fn, ms);
  }) as typeof globalThis.setInterval);
  closers.push(() => vi.restoreAllMocks());
  const host = isolation(c);
  const { owner, spec } = await agent("a-rotate", "rotater");
  await host.ensure(spec, new AbortController().signal);
  const tokenFile = path.join(scratch, ".brownie", "run", `${owner.ownerRef}.token`);
  // Both writes are held on the host until both have arrived: they overlap.
  const held: Parameters<FakeSshServer["exec"]>[] = [];
  const shell = s.exec;
  s.exec = (command, channel, script) => {
    if (script.includes("/bin/mv -f") && script.includes(".token"))
      held.push([command, channel, script]);
    else shell(command, channel, script);
  };

  ticks.at(-1)?.();
  const start = host.ensure(spec, new AbortController().signal);
  await vi.waitFor(() => expect(held).toHaveLength(2));

  const temps = held.map(([, , script]) => /'([^']*)'$/.exec(script)?.[1]);
  expect(temps[0]).toMatch(/\.tmp$/);
  expect(new Set(temps).size).toBe(2);
  for (const h of held) shell(...h);
  await start;
  expect(readFileSync(tokenFile, "utf8")).toBe("drive-token-of-a-rotate");
  expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
  expect(readdirSync(path.dirname(tokenFile)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
});

/**
 * A process of this test that ends when the test process does: `sh` waiting on our pid. In this test's session, or
 * (`session`) leading its own, as a stranger's login shell does.
 */
function stranger(o: { session?: boolean } = {}): number {
  const child = spawn(
    "/bin/sh",
    ["-c", 'while kill -0 "$1" 2>/dev/null; do sleep 0.2; done', "sh", String(process.pid)],
    { stdio: "ignore", detached: o.session ?? false },
  );
  closers.push(() => child.kill("SIGKILL"));
  if (child.pid === undefined) throw new Error("no pid");
  return child.pid;
}

const startOf = (pid: number) =>
  execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
  })
    .trim()
    .replace(/\s+/g, " ");

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** What a start would hand the transport for the owner's harness. */
const shellSpec = (owner: { ownerId: string; ownerRef: string }) =>
  ({
    agentId: owner.ownerId,
    ref: owner.ownerRef,
    cwd: scratch,
    env: { PATH: "/usr/bin:/bin" },
    bin: "claude",
    harness: { id: "claude", permissionMode: "auto" },
    mounts: [],
  }) satisfies AgentRuntimeSpec;

/** The isolation's harness on the host (`/bin/sh` here), its ref the owner's: it lives until this test process ends. */
function harnessOn(host: SshHostIsolation, owner: { ownerId: string; ownerRef: string }) {
  const w: Workload = { ...owner, cwd: scratch, driveRoot: scratch, home: scratch };
  const harness = host.transport(w, shellSpec(owner), [
    "-c",
    'while kill -0 "$1" 2>/dev/null; do sleep 0.2; done',
    "sh",
    String(process.pid),
  ]);
  closers.push(() => harness.forceKill());
  return harness;
}

/** An isolation whose harness binary is `/bin/sh`. */
const shellHarness = (c: SshConnection, o: Parameters<typeof isolation>[1] = {}) =>
  isolation(c, {
    installs: { harnesses: [{ id: "claude", bin: "/bin/sh" }], user: USER },
    ...o,
  });

const pidFileOf = (ref: string) => path.join(scratch, ".brownie", "run", `${ref}.pid`);

test("a snapshot taken right after the harness is spawned journals it", async () => {
  const { c } = await connected();
  const host = shellHarness(c);
  const { owner } = await agent("a-snapnow", "snapnow");

  harnessOn(host, owner);
  const snap = await host.snapshot?.(undefined, owner.ownerRef);

  expect(snap?.proc).toMatchObject({
    pid: Number(readFileSync(pidFileOf(owner.ownerRef), "utf8")),
    comm: "sh",
  });
});

/** Holds the spawned harness itself back (its env file is still written), as a host slow to start it would. */
function holdHarness(s: FakeSshServer) {
  const shell = s.exec;
  s.exec = (command, channel, script) => {
    if (!script.includes("setsid")) return shell(command, channel, script);
  };
}

test("a stale pid file is removed before the harness starts, never snapshotted", async () => {
  const { s, c } = await connected();
  const host = shellHarness(c, { pidWaitMs: 500 });
  const { owner } = await agent("a-stale", "staler");
  // A reboot left the pid file; its pid now leads someone else's session.
  mkdirSync(path.dirname(pidFileOf(owner.ownerRef)), { recursive: true });
  writeFileSync(pidFileOf(owner.ownerRef), `${stranger({ session: true })}\n`);
  holdHarness(s);

  harnessOn(host, owner);

  await expect(host.snapshot?.(undefined, owner.ownerRef)).rejects.toThrow("no pid file");
  expect(existsSync(pidFileOf(owner.ownerRef))).toBe(false);
});

test("a snapshot refuses a pid file naming a process that doesn't lead its own session", async () => {
  const { s, c } = await connected();
  const host = shellHarness(c, { pidWaitMs: 500 });
  const { owner } = await agent("a-nolead", "noleader");
  holdHarness(s);
  harnessOn(host, owner);
  // Written once the spawn's own step is done: a pid the harness's setsid wrapper couldn't have written.
  const envFile = path.join(scratch, ".brownie", "run", `${owner.ownerRef}.env`);
  await expect.poll(() => existsSync(envFile), { timeout: 10_000 }).toBe(true);
  writeFileSync(pidFileOf(owner.ownerRef), `${stranger()}\n`);

  await expect(host.snapshot?.(undefined, owner.ownerRef)).rejects.toThrow("no pid file");
});

test("a remote reap kills only processes whose start time matches", async () => {
  const { c } = await connected();
  const journal = new ProcessJournal({ connection: c, remote: true, sleep: async () => {} });
  const host = shellHarness(c, { journal });
  const { owner } = await agent("a-reap", "reaper");
  // The harness on the host, spawned with its ref: its pid file names it.
  const harness = harnessOn(host, owner);
  const pidFile = pidFileOf(owner.ownerRef);
  const snap = await host.snapshot?.(undefined, owner.ownerRef);
  if (!snap) throw new Error("no snapshot");
  expect(snap.proc).toMatchObject({ pid: Number(readFileSync(pidFile, "utf8")), comm: "sh" });
  // Two pids the journal names that aren't ours any more: one reused (another start time), one with the right start
  // time under another name.
  const reused = stranger();
  const renamed = stranger();
  await store.setRuntimeJournal("a-reap", {
    runnerId: "r1",
    proc: snap.proc,
    descendants: [
      { pid: reused, start: "Thu Jan 1 00:00:00 2026", comm: "sh" },
      { pid: renamed, start: startOf(renamed), comm: "claude" },
    ],
    tasks: [],
    crons: [],
    takenAt: new Date().toISOString(),
  });

  expect(await host.stop(owner, "a-reap")).toEqual({ killedProcesses: 1 });

  expect((await harness.exit).code).not.toBe(0);
  expect(alive(reused)).toBe(true);
  expect(alive(renamed)).toBe(true);
});

const running = (pid: number) => {
  try {
    return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
};

/** The host from now on fails every command whose script has `part`, as a machine out of processes would. */
function failing(s: FakeSshServer, part: string) {
  const shell = s.exec;
  s.exec = (command, channel, script) => {
    if (!script.includes(part)) return shell(command, channel, script);
    channel.stderr.write("fork: Resource temporarily unavailable");
    channel.exit(2);
    channel.end();
  };
  return () => {
    s.exec = shell;
  };
}
/** The listing the reap reads, and the read of a mount's journal entry. */
const LISTING = "lstart=";
const READ_ENTRY = "exit 3";

test.each([
  ["its processes can't be listed", "ps"],
  ["the connection is lost and another session's process keeps the mount", "lost"],
  ["the connection drops between SIGTERM and SIGKILL", "between"],
] as const)("a stop or remove that can't see a process gone fails (%s)", async (_, how) => {
  const { s, c } = await connected();
  const drop = async () => {
    await s.stopListening();
    s.drop();
    await expect.poll(() => c.state.state).not.toBe("ready");
  };
  const journal = new ProcessJournal({
    connection: c,
    remote: true,
    sleep: how === "between" ? drop : async () => {},
  });
  const host = shellHarness(c, {
    journal,
    hosts: { live: () => new Set<string>(), othersLive: () => true },
  });
  const id = `a-see-${how}`;
  const { owner } = await agent(id, `see${how}`);
  const w: Workload = { ...owner, cwd: scratch, driveRoot: scratch, home: scratch };
  // A harness that ignores SIGTERM and SIGHUP, and doesn't read its stdin.
  host.transport(w, shellSpec(owner), [
    "-c",
    'trap "" TERM HUP; while kill -0 "$1" 2>/dev/null; do sleep 0.2; done',
    "sh",
    String(process.pid),
  ]);
  const snap = await host.snapshot?.(undefined, owner.ownerRef);
  if (!snap) throw new Error("no snapshot");
  closers.push(() => running(snap.proc.pid) && process.kill(snap.proc.pid, "SIGKILL"));
  await store.setRuntimeJournal(id, {
    runnerId: "r1",
    proc: snap.proc,
    descendants: [],
    tasks: [],
    crons: [],
    takenAt: new Date().toISOString(),
  });
  if (how === "ps") failing(s, LISTING);
  if (how === "lost") await drop();

  await expect(host.stop(owner, id)).rejects.toThrow();
  await expect(host.remove(owner, { agentId: id })).rejects.toThrow();

  expect(running(snap.proc.pid)).toBe(true);
});

test("a forced remove reaps what the journal names and removes no files", async () => {
  const { c } = await connected();
  const host = shellHarness(c, {
    journal: new ProcessJournal({ connection: c, remote: true, sleep: async () => {} }),
  });
  const { owner } = await agent("a-force", "forced");
  const w: Workload = { ...owner, cwd: scratch, driveRoot: scratch, home: scratch };
  host.transport(w, shellSpec(owner), [
    "-c",
    'while kill -0 "$1" 2>/dev/null; do sleep 0.2; done',
    "sh",
    String(process.pid),
  ]);
  const snap = await host.snapshot?.(undefined, owner.ownerRef);
  if (!snap) throw new Error("no snapshot");
  closers.push(() => running(snap.proc.pid) && process.kill(snap.proc.pid, "SIGKILL"));
  await store.setRuntimeJournal("a-force", {
    runnerId: "r1",
    proc: snap.proc,
    descendants: [],
    tasks: [],
    crons: [],
    takenAt: new Date().toISOString(),
  });

  expect(await host.remove(owner, { force: true })).toBeUndefined();

  expect(running(snap.proc.pid)).toBe(false);
});

const mountJournalOf = (ref: string) => path.join(scratch, ".brownie", "run", `${ref}.mount.json`);

test("a remove after a restart reaps the mount a journal names, and unmounts it before the journal goes", async () => {
  const { s, c } = await connected();
  const { owner, spec } = await agent("a-orphan", "orphan");
  // The server before its restart: its mount runs on, journaled on the host.
  await isolation(c).ensure(spec, new AbortController().signal);
  await expect
    .poll(() => existsSync(mountJournalOf(owner.ownerRef)), { timeout: 10_000 })
    .toBe(true);
  const { pid } = JSON.parse(readFileSync(mountJournalOf(owner.ownerRef), "utf8")) as {
    pid: number;
  };
  expect(alive(pid)).toBe(true);
  const after = isolation(c);
  const scripts = s.scripts.length;

  await after.remove(owner, { agentId: "a-orphan" });

  await expect.poll(() => alive(pid), { timeout: 10_000 }).toBe(false);
  expect(existsSync(mountJournalOf(owner.ownerRef))).toBe(false);
  const ran = s.scripts.slice(scripts);
  const unmount = ran.findIndex((x) => x.includes('"$f" -uz "$m"') && !x.includes("umask"));
  const journalGone = ran.findIndex((x) => x.includes("/bin/rm") && x.includes(".mount.json"));
  expect(unmount).toBeGreaterThan(-1);
  expect(journalGone).toBeGreaterThan(unmount);
});

test("a malformed mount journal is dropped, never reaped, and the start goes on", async () => {
  const { c } = await connected();
  const { owner, spec } = await agent("a-badjournal", "badjournal");
  mkdirSync(path.dirname(mountJournalOf(owner.ownerRef)), { recursive: true });
  writeFileSync(mountJournalOf(owner.ownerRef), '{"pid":5}');

  await isolation(c).ensure(spec, new AbortController().signal);

  await expect
    .poll(() => readFileSync(mountJournalOf(owner.ownerRef), "utf8"), { timeout: 10_000 })
    .toContain('"comm"');
});

/** A mount left by a server that restarted: journaled on the host, still running, held by no isolation here. */
async function orphanMount(c: SshConnection, id: string, handle: string) {
  const { owner, spec } = await agent(id, handle);
  await isolation(c).ensure(spec, new AbortController().signal);
  await expect
    .poll(() => existsSync(mountJournalOf(owner.ownerRef)), { timeout: 10_000 })
    .toBe(true);
  const journal = readFileSync(mountJournalOf(owner.ownerRef), "utf8");
  const { pid } = JSON.parse(journal) as { pid: number };
  closers.push(() => running(pid) && process.kill(pid, "SIGKILL"));
  const kept = () => readFileSync(mountJournalOf(owner.ownerRef), "utf8") === journal;
  return { owner, spec, pid, kept };
}

test.each([
  ["its processes can't be listed", LISTING],
  ["its journal entry can't be read", READ_ENTRY],
])(
  "a stop that can't check a mount left behind fails and keeps its entry (%s)",
  async (_, part) => {
    const { s, c } = await connected();
    const m = await orphanMount(c, `a-keep-${part.length}`, `keep${part.length}`);
    const host = isolation(c);
    const repaired = failing(s, part);

    await expect(host.stop(m.owner, m.spec.agentId)).rejects.toThrow("couldn't");

    expect(running(m.pid)).toBe(true);
    expect(m.kept()).toBe(true);
    // Tried again once the machine answers.
    repaired();
    await host.stop(m.owner, m.spec.agentId);
    await expect.poll(() => running(m.pid), { timeout: 10_000 }).toBe(false);
    expect(existsSync(mountJournalOf(m.owner.ownerRef))).toBe(false);
  },
);

test("a stop over a lost connection fails, though the home folder is still known", async () => {
  const { s, c } = await connected();
  const m = await orphanMount(c, "a-lost", "loser");
  // The connection may go on answering for the home it read: the stop must not depend on that throwing.
  vi.spyOn(c, "homeDir").mockReturnValue(scratch);
  closers.push(() => vi.restoreAllMocks());
  await s.stopListening();
  s.drop();
  await expect.poll(() => c.state.state).not.toBe("ready");

  await expect(isolation(c).stop(m.owner, m.spec.agentId)).rejects.toThrow();

  expect(m.kept()).toBe(true);
});

test("a stop that can't check the mount still reaps the agent's processes, then fails", async () => {
  const { s, c } = await connected();
  const journal = new ProcessJournal({ connection: c, remote: true, sleep: async () => {} });
  const host = shellHarness(c, { journal });
  const { owner } = await agent("a-both", "bother");
  const harness = harnessOn(host, owner);
  const snap = await host.snapshot?.(undefined, owner.ownerRef);
  if (!snap) throw new Error("no snapshot");
  await store.setRuntimeJournal("a-both", {
    runnerId: "r1",
    proc: snap.proc,
    descendants: [],
    tasks: [],
    crons: [],
    takenAt: new Date().toISOString(),
  });
  failing(s, READ_ENTRY);

  await expect(host.stop(owner, "a-both")).rejects.toThrow("couldn't");

  expect((await harness.exit).code).not.toBe(0);
});

test.each([
  ["its processes can't be listed", LISTING],
  ["its journal entry can't be read", READ_ENTRY],
])("a start is refused while an old mount can't be checked (%s)", async (_, part) => {
  const { s, c } = await connected();
  const m = await orphanMount(c, `a-refuse-${part.length}`, `refuse${part.length}`);
  failing(s, part);

  await expect(isolation(c).ensure(m.spec, new AbortController().signal)).rejects.toThrow(
    "The drive couldn't be mounted.",
  );

  expect(running(m.pid)).toBe(true);
  expect(m.kept()).toBe(true);
});

test("a start goes on when an old mount's process is gone and only its unmount fails", async () => {
  const { s, c } = await connected();
  const m = await orphanMount(c, "a-nounmount", "nounmount");
  process.kill(m.pid, "SIGKILL");
  await expect.poll(() => running(m.pid)).toBe(false);
  // A real mount's end leaves an empty folder; the fake one killed here leaves its files.
  rmSync(path.join(scratch, ".brownie", "drive", m.owner.ownerRef), { recursive: true });
  // The unmount of what's left there, not the mount point's preparation (which unmounts too).
  failing(s, '  "$f" -uz "$m"\nfi');

  await isolation(c).ensure(m.spec, new AbortController().signal);

  await expect.poll(m.kept, { timeout: 10_000 }).toBe(false);
  // The mount this start made.
  const { pid } = JSON.parse(readFileSync(mountJournalOf(m.owner.ownerRef), "utf8")) as {
    pid: number;
  };
  closers.push(() => running(pid) && process.kill(pid, "SIGKILL"));
});

test("a start waits for a stop still reaping an old mount, so the stop never unmounts the new one", async () => {
  const { c } = await connected();
  const m = await orphanMount(c, "a-race", "race");
  // The stop's reap is held between its SIGTERM and its next look, long enough for a start to come in.
  let release = () => {};
  let held = false;
  const journal = new ProcessJournal({
    connection: c,
    remote: true,
    sleep: () => {
      if (held) return Promise.resolve();
      held = true;
      return new Promise<void>((r) => {
        release = r;
      });
    },
  });
  const host = isolation(c, { journal });
  const stopping = host.stop(m.owner, m.spec.agentId);
  await expect.poll(() => held).toBe(true);
  await expect.poll(() => running(m.pid)).toBe(false);
  // A real mount's end leaves an empty folder; the fake one leaves its files.
  rmSync(path.join(scratch, ".brownie", "drive", m.owner.ownerRef), { recursive: true });

  const starting = host.ensure(m.spec, new AbortController().signal);
  await new Promise((r) => setTimeout(r, 3000));
  release();
  await Promise.all([stopping, starting]);

  const file = mountJournalOf(m.owner.ownerRef);
  await expect.poll(() => existsSync(file), { timeout: 10_000 }).toBe(true);
  const { pid } = JSON.parse(readFileSync(file, "utf8")) as { pid: number };
  closers.push(() => running(pid) && process.kill(pid, "SIGKILL"));
  expect(pid).not.toBe(m.pid);
  expect(running(pid)).toBe(true);
});

test.each([
  ["its processes can't be listed", LISTING],
  ["its journal entry can't be read", READ_ENTRY],
])("a mount that couldn't be checked isn't reported as ended (%s)", async (_, part) => {
  const { s, c } = await connected();
  const m = await orphanMount(c, `a-ended-${part.length}`, `ended${part.length}`);
  const host = isolation(c);
  const repaired = failing(s, part);

  const stopping = host.stop(m.owner, m.spec.agentId).catch((err: unknown) => err);
  // Asked while the stop still runs, and after it.
  expect(await host.mountEnded(m.owner)).toBe(false);
  expect(await stopping).toBeInstanceOf(Error);
  expect(c.state.state).toBe("ready");
  expect(await host.mountEnded(m.owner)).toBe(false);

  repaired();
  await host.stop(m.owner, m.spec.agentId);
  expect(await host.mountEnded(m.owner)).toBe(true);
});

/** Where this server's `bwn` lands on the host (sid6 `abc123`). */
const remoteBwn = () => path.join(scratch, ".brownie", "bin", "abc123", "bwn");

test("an SSH Host start writes this server's bwn to the remote and skips it when unchanged", async () => {
  const { s, c } = await connected();
  const bundle = cliBundle("#!/bin/sh\necho bwn-one\n");
  const host = isolation(c, { cliBundle: bundle });
  const first = await agent("a-bwn1", "bwnone");
  const second = await agent("a-bwn2", "bwntwo");

  await host.ensure(first.spec, new AbortController().signal);
  expect(readFileSync(remoteBwn(), "utf8")).toBe("#!/bin/sh\necho bwn-one\n");
  expect(statSync(remoteBwn()).mode & 0o777).toBe(0o755);
  expect(statSync(path.dirname(remoteBwn())).mode & 0o777).toBe(0o700);
  // It reached the host on stdin: no command line carried it.
  expect(s.commands.join("\n")).not.toContain("bwn-one");
  expect(s.scripts.join("\n")).not.toContain("bwn-one");
  const written = statSync(remoteBwn()).ino;

  // Unchanged: the next start keeps the file it finds.
  await host.ensure(second.spec, new AbortController().signal);
  expect(statSync(remoteBwn()).ino).toBe(written);

  // A rebuilt bundle replaces it at the next start.
  writeFileSync(bundle, "#!/bin/sh\necho bwn-two-rebuilt\n");
  await host.ensure(first.spec, new AbortController().signal);
  expect(readFileSync(remoteBwn(), "utf8")).toBe("#!/bin/sh\necho bwn-two-rebuilt\n");
  expect(readdirSync(path.dirname(remoteBwn()))).toEqual(["bwn"]);
});

test("a start whose bwn can't be written to the host fails naming the host and the reason", async () => {
  const { s, c } = await connected();
  const host = isolation(c, { cliBundle: cliBundle("#!/bin/sh\necho bwn-one\n") });
  const { spec } = await agent("a-bwnfail", "bwnfail");
  const shell = s.exec;
  s.exec = (command, channel, script) => {
    if (!script.includes("the written bwn does not match")) return shell(command, channel, script);
    channel.stderr.write("/bin/cat: write error: No space left on device");
    channel.exit(1);
    channel.end();
  };

  await expect(host.ensure(spec, new AbortController().signal)).rejects.toThrow(
    "Brownie couldn't set up gpu-box for this agent: /bin/cat: write error: No space left on device.",
  );
});

test("an SSH Host agent's bwn is this server's, found on its PATH", async () => {
  const { c } = await connected();
  const host = isolation(c, { cliBundle: cliBundle("#!/bin/sh\necho this-server\n") });
  const { spec } = await agent("a-bwnpath", "bwnpath");

  const w = await host.ensure(spec, new AbortController().signal);

  expect(host.paths(spec.ownerRef).bwn).toBe(remoteBwn());
  const r = await host.runAsAgent(w, ["bwn"], { env: {}, timeoutMs: 10_000 });
  expect(r.stdout.trim()).toBe("this-server");
});

/** Answers `node --version` as a host with that Node.js would (`undefined`: none); every other command runs as usual. */
function nodeSays(s: FakeSshServer, version: string | undefined) {
  const shell = s.exec;
  s.exec = (command, channel, script) => {
    if (!script.includes("'node' '--version'")) return shell(command, channel, script);
    if (version === undefined) channel.stderr.write("sh: 1: node: not found\n");
    else channel.write(`${version}\n`);
    channel.exit(version === undefined ? 127 : 0);
    channel.end();
  };
}

const SUPPORTED_SYSTEMS = {
  text: "Supported systems",
  url: "https://runbrownie.com/self-hosting/ssh-runners/#ssh-host-requirements",
};

test.each([
  ["v20.11.0", "failed", "gpu-box has Node.js 20.11.0; Brownie needs 24 or later."],
  [undefined, "failed", "gpu-box has no Node.js; Brownie needs Node.js 24 or later."],
  ["v24.0.0", "ok", "Node.js"],
  ["v25.2.1", "ok", "Node.js"],
])(
  "Node older than 24 fails its row with the version found (%s)",
  async (version, status, title) => {
    const { s, c } = await connected();
    nodeSays(s, version);

    const rows = await isolation(c, { mindmountBin: "/nonexistent/mindmount" }).check();

    expect(rows.find((r) => r.id === "node")).toEqual({
      id: "node",
      name: "Node.js",
      status,
      title,
      ...(status === "failed" ? { link: SUPPORTED_SYSTEMS } : {}),
    });
  },
);

/** Answers `ldd --version` as a host with that glibc would; every other command runs as usual. */
function lddSays(s: FakeSshServer, firstLine: string) {
  const shell = s.exec;
  s.exec = (command, channel, script) => {
    if (!script.includes("ldd")) return shell(command, channel, script);
    channel.write(`${firstLine}\nCopyright (C) 2020 Free Software Foundation, Inc.\n`);
    channel.exit(0);
    channel.end();
  };
}

test.each([
  [
    "ldd (Ubuntu GLIBC 2.31-0ubuntu9.9) 2.31",
    "failed",
    "gpu-box has glibc 2.31; it needs 2.35 or later.",
  ],
  ["no glibc version", "failed", "gpu-box has no glibc; it needs 2.35 or later."],
  ["ldd (Ubuntu GLIBC 2.35-0ubuntu3.8) 2.35", "ok", "glibc"],
  ["ldd (GNU libc) 2.40", "ok", "glibc"],
])("an old glibc fails its row with the version found (%s)", async (line, status, title) => {
  const { s, c } = await connected();
  lddSays(s, line);

  // No mindmount there: the fake one serves on any argument, so its row would wait out its timeout.
  const rows = await isolation(c, { mindmountBin: "/nonexistent/mindmount" }).check();

  expect(rows.find((r) => r.id === "glibc")).toEqual({
    id: "glibc",
    name: "glibc",
    status,
    title,
    ...(status === "failed" ? { link: SUPPORTED_SYSTEMS } : {}),
  });
});

test.each([
  ["the other is installed", true, "warning"],
  ["neither is", false, "failed"],
] as const)(
  "a missing harness is a warning when the other is installed and a failure when neither is (%s)",
  async (_, claudeThere, codexStatus) => {
    const { c } = await connected();
    const claude = path.join(scratch, "claude");
    writeFileSync(claude, "#!/bin/sh\necho 2.1.0\n", { mode: 0o755 });
    const host = isolation(c, {
      mindmountBin: "/nonexistent/mindmount",
      installs: {
        harnesses: [
          { id: "claude", bin: claudeThere ? claude : "/nonexistent/claude" },
          { id: "codex", bin: "/nonexistent/codex" },
        ],
        user: USER,
      },
    });

    const rows = await host.check();

    expect(rows.find((r) => r.id === "harness_claude")?.status).toBe(claudeThere ? "ok" : "failed");
    expect(rows.find((r) => r.id === "harness_codex")).toMatchObject({
      status: codexStatus,
      title: `${HARNESSES.codex.label} isn't installed for ${USER}.`,
    });
  },
);

test("an SSH Host's paths home is the agent's own home, the HOME its processes run with", async () => {
  const { c } = await connected();
  const host = isolation(c);
  const { spec } = await agent("a-pathshome", "pathshome");

  const w = await host.ensure(spec, new AbortController().signal);

  expect(host.paths(spec.ownerRef).home).toBe(homeOf(spec.ownerRef));
  // The SSH user's real home is there too, for a deny rule's `~/`.
  expect(host.paths(spec.ownerRef).realHome).toBe(scratch);
  expect(w.home).toBe(host.paths(spec.ownerRef).home);
});

/** The token timers that run, by handle (`tokenClock`): the SSH client's own keepalive keeps the real clock. */
const tokenTimers = new Map<unknown, () => void>();

/** Token timers tick only by `signedInAnHour` from here on, and every token signed is in the list this returns. */
function tokenClock() {
  const { setInterval, clearInterval } = globalThis;
  vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms: number) => {
    const timer = setInterval(fn, ms);
    if (ms === TOKEN_ROTATE_MS) tokenTimers.set(timer, fn);
    return timer;
  }) as typeof globalThis.setInterval);
  vi.spyOn(globalThis, "clearInterval").mockImplementation((timer) => {
    tokenTimers.delete(timer);
    clearInterval(timer);
  });
  closers.push(() => {
    vi.restoreAllMocks();
    tokenTimers.clear();
  });
  const signed: string[] = [];
  const tokens = {
    workload: (id: string) => {
      signed.push(id);
      return `token-${signed.length}`;
    },
  };
  return { signed, tokens };
}

/** 60 minutes pass for the token timers that run; how many of `signed` they added. */
async function signedInAnHour(signed: string[]) {
  const before = signed.length;
  for (let i = 0; i < (60 * 60_000) / TOKEN_ROTATE_MS; i++) {
    for (const tick of [...tokenTimers.values()]) tick();
    await new Promise((r) => setTimeout(r, 300)); // the owner's row is read, and the file written on the host
  }
  return signed.length - before;
}

/** An agent's runtime over the real SSH Host isolation, started and idle. */
async function runningAgent(
  s: FakeSshServer,
  c: SshConnection,
  o: Parameters<typeof isolation>[1] = {},
) {
  const { signed, tokens } = tokenClock();
  const h = new RuntimeHarness();
  await h.setup();
  closers.push(() => h.close());
  const host = isolation(c, { store: h.store, tokens, trackProcesses: false, ...o });
  await h.makeRuntime({
    runner: { id: "r1", name: "gpu-box", connection: c, isolation: host },
  });
  await h.send("hi");
  await h.answeredTurn("sess-1");
  const ref = await h.store.refOfAgent(h.agentId);
  // The fake mount leaves its files in the folder; a real one's end leaves it empty for the next mount.
  const shell = s.exec;
  s.exec = (command, channel, script) => {
    if (script.includes("not empty and not a mount"))
      for (const name of readdirSync(host.paths(ref).driveRoot))
        rmSync(path.join(host.paths(ref).driveRoot, name), { recursive: true });
    shell(command, channel, script);
  };
  const file = (name: string) => path.join(scratch, ".brownie", "run", `${ref}.${name}`);
  return {
    h,
    signed,
    mountPid: () => Number(readFileSync(path.join(scratch, ".brownie", "run", `${ref}-mount.pid`))),
    token: () => (existsSync(file("token")) ? readFileSync(file("token"), "utf8") : undefined),
    /** What the archive does with the runtime once its row is written. */
    archive: async () => {
      await h.t.sql`update agents set archived_at = now() where id = ${h.agentId}`;
      h.rt.markArchived();
      await h.rt.stop();
      await h.rt.stopArchivedWorkload();
    },
    restoreAndStart: async () => {
      await h.t.sql`update agents set archived_at = null where id = ${h.agentId}`;
      await h.rt.reload();
      const starts = h.driver.starts.length;
      await h.send("again");
      await vi.waitFor(() => expect(h.driver.starts).toHaveLength(starts + 1), { timeout: 40_000 });
      await h.rt.settled();
    },
  };
}

test.each(["running", "asleep"] as const)(
  "archived while %s, an SSH Host agent's mount and tokens end, and a restore brings both back",
  async (how) => {
    const { s, c } = await connected();
    const a = await runningAgent(s, c);
    const pid = a.mountPid();
    expect(alive(pid)).toBe(true);
    expect(await signedInAnHour(a.signed)).toBe(2);
    if (how === "asleep") {
      await a.h.rt.hibernate("warm_window");
      await a.h.rt.settled();
      expect(alive(pid)).toBe(true);
    }

    await a.archive();

    expect(await a.h.rt.archivedAndStopped()).toBe(true);
    expect(alive(pid)).toBe(false);
    expect(a.token()).toBeUndefined();
    expect(await signedInAnHour(a.signed)).toBe(0);

    const before = a.signed.length;
    await a.restoreAndStart();
    expect(alive(a.mountPid())).toBe(true);
    expect(a.signed).toHaveLength(before + 1);
    expect(a.token()).toBe(`token-${a.signed.length}`);
    expect(await signedInAnHour(a.signed)).toBe(2);
  },
  60_000,
);

test.each(["asleep", "with work cut short"] as const)(
  "an archive of an agent %s doesn't wait for an SSH machine that stopped answering; a restore mounts again once it answers",
  async (how) => {
    const { s, c } = await connected();
    const a = await runningAgent(s, c, { mountStopMs: 200 });
    const pid = a.mountPid();
    if (how === "asleep") await a.h.rt.hibernate("warm_window");
    else
      a.h.driver.last.emit(
        ev.taskStarted("t1", { callId: "u1" }),
        ev.background([{ taskId: "t1", description: "job" }]),
      );
    await a.h.rt.settled();
    // Every command is taken and never answered.
    const shell = s.exec;
    s.exec = () => {};
    // The archive's own limit, and what is left of it, sooner.
    const setTimeout_ = globalThis.setTimeout;
    const timer = vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation(((fn: () => void, ms = 0) =>
        setTimeout_(
          fn,
          ms > ARCHIVED_STOP_MS - 1000 && ms <= ARCHIVED_STOP_MS ? 300 : ms,
        )) as typeof globalThis.setTimeout);

    const began = Date.now();
    await a.archive();

    expect(Date.now() - began).toBeLessThan(3000);
    timer.mockRestore();
    expect(alive(pid)).toBe(true);
    expect(await signedInAnHour(a.signed)).toBe(0);

    s.exec = shell;
    const before = a.signed.length;
    await a.restoreAndStart();
    await vi.waitFor(() => expect(a.mountPid()).not.toBe(pid));
    expect(alive(a.mountPid())).toBe(true);
    expect(a.signed).toHaveLength(before + 1);
    expect(a.token()).toBe(`token-${a.signed.length}`);
    expect(await signedInAnHour(a.signed)).toBe(2);
  },
  60_000,
);

test("an archive with the SSH connection lost succeeds, and nothing is signed after it", async () => {
  const { s, c } = await connected();
  const a = await runningAgent(s, c);
  await c.close();
  await a.archive();
  // Its mount may still run there and save, so its lists wait their 15 s.
  expect(await a.h.rt.archivedAndStopped()).toBe(false);
  expect(await signedInAnHour(a.signed)).toBe(0);
}, 60_000);

test("an SSH Host signs only for an owner that is live, read at each token", async () => {
  const { c } = await connected();
  const { signed, tokens } = tokenClock();
  const hosts = new WorkspaceHosts();
  const host = isolation(c, { tokens, hosts });
  const { owner, spec } = await agent("a-live", "liver");
  hosts.acquire(owner.ownerId, owner.ownerId);
  hosts.acquire(owner.ownerId, "session-1");
  hosts.acquire(owner.ownerId, "session-2");
  await host.ensure(spec, new AbortController().signal);

  // One session is archived: the mount and its tokens stay for the others.
  await host.stop(owner, "session-1");
  hosts.release(owner.ownerId, "session-1");
  expect(await signedInAnHour(signed)).toBe(2);

  await t.sql`update agents set archived_at = now() where id = 'a-live'`;
  expect(await signedInAnHour(signed)).toBe(0);
  await expect(host.ensure(spec, new AbortController().signal)).rejects.toThrow("is archived");
  await t.sql`update agents set archived_at = null where id = 'a-live'`;
  expect(await signedInAnHour(signed)).toBe(2);
  const before = signed.length;
  await expect(
    host.ensure({ ...spec, ownerId: "nobody" }, new AbortController().signal),
  ).rejects.toThrow("No agent nobody");
  expect(signed).toHaveLength(before);
  hosts.release(owner.ownerId, "session-2");
  await host.stop(owner, owner.ownerId);
}, 60_000);

test.each(["read", "written"] as const)(
  "a token being %s when an SSH Host's mount ends leaves no token file",
  async (step) => {
    const { s, c } = await connected();
    tokenClock();
    let hold = false;
    let reached = false;
    let go = () => {};
    const held = new Promise<void>((r) => {
      go = r;
    });
    const wait = async () => {
      hold = false;
      reached = true;
      await held;
    };
    const slowStore = {
      agentByIdSystem: async (id: string) => {
        if (hold && step === "read") await wait();
        return store.agentByIdSystem(id);
      },
      listAgents: store.listAgents.bind(store),
    };
    const host = isolation(c, { store: slowStore as never });
    const { owner, spec } = await agent(`a-late-${step}`, `late${step}`);
    await host.ensure(spec, new AbortController().signal);
    const file = path.join(scratch, ".brownie", "run", `${owner.ownerRef}.token`);
    expect(existsSync(file)).toBe(true);
    const shell = s.exec;
    s.exec = (command, channel, script) => {
      if (hold && step === "written" && script.includes("/bin/mv -f") && script.includes(".token"))
        void wait().then(() => shell(command, channel, script));
      else shell(command, channel, script);
    };

    hold = true;
    for (const tick of [...tokenTimers.values()]) tick();
    await vi.waitFor(() => expect(reached).toBe(true));
    const stopping = host.stop(owner, owner.ownerId);
    setTimeout(go, 1000);
    await stopping;
    await held;
    await new Promise((r) => setTimeout(r, 500));
    expect(existsSync(file)).toBe(false);
  },
  30_000,
);
