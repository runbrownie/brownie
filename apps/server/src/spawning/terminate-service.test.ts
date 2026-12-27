import { randomUUID } from "node:crypto";
import { type Db, schema } from "@brownie/db";
import { mentionOf } from "@brownie/shared/mentions";
import { and, eq } from "drizzle-orm";
import { afterEach, describe, expect, test, vi } from "vitest";
import { AgentTerminatedError } from "../agents/errors.ts";
import { ev, FakeDriver, type FakeProcess } from "../agents/testing/fake-driver.ts";
import { DriveError } from "../drive/client.ts";
import { agentFolder, EVERYONE, projectFolder } from "../drive/layout.ts";
import { callTool } from "../mcp/testing/mcp-client.ts";
import { peerLeftOf } from "../messaging/peer-body.ts";
import type { AgentRecord } from "../principals/principal-store.ts";
import { writeProfileFiles } from "../profiles/testing/profile-files.ts";
import { makeTestApp } from "../test/helpers.ts";
import { seedTestUser, testRef } from "../test/principals.ts";
import { asRunning } from "../test/running.ts";

type T = Awaited<ReturnType<typeof makeTestApp>>;
let t: T | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await t?.close();
  t = undefined;
});

const writeProfile = (app: { db: Db; home: string }, name: string, y: string) =>
  writeProfileFiles(app.db, app.home, name, {
    "profile.yaml": y,
    "AGENTS.md": `# ${name}\n`,
  });

/** A spawner `lead` (may spawn `dev`) and `pm`, which reports to lead. */
async function setup() {
  const driver = new FakeDriver();
  t = await makeTestApp({ harnesses: { claude: { driver } } });
  const app = t;
  await writeProfile(
    app,
    "dev",
    "display_name: Dev\ndescription: Builds.\nharness: claude\nrunner: this-machine-host\n",
  );
  const lead = await app.seedAgent({
    handle: "lead",
    yaml: { may_spawn: ["dev"] },
  });
  // I2 §6.2: spawning follows the spawner's running process.
  await asRunning(app.app, lead);
  const pm = await app.seedAgent({ handle: "pm" });
  await app.db.update(schema.agents).set({ reportsTo: lead.id }).where(eq(schema.agents.id, pm.id));
  return { t: app, driver, lead, pm };
}

/** Spawns `dev-<suffix>-<random>` from `spawner`, lets its brief start it, and ends its first turn: a started, idle child. */
async function spawnIdle(app: T, driver: FakeDriver, spawner: AgentRecord, suffix: string) {
  const r = await app.app.spawner.spawn(
    spawner.id,
    { profile: "dev", description: "Does the work", prompt: "Do it", suffix },
    null,
  );
  if (!r.ok) throw new Error(r.message);
  const rt = await app.app.runtimes.load(r.agentId);
  if (!rt) throw new Error("no runtime");
  await rt.settled();
  const proc = driver.starts.find((p) => p.spec.agentId === r.agentId) as FakeProcess;
  proc.emit(...ev.fullTurn(`sess-${suffix}`));
  await rt.settled();
  return { id: r.agentId, handle: r.handle, rt, proc };
}

const rowsTo = (app: T, agentId: string, kind: "peer_left" | "peer_joined" | "system") =>
  app.db
    .select()
    .from(schema.messages)
    .where(and(eq(schema.messages.toId, agentId), eq(schema.messages.kind, kind)));
/**
 * Holds the termination's transaction open right after its `terminateRows` (locks taken, rows written, not committed):
 * `entered` resolves then, and `release()` lets it commit. `during` runs inside that window first.
 */
function holdTermination(app: T, during: () => Promise<void> = async () => {}) {
  let release!: () => void;
  const released = new Promise<void>((r) => {
    release = r;
  });
  let enter!: () => void;
  const entered = new Promise<void>((r) => {
    enter = r;
  });
  const original = app.app.store.terminateRows.bind(app.app.store);
  vi.spyOn(app.app.store, "terminateRows").mockImplementation(async (...a) => {
    const rejected = await original(...a);
    await during();
    enter();
    await released;
    return rejected;
  });
  return { entered, release };
}

