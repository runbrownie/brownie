import type { AddressInfo } from "node:net";
import { schema } from "@brownie/db";
import type { ViewportServerMessage } from "@brownie/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import WebSocket from "ws";
import { LABEL_BROWSER_OF } from "../browser/spec.ts";
import { createFakeCdpBrowser, type FakeCdpBrowser } from "../browser/testing/fake-cdp.ts";
import { fakeForwarderExec } from "../browser/testing/fake-forwarder.ts";
import { testForwarderCert } from "../browser/testing/forwarder-cert.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { FakeDockerClient } from "../runtime/docker/testing/fake-docker.ts";
import { makeTestApp, runtimeOf, signUp, TEST_ORIGIN } from "../test/helpers.ts";
import { UNKNOWN_REF } from "../test/principals.ts";
import { ViewportSessions } from "./sessions.ts";

let t: Awaited<ReturnType<typeof makeTestApp>>;
let base: string;
let or: Awaited<ReturnType<typeof signUp>>;
let ada: Awaited<ReturnType<typeof signUp>>;
const lines: string[] = [];
let seq = 0;
/** The daemon the agents' browser containers live in; each agent's container is its own fake browser. */
const docker = new FakeDockerClient();
const browsers = new Map<string, FakeCdpBrowser>();

beforeAll(async () => {
  t = await makeTestApp({
    logStream: { write: (s) => void lines.push(s) },
    logLevel: "debug",
    docker,
  });
  docker.images.set(t.app.config.browserImage, { id: "sha256:browser", labels: {} });
  // A started browser container publishes its agent's fake browser, which accepts the token Brownie's exec gave it.
  fakeForwarderExec(docker, {
    cert: testForwarderCert(),
    onToken: (c, token) => {
      const b = browsers.get(c.labels[LABEL_BROWSER_OF] ?? "");
      if (b) b.token = token;
    },
  });
  docker.portFor = (c) => browsers.get(c.labels[LABEL_BROWSER_OF] ?? "")?.port;
  or = await signUp(t.app, { handle: "or", name: "Or Levi" });
  ada = await signUp(t.app, { handle: "ada", name: "Ada" });
  await t.app.listen({ port: 0, host: "127.0.0.1" });
  base = `ws://127.0.0.1:${(t.app.server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await t.close();
  for (const b of browsers.values()) await b.close();
});

/** A fresh agent with the Browser setting on (or off), and the fake browser its container will run. */
async function agent(o: { browser?: boolean } = {}) {
  seq += 1;
  const row = await t.seedAgent({
    handle: `browser-${seq}`,
    yaml: { browser: { enabled: o.browser ?? true } },
  });
  const cdp = await createFakeCdpBrowser({ tls: testForwarderCert() });
  browsers.set(row.id, cdp);
  // Chromium is the container's main process: Browser.close makes the container exit.
  cdp.onBrowserClose(() => {
    const c = [...docker.containers.values()].find((x) => x.labels[LABEL_BROWSER_OF] === row.id);
    if (c?.running) docker.exit(c.id);
  });
  const page = [...cdp.targets.values()][0];
  if (!page) throw new Error("no page");
  return { id: row.id, ref: row.ref, handle: row.handle, cdp, page };
}

type Viewer = {
  ws: WebSocket;
  msgs: ViewportServerMessage[];
  until(
    pred: (m: ViewportServerMessage) => boolean,
    timeout?: number,
  ): Promise<ViewportServerMessage>;
  closed: Promise<number>;
  send(m: unknown): void;
};

const asOr = () => ({ cookie: or.cookie, origin: TEST_ORIGIN });
const asAda = () => ({ cookie: ada.cookie, origin: TEST_ORIGIN });
const orActor = () => ({ kind: "human" as const, ref: or.user.ref, handle: "or" });

/** Saves the agent's Browser setting on or off through Configure, as a human. */
async function setBrowser(ref: string, on: boolean) {
  const y = (await t.app.configs.getConfig(ref, SYSTEM)).files["agent.yaml"];
  if (!y.content) throw new Error("no agent.yaml");
  const content = y.content.replace(/"enabled":(true|false)/, `"enabled":${on}`);
  await t.app.configs.configure(
    ref,
    { files: { "agent.yaml": { content, baseHash: y.hash } } },
    orActor(),
  );
}

/** Runs `then` inside the next call of `runtimes.load` for this agent: the route's last check before the upgrade. */
function duringNextLoad(agentId: string, then: () => Promise<unknown>) {
  const load = t.app.runtimes.load.bind(t.app.runtimes);
  const spy = vi.spyOn(t.app.runtimes, "load").mockImplementation(async (id) => {
    const rt = await load(id);
    if (id === agentId) {
      spy.mockRestore();
      await then();
    }
    return rt;
  });
}

function open(ref: string, headers: Record<string, string> = asOr(), query = ""): Promise<Viewer> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${base}/api/agents/${ref}/viewport${query}`, { headers });
    const msgs: ViewportServerMessage[] = [];
    ws.on("message", (d) => msgs.push(JSON.parse(String(d))));
    const closed = new Promise<number>((r) => ws.once("close", (code) => r(code)));
    ws.once("open", () =>
      resolve({
        ws,
        msgs,
        closed,
        send: (m) => ws.send(typeof m === "string" ? m : JSON.stringify(m)),
        until: async (pred, timeout = 5000) => {
          await expect.poll(() => msgs.some(pred), { timeout }).toBe(true);
          return msgs.find(pred) as ViewportServerMessage;
        },
      }),
    );
    ws.once("unexpected-response", (_req, res) => {
      let body = "";
      res.on("data", (c: Buffer) => {
        body += String(c);
      });
      res.on("end", () => reject(Object.assign(new Error(`status ${res.statusCode}`), { body })));
    });
    ws.once("error", reject);
  });
}

