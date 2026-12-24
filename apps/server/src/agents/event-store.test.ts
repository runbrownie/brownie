import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createTestDb } from "../test/helpers.ts";
import { principalSql, testRef } from "../test/principals.ts";
import { EventStore } from "./event-store.ts";
import { insertAgent, insertSchedule, insertScheduledMessage } from "./testing/rows.ts";

let t: Awaited<ReturnType<typeof createTestDb>>;
let store: EventStore;
beforeAll(async () => {
  t = await createTestDb();
  store = new EventStore(t.db);
  await t.sql.unsafe(principalSql("u1", "human", "or"));
  await t.sql`insert into users (id, name, email) values ('u1', 'Or', 'or@x.io')`;
  await insertAgent(t.sql, { id: "a1", handle: "dev" });
  await insertAgent(t.sql, { id: "a2", handle: "b" });
});
afterAll(() => t.close());

test("append assigns seq 1..n per agent, independently", async () => {
  const e1 = await store.append("a1", null, { type: "process_started", resumed: false });
  const e2 = await store.append("a1", null, { type: "turn_started" });
  const f1 = await store.append("a2", null, { type: "turn_started" });
  expect([e1.seq, e2.seq, f1.seq]).toEqual([1, 2, 1]);
  expect(e1).toMatchObject({
    agentRef: testRef("a1"),
    turnId: null,
    event: { type: "process_started", resumed: false },
  });
  expect(await store.lastSeq("a1")).toBe(2);
});

test("append caps oversized strings and returns the truncated map", async () => {
  const e = await store.append("a2", null, { type: "assistant_text", text: "x".repeat(70_000) });
  expect(e.truncated).toEqual({ text: 70_000 });
  // The returned DTO (what goes out live) carries the capped payload, same as replay (spec 6.4).
  const text = (e.event as { text: string }).text;
  expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(64 * 1024);
  expect(text.length).toBeLessThan(70_000);
  const [row] = await store.after("a2", e.seq - 1, 1);
  expect(row?.truncated).toEqual({ text: 70_000 });
  expect(row?.event).toEqual(e.event);
});

test("page: newest, before, around, missing around", async () => {
  for (let i = 0; i < 10; i++)
    await store.append("a1", null, { type: "assistant_text", text: `n${i}` });
  const newest = await store.page("a1", { limit: 3 });
  expect(newest?.events.map((e) => e.seq)).toEqual([10, 11, 12]);
  expect(newest?.hasMore).toEqual({ before: true, after: false });
  const before = await store.page("a1", { before: 10, limit: 3 });
  expect(before?.events.map((e) => e.seq)).toEqual([7, 8, 9]);
  const around = await store.page("a1", { around: 6, limit: 5 });
  expect(around?.events.map((e) => e.seq)).toEqual([4, 5, 6, 7, 8]);
  expect(around?.hasMore).toEqual({ before: true, after: true });
  expect(await store.page("a1", { around: 999, limit: 5 })).toBeNull();
});

test("a stored row of a type Brownie no longer writes is left out of pages and catch-up (browser spec §14)", async () => {
  await insertAgent(t.sql, { id: "old1", handle: "old" });
  await store.append("old1", null, { type: "turn_started" });
  // An event type removed since (no data migration: the row stays): no render, and no failure for the rest.
  await t.sql`insert into session_events (agent_id, seq, turn_id, type, payload)
    values ('old1', 2, null, 'removed_kind', '{"kind":"x"}'::jsonb)`;
  await store.append("old1", null, { type: "turn_started" });
  expect((await store.page("old1", { limit: 10 }))?.events.map((e) => e.seq)).toEqual([1, 3]);
  expect((await store.after("old1", 0, 10)).map((e) => e.seq)).toEqual([1, 3]);
});

test("a session_reset stored before Start over (no endedSession) still loads", async () => {
  await insertAgent(t.sql, { id: "old4", handle: "old4" });
  // Reset session wrote `{ by }` only; those rows stay (no data migration), so a page must still load them.
  await t.sql`insert into session_events (agent_id, seq, turn_id, type, payload)
    values ('old4', 1, null, 'session_reset', '{"by":"@or"}'::jsonb)`;
  await store.append("old4", null, { type: "turn_started" });
  const page = await store.page("old4", { limit: 10 });
  expect(page?.events.map((e) => e.event)).toEqual([
    { type: "session_reset", by: "@or" },
    { type: "turn_started" },
  ]);
  expect((await store.after("old4", 0, 10)).map((e) => e.seq)).toEqual([1, 2]);
});

