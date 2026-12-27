import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { RuntimeJournal } from "@brownie/db";
import { type AnyEvent, THIS_MACHINE_DOCKER, THIS_MACHINE_HOST } from "@brownie/shared";
import { mentionOf } from "@brownie/shared/mentions";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import type { AgentRuntime } from "../agents/agent-runtime.ts";
import { EventBus } from "../agents/event-bus.ts";
import { EventStore, OPEN_TAKEOVERS_SQL } from "../agents/event-store.ts";
import { TASKS_STOPPED, TURN_CUT_OFF } from "../agents/notices.ts";
import { AgentRuntimes } from "../agents/runtimes.ts";
import { ev, FakeDriver, type FakeProcess } from "../agents/testing/fake-driver.ts";
import { testHarnesses } from "../agents/testing/harnesses.ts";
import { insertAgent, insertSchedule, insertScheduledMessage } from "../agents/testing/rows.ts";
import {
  noForward,
  noopTokens,
  okSpec,
  silentLog,
  testWorkload,
} from "../agents/testing/runtime-harness.ts";
import type { Forward } from "../messaging/forwarder.ts";
import type { AgentRecord } from "../principals/principal-store.ts";
import { ThisMachineConnection } from "../runners/connection/this-machine.ts";
import { ContainerManager } from "../runners/isolation/docker/agent-container.ts";
import { DockerIsolation } from "../runners/isolation/docker.ts";
import { HostIsolation } from "../runners/isolation/host.ts";
import { RunnerRegistry } from "../runners/registry.ts";
import {
  fakeFusermount,
  fakeMindmount,
  fakeMountState,
} from "../runners/testing/fake-mindmount.ts";
import { memoryWorkloadSubnets } from "../runners/testing/memory-subnets.ts";
import type { Runner } from "../runners/types.ts";
import {
  FakeDockerClient,
  testAgentLabels,
  testContainerName,
  testImageLabels,
  testServerId,
} from "../runtime/docker/testing/fake-docker.ts";
import { ProcessJournal } from "../runtime/local/journal.ts";
import { WorkspaceHosts } from "../runtime/workspace-host.ts";
import { ScheduleStore } from "../scheduling/schedule-store.ts";
import { Reaper } from "../spawning/reaper.ts";
import { createTestDb } from "../test/helpers.ts";
import { principalSql, seedTestUser, testRef } from "../test/principals.ts";
import { ATTEMPT_CUT_SHORT, reconcile, reconcileOnReady } from "./reconcile.ts";

/** An envelope sender is a mention; this test reads its handle. */
const handleOf = (from: string) => from.replace(/^<@[0-9a-z]{8}\|(.+)>$/, "@$1");

/** The mention of the terminator `seedTestUser(db, "boss")` makes, as the stored events name it. */
const BOSS = mentionOf(testRef("u-boss"));

let t: Awaited<ReturnType<typeof createTestDb>>;
let store: EventStore;
beforeAll(async () => {
  t = await createTestDb();
  store = new EventStore(t.db);
  await t.sql.unsafe(principalSql("u1", "human", "or"));
  await t.sql`insert into users (id, name, email) values ('u1', 'Or', 'or@x.io')`;
});
afterAll(async () => {
  await t.close();
  rmSync(home, { recursive: true, force: true });
});
/** The runners' Brownie home: a Host start makes the agent's workdir under it. */
const home = mkdtempSync(path.join(tmpdir(), "reconcile-"));

/** This machine (Host)'s id in every boot's registry. */
const HOST_ID = "00000000-0000-4000-8000-0000000000a1";
/** The journal of a process boot woke: only the runner it started on (nothing of the previous run's). */
const woken = { runnerId: HOST_ID, tasks: [], crons: [], takenAt: expect.any(String) };

/** The agents whose agent.yaml names `harness: claude\nrunner: this-machine-docker` (the runtime of record); every other is local. */
const dockerIds = new Set<string>();

/** One boot of Brownie: real runtimes and Supervisor over the fake driver, and a fake Docker daemon. */
class Boot {
  readonly driver = new FakeDriver();
  readonly docker = new FakeDockerClient();
  /** The one ContainerManager, as in buildApp: boot, the runtimes and the sweep share it. */
  readonly containers = new ContainerManager({
    docker: this.docker,
    log: silentLog,
    serverId: testServerId,
    imageLabels: testImageLabels,
  });
  readonly runtimes: AgentRuntimes;
  readonly logs: { level: string; msg: string }[] = [];
  readonly forwarded: Forward[] = [];
  readonly log = {
    debug: () => {},
    info: (_: object, msg: string) => this.logs.push({ level: "info", msg }),
    warn: (_: object, msg: string) => this.logs.push({ level: "warn", msg }),
    error: (_: object, msg: string) => this.logs.push({ level: "error", msg }),
  };
  readonly hosts = new WorkspaceHosts();
  /** The process journal This machine (Host) reaps with; `run` may swap it for a test's. */
  journal: Pick<ProcessJournal, "reap" | "snapshot"> = new ProcessJournal({
    sleep: async () => {},
  });
  /** This machine's two runners as buildApp makes them: Host over the journal, Docker over the fake daemon. */
  readonly runners: RunnerRegistry;

  constructor() {
    const connection = new ThisMachineConnection({ docker: this.docker, agentPort: () => 0 });
    const mm = fakeMindmount(path.join(home, "mm"));
    const host: Runner = {
      id: HOST_ID,
      name: THIS_MACHINE_HOST,
      connection,
      isolation: new HostIsolation({
        connection,
        store,
        bwnDir: path.join(home, "bin"),
        drive: {
          url: "http://127.0.0.1:7070",
          tokens: { workload: () => "tok" },
          mindmountBin: mm,
        },
        mountState: fakeMountState(mm),
        fusermountBin: fakeFusermount(mm),
        home,
        journal: {
          reap: (j) => this.journal.reap(j),
          snapshot: (pid) => this.journal.snapshot(pid),
        },
        trackProcesses: false,
      }),
    };
    const docker: Runner = {
      id: "00000000-0000-4000-8000-0000000000d1",
      name: THIS_MACHINE_DOCKER,
      connection,
      isolation: new DockerIsolation({
        runnerId: async () => "test-docker-runner",
        connection,
        containers: this.containers,
        hosts: this.hosts,
        refOf: async (id) => (await store.agentByIdSystem(id))?.ref,
        subnets: memoryWorkloadSubnets(),
        transport: { commOf: () => "claude", binOf: () => "claude" },
      }),
    };
    this.runners = RunnerRegistry.fixed([{ runner: docker }, { runner: host }]);
    this.runtimes = new AgentRuntimes({
      tokens: noopTokens,
      forward: noForward,
      store,
      configs: {
        runnerOf: async (ref) =>
          [...dockerIds].some((id) => testRef(id) === ref)
            ? THIS_MACHINE_DOCKER
            : THIS_MACHINE_HOST,
      },
      bus: new EventBus(),
      harnesses: testHarnesses(this.driver),
      prepareStart: async (a) => ({ ...okSpec(a), runner: host, workload: testWorkload(a) }),
      log: silentLog,
      runners: this.runners,
      hosts: this.hosts,
    });
  }