/** Resolves once another backend waits on a row lock in a query containing `like` (a `for no key update` one by default). */
async function lockWaiter(app: T, like = "for no key update") {
  for (;;) {
    const [w] = await app.sql`select count(*)::int as n from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'
        and query ilike ${`%${like}%`}`;
    if ((w?.n ?? 0) >= 1) return;
  }
}

const stateOf = async (app: T, id: string) =>
  (await app.db.select().from(schema.messages).where(eq(schema.messages.id, id)))[0]?.state;

test("terminate: one transaction (row, peer rows), the stop job, and nothing forwarded after", async () => {
  const { t, driver, lead, pm } = await setup();
  const child = await spawnIdle(t, driver, lead, "x1");

  const or = await seedTestUser(t.db, "or");
  expect(await t.app.terminator.terminate(child.id, or)).toEqual({ status: "terminated" });
  const row = await t.app.store.agentByIdSystem(child.id);
  expect(row).toMatchObject({ terminatedBy: or.id, attempting: false });
  expect(row?.terminatedAt).toBeInstanceOf(Date);
  expect(child.rt.isTerminated()).toBe(true);
  expect(t.app.runtimes.statusOf({ id: child.id, status: "hibernated" })).toBe("terminated");

  await child.rt.settled();
  expect(child.proc.stopped).toBe(true);
  const evs = (await t.app.store.after(child.id, 0, 1000)).map((e) => e.event);
  expect(evs.filter((e) => e.type === "terminated")).toEqual([
    { type: "terminated", by: mentionOf(or.ref) },
  ]);

  // A human terminated it: the spawner hears it as a report, its other report as a peer; both bodies round-trip.
  const toLead = await rowsTo(t, lead.id, "peer_left");
  expect(toLead).toEqual([
    expect.objectContaining({ subjectAgentId: child.id, notice: "report", state: "pending" }),
  ]);
  expect(peerLeftOf(toLead[0]?.body ?? "")).toEqual({
    reason: "terminated",
    by: mentionOf(or.ref),
  });
  expect(toLead[0]?.body).toBe(
    `${mentionOf(testRef(child.id))} (${child.handle}) left: terminated by ${mentionOf(or.ref)}.`,
  );
  expect(await rowsTo(t, pm.id, "peer_left")).toEqual([
    expect.objectContaining({ subjectAgentId: child.id, notice: "peer" }),
  ]);
});

test("terminate_agent: only your own spawned agents; idempotent; persistent agents refuse", async () => {
  const { t, driver, lead, pm } = await setup();
  const other = await t.seedAgent({ handle: "other", yaml: { may_spawn: ["dev"] } });
  const child = await spawnIdle(t, driver, lead, "x2");
  const notYours = (handle: string) => ({
    ok: false,
    message: `@${handle} isn't an agent you spawned.`,
  });
  expect(await t.app.terminator.terminateChild(other.id, child.handle)).toEqual(
    notYours(child.handle),
  );
  expect(await t.app.terminator.terminateChild(lead.id, "pm")).toEqual(notYours("pm"));
  expect(await t.app.terminator.terminateChild(lead.id, "@nobody")).toEqual(notYours("nobody"));
  expect((await t.app.store.agentByIdSystem(child.id))?.terminatedAt).toBeNull();

  expect(await t.app.terminator.terminateChild(lead.id, ` @${child.handle} `)).toMatchObject({
    ok: true,
    handle: child.handle,
  });
  expect(await t.app.terminator.terminateChild(lead.id, child.handle)).toMatchObject({
    ok: true,
    handle: child.handle,
  });
  expect((await t.app.store.agentByIdSystem(child.id))?.terminatedBy).toBe(lead.id);
  await child.rt.settled();
  const evs = (await t.app.store.after(child.id, 0, 1000)).map((e) => e.event);
  expect(evs.filter((e) => e.type === "terminated")).toHaveLength(1);

  await expect(
    t.app.terminator.terminate(pm.id, await seedTestUser(t.db, "or")),
  ).rejects.toMatchObject({
    status: 409,
    code: "not_ephemeral",
  });
});