const envelope = (id: string, kind: string) => ({
  id,
  from: "@dev",
  fromKind: "agent",
  kind,
  urgent: false,
  body: `body ${id}`,
  parts: [],
});

test("a stored message_in holding an envelope of a removed kind loads without that envelope", async () => {
  await insertAgent(t.sql, { id: "old2", handle: "old2" });
  // `member_update` left MESSAGE_KINDS; the row stays (no data migration), so the page loads without that envelope.
  const messages = [envelope("m1", "member_update"), envelope("m2", "message")];
  await t.sql`insert into session_events (agent_id, seq, turn_id, type, payload)
    values ('old2', 1, null, 'message_in', ${JSON.stringify({ messages })}::jsonb)`;
  const page = await store.page("old2", { limit: 10 });
  expect(page?.events).toHaveLength(1);
  expect(page?.events[0]?.event).toMatchObject({
    type: "message_in",
    messages: [{ id: "m2", kind: "message" }],
  });
});

test("a stored message_in whose envelopes are all of removed kinds is dropped from pages and catch-up", async () => {
  await insertAgent(t.sql, { id: "old3", handle: "old3" });
  await t.sql`insert into session_events (agent_id, seq, turn_id, type, payload)
    values ('old3', 1, null, 'message_in', ${JSON.stringify({ messages: [envelope("m1", "member_update")] })}::jsonb)`;
  await store.append("old3", null, { type: "turn_started" });
  expect((await store.page("old3", { limit: 10 }))?.events.map((e) => e.seq)).toEqual([2]);
  expect((await store.after("old3", 0, 10)).map((e) => e.seq)).toEqual([2]);
});

test("turns and messages", async () => {
  const turnId = await store.openTurn("a1", null);
  await store.closeTurn(turnId, {
    isError: false,
    terminalReason: "completed",
    usage: {
      type: "usage",
      model: "m",
      inputTokens: 1,
      outputTokens: 2,
      cachedInputTokens: 3,
      cacheWriteTokens: 4,
      costUsd: 0.5,
      durationMs: 9,
      numTurns: 1,
    },
  });
  const [turn] = await t.sql`select * from turns where id = ${turnId}`;
  expect(turn).toMatchObject({
    is_error: false,
    terminal_reason: "completed",
    model: "m",
    output_tokens: 2,
    cost_usd: "0.500000",
  });
  expect(turn?.ended_at).toBeTruthy();

  const m = await store.createMessage({
    from: { userId: "u1" },
    toAgentId: "a1",
    recipientIds: ["a1"],
    body: "hi",
    urgent: true,
  });
  expect((await store.pendingMessages("a1")).map((r) => r.id)).toEqual([m.id]);
  await store.markDelivered([m.id]);
  await store.setDeliveredTurn([m.id], turnId);
  expect(await store.pendingMessages("a1")).toEqual([]);
  await store.markPending([m.id]);
  const [row] = await store.pendingMessages("a1");
  expect(row).toMatchObject({
    id: m.id,
    state: "pending",
    deliveredAt: null,
    deliveredTurnId: null,
  });
});

test("pendingQueue returns system notices first, including sender-less rows", async () => {
  await store.createMessage({
    from: { userId: "u1" },
    toAgentId: "a2",
    recipientIds: ["a2"],
    body: "older",
    urgent: false,
  });
  await store.createNotice({ toAgentId: "a2", notice: "crash", body: "n" });
  const q = await store.pendingQueue("a2");
  expect(q.map((m) => m.body)).toEqual(["n", "older"]);
  expect(q.map((m) => m.fromHandle)).toEqual([null, "or"]);
});

test("createNotice replaces a pending notice of the same type and leaves a delivered one", async () => {
  await store.createNotice({ toAgentId: "a1", notice: "restart", body: "one" });
  const second = await store.createNotice({ toAgentId: "a1", notice: "restart", body: "two" });
  const pend = (await store.pendingQueue("a1")).filter((m) => m.kind === "system");
  expect(pend.map((m) => [m.id, m.body])).toEqual([[second.id, "two"]]);
  await store.markDelivered([second.id]);
  const third = await store.createNotice({ toAgentId: "a1", notice: "restart", body: "three" });
  expect(third.id).not.toBe(second.id);
  const [delivered] = await t.sql`select body from messages where id = ${second.id}`;
  expect(delivered?.body).toBe("two");
  await store.createNotice({ toAgentId: "a1", notice: "crash", body: "c" });
  await store.deletePendingNotices("a1");
  expect((await store.pendingQueue("a1")).filter((m) => m.kind === "system")).toEqual([]);
  const [still] = await t.sql`select state from messages where id = ${second.id}`;
  expect(still?.state).toBe("delivered");
});