const browserIs = (state: string) => (m: ViewportServerMessage) =>
  m.type === "browser" && m.state === state;
const isControl = (you: string, phase: string) => (m: ViewportServerMessage) =>
  m.type === "control" && m.you === you && m.phase === phase;
const isTabs = (m: ViewportServerMessage) => m.type === "tabs" && m.active !== null;
const isError = (code: string) => (m: ViewportServerMessage) =>
  m.type === "error" && m.code === code;
const callsOf = (cdp: FakeCdpBrowser, method: string) =>
  cdp.calls.filter((c) => c.method === method);
/** Docker ops that start a browser. */
const starts = () => docker.ops().filter((op) => op === "create" || op === "start").length;

/** Takes over a sleeping browser: driving, and the browser awake with its tabs shown. */
async function drive(v: Viewer) {
  v.send({ type: "take_over" });
  await v.until(isControl("driver", "driving"));
  await v.until(browserIs("awake"));
  await v.until(isTabs);
}

describe("before the upgrade", () => {
  test("no session gets 401; an untrusted Origin 403; an agent token 401", async () => {
    const a = await agent();
    await expect(open(a.ref, { origin: TEST_ORIGIN })).rejects.toThrow("status 401");
    await expect(open(a.ref, { cookie: or.cookie, origin: "http://evil.example" })).rejects.toThrow(
      "status 403",
    );
    const { token } = t.app.agentTokens.mint(a.id);
    await expect(
      open(a.ref, { authorization: `Bearer ${token}`, origin: TEST_ORIGIN }),
    ).rejects.toThrow("status 401");
  });

  test("the route 404s for an agent with the Browser setting off", async () => {
    const off = await agent({ browser: false });
    const ended = await agent();
    await t.db
      .update(schema.agents)
      .set({ kind: "ephemeral", terminatedAt: new Date() })
      .where(eq(schema.agents.id, ended.id));
    const archived = await agent();
    await t.db
      .update(schema.agents)
      .set({ archivedAt: new Date() })
      .where(eq(schema.agents.id, archived.id));
    const errors = await Promise.all(
      [off.ref, UNKNOWN_REF, ended.ref, archived.ref, or.user.ref].map((ref) =>
        open(ref).catch((e: Error & { body: string }) => e),
      ),
    );
    for (const e of errors) expect(e).toMatchObject({ message: "status 404" });
    // One body for all: whether the agent exists, or has a browser, doesn't leak.
    expect(new Set(errors.map((e) => (e as { body: string }).body)).size).toBe(1);
  });

  test("a maxFps outside 1-30 gets 400", async () => {
    const a = await agent();
    await expect(open(a.ref, asOr(), "?maxFps=31")).rejects.toThrow("status 400");
    await expect(open(a.ref, asOr(), "?maxFps=x")).rejects.toThrow("status 400");
    const v = await open(a.ref, asOr(), "?maxFps=5");
    await v.until(browserIs("sleeping"));
    v.ws.close();
  });
});

