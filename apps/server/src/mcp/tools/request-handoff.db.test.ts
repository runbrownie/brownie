import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { AgentRuntime } from "../../agents/agent-runtime.ts";
import { ev, FakeDriver, type FakeProcess } from "../../agents/testing/fake-driver.ts";
import { sendAs } from "../../agents/testing/runtime-harness.ts";
import { TaskStore } from "../../tasks/task-store.ts";
import { makeTestApp, runtimeOf, signUp } from "../../test/helpers.ts";
import { HandoffService } from "../../viewports/handoffs.ts";
import { callTool, mcpCall } from "../testing/mcp-client.ts";

// Viewport spec §6: request_handoff(to?, reason), the handoff_requests row and its Inbox item.
type App = Awaited<ReturnType<typeof makeTestApp>>;
let h: App;
let driver: FakeDriver;
let url: string;
let or: Awaited<ReturnType<typeof signUp>>;
let sam: Awaited<ReturnType<typeof signUp>>;
const ids: Record<string, string> = {};
const tok: Record<string, string> = {};

const RESULT = (name: string) =>
  `Requested: ${name} got an Inbox item. End your turn now. A human will take over your browser; you'll be woken with their hand-back note. Don't use the browser until then.`;
const NO_HUMAN =
  "There's no person up your reporting line to ask. Name one with `to`; list_peers lists them.";
const BROWSER_OFF =
  "Your Browser setting is off. Ask for it with request_access (capability browser); a human approves it.";

async function setup(o: { warmWindowMinutes?: number } = {}) {
  driver = new FakeDriver();
  h = await makeTestApp({
    harnesses: { claude: { driver } },
    ...(o.warmWindowMinutes ? { teamSettings: { warmWindowMinutes: o.warmWindowMinutes } } : {}),
  });
  url = `http://127.0.0.1:${h.app.agentListener.port}`;
  or = await signUp(h.app, { handle: "or", name: "Or Levi" });
  sam = await signUp(h.app, { handle: "sam", name: "Sam" });
  for (const [handle, yaml] of [
    ["a", { browser: { enabled: true } }],
    ["lead", undefined],
    ["top", undefined],
    ["box", { runner: "this-machine-docker", browser: { enabled: true } }],
  ] as const) {
    ids[handle] = (await h.seedAgent({ handle, ...(yaml ? { yaml } : {}) })).id;
    tok[handle] = h.app.agentTokens.mint(ids[handle] as string).token;
  }
  // a and box (a Docker agent) have the Browser setting on (browser spec §11, P5).
}
beforeEach(() => setup());
afterEach(async () => {
  vi.useRealTimers();
  await h.close();
});

const ask = async (args: { to?: string; reason: string }, who = "a") => {
  const r = await callTool(url, tok[who] as string, "request_handoff", args);
  return { err: r.isError === true, text: r.content[0]?.text ?? "" };
};
const requests = () =>
  h.sql<
    {
      id: string;
      user_id: string;
      reason: string;
      message_id: string | null;
      updated_at: Date | null;
      resolved_at: Date | null;
      resolved_by: string | null;
      resolution: string | null;
    }[]
  >`select id, user_id, reason, message_id, updated_at, resolved_at, resolved_by, resolution from handoff_requests where agent_id = ${ids.a as string} order by created_at, id`;
const itemsOf = (userId: string) =>
  h.sql<
    {
      id: string;
      read_at: Date | null;
      message_id: string;
      kind: string;
      notice: string | null;
      from_id: string | null;
      handoff_request_id: string | null;
    }[]
  >`select i.id, i.read_at, i.message_id, m.kind, m.notice, m.from_id, m.handoff_request_id
      from inbox_items i join messages m on m.id = i.message_id where i.user_id = ${userId} order by i.created_at, i.id`;
const handoffEvents = async () =>
  (
    await h.sql<{ payload: Record<string, unknown> }[]>`
      select payload from session_events where agent_id = ${ids.a as string} and type = 'handoff_requested' order by seq`
  ).map((e) => e.payload);