test.each(["form_answered", "form_declined", "form_expired"] as const)(
  "Start a new session keeps a pending %s notice (the requester's only copy) and drops other pending notices",
  async (notice) => {
    await insertAgent(t.sql, { id: `keep-${notice}`, handle: `keep-${notice}`.replace(/_/g, "-") });
    const agent = `keep-${notice}`;
    const kept = await store.insertNotice({ toAgentId: agent, notice, body: "the answer" }, t.db);
    await store.createNotice({ toAgentId: agent, notice: "crash", body: "c" });
    await store.deletePendingNotices(agent);
    expect((await store.pendingQueue(agent)).map((m) => [m.id, m.body])).toEqual([
      [kept.id, "the answer"],
    ]);
  },
);

test("credential pauses extend, never shorten; a conditional clear keeps a later window", async () => {
  const at = (min: number) => new Date(Date.UTC(2026, 10, 19, 14, min));
  expect(await store.pauseCredential("cred-a1", at(30), true)).toEqual({
    name: "cred-a1",
    until: at(30),
    exact: true,
  });
  expect(await store.pauseCredential("cred-a1", at(10), false)).toEqual({
    name: "cred-a1",
    until: at(30),
    exact: true,
  });
  expect(await store.pauseCredential("cred-a1", at(50), false)).toMatchObject({
    until: at(50),
    exact: false,
  });
  await store.clearCredentialPause("cred-a1", at(30)); // the timer of the old window
  expect(await store.pausedCredentials()).toEqual([
    { id: "cred-a1", name: "cred-a1", until: at(50), exact: false },
  ]);
  await store.clearCredentialPause("cred-a1", at(50));
  expect(await store.pausedCredentials()).toEqual([]);
  const [row] = await t.sql`select rate_limit_exact from credentials where id = 'cred-a1'`;
  expect(row?.rate_limit_exact).toBe(true);
});

test("owed agents: per credential, flag set and cleared", async () => {
  await store.setNoticeOwed("a1", true);
  expect(await store.owedAgents("cred-a1")).toEqual([{ id: "a1", handle: "dev" }]);
  expect(await store.owedAgents("cred-a2")).toEqual([]);
  await store.setNoticeOwed("a1", false);
  expect(await store.owedAgents("cred-a1")).toEqual([]);
});

test("owed agents are found by the credential they last started on", async () => {
  await insertAgent(t.sql, { id: "a3", handle: "moved", startedCredentialId: "cred-a2" });
  await store.setNoticeOwed("a3", true);
  expect(await store.owedAgents("cred-a2")).toEqual([{ id: "a3", handle: "moved" }]);
  expect(await store.owedAgents("cred-a3")).toEqual([]);
  await store.setNoticeOwed("a3", false);
});

test("TTL candidates: a spawned agent on a paused started credential waits; one that never started is idle", async () => {
  const old = new Date("2026-01-01T00:00:00Z");
  for (const [id, started] of [
    ["e-paused", "cred-a1"],
    ["e-never", null],
  ] as const) {
    await insertAgent(t.sql, {
      id,
      handle: id,
      kind: "ephemeral",
      reportsTo: "a1",
      startedCredentialId: started,
    });
    await t.sql`update agents set last_activity_at = ${old.toISOString()} where id = ${id}`;
  }
  const now = new Date();
  await t.sql`update credentials set rate_limited_until = ${new Date(now.getTime() + 3_600_000).toISOString()}
              where id = 'cred-a1'`;
  const ids = (await store.ttlCandidates(new Date(old.getTime() + 1000), now)).map((a) => a.id);
  expect(ids).toEqual(["e-never"]);
  await t.sql`update credentials set rate_limited_until = null where id = 'cred-a1'`;
  expect((await store.ttlCandidates(new Date(old.getTime() + 1000), now)).map((a) => a.id)).toEqual(
    ["e-never", "e-paused"],
  );
});