  run(journal?: Pick<ProcessJournal, "reap" | "snapshot">) {
    if (journal) this.journal = journal;
    return reconcile({
      store,
      db: t.db,
      serverId: async () => "11111111-2222-4333-8444-555555555555",
      runners: this.runners,
      supervisor: this.runtimes.supervisor,
      runtimes: this.runtimes,
      forward: async (f) => {
        this.forwarded.push(f);
      },
      log: this.log,
    });
  }

  /** The spawned-agent sweep (spec §10.3) over this boot's runtimes and runners; its other steps find nothing. */
  reaper(now = Date.now()) {
    return new Reaper({
      store,
      runtimes: this.runtimes,
      terminator: { terminate: async () => ({ status: "terminated" }) },
      agents: { archiveByServer: async () => false },
      workspace: { deleteWorkspace: async () => false },
      runners: this.runners,
      log: this.log,
      now: () => now,
    });
  }

  async rt(id: string): Promise<AgentRuntime> {
    const rt = await this.runtimes.get(id);
    if (!rt) throw new Error(`${id} not loaded`);
    return rt;
  }
  starts(id: string): FakeProcess[] {
    return this.driver.starts.filter((p) => p.spec.agentId === id);
  }
  startOrder(): string[] {
    return this.driver.starts.map((p) => p.spec.agentId);
  }
  async settleAll(ids: string[]) {
    for (let i = 0; i < 4; i++)
      for (const id of ids) await (await this.runtimes.get(id))?.settled();
  }
}

let boot: Boot | undefined;
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const p of boot?.driver.starts ?? []) p.releaseStop();
  await boot?.runtimes.close();
  boot = undefined;
  for (const c of children.splice(0)) c.kill("SIGKILL");
  // Each boot reconciles the whole database: start every test from an empty database.
  await t.sql`truncate messages, session_events, turns, agents, credentials cascade`;
});

let n = 0;
async function agent(o: { status?: string } = {}): Promise<string> {
  n += 1;
  const id = `r${n}`;
  await insertAgent(t.sql, { id, handle: `rec${n}`, ...(o.status ? { status: o.status } : {}) });
  return id;
}
const pending = (id: string, body: string) =>
  store.createMessage({
    from: { userId: "u1" },
    toAgentId: id,
    recipientIds: [id],
    body,
    urgent: false,
  });
const openTurn = (id: string) => store.openTurn(id, null);
const setJournal = (id: string, j: Omit<RuntimeJournal, "takenAt">) =>
  store.setRuntimeJournal(id, { ...j, takenAt: new Date().toISOString() });
const events = async (id: string): Promise<AnyEvent[]> =>
  (await store.after(id, 0, 1000)).map((e) => e.event);
const row = async (id: string) => {
  const r = await store.agentByIdSystem(id);
  if (!r) throw new Error("no agent");
  return r;
};
const notices = (id: string) =>
  t.sql`select notice, body, state from messages where to_id = ${id} and kind = 'system' order by created_at`;

/** A real `sleep` child and its start time as `ps` reports it (the journal's format). */
function sleeper(): { pid: number; start: string } {
  const c = spawn("sleep", ["60"], { stdio: "ignore" });
  children.push(c);
  const pid = c.pid;
  if (!pid) throw new Error("no pid");
  const start = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LC_ALL: "C" },
  })
    .toString()
    .trim()
    .replace(/\s+/g, " ");
  return { pid, start };
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const exited = (c: ChildProcess) =>
  new Promise<void>((r) =>
    c.exitCode !== null || c.signalCode !== null ? r() : c.once("exit", () => r()),
  );

test("a journaled live pid with a matching start is reaped; a mismatched one isn't", async () => {
  const id = await agent();
  const claude = sleeper();
  const other = sleeper();
  await setJournal(id, {
    proc: claude,
    descendants: [{ pid: other.pid, start: "Thu Jan 1 00:00:00 1970" }],
    tasks: [],
    crons: [],
  });
  boot = new Boot();
  await boot.run();
  await exited(children[0] as ChildProcess);
  expect(alive(claude.pid)).toBe(false);
  expect(alive(other.pid)).toBe(true);
  expect(await events(id)).toEqual([
    { type: "reconciled", killedProcesses: 1, stoppedContainer: false },
  ]);
  expect((await row(id)).runtimeJournal).toBeNull();
  expect(boot.driver.starts).toHaveLength(0); // nothing pending: it stays hibernated
});

test("running labelled containers of our agents are stopped; others' are left alone", async () => {
  const id = await agent();
  const idle = await agent();
  boot = new Boot();
  const put = (name: string, agentId: string, running: boolean) =>
    boot?.docker.containers.set(name, {
      id: name,
      name,
      running,
      labels: testAgentLabels(agentId),
      opts: {},
    });
  put("ours", id, true);
  put("ours-stopped", idle, false);
  put("foreign", "another-factory-agent", true);
  await boot.run();
  const stops = boot.docker.calls.filter((c) => c.op === "stop").map((c) => c.args[0]);
  expect(stops).toEqual(["ours"]);
  expect(boot.docker.containers.get("foreign")?.running).toBe(true);
  expect(await events(id)).toEqual([
    { type: "reconciled", killedProcesses: 0, stoppedContainer: true },
  ]);
  expect(await events(idle)).toEqual([]);
});

test("Docker unreachable: warn and continue", async () => {
  const id = await agent();
  dockerIds.add(id);
  await openTurn(id);
  boot = new Boot();
  boot.docker.down = Object.assign(new Error("connect ECONNREFUSED /var/run/docker.sock"), {
    code: "ECONNREFUSED",
  });
  await boot.run();
  expect(boot.logs).toContainEqual({
    level: "warn",
    msg: `${THIS_MACHINE_DOCKER} couldn't be listed; its leftover workloads were not checked`,
  });
  // The other steps still ran: the dangling turn is closed and the agent resumes.
  expect(await events(id)).toContainEqual({
    type: "reconciled",
    killedProcesses: 0,
    stoppedContainer: false,
  });
  await boot.settleAll([id]);
  expect(boot.starts(id)).toHaveLength(1);
});