test("a named human gets one inbox item", async () => {
  const before = (await itemsOf(or.user.id)).length;
  expect(await ask({ to: "@sam", reason: "Log in to X" })).toEqual({
    err: false,
    text: RESULT("Sam"),
  });
  const [req] = await requests();
  expect(req).toMatchObject({ user_id: sam.user.id, reason: "Log in to X", resolved_at: null });
  const items = await itemsOf(sam.user.id);
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({
    kind: "system",
    notice: "handoff_requested",
    from_id: ids.a,
    handoff_request_id: req?.id,
    read_at: null,
    message_id: req?.message_id,
  });
  expect(await itemsOf(or.user.id)).toHaveLength(before); // nobody else
  expect(await handoffEvents()).toEqual([{ to: `<@${sam.user.ref}>`, reason: "Log in to X" }]);
  // The open request is the agent's live state.
  expect((await runtimeOf(h.app, "a"))?.live().handoff).toEqual({
    reason: "Log in to X",
    to: { ref: sam.user.ref, name: "Sam" },
    at: expect.any(String),
  });
});

test("the reason is stored as written, never in the message body", async () => {
  const reason = "**Log in** to <@x> [here](javascript:alert(1))";
  await ask({ to: "sam", reason });
  expect((await requests())[0]?.reason).toBe(reason);
  const [m] = await h.sql<
    { body: string }[]
  >`select body from messages where notice = 'handoff_requested'`;
  expect(m?.body).not.toContain("Log in");
});

test("without to, the first human up the line gets it", async () => {
  // a → lead → top → Sam
  await h.sql`update agents set reports_to = ${ids.lead as string} where id = ${ids.a as string}`;
  await h.sql`update agents set reports_to = ${ids.top as string} where id = ${ids.lead as string}`;
  await h.sql`update agents set reports_to = ${sam.user.id} where id = ${ids.top as string}`;
  expect(await ask({ reason: "2FA code" })).toEqual({ err: false, text: RESULT("Sam") });
  expect((await requests())[0]).toMatchObject({ user_id: sam.user.id });
  expect(await itemsOf(sam.user.id)).toHaveLength(1);
});

test("with no enabled human up the line it is a tool error", async () => {
  await h.sql`update agents set reports_to = ${sam.user.id} where id = ${ids.a as string}`;
  await h.sql`update users set disabled_at = now() where id = ${sam.user.id}`;
  expect(await ask({ reason: "2FA code" })).toEqual({ err: true, text: NO_HUMAN });
  expect(await requests()).toEqual([]);
});

test("a human up the line who has no user row is the same no_human tool error", async () => {
  // firstHumanUp found a human, but its user row is gone by the time the service reads it.
  const svc = new HandoffService({
    db: h.db,
    store: h.app.store,
    inbox: h.app.inbox,
    browserOn: async () => true,
    tasks: { firstHumanUp: async () => "00000000-0000-0000-0000-000000000000" },
    runtimes: () => h.app.runtimes,
  });
  await expect(svc.request(ids.a as string, { reason: "2FA code" })).rejects.toMatchObject({
    code: "no_human",
    message: NO_HUMAN,
  });
});

test("a reports_to cycle with no human in it is no_human, not a hang", async () => {
  await h.sql`update agents set reports_to = ${ids.lead as string} where id = ${ids.a as string}`;
  await h.sql`update agents set reports_to = ${ids.top as string} where id = ${ids.lead as string}`;
  await h.sql`update agents set reports_to = ${ids.a as string} where id = ${ids.top as string}`;
  const tasks = new TaskStore({ db: h.db, clock: () => new Date() });
  expect(await tasks.firstHumanUp(h.db, ids.a as string)).toBeNull();
  expect(await ask({ reason: "2FA code" })).toEqual({ err: true, text: NO_HUMAN });
}, 10_000);

const LEAVE_OUT = "or leave `to` out for the first person up your reporting line";
test.each([
  [
    "an agent",
    "@lead",
    `@lead is an agent: only a person can take over your browser. Name a person, ${LEAVE_OUT}.`,
  ],
  ["unknown", "@nobody", `No person named @nobody. Name one list_peers lists, ${LEAVE_OUT}.`],
  ["a disabled human", "@sam", `@sam's account is disabled. Name another person, ${LEAVE_OUT}.`],
])("naming %s is a tool error", async (who, to, copy) => {
  if (who === "a disabled human")
    await h.sql`update users set disabled_at = now() where id = ${sam.user.id}`;
  expect(await ask({ to, reason: "Log in to X" })).toEqual({ err: true, text: copy });
  expect(await requests()).toEqual([]);
  expect(await itemsOf(sam.user.id)).toEqual([]);
  expect(await handoffEvents()).toEqual([]);
});