describe("watching", () => {
  test("opening a viewer socket on a sleeping browser sends browser{sleeping} and starts nothing", async () => {
    const a = await agent();
    const before = starts();
    const ensure = vi.spyOn(t.app.browsers, "ensureAwake");
    try {
      const v = await open(a.ref);
      await v.until(browserIs("sleeping"));
      await v.until(isControl("viewer", "watching"));
      // Give a stray start the time to show.
      await new Promise((r) => setTimeout(r, 100));
      expect(ensure).not.toHaveBeenCalled();
      expect(starts()).toBe(before);
      expect(a.cdp.connections).toBe(0);
      expect(v.msgs.filter((m) => m.type === "browser")).toEqual([
        { type: "browser", state: "sleeping" },
      ]);
      expect(v.msgs.some((m) => m.type === "tabs" || m.type === "frame")).toBe(false);
      v.ws.close();
    } finally {
      ensure.mockRestore();
    }
  });

  test("a bad client message gets bad_message and the socket stays open; a frame over 64 KiB closes it", async () => {
    const a = await agent();
    const v = await open(a.ref);
    await v.until(browserIs("sleeping"));
    v.send("not json");
    v.send({ type: "key", event: "down", key: "a", extra: true });
    v.send({ type: "nope" });
    await expect.poll(() => v.msgs.filter(isError("bad_message")).length).toBe(3);
    expect(v.ws.readyState).toBe(WebSocket.OPEN);
    v.send({ type: "ack", seq: 1, pad: "x".repeat(64 * 1024) });
    expect(await v.closed).toBe(1009);
  });

  test("a pong reaches the sessions' liveness check", async () => {
    const pong = vi.spyOn(ViewportSessions.prototype, "pong");
    try {
      const a = await agent();
      const v = await open(a.ref);
      await v.until(browserIs("sleeping"));
      v.ws.pong();
      await expect.poll(() => pong.mock.calls.some(([id]) => id === a.id)).toBe(true);
      v.ws.close();
    } finally {
      pong.mockRestore();
    }
  });
});

