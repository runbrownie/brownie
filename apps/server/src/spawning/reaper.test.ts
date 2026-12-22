import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Db, schema } from "@brownie/db";
import { refOf } from "@brownie/shared";
import { mentionOf } from "@brownie/shared/mentions";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { AgentRuntime } from "../agents/agent-runtime.ts";
import { liveCredentialId } from "../agents/live-credential.ts";
import { ev, FakeDriver, type FakeProcess } from "../agents/testing/fake-driver.ts";
import { insertAgent } from "../agents/testing/rows.ts";
import { sendAs } from "../agents/testing/runtime-harness.ts";
import type { AgentRecord } from "../principals/principal-store.ts";
import { writeProfileFiles } from "../profiles/testing/profile-files.ts";
import { makeTestApp } from "../test/helpers.ts";
import { seedTestUser } from "../test/principals.ts";
import { asRunning } from "../test/running.ts";
import { agentStateDir } from "../workspace/paths.ts";
import { SWEEP_INTERVAL_MS } from "./lifecycle.ts";
import { Reaper } from "./reaper.ts";

/** S7 §10: the sweep over the assembled app (fake driver, real Postgres), its clock injected. */
type T = Awaited<ReturnType<typeof makeTestApp>>;
let t: T | undefined;
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await t?.close();
  t = undefined;
});

const day = 24 * 3_600_000;
/** The reaper's wall clock, moved by each test (activity rows are stamped with the real clock at first). */
let now = Date.now();
beforeEach(() => {
  now = Date.now();
});

const writeProfile = (app: { db: Db; brownieHome: string }, name: string, y: string) =>
  writeProfileFiles(app.db, app.brownieHome, name, {
    "profile.yaml": y,
    "AGENTS.md": `# ${name}\n`,
  });

interface Child {
  id: string;
  handle: string;
  ref: string;
  rt: AgentRuntime;
  proc: FakeProcess;
}

/** A spawner `lead` that may spawn `dev` (local), and a reaper on the injected clock. */
async function setup() {
  const driver = new FakeDriver();
  t = await makeTestApp({ harnesses: { claude: { driver } } });
  const app = t;
  await writeProfile(
    app,
    "dev",
    "display_name: Dev\ndescription: Builds.\nharness: claude\nrunner: this-machine-host\n",
  );
  const lead = await app.seedAgent({ handle: "lead", yaml: { may_spawn: ["dev"] } });
  // I2 §6.2: spawning follows the spawner's running process.
  await asRunning(app.app, lead);
  const { user } = await app.signUpUser();
  // The app's own boot sweep has finished: it can't interfere with this test's runs.
  await app.app.reaper.idle();
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const reaper = new Reaper({
    store: app.app.store,
    runtimes: app.app.runtimes,
    terminator: app.app.terminator,
    agents: app.app.agents,
    workspace: app.app.workspace,
    runners: app.app.runners,
    log,
    now: () => now,
  });
  const human = (rt: AgentRuntime, body: string) =>
    sendAs(app.app.store, rt, { fromUserId: user.id, body, urgent: false });
  const procsOf = (id: string) => driver.starts.filter((p) => p.spec.agentId === id);

  /** Spawns `dev-<suffix>`, lets its brief start it, and ends its first turn: a started, idle (warm) child. */
  async function spawnIdle(suffix: string): Promise<Child> {
    const r = await app.app.spawner.spawn(
      lead.id,
      { profile: "dev", description: "Does the work", prompt: "Do it", suffix },
      null,
    );
    if (!r.ok) throw new Error(r.message);
    const rt = await app.app.runtimes.load(r.agentId);
    if (!rt) throw new Error("no runtime");
    await rt.settled();
    const proc = procsOf(r.agentId).at(-1) as FakeProcess;
    proc.emit(...ev.fullTurn(`sess-${suffix}`));
    await rt.settled();
    return { id: r.agentId, handle: r.handle, ref: refOf(r.agentId), rt, proc };
  }
  /** Spawned, then hibernated: no process, no slot. */
  async function spawnHibernated(suffix: string): Promise<Child> {
    const c = await spawnIdle(suffix);
    expect(await c.rt.hibernate("warm_window")).toBe(true);
    await c.rt.settled();
    expect(c.proc.exited).toBe(true);
    return c;
  }
  /** Spawned, crashed mid-turn, and its recovery attempt crashed too: errored, no process. */
  async function spawnErrored(suffix: string): Promise<Child> {
    const c = await spawnIdle(suffix);
    c.proc.emit(ev.turn());
    await c.rt.settled();
    c.proc.exit(137);
    await c.rt.settled();
    const attempt = procsOf(c.id).at(-1) as FakeProcess;
    expect(attempt).not.toBe(c.proc);
    attempt.exit(137);
    await c.rt.settled();
    expect(c.rt.live().status).toBe("errored");
    expect(procsOf(c.id).filter((p) => !p.exited)).toEqual([]);
    return c;
  }
  const row = async (id: string) => (await app.app.store.agentByIdSystem(id)) as AgentRecord;
  /** null while it lives, `@brownie` once the TTL sweep ended it (a null `terminated_by` is Brownie). */
  const terminatedBy = async (id: string) => {
    const r = await row(id);
    return r.terminatedAt ? (r.terminatedBy ?? "@brownie") : null;
  };
  return {
    t: app,
    driver,
    lead,
    user,
    log,
    reaper,
    human,
    procsOf,
    spawnIdle,
    spawnHibernated,
    spawnErrored,
    row,
    terminatedBy,
  };
}
type S = Awaited<ReturnType<typeof setup>>;