test("request_handoff with the Browser setting off is refused with 'Turn on the Browser setting first: a human can do it in your settings.'", async () => {
  expect(await ask({ to: "@sam", reason: "Log in to X" }, "lead")).toEqual({
    err: true,
    text: BROWSER_OFF,
  });
  expect(
    await h.sql`select id from handoff_requests where agent_id = ${ids.lead as string}`,
  ).toEqual([]);
  expect(await itemsOf(sam.user.id)).toEqual([]);
});

test("a Docker agent with a browser asks like a local one", async () => {
  const r = await ask({ to: "@sam", reason: "Log in to X" }, "box");
  expect(r.err).toBe(false);
  expect(
    await h.sql`select user_id, reason from handoff_requests where agent_id = ${ids.box as string}`,
  ).toEqual([{ user_id: sam.user.id, reason: "Log in to X" }]);
});

test("an agent Brownie doesn't know is told to turn the setting on, and nothing is written", async () => {
  const svc = new HandoffService({
    db: h.db,
    store: h.app.store,
    inbox: h.app.inbox,
    browserOn: async (id) => {
      const a = await h.app.store.agentByIdSystem(id);
      return a ? (await h.app.configStore.browserOf(a.ref)).enabled : false;
    },
    tasks: new TaskStore({ db: h.db, clock: () => new Date() }),
    runtimes: () => h.app.runtimes,
  });
  const unknown = "00000000-0000-0000-0000-000000000000";
  await expect(svc.request(unknown, { to: "@sam", reason: "2FA code" })).rejects.toMatchObject({
    code: "browser_off",
    message: BROWSER_OFF,
  });
  expect(await h.sql`select id from handoff_requests where agent_id = ${unknown}`).toEqual([]);
});

test.each([
  ["a reserved name", "@brownie", "@brownie"],
  ["a reserved name without its @", "brownie", "@brownie"],
  ["a channel", "#general", "#general"],
])("naming %s is refused with the name as written", async (_, to, label) => {
  expect(await ask({ to, reason: "Log in to X" })).toEqual({
    err: true,
    text: `No person named ${label}. Name one list_peers lists, ${LEAVE_OUT}.`,
  });
});

test("a plain or stale mention that resolves by handle carries resolveArgs' warning", async () => {
  // `<@sam|Sam>`: a handle written in a ref's place (a stale or guessed mention).
  for (const to of ["@sam", "<@sam|Sam>", "<@sam>"]) {
    const r = await callTool(url, tok.a as string, "request_handoff", { to, reason: "x" });
    expect(r.isError).toBeFalsy();
    expect(r.content.map((c) => c.text)).toEqual([
      RESULT("Sam"),
      `Plain mention detected: @${to === "@sam" ? "sam" : to.replace(/^<@/, "").replace(/(?:\|[^>]*)?>$/, "")} was resolved to <@${sam.user.ref}|sam>. Mention as <@ref|handle>.`,
    ]);
  }
  const exact = await callTool(url, tok.a as string, "request_handoff", {
    to: `<@${sam.user.ref}|sam>`,
    reason: "x",
  });
  expect(exact.content.map((c) => c.text)).toEqual([RESULT("Sam")]);
});

const refusal = async (reason: string) =>
  (
    await mcpCall(url, tok.a as string, "tools/call", {
      name: "request_handoff",
      arguments: { to: "@sam", reason },
    })
  ).json;
test.each([
  "x".repeat(501),
  "   ",
  "\n\t \r\n",
  "\u200B",
  "\u200C\u200D \u2060\uFEFF",
  " \u0007\u200B ",
])(
  "the reason %#: over 500 characters, blank or invisible is refused like an empty one",
  async (reason) => {
    const empty = await refusal("");
    expect(empty.error ?? empty.result?.isError).toBeTruthy();
    const r = await refusal(reason);
    if (reason.length > 500) expect(r.error ?? r.result?.isError).toBeTruthy();
    else expect(r).toEqual({ ...empty, id: r.id });
    expect(await requests()).toEqual([]);
  },
);

