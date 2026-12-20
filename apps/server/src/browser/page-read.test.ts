import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { CdpClient, FORBIDDEN_METHODS } from "./cdp-client.ts";
import {
  focusedExpr,
  hitExpr,
  IFRAME_READ_TIMEOUT_MS,
  PageRead,
  TargetSessions,
  VISIBILITY_EXPR,
} from "./page-read.ts";
import {
  type CdpCall,
  createFakeCdpBrowser,
  type FakeCdpBrowser,
  loopbackEndpoint,
} from "./testing/fake-cdp.ts";
import { type FakeClock, fakeClock } from "./testing/fake-clock.ts";

const until = (fn: () => void) => vi.waitFor(fn, { interval: 2, timeout: 2000 });

let cdp: FakeCdpBrowser;
let client: CdpClient;
let clock: FakeClock;
let read: PageRead;
let pageId: string;
let page: string;

beforeEach(async () => {
  cdp = await createFakeCdpBrowser();
  client = await CdpClient.connect(
    loopbackEndpoint(cdp.port, cdp.token, `/devtools/browser/${cdp.browserId}`),
  );
  clock = fakeClock();
  const sessions = new TargetSessions(client);
  read = new PageRead({ cdp: client, clock, sessions });
  // As the controller does (§5.1): every target attached, the existing page too.
  await client.send("Target.setAutoAttach", {
    autoAttach: true,
    waitForDebuggerOnStart: false,
    flatten: true,
  });
  pageId = [...cdp.targets.keys()][0] ?? "";
  await until(() => expect(sessions.pageSession(pageId)).toBeDefined());
  page = sessions.pageSession(pageId) ?? "";
});

afterEach(async () => {
  client.close();
  await cdp.close();
});

const calls = (method: string, sessionId?: string) =>
  cdp.calls.filter((c) => c.method === method && (!sessionId || c.sessionId === sessionId));

/* A tiny DOM, enough for the read expressions, evaluated for real in a fresh V8 context. */
type Box = { left: number; top: number; width: number; height: number };
const box = (left: number, top: number, width: number, height: number): Box => ({
  left,
  top,
  width,
  height,
});
function node(tagName: string, o: Record<string, unknown> & { rect?: Box } = {}) {
  const { rect, ...rest } = o;
  return { tagName, getBoundingClientRect: () => rect ?? box(0, 0, 0, 0), ...rest };
}

/** Answers Runtime.evaluate by running the expression against each session's document; `null` never answers. */
function pages(docs: Map<string, object | null>) {
  cdp.respond("Runtime.evaluate", (call: CdpCall) => {
    const doc = docs.get(call.sessionId ?? "");
    if (doc === null) return undefined;
    const value = vm.runInNewContext(String(call.params.expression), { document: doc });
    if (call.params.returnByValue) return { result: { type: "object", value } };
    return value
      ? { result: { type: "object", subtype: "node", objectId: `obj-${call.sessionId}` } }
      : { result: { type: "object", subtype: "null", value: null } };
  });
}

