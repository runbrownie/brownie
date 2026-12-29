import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { createTestDb } from "../test/helpers.ts";
import { principalSql, testRef } from "../test/principals.ts";
import { AgentRuntime } from "./agent-runtime.ts";
import { EventBus } from "./event-bus.ts";
import { EventStore } from "./event-store.ts";
import { liveCredentialId } from "./live-credential.ts";
import { notices } from "./notices.ts";
import type { PreparedSpec } from "./start.ts";
import { ev, FakeDriver } from "./testing/fake-driver.ts";
import { testHarnesses } from "./testing/harnesses.ts";
import { insertAgent } from "./testing/rows.ts";
import {
  hostRun,
  noForward,
  noopTokens,
  replyAsAgent,
  sendAs,
  testEffective,
} from "./testing/runtime-harness.ts";
import { RecordingSlots } from "./testing/slots.ts";

let t: Awaited<ReturnType<typeof createTestDb>>;
let store: EventStore;
let n = 0;
beforeAll(async () => {
  t = await createTestDb();
  store = new EventStore(t.db);
  await t.sql.unsafe(principalSql("u1", "human", "or"));
  await t.sql`insert into users (id, name, email) values ('u1', 'Or', 'or@x.io')`;
});
afterAll(() => t.close());

let driver: FakeDriver;
let rt: AgentRuntime;
let id: string;
const forwarded: unknown[] = [];
async function make(
  o: {
    spawned?: boolean;
    browserNotice?: PreparedSpec["browserNotice"];
    mcpNotice?: PreparedSpec["mcpNotice"];
    status?: string;
    errorKind?: string;
    /** Rows written before the runtime's `init()`, so its boot load sees them. */
    seed?: (id: string) => Promise<void>;
    log?: { error: (...a: unknown[]) => void };
  } = {},
) {
  n += 1;
  id = `p${n}`;
  if (o.spawned) {
    await insertAgent(t.sql, { id: `lead${n}`, handle: `lead${n}` });
    await insertAgent(t.sql, { id, handle: `pas${n}`, reportsTo: `lead${n}` });
    await t.sql`update agents set kind = 'ephemeral' where id = ${id}`;
  } else
    await insertAgent(t.sql, {
      id,
      handle: `pas${n}`,
      ...(o.status ? { status: o.status } : {}),
      ...(o.errorKind ? { errorKind: o.errorKind } : {}),
    });
  driver = new FakeDriver();
  forwarded.length = 0;
  const agent = await store.agentByIdSystem(id);
  if (!agent) throw new Error("no agent");
  await o.seed?.(id);
  rt = new AgentRuntime({
    tokens: noopTokens,
    forward: async (f) => void forwarded.push(f),
    agent,
    store,
    bus: new EventBus(),
    harnesses: testHarnesses(driver),
    prepareStart: async (a) => ({
      credentialId: liveCredentialId(a),
      credentialGeneration: 0,
      agentId: a.id,
      ref: a.id,
      cwd: "/w",
      env: {},
      bin: "claude",
      ...hostRun(a),
      harness: { id: "claude", permissionMode: "auto" },
      mounts: [],
      effective: testEffective(),
      ...(o.browserNotice ? { browserNotice: o.browserNotice } : {}),
      ...(o.mcpNotice ? { mcpNotice: o.mcpNotice } : {}),
    }),
    log: { debug() {}, info() {}, warn() {}, error() {}, ...o.log },
    slots: new RecordingSlots(),
  });
  await rt.init();
}
void noForward;
beforeEach(() => make());

const notice = () =>
  store.createNotice({
    toAgentId: id,
    notice: "crons_stopped",
    body: "@or stopped your crons: every 5 minutes.",
  });
const attempting = async () =>
  (await t.sql<{ attempting: boolean }[]>`select attempting from agents where id = ${id}`)[0]
    ?.attempting;
const send = (body: string) => sendAs(store, rt, { fromUserId: "u1", body, urgent: false });
/** A report's fact about itself, written as the Router writes it: a `system` row from Brownie, about the report. */
const factOf = (notice: string, report: string) =>
  store.createOrgRow({
    kind: "system",
    toAgentId: id,
    subjectAgentId: report,
    notice,
    body: `${notice} body`,
  });
async function runIdle() {
  await send("boot");
  driver.last.emit(ev.session(), ev.turn()); // the batch is written once the session starts
  await rt.settled();
  await replyAsAgent(store, id); // answered: no end-of-loop reminder is owed
  driver.last.emit(ev.usage(), ev.end());
  await rt.settled();
}

