import { schema } from "@brownie/db";
import { pushDismissPayloadSchema, pushNotificationPayloadSchema } from "@brownie/shared";
import { desc, eq, isNull } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { callTool } from "../mcp/testing/mcp-client.ts";
import type { Actor } from "../tasks/permission.ts";
import { agentRowOf, makeTestApp, signUp } from "../test/helpers.ts";
import { A_HUMAN, testRef } from "../test/principals.ts";
import { VISIBLE_TTL_MS } from "./presence.ts";
import { DISMISS_DELAY_MS } from "./push-service.ts";
import { FakePushSender } from "./sender.ts";

type Harness = Awaited<ReturnType<typeof makeTestApp>>;
let h: Harness;
let sender: FakePushSender;
let or: { cookie: string; id: string };
let seq = 0;
let taskMade = false;

beforeEach(async () => {
  taskMade = false;
  sender = new FakePushSender();
  h = await makeTestApp({ pushSender: sender });
  await h.seedAgent({ handle: "ada", yaml: { browser: { enabled: true } } }); // its handoffs need the setting
  await h.seedAgent({ handle: "bob" });
  const me = await signUp(h.app, { handle: "or" });
  or = { cookie: me.cookie, id: me.user.id };
});
afterEach(() => {
  vi.restoreAllMocks();
  return h.close();
});

const idOf = async (handle: string) => (await agentRowOf(h.app, handle))?.id as string;
/** Ada sends one chat message to a user handle. */
const say = async (body: string, to = "or", from = "ada") => {
  const r = await h.app.router.send({ agentId: await idOf(from) }, [`@${to}`], body, false);
  await h.app.push.idle();
  return r;
};
/** Subscribes the user's newest session, by inserting the row directly; it does not baseline (the route does that before the row). */
async function subscribe(userId: string, endpoint: string, timeZone: string | null = null) {
  const [session] = await h.db
    .select({ id: schema.sessions.id })
    .from(schema.sessions)
    .where(eq(schema.sessions.userId, userId))
    .orderBy(desc(schema.sessions.createdAt))
    .limit(1);
  if (!session) throw new Error("no session");
  await h.db.insert(schema.pushSubscriptions).values({
    id: `sub-${++seq}`,
    userId,
    sessionId: session.id,
    endpoint,
    p256dh: "p256dh-key",
    auth: "auth-key",
    timeZone,
  });
  return session.id;
}
const EP = "https://push.example.com/send/aaa-secret";
/** Someone's words as the copy shows them, in a first-strong isolate. */
const iso = (text: string) => `\u2068${text}\u2069`;
const subs = () => h.db.select().from(schema.pushSubscriptions);
const chatOf = async () =>
  (await h.app.inbox.inboxPage(or.id, undefined, 50, { unread: true })).chats;
const orActor = (): Actor => ({ kind: "human", id: or.id, ref: testRef(or.id), handle: "or" });
const adaActor = async (): Promise<Actor> => {
  const id = await idOf("ada");
  return { kind: "agent", id, ref: testRef(id), handle: "ada" };
};
/** Ada mentions the user on a task: an item burst keyed `task:T-1`. */
async function mention(text: string) {
  const ada = await adaActor();
  if (!taskMade) await h.app.tasks.create(orActor(), { title: "Plan", assignee: "ada" });
  taskMade = true;
  await h.app.tasks.comment(ada, "T-1", `@or ${text}`);
  await h.app.push.idle();
}
const onChat = async (handle: string) => ({ kind: "chat", agent: await h.refOf(handle) }) as const;
const onAgent = async (handle: string) =>
  ({ kind: "agent", agent: await h.refOf(handle) }) as const;
const onTask = (key: string) => ({ kind: "task", key }) as const;
/** An `agent_errored` notice about the agent, to all users: an item burst keyed `error:<handle>`. */
async function errored(handle: string) {
  await h.app.inbox.createHumanMessage({
    kind: "system",
    notice: "agent_errored",
    subjectAgentId: await idOf(handle),
    fromAgentId: null,
    to: "all",
    body: "it broke",
    urgent: false,
  });
  h.app.bus.publishToUser(or.id, { type: "inbox_changed" });
  await h.app.push.idle();
}
const unreadItems = async () =>
  (await h.app.inbox.inboxPage(or.id, undefined, 50, { unread: true, notify: true })).items;

describe("a chat burst", () => {
  test("a message to a subscribed user with no visible window pushes the burst's title, body, tag and chat url", async () => {
    await subscribe(or.id, EP);
    await say("the message text");
    const ref = await h.refOf("ada");
    const messageId = (await chatOf())?.[0]?.firstUnreadId;
    expect(sender.sent).toHaveLength(1);
    const { target, payload } = sender.sent[0] as (typeof sender.sent)[number];
    expect(target.endpoint).toBe(EP);
    expect(payload).toMatchObject({
      title: "Test agent",
      body: iso("the message text"),
      tag: `chat:${ref}:${messageId}`,
      url: `/agents/${ref}/chat?message=${messageId}`,
    });
  });

  test("the body is the newest message as plain text: markdown and code cleaned, mentions as their handles; a leading mention of the reader left out", async () => {
    await subscribe(or.id, EP);
    await say(
      `@or **Fixed** in [the PR](https://example.com/pr/1), @bob please check:\n\n\`\`\`ts\n${"const a = 1;\n".repeat(400)}\`\`\`\n\nThen ship.`,
    );
    expect(sender.sent[0]?.payload.body).toBe(
      iso("Fixed in the PR, @bob please check: [code] Then ship."),
    );
  });

  test("a second message re-pushes with the same tag, with the newest text and how many more", async () => {
    await subscribe(or.id, EP);
    await say("one");
    await say("two");
    expect(sender.sent.map((s) => s.payload.body)).toEqual([iso("one"), `${iso("two")} (+1 more)`]);
    expect(sender.sent[1]?.payload.tag).toBe(sender.sent[0]?.payload.tag);
  });

  test("a visible report older than 60 s counts as hidden, so it pushes", async () => {
    await subscribe(or.id, EP);
    h.app.presence.set(or.id, "tab-1", true, await onChat("ada"));
    const real = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(real + VISIBLE_TTL_MS + 1000);
    await say("nobody is looking");
    expect(sender.sent).toHaveLength(1);
  });

  test("what was unread when the device subscribed is not pushed", async () => {
    await say("before subscribing");
    await subscribe(or.id, EP);
    await h.app.push.baseline(or.id);
    await h.app.push.run(or.id);
    expect(sender.sent).toEqual([]);
    await say("after subscribing");
    expect(sender.sent).toHaveLength(1);
    expect(sender.sent[0]?.payload.body).toBe(`${iso("after subscribing")} (+1 more)`);
  });

  test("a read burst that gets a new item pushes again", async () => {
    await subscribe(or.id, EP);
    await say("one");
    const ref = await h.refOf("ada");
    await h.app.inject({
      method: "POST",
      url: `/api/inbox/read-from/${ref}`,
      headers: { cookie: or.cookie },
      payload: { upTo: new Date().toISOString() },
    });
    await h.app.push.idle();
    await say("two");
    expect(sender.sent.map((s) => s.payload.body)).toEqual([iso("one"), iso("two")]);
    expect(sender.sent[1]?.payload.tag).not.toBe(sender.sent[0]?.payload.tag);
  });
});