describe("a Take over and the view", () => {
  test("take_over on a sleeping browser starts it: starting, then awake with tabs and frames for every viewer", async () => {
    const a = await agent();
    const v = await open(a.ref);
    const w = await open(a.ref, asAda());
    await v.until(browserIs("sleeping"));
    await w.until(browserIs("sleeping"));
    v.send({ type: "take_over" });
    // A hibernated agent is quiet: held at once.
    await v.until(isControl("driver", "driving"));
    for (const x of [v, w]) {
      await x.until(browserIs("starting"));
      await x.until(browserIs("awake"));
    }
    // One `starting` per socket (the session's and the manager's are one message).
    expect(v.msgs.filter(browserIs("starting"))).toHaveLength(1);
    const tabs = await w.until(isTabs);
    expect(tabs).toEqual({
      type: "tabs",
      tabs: [{ id: a.page.targetId, url: "about:blank", title: "" }],
      active: a.page.targetId,
    });
    await expect.poll(() => callsOf(a.cdp, "Page.startScreencast").length).toBe(1);
    const session = callsOf(a.cdp, "Page.startScreencast")[0]?.sessionId;
    expect(session).toBe(a.page.sessionId);
    a.cdp.emit(
      "Page.screencastFrame",
      { data: "anBlZw==", sessionId: 1, metadata: { deviceWidth: 1280, deviceHeight: 715 } },
      session,
    );
    for (const x of [v, w])
      expect(await x.until((m) => m.type === "frame")).toMatchObject({
        type: "frame",
        jpeg: "anBlZw==",
        width: 1280,
        height: 715,
      });
    // Navigations of the shown tab are heard (spec §7.2: polling restarts after one).
    expect(callsOf(a.cdp, "Page.enable").map((c) => c.sessionId)).toEqual([session]);
    v.ws.close();
    w.ws.close();
  });

  test("a new viewer of an awake browser gets awake and the tabs at once", async () => {
    const a = await agent();
    const v = await open(a.ref);
    await drive(v);
    const w = await open(a.ref, asAda());
    await w.until(browserIs("awake"));
    await w.until(isTabs);
    expect(w.msgs.filter((m) => m.type === "browser")).toEqual([
      { type: "browser", state: "awake" },
    ]);
    v.ws.close();
    w.ws.close();
  });

  test("paste runs one Input.insertText and the text is in no log line", async () => {
    const a = await agent();
    const v = await open(a.ref);
    await drive(v);
    const from = lines.length;
    v.send({ type: "paste", text: "correct horse S3cret!" });
    v.send({ type: "key", event: "down", key: "S", code: "KeyS", text: "S", modifiers: 8 });
    await expect.poll(() => callsOf(a.cdp, "Input.insertText").length).toBe(1);
    expect(callsOf(a.cdp, "Input.insertText")[0]).toEqual({
      method: "Input.insertText",
      params: { text: "correct horse S3cret!" },
      sessionId: a.page.sessionId,
    });
    await expect.poll(() => callsOf(a.cdp, "Input.dispatchKeyEvent").length).toBe(1);
    expect(callsOf(a.cdp, "Input.dispatchKeyEvent")[0]?.params).toMatchObject({
      type: "keyDown",
      text: "S",
      modifiers: 8,
    });
    // A failing insert logs nothing of the text either.
    a.cdp.failNext("Input.insertText");
    v.send({ type: "paste", text: "second S3cret!" });
    await expect.poll(() => callsOf(a.cdp, "Input.insertText").length).toBe(2);
    v.ws.close();
    await new Promise((r) => setTimeout(r, 50));
    expect(lines.slice(from).join("")).not.toContain("S3cret");
  });

  test("a viewer's input and commands never reach the browser", async () => {
    const a = await agent();
    const v = await open(a.ref);
    await drive(v);
    const w = await open(a.ref, asAda());
    await w.until(isTabs);
    w.send({ type: "key", event: "down", key: "a", text: "a" });
    w.send({ type: "paste", text: "x" });
    w.send({ type: "navigate", url: "example.com" });
    await expect.poll(() => w.msgs.filter(isError("not_driver")).length).toBe(3);
    expect(callsOf(a.cdp, "Input.dispatchKeyEvent")).toEqual([]);
    expect(callsOf(a.cdp, "Input.insertText")).toEqual([]);
    expect(callsOf(a.cdp, "Page.navigate")).toEqual([]);
    v.ws.close();
    w.ws.close();
  });

  test("the driver's chords on Chromium's own UI are dropped on the server; editing chords and plain keys go through", async () => {
    const a = await agent();
    const v = await open(a.ref);
    await drive(v);
    const CTRL = 2;
    const SHIFT = 8;
    const chord = (key: string, code: string, modifiers: number) => {
      v.send({ type: "key", event: "down", key, code, modifiers });
      v.send({ type: "key", event: "up", key, code, modifiers });
    };
    chord("t", "KeyT", CTRL);
    chord("T", "KeyT", CTRL | SHIFT);
    chord("Tab", "Tab", CTRL);
    chord("o", "KeyO", CTRL);
    chord("F12", "F12", 0);
    chord("a", "KeyA", CTRL);
    chord("Tab", "Tab", 0);
    chord("Backspace", "Backspace", CTRL);
    v.send({ type: "key", event: "down", key: "x", code: "KeyX", text: "x" });
    await expect
      .poll(() => callsOf(a.cdp, "Input.dispatchKeyEvent").some((c) => c.params.key === "x"))
      .toBe(true);
    expect(
      callsOf(a.cdp, "Input.dispatchKeyEvent").map((c) => `${c.params.type} ${c.params.code}`),
    ).toEqual([
      "rawKeyDown KeyA",
      "keyUp KeyA",
      "rawKeyDown Tab",
      "keyUp Tab",
      "rawKeyDown Backspace",
      "keyUp Backspace",
      "keyDown KeyX",
    ]);
    v.ws.close();
  });

  test("the driver's mouse goes out as CSS px; a release answers focus and a hit answers hit, to the driver only", async () => {
    const a = await agent();
    const v = await open(a.ref);
    await drive(v);
    const w = await open(a.ref, asAda());
    await w.until(isTabs);
    v.send({ type: "mouse", event: "press", x: 10, y: 20, button: "left", clicks: 1 });
    v.send({ type: "mouse", event: "release", x: 10, y: 20, button: "left", clicks: 1 });
    await v.until((m) => m.type === "focus");
    expect(callsOf(a.cdp, "Input.dispatchMouseEvent").map((c) => c.params)).toEqual([
      {
        type: "mousePressed",
        x: 10,
        y: 20,
        button: "left",
        buttons: 1,
        clickCount: 1,
        modifiers: 0,
      },
      {
        type: "mouseReleased",
        x: 10,
        y: 20,
        button: "left",
        buttons: 0,
        clickCount: 1,
        modifiers: 0,
      },
    ]);
    v.send({ type: "hit", x: 5, y: 5 });
    expect(await v.until((m) => m.type === "hit")).toEqual({ type: "hit", editable: false });
    expect(w.msgs.some((m) => m.type === "focus" || m.type === "hit")).toBe(false);
    v.ws.close();
    w.ws.close();
  });

  test("a new driver or a drive's end lets go of a held button where the mouse was", async () => {
    const a = await agent();
    const v = await open(a.ref);
    await drive(v);
    const releases = () =>
      callsOf(a.cdp, "Input.dispatchMouseEvent")
        .map((c) => c.params)
        .filter((p) => p.type === "mouseReleased");
    v.send({ type: "mouse", event: "press", x: 10, y: 20, button: "left", clicks: 1 });
    v.send({ type: "mouse", event: "move", x: 30, y: 40 });
    await expect.poll(() => callsOf(a.cdp, "Input.dispatchMouseEvent").length).toBe(2);
    // Drive here from Or's other window: the drag the first one held ends.
    const v2 = await open(a.ref);
    await v2.until(isTabs);
    v2.send({ type: "take_over" });
    await v2.until(isControl("driver", "driving"));
    await expect.poll(releases).toEqual([
      {
        type: "mouseReleased",
        x: 30,
        y: 40,
        button: "left",
        buttons: 0,
        clickCount: 1,
        modifiers: 0,
      },
    ]);
    v2.send({ type: "mouse", event: "move", x: 1, y: 1 });
    await expect
      .poll(() => callsOf(a.cdp, "Input.dispatchMouseEvent").at(-1)?.params)
      .toMatchObject({ type: "mouseMoved", button: "none", buttons: 0 });
    // A hand back with a button down lets go of it too.
    v2.send({ type: "mouse", event: "press", x: 5, y: 6, button: "middle", clicks: 1 });
    await expect
      .poll(() => callsOf(a.cdp, "Input.dispatchMouseEvent").at(-1)?.params.type)
      .toBe("mousePressed");
    v2.send({ type: "hand_back" });
    await expect.poll(() => releases().length).toBe(2);
    expect(releases()[1]).toMatchObject({ x: 5, y: 6, button: "middle", buttons: 0 });
    v.ws.close();
    v2.ws.close();
  });

  test("a driver socket that closes with a button down lets go of it", async () => {
    const a = await agent();
    const v = await open(a.ref);
    await drive(v);
    const w = await open(a.ref, asAda());
    await w.until(isTabs);
    v.send({ type: "mouse", event: "press", x: 10, y: 20, button: "right", clicks: 1 });
    await expect.poll(() => callsOf(a.cdp, "Input.dispatchMouseEvent").length).toBe(1);
    v.ws.close();
    await expect
      .poll(() => callsOf(a.cdp, "Input.dispatchMouseEvent").at(-1)?.params)
      .toMatchObject({ type: "mouseReleased", button: "right", buttons: 0, x: 10, y: 20 });
    w.ws.close();
  });

  test("navigate loads a normalised URL in the foreground tab; a bad one and closing the last tab are refused", async () => {
    const a = await agent();
    const v = await open(a.ref);
    await drive(v);
    v.send({ type: "navigate", url: "example.com/path" });
    await expect.poll(() => callsOf(a.cdp, "Page.navigate").length).toBe(1);
    expect(callsOf(a.cdp, "Page.navigate")[0]).toMatchObject({
      params: { url: expect.stringMatching(/^https:\/\/example\.com\/path/) },
      sessionId: a.page.sessionId,
    });
    v.send({ type: "navigate", url: "javascript:alert(1)" });
    await v.until(isError("bad_url"));
    v.send({ type: "tab_close", id: a.page.targetId });
    await v.until(isError("last_tab"));
    expect(callsOf(a.cdp, "Target.closeTarget")).toEqual([]);
    expect(callsOf(a.cdp, "Page.navigate")).toHaveLength(1);
    v.ws.close();
  });

  test("past 50 pages the view forwards the count of the rest as more", async () => {
    const a = await agent();
    const v = await open(a.ref);
    await drive(v);
    for (let i = 0; i < 52; i++)
      a.cdp.attachTarget({ url: `https://e.example/${i}`, title: `${i}` });
    const tabs = await v.until((m) => m.type === "tabs" && m.more === 3);
    expect(tabs).toMatchObject({ type: "tabs", more: 3 });
    if (tabs.type === "tabs") expect(tabs.tabs).toHaveLength(50);
    v.ws.close();
  });

  test("tab_activate brings a tab to the front and the view follows it", async () => {
    const a = await agent();
    const v = await open(a.ref);
    await drive(v);
    const second = a.cdp.attachTarget({ url: "https://b.example/", title: "B" });
    await v.until((m) => m.type === "tabs" && m.tabs.length === 2);
    v.send({ type: "tab_activate", id: second.targetId });
    await v.until((m) => m.type === "tabs" && m.active === second.targetId);
    expect(callsOf(a.cdp, "Target.activateTarget")[0]?.params).toEqual({
      targetId: second.targetId,
    });
    await expect
      .poll(() => callsOf(a.cdp, "Page.startScreencast").map((c) => c.sessionId))
      .toEqual([a.page.sessionId, second.sessionId]);
    // The Page domain follows the shown tab: enabled on the new one, disabled on the one it left.
    expect(callsOf(a.cdp, "Page.enable").map((c) => c.sessionId)).toEqual([
      a.page.sessionId,
      second.sessionId,
    ]);
    expect(callsOf(a.cdp, "Page.disable").map((c) => c.sessionId)).toEqual([a.page.sessionId]);
    // The last viewer gone: the shown tab's Page domain is disabled too.
    v.ws.close();
    await expect
      .poll(() => callsOf(a.cdp, "Page.disable").map((c) => c.sessionId))
      .toEqual([a.page.sessionId, second.sessionId]);
  });

  test("a controller drop while driving sends browser{unreachable} and Hand back still ends the takeover", {
    timeout: 20_000,
  }, async () => {
    const a = await agent();
    const v = await open(a.ref);
    const w = await open(a.ref, asAda());
    await drive(v);
    // Chromium's connection drops while its container keeps running (Review Focus 1).
    a.cdp.dropConnections();
    for (const x of [v, w]) await x.until(browserIs("unreachable"), 8000);
    // The driver's input has no browser to go to: dropped, nothing wedges.
    v.send({ type: "key", event: "down", key: "a", text: "a" });
    v.send({ type: "hand_back", note: "done" });
    for (const x of [v, w])
      expect(await x.until((m) => m.type === "handed_back")).toEqual({
        type: "handed_back",
        by: `<@${or.user.ref}>`,
        reason: "handed_back",
      });
    await v.until(isControl("viewer", "watching"));
    // The sessions aren't wedged: Take over again starts it again.
    const before = a.cdp.connections;
    v.send({ type: "take_over" });
    await v.until((m) => isControl("driver", "driving")(m) && v.msgs.indexOf(m) > 0);
    await expect.poll(() => a.cdp.connections, { timeout: 8000 }).toBeGreaterThan(before);
    v.ws.close();
    w.ws.close();
  });
});