test("the spawner gets no peer row about its own terminate; the other reports do", async () => {
  const { t, driver, lead, pm } = await setup();
  const a = await spawnIdle(t, driver, lead, "aa");
  const b = await spawnIdle(t, driver, lead, "bb");
  await t.app.terminator.terminateChild(lead.id, a.handle);
  expect(await rowsTo(t, lead.id, "peer_left")).toEqual([]);
  for (const id of [b.id, pm.id]) {
    const rows = await rowsTo(t, id, "peer_left");
    expect(rows).toEqual([expect.objectContaining({ subjectAgentId: a.id, notice: "peer" })]);
    expect(rows[0]?.body).toBe(
      `${mentionOf(testRef(a.id))} (${a.handle}) left: terminated by ${mentionOf(testRef(lead.id))}.`,
    );
  }
});

test("pending rows to it are rejected; its own pending updates to the spawner still go out", async () => {
  const { t, driver, lead } = await setup();
  const { user } = await t.signUpUser();
  const a = await spawnIdle(t, driver, lead, "ca");
  await spawnIdle(t, driver, lead, "cb"); // a's peer_joined about cb: held, never due alone
  const [peerRow] = await rowsTo(t, a.id, "peer_joined");
  expect(peerRow?.state).toBe("pending");
  // A direct message committed but not yet handed over when the termination commits.
  const direct = await t.app.store.createMessage({
    from: { userId: user.id },
    toAgentId: a.id,
    recipientIds: [a.id],
    body: "are you there?",
    urgent: false,
  });
  // a's denied tool use reaches its spawner as a passive fact, which waits there as a note.
  a.proc.emit(
    ev.turn(),
    {
      type: "permission_denied",
      toolName: "Bash",
      callId: "t9",
      reasonType: "classifier",
      reason: "risky",
    },
    ev.end(),
  );
  await a.rt.settled();
  const [update] = await rowsTo(t, lead.id, "system");
  expect(update).toMatchObject({ subjectAgentId: a.id, state: "pending" });

  await t.app.terminator.terminate(a.id, await seedTestUser(t.db, "or"));
  expect(await stateOf(t, peerRow?.id ?? "")).toBe("rejected");
  expect(await stateOf(t, direct.id)).toBe("rejected");
  expect(await stateOf(t, update?.id ?? "")).toBe("pending");
  // The late hand-off of the direct message finds the committed latch.
  await expect(t.app.runtimes.deliver(direct, "human")).rejects.toBeInstanceOf(
    AgentTerminatedError,
  );
  // A new send is refused by the Router.
  expect(
    (await t.app.router.send({ userId: user.id, handle: user.handle }, [a.handle], "hello?", false))
      .results,
  ).toMatchObject([{ status: "refused", code: "terminated" }]);
});

test("a forward that started before the commit and finishes after it writes nothing", async () => {
  const { t, driver, lead } = await setup();
  const child = await spawnIdle(t, driver, lead, "fw");
  const before = await rowsTo(t, lead.id, "system");
  const hold = holdTermination(t);
  const terminating = t.app.terminator.terminate(child.id, await seedTestUser(t.db, "or"));
  await hold.entered;
  const forwarding = t.app.router.forward({
    agentId: child.id,
    fact: "errored",
    body: "a late report",
  });
  await lockWaiter(t); // the forward waits on the child's row lock the termination holds
  hold.release();
  await terminating;
  await forwarding;
  expect(await rowsTo(t, lead.id, "system")).toEqual(before);
});

test("a send racing the termination is accepted, then its row is rejected and never written", async () => {
  const { t, driver, lead } = await setup();
  const { user } = await t.signUpUser();
  const child = await spawnIdle(t, driver, lead, "sr");
  const hold = holdTermination(t);
  const terminating = t.app.terminator.terminate(child.id, await seedTestUser(t.db, "or"));
  await hold.entered;
  // The Router reads the child live (the commit hasn't happened); its row commits after terminateRows ran and is
  // handed to the provisional latch, which queues it without writing.
  const {
    results: [r],
  } = await t.app.router.send(
    { userId: user.id, handle: user.handle },
    [child.handle],
    "still there?",
    false,
  );
  if (!r || r.status === "refused") throw new Error("the send was refused");
  hold.release();
  await terminating;
  expect(await stateOf(t, r.id)).toBe("rejected");
  await child.rt.settled();
  expect(child.proc.sent.flat().map((m) => m.body)).not.toContain("still there?");
});