describe("an item burst", () => {
  test("a burst partly read elsewhere, or with its newest item read, pushes nothing new", async () => {
    await mention("first");
    await mention("second");
    await subscribe(or.id, EP);
    await h.app.push.baseline(or.id);
    const [newest, oldest] = (await unreadItems()).map((i) => i.id) as [string, string];
    const read = (id: string) =>
      h.app.inject({
        method: "POST",
        url: `/api/inbox/${id}/read`,
        headers: { cookie: or.cookie },
      });
    await read(oldest); // partly read
    await h.app.push.idle();
    await read(newest); // its newest item read: the burst is gone
    await h.app.push.idle();
    expect(sender.sent).toEqual([]);

    await mention("third"); // a new item: the burst pushes again
    expect(sender.sent).toHaveLength(1);
    expect(sender.sent[0]?.payload).toMatchObject({ title: "@ada on T-1", body: iso("third") });
  });

  test("a burst whose newest item is read while older items stay unread pushes nothing new", async () => {
    await mention("first");
    await mention("second");
    await subscribe(or.id, EP);
    await h.app.push.baseline(or.id);
    const [newest] = (await unreadItems()).map((i) => i.id) as [string];
    await h.app.inject({
      method: "POST",
      url: `/api/inbox/${newest}/read`,
      headers: { cookie: or.cookie },
    });
    await h.app.push.idle();
    expect(await unreadItems()).toHaveLength(1); // the older one is still unread
    expect(sender.sent).toEqual([]);
  });

  test("a held loop notifies every subscribed user (broadcast inbox_changed)", async () => {
    const sam = await signUp(h.app, { handle: "sam" });
    await h.app.teamSettings.update({ loopGuardMessages: 2 }, or.id, A_HUMAN);
    await subscribe(or.id, "https://push.example.com/or");
    await subscribe(sam.user.id, "https://push.example.com/sam");
    const send = (from: string, to: string) => say("ping", to, from);
    for (let i = 0; i < 2; i++) {
      await send("ada", "bob");
      await send("bob", "ada");
    }
    await send("bob", "ada");
    await send("ada", "bob"); // trips the guard
    const loops = sender.sent.filter((s) => s.payload.key.startsWith("loop:"));
    expect(loops.map((s) => s.target.endpoint).sort()).toEqual([
      "https://push.example.com/or",
      "https://push.example.com/sam",
    ]);
    expect(loops[0]?.payload).toMatchObject({
      body: "Messages between them are held",
      url: expect.stringMatching(/^\/inbox\?item=/),
    });
  });

  test("a handoff request pushes '<agent> needs you at its browser' with its reason in quotes", async () => {
    await subscribe(or.id, EP);
    const id = await idOf("ada");
    const reason = "Please **log in** to the bank";
    const url = `http://127.0.0.1:${h.app.agentListener.port}`;
    const token = h.app.agentTokens.mint(id).token;
    const r = await callTool(url, token, "request_handoff", { to: "@or", reason });
    expect(r.isError).not.toBe(true);
    await h.app.push.idle();
    const sent = sender.sent.filter((s) => s.payload.key.startsWith("handoff:"));
    expect(sent).toHaveLength(1);
    expect(sent[0]?.payload).toMatchObject({
      title: "@ada needs you at its browser",
      body: `“${iso("Please log in to the bank")}”`,
      url: `/agents/${h.seededRef("ada")}/browser`,
    });
  });

  test("a second request to the same person, after the first was read, sends no second push", async () => {
    await subscribe(or.id, EP);
    const id = await idOf("ada");
    const url = `http://127.0.0.1:${h.app.agentListener.port}`;
    const token = h.app.agentTokens.mint(id).token;
    await callTool(url, token, "request_handoff", { to: "@or", reason: "first" });
    await h.app.push.idle();
    await h.db.update(schema.inboxItems).set({ readAt: new Date() });
    h.app.bus.publishToUser(or.id, { type: "inbox_changed" });
    await h.app.push.idle();
    const r = await callTool(url, token, "request_handoff", { to: "@or", reason: "second" });
    expect(r.isError).not.toBe(true);
    await h.app.push.idle();
    const unread = await h.app.inbox.inboxPage(or.id, undefined, 50, { unread: true });
    expect(unread.items.map((i) => i.notice)).toEqual(["handoff_requested"]);
    expect(sender.sent.filter((s) => s.payload.key.startsWith("handoff:"))).toHaveLength(1);
  });

  test("a request to a different person pushes the new person", async () => {
    const sam = await signUp(h.app, { handle: "sam", name: "Sam" });
    await subscribe(or.id, EP);
    await subscribe(sam.user.id, "https://push.example.com/sam");
    const id = await idOf("ada");
    const url = `http://127.0.0.1:${h.app.agentListener.port}`;
    const token = h.app.agentTokens.mint(id).token;
    await callTool(url, token, "request_handoff", { to: "@or", reason: "first" });
    await h.app.push.idle();
    await callTool(url, token, "request_handoff", { to: "@sam", reason: "second" });
    await h.app.push.idle();
    const sent = sender.sent.filter((s) => s.payload.key.startsWith("handoff:"));
    expect(sent.map((s) => s.target.endpoint)).toEqual([EP, "https://push.example.com/sam"]);
  });

  // Chief of Staff spec §9.3, design §10.5: who and how many, never the form's words, and only to the addressee.
  test("a form request pushes only its addressee, with no title, label or secret name in the push", async () => {
    const sam = await signUp(h.app, { handle: "sam", name: "Sam" });
    await subscribe(or.id, EP);
    await subscribe(sam.user.id, "https://push.example.com/sam");
    const dev = await h.seedAgent({ handle: "dev", reportsTo: or.id });
    const url = `http://127.0.0.1:${h.app.agentListener.port}`;
    const token = h.app.agentTokens.mint(dev.id).token;
    const ask = (secretOnly: boolean) =>
      callTool(url, token, "request_form", {
        title: "TITLE-MARK-5150",
        reason: "REASON-MARK-6261",
        fields: [
          { name: "MARK_SECRET_7372", label: "SECRET-LABEL-MARK-8483", type: "secret" },
          ...(secretOnly ? [] : [{ name: "region", label: "LABEL-MARK-9594", type: "text" }]),
        ],
      });
    expect((await ask(true)).isError).not.toBe(true);
    await h.app.push.idle();
    expect((await ask(false)).isError).not.toBe(true);
    await h.app.push.idle();
    const [oldest] = await h.app.inbox
      .inboxPage(or.id, undefined, 50, { unread: true })
      .then((p) => p.items.filter((i) => i.notice === "form_requested").reverse());
    const sent = sender.sent.filter((s) => s.payload.key.startsWith("form:"));
    expect(sent.map((s) => [s.target.endpoint, s.payload.title, s.payload.body])).toEqual([
      [EP, "@dev", "Needs a secret"],
      [EP, "@dev", "2 requests"],
    ]);
    expect(sent[1]?.payload).toMatchObject({
      key: `form:${h.seededRef("dev")}`,
      tag: `form:${h.seededRef("dev")}:${oldest?.id}`,
      url: `/inbox?item=${oldest?.id}`,
    });
    expect(JSON.stringify(sender.sent)).not.toMatch(
      /TITLE-MARK|REASON-MARK|LABEL-MARK|MARK_SECRET/,
    );
  });

  // Call 6: a form push follows the chat bursts' rule: not while that agent's chat or this item's pane is on screen.
  test("a form request is not pushed while a visible window is on the requester's chat or on that request's Inbox pane", async () => {
    const dev = await h.seedAgent({ handle: "dev", reportsTo: or.id });
    const url = `http://127.0.0.1:${h.app.agentListener.port}`;
    const token = h.app.agentTokens.mint(dev.id).token;
    const ask = async () => {
      const r = await callTool(url, token, "request_form", {
        title: "Region",
        reason: "For deploys.",
        fields: [{ name: "region", label: "Region", type: "text" }],
      });
      expect(r.isError).not.toBe(true);
      await h.app.push.idle();
    };
    const forms = () => sender.sent.filter((s) => s.payload.key.startsWith("form:"));
    await ask(); // not subscribed yet: the next run finds it new
    const [item] = (await unreadItems()).filter((i) => i.notice === "form_requested");
    await subscribe(or.id, EP); // no baseline
    h.app.presence.set(or.id, "tab-1", true, { kind: "inbox", item: item?.id as string });
    await h.app.push.run(or.id);
    expect(forms()).toEqual([]);
    h.app.presence.set(or.id, "tab-1", true, await onChat("dev"));
    await ask();
    expect(forms()).toEqual([]);
    // Another item's pane, or another page of the requester, shows neither.
    h.app.presence.set(or.id, "tab-1", true, { kind: "inbox", item: item?.id as string });
    await ask();
    h.app.presence.set(or.id, "tab-1", true, await onAgent("dev"));
    await ask();
    expect(forms().map((s) => s.payload.body)).toEqual(["3 requests", "4 requests"]);
  });

  test("a Chief of Staff's form request pushes its owner under its display name", async () => {
    await subscribe(or.id, EP);
    const chief = await h.seedAgent({ handle: "or-chief", reportsTo: or.id });
    await h.db
      .update(schema.agents)
      .set({ chiefOfStaff: true, displayName: "My Chief" })
      .where(eq(schema.agents.id, chief.id));
    const url = `http://127.0.0.1:${h.app.agentListener.port}`;
    const token = h.app.agentTokens.mint(chief.id).token;
    const r = await callTool(url, token, "request_form", {
      title: "Region",
      reason: "For deploys.",
      fields: [{ name: "region", label: "Region", type: "text" }],
    });
    expect(r.isError).not.toBe(true);
    await h.app.push.idle();
    const sent = sender.sent.filter((s) => s.payload.key.startsWith("form:"));
    expect(sent.map((s) => [s.payload.title, s.payload.body])).toEqual([
      ["My Chief", "Needs your input"],
    ]);
  });

  test("each device gets the credential date in its own time zone", async () => {
    await h.db.insert(schema.credentials).values({
      id: "c-work",
      name: "work",
      harness: "claude",
      kind: "oauth_token",
      valueEnc: Buffer.from([0]),
      expiresAt: new Date("2099-03-01T01:00:00Z"),
    });
    await subscribe(or.id, "https://push.example.com/nz", "Pacific/Auckland");
    await subscribe(or.id, "https://push.example.com/la", "America/Los_Angeles");
    await h.app.inbox.createHumanMessage({
      kind: "system",
      notice: "credential_expiring",
      subjectCredentialId: "c-work",
      to: "all",
      body: "work expires soon.",
      urgent: false,
      inboxKind: "credential",
    });
    h.app.bus.publishToUser(or.id, { type: "inbox_changed" });
    await h.app.push.idle();
    const bodyAt = (ep: string) => sender.sent.find((s) => s.target.endpoint === ep)?.payload.body;
    expect(bodyAt("https://push.example.com/nz")).toBe("Expires Mar 1");
    expect(bodyAt("https://push.example.com/la")).toBe("Expires Feb 28");
  });
});

