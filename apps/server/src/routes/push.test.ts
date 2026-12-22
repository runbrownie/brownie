import { schema } from "@brownie/db";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ev, FakeDriver } from "../agents/testing/fake-driver.ts";
import { FakePushSender } from "../push/sender.ts";
import { vapidKeys } from "../push/vapid.ts";
import { agentRowOf, makeTestApp, runtimeOf, signUp } from "../test/helpers.ts";
import { A_HUMAN } from "../test/principals.ts";

let h: Awaited<ReturnType<typeof makeTestApp>>;
let sender: FakePushSender;
let driver: FakeDriver;
let or: { cookie: string; id: string; email: string };
let agentToken: string;

const EP = "https://push.example.com/send/aaa-secret";
const body = (over: object = {}) => ({
  endpoint: EP,
  keys: { p256dh: "p256dh-key", auth: "auth-key" },
  deviceName: "Pixel",
  timeZone: "Europe/Paris",
  ...over,
});

beforeEach(async () => {
  sender = new FakePushSender();
  driver = new FakeDriver();
  h = await makeTestApp({ pushSender: sender, harnesses: { claude: { driver } } });
  await h.seedAgent({ handle: "ada" });
  const me = await signUp(h.app, { handle: "or" });
  or = { cookie: me.cookie, id: me.user.id, email: me.input.email };
  // A live agent token: the first message starts ada, whose process env carries it.
  await h.app.inject({
    method: "POST",
    url: "/api/messages",
    headers: { cookie: or.cookie },
    payload: { to: [h.seededRef("ada")], body: "hi" },
  });
  driver.last.emit(...ev.fullTurn("sess-a"));
  await (await runtimeOf(h.app, "ada"))?.settled();
  agentToken = driver.last.spec.env.BROWNIE_AGENT_TOKEN as string;
});
afterEach(() => {
  vi.restoreAllMocks();
  return h.close();
});

const call = (
  method: "GET" | "POST" | "DELETE",
  url: string,
  payload?: object,
  cookie: string | null = or.cookie,
) =>
  h.app.inject({
    method,
    url,
    ...(cookie ? { headers: { cookie } } : {}),
    ...(payload ? { payload } : {}),
  });
const subscribe = (over: object = {}, cookie = or.cookie) =>
  call("POST", "/api/push/subscriptions", body(over), cookie);
const rows = () => h.db.select().from(schema.pushSubscriptions);
/** Ada sends the user a chat message. */
const say = async (text: string) => {
  const ada = await agentRowOf(h.app, "ada");
  await h.app.router.send({ agentId: ada?.id as string }, ["@or"], text, false);
  await h.app.push.idle();
};

