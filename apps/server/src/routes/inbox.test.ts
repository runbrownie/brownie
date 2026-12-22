import { schema } from "@brownie/db";
import { asc } from "drizzle-orm";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ev, FakeDriver } from "../agents/testing/fake-driver.ts";
import { callTool } from "../mcp/testing/mcp-client.ts";
import type { Actor } from "../tasks/permission.ts";
import { agentRowOf, makeTestApp, runtimeOf, signUp } from "../test/helpers.ts";
import { testRef, UNKNOWN_REF } from "../test/principals.ts";

let h: Awaited<ReturnType<typeof makeTestApp>>;
let driver: FakeDriver;
let cookie: string;
let orId: string;
let tokA: string;
let url: string;
beforeEach(async () => {
  driver = new FakeDriver();
  h = await makeTestApp({ harnesses: { claude: { driver } } });
  url = `http://127.0.0.1:${h.app.agentListener.port}`;
  await h.seedAgent({ handle: "ada", yaml: { browser: { enabled: true } } }); // its handoffs need the setting
  await h.seedAgent({ handle: "bob" });
  const or = await signUp(h.app, { handle: "or" });
  cookie = or.cookie;
  orId = or.user.id;
  await h.app.inject({
    method: "POST",
    url: "/api/messages",
    headers: { cookie },
    payload: { to: [h.seededRef("ada")], body: "hi" },
  });
  driver.last.emit(...ev.fullTurn("sess-a"));
  await (await runtimeOf(h.app, "ada"))?.settled();
  tokA = driver.last.spec.env.BROWNIE_AGENT_TOKEN as string;
});
afterEach(() => h.close());

const get = (path: string, headers: Record<string, string> = { cookie }) =>
  h.app.inject({ method: "GET", url: path, headers });
const procOf = (handle: string) => {
  const p = driver.startsOf(handle).at(-1);
  if (!p) throw new Error(`${handle} not started`);
  return p;
};
/** `ada` opens a turn and records the `send_message` tool call Claude would make before calling the tool. */
async function aCalls(callId: string, input: object) {
  procOf("ada").emit(ev.turn(), {
    type: "tool_call",
    callId,
    name: "mcp__brownie__send_message",
    input,
    args: { op: "mcp", server: "brownie", tool: "send_message", arguments: input },
  });
  await (await runtimeOf(h.app, "ada"))?.settled();
  return callTool(url, tokA, "send_message", input, callId);
}

test("GET /api/inbox: agent messages are chats, not items; the preview is plain text capped at 280; human session only", async () => {
  await aCalls("toolu_01X", { to: ["@or"], body: "first" });
  await callTool(url, tokA, "send_message", {
    to: ["@or"],
    body: `**${"x".repeat(400)}**`,
    urgent: true,
  });
  const r = await get("/api/inbox");
  expect(r.statusCode).toBe(200);
  const page = r.json();
  expect(page.items).toEqual([]);
  expect(page.nextCursor).toBeNull();
  expect(page.chats).toEqual([
    {
      agent: {
        ref: await h.refOf("ada"),
        handle: "ada",
        displayName: expect.any(String),
        avatarVersion: null,
        color: null,
        kind: "persistent",
        status: expect.any(String),
        archivedAt: null,
      },
      unread: 2,
      latest: {
        messageId: expect.any(String),
        preview: "x".repeat(280),
        createdAt: expect.any(String),
        urgent: true,
      },
      firstUnreadId: expect.any(String),
    },
  ]);
  expect((await get("/api/inbox", {})).statusCode).toBe(401);
});

test("chats lists every agent with unread messages, newest first; ?unread=true includes them; byAgent is unchanged", async () => {
  await callTool(url, tokA, "send_message", { to: ["@or"], body: "from ada" });
  await h.app.inject({
    method: "POST",
    url: "/api/messages",
    headers: { cookie },
    payload: { to: [h.seededRef("bob")], body: "wake bob" },
  });
  procOf("bob").emit(...ev.fullTurn("sess-b"));
  await (await runtimeOf(h.app, "bob"))?.settled();
  const tokB = procOf("bob").spec.env.BROWNIE_AGENT_TOKEN as string;
  await callTool(url, tokB, "send_message", { to: ["@or"], body: "from bob" });
  await callTool(url, tokB, "send_message", { to: ["@or"], body: "bob again" });
  for (const path of ["/api/inbox", "/api/inbox?unread=true&limit=5"]) {
    const { chats, items } = (await get(path)).json();
    expect(items).toEqual([]);
    expect(
      chats.map((c: { agent: { handle: string }; unread: number }) => [c.agent.handle, c.unread]),
    ).toEqual([
      ["bob", 2],
      ["ada", 1],
    ]);
    expect(chats[0].latest.preview).toBe("bob again");
  }
  expect((await get("/api/inbox/unread-count")).json()).toMatchObject({
    count: 3,
    byAgent: { [await h.refOf("ada")]: 1, [await h.refOf("bob")]: 2 },
  });
});