test("the reason's whitespace, newlines and control characters collapse to single spaces", async () => {
  await ask({ to: "@sam", reason: "  Log in\n\n to\t\u0007X\r\n  " });
  expect((await requests())[0]?.reason).toBe("Log in to X");
});

test("the 500 cap applies after the reason is collapsed", async () => {
  const reason = `${"x".repeat(250)}${" ".repeat(100)}${"y".repeat(249)}`;
  expect((await ask({ to: "@sam", reason })).err).toBe(false);
  expect((await requests())[0]?.reason).toHaveLength(500);
});

test("a second request replaces the first and marks its item read", async () => {
  await ask({ to: "@sam", reason: "first" });
  await ask({ to: "@or", reason: "second" });
  const [first, second] = await requests();
  expect(first).toMatchObject({
    user_id: sam.user.id,
    resolution: "replaced",
    resolved_by: ids.a,
  });
  expect(first?.resolved_at).toBeTruthy();
  expect(second).toMatchObject({ user_id: or.user.id, reason: "second", resolved_at: null });
  const samItem = (await itemsOf(sam.user.id)).find((i) => i.message_id === first?.message_id);
  expect(samItem?.read_at).toBeTruthy();
  const orItem = (await itemsOf(or.user.id)).find((i) => i.message_id === second?.message_id);
  expect(orItem?.read_at).toBeNull();
  expect((await runtimeOf(h.app, "a"))?.live().handoff).toMatchObject({ reason: "second" });
});

test("hand back resolves the open request; cancel doesn't", async () => {
  await ask({ to: "@sam", reason: "Log in to X" });
  const rt = await runtimeOf(h.app, "a");
  const by = `<@${sam.user.ref}>`;
  await rt?.beginTakeover({ by, name: "Sam" });
  await rt?.endTakeover({ by, reason: "cancelled" });
  expect((await requests())[0]).toMatchObject({ resolved_at: null });
  expect(rt?.live().handoff).toBeTruthy();

  await rt?.beginTakeover({ by, name: "Sam" });
  await rt?.endTakeover({ by, reason: "handed_back", note: "logged in" });
  const [req] = await requests();
  expect(req).toMatchObject({ resolution: "handed_back", resolved_by: sam.user.id });
  expect((await itemsOf(sam.user.id))[0]?.read_at).toBeTruthy();
  expect(rt?.live().handoff).toBeUndefined();
  // The second takeover named the request it answered.
  const [takeover] = await h.sql<{ payload: { requestId?: string } }[]>`
    select payload from session_events where agent_id = ${ids.a as string} and type = 'viewport_takeover' order by seq desc limit 1`;
  expect(takeover?.payload.requestId).toBe(req?.id);
});

test("an automatic hand-back resolves the request by Brownie", async () => {
  await ask({ to: "@sam", reason: "Log in to X" });
  const rt = await runtimeOf(h.app, "a");
  await rt?.beginTakeover({ by: `<@${sam.user.ref}>`, name: "Sam" });
  await rt?.endTakeover({ by: "@brownie", reason: "idle" });
  expect((await requests())[0]).toMatchObject({ resolution: "handed_back", resolved_by: null });
});

test("archiving the agent resolves its open request as agent_ended", async () => {
  await ask({ to: "@sam", reason: "Log in to X" });
  await runtimeOf(h.app, "a");
  const r = await h.app.inject({
    method: "POST",
    url: `/api/agents/${h.seededRef("a")}/archive`,
    headers: { cookie: or.cookie },
  });
  expect(r.statusCode).toBe(200);
  expect((await requests())[0]).toMatchObject({
    resolution: "agent_ended",
    resolved_by: or.user.id,
  });
  expect((await itemsOf(sam.user.id))[0]?.read_at).toBeTruthy();
});

/** Started and idle on the fake driver. */
async function idle(rt: AgentRuntime): Promise<FakeProcess> {
  await sendAs(h.app.store, rt, { fromUserId: or.user.id, body: "hi", urgent: false });
  await rt.settled();
  const p = driver.starts.filter((s) => s.spec.agentId === ids.a).at(-1);
  if (!p) throw new Error("a never started");
  p.emit(...ev.fullTurn("sess-1"));
  await rt.settled();
  return p;
}