test("dangling turns closed with server_restarted; reconciled + background_work_lost appended; the cut turn gets turn_cut_off", async () => {
  const id = await agent();
  const untouched = await agent();
  const turnId = await openTurn(id);
  const lost = {
    tasks: [{ taskId: "t1", description: "pnpm test" }],
    crons: [{ cronId: "c1", humanSchedule: "every 5 minutes" }],
  };
  await setJournal(id, lost);
  boot = new Boot();
  await boot.run();
  const [turn] =
    await t.sql`select ended_at, is_error, terminal_reason from turns where id = ${turnId}`;
  expect(turn?.ended_at).not.toBeNull();
  expect(turn).toMatchObject({ is_error: true, terminal_reason: "server_restarted" });
  const evs = await events(id);
  expect(evs.slice(0, 2)).toEqual([
    { type: "reconciled", killedProcesses: 0, stoppedContainer: false },
    { type: "background_work_lost", reason: "server_restarted", ...lost },
  ]);
  // Task 15b: the nudge is turn_cut_off's; server_restarted only names what stopped.
  expect(await notices(id)).toEqual([
    { notice: "turn_cut_off", body: TURN_CUT_OFF, state: "pending" },
    {
      notice: "server_restarted",
      body: "Brownie restarted while you were working. These background tasks were stopped: `pnpm test`.",
      state: "pending",
    },
  ]);
  // The previous run's journal was cleared; the woken process records its own runtime.
  await boot.settleAll([id]);
  expect((await row(id)).runtimeJournal).toEqual(woken);
  expect(await events(untouched)).toEqual([]);
  expect(boot.forwarded).toEqual([
    {
      agentId: id,
      fact: "work_lost",
      body: expect.stringContaining("Reported by <@"),
    },
  ]);
  expect(boot.forwarded[0]?.body).toContain("> pnpm test\n> every 5 minutes");
});

test("an agent whose attempt was cut short is errored and not woken", async () => {
  const fresh = await agent();
  await t.sql`update agents set attempting = true where id = ${fresh}`;
  await store.createNotice({ toAgentId: fresh, notice: "crash", body: "crashed" });
  const resumeFailed = await agent({ status: "errored" });
  await t.sql`update agents set attempting = true, error_kind = 'resume', last_error = 'No conversation',
              errored_reported = true where id = ${resumeFailed}`;
  await pending(resumeFailed, "hi");
  // A crash whose automatic attempt failed (reported), then a human retry the restart cut short: same episode.
  const crashRetry = await agent({ status: "errored" });
  await t.sql`update agents set attempting = true, error_kind = 'crash', last_error = 'Exited unexpectedly (code 1)',
              errored_reported = true where id = ${crashRetry}`;
  boot = new Boot();
  await boot.run();
  expect(await row(fresh)).toMatchObject({
    status: "errored",
    errorKind: "crash",
    lastError: ATTEMPT_CUT_SHORT,
    attempting: false,
  });
  expect(await row(resumeFailed)).toMatchObject({
    status: "errored",
    errorKind: "resume",
    lastError: "No conversation",
    attempting: false,
  });
  await boot.settleAll([fresh, resumeFailed]);
  expect(boot.driver.starts).toHaveLength(0);
  // S6 §9.1: the cut-short automatic attempt starts an errored episode; the cut-short human retries were inside one.
  expect(boot.forwarded.filter((f) => f.fact === "errored").map((f) => f.agentId)).toEqual([fresh]);
  const body = boot.forwarded.find((f) => f.agentId === fresh)?.body;
  expect(body).toContain(`is errored and needs a human. Reported by ${mentionOf(testRef(fresh))}`);
  expect(body).toContain(`\n> ${ATTEMPT_CUT_SHORT}`);
});

test("an agent mid-turn at crash gets turn_cut_off and one boot_resume wake (attempting set)", async () => {
  const id = await agent();
  await pending(id, "older message");
  await openTurn(id);
  boot = new Boot();
  await boot.run();
  await boot.settleAll([id]);
  expect(boot.starts(id)).toHaveLength(1);
  expect((await row(id)).attempting).toBe(true);
  const rt = await boot.rt(id);
  expect(rt.live().status).toBe("working");
  expect(await events(id)).toContainEqual({
    type: "process_started",
    resumed: false,
    reason: "boot_resume",
  });
  // The notice leads the first batch, ahead of the older message.
  const p = boot.starts(id)[0] as FakeProcess;
  expect(p.sent[0]?.map((m) => handleOf(m.from))).toEqual(["@brownie", "@or"]);
  expect(p.sent[0]?.[0]?.body).toBe(TURN_CUT_OFF);
  // The attempt succeeds with its batch turn; no second wake was asked for.
  p.emit(...ev.fullTurn());
  await boot.settleAll([id]);
  expect((await row(id)).attempting).toBe(false);
  expect(boot.starts(id)).toHaveLength(1);
});

test("boot reconcile stops leftover containers before the first start", async () => {
  // B1 (ADR 0049): a workspace's live-process counts are in memory and start empty at boot. That is only right while
  // every leftover container is stopped before any process starts, so none can run with a count of 0.
  const id = await agent();
  await pending(id, "older message");
  await openTurn(id);
  boot = new Boot();
  boot.docker.containers.set("left", {
    id: "left",
    name: testContainerName(testRef(id)),
    running: true,
    labels: testAgentLabels(id),
    opts: {},
  });
  const stopListed = vi.spyOn(boot.containers, "stopListed");
  const start = vi.spyOn(boot.driver, "start");
  await boot.run();
  await boot.settleAll([id]);
  expect(stopListed).toHaveBeenCalledWith("left");
  expect(start).toHaveBeenCalledTimes(1);
  expect(stopListed.mock.invocationCallOrder[0]).toBeLessThan(
    start.mock.invocationCallOrder[0] ?? 0,
  );
  expect(boot.docker.containers.get("left")?.running).toBe(false);
});