test("read-all with upTo marks chat items read and Undo restores them", async () => {
  await callTool(url, tokA, "send_message", { to: ["@or"], body: "one" });
  const upTo = (await get("/api/inbox")).json().chats[0].latest.createdAt;
  const done = await h.app.inject({
    method: "POST",
    url: "/api/inbox/read-all",
    headers: { cookie },
    payload: { upTo },
  });
  expect(done.json().count).toBe(1);
  expect((await get("/api/inbox")).json().chats).toEqual([]);
  const undone = await h.app.inject({
    method: "POST",
    url: "/api/inbox/read-all/undo",
    headers: { cookie },
    payload: { readAt: done.json().readAt },
  });
  expect(undone.json().count).toBe(1);
  expect((await get("/api/inbox")).json().chats).toEqual([expect.objectContaining({ unread: 1 })]);
});

test("GET /api/inbox pages items with a cursor; a bad cursor or limit is a 400, not a 500", async () => {
  const ids: string[] = [];
  for (let i = 0; i < 3; i += 1) {
    const { row } = await h.app.inbox.createHumanMessage({
      kind: "system",
      notice: "agent_errored",
      subjectAgentId: (await agentRowOf(h.app, "ada"))?.id as string,
      fromAgentId: null,
      to: "all",
      body: `m${i}`,
      urgent: false,
    });
    ids.push(row?.id as string);
  }
  const p1 = (await get("/api/inbox?limit=2")).json();
  expect(p1.items.map((i: { preview: string }) => i.preview)).toEqual(["m2", "m1"]);
  const p2 = (await get(`/api/inbox?limit=2&before=${p1.nextCursor}`)).json();
  expect(p2.items.map((i: { preview: string }) => i.preview)).toEqual(["m0"]);
  expect(p2.nextCursor).toBeNull();
  expect(p1.chats).toEqual([]);
  expect("chats" in p2).toBe(false); // only the first page carries the chats
  for (const i of [...p1.items, ...p2.items]) expect(i.kind).toBe("notice"); // never "message" (I1 §6.7)

  const forged = (s: string) => Buffer.from(s).toString("base64url");
  for (const before of [
    "garbage",
    forged("not-a-date|x"),
    forged("2026-02-31T00:00:00.000000Z|x"),
    forged("1|x"),
    forged("0000-01-01T00:00:00.000000Z|x"), // year 0 is no Postgres timestamp
  ]) {
    const bad = await get(`/api/inbox?before=${before}`);
    expect(bad.statusCode, before).toBe(400);
    expect(bad.json()).toMatchObject({
      error: { code: "validation_error", fields: { before: expect.any(String) } },
    });
  }
  for (const limit of ["0", "101", "x"]) {
    const bad = await get(`/api/inbox?limit=${limit}`);
    expect(bad.statusCode, limit).toBe(400);
    expect(bad.json().error.code).toBe("validation_error");
  }
});

test("GET /api/messages/:id: 404, pending without recipientEvent, delivered with both events", async () => {
  const missing = await get("/api/messages/nope");
  expect(missing.statusCode).toBe(404);
  expect(missing.json().error.code).toBe("message_not_found");

  const out = JSON.parse(
    (await aCalls("toolu_01Y", { to: ["bob"], body: "hello bob" })).content[0]?.text ?? "{}",
  ).results[0];
  // The send woke the hibernated `bob`: its start job, settled, has written the batch, and no session has begun.
  const b = await runtimeOf(h.app, "bob");
  await b?.settled();
  expect(
    procOf("bob")
      .sent.flat()
      .map((m) => m.id),
  ).toEqual([out.id]);
  const before = (await get(`/api/messages/${out.id}`)).json();
  expect(before).toEqual({
    id: out.id,
    kind: "message",
    from: "@ada",
    fromKind: "agent",
    to: "@bob",
    state: "pending",
    senderEvent: { agentRef: await h.refOf("ada"), seq: expect.any(Number) },
  });

  procOf("bob").emit(...ev.fullTurn("sess-b"));
  await b?.settled();
  const after = (await get(`/api/messages/${out.id}`)).json();
  expect(after).toMatchObject({
    state: "delivered",
    senderEvent: before.senderEvent,
    recipientEvent: { agentRef: await h.refOf("bob"), seq: expect.any(Number) },
  });
  expect((await get(`/api/messages/${out.id}`, {})).statusCode).toBe(401);
});

// ---- S8: task items, read state, mark all read with undo, per-user frames ----
const post = (path: string, payload: object = {}, c = cookie) =>
  h.app.inject({ method: "POST", url: path, headers: { cookie: c }, payload });
async function actors() {
  const sam = await signUp(h.app, { handle: "sam" });
  const orId = (await get("/api/me")).json().id as string;
  const or: Actor = { kind: "human", id: orId, ref: testRef(orId), handle: "or" };
  const ada = await agentRowOf(h.app, "ada");
  const adaId = ada?.id as string;
  const agent: Actor = { kind: "agent", id: adaId, ref: testRef(adaId), handle: "ada" };
  const samActor: Actor = {
    kind: "human",
    id: sam.user.id,
    ref: testRef(sam.user.id),
    handle: "sam",
  };
  return { sam, or, agent, samActor };
}