test("only the passive notice queued: not deliverable, no boot wake", async () => {
  await notice();
  await rt.init();
  expect(rt.hasDeliverable()).toBe(false);
  expect((await store.bootWakes()).map((w) => w.id)).not.toContain(id);
  // a real notice still counts
  await store.createNotice({ toAgentId: id, notice: "restart", body: "x" });
  expect((await store.bootWakes()).map((w) => w.id)).toContain(id);
});

test("a running idle process is never sent the passive notice alone; the exit doesn't wake it for it", async () => {
  await runIdle();
  await rt.postNotice("crons_stopped", "@or stopped your crons: every 5 minutes.");
  expect(driver.last.sent).toHaveLength(1); // only the boot batch
  expect(rt.queueItems().map((q) => q.kind)).toEqual(["notice"]);
  expect(rt.hibernatable()).toBe(true);
  await rt.hibernate("warm_window");
  await rt.settled();
  expect(driver.starts).toHaveLength(1); // no queued_items wake
  expect(rt.queueItems()).toHaveLength(1);
});

test("a later human message goes out as one batch with the notice first, then the message", async () => {
  await runIdle();
  await rt.postNotice("crons_stopped", "stopped");
  await send("hello again");
  driver.last.emit(ev.turn());
  await rt.settled();
  const batch = driver.last.sent[1] ?? [];
  expect(batch.map((m) => [m.kind, m.from])).toEqual([
    ["system", "@brownie"],
    ["message", `<@${testRef("u1")}|or>`],
  ]);
});

test("a compact queued behind the passive notice still runs; the notice stays queued", async () => {
  await runIdle();
  await rt.postNotice("crons_stopped", "stopped");
  await rt.compact({ by: "<@or>" });
  await rt.settled();
  expect(driver.last.controls.map((c) => (c as { cmd: string }).cmd)).toContain("compact");
  expect(rt.queueItems().map((q) => q.kind)).toEqual(["notice"]);
});

test("a second notice of the type replaces the first: one pending row", async () => {
  await notice();
  await store.createNotice({ toAgentId: id, notice: "crons_stopped", body: "newer" });
  const rows =
    await t.sql`select body from messages where to_id = ${id} and notice = 'crons_stopped' and state = 'pending'`;
  expect(rows).toEqual([{ body: "newer" }]);
});

test("the Reaper may reap a spawned agent whose only queued item is the passive notice, not one with a real notice", async () => {
  await make({ spawned: true });
  await t.sql`update agents set last_activity_at = '2020-01-01' where id = ${id}`;
  await notice();
  await rt.init();
  expect(await rt.reaperCheck(Date.now())).toBe(true);
  await make({ spawned: true });
  await t.sql`update agents set last_activity_at = '2020-01-01' where id = ${id}`;
  await store.createNotice({ toAgentId: id, notice: "restart", body: "x" });
  await rt.init();
  expect(await rt.reaperCheck(Date.now())).toBe(false);
});

test("a queued report_config_changed never wakes the manager: not deliverable, no boot wake", async () => {
  await insertAgent(t.sql, { id: `rep${n}`, handle: `rep${n}`, reportsTo: id });
  await store.createNotice({
    toAgentId: id,
    notice: "report_config_changed",
    body: notices.reportConfigChanged({ by: "@hr", report: `rep${n}`, lines: ["added skill tdd"] }),
    subjectAgentId: `rep${n}`,
  });
  await rt.init();
  expect(rt.hasDeliverable()).toBe(false);
  expect((await store.bootWakes()).map((w) => w.id)).not.toContain(id);
});

test("a queued viewport_tasks_stopped never wakes the agent: not deliverable, no boot wake", async () => {
  await store.createNotice({
    toAgentId: id,
    notice: "viewport_tasks_stopped",
    body: notices.viewportTasksStopped({ name: "Or", tasks: ["npm run dev"], skipped: [] }),
  });
  await rt.init();
  expect(rt.hasDeliverable()).toBe(false);
  expect((await store.bootWakes()).map((w) => w.id)).not.toContain(id);
});