test("Task 15b: a journaled cut turn (its row already closed by the interrupt) gets one turn_cut_off at boot, with the tasks-stopped line", async () => {
  const id = await agent();
  await setJournal(id, { tasks: [], crons: [], turnWasOpen: true, ambient: true });
  // The exit was being recorded when Brownie died: its nudge is already pending, so boot refreshes it.
  await store.createNotice({ toAgentId: id, notice: "turn_cut_off", body: TURN_CUT_OFF });
  boot = new Boot();
  await boot.run();
  expect(await notices(id)).toEqual([
    { notice: "turn_cut_off", body: `${TURN_CUT_OFF} ${TASKS_STOPPED}`, state: "pending" },
  ]);
  await boot.settleAll([id]);
  expect(await events(id)).toContainEqual({
    type: "process_started",
    resumed: false,
    reason: "boot_resume",
  });
  expect(boot.starts(id)[0]?.sent[0]?.map((m) => m.body)).toEqual([
    `${TURN_CUT_OFF} ${TASKS_STOPPED}`,
  ]);
});

test("Task 15b: an attempt cut short mid-turn ends errored with exactly one pending turn_cut_off, not woken", async () => {
  const id = await agent();
  await t.sql`update agents set attempting = true where id = ${id}`;
  await openTurn(id);
  boot = new Boot();
  await boot.run();
  await boot.settleAll([id]);
  expect(await row(id)).toMatchObject({ status: "errored", attempting: false });
  expect(await notices(id)).toEqual([
    { notice: "turn_cut_off", body: TURN_CUT_OFF, state: "pending" },
  ]);
  expect(boot.starts(id)).toHaveLength(0);
});

test("Task 15b: an errored agent whose cut turn was only journaled keeps the nudge for the human's Restart", async () => {
  const id = await agent({ status: "errored" });
  await setJournal(id, { tasks: [], crons: [], turnWasOpen: true });
  boot = new Boot();
  await boot.run();
  await boot.settleAll([id]);
  expect(await notices(id)).toEqual([
    { notice: "turn_cut_off", body: TURN_CUT_OFF, state: "pending" },
  ]);
  expect(boot.starts(id)).toHaveLength(0);
});

test("a boot_resume still queued at shutdown never started: the next boot wakes it, not errors it", async () => {
  const first = await agent();
  const second = await agent();
  await pending(first, "a1");
  await openTurn(first);
  await pending(second, "b1");
  await openTurn(second);
  // The second agent's credential is paused, so its wake waits in the queue while the first one starts.
  await store.pauseCredential(`cred-${second}`, new Date(Date.now() + 3_600_000), true);
  const one = new Boot();
  boot = one;
  await one.run();
  await one.settleAll([first, second]);
  expect(one.startOrder()).toEqual([first]);
  expect((await one.rt(second)).live().status).toBe("rate_limited");
  expect((await row(second)).attempting).toBe(true);

  // A graceful shutdown: the closing latch drops the queued wake before any process started.
  for (const p of one.driver.starts) p.releaseStop();
  await one.runtimes.close();
  expect((await row(second)).attempting).toBe(false);
  expect((await row(first)).attempting).toBe(true); // its process ran: cut short for real

  await t.sql`update credentials set rate_limited_until = null where id = ${`cred-${second}`}`;
  const two = new Boot();
  boot = two;
  await two.run();
  await two.settleAll([first, second]);
  expect(await row(first)).toMatchObject({ status: "errored", lastError: ATTEMPT_CUT_SHORT });
  expect((await row(second)).status).not.toBe("errored");
  expect(two.starts(second)).toHaveLength(1);
  expect(await events(second)).toContainEqual({
    type: "process_started",
    resumed: false,
    reason: "boot_resume",
  });
  expect((two.starts(second)[0] as FakeProcess).sent[0]?.[0]?.from).toBe("@brownie");
});

test("reset timers re-armed for future pauses; past ones cleared and owed notices created", async () => {
  const future = await agent();
  const past = await agent();
  const until = new Date(Date.now() + 3_600_000);
  await store.pauseCredential(`cred-${future}`, until, true);
  await store.pauseCredential(`cred-${past}`, new Date(Date.now() - 60_000), false);
  await t.sql`update agents set rate_limit_notice_owed = true where id in (${future}, ${past})`;
  await pending(future, "held");
  boot = new Boot();
  await boot.run();
  const sup = boot.runtimes.supervisor;
  // Re-armed before the wakes: the paused agent is queued, never started.
  expect(sup.paused(`cred-${future}`)).toBe(true);
  await boot.settleAll([future]);
  expect(boot.starts(future)).toHaveLength(0);
  expect((await boot.rt(future)).live()).toMatchObject({
    status: "rate_limited",
    rateLimitedUntil: until.toISOString(),
  });
  expect((await row(future)).rateLimitNoticeOwed).toBe(true);
  // The window that already passed resets at once: the continue notice, the columns cleared, then a wake.
  await vi.waitFor(async () => {
    const [c] =
      await t.sql`select rate_limited_until from credentials where id = ${`cred-${past}`}`;
    expect(c?.rate_limited_until).toBeNull();
  });
  await vi.waitFor(() => expect(boot?.starts(past)).toHaveLength(1));
  expect(sup.paused(`cred-${past}`)).toBe(false);
  expect((await row(past)).rateLimitNoticeOwed).toBe(false);
  expect((await notices(past)).map((m) => m.notice)).toEqual(["rate_limit_reset"]);
});

test("a reap that fails keeps the agent's journal and doesn't wake it", async () => {
  const failed = await agent();
  const reaped = await agent();
  const gone = (pid: number) => ({ pid, start: "Thu Jan 1 00:00:00 1970" });
  await setJournal(failed, { proc: gone(999_998), tasks: [], crons: [] });
  await setJournal(reaped, { proc: gone(999_999), tasks: [], crons: [] });
  await pending(failed, "waiting");
  await pending(reaped, "waiting too");
  boot = new Boot();
  const journal = new ProcessJournal({ sleep: async () => {} });
  const reap = journal.reap.bind(journal);
  journal.reap = async (j) => {
    if (j.proc?.pid === 999_998) throw new Error("ps failed");
    return reap(j);
  };
  await boot.run(journal);
  await boot.settleAll([failed, reaped]);
  expect((await row(failed)).runtimeJournal?.proc).toEqual(gone(999_998));
  expect((await row(reaped)).runtimeJournal).toEqual(woken); // the old one cleared; the woken process records its runtime
  expect(boot.starts(failed)).toHaveLength(0);
  expect(boot.starts(reaped)).toHaveLength(1);
  expect(boot.logs).toContainEqual({
    level: "error",
    msg: "reaping the previous run's processes failed; the agent isn't woken",
  });
});