test("an open request keeps the agent from hibernating", async () => {
  await h.close();
  await setup({ warmWindowMinutes: 1 });
  const rt = await runtimeOf(h.app, "a");
  if (!rt) throw new Error("no runtime");
  await ask({ to: "@sam", reason: "Log in to X" });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: Date.now() });
  const p = await idle(rt);
  expect(rt.hibernatable()).toBe(false);
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  await rt.settled();
  expect(p.stopped).toBe(false);

  // Handed back: nothing holds it any more.
  await rt.beginTakeover({ by: `<@${sam.user.ref}>`, name: "Sam" });
  await rt.endTakeover({ by: `<@${sam.user.ref}>`, reason: "handed_back" });
  p.emit(...ev.fullTurn("sess-1")); // the hand-back notice's turn
  await rt.settled();
  expect(rt.hibernatable()).toBe(true);
});

test("an open request survives a restart and still keeps the agent from hibernating", async () => {
  await h.close();
  await setup({ warmWindowMinutes: 1 });
  await ask({ to: "@sam", reason: "Log in to X" });
  await h.app.close();
  const next = await h.reopen();
  // Boot loads it: the pin and the live request hold before anything touches the agent.
  expect(next.app.runtimes.byId(ids.a as string)?.live().handoff).toMatchObject({
    reason: "Log in to X",
  });
  const rt = await runtimeOf(next.app, "a");
  if (!rt) throw new Error("no runtime");
  expect(rt.live().handoff).toMatchObject({ reason: "Log in to X", to: { ref: sam.user.ref } });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: Date.now() });
  await sendAs(next.app.store, rt, { fromUserId: or.user.id, body: "hi", urgent: false });
  await rt.settled();
  const p = driver.starts.filter((s) => s.spec.agentId === ids.a).at(-1);
  if (!p) throw new Error("a never started");
  p.emit(...ev.fullTurn("sess-1"));
  await rt.settled();
  expect(rt.hibernatable()).toBe(false);
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  await rt.settled();
  expect(p.stopped).toBe(false);
});

test("a takeover the restart left open is handed back at boot and resolves the request", async () => {
  await ask({ to: "@sam", reason: "Log in to X" });
  const rt = await runtimeOf(h.app, "a");
  await rt?.beginTakeover({ by: `<@${sam.user.ref}>`, name: "Sam" });
  await h.app.close(); // a shutdown leaves the takeover open for boot (spec §5.7)
  expect((await requests())[0]).toMatchObject({ resolved_at: null });
  const next = await h.reopen();
  expect((await requests())[0]).toMatchObject({ resolution: "handed_back", resolved_by: null });
  expect((await itemsOf(sam.user.id))[0]?.read_at).toBeTruthy();
  expect(next.app.runtimes.byId(ids.a as string)?.live().handoff).toBeUndefined();
});

test("an archive queued behind a request leaves no open request on the runtime", async () => {
  const rt = await runtimeOf(h.app, "a");
  if (!rt) throw new Error("no runtime");
  let archived: Promise<unknown> | undefined;
  // The archive's job runs, and resolves the request, before the request's caller resumes.
  const record: AgentRuntime["recordHandoff"] = async (e, write, opened) => {
    const out = await rt.recordHandoff(
      e,
      async (tx) => {
        const r = await write(tx);
        rt.markArchived(`<@${or.user.ref}>`);
        archived = rt.stop();
        return r;
      },
      opened,
    );
    await archived;
    return out;
  };
  const svc = new HandoffService({
    db: h.db,
    store: h.app.store,
    inbox: h.app.inbox,
    browserOn: async () => true,
    tasks: new TaskStore({ db: h.db, clock: () => new Date() }),
    runtimes: () => ({
      load: async () => ({ recordHandoff: record }) as unknown as AgentRuntime,
      byId: (id) => h.app.runtimes.byId(id),
    }),
  });
  await svc.request(ids.a as string, { to: "@sam", reason: "Log in to X" });
  expect((await requests())[0]).toMatchObject({ resolution: "agent_ended" });
  expect(rt.live().handoff).toBeUndefined();
});

// The handoff item is a `system` message with a sender (the agent): it is a notice, never one of the agent's chats.
const chatFromA = async () => {
  const r = await callTool(url, tok.a as string, "send_message", { to: ["@sam"], body: "hello" });
  expect(r.isError).toBeFalsy();
};

