import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { CdpClient } from "./cdp-client.ts";
import { PageRead, TargetSessions, VISIBILITY_EXPR } from "./page-read.ts";
import { BadUrl, LastTab, NotATab, Tabs, type TabsState, VISIBILITY_POLL_MS } from "./tabs.ts";
import { createFakeCdpBrowser, type FakeCdpBrowser, loopbackEndpoint } from "./testing/fake-cdp.ts";
import { type FakeClock, fakeClock } from "./testing/fake-clock.ts";

const until = (fn: () => void) => vi.waitFor(fn, { interval: 2, timeout: 2000 });

let cdp: FakeCdpBrowser;
let client: CdpClient;
let clock: FakeClock;
let sessions: TargetSessions;
let tabs: Tabs;
let first: string;

beforeEach(async () => {
  cdp = await createFakeCdpBrowser();
  client = await CdpClient.connect(
    loopbackEndpoint(cdp.port, cdp.token, `/devtools/browser/${cdp.browserId}`),
  );
  clock = fakeClock();
  sessions = new TargetSessions(client);
  const read = new PageRead({ cdp: client, clock, sessions });
  tabs = new Tabs({ cdp: client, clock, read });
  // As the controller does (§5.1).
  await client.send("Target.setAutoAttach", {
    autoAttach: true,
    waitForDebuggerOnStart: false,
    flatten: true,
  });
  first = [...cdp.targets.keys()][0] ?? "";
  await until(() => expect(sessions.pageSession(first)).toBeDefined());
});

afterEach(async () => {
  client.close();
  await cdp.close();
});

const calls = (method: string) => cdp.calls.filter((c) => c.method === method);
const visibilityReads = () =>
  calls("Runtime.evaluate").filter((c) => c.params.expression === VISIBILITY_EXPR).length;
/** Every command sent before this has reached the fake and every event before its answer has arrived. */
const flush = () => client.send("Browser.getVersion");

function watching() {
  const got: TabsState[] = [];
  const stop = tabs.watch((t) => got.push(t));
  return { got, stop, last: () => got.at(-1) };
}