/** Awaits every `setLastActivity` write the runtime fired so far (they are fire-and-forget). */
async function activityWrites(spy: { mock: { results: { value: unknown }[] } }) {
  await Promise.all(spy.mock.results.map((r) => r.value));
}

test("reaps a hibernated and an errored child after the TTL (by @brownie)", async () => {
  const s = await setup();
  const a = await s.spawnHibernated("a");
  const b = await s.spawnErrored("b");
  now = Date.now() + 3 * day - 60_000; // not yet
  await s.reaper.run();
  expect(await s.terminatedBy(a.id)).toBeNull();
  now += 2 * 60_000;
  await s.reaper.run();
  expect(await s.terminatedBy(a.id)).toBe("@brownie");
  expect(await s.terminatedBy(b.id)).toBe("@brownie");
  await a.rt.settled();
  await b.rt.settled();
  for (const c of [a, b]) {
    expect(c.rt.live().status).toBe("terminated");
    const evs = (await s.t.app.store.after(c.id, 0, 1000)).map((e) => e.event);
    expect(evs.filter((e) => e.type === "terminated")).toEqual([
      { type: "terminated", by: "@brownie" },
    ]);
  }
});

const neverReaped: [string, (s: S) => Promise<Child>][] = [
  ["warm (process running)", (s) => s.spawnIdle("w")],
  [
    "busy (background task)",
    async (s) => {
      const c = await s.spawnIdle("bg");
      c.proc.emit(ev.background([{ taskId: "t1", description: "build" }]));
      await c.rt.settled();
      return c;
    },
  ],
  [
    "cron-pinned",
    async (s) => {
      const c = await s.spawnIdle("cr");
      c.proc.emit(ev.cron("cron-1"));
      await c.rt.settled();
      return c;
    },
  ],
  [
    "queued",
    async (s) => {
      const c = await s.spawnHibernated("q");
      // The child's credential is rate-limit paused, so its wake waits in the queue.
      s.t.app.runtimes.supervisor.pause(
        liveCredentialId(c.rt.agent),
        new Date(Date.now() + 3_600_000),
        true,
      );
      await s.human(c.rt, "hi");
      expect(s.t.app.runtimes.supervisor.isQueued(c.id)).toBe(true);
      return c;
    },
  ],
  [
    "owed a continue notice",
    async (s) => {
      const c = await s.spawnHibernated("ow");
      await s.t.app.store.setNoticeOwed(c.id, true);
      return c;
    },
  ],
  [
    "on a paused credential",
    async (s) => {
      const c = await s.spawnHibernated("pc");
      // Paused past the reaper's (moved) clock: a pause can outlast the TTL. The credential it started on (its spawner's).
      const credential = (await s.t.app.store.agentByIdSystem(c.id))?.startedCredentialId;
      if (!credential) throw new Error("the child never started");
      await s.t.app.store.pauseCredential(credential, new Date(now + 4 * day), true);
      return c;
    },
  ],
];

test.each(neverReaped)("never reaps a child that is %s", async (_n, make) => {
  const s = await setup();
  const c = await make(s);
  now = Date.now() + 3 * day + 1;
  await s.reaper.run();
  expect(await s.terminatedBy(c.id)).toBeNull();
  expect(c.rt.isTerminated()).toBe(false); // no latch left behind either
});