test("a mention item: from the agent or the human author, with the task and a deep link to the comment", async () => {
  const { or, agent, samActor } = await actors();
  await h.app.tasks.create(or, { title: "Plan the migration", assignee: "ada" });
  const c1 = await h.app.tasks.comment(agent, "T-1", "@or can you confirm?");
  const c2 = await h.app.tasks.comment(samActor, "T-1", `<@${or.ref}> and me`);
  const items = (await get("/api/inbox")).json().items as Record<string, unknown>[];
  const mentions = items.filter((i) => i.kind === "mention");
  expect(mentions).toHaveLength(2);
  expect(mentions[1]).toMatchObject({
    kind: "mention",
    read: false,
    from: { kind: "agent", ref: expect.stringMatching(/^[0-9a-z]{8}$/), handle: "ada" },
    task: { key: "T-1", title: "Plan the migration" },
    link: { kind: "task", key: "T-1", commentId: c1.id },
  });
  expect(mentions[0]).toMatchObject({
    from: { kind: "human", ref: expect.stringMatching(/^[0-9a-z]{8}$/), handle: "sam" },
    link: { kind: "task", key: "T-1", commentId: c2.id },
  });
});

// B4 Q117, Q132: a deleted session (its tombstone, as `DELETE /api/agents/:ref` leaves it) in Or's Inbox.
async function deleteAsSessionOf(handle: string, parent: string) {
  await h.sql`update agents set kind = 'session', display_name = 'Factory CPO · pricing',
    reports_to = (select id from principals where handle = ${parent}), started_by = (select id from principals where handle = ${parent}), archived_at = now(), deleted_at = now()
    where id = (select id from principals where handle = ${handle})`;
  await h.sql`update principals set handle = '~' || ref where handle = ${handle}`;
}

test("an Inbox row for a deleted session has deleted and parentRef (its parent's Chat opens); one whose parent the viewer can't see has no parentRef", async () => {
  const { or, agent } = await actors();
  await h.app.tasks.create(or, { title: "Plan", assignee: "bob" });
  await h.app.tasks.comment(agent, "T-1", "@or can you confirm?");
  await h.sql`update agents set reports_to = ${orId} where id = ${agent.id}`;
  await h.app.router.forward({ agentId: agent.id, fact: "errored", body: "@ada is errored." });
  await deleteAsSessionOf("ada", "bob");
  const bobRef = await h.refOf("bob");
  const items = (await get("/api/inbox")).json().items as Record<string, unknown>[];
  expect(items.find((i) => i.kind === "mention")).toMatchObject({
    from: { kind: "agent", ref: agent.ref, handle: "Factory CPO · pricing", deleted: true },
    deleted: true,
    parentRef: bobRef,
    link: { kind: "task", key: "T-1" },
  });
  expect(items.find((i) => i.kind === "notice")).toMatchObject({
    from: { kind: "system" },
    about: "Factory CPO · pricing",
    deleted: true,
    parentRef: bobRef,
    link: { kind: "session", agentRef: agent.ref },
  });

  // Bob becomes another person's Chief of Staff: Or can't see it, so the rows carry no parent to open.
  const sam = await signUp(h.app, { handle: "sam2" });
  await h.sql`update agents set chief_of_staff = true, reports_to = ${sam.user.id}
    where id = (select id from principals where handle = 'bob')`;
  const after = (await get("/api/inbox")).json().items as Record<string, unknown>[];
  for (const kind of ["mention", "notice"]) {
    const item = after.find((i) => i.kind === kind);
    expect(item).toMatchObject({ deleted: true });
    expect(item).not.toHaveProperty("parentRef");
  }
});

test("a live agent's Inbox rows carry no deleted flag or parentRef", async () => {
  const { or, agent } = await actors();
  await h.app.tasks.create(or, { title: "Plan", assignee: "ada" });
  await h.app.tasks.comment(agent, "T-1", "@or can you confirm?");
  const [item] = (await get("/api/inbox")).json().items as Record<string, unknown>[];
  expect(item).not.toHaveProperty("deleted");
  expect(item).not.toHaveProperty("parentRef");
  expect(item?.from).not.toHaveProperty("deleted");
});

test("a task event: done from an agent reaches the human creator with fact and a link to the task", async () => {
  const { or, agent } = await actors();
  await h.app.tasks.create(or, { title: "Plan", assignee: "ada" });
  await h.app.tasks.update(agent, "T-1", { status: "done" });
  const item = ((await get("/api/inbox")).json().items as Record<string, unknown>[]).find(
    (i) => i.kind === "task_event",
  );
  expect(item).toMatchObject({
    kind: "task_event",
    fact: "done",
    from: { kind: "system" },
    task: { key: "T-1", title: "Plan" },
    link: { kind: "task", key: "T-1" },
  });
  expect((item as { link: object }).link).not.toHaveProperty("commentId");
});