test("a NUL anywhere in a payload is recorded as U+FFFD, and the live frame equals the stored row (#304)", async () => {
  const live = await store.append("a2", null, {
    type: "tool_result",
    callId: "c\u0000",
    isError: false,
    text: "bin\u0000ary",
    native: { type: "user", payload: { nested: ["x\u0000"], "k\u0000": "v" } },
  });
  expect(live.event).toEqual({
    type: "tool_result",
    callId: "c\uFFFD",
    isError: false,
    text: "bin\uFFFDary",
    native: { type: "user", payload: { nested: ["x\uFFFD"], "k\uFFFD": "v" } },
  });
  const [stored] = await store.after("a2", live.seq - 1, 1);
  expect(stored).toEqual(live);
});

test("toolResults returns only the named calls of that agent", async () => {
  await insertAgent(t.sql, { id: "tr1", handle: "tr1" });
  await insertAgent(t.sql, { id: "tr2", handle: "tr2" });
  await store.append("tr1", null, {
    type: "tool_result",
    callId: "c1",
    isError: false,
    text: "one",
  });
  await store.append("tr1", null, {
    type: "tool_result",
    callId: "c2",
    isError: true,
    text: "two",
  });
  await store.append("tr1", null, {
    type: "tool_result",
    callId: "c9",
    isError: false,
    text: "other",
  });
  await store.append("tr2", null, {
    type: "tool_result",
    callId: "c1",
    isError: true,
    text: "theirs",
  });
  expect(await store.toolResults("tr1", ["c1", "c2"])).toEqual([
    { callId: "c1", isError: false, text: "one" },
    { callId: "c2", isError: true, text: "two" },
  ]);
  expect(await store.toolResults("tr2", ["c1"])).toEqual([
    { callId: "c1", isError: true, text: "theirs" },
  ]);
  expect(await store.toolResults("tr1", [])).toEqual([]);
});

test("toolResults returns one row per call id, the newest", async () => {
  await insertAgent(t.sql, { id: "trd1", handle: "trd" });
  await store.append("trd1", null, { type: "tool_result", callId: "c", isError: false, text: "1" });
  await store.append("trd1", null, { type: "tool_result", callId: "c", isError: true, text: "2" });
  expect(await store.toolResults("trd1", ["c", "c"])).toEqual([
    { callId: "c", isError: true, text: "2" },
  ]);
});

test("an empty page reports the `from` its window began at", async () => {
  await insertAgent(t.sql, { id: "fr1", handle: "fr" });
  for (let i = 0; i < 10; i++)
    await store.append("fr1", null, { type: "assistant_text", text: "x" });
  await t.sql`delete from session_events where agent_id = 'fr1' and seq > 5`;
  await t.sql`insert into session_events (agent_id, seq, turn_id, type, payload)
    select 'fr1', g, null, 'removed_kind', '{}'::jsonb from generate_series(6, 10) g`;
  const p = await store.page("fr1", { limit: 3 });
  expect(p?.events).toEqual([]);
  expect(p?.from).toBe(8);
});

