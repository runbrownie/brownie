import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createFakeClaude } from "@brownie/harness/testing";
import { afterEach, expect, test, vi } from "vitest";
import { WorkspaceHosts } from "../runtime/workspace-host.ts";
import { makeTestApp, runtimeOf } from "../test/helpers.ts";
import { SshHostIsolation } from "./isolation/ssh-host.ts";
import { ed25519KeyPair } from "./key-pair.ts";
import { fakeMindmount } from "./testing/fake-mindmount.ts";
import { makeHostKey, startFakeSshServer } from "./testing/fake-ssh-server.ts";

// #495, end to end: a real process on a (fake) SSH machine whose connection to Brownie is lost.

// Each test starts a server and a process and waits for a lost connection to come back.
vi.setConfig({ testTimeout: 120_000 });

const PATH = process.env.PATH;
const closers: (() => unknown)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of closers.splice(0).reverse()) await close();
  process.env.PATH = PATH;
});

const alive = (pid: number) => {
  try {
    return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
};

/**
 * One agent `@dev` on an SSH Host runner, its process running a turn that outlives the connection: it ignores the
 * hang-up and its broken output, as a Claude busy with a long tool call does.
 */
async function world() {
  const dir = mkdtempSync(path.join(tmpdir(), "ssh-lost-"));
  const ignoreHangUp = path.join(dir, "ignore-hang-up.mjs");
  writeFileSync(
    ignoreHangUp,
    'process.on("SIGHUP", () => {});\nprocess.stdout.on("error", () => {});\nprocess.stderr.on("error", () => {});\n',
  );
  const fake = createFakeClaude({
    scenario: {
      onUser: [
        { emit: { fixture: "interrupt-then-message", lines: [1, 3] } },
        { longTool: 600_000 },
      ],
    },
    env: { NODE_OPTIONS: `--import ${ignoreHangUp}` },
  });
  const bin = path.dirname(fake.bin);
  const mindmount = path.join(bin, "mindmount");
  fakeMindmount(bin);
  // As after a real unmount, the mount point is empty once the fake mount ends, so the next start accepts it.
  const emptied = 'rm -rf "$mp/agents" "$mp/.mindmount"';
  const trapped = readFileSync(mindmount, "utf8").replace(
    "exit 0' TERM",
    `${emptied}; exit 0' TERM`,
  );
  writeFileSync(mindmount, `${trapped}${emptied}\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${PATH}`;

  const pids = () =>
    (fake.log() as { kind: string; pid: number }[])
      .filter((e) => e.kind === "start")
      .map((e) => e.pid);
  const mounts = () =>
    readdirSync("/proc")
      .filter((d) => /^\d+$/.test(d))
      .filter((d) => {
        try {
          return readFileSync(`/proc/${d}/cmdline`, "utf8").split("\0")[1] === mindmount;
        } catch {
          return false;
        }
      })
      .map(Number);

  const ssh = await startFakeSshServer({
    hostKey: makeHostKey("ed25519"),
    user: "ubuntu",
    authorizedKey: ed25519KeyPair().public,
    home: dir,
  });
  const bundle = path.join(bin, "bwn.js");
  writeFileSync(bundle, "#!/bin/sh\necho bwn\n");
  // The machine's checks (FUSE and its configuration) are this computer's, not the subject here.
  vi.spyOn(SshHostIsolation.prototype, "check").mockResolvedValue([]);
  const env = { BROWNIE_CLI_BUNDLE: bundle, BROWNIE_DRIVE_SOCKET: path.join(dir, "drive.sock") };
  const t = await makeTestApp({ env });
  let app = t.app;
  closers.push(async () => {
    for (const pid of [...pids(), ...mounts()]) if (alive(pid)) process.kill(pid, "SIGKILL");
    await app.close();
    await ssh.close();
    await t.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const { cookie } = await t.signUpUser();
  const call = async (method: "POST" | "GET" | "DELETE", url: string, payload?: object) => {
    const r = await app.inject({
      method,
      url,
      headers: { cookie },
      ...(payload ? { payload } : {}),
    });
    return { code: r.statusCode, body: r.body ? r.json() : undefined };
  };
  const added = await call("POST", "/api/runners", {
    host: "127.0.0.1",
    port: ssh.port,
    user: "ubuntu",
    name: "gpu-box",
    isolation: "host",
    acknowledgedRisk: true,
  });
  ssh.authorize(added.body.publicKey);
  const offered = await call("POST", "/api/runners/gpu-box/host-key");
  const trusted = await call("POST", "/api/runners/gpu-box/trust", { sha256: offered.body.sha256 });
  expect(trusted.body.state).toBe("ready");
  await t.seedAgent({ handle: "dev", yaml: { runner: "gpu-box" } });
  const ref = t.seededRef("dev");

  const row = async () => {
    const [r] = await t.sql`
      select a.status, a.error_kind, a.runtime_journal, a.archived_at
      from agents a join principals p on p.id = a.id where p.handle = 'dev'`;
    return r as {
      status: string;
      error_kind: string | null;
      runtime_journal: { proc?: { pid: number } } | null;
      archived_at: Date | null;
    };
  };
  const events = async () =>
    (
      (await call("GET", `/api/agents/${ref}/events`)).body.events as {
        event: { type: string };
      }[]
    ).map((e) => e.event.type);
  const send = () => call("POST", "/api/messages", { to: [ref], body: "hi", urgent: false });
  const until = (check: () => Promise<void> | void, timeout = 60_000) =>
    vi.waitFor(check, { timeout, interval: 200 });

  return {
    ssh,
    t,
    app: () => app,
    /** Brownie stops and starts again on the same database. */
    restart: async () => {
      await app.close();
      app = (await t.reopen({ env })).app;
    },
    ref,
    call,
    row,
    events,
    send,
    until,
    pids,
    mounts,
    living: () => pids().filter(alive),
    /** Sends a message and waits until the process it started is journaled and in its turn. */
    start: async () => {
      await send();
      await until(async () => {
        expect((await row()).runtime_journal?.proc).toBeDefined();
        const stdin = (fake.log() as { kind: string; line?: string }[]).filter(
          (e) => e.kind === "stdin",
        );
        expect(stdin.some((e) => JSON.parse(e.line ?? "{}").type === "user")).toBe(true);
      });
    },
    /** The connection is lost and the machine refuses new ones; resolves once Brownie has given up on the agent. */
    offline: async () => {
      await ssh.stopListening();
      ssh.drop();
      await until(async () => expect((await row()).error_kind).toBe("stop_failed"));
    },
    online: async () => {
      await ssh.listenAgain();
      // Connects now, rather than at the next step of the reconnect backoff.
      await call("POST", "/api/runners/gpu-box/connect");
      await until(() => expect(app.runners.status("gpu-box").state).toBe("ready"), 90_000);
    },
  };
}

test("an agent's process left by a lost connection is stopped on reconnect, and nothing runs until there's work", async () => {
  const w = await world();
  await w.start();
  await w.offline();
  expect(w.living()).toHaveLength(1);

  await w.online();

  await w.until(async () => {
    expect(await w.row()).toMatchObject({
      status: "hibernated",
      error_kind: null,
      runtime_journal: null,
    });
  });
  expect(w.living()).toEqual([]);
  expect(w.mounts()).toEqual([]);
  // A wake would be under way by now.
  await new Promise((r) => setTimeout(r, 2000));
  expect(w.pids()).toHaveLength(1);

  await w.send();
  await w.until(() => expect(w.pids()).toHaveLength(2));
  expect(w.living()).toEqual([w.pids()[1]]);
});

test("a message waiting for the agent starts its one new process after the reap", async () => {
  const w = await world();
  await w.start();
  await w.offline();
  await w.send();

  await w.online();

  await w.until(() => expect(w.pids()).toHaveLength(2));
  await w.until(async () => expect((await w.row()).runtime_journal?.proc).toBeDefined());
  expect(w.living()).toEqual([w.pids()[1]]);
});

test("a lost process is stopped on reconnect while another session of its workspace is live", async () => {
  const w = await world();
  await w.start();
  // Stands in for a second live session: all it changes is that the stop leaves the workspace's mount alone.
  vi.spyOn(WorkspaceHosts.prototype, "othersLive").mockReturnValue(true);
  await w.offline();
  expect(w.living()).toHaveLength(1);

  await w.online();

  await w.until(() => expect(w.living()).toEqual([]));
  await w.until(async () => expect((await w.row()).error_kind).toBeNull());
});

test("an agent archived while its machine is offline is reaped on reconnect and not woken", async () => {
  const w = await world();
  await w.start();
  await w.offline();
  await w.send();
  await w.call("POST", `/api/agents/${w.ref}/archive`, { confirm: true });
  await w.until(async () => expect((await w.row()).archived_at).not.toBeNull());
  expect((await w.call("DELETE", "/api/runners/gpu-box")).code).toBe(409);

  await w.online();

  await w.until(async () => {
    expect(await w.row()).toMatchObject({ error_kind: null, runtime_journal: null });
  });
  expect(w.living()).toEqual([]);
  expect(w.mounts()).toEqual([]);
  // A wake would be under way by now.
  await new Promise((r) => setTimeout(r, 2000));
  expect(w.pids()).toHaveLength(1);
});

test("an agent terminated while its machine is offline is reaped on reconnect", async () => {
  const w = await world();
  await w.start();
  await w.offline();
  const rt = await runtimeOf(w.app(), "dev");
  if (!rt) throw new Error("no runtime");
  // A seeded agent is persistent, which the API refuses to terminate; spawned ones are what this covers.
  await w.t.sql`update agents set kind = 'ephemeral' where id = ${rt.agent.id}`;
  rt.agent = { ...rt.agent, kind: "ephemeral" };
  await w.app().terminator.terminate(rt.agent.id, null);

  await w.online();

  await w.until(() => expect(w.living()).toEqual([]));
  expect(w.mounts()).toEqual([]);
});

test("a reap that fails after the reconnect leaves the agent as it was, reported once", async () => {
  const w = await world();
  await w.start();
  await w.offline();
  const errors = async () => (await w.events()).filter((e) => e === "error").length;
  const reported = await errors();
  // The machine comes back unable to list its processes.
  const shell = w.ssh.exec;
  let listings = 0;
  w.ssh.exec = (command, channel, script) => {
    if (!script.includes("lstart=")) return shell(command, channel, script);
    listings += 1;
    channel.exit(2);
    channel.end();
  };

  await w.online();

  // The runner's reconcile and the recovery each look, and look again.
  await w.until(() => expect(listings).toBeGreaterThanOrEqual(4));
  await new Promise((r) => setTimeout(r, 1000));
  expect(await w.row()).toMatchObject({ status: "errored", error_kind: "stop_failed" });
  expect((await w.row()).runtime_journal?.proc).toBeDefined();
  expect(await errors()).toBe(reported);
  expect(w.living()).toHaveLength(1);
});

test("a connection lost while the agent is being stopped still counts its process as left", async () => {
  const w = await world();
  await w.start();
  const rt = await runtimeOf(w.app(), "dev");
  // The stop waits for the process to exit; the connection is lost first.
  const archiving = w.call("POST", `/api/agents/${w.ref}/archive`, { confirm: true });
  await w.until(async () => expect((await w.row()).archived_at).not.toBeNull());
  expect(w.living()).toHaveLength(1);
  await w.offline();
  await archiving;
  expect((await w.row()).runtime_journal?.proc).toBeDefined();
  expect(rt).toBeDefined();

  await w.online();

  await w.until(() => expect(w.living()).toEqual([]));
});

test("a recovery settles an agent marked stop_failed behind its runtime, and wakes one left without error", async () => {
  const w = await world();
  const rt = await runtimeOf(w.app(), "dev");
  const [runner] = await w.t.sql`select id from runners where name = 'gpu-box'`;
  if (!rt || !runner) throw new Error("no runtime or runner");
  // As a failed removal of a moved agent records it: in the database only.
  await w.t
    .sql`update agents set status = 'errored', error_kind = 'stop_failed' where id = ${rt.agent.id}`;
  const journal = {
    runnerId: runner.id,
    proc: { pid: 999_999_999, start: "Thu Jan 1 00:00:00 2026", comm: "claude" },
    tasks: [],
    crons: [],
    takenAt: new Date().toISOString(),
  };
  await w.t
    .sql`update agents set runtime_journal = ${JSON.stringify(journal)}::text::jsonb where id = ${rt.agent.id}`;

  await rt.recover(runner.id as string);

  expect(await w.row()).toMatchObject({
    status: "hibernated",
    error_kind: null,
    runtime_journal: null,
  });
  expect(w.pids()).toEqual([]);
});

test.each(["offline", "back"] as const)(
  "Brownie restarted while the machine is offline stops the process once it can (machine %s at the start)",
  async (machine) => {
    const w = await world();
    await w.start();
    await w.offline();
    if (machine === "back") await w.ssh.listenAgain();

    await w.restart();
    if (machine === "offline") {
      expect(w.living()).toHaveLength(1);
      await w.ssh.listenAgain();
    }

    await w.until(async () => {
      expect(await w.row()).toMatchObject({
        status: "hibernated",
        error_kind: null,
        runtime_journal: null,
      });
    }, 90_000);
    expect(w.living()).toEqual([]);
  },
);

test("an agent restored while its machine is offline keeps its new process and mount", async () => {
  const w = await world();
  await w.start();
  await w.offline();
  await w.call("POST", `/api/agents/${w.ref}/archive`, { confirm: true });
  await w.until(async () => expect((await w.row()).archived_at).not.toBeNull());
  expect((await w.call("POST", `/api/agents/${w.ref}/unarchive`)).code).toBeLessThan(300);

  await w.online();
  await w.until(() => expect(w.living()).toEqual([]));
  await w.send();

  await w.until(() => expect(w.pids()).toHaveLength(2));
  await w.until(async () => expect((await w.row()).runtime_journal?.proc).toBeDefined());
  await new Promise((r) => setTimeout(r, 3000));
  expect(w.living()).toEqual([w.pids()[1]]);
  expect(w.mounts()).toHaveLength(1);
});

test("a recovery leaves a journal that names processes on another runner", async () => {
  const w = await world();
  const rt = await runtimeOf(w.app(), "dev");
  const [runner] = await w.t.sql`select id from runners where name = 'gpu-box'`;
  if (!rt || !runner) throw new Error("no runtime or runner");
  const journal = {
    runnerId: "00000000-0000-4000-8000-0000000000b2",
    proc: { pid: 999_999_999, start: "Thu Jan 1 00:00:00 2026", comm: "claude" },
    tasks: [],
    crons: [],
    takenAt: new Date().toISOString(),
  };
  await w.t
    .sql`update agents set runtime_journal = ${JSON.stringify(journal)}::text::jsonb where id = ${rt.agent.id}`;

  await rt.recover(runner.id as string);

  expect((await w.row()).runtime_journal).toMatchObject(journal);
});