test("recent activity (a process start, a turn end) resets the clock", async () => {
  const s = await setup();
  const c = await s.spawnHibernated("r");
  const old = new Date(Date.now() - 4 * day);
  await s.t.db.update(schema.agents).set({ lastActivityAt: old }).where(eq(schema.agents.id, c.id));
  const writes = vi.spyOn(s.t.app.store, "setLastActivity");
  await s.human(c.rt, "more work");
  await c.rt.settled();
  const proc = s.procsOf(c.id).at(-1) as FakeProcess;
  proc.emit(ev.session("sess-r"));
  await c.rt.settled();
  await activityWrites(writes);
  const started = (await s.row(c.id)).lastActivityAt;
  expect(started.getTime()).toBeGreaterThan(old.getTime()); // process_started moved it
  proc.emit(ev.turn(), ev.usage(), ev.end());
  await c.rt.settled();
  await activityWrites(writes);
  expect((await s.row(c.id)).lastActivityAt.getTime()).toBeGreaterThanOrEqual(started.getTime());
  expect(writes.mock.calls.length).toBeGreaterThanOrEqual(3); // start, delivery, turn end
  expect(await c.rt.hibernate("warm_window")).toBe(true);
  await c.rt.settled();
  // Now idle and hibernated, but recently active: three days from the old stamp, not from now.
  now = old.getTime() + 3 * day + 60_000;
  await s.reaper.run();
  expect(await s.terminatedBy(c.id)).toBeNull();
});

test("a lost activity write never gets a recently active child reaped", async () => {
  const s = await setup();
  const c = await s.spawnHibernated("lw");
  const old = new Date(Date.now() - 4 * day);
  await s.t.db.update(schema.agents).set({ lastActivityAt: old }).where(eq(schema.agents.id, c.id));
  vi.spyOn(s.t.app.store, "setLastActivity").mockRejectedValue(new Error("the database blipped"));
  await s.human(c.rt, "more work");
  await c.rt.settled();
  const proc = s.procsOf(c.id).at(-1) as FakeProcess;
  proc.emit(ev.session("sess-lw"), ev.turn(), ev.usage(), ev.end());
  await c.rt.settled();
  expect(await c.rt.hibernate("warm_window")).toBe(true);
  await c.rt.settled();
  expect((await s.row(c.id)).lastActivityAt).toEqual(old); // every write was lost
  now = Date.now() + 60_000; // the row alone says idle for 4 days; the runtime saw activity just now
  await s.reaper.run();
  expect(await s.terminatedBy(c.id)).toBeNull();
  expect(c.rt.isTerminated()).toBe(false);
});

test("a queued waking fact keeps the child; a peer event alone doesn't", async () => {
  const s = await setup();
  const a = await s.spawnHibernated("hu");
  const b = await s.spawnHibernated("hp");
  const update = await s.t.app.store.createOrgRow({
    kind: "system",
    toAgentId: a.id,
    subjectAgentId: s.lead.id,
    notice: "crashed",
    body: "a fact",
  });
  await a.rt.receive(update);
  const peer = await s.t.app.store.createOrgRow({
    kind: "peer_joined",
    toAgentId: b.id,
    subjectAgentId: a.id,
    notice: "peer",
    body: "joined",
  });
  await b.rt.receive(peer);
  now = Date.now() + 3 * day + 1;
  await s.reaper.run();
  expect(await s.terminatedBy(a.id)).toBeNull();
  expect(a.rt.isTerminated()).toBe(false);
  expect(await s.terminatedBy(b.id)).toBe("@brownie");
});

test("last_activity_at never moves backwards when an older write lands last", async () => {
  const s = await setup();
  const c = await s.spawnHibernated("m");
  const newer = new Date(Date.now() + 60_000);
  const older = new Date(Date.now() - day);
  await s.t.app.store.setLastActivity(c.id, newer);
  await s.t.app.store.setLastActivity(c.id, older);
  expect((await s.row(c.id)).lastActivityAt.getTime()).toBe(newer.getTime());
});

/** Wraps the terminator: `during` runs inside the window between the reaper's latch and the transaction. */
function duringTermination(s: S, during: () => Promise<void>) {
  const original = s.t.app.terminator.terminate.bind(s.t.app.terminator);
  return vi
    .spyOn(s.t.app.terminator, "terminate")
    .mockImplementation(async (...a: Parameters<typeof original>) => {
      await during();
      return original(...a);
    });
}

test("a wake requested right after the check can't start a process (latch); a failing transaction unlatches", async () => {
  const s = await setup();
  const c = await s.spawnHibernated("l");
  const startsBefore = s.procsOf(c.id).length;
  duringTermination(s, async () => {
    expect(c.rt.isTerminated()).toBe(true); // latched inside the check job
    await s.human(c.rt, "are you there?");
    await c.rt.settled();
    expect(s.procsOf(c.id)).toHaveLength(startsBefore); // queued, no wake
  });
  vi.spyOn(s.t.app.store, "terminateRows").mockRejectedValueOnce(
    new Error("the database went away"),
  );
  now = Date.now() + 3 * day + 1;
  await s.reaper.run();
  expect(s.log.error).toHaveBeenCalledWith(
    expect.objectContaining({ agent: c.handle }),
    "terminating an idle spawned agent failed; retrying next sweep",
  );
  expect(await s.terminatedBy(c.id)).toBeNull();
  expect(c.rt.isTerminated()).toBe(false);
  await c.rt.settled();
  // What arrived in the window is delivered normally.
  const proc = s.procsOf(c.id).at(-1) as FakeProcess;
  expect(s.procsOf(c.id)).toHaveLength(startsBefore + 1);
  expect(proc.sent.flat().map((m) => m.body)).toContain("are you there?");
});