/** A spawned agent (reporting to a fresh manager) whose termination by `@boss` committed before the server stopped. */
async function terminatedAgent(): Promise<string> {
  const lead = await agent();
  n += 1;
  const id = `r${n}`;
  await insertAgent(t.sql, { id, handle: `rec${n}`, reportsTo: lead, terminatedAt: new Date() });
  const boss = await seedTestUser(t.db, "boss");
  await t.sql`update agents set terminated_by = ${boss.id} where id = ${id}`;
  return id;
}
const putContainer = (b: Boot, name: string, agentId: string, running: boolean) =>
  b.docker.containers.set(name, {
    id: name,
    name,
    running,
    labels: testAgentLabels(agentId),
    opts: {},
  });

test("S7 §12: a terminated agent's leftovers are removed and reaped; it is never woken, noticed or forwarded", async () => {
  const live = await agent();
  const id = await terminatedAgent();
  const claude = sleeper();
  // Everything a crash (or a shutdown racing the termination) can leave behind.
  await setJournal(id, {
    proc: claude,
    tasks: [{ taskId: "t1", description: "pnpm test" }],
    crons: [],
  });
  await openTurn(id);
  await t.sql`update agents set attempting = true, rate_limit_notice_owed = true where id = ${id}`;
  await store.pauseCredential(`cred-${id}`, new Date(Date.now() - 60_000), false);
  // Rows that raced in during the crash window: a message and a young peer event.
  await pending(id, "raced in");
  await store.createOrgRow({
    kind: "peer_joined",
    toAgentId: id,
    subjectAgentId: live,
    notice: "peer",
    body: "b",
  });
  boot = new Boot();
  putContainer(boot, "term-running", id, true);
  putContainer(boot, "term-stopped", id, false);
  putContainer(boot, "live-running", live, true);
  await boot.run();
  await exited(children[0] as ChildProcess);

  // Step 2: both of its containers removed (not stopped); a live agent's still only stopped.
  const ops = boot.docker.calls.filter((c) => c.op === "remove" || c.op === "stop");
  expect(ops.filter((c) => c.op === "remove").map((c) => c.args[0])).toEqual(
    expect.arrayContaining(["term-running", "term-stopped"]),
  );
  expect(ops.filter((c) => c.op === "remove")).toHaveLength(2);
  expect(ops.filter((c) => c.op === "stop").map((c) => c.args[0])).toEqual(["live-running"]);
  expect(boot.docker.containers.has("term-running")).toBe(false);
  expect(boot.docker.containers.has("term-stopped")).toBe(false);
  // Step 1: its local Claude reaped, without a `reconciled` event; the journal is cleared.
  expect(alive(claude.pid)).toBe(false);
  expect((await row(id)).runtimeJournal).toBeNull();
  // The missing `terminated` event, by whoever terminated it, and nothing else.
  expect(await events(id)).toEqual([{ type: "terminated", by: BOSS }]);
  // Steps 3–6 skip it: not errored, no notice, no continue notice, nothing forwarded, never loaded or woken.
  expect((await row(id)).status).not.toBe("errored");
  expect((await row(id)).errorKind).toBeNull();
  expect(boot.forwarded).toEqual([]);
  await vi.waitFor(async () => {
    const [c] = await t.sql`select rate_limited_until from credentials where id = ${`cred-${id}`}`;
    expect(c?.rate_limited_until).toBeNull();
  });
  expect(await notices(id)).toEqual([]);
  // The rows that raced in are rejected, not left pending.
  expect(
    await t.sql`select kind, state from messages where to_id = ${id} order by created_at`,
  ).toEqual([
    { kind: "message", state: "rejected" },
    { kind: "peer_joined", state: "rejected" },
  ]);
  expect(await boot.runtimes.get(id)).toBeUndefined();
  expect(boot.starts(id)).toHaveLength(0);
  // The stale `attempting` on its row is inert: no attempt was cut short, nothing errored, and loading it starts
  // nothing.
  expect(await row(id)).toMatchObject({ attempting: true, status: "hibernated", lastError: null });
  const rt = await boot.runtimes.load(id);
  await rt?.settled();
  expect(boot.starts(id)).toHaveLength(0);
  expect(rt?.live().status).toBe("terminated");
});

test("S7 §8: a failed removal of a terminated agent's container makes it stop_failed for the sweep", async () => {
  const id = await terminatedAgent();
  boot = new Boot();
  putContainer(boot, "term", id, false);
  boot.docker.removeError = new Error("device busy");
  await boot.run();
  expect((await row(id)).errorKind).toBe("stop_failed");
  expect(boot.logs).toContainEqual({
    level: "error",
    msg: "removing an agent's leftover workload failed; the sweep retries",
  });
  expect(boot.forwarded).toEqual([]);
});

/** A terminated Docker agent's leftover container, under the name the runtime's removal looks it up by. */
async function dockerLeftover(b: Boot, id: string, running: boolean): Promise<string> {
  dockerIds.add(id);
  const name = testContainerName(testRef(id));
  putContainer(b, name, id, running);
  return name;
}

test("S7 §8: Docker unreachable at boot: the crash-window agent is stop_failed; the next sweep that lists Docker removes every leftover", async () => {
  // Crashed between the commit and the stop job (no event), and between the event and the removal.
  const noEvent = await terminatedAgent();
  const evented = await terminatedAgent();
  await store.append(evented, null, { type: "terminated", by: BOSS });
  // Long ago: past the stuck query's recent window, so only the container list can find it.
  await t.sql`update agents set terminated_at = now() - interval '30 days' where id = ${evented}`;
  boot = new Boot();
  const a = await dockerLeftover(boot, noEvent, true);
  const b = await dockerLeftover(boot, evented, false);
  boot.docker.down = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
  await boot.run();
  expect(await row(noEvent)).toMatchObject({ errorKind: "stop_failed", status: "errored" });
  expect((await row(evented)).errorKind).toBeNull(); // not in the crash window: the sweep's list finds it
  expect(await events(noEvent)).toEqual([{ type: "terminated", by: BOSS }]);

  // A sweep while Docker is still down: nothing is removed, and the stop_failed agent stays stuck.
  await boot.reaper().run();
  expect(boot.docker.containers.has(a)).toBe(true);
  expect((await row(noEvent)).errorKind).toBe("stop_failed");

  boot.docker.down = undefined;
  await boot.reaper().run();
  expect(boot.docker.containers.has(a)).toBe(false);
  expect(boot.docker.containers.has(b)).toBe(false);
  for (const id of [noEvent, evented]) {
    expect(await row(id)).toMatchObject({ errorKind: null, status: "hibernated" });
    expect(await events(id)).toEqual([
      { type: "terminated", by: BOSS },
      { type: "cleanup", container: "removed" },
    ]);
  }
  expect(boot.runtimes.supervisor.running().count).toBe(0);
  expect(boot.forwarded).toEqual([]);
});