test("POST /api/inbox/:id/read marks only the caller's item, idempotently; another user's id is 404", async () => {
  const { or, agent, sam } = await actors();
  await h.app.tasks.create(or, { title: "t" });
  await h.app.tasks.comment(agent, "T-1", "@or @sam hi");
  const mine = ((await get("/api/inbox")).json().items as { id: string }[])[0]?.id as string;
  const theirs = (
    (await get("/api/inbox", { cookie: sam.cookie })).json().items as { id: string }[]
  )[0]?.id as string;
  expect((await post(`/api/inbox/${theirs}/read`)).statusCode).toBe(404);
  expect((await post(`/api/inbox/${theirs}/read`)).json().error.code).toBe("inbox_item_not_found");
  expect((await post(`/api/inbox/${mine}/read`)).statusCode).toBe(200);
  const first = (await h.sql`select read_at from inbox_items where id = ${mine}`)[0]?.read_at;
  expect(first).not.toBeNull();
  await post(`/api/inbox/${mine}/read`);
  expect((await h.sql`select read_at from inbox_items where id = ${mine}`)[0]?.read_at).toEqual(
    first,
  );
  expect(
    (await h.sql`select read_at from inbox_items where id = ${theirs}`)[0]?.read_at,
  ).toBeNull();
  const unread = (await get("/api/inbox?unread=true&limit=5")).json().items as { id: string }[];
  expect(unread.map((i) => i.id)).not.toContain(mine);
  expect((await get("/api/inbox/unread-count")).json()).toMatchObject({
    count: unread.length,
  });
});

test("unread-count byAgent counts unread messages by sending agent only", async () => {
  const { or, agent } = await actors();
  await aCalls("toolu_m1", { to: ["@or"], body: "one" });
  await aCalls("toolu_m2", { to: ["@or"], body: "two" });
  // A mention is a different inbox kind: it must not count toward byAgent.
  await h.app.tasks.create(or, { title: "t" });
  await h.app.tasks.comment(agent, "T-1", "@or @sam hi");
  const r = (await get("/api/inbox/unread-count")).json();
  expect(r.byAgent).toEqual({ [await h.refOf("ada")]: 2 });
  expect(r.count).toBe(3);
});

test("read-all marks up to upTo (a newer item stays unread) and Undo restores exactly those", async () => {
  const { or, agent, sam } = await actors();
  await h.app.tasks.create(or, { title: "t" });
  for (const n of [1, 2, 3]) await h.app.tasks.comment(agent, "T-1", `@or note ${n}`);
  await h.app.tasks.comment(agent, "T-1", "@sam only sam");
  type Item = { id: string; createdAt: string };
  const page = (await get("/api/inbox")).json().items as Item[];
  const first = page[2] as Item;
  const second = page[1] as Item;
  const third = page[0] as Item;
  // The user read one item by click before: it is not part of the action.
  await post(`/api/inbox/${third.id}/read`);
  const upTo = second.createdAt;
  const r = await post("/api/inbox/read-all", { upTo });
  expect(r.statusCode).toBe(200);
  expect(r.json().count).toBe(2); // first and second; the older-than-upTo unread ones only
  // `third` was read earlier and is newer than upTo; a fourth arrives after the client loaded the list.
  await h.app.tasks.comment(agent, "T-1", "@or late");
  const late = ((await get("/api/inbox?unread=true")).json().items as { id: string }[]).map(
    (i) => i.id,
  );
  expect(late).toHaveLength(1);
  const undo = await post("/api/inbox/read-all/undo", { readAt: r.json().readAt });
  expect(undo.json().count).toBe(2);
  const unread = ((await get("/api/inbox?unread=true")).json().items as { id: string }[]).map(
    (i) => i.id,
  );
  expect(unread.sort()).toEqual([first.id, second.id, ...late].sort());
  expect(unread).not.toContain(third.id); // read by click earlier: Undo leaves it read
  // Another user's items are untouched by both calls.
  const samUnread = (await get("/api/inbox?unread=true", { cookie: sam.cookie })).json()
    .items as unknown[];
  expect(samUnread).toHaveLength(1);
  expect((await post("/api/inbox/read-all", { upTo: "garbage" })).statusCode).toBe(400);
});

test("read-from marks that agent's unread messages up to upTo, idempotent, user-scoped", async () => {
  await aCalls("toolu_r1", { to: ["@or"], body: "one" });
  const sam = (await signUp(h.app, { handle: "sam" })).cookie;
  const upTo = new Date().toISOString();
  const readFrom = async (c: string, handle = "ada", body: object = { upTo }) =>
    post(
      `/api/inbox/read-from/${handle === "nobody" ? UNKNOWN_REF : await h.refOf(handle)}`,
      body,
      c,
    );
  // Another user's call neither marks nor leaks into my items.
  expect((await readFrom(sam)).json().marked).toBe(0);
  expect((await get("/api/inbox/unread-count")).json().byAgent).toEqual({
    [await h.refOf("ada")]: 1,
  });
  expect((await readFrom(cookie)).json().marked).toBe(1);
  expect((await readFrom(cookie)).json().marked).toBe(0);
  expect((await get("/api/inbox/unread-count")).json().byAgent).toEqual({});
  expect((await readFrom(cookie, "nobody")).statusCode).toBe(404);
  expect((await readFrom(cookie, "ada", { upTo: "yesterday" })).statusCode).toBe(400);
  // A message after upTo stays unread.
  await new Promise((r) => setTimeout(r, 5));
  await aCalls("toolu_r2", { to: ["@or"], body: "later" });
  expect((await readFrom(cookie)).json().marked).toBe(0);
  expect((await get("/api/inbox/unread-count")).json().byAgent).toEqual({
    [await h.refOf("ada")]: 1,
  });
});