test("recordReportNotice on a running idle manager queues the notice without sending it", async () => {
  await runIdle();
  await insertAgent(t.sql, { id: `rep${n}`, handle: `rep${n}`, reportsTo: id });
  await rt.recordReportNotice(`rep${n}`, "<@hr000000>", ["added skill tdd"]);
  expect(driver.last.sent).toHaveLength(1); // only the boot batch
  expect(rt.queueItems().map((q) => q.kind)).toEqual(["notice"]);
  expect(rt.hibernatable()).toBe(true);
  await send("hello again");
  driver.last.emit(ev.turn());
  await rt.settled();
  const batch = driver.last.sent[1] ?? [];
  expect(batch.map((m) => [m.kind, m.from, m.body])).toEqual([
    [
      "system",
      "@brownie",
      `<@hr000000|unknown> changed <@${testRef(`rep${n}`)}|rep${n}>'s configuration:\n- added skill tdd`,
    ],
    ["message", `<@${testRef("u1")}|or>`, "hello again"],
  ]);
});

// ---------- Browser notices queued at the launch (browser spec §4.5, §6.1) ----------

test.each([
  ["browser_tool_missing", notices.browserToolMissing({}, "0.45.0")],
  ["browser_unsupported", notices.browserUnsupported({ runner: "gpu-box", cause: "rootless" })],
] as const)(
  "launching queues %s as a passive notice that wakes nothing by itself",
  async (type, text) => {
    await make({ browserNotice: { type, text } });
    await send("boot");
    expect(driver.last).toBeDefined();
    const sent = (driver.last.sent[0] ?? []).filter((m) => m.kind === "system");
    expect(sent.map((m) => m.body)).toEqual([text]);
    driver.last.emit(ev.session(), ev.turn(), ev.usage(), ev.end());
    await rt.settled();
    expect(rt.hasDeliverable()).toBe(false);
  },
);

test("launching queues mcp_left_out as a passive notice that wakes nothing by itself", async () => {
  const text = notices.mcpLeftOut([
    { server: "gh", message: "m1" },
    { server: "s", message: "m2" },
  ]);
  expect(text).toBe('MCP server "gh" was left out: m1\nMCP server "s" was left out: m2');
  await make({ mcpNotice: { type: "mcp_left_out", text } });
  await send("boot");
  const sent = (driver.last.sent[0] ?? []).filter((m) => m.kind === "system");
  expect(sent.map((m) => m.body)).toEqual([text]);
  driver.last.emit(ev.session(), ev.turn(), ev.usage(), ev.end());
  await rt.settled();
  expect(rt.hasDeliverable()).toBe(false);
});

test("a failing addNotice at the launch never blocks it", async () => {
  await make({ browserNotice: { type: "browser_tool_missing", text: "x" } });
  vi.spyOn(rt, "addNotice").mockRejectedValue(new Error("db down"));
  await send("boot");
  expect(driver.last).toBeDefined();
  expect(driver.last.sent[0]?.map((m) => m.kind)).toEqual(["message"]);
});

test("a browser start that failed on the proxy queues browser_start_failed: passive, one per type, and it rides along with the next message", async () => {
  await make();
  await rt.browserStartFailed("proxy_password_refused");
  await rt.browserStartFailed("proxy_password_refused");
  await rt.settled();
  expect(rt.hasDeliverable()).toBe(false); // wakes nothing by itself
  expect(driver.starts).toHaveLength(0);
  await send("hello");
  const sent = (driver.last.sent[0] ?? []).filter((m) => m.kind === "system");
  expect(sent.map((m) => m.body)).toEqual([notices.browserStartFailed("proxy_password_refused")]);
  expect(notices.browserStartFailed("proxy_password_refused")).toBe(
    "Your built-in browser couldn't start: its proxy password can't contain @, quotes or spaces. A human can fix it in your Browser setting.",
  );
  expect(notices.browserStartFailed("proxy_secret_missing")).toBe(
    "Your built-in browser couldn't start: the secret its proxy password names is missing. A human can fix it in your Browser setting.",
  );
});

// It rides along only with a start that is still that fallback (docker-inside.db.test.ts); any other start drops it.
test("a docker_inside_unavailable notice wakes nothing by itself: passive", async () => {
  await make();
  await rt.addNotice("docker_inside_unavailable", notices.dockerInsideUnavailable("no_sysbox"));
  await rt.settled();
  expect(rt.hasDeliverable()).toBe(false); // wakes nothing by itself
  expect(driver.starts).toHaveLength(0);
});

// ---------- Antigravity spec §3.1 (D38): the customizations a Docker start's home scrub removed ----------

const removed = [
  { path: ".agents/hooks.json", adds: "hooks" },
  { path: ".gemini/config.json", adds: "environment variables" },
] as const;
const scrubbedRows = () =>
  t.sql<{ body: string }[]>`
    select body from messages where to_id = ${id} and notice = 'home_scrubbed' and state = 'pending'`;