describe("what a visible window is showing (Slack model)", () => {
  const keys = () => sender.sent.map((s) => s.payload.key.split(":")[0]);

  test("a chat message is not pushed while a visible window is on that chat, and does not push later", async () => {
    await subscribe(or.id, EP);
    h.app.presence.set(or.id, "tab-1", true, await onChat("ada"));
    await say("seen on screen");
    expect(sender.sent).toEqual([]);
    h.app.presence.set(or.id, "tab-1", false, await onChat("ada"));
    h.app.bus.publishToUser(or.id, { type: "inbox_changed" });
    await h.app.push.idle();
    expect(sender.sent).toEqual([]);
  });

  test("a message from another agent pushes while a visible window is on Ada's chat", async () => {
    await subscribe(or.id, EP);
    h.app.presence.set(or.id, "tab-1", true, await onChat("ada"));
    await say("from bob", "or", "bob");
    expect(sender.sent.map((s) => s.payload.url)).toEqual([
      expect.stringMatching(new RegExp(`^/agents/${await h.refOf("bob")}/chat`)),
    ]);
  });

  test("a window on the Inbox or another page, on the agent's session, or hidden on the chat suppresses nothing", async () => {
    await subscribe(or.id, EP);
    h.app.presence.set(or.id, "inbox", true, null);
    h.app.presence.set(or.id, "session", true, await onAgent("ada"));
    h.app.presence.set(or.id, "hidden", false, await onChat("ada"));
    await say("one");
    expect(sender.sent).toHaveLength(1);
  });

  test("what was suppressed pushes once a new message arrives after the window moves away", async () => {
    await subscribe(or.id, EP);
    h.app.presence.set(or.id, "tab-1", true, await onChat("ada"));
    await say("one");
    h.app.presence.set(or.id, "tab-1", true, null);
    await say("two");
    expect(sender.sent.map((s) => s.payload.body)).toEqual([`${iso("two")} (+1 more)`]);
  });

  test("a match in one window suppresses the burst for every device of the user", async () => {
    await subscribe(or.id, "https://push.example.com/phone");
    await subscribe(or.id, "https://push.example.com/laptop");
    h.app.presence.set(or.id, "tab-1", true, null);
    h.app.presence.set(or.id, "tab-2", true, await onChat("ada"));
    await say("on screen");
    expect(sender.sent).toEqual([]);
    await say("from bob", "or", "bob");
    expect(sender.sent.map((s) => s.target.endpoint).sort()).toEqual([
      "https://push.example.com/laptop",
      "https://push.example.com/phone",
    ]);
  });

  test("a task mention is suppressed only while a visible window is on that task", async () => {
    await subscribe(or.id, EP);
    h.app.presence.set(or.id, "tab-1", true, onTask("T-1"));
    await mention("on screen");
    expect(sender.sent).toEqual([]);
    h.app.presence.set(or.id, "tab-1", true, onTask("T-2"));
    await mention("elsewhere");
    expect(keys()).toEqual(["task"]);
    expect(sender.sent[0]?.payload.body).toBe(`${iso("elsewhere")} (+1 more)`);
  });

  test("an agent error is suppressed while a visible window is on any of that agent's pages, chat included", async () => {
    await subscribe(or.id, EP);
    h.app.presence.set(or.id, "tab-1", true, await onAgent("ada"));
    await errored("ada");
    h.app.presence.set(or.id, "tab-1", true, await onChat("ada"));
    await errored("ada");
    expect(sender.sent).toEqual([]);
    h.app.presence.set(or.id, "tab-1", true, await onChat("bob"));
    await errored("ada");
    expect(keys()).toEqual(["error"]);
  });

  test("in one run, the burst a window shows is suppressed and the others are sent", async () => {
    await say("from ada"); // not subscribed yet: no run sends anything
    await say("from bob", "or", "bob");
    await subscribe(or.id, EP); // no baseline: both chats are new to the next run
    h.app.presence.set(or.id, "tab-1", true, await onChat("ada"));
    await h.app.push.run(or.id);
    expect(sender.sent.map((s) => s.payload.key)).toEqual([`chat:${await h.refOf("bob")}`]);
    h.app.presence.set(or.id, "tab-1", true, null);
    await h.app.push.run(or.id); // Ada's was suppressed, so it counts as seen
    expect(sender.sent).toHaveLength(1);
  });

  test("a burst shown on no page (a credential) pushes even while a window is visible", async () => {
    await h.db.insert(schema.credentials).values({
      id: "c-work",
      name: "work",
      harness: "claude",
      kind: "oauth_token",
      valueEnc: Buffer.from([0]),
      expiresAt: new Date("2099-03-01T01:00:00Z"),
    });
    await subscribe(or.id, EP);
    h.app.presence.set(or.id, "tab-1", true, onTask("T-1"));
    await h.app.inbox.createHumanMessage({
      kind: "system",
      notice: "credential_expiring",
      subjectCredentialId: "c-work",
      to: "all",
      body: "work expires soon.",
      urgent: false,
      inboxKind: "credential",
    });
    h.app.bus.publishToUser(or.id, { type: "inbox_changed" });
    await h.app.push.idle();
    expect(keys()).toEqual(["credential"]);
  });
});