test("a failed TTL termination undoes only its own latch: another termination's survives", async () => {
  const s = await setup();
  const c = await s.spawnHibernated("k");
  // Another termination (a human's) latches provisionally while the reaper's is in flight.
  duringTermination(s, async () => c.rt.markTerminated({ committed: false }));
  vi.spyOn(s.t.app.store, "terminateRows").mockRejectedValueOnce(
    new Error("the database went away"),
  );
  now = Date.now() + 3 * day + 1;
  await s.reaper.run();
  expect(await s.terminatedBy(c.id)).toBeNull();
  expect(c.rt.isTerminated()).toBe(true); // the human's latch still holds
  c.rt.unmarkTerminated(); // the human's transaction fails too
  expect(c.rt.isTerminated()).toBe(false);
});

test("workspace deleted after the grace, not when pinned; unpin after grace deletes at the next run; a planted symlink is removed as a link", async () => {
  const s = await setup();
  const a = await s.spawnHibernated("a");
  const b = await s.spawnHibernated("b");
  for (const c of [a, b])
    await s.t.app.terminator.terminate(c.id, await seedTestUser(s.t.db, "or"));
  await a.rt.settled();
  await b.rt.settled();
  const ws = s.t.app.workspace;
  const outside = mkdtempSync(path.join(tmpdir(), "bwn-outside-"));
  writeFileSync(path.join(outside, "keep.txt"), "not the agent's");
  symlinkSync(outside, path.join(ws.workdir(a.ref), "planted"));
  // The Brownie-owned state folder (persona backups live there once a reset happened).
  const stateA = agentStateDir(s.t.brownieHome, a.ref);
  mkdirSync(path.join(stateA, "persona"), { recursive: true });
  await s.t.app.store.setWorkspacePinned(b.id, true);

  now = Date.now() + 3 * day - 60_000; // inside the grace
  await s.reaper.run();
  expect(existsSync(ws.workdir(a.ref))).toBe(true);

  now += 2 * 60_000; // past it
  await s.reaper.run();
  expect(existsSync(ws.workdir(a.ref))).toBe(false);
  expect(existsSync(stateA)).toBe(false);
  expect(existsSync(path.join(outside, "keep.txt"))).toBe(true); // the link went, not its target
  expect((await s.row(a.id)).workspaceDeletedAt).toEqual(new Date(now));
  expect(existsSync(ws.workdir(b.ref))).toBe(true); // pinned
  expect((await s.row(b.id)).workspaceDeletedAt).toBeNull();

  await s.t.app.store.setWorkspacePinned(b.id, false);
  now += SWEEP_INTERVAL_MS;
  await s.reaper.run();
  expect(existsSync(ws.workdir(b.ref))).toBe(false);
  expect((await s.row(b.id)).workspaceDeletedAt).toEqual(new Date(now));
});

test("a pin that lands after the candidate was read unpinned keeps the workspace (re-read under the lock)", async () => {
  const s = await setup();
  const c = await s.spawnHibernated("p");
  await s.t.app.terminator.terminate(c.id, await seedTestUser(s.t.db, "or"));
  await c.rt.settled();
  const ws = s.t.app.workspace;
  mkdirSync(path.join(agentStateDir(s.t.brownieHome, c.ref), "persona"), { recursive: true });
  const observed: boolean[] = [];
  const original = ws.deleteWorkspace.bind(ws);
  vi.spyOn(ws, "deleteWorkspace").mockImplementation(async (ref, stillUnpinned, markDeleted) => {
    // The candidate query read it unpinned; the guard agrees before the race.
    observed.push(await stillUnpinned());
    // The pin route (Task 16's shape) takes the workspace lock first and pins.
    await ws.lock.run(ref, () => s.t.app.store.setWorkspacePinned(c.id, true));
    return original(
      ref,
      async () => {
        const v = await stillUnpinned();
        observed.push(v);
        return v;
      },
      markDeleted,
    );
  });
  now = Date.now() + 3 * day + 1;
  await s.reaper.run();
  expect(observed).toEqual([true, false]);
  expect(existsSync(ws.workdir(c.ref))).toBe(true);
  expect(existsSync(agentStateDir(s.t.brownieHome, c.ref))).toBe(true);
  expect((await s.row(c.id)).workspaceDeletedAt).toBeNull();
});