test("homeScrubbedNotice queues one passive home_scrubbed row naming each file, and starts nothing", async () => {
  await rt.homeScrubbedNotice(removed);
  await rt.settled();
  expect((await scrubbedRows()).map((r) => r.body)).toEqual([
    "Removed .agents/hooks.json from this agent's home: it would add hooks Brownie doesn't control. Antigravity settings come from Configure.\n" +
      "Removed .gemini/config.json from this agent's home: it would add environment variables Brownie doesn't control. Antigravity settings come from Configure.",
  ]);
  expect(rt.hasDeliverable()).toBe(false); // wakes nothing by itself
  expect(driver.starts).toHaveLength(0);
  // It rides along with the next message.
  await send("hello");
  const sent = (driver.last.sent[0] ?? []).filter((m) => m.kind === "system");
  expect(sent.map((m) => m.body)).toEqual([notices.homeScrubbed(removed)]);
});

test("homeScrubbedNotice after a committed termination queues nothing", async () => {
  rt.markTerminated({ committed: true });
  await rt.homeScrubbedNotice(removed);
  await rt.settled();
  expect(await scrubbedRows()).toEqual([]);
  expect(driver.starts).toHaveLength(0);
});

test("homeScrubbedNotice swallows a failing addNotice and logs it", async () => {
  const error = vi.fn();
  await make({ log: { error } });
  vi.spyOn(rt, "addNotice").mockRejectedValue(new Error("db down"));
  await expect(rt.homeScrubbedNotice(removed)).resolves.toBeUndefined();
  expect(error).toHaveBeenCalledWith(
    expect.objectContaining({ err: expect.any(Error) }),
    "queuing the home scrub notice failed",
  );
  expect(driver.starts).toHaveLength(0);
});

test.each([
  "browser_tool_missing",
  "browser_unsupported",
  "browser_start_failed",
  "mcp_left_out",
  "home_scrubbed",
  "docker_inside_unavailable",
] as const)("a queued %s never wakes the agent at boot", async (notice) => {
  await store.createNotice({ toAgentId: id, notice, body: "x" });
  await rt.init();
  expect(rt.hasDeliverable()).toBe(false);
  expect((await store.bootWakes()).map((w) => w.id)).not.toContain(id);
});

// ---------- Report facts (spec §9.1): a fact wakes by its code or rides along as a passive note ----------

test("an idle manager is woken by an errored fact about its report, and the batch names the report", async () => {
  const rep = `rep${n + 1}`;
  await make();
  await insertAgent(t.sql, { id: rep, handle: rep, reportsTo: id });
  const row = await factOf("errored", rep);
  await rt.deliver(row, { sender: "agent", fromLabel: "@brownie", reason: "fact" });
  await rt.settled();
  expect(driver.starts).toHaveLength(1);
  const sent = (driver.last.sent[0] ?? []).filter((m) => m.kind === "system");
  expect(sent.map((m) => [m.about, m.body])).toEqual([
    [`<@${testRef(rep)}|${rep}>`, "errored body"],
  ]);
});

test("a denied fact never wakes a hibernated manager and rides along with the next message, in created order", async () => {
  const rep = `rep${n + 1}`;
  await make();
  await insertAgent(t.sql, { id: rep, handle: rep, reportsTo: id });
  await rt.receive(await factOf("denied", rep));
  await rt.settled();
  expect(driver.starts).toHaveLength(0);
  expect(rt.hasDeliverable()).toBe(false);
  await send("status?");
  driver.last.emit(ev.turn());
  await rt.settled();
  expect(driver.starts).toHaveLength(1);
  const batch = driver.last.sent[0] ?? [];
  expect(batch.map((m) => [m.kind, m.body])).toEqual([
    ["system", "denied body"],
    ["message", "status?"],
  ]);
});

test("an errored manager starts one attempt for a waking fact", async () => {
  const rep = `rep${n + 1}`;
  await make({ status: "errored", errorKind: "crash" });
  await insertAgent(t.sql, { id: rep, handle: rep, reportsTo: id });
  await rt.deliver(await factOf("errored", rep), {
    sender: "agent",
    fromLabel: "@brownie",
    reason: "fact",
  });
  await rt.settled();
  expect(driver.starts).toHaveLength(1);
  const started = (await store.after(id, 0, 100)).flatMap((e) =>
    e.event.type === "process_started" ? [e.event.reason] : [],
  );
  expect(started.at(-1)).toBe("fact");
  // The attempt is persisted (spec §9.2) until its turn ends, as a human's message's attempt is.
  expect(await attempting()).toBe(true);
  driver.last.emit(ev.session(), ev.turn(), ev.usage(), ev.end());
  await rt.settled();
  expect(await attempting()).toBe(false);
  expect(rt.live().status).toBe("idle");
});