describe("delivery outcomes", () => {
  test.each([404, 410])("a %i from the push service removes the subscription", async (status) => {
    await subscribe(or.id, EP);
    sender.status = () => status;
    await say("gone");
    expect(sender.sent).toHaveLength(1);
    expect(await subs()).toEqual([]);
  });

  test("a 500 keeps it and the next message is tried again", async () => {
    await subscribe(or.id, EP);
    sender.status = () => 500;
    await say("one");
    expect(await subs()).toHaveLength(1);
    sender.status = () => 201;
    await say("two");
    expect(sender.sent).toHaveLength(2);
  });

  test("a throw or a failure is logged with the endpoint host only", async () => {
    const lines: string[] = [];
    const logged = await makeTestApp({
      pushSender: {
        send: async () => {
          throw new Error("network down");
        },
      },
      logStream: { write: (s: string) => void lines.push(s) },
      logLevel: "warn",
    });
    try {
      const adaId =
        (await logged.seedAgent({ handle: "ada" })) && (await agentRowOf(logged.app, "ada"))?.id;
      const me = await signUp(logged.app, { handle: "or" });
      const [session] = await logged.db.select().from(schema.sessions);
      await logged.db.insert(schema.pushSubscriptions).values({
        id: "s1",
        userId: me.user.id,
        sessionId: session?.id as string,
        endpoint: EP,
        p256dh: "p256dh-key",
        auth: "auth-key",
      });
      await logged.app.router.send({ agentId: adaId as string }, ["@or"], "x", false);
      await logged.app.push.idle();
      const out = lines.join("");
      expect(out).toContain("push.example.com");
      expect(out).not.toContain("aaa-secret");
      expect(out).not.toContain("auth-key");
      expect(out).not.toContain("p256dh-key");
    } finally {
      await logged.close();
    }
  });

  test("a successful push sets last notified; a suppressed one does not", async () => {
    await subscribe(or.id, EP);
    h.app.presence.set(or.id, "tab-1", true, await onChat("ada"));
    await say("on screen");
    expect((await subs())[0]?.lastNotifiedAt).toBeNull();
    h.app.presence.set(or.id, "tab-1", false, await onChat("ada"));
    await say("off screen");
    expect((await subs())[0]?.lastNotifiedAt).toBeInstanceOf(Date);
  });
});

