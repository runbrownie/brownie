import { afterAll, beforeAll, expect, test } from "vitest";
import { EventStore } from "../../agents/event-store.ts";
import { insertAgent } from "../../agents/testing/rows.ts";
import { ProcessJournal } from "../../runtime/local/journal.ts";
import { createTestDb } from "../../test/helpers.ts";
import { principalSql } from "../../test/principals.ts";
import { hostBinDir } from "../../workspace/paths.ts";
import { FakeConnection } from "../testing/fake-runner.ts";
import { HostIsolation } from "./host.ts";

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
  // `ps -o lstart= -p <pid>` runs over the Connection: it answers from `alive`, and exits 1 for a pid that's gone.
  const connection = new FakeConnection({
    onRun: (cmd) => {
      const start = alive.get(Number(cmd.at(-1)));
      return start === undefined
        ? { code: 1, stdout: "", stderr: "" }
        : { code: 0, stdout: `${start}\n`, stderr: "" };
    },
  });
  const kills: [number, string][] = [];
  const journal = new ProcessJournal({
    connection,
    kill: (pid, sig) => {
      if (!alive.has(pid)) throw new Error("ESRCH");
      kills.push([pid, sig]);
      if (sig === "SIGTERM" && pid === 7000) alive.delete(pid); // the harness leaves on TERM; 7001 ignores it
    },
    sleep: async () => {},
  });
  const host = new HostIsolation({ connection, store, brownieHome: "/nonexistent", journal });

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
    brownieHome: "/nonexistent",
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
    brownieHome: "/bh",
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
    PATH: `${hostBinDir("/bh")}:/usr/bin`,
    HOME: "/home/u",
    LANG: "en_US.UTF-8",
  });
  // With no PATH of the server's own, PATH is the bwn folder alone.
  const bare = new HostIsolation({
    connection: new FakeConnection(),
    store,
    brownieHome: "/bh",
    serverEnv: {},
  });
  expect(bare.baseEnv()).toEqual({ PATH: hostBinDir("/bh") });
});