test("a failing deletion is logged and retried by the next run", async () => {
  const s = await setup();
  const c = await s.spawnHibernated("f");
  await s.t.app.terminator.terminate(c.id, await seedTestUser(s.t.db, "or"));
  await c.rt.settled();
  vi.spyOn(s.t.app.workspace, "deleteWorkspace").mockRejectedValueOnce(
    new Error("EBUSY: resource busy or locked"),
  );
  now = Date.now() + 3 * day + 1;
  await s.reaper.run();
  expect(s.log.error).toHaveBeenCalledWith(
    expect.objectContaining({ agent: c.handle }),
    "deleting a workspace failed; retrying next sweep",
  );
  expect(existsSync(s.t.app.workspace.workdir(c.ref))).toBe(true);
  expect((await s.row(c.id)).workspaceDeletedAt).toBeNull();
  await s.reaper.run();
  expect(existsSync(s.t.app.workspace.workdir(c.ref))).toBe(false);
  expect((await s.row(c.id)).workspaceDeletedAt).not.toBeNull();
});

test("stuck: a terminated stop_failed child is force-removed and its slot released; skipped while its stop is in progress", async () => {
  const s = await setup();
  const release = vi.spyOn(s.t.app.runtimes.supervisor, "release");
  const releasesOf = (id: string) => release.mock.calls.filter(([a]) => a === id).length;

  // A stop in progress: never stuck, nothing done to it.
  const busy = await s.spawnIdle("s1");
  busy.proc.holdStop = true;
  await s.t.app.terminator.terminate(busy.id, await seedTestUser(s.t.db, "or"));
  await busy.rt.settled();
  expect(busy.proc.stopped).toBe(true);
  expect(await busy.rt.sweepStuck()).toBe("still");
  await s.reaper.run();
  expect(releasesOf(busy.id)).toBe(0);
  expect(busy.proc.forceKilled).toBe(false);
  busy.proc.releaseStop();
  await busy.rt.settled();
  expect(releasesOf(busy.id)).toBe(1);

  // stop_failed: its stop timed out and every escalation failed, the termination's too.
  const c = await s.spawnIdle("s2");
  c.proc.stopResult = { code: null, signal: null, timedOut: true };
  c.proc.emitExitOnStop = false;
  c.proc.forceKill = async () => {
    throw new Error("kill: operation not permitted");
  };
  expect(await c.rt.hibernate("warm_window")).toBe(true);
  await c.rt.settled();
  await s.t.app.terminator.terminate(c.id, await seedTestUser(s.t.db, "or"));
  await c.rt.settled();
  expect((await s.row(c.id)).errorKind).toBe("stop_failed");
  expect(c.proc.exited).toBe(false);
  expect(releasesOf(c.id)).toBe(0);

  // The sweep retries the escalation (it now works); the exit cleans up and gives the slot back.
  c.proc.forceKill = async () => {
    c.proc.forceKilled = true;
    c.proc.exit(137);
  };
  now += SWEEP_INTERVAL_MS;
  await s.reaper.run();
  await c.rt.settled();
  expect(c.proc.forceKilled).toBe(true);
  expect(c.proc.exited).toBe(true);
  expect(releasesOf(c.id)).toBe(1);
  const r = await s.row(c.id);
  expect(r.errorKind).toBeNull();
  expect(r.runtimeJournal).toBeNull();
  // Cleared: a later run leaves it alone (no second release), and its workspace becomes deletable.
  await s.reaper.run();
  expect(await c.rt.sweepStuck()).toBe("none");
  expect(releasesOf(c.id)).toBe(1);
  const evs = (await s.t.app.store.after(c.id, 0, 1000)).map((e) => e.event);
  expect(evs.filter((e) => e.type === "terminated")).toHaveLength(1);
});

test("a stuck agent's workspace is kept past the grace until it is cleared", async () => {
  const s = await setup();
  const c = await s.spawnIdle("k");
  c.proc.stopResult = { code: null, signal: null, timedOut: true };
  c.proc.emitExitOnStop = false;
  c.proc.forceKill = async () => {
    throw new Error("kill: operation not permitted");
  };
  await s.t.app.terminator.terminate(c.id, await seedTestUser(s.t.db, "or"));
  await c.rt.settled();
  expect((await s.row(c.id)).errorKind).toBe("stop_failed");
  now = Date.now() + 3 * day + 1;
  await s.reaper.run();
  await c.rt.settled();
  expect(existsSync(s.t.app.workspace.workdir(c.ref))).toBe(true);
  expect((await s.row(c.id)).workspaceDeletedAt).toBeNull();
});