test("S7 §10.3: the sweep finds a long-terminated agent's leftover container without loading other long-terminated agents", async () => {
  const leaky = await terminatedAgent();
  const clean = await terminatedAgent();
  for (const id of [leaky, clean]) await store.append(id, null, { type: "terminated", by: BOSS });
  await t.sql`update agents set terminated_at = now() - interval '30 days' where id in (${leaky}, ${clean})`;
  boot = new Boot();
  const name = await dockerLeftover(boot, leaky, false);
  await boot.reaper().run();
  expect(boot.docker.containers.has(name)).toBe(false);
  expect(await boot.runtimes.get(leaky)).toBeDefined();
  expect(await boot.runtimes.get(clean)).toBeUndefined();
});

test("S7 §8: the terminated-event lookups use the partial index, not the agent's whole log", async () => {
  const id = await terminatedAgent();
  // A long log with no `terminated` event: reading it would be the cost the index avoids.
  await t.sql`insert into session_events (agent_id, seq, type, payload)
              select ${id}, g, 'text', '{}'::jsonb from generate_series(1, 5000) g`;
  await t.sql`analyze session_events`;
  const plan = async (q: string) =>
    (await t.sql.unsafe(`explain ${q}`)).map((r) => String(r["QUERY PLAN"])).join("\n");
  // The statements `terminatedWithoutEvent` and `hasTerminatedEvent` send.
  const boot = await plan(
    `select id from agents where terminated_at is not null and not exists (select 1 from session_events e where e.agent_id = agents.id and e.type = 'terminated')`,
  );
  const one = await plan(
    `select id from session_events where agent_id = '${id}' and type = 'terminated' limit 1`,
  );
  expect(boot).toContain("session_events_terminated_idx");
  expect(one).toContain("session_events_terminated_idx");
});

test("S7 §8: a terminated event lost in the crash window is appended once: not again by a second boot or the sweep", async () => {
  const id = await terminatedAgent();
  const recorded = await terminatedAgent();
  await store.append(recorded, null, { type: "terminated", by: BOSS });
  boot = new Boot();
  await boot.run();
  expect(await events(id)).toEqual([{ type: "terminated", by: BOSS }]);
  expect(await events(recorded)).toEqual([{ type: "terminated", by: BOSS }]);
  await boot.runtimes.close();

  boot = new Boot();
  await boot.run();
  // The sweep run at the end of boot (spec §10.3) also ensures the event: still exactly one.
  await boot.reaper().run();
  expect(await events(id)).toEqual([{ type: "terminated", by: BOSS }]);
  expect(await events(recorded)).toEqual([{ type: "terminated", by: BOSS }]);
});

test("S7 §8: a runtime loaded for a terminated agent rejects rows still pending to it and never queues them", async () => {
  const id = await terminatedAgent();
  boot = new Boot();
  await boot.run();
  // A row that got past the boot's rejection (committed after it).
  await pending(id, "late");
  const rt = await boot.runtimes.load(id);
  expect(rt?.queueItems()).toEqual([]);
  expect(await t.sql`select state from messages where to_id = ${id}`).toEqual([
    { state: "rejected" },
  ]);
  await rt?.settled();
  expect(boot.starts(id)).toHaveLength(0);
});

test("boot clears write marks left on pending rows, so a firing replaces the row again; delivered rows keep theirs", async () => {
  const id = await agent({ status: "errored" });
  await insertSchedule(t.sql, { id: "sch1", targetAgentId: id, cron: "0 9 * * *" });
  await insertScheduledMessage(t.sql, { id: "pm", toAgentId: id, scheduleId: "sch1", firings: 1 });
  await t.sql`update messages set delivered_event_seq = 4 where id = 'pm'`;
  await insertSchedule(t.sql, { id: "sch2", targetAgentId: id, cron: "0 9 * * *" });
  await insertScheduledMessage(t.sql, {
    id: "dm",
    toAgentId: id,
    scheduleId: "sch2",
    state: "delivered",
  });
  await t.sql`update messages set delivered_event_seq = 9 where id = 'dm'`;
  boot = new Boot();
  const schedules = new ScheduleStore();
  const [before] = await t.sql`select delivered_event_seq from messages where id = 'pm'`;
  expect(before?.delivered_event_seq).toBe(4);
  await boot.run();
  const [pm] =
    await t.sql`select state, delivered_event_seq, delivered_turn_id from messages where id = 'pm'`;
  expect(pm).toEqual({ state: "pending", delivered_event_seq: null, delivered_turn_id: null });
  const [dm] = await t.sql`select delivered_event_seq from messages where id = 'dm'`;
  expect(dm?.delivered_event_seq).toBe(9);
  // the next firing replaces the pending row (it would have written nothing while the mark was set)
  const [sched] = await t.sql`select * from schedules where id = 'sch1'`;
  const row = {
    id: "sch1",
    targetAgentId: id,
    body: "later",
    bodyAuthorId: "u1",
  };
  void sched;
  const written = await t.db.transaction((tx) =>
    schedules.upsertFiring(tx, {
      schedule: row as never,
      due: new Date(),
      missed: 1,
      late: false,
      now: new Date(),
    }),
  );
  expect(written).toBe("pm");
  const [after] = await t.sql`select firings, body from messages where id = 'pm'`;
  expect(after).toEqual({ firings: 2, body: "later" });
});

// ---------- Viewport spec §5.7: a takeover open at the restart ----------