describe("Tabs", () => {
  test("tabs cuts url and title to the caps and drops entries past 50, counting them in more", async () => {
    // A hostile page: a 10 000-character title with a bidi override, a 5000-character javascript: URL, and a
    // surrogate pair across the title's cut.
    const hostileTitle = `‮gnp.exe${"x".repeat(10_000)}`;
    const pairTitle = `${"a".repeat(511)}😀tail`;
    const longUrl = `javascript:${"y".repeat(5000)}`;
    const firstTarget = cdp.targets.get(first);
    if (!firstTarget) throw new Error("no first page");
    firstTarget.title = hostileTitle;
    firstTarget.url = longUrl;
    const pair = cdp.attachTarget({ title: pairTitle, url: "https://example.com/" });
    for (let i = 0; i < 58; i++)
      cdp.attachTarget({ url: `https://example.com/${i}`, title: `t${i}` });
    // Not pages: never in the list.
    cdp.attachTarget({ type: "iframe", url: "https://frame.example/" });
    cdp.attachTarget({ type: "service_worker", url: "https://example.com/sw.js" });
    await until(() => expect(sessions.pageSession(pair.targetId)).toBeDefined());
    // Every targetCreated broadcast above has arrived before Tabs subscribes: a late one would land ahead of the
    // ordered announcement setDiscoverTargets sends, and the list keeps arrival order.
    await flush();

    const w = watching();
    await until(() => expect(w.last()?.tabs).toHaveLength(50));
    const t = w.last()?.tabs ?? [];
    expect(t[0]).toEqual({
      id: first,
      url: longUrl.slice(0, 2048),
      title: hostileTitle.slice(0, 512),
    });
    expect(t[0]?.url).toHaveLength(2048);
    expect(t[0]?.title).toHaveLength(512);
    // The pair isn't split: the title ends before its high surrogate.
    expect(t[1]).toMatchObject({ id: pair.targetId, title: "a".repeat(511) });
    expect(t.map((x) => x.id)).toEqual(
      [...cdp.targets.values()]
        .filter((x) => x.type === "page")
        .slice(0, 50)
        .map((x) => x.targetId),
    );
    // 60 pages: the 10 left out are counted for the tab row's "+10 more".
    expect(w.last()?.more).toBe(10);
    for (const x of t) {
      expect(x.url.length).toBeLessThanOrEqual(2048);
      expect(x.title.length).toBeLessThanOrEqual(512);
    }
    w.stop();
  });

  test("the active tab is the visible page, re-read on target events", async () => {
    const w = watching();
    await until(() =>
      expect(w.last()).toEqual({
        tabs: [{ id: first, url: "about:blank", title: "" }],
        active: first,
        activeSession: sessions.pageSession(first),
      }),
    );
    // Nothing is sent before the first foreground read: never a list without its active tab.
    expect(w.got.every((s) => s.active === first)).toBe(true);

    // A popup comes to the front: followed at once (no poll needed).
    const popup = cdp.openPopup(first, "https://popup.example/");
    await until(() => expect(w.last()?.active).toBe(popup.targetId));
    expect(w.last()?.activeSession).toBe(sessions.pageSession(popup.targetId));
    expect(w.last()?.tabs.map((t) => t.id)).toEqual([first, popup.targetId]);

    // The agent brings the first tab back (no event of its own); the next target event re-reads.
    cdp.setVisible(first);
    cdp.emit("Target.targetInfoChanged", {
      targetInfo: {
        targetId: popup.targetId,
        type: "page",
        url: "https://popup.example/2",
        title: "Two",
      },
    });
    await until(() => expect(w.last()?.active).toBe(first));
    expect(w.last()?.tabs[1]).toEqual({
      id: popup.targetId,
      url: "https://popup.example/2",
      title: "Two",
    });

    // The active tab closing: the next visible page.
    cdp.setVisible(popup.targetId);
    clock.advance(VISIBILITY_POLL_MS);
    await until(() => expect(w.last()?.active).toBe(popup.targetId));
    cdp.setVisible(first);
    cdp.closeTarget(popup.targetId);
    await until(() => expect(w.last()).toMatchObject({ tabs: [{ id: first }], active: first }));

    // A second watcher gets the current list at once.
    const late = watching();
    await until(() => expect(late.last()).toEqual(w.last()));
    late.stop();
    w.stop();
  });

  test("visibility is polled every second only while watched", async () => {
    clock.advance(10_000);
    await flush();
    expect(visibilityReads()).toBe(0);
    expect(calls("Target.setDiscoverTargets")).toHaveLength(0);

    const a = watching();
    const b = watching();
    await until(() => expect(a.last()?.active).toBe(first));
    await flush();
    const settled = visibilityReads();
    clock.advance(VISIBILITY_POLL_MS - 1);
    await flush();
    expect(visibilityReads()).toBe(settled);
    clock.advance(1);
    await until(() => expect(visibilityReads()).toBe(settled + 1));
    clock.advance(VISIBILITY_POLL_MS);
    await until(() => expect(visibilityReads()).toBe(settled + 2));

    // One watcher leaving changes nothing; the last one stops the reads and target discovery.
    a.stop();
    clock.advance(VISIBILITY_POLL_MS);
    await until(() => expect(visibilityReads()).toBe(settled + 3));
    b.stop();
    await until(() =>
      expect(calls("Target.setDiscoverTargets").at(-1)?.params).toEqual({ discover: false }),
    );
    const stopped = visibilityReads();
    clock.advance(10_000);
    await flush();
    expect(visibilityReads()).toBe(stopped);
  });

  test("activate an id not in the list throws NotATab", async () => {
    const frame = cdp.attachTarget({ type: "iframe" });
    const other = cdp.attachTarget({ url: "https://example.com/" });
    const w = watching();
    await until(() => expect(w.last()?.tabs).toHaveLength(2));
    await expect(tabs.activate("NOPE")).rejects.toBeInstanceOf(NotATab);
    await expect(tabs.activate(frame.targetId)).rejects.toBeInstanceOf(NotATab);
    expect(calls("Target.activateTarget")).toHaveLength(0);

    await tabs.activate(other.targetId);
    expect(calls("Target.activateTarget")[0]?.params).toEqual({ targetId: other.targetId });
    await until(() => expect(w.last()?.active).toBe(other.targetId));
    w.stop();

    // Not watched: checked against the browser's own list.
    await expect(tabs.activate("NOPE")).rejects.toBeInstanceOf(NotATab);
  });

  test("closing the only page throws LastTab without calling closeTarget", async () => {
    const w = watching();
    await until(() => expect(w.last()?.active).toBe(first));
    await expect(tabs.close(first)).rejects.toBeInstanceOf(LastTab);
    await expect(tabs.close("NOPE")).rejects.toBeInstanceOf(NotATab);
    expect(calls("Target.closeTarget")).toHaveLength(0);

    const other = cdp.attachTarget({ url: "https://example.com/" });
    await until(() => expect(w.last()?.tabs).toHaveLength(2));
    await tabs.close(other.targetId);
    expect(calls("Target.closeTarget")[0]?.params).toEqual({ targetId: other.targetId });
    await until(() => expect(w.last()?.tabs).toHaveLength(1));
    await expect(tabs.close(first)).rejects.toBeInstanceOf(LastTab);
    w.stop();
  });

  test("navigate('javascript:x') throws BadUrl", async () => {
    const w = watching();
    await until(() => expect(w.last()?.active).toBe(first));
    for (const bad of [
      "javascript:x",
      "JavaScript:alert(1)",
      "file:///etc/passwd",
      "chrome://settings",
      "data:text/html,hi",
      "about:blank",
      "view-source:https://example.com",
      "cats near me",
      "  ",
    ])
      await expect(tabs.navigate(bad)).rejects.toBeInstanceOf(BadUrl);
    expect(calls("Page.navigate")).toHaveLength(0);

    await tabs.navigate("  example.com/path ");
    expect(calls("Page.navigate")).toEqual([
      {
        method: "Page.navigate",
        params: { url: "https://example.com/path" },
        sessionId: sessions.pageSession(first),
      },
    ]);
    w.stop();
  });
});