describe("the end of access", () => {
  test("disabling the user closes their viewer", async () => {
    const cy = await signUp(t.app, { handle: "cy", name: "Cy" });
    const a = await agent();
    const v = await open(a.ref, { cookie: cy.cookie, origin: TEST_ORIGIN });
    await v.until(browserIs("sleeping"));
    await t.app.userAdmin.disable(or.user.id, cy.user.id);
    expect(await v.closed).toBe(1008);
  });

  test("a disable that commits during the upgrade still closes the viewer", async () => {
    const dee = await signUp(t.app, { handle: "dee", name: "Dee" });
    const a = await agent();
    duringNextLoad(a.id, () => t.app.userAdmin.disable(or.user.id, dee.user.id));
    const v = await open(a.ref, { cookie: dee.cookie, origin: TEST_ORIGIN });
    expect(await v.closed).toBe(1008);
  });

  test("archiving the agent closes its viewers; another agent's stay open", async () => {
    const a = await agent();
    const b = await agent();
    const va = await open(a.ref);
    const vb = await open(b.ref);
    await va.until(browserIs("sleeping"));
    await vb.until(browserIs("sleeping"));
    await t.app.agents.archive(b.ref, orActor());
    expect(await vb.closed).toBe(1000);
    expect(va.ws.readyState).toBe(WebSocket.OPEN);
    va.ws.close();
  });

  test("archiving a driven agent closes its viewers", async () => {
    const a = await agent();
    const v = await open(a.ref);
    await drive(v);
    const rt = await runtimeOf(t.app, a.handle);
    rt?.markArchived("@or");
    await rt?.stop({ graceMs: 0, termWaitMs: 0 });
    await v.closed;
  });

  test("an archive that commits during the upgrade still closes the viewer", async () => {
    const a = await agent();
    duringNextLoad(a.id, () => t.app.agents.archive(a.ref, orActor()));
    const v = await open(a.ref);
    expect(await v.closed).toBe(1000);
  });

  test("the Browser setting off closes the viewers; on again, a new viewer sees sleeping, stays open and can take over", async () => {
    const a = await agent();
    const v = await open(a.ref);
    await v.until(browserIs("sleeping"));
    await setBrowser(a.ref, false);
    expect(await v.closed).toBe(1000);
    await expect.poll(() => t.app.browsers.state(a.id)).toBe("off");

    await setBrowser(a.ref, true);
    // The config change itself clears the manager's off, before any viewer opens.
    await expect.poll(() => t.app.browsers.state(a.id)).toBe("sleeping");
    const w = await open(a.ref);
    await w.until(browserIs("sleeping"));
    await w.until(isControl("viewer", "watching"));
    await new Promise((r) => setTimeout(r, 100));
    expect(w.ws.readyState).toBe(WebSocket.OPEN);
    expect(t.app.browsers.state(a.id)).toBe("sleeping");
    const rt = await runtimeOf(t.app, a.handle);
    expect(rt?.statusFrame().browser).toEqual({ state: "sleeping" });
    await drive(w);
    expect(w.ws.readyState).toBe(WebSocket.OPEN);
    w.ws.close();
  });

  test("terminating the agent deletes its browser profile volume; archiving keeps it", async () => {
    const gone = await agent();
    const kept = await agent();
    await t.db
      .update(schema.agents)
      .set({ kind: "ephemeral" })
      .where(eq(schema.agents.id, gone.id));
    for (const a of [gone, kept]) await t.app.browsers.ensureAwake(a.id, "takeover");
    const profiles = (id: string) =>
      [...docker.volumes.entries()].filter(([, l]) => l[LABEL_BROWSER_OF] === id).map(([n]) => n);
    expect(profiles(gone.id)).toHaveLength(1);
    expect(profiles(kept.id)).toHaveLength(1);

    await t.app.terminator.terminate(gone.id, null);
    await t.app.agents.archive(kept.ref, orActor(), { confirm: true });

    await expect.poll(() => profiles(gone.id)).toEqual([]);
    await expect.poll(() => t.app.browsers.state(kept.id)).toBe("sleeping");
    expect(profiles(kept.id)).toHaveLength(1);
  });

  test("terminating the agent closes its viewers", async () => {
    const a = await agent();
    await t.db.update(schema.agents).set({ kind: "ephemeral" }).where(eq(schema.agents.id, a.id));
    const v = await open(a.ref);
    await v.until(browserIs("sleeping"));
    await t.app.terminator.terminate(a.id, null);
    expect(await v.closed).toBe(1000);
  });
});

describe("live.browser", () => {
  test("live.browser follows BrowserManager state changes and is null with the setting off", async () => {
    const a = await agent();
    await runtimeOf(t.app, a.handle); // only a loaded runtime publishes its status
    const seen: unknown[] = [];
    const off = t.app.bus.subscribeAll((f) => {
      const m = f as { type?: string; agent?: string; browser?: unknown };
      if (m.type === "agent_status" && m.agent === a.ref && "browser" in m) seen.push(m.browser);
    });
    try {
      const last = () => seen.at(-1);
      await t.app.browsers.ensureAwake(a.id, "takeover");
      await expect.poll(last).toEqual({ state: "awake" });
      expect(seen).toContainEqual({ state: "starting" });
      await t.app.browsers.sleep(a.id, "hibernated");
      await expect.poll(last).toEqual({ state: "sleeping" });
      await setBrowser(a.ref, false);
      await expect.poll(last).toBeNull();
    } finally {
      off();
    }
  });
});