test("read-from publishes inbox_changed only when it marked something", async () => {
  await aCalls("toolu_r1", { to: ["@or"], body: "one" });
  const orId = ((await get("/api/me")).json() as { id: string }).id;
  let n = 0;
  h.app.bus.subscribeUser(orId, (m) => m.type === "inbox_changed" && n++);
  const upTo = new Date().toISOString();
  await post(`/api/inbox/read-from/${await h.refOf("ada")}`, { upTo });
  expect(n).toBe(1);
  await post(`/api/inbox/read-from/${await h.refOf("ada")}`, { upTo });
  expect(n).toBe(1);
});

test("read changes reach the reading user's sockets only; new items reach the users they are for", async () => {
  const { or, agent, sam } = await actors();
  const orId = or.id;
  const got = { or: 0, sam: 0, all: 0 };
  h.app.bus.subscribeUser(orId, () => got.or++);
  h.app.bus.subscribeUser(sam.user.id, () => got.sam++);
  h.app.bus.subscribeAll((m) => m.type === "inbox_changed" && got.all++);
  await h.app.tasks.create(or, { title: "t" });
  await h.app.tasks.comment(agent, "T-1", "@or @sam hi");
  expect(got.all).toBe(0); // a new item goes to the users it was written for, never to every socket
  expect(got).toMatchObject({ or: 1, sam: 1 });
  const mine = ((await get("/api/inbox")).json().items as { id: string }[])[0]?.id as string;
  await post(`/api/inbox/${mine}/read`);
  expect(got).toEqual({ or: 2, sam: 1, all: 0 });
  await post("/api/inbox/read-all", { upTo: "2999-01-01T00:00:00.000Z" });
  expect(got.sam).toBe(1);
});

// Spec §5.1: a live agent token is refused by the inbox and message lookup routes.
test.each([
  ["GET", "/api/inbox"],
  ["GET", "/api/messages/x"],
  ["GET", "/api/inbox?unread=true"],
  ["GET", "/api/inbox/unread-count"],
  ["POST", "/api/inbox/x/read"],
  ["POST", "/api/inbox/read-all"],
  ["POST", "/api/inbox/read-all/undo"],
  ["POST", `/api/inbox/read-from/${UNKNOWN_REF}`],
] as const)("%s %s: a live agent token gets 401", async (method, path) => {
  const r = await h.app.inject({
    method,
    url: path,
    headers: { authorization: `Bearer ${tokA}` },
    payload: {},
  });
  expect(r.statusCode).toBe(401);
  expect(r.json()).toEqual({ error: { code: "unauthorized", message: "Not signed in" } });
});

test("GET /api/inbox/:id: the owner's item equals the list entry; another user's or unknown id is 404; static routes still win", async () => {
  const { or, agent, sam } = await actors();
  await h.app.tasks.create(or, { title: "t" });
  await h.app.tasks.comment(agent, "T-1", "@or @sam hi");
  const entries = (await get("/api/inbox")).json().items as { id: string }[];
  const mine = entries[0] as { id: string };
  const theirs = (
    (await get("/api/inbox", { cookie: sam.cookie })).json().items as { id: string }[]
  )[0]?.id as string;
  const r = await get(`/api/inbox/${mine.id}`);
  expect(r.statusCode).toBe(200);
  expect(r.json()).toEqual({ item: mine });
  const other = await get(`/api/inbox/${theirs}`);
  expect(other.statusCode).toBe(404);
  expect(other.json().error.code).toBe("inbox_item_not_found");
  expect((await get("/api/inbox/nope")).statusCode).toBe(404);
  expect((await get("/api/inbox/unread-count")).json()).toHaveProperty("count");
  expect((await get(`/api/inbox/${mine.id}`, {})).statusCode).toBe(401);
});

test("a human manager's report finishing a turn adds nothing to their inbox; its send_message to them is a chat row", async () => {
  await h.sql`update agents set reports_to = ${orId} where id = (select id from principals where handle = 'ada')`;
  const unreadBefore = (await get("/api/inbox/unread-count")).json().count;
  procOf("ada").emit(ev.turn(), ev.text("my work log"), ev.usage(), ev.end());
  await (await runtimeOf(h.app, "ada"))?.settled();
  expect((await get("/api/inbox/unread-count")).json().count).toBe(unreadBefore);
  expect((await get("/api/inbox")).json()).toMatchObject({ items: [], chats: [] });

  await aCalls("toolu_01Y", { to: ["@or"], body: "done, see the PR" });
  expect((await get("/api/inbox/unread-count")).json().count).toBe(unreadBefore + 1);
  const page = (await get("/api/inbox")).json();
  expect(page.items).toEqual([]);
  expect(page.chats).toEqual([
    expect.objectContaining({
      agent: expect.objectContaining({ handle: "ada" }),
      unread: 1,
      latest: expect.objectContaining({ preview: "done, see the PR" }),
    }),
  ]);
});