test("a fact pending at boot is delivered on the next wake", async () => {
  const rep = `rep${n + 1}`;
  await make({
    seed: async (manager) => {
      await insertAgent(t.sql, { id: rep, handle: rep, reportsTo: manager });
      await store.createOrgRow({
        kind: "system",
        toAgentId: manager,
        subjectAgentId: rep,
        notice: "crashed",
        body: "crashed body",
      });
    },
  });
  await send("boot");
  const bodies = (driver.last.sent.flat() ?? []).map((m) => m.body);
  expect(bodies).toContain("crashed body");
});

test("an errored fact's batch envelope carries its fact code and names the report", async () => {
  const rep = `rep${n + 1}`;
  await make();
  await insertAgent(t.sql, { id: rep, handle: rep, reportsTo: id });
  await rt.deliver(await factOf("errored", rep), {
    sender: "agent",
    fromLabel: "@brownie",
    reason: "fact",
  });
  await rt.settled();
  const sent = (driver.last.sent[0] ?? []).filter((m) => m.kind === "system");
  expect(sent.map((m) => [m.fact, m.about])).toEqual([["errored", `<@${testRef(rep)}|${rep}>`]]);
});

test("loading an errored manager with a pending fact starts nothing; the fact rides along with Restart", async () => {
  const rep = `rep${n + 1}`;
  await make({
    status: "errored",
    errorKind: "crash",
    seed: async (manager) => {
      await insertAgent(t.sql, { id: rep, handle: rep, reportsTo: manager });
      await store.createOrgRow({
        kind: "system",
        toAgentId: manager,
        subjectAgentId: rep,
        notice: "crashed",
        body: "crashed body",
      });
    },
  });
  await rt.settled();
  expect(driver.starts).toHaveLength(0);
  await rt.restartNow({ by: "@or", force: false, changes: [] });
  await rt.settled();
  expect(driver.starts).toHaveLength(1);
  expect((driver.last.sent[0] ?? []).map((m) => m.body)).toContain("crashed body");
});

test("a waking fact delivered mid-turn reaches the running turn's batch", async () => {
  const rep = `rep${n + 1}`;
  await make();
  await insertAgent(t.sql, { id: rep, handle: rep, reportsTo: id });
  await send("boot");
  driver.last.emit(ev.session(), ev.turn());
  await rt.settled();
  await rt.deliver(await factOf("errored", rep), {
    sender: "agent",
    fromLabel: "@brownie",
    reason: "fact",
  });
  await rt.settled();
  expect(driver.starts).toHaveLength(1);
  expect(driver.last.sent.flat().map((m) => m.body)).toContain("errored body");
});

// ---------- Notes about projects (projects spec §5): passive, one row per change ----------

const projectNote = (body: string) =>
  store.createNotice({ toAgentId: id, notice: "project_changed", body });

test("notes about projects never wake a sleeping agent, now or at boot, and both go with its next message in order", async () => {
  const first = await projectNote("added");
  await rt.adoptNotice(first.id);
  const second = await projectNote("removed");
  await rt.adoptNotice(second.id);
  await rt.settled();
  expect(driver.starts).toHaveLength(0);
  expect(rt.hasDeliverable()).toBe(false);
  expect((await store.bootWakes()).map((w) => w.id)).not.toContain(id);

  await send("hello");
  driver.last.emit(ev.turn());
  await rt.settled();
  expect((driver.last.sent[0] ?? []).map((m) => m.body)).toEqual(["added", "removed", "hello"]);
});

test("a note's mention of another person's Chief of Staff reads as its owner's label", async () => {
  const [owner, chief] = [`owner${n}`, `cos${n}`];
  await t.sql.unsafe(principalSql(owner, "human", owner));
  await t.sql`insert into users (id, name, email) values (${owner}, 'Dana', ${`${owner}@x.io`})`;
  await insertAgent(t.sql, { id: chief, handle: chief, reportsTo: owner });
  await t.sql`update agents set chief_of_staff = true where id = ${chief}`;
  await rt.adoptNotice((await projectNote(`Added by <@${testRef(chief)}>.`)).id);

  await send("hello");
  driver.last.emit(ev.turn());
  await rt.settled();

  const body = (driver.last.sent[0] ?? [])[0]?.body;
  expect(body).toBe("Added by Dana's Chief of Staff.");
});