describe("who gets what", () => {
  test("signing out deletes that device's subscription, and the next message isn't sent to it", async () => {
    await subscribe(or.id, EP);
    const r = await h.app.inject({
      method: "POST",
      url: "/api/auth/sign-out",
      headers: { cookie: or.cookie, origin: "http://localhost:3000" },
    });
    expect(r.statusCode).toBe(200);
    expect(await subs()).toEqual([]);
    await say("hello?");
    expect(sender.sent).toEqual([]);
  });

  test("an expired session's subscription is skipped", async () => {
    const sessionId = await subscribe(or.id, EP);
    await h.db
      .update(schema.sessions)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.sessions.id, sessionId));
    await say("anyone?");
    expect(sender.sent).toEqual([]);
  });

  test("another user's messages never reach this user's subscription", async () => {
    const sam = await signUp(h.app, { handle: "sam" });
    await subscribe(sam.user.id, "https://push.example.com/sam");
    await say("for or only");
    expect(sender.sent).toEqual([]);
    await say("for sam", "sam");
    expect(sender.sent.map((s) => s.target.endpoint)).toEqual(["https://push.example.com/sam"]);
    expect(JSON.stringify(sender.sent)).not.toContain("for or only");
  });
});

/** A device of the user: its own login session and subscription, its worker dismiss-capable by default. Returns the session id. */
async function device(userId: string, endpoint: string, dismissable = true) {
  const sessionId = `sess-${++seq}`;
  await h.db.insert(schema.sessions).values({
    id: sessionId,
    token: `token-${seq}`,
    userId,
    expiresAt: new Date(Date.now() + 365 * 86_400_000),
    updatedAt: new Date(),
  });
  await h.db.insert(schema.pushSubscriptions).values({
    id: `sub-${seq}`,
    userId,
    sessionId,
    endpoint,
    p256dh: "p256dh-key",
    auth: "auth-key",
    dismissable,
  });
  return sessionId;
}
const PHONE = "https://fcm.googleapis.com/fcm/send/phone";
const LAPTOP = "https://updates.push.services.mozilla.com/wpush/v2/laptop";
const IPHONE = "https://web.push.apple.com/QIPHONE";
const readChat = async (handle = "ada") => {
  await h.app.inject({
    method: "POST",
    url: `/api/inbox/read-from/${await h.refOf(handle)}`,
    headers: { cookie: or.cookie },
    payload: { upTo: new Date().toISOString() },
  });
  await h.app.push.idle();
};
/** Runs `fn` with the clock moved `ms` ahead. */
async function later(ms: number, fn: () => Promise<unknown>) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + ms);
  try {
    await fn();
  } finally {
    vi.useRealTimers();
  }
}
/** Tags of the deliveries still waiting for a dismiss. */
const undismissed = async () =>
  (
    await h.db
      .select({ tag: schema.pushDeliveries.tag })
      .from(schema.pushDeliveries)
      .where(isNull(schema.pushDeliveries.dismissedAt))
  ).map((r) => r.tag);
const dismissesTo = (endpoint: string) =>
  sender.dismissed.filter((d) => d.target.endpoint === endpoint);