test("read-from leaves the human manager's errored notice about that agent unread", async () => {
  await h.sql`update agents set reports_to = ${orId} where id = (select id from principals where handle = 'ada')`;
  const ada = await agentRowOf(h.app, "ada");
  if (!ada) throw new Error("seed");
  await h.app.router.forward({ agentId: ada.id, fact: "errored", body: "@ada is errored." });
  const upTo = "2999-01-01T00:00:00.000000Z";
  const done = await h.app.inject({
    method: "POST",
    url: `/api/inbox/read-from/${await h.refOf("ada")}`,
    headers: { cookie },
    payload: { upTo },
  });
  expect(done.json().marked).toBe(0);
  const items = (await get("/api/inbox")).json().items;
  expect(items).toEqual([expect.objectContaining({ kind: "notice", read: false })]);
});

// ---- I8 PR 2: the notifier's query and the first unread message of a chat ----
test("a chat row's firstUnreadId is the oldest unread message from that agent, and moves up as it is read", async () => {
  for (const body of ["one", "two", "three"])
    await callTool(url, tokA, "send_message", { to: ["@or"], body });
  const rows = await h.db
    .select()
    .from(schema.inboxItems)
    .orderBy(asc(schema.inboxItems.createdAt));
  const mine = rows.filter((r) => r.kind === "message");
  const first = async () => (await get("/api/inbox")).json().chats[0].firstUnreadId;
  expect(await first()).toBe(mine[0]?.messageId);
  await post(`/api/inbox/${mine[0]?.id}/read`);
  expect(await first()).toBe(mine[1]?.messageId);
});

test("?unread=true&notify=true returns the chats and only mention, agent_errored, credential and loop_held items, newest first, capped at 200", async () => {
  const { or, agent } = await actors();
  const adaId = (await agentRowOf(h.app, "ada"))?.id as string;
  const notice = (n: string, body: string) =>
    h.app.inbox.createHumanMessage({
      kind: "system",
      notice: n,
      subjectAgentId: adaId,
      to: "all",
      body,
      urgent: false,
    });
  await callTool(url, tokA, "send_message", { to: ["@or"], body: "a chat" });
  await h.app.tasks.create(or, { title: "Plan", assignee: "ada" });
  await h.app.tasks.comment(agent, "T-1", "@or already read");
  const readId = (await get("/api/inbox?unread=true")).json().items[0].id;
  await post(`/api/inbox/${readId}/read`); // read: never returned under notify
  await h.app.tasks.comment(agent, "T-1", "@or ping");
  await h.app.tasks.update(agent, "T-1", { status: "done" }); // a task_event: never notifies
  await h.db.insert(schema.credentials).values({
    id: "c-work",
    name: "work",
    harness: "claude",
    kind: "oauth_token",
    valueEnc: Buffer.from([0]),
  });
  await h.app.inbox.createHumanMessage({
    kind: "system",
    notice: "credential_expiring",
    subjectCredentialId: "c-work",
    to: "all",
    body: "work expires soon.",
    urgent: false,
    inboxKind: "credential",
  });
  await notice("agent_errored", "errored");
  // A held loop notifies only while its hold is open: seed one between ada and bob.
  const bobId = (await agentRowOf(h.app, "bob"))?.id as string;
  const [agentA, agentB] = [adaId, bobId].sort() as [string, string];
  await h.sql`insert into loop_holds (id, agent_a, agent_b, opened_at) values ('hold-1', ${agentA}, ${agentB}, now())`;
  await h.app.inbox.createHumanMessage({
    kind: "system",
    notice: "loop_held",
    subjectAgentId: adaId,
    loopHoldId: "hold-1",
    to: "all",
    body: "held",
    urgent: false,
  });
  await notice("server_restarted", "restarted"); // never notifies
  const r = await get("/api/inbox?unread=true&notify=true");
  expect(r.statusCode).toBe(200);
  const page = r.json();
  expect(page.chats).toHaveLength(1);
  expect(page.items.map((i: { preview: string; kind: string }) => i.kind)).toEqual([
    "notice",
    "notice",
    "credential",
    "mention",
  ]);
  expect(page.items.map((i: { notice?: string }) => i.notice)).toEqual([
    "loop_held",
    "agent_errored",
    "credential_expiring",
    undefined,
  ]);

  // The cap is 200 whatever `limit` says.
  for (let i = 0; i < 201; i += 1) await notice("agent_errored", `e${i}`);
  const big = (await get("/api/inbox?unread=true&notify=true&limit=5")).json();
  expect(big.items).toHaveLength(200);
  expect(big.items[0].preview).toBe("e200");
});