test("a handoff item is not an unread chat from its agent", async () => {
  await ask({ to: "@sam", reason: "Log in to X" });
  const aRef = h.seededRef("a");
  expect((await h.app.inbox.unreadChats(sam.user.id)).find((c) => c.ref === aRef)).toBeUndefined();
  await chatFromA();
  const chat = (await h.app.inbox.unreadChats(sam.user.id)).find((c) => c.ref === aRef);
  const [, msg] = await itemsOf(sam.user.id);
  expect(chat).toMatchObject({
    unread: 1,
    firstUnreadId: msg?.message_id,
    latest: { messageId: msg?.message_id, preview: "hello" },
  });
});

test("a handoff item doesn't count toward its agent's unread badge", async () => {
  await ask({ to: "@sam", reason: "Log in to X" });
  expect(await h.app.inbox.unreadByAgent(sam.user.id)).toEqual({});
  await chatFromA();
  expect(await h.app.inbox.unreadByAgent(sam.user.id)).toEqual({ [h.seededRef("a")]: 1 });
});

test("opening the agent's chat doesn't mark its open handoff item read", async () => {
  await ask({ to: "@sam", reason: "Log in to X" });
  await chatFromA();
  const r = await h.app.inject({
    method: "POST",
    url: `/api/inbox/read-from/${h.seededRef("a")}`,
    headers: { cookie: sam.cookie },
    payload: { upTo: new Date(Date.now() + 1000).toISOString() },
  });
  expect(r.statusCode).toBe(200);
  expect(r.json()).toMatchObject({ marked: 1 });
  const [handoff, chat] = await itemsOf(sam.user.id);
  expect(handoff).toMatchObject({ notice: "handoff_requested", read_at: null });
  expect(chat?.read_at).toBeTruthy();
});

test("a request tells the new user's Inbox, the replaced request's user's Inbox, and republishes live", async () => {
  const toUser = vi.spyOn(h.app.bus, "publishToUser");
  const toAll = vi.spyOn(h.app.bus, "publishAll");
  const rt = await runtimeOf(h.app, "a");
  await ask({ to: "@sam", reason: "first" });
  await rt?.settled();
  expect(toUser.mock.calls).toEqual([[sam.user.id, { type: "inbox_changed" }]]);
  const live = (reason: string) =>
    toAll.mock.calls.some(
      ([f]) =>
        f.type === "agent_status" &&
        (f as { handoff?: { reason: string } }).handoff?.reason === reason,
    );
  expect(live("first")).toBe(true);

  toUser.mockClear();
  await ask({ to: "@or", reason: "second" });
  await rt?.settled();
  expect(toUser.mock.calls).toEqual(
    expect.arrayContaining([
      [or.user.id, { type: "inbox_changed" }],
      [sam.user.id, { type: "inbox_changed" }],
    ]),
  );
  expect(toUser.mock.calls).toHaveLength(2);
  expect(live("second")).toBe(true);
});

test("request_handoff mid-turn records the event in the open turn", async () => {
  const rt = await runtimeOf(h.app, "a");
  if (!rt) throw new Error("no runtime");
  await sendAs(h.app.store, rt, { fromUserId: or.user.id, body: "go", urgent: false });
  await rt.settled();
  const p = driver.starts.filter((s) => s.spec.agentId === ids.a).at(-1);
  if (!p) throw new Error("a never started");
  p.emit(ev.session("sess-1"), ev.turn());
  await rt.settled();
  expect(await ask({ to: "@sam", reason: "Log in to X" })).toEqual({
    err: false,
    text: RESULT("Sam"),
  });
  const [e] = await h.sql<{ turn_id: string | null }[]>`
    select turn_id from session_events where agent_id = ${ids.a as string} and type = 'handoff_requested'`;
  const [turn] = await h.sql<{ id: string }[]>`
    select id from turns where agent_id = ${ids.a as string} and ended_at is null`;
  expect(turn).toBeTruthy();
  expect(e?.turn_id).toBe(turn?.id);
  expect(rt.live().handoff).toMatchObject({ reason: "Log in to X" });
});