test("rows handed over during the provisional window are rejected once it commits, held ones too", async () => {
  const { t, driver, lead } = await setup();
  const { user } = await t.signUpUser();
  const child = await spawnIdle(t, driver, lead, "pw");
  const ids: string[] = [];
  holdTermination(t, async () => {
    // Committed outside the termination's transaction after its reject-pending update ran, then handed over.
    const direct = await t.app.store.createMessage({
      from: { userId: user.id },
      toAgentId: child.id,
      recipientIds: [child.id],
      body: "late",
      urgent: false,
    });
    const held = await t.app.store.createOrgRow({
      kind: "system",
      toAgentId: child.id,
      subjectAgentId: lead.id,
      notice: "denied",
      body: "a fact",
    });
    ids.push(direct.id, held.id);
    await child.rt.deliver(direct, { sender: "human", fromLabel: `@${user.handle}` });
    await child.rt.receive(held);
  }).release();
  await t.app.terminator.terminate(child.id, await seedTestUser(t.db, "or"));
  expect(ids).toHaveLength(2);
  for (const id of ids) expect(await stateOf(t, id)).toBe("rejected");
});

test("a failed transaction undoes the provisional latch: what arrived meanwhile is delivered", async () => {
  const { t, driver, lead } = await setup();
  const { user } = await t.signUpUser();
  const child = await spawnIdle(t, driver, lead, "fx");
  const row = await t.app.store.createMessage({
    from: { userId: user.id },
    toAgentId: child.id,
    recipientIds: [child.id],
    body: "meanwhile",
    urgent: false,
  });
  const original = t.app.store.terminateRows.bind(t.app.store);
  vi.spyOn(t.app.store, "terminateRows").mockImplementation(async (...a) => {
    // The provisional latch is set: the row is queued, not written and not rejected.
    await child.rt.deliver(row, { sender: "human", fromLabel: `@${user.handle}` });
    expect(child.proc.sent.flat().map((m) => m.body)).not.toContain("meanwhile");
    await original(...a);
    throw new Error("the database went away");
  });
  await expect(
    t.app.terminator.terminate(child.id, await seedTestUser(t.db, "or")),
  ).rejects.toThrow("the database went away");
  expect(child.rt.isTerminated()).toBe(false);
  expect((await t.app.store.agentByIdSystem(child.id))?.terminatedAt).toBeNull();
  await child.rt.settled();
  expect(child.proc.sent.flat().map((m) => m.body)).toContain("meanwhile");
  expect(child.proc.stopped).toBe(false);

  // Through the tool the failure is one sentence that says what to do.
  expect(await t.app.terminator.terminateChild(lead.id, child.handle)).toEqual({
    ok: false,
    message: `@${child.handle} couldn't be terminated; try again.`,
  });
  expect(child.rt.isTerminated()).toBe(false);
});