/** The driver as the takeover row names them: user u1, "Or". */
const OR = `<@${testRef("u1")}|or>`;
const HHMM = "\\d\\d:\\d\\d";
const hhmm = (d: Date) =>
  `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
/** Appends `e` and dates it `at` (the row's time is the takeover's `since`). */
const appendAt = async (id: string, e: AnyEvent, at: Date) => {
  const { seq } = await store.append(id, null, e);
  await t.sql`update session_events set at = ${at.toISOString()} where agent_id = ${id} and seq = ${seq}`;
};
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);
const handbacks = async (id: string) =>
  (await events(id)).filter((e) => e.type === "viewport_handback");

test("boot closes an unpaired viewport_takeover with server_restart and wakes the agent", async () => {
  const id = await agent();
  // A turn interrupted under an earlier, handed-back takeover is not in this notice; one interrupted before the
  // takeover's row (a Stop and take over records the row after its tasks stop) is.
  await appendAt(id, { type: "viewport_takeover", by: OR }, minutesAgo(60));
  await appendAt(
    id,
    { type: "viewport_turn_interrupted", by: OR, cause: "unknown" },
    minutesAgo(59),
  );
  await appendAt(
    id,
    {
      type: "viewport_handback",
      by: OR,
      driver: OR,
      from: minutesAgo(60).toISOString(),
      to: minutesAgo(58).toISOString(),
      reason: "handed_back",
    },
    minutesAgo(58),
  );
  const stopPathAt = minutesAgo(31);
  await appendAt(id, { type: "viewport_turn_interrupted", by: OR, cause: "task" }, stopPathAt);
  const since = minutesAgo(30);
  await appendAt(
    id,
    { type: "viewport_takeover", by: OR, stoppedBackground: ["pnpm test"] },
    since,
  );
  const cronAt = minutesAgo(20);
  await appendAt(
    id,
    {
      type: "viewport_turn_interrupted",
      by: OR,
      cause: "cron",
      cron: { id: "c1", humanSchedule: "every 5 minutes" },
    },
    cronAt,
  );
  const unknownAt = minutesAgo(10);
  await appendAt(id, { type: "viewport_turn_interrupted", by: OR, cause: "unknown" }, unknownAt);
  await pending(id, "held while paused");

  boot = new Boot();
  await boot.run();
  expect((await handbacks(id)).at(-1)).toEqual({
    type: "viewport_handback",
    by: "@brownie",
    driver: OR,
    from: since.toISOString(),
    to: expect.any(String),
    reason: "server_restart",
  });
  const escapeRe = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const body = [
    "Or's turn at your browser ended: Brownie restarted.",
    `You were paused from ${hhmm(since)} to TO; anything that arrived meanwhile follows.`,
    `Skipped while you were paused: a self-started turn at ${hhmm(stopPathAt)}, every 5 minutes at ${hhmm(cronAt)}, a self-started turn at ${hhmm(unknownAt)}. Catch up on anything you need.`,
    "These background tasks were stopped: `pnpm test`. Or stopped them to take over your browser.",
  ].join(" ");
  const rows = await notices(id);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ notice: "viewport_handback", state: "pending" });
  expect(rows[0]?.body).toMatch(new RegExp(`^${escapeRe(body).replace("TO", HHMM)}$`));

  // Woken: the notice leads the first batch, then what was held.
  await boot.settleAll([id]);
  expect(boot.starts(id)).toHaveLength(1);
  const p = boot.starts(id)[0] as FakeProcess;
  expect(p.sent[0]?.map((m) => [handleOf(m.from), m.body])).toEqual([
    ["@brownie", rows[0]?.body],
    ["@or", "held while paused"],
  ]);
});

test("boot's skipped turns start after the later of the previous hand-back and the last viewport_tasks_stopped", async () => {
  const interrupted = (id: string, at: Date) =>
    appendAt(id, { type: "viewport_turn_interrupted", by: OR, cause: "unknown" }, at);
  const handedBack = (id: string, at: Date) =>
    appendAt(
      id,
      {
        type: "viewport_handback",
        by: OR,
        driver: OR,
        from: at.toISOString(),
        to: at.toISOString(),
        reason: "handed_back",
      },
      at,
    );
  const tasksStopped = (id: string, at: Date) =>
    appendAt(
      id,
      { type: "viewport_tasks_stopped", by: OR, tasks: ["npm run dev"], tookOver: false },
      at,
    );
  const stopPathAt = minutesAgo(31);
  // `stopped`: a refused stop_failed takeover (its row) after the last hand-back; its interrupted turn isn't counted.
  const stopped = await agent();
  await appendAt(stopped, { type: "viewport_takeover", by: OR }, minutesAgo(70));
  await interrupted(stopped, minutesAgo(65));
  await handedBack(stopped, minutesAgo(60));
  await interrupted(stopped, minutesAgo(45));
  await tasksStopped(stopped, minutesAgo(44));
  await interrupted(stopped, stopPathAt);
  await appendAt(stopped, { type: "viewport_takeover", by: OR }, minutesAgo(30));
  // `handed`: the hand-back is the later bound; the turn before it isn't counted.
  const handed = await agent();
  await interrupted(handed, minutesAgo(70));
  await tasksStopped(handed, minutesAgo(65));
  await appendAt(handed, { type: "viewport_takeover", by: OR }, minutesAgo(62));
  await interrupted(handed, minutesAgo(45));
  await handedBack(handed, minutesAgo(40));
  await interrupted(handed, stopPathAt);
  await appendAt(handed, { type: "viewport_takeover", by: OR }, minutesAgo(30));

  boot = new Boot();
  await boot.run();
  for (const id of [stopped, handed]) {
    const [row] = await notices(id);
    expect(row?.body).toContain(
      `Skipped while you were paused: a self-started turn at ${hhmm(stopPathAt)}. Catch up`,
    );
  }
});

test("boot doesn't re-list the turns a stop_failed notice listed: its closing stop_failed row bounds the list", async () => {
  const interrupted = (id: string, at: Date) =>
    appendAt(id, { type: "viewport_turn_interrupted", by: OR, cause: "unknown" }, at);
  const stopFailed = (id: string, at: Date) =>
    appendAt(
      id,
      {
        type: "viewport_handback",
        by: OR,
        driver: OR,
        from: at.toISOString(),
        to: at.toISOString(),
        reason: "stop_failed",
      },
      at,
    );
  // `laterAt` is after the open takeover's `at` though its row comes before it: boot bounds the list by seq alone, and
  // `at` only names the turn in the notice, so a time no other row has lets the check below tell it apart.
  const laterAt = minutesAgo(20);
  // `fresh`: a refused Stop and take over that stopped nothing (no takeover row), closed by its own row.
  const fresh = await agent();
  await interrupted(fresh, minutesAgo(50));
  await stopFailed(fresh, minutesAgo(49));
  await interrupted(fresh, laterAt);
  await appendAt(fresh, { type: "viewport_takeover", by: OR }, minutesAgo(30));
  // `upgraded`: a takeover whose upgrade's stop failed, closed by its row.
  const upgraded = await agent();
  await appendAt(upgraded, { type: "viewport_takeover", by: OR }, minutesAgo(60));
  await interrupted(upgraded, minutesAgo(50));
  await stopFailed(upgraded, minutesAgo(49));
  await interrupted(upgraded, laterAt);
  await appendAt(upgraded, { type: "viewport_takeover", by: OR }, minutesAgo(30));
  // A stop_failed row with no takeover after it leaves nothing open.
  const closed = await agent();
  await interrupted(closed, minutesAgo(50));
  await stopFailed(closed, minutesAgo(49));

  boot = new Boot();
  await boot.run();
  for (const id of [fresh, upgraded]) {
    const [row] = await notices(id);
    expect(row?.body).toContain(
      `Skipped while you were paused: a self-started turn at ${hhmm(laterAt)}. Catch up`,
    );
  }
  expect(await notices(closed)).toEqual([]);
  expect(await handbacks(closed)).toHaveLength(1);
});

test("boot's notice for an upgraded takeover names what its stop stopped and keeps the turns before that row", async () => {
  const id = await agent();
  const since = minutesAgo(30);
  await appendAt(id, { type: "viewport_takeover", by: OR }, since);
  const beforeAt = minutesAgo(25);
  await appendAt(id, { type: "viewport_turn_interrupted", by: OR, cause: "unknown" }, beforeAt);
  // The driver's Stop and take over while pausing: the stop's own row, after the takeover's.
  await appendAt(
    id,
    { type: "viewport_tasks_stopped", by: OR, tasks: ["npm run dev", "tail logs"], tookOver: true },
    minutesAgo(24),
  );
  const afterAt = minutesAgo(10);
  await appendAt(id, { type: "viewport_turn_interrupted", by: OR, cause: "unknown" }, afterAt);

  boot = new Boot();
  await boot.run();
  const [row] = await notices(id);
  expect(row?.body).toContain(
    `Skipped while you were paused: a self-started turn at ${hhmm(beforeAt)}, a self-started turn at ${hhmm(afterAt)}. Catch up`,
  );
  expect(row?.body).toContain(
    "These background tasks were stopped: `npm run dev`, `tail logs`. Or stopped them to take over your browser.",
  );
});

test("boot leaves a handed-back takeover alone, and closing an open one is idempotent across boots", async () => {
  const done = await agent();
  await appendAt(done, { type: "viewport_takeover", by: OR }, minutesAgo(10));
  await appendAt(
    done,
    {
      type: "viewport_handback",
      by: OR,
      driver: OR,
      from: minutesAgo(10).toISOString(),
      to: minutesAgo(5).toISOString(),
      reason: "handed_back",
    },
    minutesAgo(5),
  );
  const open = await agent({ status: "errored" });
  await appendAt(open, { type: "viewport_takeover", by: OR }, minutesAgo(10));

  boot = new Boot();
  await boot.run();
  expect(await handbacks(done)).toHaveLength(1);
  expect(await notices(done)).toEqual([]);
  expect(boot.starts(done)).toHaveLength(0);
  // An errored agent's notice waits for the human's Restart (acceptsWake): not woken.
  expect(await handbacks(open)).toMatchObject([{ reason: "server_restart" }]);
  expect(await notices(open)).toMatchObject([{ notice: "viewport_handback", state: "pending" }]);
  await boot.settleAll([open]);
  expect(boot.starts(open)).toHaveLength(0);
  await boot.runtimes.close();

  boot = new Boot();
  await boot.run();
  expect(await handbacks(done)).toHaveLength(1);
  expect(await handbacks(open)).toHaveLength(1);
  expect(await notices(open)).toHaveLength(1);
});

test("boot closes an archived or terminated agent's open takeover as agent_ended, with no notice and no wake", async () => {
  const archived = await agent();
  await t.sql`update agents set archived_at = now() where id = ${archived}`;
  const terminated = await terminatedAgent();
  for (const id of [archived, terminated])
    await appendAt(id, { type: "viewport_takeover", by: OR }, minutesAgo(10));
  boot = new Boot();
  await boot.run();
  for (const id of [archived, terminated]) {
    expect(await handbacks(id)).toMatchObject([
      { by: "@brownie", driver: OR, reason: "agent_ended" },
    ]);
    expect(await notices(id)).toEqual([]);
    expect(boot.starts(id)).toHaveLength(0);
  }
  // The crash-window `terminated` event follows the hand-back.
  expect((await events(terminated)).map((e) => e.type)).toEqual([
    "viewport_takeover",
    "viewport_handback",
    "terminated",
  ]);
});

test("the open-takeover lookup uses the partial index session_events_viewport_idx", async () => {
  const id = await agent();
  await t.sql`insert into session_events (agent_id, seq, type, payload)
              select ${id}, g, 'text', '{}'::jsonb from generate_series(1, 5000) g`;
  await appendAt(id, { type: "viewport_takeover", by: OR }, minutesAgo(1));
  await t.sql`analyze session_events`;
  const [plan] = await t.sql.begin(async (tx) => {
    // A small table may be scanned whatever the index; this checks the index can serve the statement.
    await tx`set local enable_seqscan = off`;
    return [
      (await tx.unsafe(`explain ${OPEN_TAKEOVERS_SQL}`))
        .map((r) => String(r["QUERY PLAN"]))
        .join("\n"),
    ];
  });
  expect(plan).toContain("session_events_viewport_idx");
});

test("a runner already ready at the start recovers each agent left on it, by the agent", async () => {
  const journal = (runnerId: string): RuntimeJournal => ({
    runnerId,
    proc: { pid: 1, start: "s", comm: "claude" },
    tasks: [],
    crons: [],
    takenAt: new Date().toISOString(),
  });
  const row = (id: string, o: object) => ({ id, handle: id, ...o }) as unknown as AgentRecord;
  const rows = [
    row("journaled", { runtimeJournal: journal("r1") }),
    row("elsewhere", { runtimeJournal: journal("r2"), errorKind: "stop_failed" }),
    row("failed", { errorKind: "stop_failed", workloadRunnerId: "r1" }),
    // A session records no runner of its own: its workspace owner's.
    row("session", { errorKind: "stop_failed", kind: "session", reportsTo: "failed" }),
    row("terminated", { runtimeJournal: journal("r1"), terminatedAt: new Date() }),
    row("healthy", { workloadRunnerId: "r1" }),
  ];
  const recovered: string[] = [];

  const stop = reconcileOnReady({
    runners: {
      all: () => [{ id: "r1", name: "gpu-box" } as Runner],
      status: () => ({ state: "ready" }) as ReturnType<RunnerRegistry["status"]>,
      onChange: () => () => {},
    },
    db: t.db,
    serverId: async () => "server",
    store: { listAgents: async () => rows, setErrored: async () => {} },
    live: () => false,
    recover: async (agentId, runnerId) => {
      recovered.push(`${agentId} on ${runnerId}`);
    },
    log: silentLog,
  });

  await vi.waitFor(() => expect(recovered).toHaveLength(3));
  stop();
  expect(recovered.sort()).toEqual(["failed on r1", "journaled on r1", "session on r1"]);
});