test.each(["archive", "termination"])("a request queued behind %s writes nothing", async (end) => {
  const rt = await runtimeOf(h.app, "a");
  if (!rt) throw new Error("no runtime");
  if (end === "archive") rt.markArchived(`<@${or.user.ref}>`);
  else rt.markTerminated({ committed: true });
  const write = vi.fn(async () => "never");
  await expect(
    rt.recordHandoff({ type: "handoff_requested", to: `<@${sam.user.ref}>`, reason: "x" }, write),
  ).rejects.toMatchObject({ code: "agent_ended" });
  expect(write).not.toHaveBeenCalled();
  expect((await ask({ to: "@sam", reason: "Log in to X" })).err).toBe(true);
  expect(await requests()).toEqual([]);
  expect(await itemsOf(sam.user.id)).toEqual([]);
  expect(await handoffEvents()).toEqual([]);
  expect(rt.live().handoff).toBeUndefined();
});

// Browser spec §11: one open request per agent, updated in place for the same person, and a 24 h expiry.
test("a second request to the same person updates the same row and Inbox item and marks it unread", async () => {
  await ask({ to: "@sam", reason: "first" });
  const [before] = await requests();
  await h.sql`update inbox_items set read_at = now() where user_id = ${sam.user.id}`;
  const toUser = vi.spyOn(h.app.bus, "publishToUser");
  expect(await ask({ to: "@sam", reason: "second" })).toEqual({ err: false, text: RESULT("Sam") });
  const rows = await requests();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    id: before?.id,
    user_id: sam.user.id,
    message_id: before?.message_id,
    reason: "second",
    resolved_at: null,
  });
  expect(rows[0]?.updated_at).toBeTruthy();
  const items = await itemsOf(sam.user.id);
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({ message_id: before?.message_id, read_at: null });
  expect(toUser.mock.calls).toEqual([[sam.user.id, { type: "inbox_changed" }]]);
  expect(await handoffEvents()).toEqual([
    { to: `<@${sam.user.ref}>`, reason: "first" },
    { to: `<@${sam.user.ref}>`, reason: "second" },
  ]);
  expect((await runtimeOf(h.app, "a"))?.live().handoff).toEqual({
    reason: "second",
    to: { ref: sam.user.ref, name: "Sam" },
    at: new Date(rows[0]?.updated_at ?? 0).toISOString(),
  });
});

test("a takeover's requestId still points at the updated row", async () => {
  await ask({ to: "@sam", reason: "first" });
  await ask({ to: "@sam", reason: "second" });
  const [req] = await requests();
  const rt = await runtimeOf(h.app, "a");
  const by = `<@${sam.user.ref}>`;
  await rt?.beginTakeover({ by, name: "Sam" });
  await rt?.endTakeover({ by, reason: "handed_back" });
  expect(await requests()).toEqual([
    expect.objectContaining({ id: req?.id, resolution: "handed_back" }),
  ]);
  const [takeover] = await h.sql<{ payload: { requestId?: string } }[]>`
    select payload from session_events where agent_id = ${ids.a as string} and type = 'viewport_takeover' order by seq desc limit 1`;
  expect(takeover?.payload.requestId).toBe(req?.id);
});

const EXPIRED =
  "Your request to Sam to take over your browser expired after 24 hours. Ask again if you still need it.";
const HOUR = 60 * 60_000;
/** A fake clock (Date only) the test moves; the scheduler's tick is run by hand after each move. */
async function withClock(o: { warmWindowMinutes?: number } = {}) {
  if (o.warmWindowMinutes) {
    await h.close();
    await setup(o);
  }
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
  return {
    advance: async (ms: number) => {
      vi.setSystemTime(Date.now() + ms);
      await h.app.scheduler.tick();
      // The handoff sweep runs alongside the tick.
      await h.app.scheduler.idle();
    },
  };
}
const expiredNotices = () =>
  h.sql<{ body: string; state: string }[]>`
    select body, state from messages where notice = 'handoff_expired' and to_id = ${ids.a as string}`;