test("a termination during app.close(): no server-restarted notice for it, and the reopened app adds nothing", async () => {
  const { t, driver, lead } = await setup();
  const child = await spawnIdle(t, driver, lead, "sd");
  // Mid-turn with live background work: a plain shutdown would leave it a server-restarted notice.
  child.proc.emit(ev.turn(), ev.background([{ taskId: "t1", description: "build" }]));
  await child.rt.settled();
  const hold = holdTermination(t);
  const terminating = t.app.terminator.terminate(child.id, await seedTestUser(t.db, "or"));
  await hold.entered;
  // Shutdown inside the provisional window: its hibernate("shutdown") wins the stop, and the exit takes the terminate
  // path (the latch, not the recorded intent, chooses it). Task 15b: the stop cuts the open turn, so it first journals
  // `turnWasOpen` on the child's row, and that write waits for the termination's commit; the process stops after it.
  const closing = t.app.close();
  await lockWaiter(t, "runtime_journal");
  expect(child.proc.stopped).toBe(false);
  hold.release();
  await terminating;
  await closing;
  expect(child.proc.stopped).toBe(true);
  await child.rt.settled();
  const notices = () =>
    t.db
      .select()
      .from(schema.messages)
      .where(
        and(eq(schema.messages.toId, child.id), eq(schema.messages.notice, "server_restarted")),
      );
  expect(await notices()).toEqual([]);
  const terminatedEvents = async () =>
    (await t.app.store.after(child.id, 0, 1000)).filter((e) => e.event.type === "terminated");
  expect(await terminatedEvents()).toHaveLength(1);
  const lost = (await t.app.store.after(child.id, 0, 1000)).map((e) => e.event);
  expect(lost).toContainEqual(
    expect.objectContaining({ type: "background_work_lost", reason: "terminated" }),
  );
  expect(lost).not.toContainEqual(expect.objectContaining({ type: "hibernated" }));

  // The next boot neither wakes nor notifies it, and records nothing twice.
  const startsBefore = driver.starts.filter((p) => p.spec.agentId === child.id).length;
  const next = await t.reopen();
  expect(driver.starts.filter((p) => p.spec.agentId === child.id)).toHaveLength(startsBefore);
  expect(await notices()).toEqual([]);
  const after = (await next.app.store.after(child.id, 0, 1000)).map((e) => e.event.type);
  expect(after.filter((type) => type === "terminated")).toHaveLength(1);
  expect(after).not.toContain("reconciled");
});

/** An open hold between two agents. */
async function openHold(app: T, p: string, q: string) {
  const [x, y] = p < q ? [p, q] : [q, p];
  const holdId = randomUUID();
  await app.db
    .insert(schema.loopHolds)
    .values({ id: holdId, agentA: x, agentB: y, openedAt: new Date() });
  return holdId;
}
/** A `loop_held` row of a hold, parked and never handed over. */
const heldRow = (app: T, loopHoldId: string, fromId: string, toId: string, body: string) =>
  app.app.store.createMessage({
    from: { agentId: fromId },
    toAgentId: toId,
    recipientIds: [toId],
    body,
    urgent: false,
    state: "loop_held",
    loopHoldId,
  });

test("terminating an agent rejects its loop-held rows; archiving leaves them held", async () => {
  const { t, driver, lead, pm } = await setup();
  const a = await spawnIdle(t, driver, lead, "la");
  const b = pm;
  const hold = await openHold(t, a.id, b.id);
  const toA = await heldRow(t, hold, b.id, a.id, "held to a");
  const toB = await heldRow(t, hold, a.id, b.id, "held to b");
  expect(await t.app.store.pendingQueue(a.id)).not.toContainEqual(
    expect.objectContaining({ id: toA.id }),
  );
  await t.app.agents.archive(await t.refOf(b.handle), {
    kind: "human",
    ref: "k7x2m9qd",
    handle: "or",
  });
  expect(await stateOf(t, toB.id)).toBe("loop_held");
  await t.app.terminator.terminate(a.id, await seedTestUser(t.db, "or"));
  expect(await stateOf(t, toA.id)).toBe("rejected");
  expect(await stateOf(t, toB.id)).toBe("loop_held");
});

test("boot rejects loop-held rows to terminated agents and leaves the others", async () => {
  const { t, driver, lead } = await setup();
  const a = await spawnIdle(t, driver, lead, "ba");
  const b = await spawnIdle(t, driver, lead, "bb");
  const hold = await openHold(t, a.id, b.id);
  const toA = await heldRow(t, hold, b.id, a.id, "to a");
  const toB = await heldRow(t, hold, a.id, b.id, "to b");
  // The crash window: terminated without the transaction having rejected what raced in.
  await t.db
    .update(schema.agents)
    .set({ terminatedAt: new Date(), terminatedBy: (await seedTestUser(t.db, "or")).id })
    .where(eq(schema.agents.id, a.id));
  await t.app.store.rejectPendingToTerminated();
  expect(await stateOf(t, toA.id)).toBe("rejected");
  expect(await stateOf(t, toB.id)).toBe("loop_held");
});