test.each([
  ["GET", "/api/push/key"],
  ["POST", "/api/push/subscriptions"],
  ["GET", "/api/push/subscriptions"],
  ["DELETE", "/api/push/subscriptions/x"],
  ["POST", "/api/push/test"],
  ["POST", "/api/push/dismissable"],
  ["POST", "/api/push/closed"],
] as const)(
  "every push route answers 401 without a session and to an agent token: %s %s",
  async (method, url) => {
    const anon = await h.app.inject({ method, url, payload: method === "GET" ? undefined : {} });
    expect(anon.statusCode).toBe(401);
    const agent = await h.app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${agentToken}` },
      payload: method === "GET" ? undefined : {},
    });
    expect(agent.statusCode).toBe(401);
  },
);

test.each([
  ["an http endpoint", { endpoint: "http://push.example.com/x" }, "endpoint"],
  ["a missing key", { keys: { p256dh: "k" } }, "keys"],
  ["a time zone Mars/Base", { timeZone: "Mars/Base" }, "timeZone"],
  ["an 81-character name", { deviceName: "x".repeat(81) }, "deviceName"],
])("%s is a 400 with a field error", async (_n, over, field) => {
  const r = await subscribe(over);
  expect(r.statusCode).toBe(400);
  expect(r.json().error.fields).toHaveProperty(field);
  expect(await rows()).toEqual([]);
});

test("subscribing lists the device; subscribing the same endpoint again updates it instead of adding one", async () => {
  const first = await subscribe();
  expect(first.statusCode).toBe(201);
  expect(first.json()).toEqual({
    id: expect.any(String),
    endpoint: EP,
    deviceName: "Pixel",
    lastNotifiedAt: null,
  });
  const again = await subscribe({ deviceName: "Pixel 9" });
  expect(again.statusCode).toBe(201);
  expect(again.json().id).toBe(first.json().id);
  const list = await call("GET", "/api/push/subscriptions");
  expect(list.statusCode).toBe(200);
  expect(list.json().devices).toEqual([
    { id: first.json().id, endpoint: EP, deviceName: "Pixel 9", lastNotifiedAt: null },
  ]);
});

test("the list is the caller's devices, newest first, with last notified as an ISO string", async () => {
  await subscribe({ endpoint: "https://push.example.com/one", deviceName: "one" });
  await subscribe({ endpoint: "https://push.example.com/two", deviceName: "two" });
  const sam = await signUp(h.app, { handle: "sam" });
  await subscribe({ endpoint: "https://push.example.com/sam" }, sam.cookie);
  const stamp = new Date("2026-01-02T03:04:05.000Z");
  await h.db
    .update(schema.pushSubscriptions)
    .set({ lastNotifiedAt: stamp })
    .where(eq(schema.pushSubscriptions.deviceName, "one"));
  const { devices } = (await call("GET", "/api/push/subscriptions")).json();
  expect(devices.map((d: { deviceName: string }) => d.deviceName)).toEqual(["two", "one"]);
  expect(devices[1].lastNotifiedAt).toBe(stamp.toISOString());
  expect(devices[0].lastNotifiedAt).toBeNull();
});

test("the list hides a device whose session expired until the browser re-subscribes on the new session", async () => {
  await subscribe();
  await h.db
    .update(schema.sessions)
    .set({ expiresAt: new Date(Date.now() - 60_000) })
    .where(eq(schema.sessions.userId, or.id));
  const signIn = await h.app.inject({
    method: "POST",
    url: "/api/auth/sign-in/email",
    headers: { origin: "http://localhost:3000" },
    payload: { email: or.email, password: "password123" },
  });
  expect(signIn.statusCode).toBe(200);
  const fresh = [signIn.headers["set-cookie"] ?? ""]
    .flat()
    .map((c) => c.split(";")[0])
    .join("; ");
  expect((await call("GET", "/api/push/subscriptions", undefined, fresh)).json().devices).toEqual(
    [],
  );
  await subscribe({}, fresh);
  expect(await rows()).toHaveLength(1);
  const { devices } = (await call("GET", "/api/push/subscriptions", undefined, fresh)).json();
  expect(devices.map((d: { endpoint: string }) => d.endpoint)).toEqual([EP]);
});

test("the same browser subscribing as another user moves the endpoint to them", async () => {
  await subscribe();
  const sam = await signUp(h.app, { handle: "sam" });
  const r = await subscribe({}, sam.cookie);
  expect(r.statusCode).toBe(201);
  const [row] = await rows();
  expect(await rows()).toHaveLength(1);
  expect(row?.userId).toBe(sam.user.id);
  const [samSession] = await h.db
    .select()
    .from(schema.sessions)
    .where(eq(schema.sessions.userId, sam.user.id));
  expect(row?.sessionId).toBe(samSession?.id);
  expect((await call("GET", "/api/push/subscriptions")).json().devices).toEqual([]);
  expect(
    (await call("GET", "/api/push/subscriptions", undefined, sam.cookie)).json().devices,
  ).toHaveLength(1);
});

test("a subscription belongs to the session that made it, not another session of the same user", async () => {
  const signIn = await h.app.inject({
    method: "POST",
    url: "/api/auth/sign-in/email",
    headers: { origin: "http://localhost:3000" },
    payload: { email: or.email, password: "password123" },
  });
  expect(signIn.statusCode).toBe(200);
  const sessions = await h.db
    .select()
    .from(schema.sessions)
    .where(eq(schema.sessions.userId, or.id))
    .orderBy(schema.sessions.createdAt);
  expect(sessions).toHaveLength(2);
  expect((await subscribe()).statusCode).toBe(201);
  const [row] = await rows();
  expect(row?.sessionId).toBe(sessions[0]?.id);
});

test("a user can't remove or test another user's device", async () => {
  const sam = await signUp(h.app, { handle: "sam" });
  const mine = (await subscribe()).json();
  const notFound = { error: { code: "push_subscription_not_found", message: expect.any(String) } };
  const del = await call("DELETE", `/api/push/subscriptions/${mine.id}`, undefined, sam.cookie);
  expect(del.statusCode).toBe(404);
  expect(del.json()).toEqual(notFound);
  const unknown = await call("DELETE", "/api/push/subscriptions/nope");
  expect(unknown.statusCode).toBe(404);
  const test = await call("POST", "/api/push/test", { endpoint: EP }, sam.cookie);
  expect(test.statusCode).toBe(404);
  expect(test.json()).toEqual(notFound);
  expect(sender.sent).toEqual([]);
  expect(await rows()).toHaveLength(1);
});

test("removing a device deletes it and it is no longer pushed to", async () => {
  const { id } = (await subscribe()).json();
  const r = await call("DELETE", `/api/push/subscriptions/${id}`);
  expect(r.statusCode).toBe(204);
  expect(await rows()).toEqual([]);
  await say("anyone?");
  expect(sender.sent).toEqual([]);
});

test("Send a test pushes the test copy even while a window is visible and leaves last notified unchanged", async () => {
  await subscribe();
  h.app.presence.set(or.id, "tab-1", true, null);
  const r = await call("POST", "/api/push/test", { endpoint: EP });
  expect(r.statusCode).toBe(204);
  expect(sender.sent).toEqual([
    {
      target: { endpoint: EP, p256dh: "p256dh-key", auth: "auth-key" },
      payload: {
        title: "Brownie",
        body: "Test notification",
        tag: "test",
        key: "test",
        newestId: "test",
        url: "/inbox",
        itemIds: [],
        unread: 0,
        team: "",
      },
      options: {},
    },
  ]);
  expect((await rows())[0]?.lastNotifiedAt).toBeNull();
});

test("Send a test carries the unread count, and a custom team name leads its title", async () => {
  await subscribe();
  await say("hi");
  await h.app.teamSettings.update({ name: "mindmount" }, or.id, A_HUMAN);
  const r = await call("POST", "/api/push/test", { endpoint: EP });
  expect(r.statusCode).toBe(204);
  expect(sender.sent.at(-1)?.payload).toMatchObject({
    title: "mindmount · Brownie",
    team: "mindmount",
    unread: 1,
  });
});

test.each([404, 410])(
  "a test to a subscription the push service says is gone (%i) removes it and answers 410",
  async (status) => {
    await subscribe();
    sender.status = () => status;
    const r = await call("POST", "/api/push/test", { endpoint: EP });
    expect(r.statusCode).toBe(410);
    expect(r.json().error.code).toBe("push_gone");
    expect(await rows()).toEqual([]);
  },
);

test("a test whose send throws answers 502 push_failed and leaks nothing", async () => {
  await subscribe();
  vi.spyOn(sender, "send").mockRejectedValue(new Error(`connect ECONNREFUSED ${EP} p256dh-key`));
  const r = await call("POST", "/api/push/test", { endpoint: EP });
  expect(r.statusCode).toBe(502);
  expect(r.json().error.code).toBe("push_failed");
  expect(r.body).not.toContain("push.example.com");
  expect(r.body).not.toContain("aaa-secret");
  expect(r.body).not.toContain("p256dh-key");
  expect(await rows()).toHaveLength(1);
});

test("the key route returns the derived public key", async () => {
  const r = await call("GET", "/api/push/key");
  expect(r.statusCode).toBe(200);
  expect(r.json()).toEqual({ publicKey: vapidKeys("t".repeat(40)).publicKey });
});

test("what was unread before subscribing is never pushed to the new device, even if an inbox_changed fires right after", async () => {
  await say("waiting before subscribing");
  // The baseline must be written before the row exists: a change in between must not find a device.
  const rowsWhenBaselined: number[] = [];
  const baseline = h.app.push.baseline.bind(h.app.push);
  vi.spyOn(h.app.push, "baseline").mockImplementation(async (userId) => {
    rowsWhenBaselined.push((await rows()).length);
    await baseline(userId);
  });
  expect((await subscribe()).statusCode).toBe(201);
  expect(rowsWhenBaselined).toEqual([0]);
  h.app.bus.publishToUser(or.id, { type: "inbox_changed" });
  await h.app.push.idle();
  expect(sender.sent).toEqual([]);
  await say("after subscribing");
  expect(sender.sent).toHaveLength(1);
});

test("a service worker marks its own subscription dismissable; another user's endpoint is left alone, with the same answer", async () => {
  await subscribe();
  expect((await rows())[0]?.dismissable).toBe(false);
  const sam = await signUp(h.app, { handle: "sam" });
  const other = await call("POST", "/api/push/dismissable", { endpoint: EP }, sam.cookie);
  expect(other.statusCode).toBe(204);
  expect((await rows())[0]?.dismissable).toBe(false);
  const mine = await call("POST", "/api/push/dismissable", { endpoint: EP });
  expect(mine.statusCode).toBe(204);
  expect((await rows())[0]?.dismissable).toBe(true);
  const again = await subscribe(); // a re-subscribe of the same browser keeps it
  expect(again.statusCode).toBe(201);
  expect((await rows())[0]?.dismissable).toBe(true);
});