test("after 24 h the request resolves expired, its item is read, the agent gets the passive notice, and the agent may hibernate", async () => {
  const clock = await withClock({ warmWindowMinutes: 1 });
  const rt = await runtimeOf(h.app, "a");
  if (!rt) throw new Error("no runtime");
  await ask({ to: "@sam", reason: "Log in to X" });
  await idle(rt);
  expect(rt.hibernatable()).toBe(false);
  const toUser = vi.spyOn(h.app.bus, "publishToUser");

  await clock.advance(24 * HOUR - 60_000);
  expect((await requests())[0]).toMatchObject({ resolved_at: null });

  await clock.advance(2 * 60_000);
  const [req] = await requests();
  expect(req).toMatchObject({ resolution: "expired", resolved_by: null });
  expect((await itemsOf(sam.user.id))[0]?.read_at).toBeTruthy();
  expect(toUser.mock.calls).toEqual([[sam.user.id, { type: "inbox_changed" }]]);
  expect(await expiredNotices()).toEqual([{ body: EXPIRED, state: "pending" }]);
  await rt.settled();
  expect(rt.live().handoff).toBeUndefined();
  // Passive: it waits for the next wake and neither wakes the agent nor keeps it up.
  expect(rt.hibernatable()).toBe(true);
  expect(driver.starts.filter((s) => s.spec.agentId === ids.a)).toHaveLength(1);
});

test("an update restarts the expiry", async () => {
  const clock = await withClock();
  await ask({ to: "@sam", reason: "first" });
  await clock.advance(20 * HOUR);
  await ask({ to: "@sam", reason: "second" });
  await clock.advance(20 * HOUR);
  expect((await requests())[0]).toMatchObject({ reason: "second", resolved_at: null });
  await clock.advance(4 * HOUR + 60_000);
  expect((await requests())[0]).toMatchObject({ resolution: "expired" });
});

test("an expiry during a takeover doesn't end the takeover; the hand-back finds no open request", async () => {
  const clock = await withClock();
  await ask({ to: "@sam", reason: "Log in to X" });
  const rt = await runtimeOf(h.app, "a");
  if (!rt) throw new Error("no runtime");
  const by = `<@${sam.user.ref}>`;
  await rt.beginTakeover({ by, name: "Sam" });
  await clock.advance(24 * HOUR + 60_000);
  await rt.settled();
  expect((await requests())[0]).toMatchObject({ resolution: "expired" });
  expect(rt.live().takeover).toBeTruthy();
  await rt.endTakeover({ by, reason: "handed_back" });
  expect((await requests())[0]).toMatchObject({ resolution: "expired", resolved_by: null });
});

test("a runtime that fails to load costs neither the pin of one in memory nor another row its notice", async () => {
  const clock = await withClock();
  const rt = await runtimeOf(h.app, "a");
  if (!rt) throw new Error("no runtime");
  await ask({ to: "@sam", reason: "Log in to X" });
  await ask({ to: "@sam", reason: "Log in to Y" }, "box");
  await idle(rt);
  expect(rt.live().handoff).toBeTruthy();
  const load = h.app.runtimes.load.bind(h.app.runtimes);
  vi.spyOn(h.app.runtimes, "load").mockImplementation(async (id) => {
    if (id === ids.a) throw new Error("load failed");
    return load(id);
  });
  await clock.advance(24 * HOUR + 60_000);
  await rt.settled();
  expect(rt.live().handoff).toBeUndefined();
  const [boxNotice] = await h.sql<{ body: string }[]>`
    select body from messages where notice = 'handoff_expired' and to_id = ${ids.box as string}`;
  expect(boxNotice?.body).toBe(EXPIRED);
});

// Vis §6.3: a Chief of Staff may ask only its owner for a handoff; another person couldn't open its session.
test("a Chief of Staff asking a person other than its owner is refused, and nothing is stored or pushed", async () => {
  await h.sql`update agents set reports_to = ${sam.user.id}, chief_of_staff = true where id = ${ids.a as string}`;
  const before = (await itemsOf(or.user.id)).length;
  expect(await ask({ to: "@or", reason: "Log in to X" })).toEqual({
    err: true,
    text: "You can message your owner and agents; reach other people through a task or their agents.",
  });
  expect(await requests()).toEqual([]);
  expect(await itemsOf(or.user.id)).toHaveLength(before);
  expect(await h.sql`select 1 from push_bursts where user_id = ${or.user.id}`).toEqual([]);
  expect(await handoffEvents()).toEqual([]);
});

test("a Chief of Staff asking its owner works", async () => {
  await h.sql`update agents set reports_to = ${sam.user.id}, chief_of_staff = true where id = ${ids.a as string}`;
  expect(await ask({ to: "@sam", reason: "Log in to X" })).toEqual({
    err: false,
    text: RESULT("Sam"),
  });
  expect(await requests()).toHaveLength(1);
});