describe("loopOutcome", () => {
  const since = new Date("2026-12-10T10:00:00Z");
  const at = (mins: number) => new Date(since.getTime() + mins * 60_000);
  let seq = 0;
  // A message row as the store writes it; `delivered` marks it handed over at that time.
  async function msg(r: {
    kind?: string;
    from: string | null;
    to: string;
    at: Date;
    delivered?: Date;
    notice?: string;
    taskId?: string;
    commentId?: string;
    author?: string;
    body?: string;
  }) {
    await t.sql`insert into messages (id, kind, from_id, to_id, recipient_ids, body, state, notice, task_id, comment_id, author_id, created_at, delivered_at)
      values (${`lo-msg-${++seq}`}, ${r.kind ?? "message"}, ${r.from}, ${r.to}, ${[r.to]}, ${r.body ?? "body"},
              ${r.delivered ? "delivered" : "pending"}, ${r.notice ?? null}, ${r.taskId ?? null}, ${r.commentId ?? null},
              ${r.author ?? null}, ${r.at.toISOString()}, ${r.delivered?.toISOString() ?? null})`;
  }
  async function comment(id: string, taskId: string, author: string, at: Date) {
    await t.sql`insert into task_comments (id, task_id, author_id, body, created_at)
      values (${id}, ${taskId}, ${author}, 'comment', ${at.toISOString()})`;
  }
  beforeAll(async () => {
    await t.sql.unsafe(principalSql("u2", "human", "ann"));
    await t.sql`insert into users (id, name, email) values ('u2', 'Ann', 'ann@x.io')`;
    await t.sql`insert into tasks (id, title, created_by_id) values ('lo-task1', 'One', 'u1'), ('lo-task2', 'Two', 'u1')`;
  });

  test("a send_message from the agent after since counts as told", async () => {
    await insertAgent(t.sql, { id: "lo-told", handle: "lo-told" });
    await insertAgent(t.sql, { id: "lo-early", handle: "lo-early" });
    await msg({ from: "lo-early", to: "u1", at: at(-1) });
    expect(await store.loopOutcome("lo-early", since)).toEqual({ told: false, owed: [] });
    await msg({ from: "lo-told", to: "u1", at: at(1) });
    expect(await store.loopOutcome("lo-told", since)).toEqual({ told: true, owed: [] });
  });

  test("a comment_task by the agent counts as told", async () => {
    await insertAgent(t.sql, { id: "lo-comm", handle: "lo-comm" });
    await comment("lo-c1", "lo-task1", "lo-comm", at(1));
    expect(await store.loopOutcome("lo-comm", since)).toEqual({ told: true, owed: [] });
  });

  test("a human's message delivered in the loop is owed until the agent messages that human; a message to someone else doesn't clear it", async () => {
    await insertAgent(t.sql, { id: "lo-owe", handle: "lo-owe" });
    await msg({ from: "u1", to: "lo-owe", at: at(1), delivered: at(2) });
    await msg({ from: "u2", to: "lo-owe", at: at(0), delivered: at(1) });
    // Owed senders come in first-delivered order: u2 (minute 1) before u1 (minute 2).
    expect(await store.loopOutcome("lo-owe", since)).toEqual({ told: false, owed: ["u2", "u1"] });
    await msg({ from: "lo-owe", to: "u2", at: at(3) });
    expect(await store.loopOutcome("lo-owe", since)).toEqual({ told: true, owed: ["u1"] });
    await msg({ from: "lo-owe", to: "a2", at: at(4) });
    expect(await store.loopOutcome("lo-owe", since)).toEqual({ told: true, owed: ["u1"] });
    await msg({ from: "lo-owe", to: "u1", at: at(5) });
    expect(await store.loopOutcome("lo-owe", since)).toEqual({ told: true, owed: [] });
  });

  test("a row delivered before since is not in the loop", async () => {
    await insertAgent(t.sql, { id: "lo-old", handle: "lo-old" });
    await msg({ from: "u1", to: "lo-old", at: at(-5), delivered: at(-4) });
    expect(await store.loopOutcome("lo-old", since)).toEqual({ told: false, owed: [] });
  });

  test("a task comment delivered in the loop is cleared by a comment on that task", async () => {
    await insertAgent(t.sql, { id: "lo-task", handle: "lo-task" });
    await comment("lo-c2", "lo-task1", "u1", at(1));
    await comment("lo-c3", "lo-task2", "u2", at(2));
    await msg({
      kind: "task_comment",
      from: "u1",
      to: "lo-task",
      at: at(1),
      delivered: at(1),
      taskId: "lo-task1",
      commentId: "lo-c2",
      body: `<@${testRef("lo-task")}|lo-task> can you look?`,
    });
    await msg({
      kind: "task_comment",
      from: "u2",
      to: "lo-task",
      at: at(2),
      delivered: at(2),
      taskId: "lo-task2",
      commentId: "lo-c3",
      body: `over to <@${testRef("lo-task")}>`,
    });
    expect(await store.loopOutcome("lo-task", since)).toEqual({ told: false, owed: ["u1", "u2"] });
    // A send_message to u1 answers u1's task request (spec §4.5); a comment on u2's task answers that one.
    await msg({ from: "lo-task", to: "u1", at: at(3) });
    expect(await store.loopOutcome("lo-task", since)).toEqual({ told: true, owed: ["u2"] });
    await comment("lo-c4", "lo-task2", "lo-task", at(4));
    expect(await store.loopOutcome("lo-task", since)).toEqual({ told: true, owed: [] });
  });

  test("an agent's message is never owed; a human's is", async () => {
    await insertAgent(t.sql, { id: "lo-mgr", handle: "lo-mgr" });
    await insertAgent(t.sql, { id: "lo-rep", handle: "lo-rep" });
    // A report's status update doesn't make its manager owe a reply.
    await msg({ from: "lo-rep", to: "lo-mgr", at: at(1), delivered: at(1) });
    expect(await store.loopOutcome("lo-mgr", since)).toEqual({ told: false, owed: [] });
    await msg({ from: "u1", to: "lo-mgr", at: at(2), delivered: at(2) });
    expect(await store.loopOutcome("lo-mgr", since)).toEqual({ told: false, owed: ["u1"] });
  });

  test("a task comment is owed only when it mentions the agent; an assignment is owed from anyone", async () => {
    await insertAgent(t.sql, { id: "lo-tm", handle: "lo-tm" });
    await insertAgent(t.sql, { id: "lo-boss", handle: "lo-boss" });
    await comment("lo-c5", "lo-task1", "u1", at(1));
    await comment("lo-c6", "lo-task1", "lo-boss", at(1));
    // Delivered only because lo-tm is the assignee: not addressed to it.
    await msg({
      kind: "task_comment",
      from: "u1",
      to: "lo-tm",
      at: at(1),
      delivered: at(1),
      taskId: "lo-task1",
      commentId: "lo-c5",
      body: "fyi, done",
    });
    // Another agent's ref in the text is not a mention of lo-tm.
    await msg({
      kind: "task_comment",
      from: "u1",
      to: "lo-tm",
      at: at(1),
      delivered: at(1),
      taskId: "lo-task1",
      commentId: "lo-c5",
      body: `<@${testRef("lo-tmx")}> see`,
    });
    expect(await store.loopOutcome("lo-tm", since)).toEqual({ told: false, owed: [] });
    // An agent's comment that mentions it, and an agent's assignment, are task requests addressed to it.
    await msg({
      kind: "task_comment",
      from: "lo-boss",
      to: "lo-tm",
      at: at(2),
      delivered: at(2),
      taskId: "lo-task1",
      commentId: "lo-c6",
      body: `<@${testRef("lo-tm")}|lo-tm> please check`,
    });
    // An assignment row has no sender; the task's history says who assigned it.
    await t.sql`insert into task_events (id, task_id, actor_id, type, at)
      values ('lo-ev1', 'lo-task2', 'lo-boss', 'assignee', ${at(3).toISOString()})`;
    await msg({
      kind: "task_assigned",
      from: null,
      to: "lo-tm",
      at: at(3),
      delivered: at(3),
      taskId: "lo-task2",
    });
    expect(await store.loopOutcome("lo-tm", since)).toEqual({ told: false, owed: ["lo-boss"] });
  });

  test("Brownie notices and scheduled rows are never owed", async () => {
    await insertAgent(t.sql, { id: "lo-fac", handle: "lo-fac" });
    await msg({
      kind: "system",
      from: null,
      to: "lo-fac",
      at: at(1),
      delivered: at(1),
      notice: "server_restarted",
    });
    await msg({
      kind: "task_assigned",
      from: null,
      to: "lo-fac",
      at: at(1),
      delivered: at(1),
      taskId: "lo-task2",
    });
    await insertSchedule(t.sql, { id: "lo-sch", targetAgentId: "lo-fac" });
    await insertScheduledMessage(t.sql, {
      id: "lo-sch-row",
      toAgentId: "lo-fac",
      scheduleId: "lo-sch",
      createdAt: at(1),
    });
    await t.sql`update messages set state = 'delivered', delivered_at = ${at(1).toISOString()} where id = 'lo-sch-row'`;
    expect(await store.loopOutcome("lo-fac", since)).toEqual({ told: false, owed: [] });
  });
});