test("the sweep appends a terminated event a crash after the commit lost", async () => {
  const s = await setup();
  const c = await s.spawnHibernated("e");
  // The commit happened (the row says so) but the stop job never ran.
  const boss = await seedTestUser(s.t.db, "boss");
  await s.t.db
    .update(schema.agents)
    .set({ terminatedAt: new Date(), terminatedBy: boss.id })
    .where(eq(schema.agents.id, c.id));
  await s.reaper.run();
  const evs = (await s.t.app.store.after(c.id, 0, 1000)).map((e) => e.event);
  expect(evs.filter((e) => e.type === "terminated")).toEqual([
    { type: "terminated", by: mentionOf(boss.ref) },
  ]);
  await s.reaper.run();
  const again = (await s.t.app.store.after(c.id, 0, 1000)).map((e) => e.event);
  expect(again.filter((e) => e.type === "terminated")).toHaveLength(1);
});

test("the stuck sweep is bounded: 50 long-terminated, cleanly removed agents load no runtime", async () => {
  const s = await setup();
  const ids: string[] = [];
  for (let i = 0; i < 50; i++) {
    const id = `gone-${i}`;
    ids.push(id);
    await insertAgent(s.t.sql, {
      id,
      handle: `gone-${i}`,
      reportsTo: s.lead.id,
      terminatedAt: new Date(now - day),
    });
  }
  const load = vi.spyOn(s.t.app.runtimes, "load");
  await s.reaper.run();
  expect(load.mock.calls.filter(([id]) => ids.includes(id))).toEqual([]);
  expect(await s.t.app.store.stuckCandidates(new Date(now - 2 * SWEEP_INTERVAL_MS))).toEqual([]);
});

test("stuck candidates: stop_failed, a kept journal, or a recent termination", async () => {
  const s = await setup();
  const at = (ms: number) => new Date(now - ms);
  const rows: [string, { errorKind?: string; journal?: boolean; terminatedAt: Date }][] = [
    ["stop-failed", { errorKind: "stop_failed", terminatedAt: at(day) }],
    ["journal", { journal: true, terminatedAt: at(day) }],
    ["recent", { terminatedAt: at(SWEEP_INTERVAL_MS) }],
    ["old-clean", { terminatedAt: at(day) }],
    ["old-errored", { errorKind: "crash", terminatedAt: at(day) }],
  ];
  for (const [id, r] of rows) {
    await insertAgent(s.t.sql, {
      id,
      handle: id,
      reportsTo: s.lead.id,
      terminatedAt: r.terminatedAt,
      errorKind: r.errorKind ?? null,
    });
    if (r.journal)
      await s.t
        .sql`update agents set runtime_journal = ${JSON.stringify({ tasks: [], crons: [] })}::jsonb where id = ${id}`;
  }
  const found = await s.t.app.store.stuckCandidates(new Date(now - 2 * SWEEP_INTERVAL_MS));
  expect(found.map((r) => r.id).sort()).toEqual(["journal", "recent", "stop-failed"]);
});

test("the interval runs every 10 minutes and stops on close", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const s = await setup();
  const run = vi.spyOn(s.t.app.reaper, "run").mockResolvedValue();
  vi.advanceTimersByTime(SWEEP_INTERVAL_MS - 1);
  expect(run).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(run).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(SWEEP_INTERVAL_MS);
  expect(run).toHaveBeenCalledTimes(2);
  await s.t.app.close();
  vi.advanceTimersByTime(3 * SWEEP_INTERVAL_MS);
  expect(run).toHaveBeenCalledTimes(2);
});

test("a stopped reaper starts no run, and a run requested during one joins it", async () => {
  const s = await setup();
  const candidates = vi.spyOn(s.t.app.store, "ttlCandidates");
  await Promise.all([s.reaper.run(), s.reaper.run()]);
  expect(candidates).toHaveBeenCalledTimes(1);
  s.reaper.stop();
  await s.reaper.run();
  expect(candidates).toHaveBeenCalledTimes(1);
});

/** B3 §8.1: a session of `lead` (a row; it never starts), idle since `idleMs` before the injected clock. */
async function idleSession(s: S, name: string, idleMs: number) {
  const id = `session-${name}`;
  await insertAgent(s.t.sql, {
    id,
    handle: `lead-${name}`,
    kind: "session",
    reportsTo: s.lead.id,
    sessionName: name,
  });
  await s.t
    .sql`update agents set last_activity_at = ${new Date(now - idleMs).toISOString()} where id = ${id}`;
  return id;
}
const refOfId = async (s: S, id: string) =>
  (await s.t.sql<{ ref: string }[]>`select ref from principals where id = ${id}`)[0]?.ref ?? "";
const archivedBy = async (s: S, id: string) => {
  const [r] = await s.t.sql<{ archived_at: Date | null; archived_by: string | null }[]>`
    select archived_at, archived_by from agents where id = ${id}`;
  return r;
};
const idleNotices = (s: S) =>
  s.t.sql<{ body: string; state: string }[]>`
    select body, state from messages where kind = 'system' and notice = 'session_idle_archived' and to_id = ${s.lead.id}`;