describe("PageRead", () => {
  test("page reads use Page.createIsolatedWorld + Runtime.evaluate{contextId} and never Runtime.enable", async () => {
    cdp.setVisible(pageId);
    expect(await read.visibility(page)).toBe("visible");
    cdp.setVisible("none");
    expect(await read.visibility(page)).toBe("hidden");

    const input = node("INPUT", { type: "text", rect: box(1, 2, 3, 4) });
    pages(new Map([[page, { activeElement: input, elementFromPoint: () => input }]]));
    expect(await read.focused(page)).toEqual({
      editable: true,
      rect: { x: 1, y: 2, width: 3, height: 4 },
    });
    expect(await read.hit(page, 10, 20)).toEqual({ editable: true });

    // One world for the frame, made once, and every read runs in it.
    const worlds = calls("Page.createIsolatedWorld");
    expect(worlds).toHaveLength(1);
    expect(worlds[0]?.params).toMatchObject({ frameId: pageId });
    expect(worlds[0]?.sessionId).toBe(page);
    const evals = calls("Runtime.evaluate");
    expect(evals).toHaveLength(4);
    for (const e of evals) {
      expect(e.sessionId).toBe(page);
      expect(e.params.contextId).toBe(1);
    }
    // Constant expressions; the only arguments are numbers.
    expect(evals.map((e) => e.params.expression)).toEqual([
      VISIBILITY_EXPR,
      VISIBILITY_EXPR,
      focusedExpr(0),
      hitExpr(10, 20, 0),
    ]);
    expect(hitExpr(10, 20, 0).endsWith("(10, 20, 0)")).toBe(true);
    expect(() => hitExpr(Number.NaN, 0, 0)).toThrow();
    expect(() => hitExpr("1);alert(1" as unknown as number, 0, 0)).toThrow();

    const sent = new Set(cdp.calls.map((c) => c.method));
    for (const m of sent) {
      expect(FORBIDDEN_METHODS).not.toContain(m);
      expect(m.startsWith("Console.") || m.startsWith("Debugger.") || m === "Runtime.enable").toBe(
        false,
      );
    }
    expect([...sent].sort()).toEqual(
      ["Page.createIsolatedWorld", "Runtime.evaluate", "Target.setAutoAttach"].sort(),
    );
  });

  test("a world that went away (a navigation) is made again", async () => {
    expect(await read.visibility(page)).toBe("visible");
    cdp.failNext("Runtime.evaluate");
    expect(await read.visibility(page)).toBe("visible");
    expect(calls("Page.createIsolatedWorld")).toHaveLength(2);
    expect(calls("Runtime.evaluate").at(-1)?.params.contextId).toBe(2);

    // A target info change (a navigation, maybe to a new process) drops the cached world.
    cdp.emit("Target.targetInfoChanged", {
      targetInfo: { targetId: pageId, type: "page", url: "https://example.com/", title: "" },
    });
    await client.send("Browser.getVersion");
    await read.visibility(page);
    expect(calls("Page.createIsolatedWorld")).toHaveLength(3);
  });

  test("a title change keeps the world; a URL change drops it", async () => {
    const info = (url: string, title: string) =>
      cdp.emit("Target.targetInfoChanged", {
        targetInfo: { targetId: pageId, type: "page", url, title },
      });
    const settle = () => client.send("Browser.getVersion");
    info("https://example.com/", "one");
    await settle();
    await read.visibility(page);
    const n = calls("Page.createIsolatedWorld").length;
    for (const t of ["two", "three", "four"]) {
      info("https://example.com/", t);
      await settle();
      await read.visibility(page);
    }
    expect(calls("Page.createIsolatedWorld")).toHaveLength(n);
    info("https://example.com/next", "four");
    await settle();
    await read.visibility(page);
    expect(calls("Page.createIsolatedWorld")).toHaveLength(n + 1);
  });

  test("a page expression that throws doesn't drop the world", async () => {
    await read.visibility(page);
    const before = calls("Page.createIsolatedWorld").length;
    cdp.respond("Runtime.evaluate", () => ({
      result: { type: "object" },
      exceptionDetails: { text: "boom" },
    }));
    expect(await read.visibility(page)).toBe("hidden");
    expect(await read.visibility(page)).toBe("hidden");
    expect(calls("Page.createIsolatedWorld")).toHaveLength(before);
  });

  test("top-frame focus and hit reads are bounded at 1 s", async () => {
    const docs = new Map<string, object | null>([[page, null]]);
    pages(docs);
    let focus: unknown;
    let hit: unknown;
    void read.focused(page).then((r) => {
      focus = r;
    });
    void read.hit(page, 1, 2).then((r) => {
      hit = r;
    });
    await until(() => expect(calls("Runtime.evaluate", page)).toHaveLength(2));
    clock.advance(999);
    await client.send("Browser.getVersion");
    expect(focus).toBeUndefined();
    clock.advance(1);
    await until(() => expect(focus).toMatchObject({ editable: true }));
    await until(() => expect(hit).toEqual({ editable: true }));
  });

  test("focused reports editable for an input inside an open shadow root", async () => {
    const input = node("INPUT", { type: "email", rect: box(40, 60, 200, 32) });
    const host = node("SIGN-IN-FORM", { shadowRoot: { activeElement: input } });
    const docs = new Map<string, object | null>([[page, { activeElement: host }]]);
    pages(docs);
    expect(await read.focused(page)).toEqual({
      editable: true,
      rect: { x: 40, y: 60, width: 200, height: 32 },
    });

    // Nested open roots, and a contenteditable inside.
    const ce = node("DIV", { isContentEditable: true, rect: box(1, 1, 1, 1) });
    const inner = node("RICH-TEXT", { shadowRoot: { activeElement: ce } });
    docs.set(page, { activeElement: node("APP-ROOT", { shadowRoot: { activeElement: inner } }) });
    expect((await read.focused(page)).editable).toBe(true);

    // Not editable: a checkbox in a shadow root, a read-only field, the body.
    const box1 = node("INPUT", { type: "checkbox" });
    docs.set(page, { activeElement: node("X-BOX", { shadowRoot: { activeElement: box1 } }) });
    expect(await read.focused(page)).toEqual({ editable: false });
    docs.set(page, { activeElement: node("TEXTAREA", { readOnly: true }) });
    expect(await read.focused(page)).toEqual({ editable: false });
    docs.set(page, { activeElement: node("BODY") });
    expect(await read.focused(page)).toEqual({ editable: false });
  });

  test("an iframe whose session doesn't answer within 50 ms counts as editable", async () => {
    const frame = cdp.attachTarget({ type: "iframe", url: "https://pay.example/" });
    await until(() => expect(read.sessions.frameSession(frame.targetId, page)).toBeDefined());
    const child = read.sessions.frameSession(frame.targetId, page) ?? "";
    cdp.respond("DOM.describeNode", () => ({
      node: { nodeName: "IFRAME", frameId: frame.targetId },
    }));
    const iframe = node("IFRAME", { contentDocument: null, rect: box(100, 50, 300, 200) });
    const docs = new Map<string, object | null>([
      [page, { activeElement: iframe, elementFromPoint: () => iframe }],
      [child, null],
    ]);
    pages(docs);

    let focus: { editable: boolean; rect?: unknown } | undefined;
    void read.focused(page).then((r) => {
      focus = r;
    });
    await until(() => expect(calls("Runtime.evaluate", child)).toHaveLength(1));
    expect(calls("DOM.describeNode", page)[0]?.params).toEqual({ objectId: `obj-${page}` });
    expect(calls("Page.createIsolatedWorld", child)[0]?.params).toMatchObject({
      frameId: frame.targetId,
    });
    clock.advance(IFRAME_READ_TIMEOUT_MS - 1);
    await client.send("Browser.getVersion");
    expect(focus).toBeUndefined();
    clock.advance(1);
    await until(() =>
      expect(focus).toEqual({ editable: true, rect: { x: 100, y: 50, width: 300, height: 200 } }),
    );

    // The hit read too.
    let hit: { editable: boolean } | undefined;
    void read.hit(page, 150, 60).then((r) => {
      hit = r;
    });
    await until(() => expect(calls("Runtime.evaluate", child)).toHaveLength(2));
    // Asked at the point inside the frame.
    expect(calls("Runtime.evaluate", child)[1]?.params.expression).toBe(hitExpr(50, 10, 0));
    clock.advance(IFRAME_READ_TIMEOUT_MS);
    await until(() => expect(hit).toEqual({ editable: true }));

    // A frame that answers in time decides, its box offset by the iframe's.
    docs.set(child, {
      activeElement: node("BUTTON"),
      elementFromPoint: () => node("BUTTON"),
    });
    expect(await read.hit(page, 150, 60)).toEqual({ editable: false });
    docs.set(child, { activeElement: node("INPUT", { type: "tel", rect: box(5, 6, 70, 20) }) });
    expect(await read.focused(page)).toEqual({
      editable: true,
      rect: { x: 105, y: 56, width: 70, height: 20 },
    });
  });
});