test("terminate_agent by its mention terminates silently; by a plain handle it warns", async () => {
  const { t, driver, lead } = await setup();
  const url = `http://127.0.0.1:${t.app.agentListener.port}`;
  const token = t.app.agentTokens.mint(lead.id).token;
  const a = await spawnIdle(t, driver, lead, "w1");
  const b = await spawnIdle(t, driver, lead, "w2");
  const [aRef] = await t.sql`select ref from principals where handle = ${a.handle}`;
  const [bRef] = await t.sql`select ref from principals where handle = ${b.handle}`;
  const mentioned = await callTool(url, token, "terminate_agent", {
    target: `<@${aRef?.ref}|stale>`,
  });
  expect(mentioned.isError).toBeFalsy();
  expect(JSON.parse(mentioned.content[0]?.text ?? "")).toEqual({
    handle: a.handle,
    mention: `<@${aRef?.ref}|${a.handle}>`,
    status: "terminated",
  });
  const plain = await callTool(url, token, "terminate_agent", { target: b.handle });
  expect(JSON.parse(plain.content[0]?.text ?? "").warnings).toEqual([
    `Plain mention detected: @${b.handle} was resolved to <@${bRef?.ref}|${b.handle}>. Mention as <@ref|handle>.`,
  ]);
});

describe("the drive's lists when an agent ends", () => {
  /** A started, idle spawned agent and a started, idle `pm`; each ends in its own way. */
  async function ending() {
    const s = await setup();
    const { t: app, driver, lead, pm } = s;
    const kid = await spawnIdle(app, driver, lead, "dl");
    const or = await seedTestUser(app.db, "or");
    await app.app.router.send({ agentId: lead.id }, ["@pm"], "Do it", false);
    const rt = await app.app.runtimes.load(pm.id);
    if (!rt) throw new Error("no runtime");
    await rt.settled();
    const proc = driver.starts.find((p) => p.spec.agentId === pm.id) as FakeProcess;
    proc.emit(...ev.fullTurn("sess-pm"));
    await rt.settled();
    const { drive } = app;
    return {
      ...s,
      drive,
      kid,
      /** Whether the list at `path` names the agent. */
      has: (path: string, id: string) =>
        (drive.acl(path) ?? []).some((e) => e.principal.startsWith(`user:${id}.`)),
      ends: {
        terminate: {
          id: kid.id,
          rt: kid.rt,
          proc: kid.proc,
          run: () => app.app.terminator.terminate(kid.id, or),
        },
        archive: {
          id: pm.id,
          rt,
          proc,
          run: async () =>
            app.app.agents.archive(await app.refOf("pm"), {
              kind: "human",
              ref: or.ref,
              handle: "or",
            }),
        },
      },
    };
  }

  test.each(["terminate", "archive"] as const)(
    "%s doesn't wait for a drive that hangs; its lists are written once it answers",
    async (how) => {
      const { drive, has, ends } = await ending();
      const { id, rt, proc, run } = ends[how];
      const own = agentFolder(testRef(id));
      // A seeded agent has no list of its own yet.
      const before = [has(own, id), has(EVERYONE, id)];
      expect(before).toEqual([how === "terminate", true]);
      const release = drive.hold("setAcl");
      try {
        const late = new Promise((r) => setTimeout(r, 5000, "still waiting"));
        expect(await Promise.race([run(), late])).not.toBe("still waiting");
        await rt.settled();
        expect(proc.stopped).toBe(true);
        await vi.waitFor(() => expect(drive.waiting("setAcl")).toBe(1));
        expect([has(own, id), has(EVERYONE, id)]).toEqual(before);
      } finally {
        release();
      }
      await vi.waitFor(() => expect([has(own, id), has(EVERYONE, id)]).toEqual([false, false]));
    },
  );

  test.each(["terminate", "archive"] as const)(
    "%s stops the process while the drive answers nothing at all, the avatar's read included",
    async (how) => {
      const { drive, has, ends } = await ending();
      const { id, rt, proc, run } = ends[how];
      const release = drive.holdAll();
      let ended: Promise<unknown> | undefined;
      try {
        ended = run();
        // An archive's answer reads the avatar, so only a terminate's can come before the release.
        if (how === "terminate") {
          const late = new Promise((r) => setTimeout(r, 3000, "still waiting"));
          expect(await Promise.race([ended, late])).toEqual({ status: "terminated" });
        }
        await vi.waitFor(() => expect(proc.stopped).toBe(true), { timeout: 3000 });
        await rt.settled();
        await vi.waitFor(() => expect(drive.waiting("stat")).toBeGreaterThan(0));
        expect(has(EVERYONE, id)).toBe(true);
      } finally {
        release();
        await ended;
      }
      await vi.waitFor(() => expect(has(EVERYONE, id)).toBe(false));
    },
  );

  test("an archive's lists wait for its process to stop", async () => {
    const { has, ends } = await ending();
    const { id, proc, run } = ends.archive;
    proc.holdStop = true;
    let done = false;
    const ended = run().finally(() => {
      done = true;
    });
    try {
      await vi.waitFor(() => expect(proc.stopped).toBe(true));
      await new Promise((r) => setTimeout(r, 300));
      expect(has(EVERYONE, id)).toBe(true);
      expect(done).toBe(false);
    } finally {
      proc.releaseStop();
      await ended;
    }
    await vi.waitFor(() => expect(has(EVERYONE, id)).toBe(false));
  });

  test("with a project's move back refused, both ends succeed at once, and the retry puts it back without them", async () => {
    const { t, driver, lead, pm, drive, kid, has, ends } = await ending();
    const project = randomUUID();
    await t.sql`insert into projects (id, name, name_key, folder) values (${project}, 'P', 'p', 'p')`;
    for (const id of [lead.id, pm.id, kid.id])
      await t.sql`insert into project_agents (project_id, agent_id) values (${project}, ${id})`;
    // A spawn writes every project's list.
    await spawnIdle(t, driver, lead, "mk");
    const place = projectFolder("p");
    const on = (path: string) => [lead.id, pm.id, kid.id].map((id) => has(path, id));
    expect(on(place)).toEqual([true, true, true]);
    await drive.write(`${place}/plan.md`, Buffer.from("plan"));
    const id = (await drive.stat(place))?.id;
    await drive.move(place, "/else");
    const move = drive.move;
    let refused = 0;
    drive.move = async (from, to) => {
      if (to !== place) return move(from, to);
      refused++;
      throw new DriveError(500, "internal", "no");
    };
    try {
      await ends.archive.run();
      await ends.terminate.run();
      for (const e of [ends.archive, ends.terminate]) {
        await e.rt.settled();
        expect(e.proc.stopped).toBe(true);
      }
      await vi.waitFor(() =>
        expect([pm.id, kid.id].map((x) => has(EVERYONE, x))).toEqual([false, false]),
      );
      await vi.waitFor(() => expect(refused).toBeGreaterThan(0));
      expect((await drive.stat("/else"))?.id).toBe(id);
    } finally {
      drive.move = move;
    }
    await vi.waitFor(() => expect(on(place)).toEqual([true, false, false]), { timeout: 15_000 });
    expect((await drive.stat(place))?.id).toBe(id);
    expect((await drive.read(`${place}/plan.md`))?.body.toString()).toBe("plan");
    expect(await drive.stat("/else")).toBeUndefined();
  }, 30_000);

  test("a spawn waits for the drive, so the first start finds its folder", async () => {
    const { t, lead } = await setup();
    const release = t.drive.hold("setAcl");
    let done = false;
    const spawning = t.app.spawner
      .spawn(lead.id, { profile: "dev", description: "d", prompt: "Do it", suffix: "wt" }, null)
      .finally(() => {
        done = true;
      });
    try {
      await vi.waitFor(() => expect(t.drive.waiting("setAcl")).toBe(1));
      await new Promise((r) => setTimeout(r, 100));
      expect(done).toBe(false);
    } finally {
      release();
    }
    const r = await spawning;
    if (!r.ok) throw new Error(r.message);
    expect(t.drive.acl(agentFolder(testRef(r.agentId)))).toBeDefined();
    await (await t.app.runtimes.load(r.agentId))?.settled();
  });
});