test("lastForkCut returns the newest turn_end cut and context", async () => {
  await insertAgent(t.sql, { id: "fc1", handle: "fc1" });
  expect(await store.lastForkCut("fc1")).toBeUndefined();
  await store.append("fc1", null, {
    type: "turn_end",
    isError: false,
    cutId: "step-1",
    context: { tokens: 100, window: 1_000_000 },
  });
  await store.append("fc1", null, {
    type: "turn_end",
    isError: false,
    cutId: "step-4",
    context: { tokens: 900, window: 1_000_000 },
  });
  expect(await store.lastForkCut("fc1")).toEqual({
    cutId: "step-4",
    contextTokens: 900,
    contextWindow: 1_000_000,
  });
  // Another agent's cuts never leak in.
  expect(await store.lastForkCut("a2")).toBeUndefined();
});

test("lastForkCut ignores turn_ends without cutId", async () => {
  await insertAgent(t.sql, { id: "fc2", handle: "fc2" });
  await store.append("fc2", null, { type: "turn_end", isError: false, cutId: "step-2" });
  await store.append("fc2", null, { type: "turn_end", isError: true });
  await store.append("fc2", null, {
    type: "turn_end",
    isError: false,
    context: { tokens: 50 },
  });
  // No context recorded with the cut: a zero size, and no window.
  expect(await store.lastForkCut("fc2")).toEqual({ cutId: "step-2", contextTokens: 0 });
});