describe("dismissing on other devices", () => {
  test("a chat read on the laptop dismisses its notification on the phone, quietly and by tag", async () => {
    await device(or.id, PHONE);
    const laptop = await device(or.id, LAPTOP);
    await say("hi");
    const shown = sender.sent.find((s) => s.target.endpoint === PHONE)?.payload;
    h.app.presence.set(or.id, "laptop-tab", true, await onChat("ada"), laptop);
    await readChat();
    expect(sender.dismissed).toEqual([]); // batched: nothing until the flush
    await h.app.push.flushDismisses(or.id);
    expect(dismissesTo(LAPTOP)).toEqual([]); // the visible device tidies itself
    expect(dismissesTo(PHONE)).toHaveLength(1);
    const d = dismissesTo(PHONE)[0];
    expect(d?.payload).toEqual({
      type: "dismiss",
      tags: [[shown?.tag, shown?.newestId]],
      unread: 0,
    });
    expect(d?.options).toEqual({ urgency: "high", topic: "dismiss" });
  });

  test("a read is dismissed after the batching delay, once for several reads", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await device(or.id, PHONE);
      await say("one");
      await say("two", "or", "bob");
      await readChat("ada");
      await readChat("bob");
      expect(sender.dismissed).toEqual([]);
      await vi.advanceTimersByTimeAsync(DISMISS_DELAY_MS);
      await h.app.push.idle();
      expect(sender.dismissed).toHaveLength(1);
      expect(sender.dismissed[0]?.payload.tags).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  test("Apple endpoints never get a dismiss", async () => {
    await device(or.id, IPHONE);
    await say("hi");
    expect(sender.sent).toHaveLength(1);
    await readChat();
    await h.app.push.flushDismisses(or.id);
    expect(sender.dismissed).toEqual([]);
  });

  test("a device that was never shown the burst gets no dismiss", async () => {
    await say("before the phone subscribed");
    await device(or.id, PHONE);
    await h.app.push.baseline(or.id);
    await readChat();
    await h.app.push.flushDismisses(or.id);
    expect(sender.dismissed).toEqual([]);
  });

  test("a resolved or read item burst is dismissed too", async () => {
    await device(or.id, PHONE);
    await mention("look");
    const [item] = await unreadItems();
    await h.app.inject({
      method: "POST",
      url: `/api/inbox/${item?.id}/read`,
      headers: { cookie: or.cookie },
    });
    await h.app.push.idle();
    await h.app.push.flushDismisses(or.id);
    expect(dismissesTo(PHONE)[0]?.payload.tags.map(([t]) => t)).toEqual([
      sender.sent[0]?.payload.tag,
    ]);
  });

  test("a later dismiss carries the tags already dismissed, so a replaced one loses nothing", async () => {
    await device(or.id, PHONE);
    await say("one");
    await readChat("ada");
    await h.app.push.flushDismisses(or.id);
    await say("two", "or", "bob");
    await readChat("bob");
    await h.app.push.flushDismisses(or.id);
    const [first, second] = dismissesTo(PHONE);
    expect(first?.payload.tags).toHaveLength(1);
    expect(second?.payload.tags).toHaveLength(2);
    expect(second?.payload.tags).toContainEqual(first?.payload.tags[0]);
  });

  test("the carried tag set stays under 3 KB, newest first, oldest dropped", async () => {
    await device(or.id, PHONE);
    const [sub] = await h.db
      .select()
      .from(schema.pushSubscriptions)
      .where(eq(schema.pushSubscriptions.endpoint, PHONE));
    const now = Date.now();
    await h.db.insert(schema.pushDeliveries).values(
      Array.from({ length: 80 }, (_, i) => ({
        subscriptionId: sub?.id as string,
        tag: `chat:${"r".repeat(40)}:${String(i).padStart(36, "0")}`,
        key: `chat:old-${i}`,
        newestId: "n".repeat(36),
        sentAt: new Date(now - 3_600_000),
        dismissedAt: new Date(now - 3_600_000 + i * 1000),
      })),
    );
    await say("hi");
    await readChat();
    await h.app.push.flushDismisses(or.id);
    const tags = dismissesTo(PHONE)[0]?.payload.tags ?? [];
    expect(JSON.stringify(dismissesTo(PHONE)[0]?.payload).length).toBeLessThanOrEqual(3072);
    expect(tags.length).toBeGreaterThan(5);
    expect(tags[0]?.[0]).toBe(sender.sent[0]?.payload.tag); // the new one first
    expect(tags[1]?.[0]).toMatch(/0079$/); // then the newest carried ones
  });

  test("a device gets a dismiss for every reading session, with no daily cap", async () => {
    await device(or.id, PHONE);
    for (let i = 0; i < 8; i++) {
      await say(`m${i}`);
      await readChat();
      await h.app.push.flushDismisses(or.id);
    }
    expect(dismissesTo(PHONE)).toHaveLength(8);
  });

  test("a 410 on a dismiss removes the subscription", async () => {
    await device(or.id, PHONE);
    await say("hi");
    await readChat();
    sender.status = () => 410;
    await h.app.push.flushDismisses(or.id);
    expect(await subs()).toEqual([]);
  });

  test("dismissed deliveries older than the push TTL are pruned, and so are bursts gone for 7 days", async () => {
    await device(or.id, PHONE);
    await say("hi");
    await readChat();
    await h.app.push.flushDismisses(or.id);
    expect(await h.db.select().from(schema.pushDeliveries)).toHaveLength(1);
    await later(8 * 86_400_000, () => say("a week later", "or", "bob"));
    expect(await h.db.select().from(schema.pushDeliveries)).toHaveLength(1); // only bob's, live
    const keys = (await h.db.select().from(schema.pushBursts)).map((b) => b.key);
    expect(keys).toEqual([`chat:${await h.refOf("bob")}`]);
  });

  test("a device whose worker has not said it handles a dismiss gets none (an older worker would show it)", async () => {
    await device(or.id, PHONE, false);
    await say("hi");
    await readChat();
    await h.app.push.flushDismisses(or.id);
    expect(sender.dismissed).toEqual([]);
  });

  test("due tags past the 3 KB payload stay due and go in the next flush", async () => {
    await device(or.id, PHONE);
    const [sub] = await h.db
      .select()
      .from(schema.pushSubscriptions)
      .where(eq(schema.pushSubscriptions.endpoint, PHONE));
    await h.db.insert(schema.pushDeliveries).values(
      Array.from({ length: 80 }, (_, i) => ({
        subscriptionId: sub?.id as string,
        tag: `chat:${"r".repeat(40)}:${String(i).padStart(36, "0")}`,
        key: `chat:gone-${i}`, // no burst row: gone
        newestId: "n".repeat(36),
        sentAt: new Date(Date.now() - 3_600_000),
      })),
    );
    await h.app.push.flushDismisses(or.id);
    const first = new Set(dismissesTo(PHONE)[0]?.payload.tags.map(([t]) => t));
    expect(first.size).toBeLessThan(80);
    expect((await undismissed()).every((t) => !first.has(t))).toBe(true);
    expect(await undismissed()).toHaveLength(80 - first.size);
    for (let i = 0; i < 5 && (await undismissed()).length > 0; i++)
      await h.app.push.flushDismisses(or.id);
    expect(await undismissed()).toEqual([]);
    const sentTags = new Set(dismissesTo(PHONE).flatMap((d) => d.payload.tags.map(([t]) => t)));
    expect(sentTags.size).toBe(80);
  });

  test("a refused or failed dismiss leaves its notification due, and the next flush sends it", async () => {
    await device(or.id, PHONE);
    await say("hi");
    const tag = sender.sent[0]?.payload.tag;
    await readChat();
    sender.status = () => 500;
    await h.app.push.flushDismisses(or.id);
    expect(sender.dismissed).toHaveLength(1);
    expect(await undismissed()).toEqual([tag]);
    sender.status = () => 201;
    await h.app.push.flushDismisses(or.id);
    expect(dismissesTo(PHONE)[1]?.payload.tags.map(([t]) => t)).toEqual([tag]);
    expect(await undismissed()).toEqual([]);
  });

  test("a device in use is skipped for good: it closes its own notifications", async () => {
    const laptop = await device(or.id, LAPTOP);
    await say("hi");
    h.app.presence.set(or.id, "laptop-tab", true, await onChat("bob"), laptop);
    await readChat();
    await h.app.push.flushDismisses(or.id);
    expect(sender.dismissed).toEqual([]);
    expect(await undismissed()).toEqual([]);
    h.app.presence.set(or.id, "laptop-tab", false, await onChat("bob"), laptop);
    await h.app.push.flushDismisses(or.id);
    expect(sender.dismissed).toEqual([]);
  });

  test("stopping cancels a waiting dismiss; starting again arms what is still due", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await device(or.id, PHONE);
      await say("hi");
      await readChat();
      await h.app.push.stop();
      await vi.advanceTimersByTimeAsync(DISMISS_DELAY_MS);
      expect(sender.dismissed).toEqual([]);
      h.app.push.start();
      await h.app.push.idle();
      await vi.advanceTimersByTimeAsync(DISMISS_DELAY_MS);
      await h.app.push.idle();
      expect(dismissesTo(PHONE)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a burst back after an Undo is not carried in later dismisses, and its re-push is dismissable again", async () => {
    await device(or.id, PHONE);
    await say("one");
    const tag = sender.sent[0]?.payload.tag;
    const r = await h.app.inject({
      method: "POST",
      url: "/api/inbox/read-all",
      headers: { cookie: or.cookie },
      payload: { upTo: new Date().toISOString() },
    });
    await h.app.push.idle();
    await h.app.push.flushDismisses(or.id);
    expect(dismissesTo(PHONE)[0]?.payload.tags.map(([t]) => t)).toEqual([tag]);
    await h.app.inject({
      method: "POST",
      url: "/api/inbox/read-all/undo",
      headers: { cookie: or.cookie },
      payload: { readAt: (r.json() as { readAt: string }).readAt },
    });
    await h.app.push.idle();
    await say("two", "or", "bob");
    await readChat("bob");
    await h.app.push.flushDismisses(or.id);
    expect(dismissesTo(PHONE)[1]?.payload.tags.map(([t]) => t)).not.toContain(tag); // ada's is live again
    await say("three"); // ada's burst grows: the same tag, a new newest id
    expect(sender.sent.at(-1)?.payload.tag).toBe(tag);
    const newest = sender.sent.at(-1)?.payload.newestId;
    await readChat("ada");
    await h.app.push.flushDismisses(or.id);
    expect(dismissesTo(PHONE)[2]?.payload.tags[0]).toEqual([tag, newest]);
  });
});

describe("a device that closed its own notification", () => {
  /** The device the user's cookie session subscribed, its worker dismiss-capable. */
  async function thisDevice(endpoint: string) {
    await subscribe(or.id, endpoint);
    await h.db
      .update(schema.pushSubscriptions)
      .set({ dismissable: true })
      .where(eq(schema.pushSubscriptions.endpoint, endpoint));
  }
  const reportClosed = (endpoint: string, tags: [string, string][], cookie = or.cookie) =>
    h.app.inject({
      method: "POST",
      url: "/api/push/closed",
      headers: { cookie },
      payload: { endpoint, tags },
    });
  const shownOn = (endpoint: string) => {
    const p = sender.sent.filter((s) => s.target.endpoint === endpoint).at(-1)?.payload;
    return [p?.tag, p?.newestId] as [string, string];
  };

  test("a notification tapped on the phone gets no dismiss there, and the laptop that was shown it still gets one", async () => {
    await thisDevice(PHONE);
    await device(or.id, LAPTOP);
    await say("hi");
    const shown = shownOn(PHONE);
    // The tap: the worker reports the close, and marks the chat read with the phone's session.
    expect((await reportClosed(PHONE, [shown])).statusCode).toBe(204);
    await readChat();
    await h.app.push.flushDismisses(or.id);
    expect(dismissesTo(PHONE)).toEqual([]);
    expect(dismissesTo(LAPTOP).map((d) => d.payload.tags)).toEqual([[shown]]);
    expect(await undismissed()).toEqual([]);
  });

  test("a notification swiped away while still unread gets no dismiss when it is read later; a new push to it does", async () => {
    await thisDevice(PHONE);
    await say("one");
    await reportClosed(PHONE, [shownOn(PHONE)]);
    await readChat();
    await h.app.push.flushDismisses(or.id);
    expect(sender.dismissed).toEqual([]);
    await say("two");
    const again = shownOn(PHONE);
    await readChat();
    await h.app.push.flushDismisses(or.id);
    expect(dismissesTo(PHONE)[0]?.payload.tags[0]).toEqual(again);
  });

  test("a close reported for an older state of a tag leaves the newer notification due", async () => {
    await thisDevice(PHONE);
    await say("one");
    const older = shownOn(PHONE);
    await say("two"); // the same tag, a newer newest id: the shown notification was replaced
    expect(shownOn(PHONE)[0]).toBe(older[0]);
    await reportClosed(PHONE, [older]);
    await readChat();
    await h.app.push.flushDismisses(or.id);
    expect(dismissesTo(PHONE)[0]?.payload.tags[0]).toEqual(shownOn(PHONE));
  });

  test("a close reported for another user's device changes nothing, with the same answer", async () => {
    await thisDevice(PHONE);
    await say("hi");
    const sam = await signUp(h.app, { handle: "sam" });
    expect((await reportClosed(PHONE, [shownOn(PHONE)], sam.cookie)).statusCode).toBe(204);
    await readChat();
    await h.app.push.flushDismisses(or.id);
    expect(dismissesTo(PHONE)).toHaveLength(1);
  });

  test.each([
    ["no tags", { endpoint: PHONE, tags: [] }],
    ["an empty tag", { endpoint: PHONE, tags: [["", "n"]] }],
    ["no endpoint", { tags: [["t", "n"]] }],
  ])("a report with %s is a 400", async (_n, payload) => {
    const r = await h.app.inject({
      method: "POST",
      url: "/api/push/closed",
      headers: { cookie: or.cookie },
      payload,
    });
    expect(r.statusCode).toBe(400);
  });
});

describe("mark all read, then Undo", () => {
  test("the returning bursts never push again, whether or not they were pushed before", async () => {
    await say("pushed before");
    await device(or.id, PHONE);
    await h.app.push.baseline(or.id); // bob's chat below is pushed; ada's was only baselined
    await say("pushed", "or", "bob");
    expect(sender.sent).toHaveLength(1);
    const r = await h.app.inject({
      method: "POST",
      url: "/api/inbox/read-all",
      headers: { cookie: or.cookie },
      payload: { upTo: new Date().toISOString() },
    });
    await h.app.push.idle();
    const { readAt } = r.json() as { readAt: string };
    await h.app.inject({
      method: "POST",
      url: "/api/inbox/read-all/undo",
      headers: { cookie: or.cookie },
      payload: { readAt },
    });
    await h.app.push.idle();
    expect(await chatOf()).toHaveLength(2);
    expect(sender.sent).toHaveLength(1);
    await h.app.push.flushDismisses(or.id); // undone before the flush: nothing to dismiss
    expect(sender.dismissed).toEqual([]);
  });
});

describe("vis §7: a push about a Chief of Staff", () => {
  test("its owner's title reads the default display name when it was never renamed", async () => {
    const zed = await signUp(h.app, { handle: "zed", name: "Zed Owner" });
    const chief = await h.seedAgent({ handle: "zed-chief-of-staff", reportsTo: zed.user.id });
    await h.sql`update agents set chief_of_staff = true, display_name = 'Chief of Staff' where id = ${chief.id}`;
    await h.app.tasks.create(orActor(), { title: "Plan", assignee: "ada" });
    const actor: Actor = {
      kind: "agent",
      id: chief.id,
      ref: chief.ref,
      handle: "zed-chief-of-staff",
      actsFor: zed.user.id,
    };
    await subscribe(zed.user.id, EP);
    await h.app.tasks.comment(actor, "T-1", "@zed ping");
    await h.app.push.idle();
    expect(sender.sent.at(-1)?.payload?.title).toBe("Chief of Staff on T-1");
  });

  test.each([
    ["its owner", true],
    ["another human", false],
  ] as const)("%s sees its handle in the title and body: %s", async (_who, owner) => {
    const zed = await signUp(h.app, { handle: "zed", name: "Zed Owner" });
    const chief = await h.seedAgent({ handle: "zed-chief-of-staff", reportsTo: zed.user.id });
    await h.sql`update agents set chief_of_staff = true, display_name = 'Private Aide' where id = ${chief.id}`;
    const reader = owner ? { id: zed.user.id, handle: "zed" } : { id: or.id, handle: "or" };
    await h.app.tasks.create(orActor(), { title: "Plan", assignee: "ada" });
    const actor: Actor = {
      kind: "agent",
      id: chief.id,
      ref: chief.ref,
      handle: "zed-chief-of-staff",
      actsFor: zed.user.id,
    };
    await subscribe(reader.id, EP);
    await h.app.tasks.comment(actor, "T-1", `@${reader.handle} and <@${chief.ref}> once more`);
    await h.app.push.idle();
    const payload = sender.sent.at(-1)?.payload;
    const json = JSON.stringify(sender.sent.map((s) => s.payload));
    if (owner) {
      // Ruled (vis §7, design §10.5): its owner's title reads its display name, not the handle.
      expect(payload?.title).toBe("Private Aide on T-1");
      expect(payload?.body).toContain("@zed-chief-of-staff");
    } else {
      expect(payload?.title).toBe("Zed's Chief of Staff on T-1");
      expect(payload?.body).toContain("and Zed's Chief of Staff once more");
      expect(json).not.toContain("zed-chief-of-staff");
      expect(json).not.toContain("Private Aide");
      expect(json).not.toContain(chief.ref);
      expect(json).not.toContain("unknown");
    }
  });

  test("another human's push for its agent_errored reads the owner label, never an object", async () => {
    const zed = await signUp(h.app, { handle: "zed", name: "Zed Owner" });
    const chief = await h.seedAgent({ handle: "zed-chief-of-staff", reportsTo: zed.user.id });
    await h.sql`update agents set chief_of_staff = true, display_name = 'Private Aide' where id = ${chief.id}`;
    await subscribe(or.id, EP);
    await h.app.inbox.createHumanMessage({
      kind: "system",
      notice: "agent_errored",
      subjectAgentId: chief.id,
      fromAgentId: null,
      to: "all",
      body: "it broke",
      urgent: false,
    });
    h.app.bus.publishToUser(or.id, { type: "inbox_changed" });
    await h.app.push.idle();
    const json = JSON.stringify(sender.sent.map((s) => s.payload));
    expect(sender.sent.at(-1)?.payload?.title).toBe("Zed's Chief of Staff");
    expect(json).not.toContain("[object Object]");
    expect(json).not.toContain("zed-chief-of-staff");
    expect(json).not.toContain("Private Aide");
  });
});

describe("the team name and the unread count", () => {
  test("a custom team name leads the push title", async () => {
    await h.app.teamSettings.update({ name: "mindmount" }, or.id, A_HUMAN);
    await subscribe(or.id, EP);
    await say("hi");
    expect(sender.sent[0]?.payload).toMatchObject({
      title: "mindmount · Test agent",
      team: "mindmount",
    });
  });

  test("the default team name adds no prefix", async () => {
    await subscribe(or.id, EP);
    await say("hi");
    expect(sender.sent[0]?.payload).toMatchObject({ title: "Test agent", team: "" });
  });

  test("every push carries the unread count", async () => {
    await device(or.id, PHONE);
    await say("one");
    await say("two", "or", "bob");
    expect(sender.sent.map((s) => s.payload.unread)).toEqual([1, 2]);
    await readChat("ada");
    await h.app.push.flushDismisses(or.id);
    expect(await h.app.inbox.unreadCount(or.id)).toBe(1);
    expect(dismissesTo(PHONE)[0]?.payload.unread).toBe(1);
  });

  test("the payload still parses as the contract says", async () => {
    await h.app.teamSettings.update({ name: "mindmount" }, or.id, A_HUMAN);
    await device(or.id, PHONE);
    await say("one");
    await readChat("ada");
    await h.app.push.flushDismisses(or.id);
    const sent = sender.sent[0]?.payload;
    const dismissed = dismissesTo(PHONE)[0]?.payload;
    expect(pushNotificationPayloadSchema.strict().parse(sent)).toEqual(sent);
    expect(pushDismissPayloadSchema.strict().parse(dismissed)).toEqual(dismissed);
    expect(sent).toMatchObject({ unread: 1, team: "mindmount" });
    expect(dismissed).toMatchObject({ unread: 0 });
  });
});