test("a session idle for 24 hours is archived by Brownie and its parent told with its last message", async () => {
  const s = await setup();
  const id = await idleSession(s, "pricing", day + 1000);
  await s.t.sql`insert into messages (id, kind, from_id, to_id, body, state, recipient_ids)
    values ('m-old', 'message', ${id}, ${s.lead.id}, 'first', 'delivered', ${[s.lead.id]}),
           ('m-last', 'message', ${id}, ${s.lead.id}, 'Prices are in the sheet.', 'delivered', ${[s.lead.id]})`;
  await s.t.sql`update messages set created_at = now() - interval '2 hours' where id = 'm-old'`;
  await s.reaper.run();
  const a = await archivedBy(s, id);
  expect(a?.archived_at).not.toBeNull();
  expect(a?.archived_by).toBeNull(); // Brownie
  const [n, ...rest] = await idleNotices(s);
  expect(rest).toEqual([]);
  expect(n?.body).toBe(
    `${mentionOf(await refOfId(s, id))} ended after 24 hours idle. Its last message to you:\n> Prices are in the sheet.`,
  );
  // A message-like notice wakes the parent: it reaches the parent's process, not left passive in the queue.
  await vi.waitFor(() =>
    expect(
      JSON.stringify(
        s.driver.starts.filter((p) => p.spec.agentId === s.lead.id).map((p) => p.sent),
      ),
    ).toContain("ended after 24 hours idle"),
  );
});

test("a session with no message to its parent says none", async () => {
  const s = await setup();
  const id = await idleSession(s, "quiet", day + 1000);
  await s.reaper.run();
  expect((await idleNotices(s))[0]?.body).toBe(
    `${mentionOf(await refOfId(s, id))} ended after 24 hours idle. Its last message to you: none`,
  );
});

test("a session idle for 23 hours isn't archived", async () => {
  const s = await setup();
  const id = await idleSession(s, "pricing", day - 3_600_000);
  await s.reaper.run();
  expect((await archivedBy(s, id))?.archived_at).toBeNull();
  expect(await idleNotices(s)).toEqual([]);
});

test("a session whose spawned agent is working isn't archived", async () => {
  const s = await setup();
  const id = await idleSession(s, "pricing", day + 1000);
  await insertAgent(s.t.sql, {
    id: "kid",
    handle: "lead-pricing-kid",
    kind: "ephemeral",
    reportsTo: id,
  });
  const real = s.t.app.runtimes.statusOf.bind(s.t.app.runtimes);
  vi.spyOn(s.t.app.runtimes, "statusOf").mockImplementation((a) =>
    a.id === "kid" ? "working" : real(a),
  );
  await s.reaper.run();
  expect((await archivedBy(s, id))?.archived_at).toBeNull();
  expect(await idleNotices(s)).toEqual([]);
});

test("a session that is itself working isn't archived", async () => {
  const s = await setup();
  const id = await idleSession(s, "pricing", day + 1000);
  const real = s.t.app.runtimes.statusOf.bind(s.t.app.runtimes);
  vi.spyOn(s.t.app.runtimes, "statusOf").mockImplementation((a) =>
    a.id === id ? "working" : real(a),
  );
  await s.reaper.run();
  expect((await archivedBy(s, id))?.archived_at).toBeNull();
});

test("the sweep archives a session with idle spawned children without confirm, and never reaches one with working children", async () => {
  const s = await setup();
  const idle = await idleSession(s, "calm", day + 1000);
  await insertAgent(s.t.sql, {
    id: "kid-idle",
    handle: "lead-calm-kid",
    kind: "ephemeral",
    reportsTo: idle,
  });
  const busy = await idleSession(s, "busy", day + 2000);
  await insertAgent(s.t.sql, {
    id: "kid-busy",
    handle: "lead-busy-kid",
    kind: "ephemeral",
    reportsTo: busy,
  });
  const real = s.t.app.runtimes.statusOf.bind(s.t.app.runtimes);
  vi.spyOn(s.t.app.runtimes, "statusOf").mockImplementation((a) =>
    a.id === "kid-busy" ? "working" : real(a),
  );
  await s.reaper.run();
  expect(s.log.error).not.toHaveBeenCalled();
  expect((await archivedBy(s, idle))?.archived_at).not.toBeNull();
  expect((await archivedBy(s, busy))?.archived_at).toBeNull();
  expect(
    (
      await s.t.sql<
        { terminated_at: Date | null }[]
      >`select terminated_at from agents where id = 'kid-idle'`
    )[0]?.terminated_at,
  ).not.toBeNull(); // the idle child ended with its session
});