// Viewport spec §6.3: a handoff request's Inbox item shows the live state of its handoff_requests row.
async function adaAsks(reason: string, to = "@or") {
  const r = await callTool(url, tokA, "request_handoff", { to, reason });
  expect(r.isError).not.toBe(true);
}
const handoffItem = async () => {
  const page = (await get("/api/inbox?all=true")).json();
  return page.items.find((i: { notice?: string }) => i.notice === "handoff_requested");
};

test("GET /api/inbox shows the handoff with its live state", async () => {
  await adaAsks("Log in to X");
  const item = await handoffItem();
  expect(item).toMatchObject({
    kind: "notice",
    notice: "handoff_requested",
    about: "ada",
    link: { kind: "session", agentRef: h.seededRef("ada") },
    handoff: { reason: "Log in to X", state: "open", at: expect.any(String) },
  });
  expect(item.handoff.resolvedBy).toBeUndefined();

  // A cancelled takeover leaves it open; so does a stop_failed hand-back row naming the request.
  const rt = await runtimeOf(h.app, "ada");
  const by = `<@${testRef("or")}>`;
  await rt?.beginTakeover({ by, name: "Or" });
  await rt?.endTakeover({ by, reason: "cancelled" });
  expect((await handoffItem()).handoff.state).toBe("open");
  const [req] = await h.sql<{ id: string }[]>`select id from handoff_requests`;
  await h.sql`insert into session_events (agent_id, seq, type, payload)
    select id, (select coalesce(max(seq), 0) + 1 from session_events where agent_id = agents.id),
      'viewport_handback', ${JSON.stringify({ reason: "stop_failed", requestId: req?.id })}::jsonb
    from agents where id = ${(await agentRowOf(h.app, "ada"))?.id as string}`;
  expect((await handoffItem()).handoff.state).toBe("open");
});

test("a resolved request reads as handed back by <name>", async () => {
  const sam = await signUp(h.app, { handle: "sam", name: "Sam" });
  await adaAsks("Log in to X");
  const rt = await runtimeOf(h.app, "ada");
  const by = `<@${sam.user.ref}>`;
  await rt?.beginTakeover({ by, name: "Sam" });
  await rt?.endTakeover({ by, reason: "handed_back", note: "done" });
  const item = await handoffItem();
  expect(item.read).toBe(true);
  expect(item.handoff).toMatchObject({
    state: "handed_back",
    resolvedBy: { ref: sam.user.ref, handle: "sam" },
  });
});

test("a replaced request reads as replaced", async () => {
  await adaAsks("first");
  // Inbox items are ordered by createdAt then a random id: two requests in the same millisecond would tie, so the
  // first is dated a minute back and the order is the product's, not the clock's.
  await h.sql`update inbox_items set created_at = created_at - interval '1 minute'`;
  // A different person: a request to the same one updates it in place (browser spec §11).
  await signUp(h.app, { handle: "sam", name: "Sam" });
  await adaAsks("second", "@sam");
  await adaAsks("third");
  const page = (await get("/api/inbox?all=true")).json();
  const states = page.items
    .filter((i: { notice?: string }) => i.notice === "handoff_requested")
    .map((i: { handoff: { reason: string; state: string } }) => [
      i.handoff.reason,
      i.handoff.state,
    ]);
  expect(states).toEqual([
    ["third", "open"],
    ["first", "replaced"],
  ]);
});

test("?notify=true includes an unread handoff request", async () => {
  await adaAsks("Log in to X");
  const page = (await get("/api/inbox?unread=true&notify=true")).json();
  expect(page.items.map((i: { notice?: string }) => i.notice)).toEqual(["handoff_requested"]);
});

test("only the addressed user gets the handoff request in their Inbox", async () => {
  const sam = await signUp(h.app, { handle: "sam", name: "Sam" });
  await adaAsks("Log in to X");
  expect((await handoffItem())?.handoff.state).toBe("open");
  const samPage = (await get("/api/inbox", { cookie: sam.cookie })).json();
  expect(samPage.items.map((i: { notice?: string }) => i.notice)).not.toContain(
    "handoff_requested",
  );
  const samNotify = (
    await get("/api/inbox?unread=true&notify=true", { cookie: sam.cookie })
  ).json();
  expect(samNotify.items).toEqual([]);
});

test("a request still open when the agent is archived reads as ended", async () => {
  await adaAsks("Log in to X");
  const r = await h.app.inject({
    method: "POST",
    url: `/api/agents/${h.seededRef("ada")}/archive`,
    headers: { cookie },
  });
  expect(r.statusCode).toBe(200);
  const item = await handoffItem();
  expect(item.read).toBe(true);
  expect(item.handoff.state).toBe("ended");
});

// Browser spec §11: the item carries the update time and the expiry; an expired request reads as expired.
test("an open request carries its expiry; a same-person update its update time", async () => {
  await adaAsks("first");
  const [req] = await h.sql<{ created_at: string }[]>`select created_at from handoff_requests`;
  const first = (await handoffItem()).handoff;
  expect(first.updatedAt).toBeUndefined();
  expect(first.expiresAt).toBe(
    new Date(Date.parse(req?.created_at ?? "") + 86_400_000).toISOString(),
  );
  await adaAsks("second");
  const [row] = await h.sql<{ updated_at: string }[]>`select updated_at from handoff_requests`;
  const second = (await handoffItem()).handoff;
  const updated = Date.parse(row?.updated_at ?? "");
  expect(second).toMatchObject({
    reason: "second",
    state: "open",
    updatedAt: new Date(updated).toISOString(),
    expiresAt: new Date(updated + 86_400_000).toISOString(),
  });
});

test("an expired request reads as expired, read, with no expiry", async () => {
  await adaAsks("Log in to X");
  await h.app.handoffs.expireDue(new Date(Date.now() + 86_400_000));
  const item = await handoffItem();
  expect(item.read).toBe(true);
  expect(item.handoff.state).toBe("expired");
  expect(item.handoff.expiresAt).toBeUndefined();
  expect(item.handoff.resolvedBy).toBeUndefined();
});

// Spec §5.6: an access request's Inbox item carries its kind and capability, so the row and the push can read them.
test("the Inbox item carries kind and capability", async () => {
  const adaId = (await agentRowOf(h.app, "ada"))?.id as string;
  await h.sql`insert into form_requests (id, agent_id, user_id, kind, capability, title, reason, fields, created_at)
    values ('fr-access', ${adaId}, ${orId}, 'access', 'browser', null, 'Log in', '[]'::jsonb, now())`;
  await h.app.inbox.createHumanMessage({
    kind: "system",
    notice: "form_requested",
    fromAgentId: adaId,
    subjectAgentId: adaId,
    formRequestId: "fr-access",
    to: { userId: orId },
    body: "asked",
    urgent: false,
  });
  const page = (await get("/api/inbox")).json();
  const item = page.items.find((i: { notice?: string }) => i.notice === "form_requested");
  expect(item.form).toMatchObject({
    id: "fr-access",
    kind: "access",
    capability: "browser",
    title: null,
    outcome: null,
    reason: "Log in",
  });
});

test("a resolved access request's Inbox item carries its outcome", async () => {
  const adaId = (await agentRowOf(h.app, "ada"))?.id as string;
  await h.sql`insert into form_requests (id, agent_id, user_id, kind, capability, title, reason, fields, state, answers, resolved_at, created_at)
    values ('fr-done', ${adaId}, ${orId}, 'access', 'browser', null, 'Log in', '[]'::jsonb, 'answered', '{"outcome":"already_on"}'::jsonb, now(), now())`;
  await h.app.inbox.createHumanMessage({
    kind: "system",
    notice: "form_requested",
    fromAgentId: adaId,
    subjectAgentId: adaId,
    formRequestId: "fr-done",
    to: { userId: orId },
    body: "asked",
    urgent: false,
  });
  const page = (await get("/api/inbox?all=true")).json();
  const item = page.items.find((i: { notice?: string }) => i.notice === "form_requested");
  expect(item.form).toMatchObject({ state: "answered", outcome: "already_on", reason: "Log in" });
});

// A row of a removed kind stays in live databases (no data migration): the inbox does not show or count it.
test("an item of a removed kind is not listed, counted or fetched", async () => {
  const before = (await get("/api/inbox/unread-count")).json().count;
  const [ada] = await h.sql`select id from principals where handle = 'ada'`;
  await h.sql`insert into messages (id, kind, from_id, to_id, body) values ('old-m', 'member_update', ${ada?.id}, ${orId}, 'old')`;
  await h.sql`insert into inbox_items (id, user_id, kind, message_id) values ('old-i', ${orId}, 'member_update', 'old-m')`;
  const list = await get("/api/inbox");
  expect(list.statusCode).toBe(200);
  expect(list.json().items.map((i: { id: string }) => i.id)).not.toContain("old-i");
  expect((await get("/api/inbox/unread-count")).json().count).toBe(before);
  expect((await get("/api/inbox/old-i")).statusCode).toBe(404);
});

test("GET /api/inbox hides a read item; with ?all=true it returns it with hidden: true", async () => {
  const { or, agent } = await actors();
  await h.app.tasks.create(or, { title: "Plan", assignee: "ada" });
  await h.app.tasks.comment(agent, "T-1", "@or look");
  const id = (await get("/api/inbox")).json().items[0].id;
  await post(`/api/inbox/${id}/read`);
  expect((await get("/api/inbox")).json().items).toEqual([]);
  const all = (await get("/api/inbox?all=true")).json();
  expect(all.items).toHaveLength(1);
  expect(all.items[0]).toMatchObject({ id, read: true, hidden: true });
  expect(all.hasHidden).toBeUndefined();
});

test("an empty first page carries hasHidden", async () => {
  const { or, agent } = await actors();
  await h.app.tasks.create(or, { title: "Plan", assignee: "ada" });
  await h.app.tasks.comment(agent, "T-1", "@or look");
  expect((await get("/api/inbox")).json().hasHidden).toBeUndefined(); // only an empty page says
  const id = (await get("/api/inbox")).json().items[0].id;
  await post(`/api/inbox/${id}/read`);
  const page = (await get("/api/inbox")).json();
  expect(page.items).toEqual([]);
  expect(page.hasHidden).toBe(true);
});