test("a spawned agent that is waiting keeps its session from being archived", async () => {
  const s = await setup();
  const id = await idleSession(s, "pricing", day + 1000);
  await insertAgent(s.t.sql, {
    id: "kid",
    handle: "lead-pricing-kid",
    kind: "ephemeral",
    reportsTo: id,
  });
  const real = s.t.app.runtimes.statusOf.bind(s.t.app.runtimes);
  vi.spyOn(s.t.app.runtimes, "statusOf").mockImplementation((a) =>
    a.id === "kid" ? "waiting" : real(a),
  );
  await s.reaper.run();
  expect((await archivedBy(s, id))?.archived_at).toBeNull();
});

test("a loaded session whose process is idle (not only hibernated) is archived", async () => {
  const s = await setup();
  const id = await idleSession(s, "pricing", day + 1000);
  const real = s.t.app.runtimes.statusOf.bind(s.t.app.runtimes);
  vi.spyOn(s.t.app.runtimes, "statusOf").mockImplementation((a) =>
    a.id === id ? "idle" : real(a),
  );
  await s.reaper.run();
  expect((await archivedBy(s, id))?.archived_at).not.toBeNull();
  expect(await idleNotices(s)).toHaveLength(1);
});

test("a session that gets input after the candidate read is left alone", async () => {
  const s = await setup();
  const id = await idleSession(s, "pricing", day + 1000);
  let busy = false;
  const real = s.t.app.runtimes.statusOf.bind(s.t.app.runtimes);
  vi.spyOn(s.t.app.runtimes, "statusOf").mockImplementation((a) =>
    a.id === id && busy ? "working" : real(a),
  );
  const reports = s.t.app.store.liveEphemeralReports.bind(s.t.app.store);
  vi.spyOn(s.t.app.store, "liveEphemeralReports").mockImplementation(async (b) => {
    const r = await reports(b);
    busy = true; // a message lands while the reports are being read
    return r;
  });
  const archive = vi.spyOn(s.t.app.agents, "archiveByServer");
  await s.reaper.run();
  expect(archive).not.toHaveBeenCalled();
  expect((await archivedBy(s, id))?.archived_at).toBeNull();
  expect(await idleNotices(s)).toEqual([]);
});

test("a session archived by someone else in between gets no idle notice", async () => {
  const s = await setup();
  const id = await idleSession(s, "pricing", day + 1000);
  const reports = s.t.app.store.liveEphemeralReports.bind(s.t.app.store);
  vi.spyOn(s.t.app.store, "liveEphemeralReports").mockImplementation(async (b) => {
    const r = await reports(b);
    await s.t.sql`update agents set archived_at = now() where id = ${id}`; // a human's archive landed
    return r;
  });
  await s.reaper.run();
  expect(await idleNotices(s)).toEqual([]);
  expect(s.log.error).not.toHaveBeenCalled();
});

test("one session's failing archive doesn't stop the next", async () => {
  const s = await setup();
  const a = await idleSession(s, "first", day + 5000);
  const b = await idleSession(s, "second", day + 1000);
  const real = s.t.app.agents.archiveByServer.bind(s.t.app.agents);
  vi.spyOn(s.t.app.agents, "archiveByServer").mockImplementation(async (id) => {
    if (id === a) throw new Error("the database blipped");
    return real(id);
  });
  await s.reaper.run();
  expect(s.log.error).toHaveBeenCalledWith(
    expect.objectContaining({ agent: "lead-first" }),
    "archiving an idle session failed; retrying next sweep",
  );
  expect((await archivedBy(s, a))?.archived_at).toBeNull();
  expect((await archivedBy(s, b))?.archived_at).not.toBeNull();
});

test("the reaper never deletes a workspace because of a session", async () => {
  const s = await setup();
  // Sessions long ended: one archived, one deleted (its tombstone), both idle and archived 10 days before the clock.
  const archived = await idleSession(s, "archived", 10 * day);
  const deleted = await idleSession(s, "deleted", 10 * day);
  await s.t.sql`update agents set archived_at = ${new Date(now - 10 * day).toISOString()}
    where id in (${archived}, ${deleted})`;
  await s.t
    .sql`update agents set deleted_at = ${new Date(now - 9 * day).toISOString()} where id = ${deleted}`;
  const workdir = s.t.app.workspace.workdir(await refOfId(s, s.lead.id));
  writeFileSync(path.join(workdir, "notes.md"), "shared work");
  await s.reaper.run();
  expect(existsSync(path.join(workdir, "notes.md"))).toBe(true);
  const rows = await s.t.sql<{ terminated_at: Date | null; workspace_deleted_at: Date | null }[]>`
    select terminated_at, workspace_deleted_at from agents where id in (${archived}, ${deleted}, ${s.lead.id})`;
  expect(rows).toEqual(Array(3).fill({ terminated_at: null, workspace_deleted_at: null }));
});
