import type { FastifyBaseLogger } from "fastify";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { CAPTURE, Capture } from "./capture.ts";
import { CdpClient } from "./cdp-client.ts";
import { createFakeCdpBrowser, type FakeCdpBrowser, loopbackEndpoint } from "./testing/fake-cdp.ts";
import { fakeClock } from "./testing/fake-clock.ts";

type Frame = { seq: number; jpeg: string; width: number; height: number };
/** A minimal JPEG head (SOI + SOF0) of `w`x`h`, then `tag` so frames differ: base64. */
function jpeg(w: number, h: number, tag: string): string {
  const head = Buffer.from([
    0xff,
    0xd8,
    0xff,
    0xc0,
    0x00,
    0x11,
    0x08,
    h >> 8,
    h & 0xff,
    w >> 8,
    w & 0xff,
    0x03,
  ]);
  return Buffer.concat([head, Buffer.alloc(9), Buffer.from(tag)]).toString("base64");
}

/** `vi.waitFor` polling every 2 ms: a test waits on dozens of WebSocket round trips. */
const until = (fn: () => void) => vi.waitFor(fn, { interval: 2, timeout: 2000 });

const S1 = "SESSION-1";
const S2 = "SESSION-2";
const META = { deviceWidth: 1280, deviceHeight: 715, pageScaleFactor: 1, offsetTop: 0 };

let cdp: FakeCdpBrowser;
let client: CdpClient;
let clock: ReturnType<typeof fakeClock>;
let capture: Capture;
let frameSeq = 0;
const warns: unknown[][] = [];
const log = {
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: (...a: unknown[]) => void warns.push(a),
  error: () => {},
  fatal: () => {},
  child: () => log,
  level: "info",
  silent: () => {},
} as unknown as FastifyBaseLogger;

beforeEach(async () => {
  cdp = await createFakeCdpBrowser();
  client = await CdpClient.connect(
    loopbackEndpoint(cdp.port, cdp.token, `/devtools/browser/${cdp.browserId}`),
  );
  clock = fakeClock();
  capture = new Capture({ cdp: client, clock, log });
  frameSeq = 0;
  warns.length = 0;
});

afterEach(async () => {
  client.close();
  await cdp.close();
});

const calls = (method: string, sessionId?: string) =>
  cdp.calls.filter((c) => c.method === method && (!sessionId || c.sessionId === sessionId));
/** Every command sent before this has reached the fake (one WebSocket, in order). */
const flush = () => client.send("Browser.getVersion");

function viewer(maxFps: number, autoAck: boolean) {
  const got: Frame[] = [];
  const tap = capture.addViewer({
    maxFps,
    send: (f) => {
      got.push(f);
      if (autoAck) queueMicrotask(() => tap.ack(f.seq));
    },
  });
  return { got, tap };
}

/** One screencast frame on `session`; resolves once the capture has acked it. */
async function screencastFrame(session = S1, data = jpeg(1280, 715, `sc${frameSeq}`)) {
  const id = ++frameSeq;
  cdp.emit("Page.screencastFrame", { data, metadata: META, sessionId: id }, session);
  await until(() =>
    expect(calls("Page.screencastFrameAck", session).some((c) => c.params.sessionId === id)).toBe(
      true,
    ),
  );
}

/** Frames at 10 fps until the screencast stops for polling. */
async function goBusy() {
  await until(() => expect(calls("Page.startScreencast", S1)).toHaveLength(1));
  for (let i = 0; i < 40 && calls("Page.stopScreencast").length === 0; i++) {
    clock.advance(100);
    await screencastFrame();
  }
  await until(() => expect(calls("Page.stopScreencast", S1)).toHaveLength(1));
}

/** The next poll is scheduled and no capture is in flight. */
const pollScheduled = () =>
  !clock.has((t) => t === CAPTURE.captureTimeoutMs) &&
  clock.has((t) => t < CAPTURE.captureTimeoutMs);

/** Waits until the next poll is scheduled, then moves the clock by `ms`. */
async function step(ms: number) {
  await until(() => expect(pollScheduled()).toBe(true));
  clock.advance(ms);
}

describe("Capture", () => {
  test("no viewers → no startScreencast", async () => {
    capture.setTarget(S1);
    await flush();
    clock.advance(10_000);
    await flush();
    expect(calls("Page.startScreencast")).toHaveLength(0);
    expect(calls("Page.captureScreenshot")).toHaveLength(0);
  });

  test("the first viewer starts the screencast and each frame is acked at once", async () => {
    capture.setTarget(S1);
    const a = viewer(8, true);
    await until(() => expect(calls("Page.startScreencast", S1)).toHaveLength(1));
    expect(calls("Page.startScreencast", S1)[0]?.params).toEqual({
      format: "jpeg",
      quality: CAPTURE.jpegQuality,
      maxWidth: CAPTURE.maxWidth,
      maxHeight: CAPTURE.maxHeight,
    });
    const data = jpeg(1280, 715, "first");
    await screencastFrame(S1, data);
    await until(() => expect(a.got).toHaveLength(1));
    expect(a.got[0]).toMatchObject({ jpeg: data, width: 1280, height: 715 });
    await screencastFrame();
    await until(() => expect(a.got).toHaveLength(2));
    expect(a.got[1]?.seq).toBeGreaterThan(a.got[0]?.seq ?? Number.POSITIVE_INFINITY);

    // A second viewer joins the running capture, and sees the newest frame at once.
    const b = viewer(5, true);
    await flush();
    expect(calls("Page.startScreencast")).toHaveLength(1);
    expect(b.got).toEqual([a.got[1]]);
  });

  test("more than 6 fps for 2 s stops the screencast and polls captureScreenshot at the highest viewer maxFps", async () => {
    let n = 0;
    cdp.respond("Page.captureScreenshot", () => ({ data: jpeg(1280, 715, `poll${n++}`) }));
    capture.setTarget(S1);
    const slow = viewer(5, true);
    const fast = viewer(12, true);
    await until(() => expect(calls("Page.startScreencast", S1)).toHaveLength(1));

    // Under 6 fps for a long time stays on the screencast.
    for (let i = 0; i < 30; i++) {
      clock.advance(170);
      await screencastFrame();
    }
    expect(calls("Page.stopScreencast")).toHaveLength(0);

    const start = clock.now();
    await goBusy();
    // Busy means > 6 in a second, held for 2 s: never before 2 s at 10 fps.
    expect(clock.now() - start).toBeGreaterThanOrEqual(CAPTURE.busyForMs);
    expect(clock.now() - start).toBeLessThanOrEqual(CAPTURE.busyForMs + 1000);
    await until(() => expect(calls("Page.captureScreenshot", S1)).toHaveLength(1));
    expect(calls("Page.captureScreenshot", S1)[0]?.params).toEqual({
      format: "jpeg",
      quality: CAPTURE.jpegQuality,
      optimizeForSpeed: true,
    });

    // The next poll comes 1000 / 12 ms later (the fast viewer's rate), not 1000 / 5.
    await step(83);
    await flush();
    expect(calls("Page.captureScreenshot")).toHaveLength(1);
    // The fast viewer lowering its rate slows the polls after this one to the slow one's 5 fps.
    fast.tap.setMaxFps(4);
    clock.advance(1);
    await until(() => expect(calls("Page.captureScreenshot")).toHaveLength(2));

    // Polled frames are fanned out with their JPEG size.
    await until(() => expect(fast.got.at(-1)?.jpeg).toBe(jpeg(1280, 715, "poll1")));
    expect(fast.got.at(-1)).toMatchObject({ width: 1280, height: 715 });
    expect(slow.got.at(-1)?.jpeg).toBe(jpeg(1280, 715, "poll1"));

    await step(199);
    await flush();
    expect(calls("Page.captureScreenshot")).toHaveLength(2);
    clock.advance(1);
    await until(() => expect(calls("Page.captureScreenshot")).toHaveLength(3));
  });

  test("3 s of identical polled frames goes back to the screencast", async () => {
    // Changing for the first 5 polls, then the same frame.
    let n = 0;
    cdp.respond("Page.captureScreenshot", () => ({
      data: jpeg(1280, 715, `poll${Math.min(n++, 4)}`),
    }));
    capture.setTarget(S1);
    const a = viewer(8, true);
    await goBusy();
    await until(() => expect(calls("Page.captureScreenshot")).toHaveLength(1));
    for (let i = 0; i < 4; i++) await step(125);
    await until(() => expect(a.got.at(-1)?.jpeg).toBe(jpeg(1280, 715, "poll4")));
    const lastChange = clock.now();
    const delivered = a.got.length;

    const back = () => calls("Page.startScreencast").length >= 2;
    for (;;) {
      await until(() => expect(back() || pollScheduled()).toBe(true));
      if (back()) break;
      expect(clock.now() - lastChange).toBeLessThan(CAPTURE.quietForMs);
      clock.advance(125);
    }
    expect(clock.now() - lastChange).toBeGreaterThanOrEqual(CAPTURE.quietForMs);
    expect(calls("Page.startScreencast", S1)).toHaveLength(2);
    // Identical frames are never sent again.
    expect(a.got).toHaveLength(delivered);

    // No more polling.
    const polls = calls("Page.captureScreenshot").length;
    clock.advance(5000);
    await flush();
    expect(calls("Page.captureScreenshot")).toHaveLength(polls);
  });

  test("a capture that times out is skipped and the next one runs", async () => {
    let n = 0;
    cdp.respond("Page.captureScreenshot", () =>
      n++ === 0 ? undefined : { data: jpeg(1280, 715, `poll${n}`) },
    );
    capture.setTarget(S1);
    const a = viewer(8, true);
    await goBusy();
    await until(() => expect(calls("Page.captureScreenshot")).toHaveLength(1));
    await flush();
    clock.advance(CAPTURE.captureTimeoutMs - 1);
    await flush();
    expect(calls("Page.captureScreenshot")).toHaveLength(1);
    clock.advance(1);
    await until(() => expect(calls("Page.captureScreenshot")).toHaveLength(2));
    await until(() => expect(a.got.at(-1)?.jpeg).toBe(jpeg(1280, 715, "poll2")));
    await step(125);
    await until(() => expect(calls("Page.captureScreenshot")).toHaveLength(3));
  });

  test("a slow viewer that hasn't acked gets only the newest frame when it acks; a fast viewer gets every frame", async () => {
    capture.setTarget(S1);
    const fast = viewer(8, true);
    const slow = viewer(5, false);
    await until(() => expect(calls("Page.startScreencast", S1)).toHaveLength(1));
    const sent = ["f1", "f2", "f3", "f4"].map((t) => jpeg(1280, 715, t));
    for (const d of sent) await screencastFrame(S1, d);
    await until(() => expect(fast.got.map((f) => f.jpeg)).toEqual(sent));
    expect(slow.got.map((f) => f.jpeg)).toEqual([sent[0]]);

    // A stale ack changes nothing.
    slow.tap.ack((slow.got[0]?.seq ?? 0) - 1);
    expect(slow.got).toHaveLength(1);

    slow.tap.ack(slow.got[0]?.seq ?? -1);
    expect(slow.got.map((f) => f.jpeg)).toEqual([sent[0], sent[3]]);
    expect(slow.got[1]?.seq).toBe(fast.got[3]?.seq);
    // Nothing else is queued.
    slow.tap.ack(slow.got[1]?.seq ?? -1);
    expect(slow.got).toHaveLength(2);
  });

  test("the last viewer leaving stops all capture", async () => {
    let n = 0;
    cdp.respond("Page.captureScreenshot", () => ({ data: jpeg(1280, 715, `poll${n++}`) }));
    capture.setTarget(S1);
    const a = viewer(8, true);
    const b = viewer(8, true);
    await until(() => expect(calls("Page.startScreencast", S1)).toHaveLength(1));
    a.tap.remove();
    a.tap.remove(); // idempotent
    await flush();
    expect(calls("Page.stopScreencast")).toHaveLength(0);
    b.tap.remove();
    await until(() => expect(calls("Page.stopScreencast", S1)).toHaveLength(1));

    // While polling too.
    const c = viewer(8, true);
    await until(() => expect(calls("Page.startScreencast", S1)).toHaveLength(2));
    for (let i = 0; i < 40 && calls("Page.stopScreencast").length < 2; i++) {
      clock.advance(100);
      await screencastFrame();
    }
    await until(() => expect(calls("Page.captureScreenshot")).toHaveLength(1));
    await step(125);
    await until(() => expect(calls("Page.captureScreenshot")).toHaveLength(2));
    c.tap.remove();
    clock.advance(10_000);
    await flush();
    expect(calls("Page.captureScreenshot")).toHaveLength(2);
    expect(calls("Page.startScreencast")).toHaveLength(2);
    // A frame arriving late reaches nobody.
    cdp.emit("Page.screencastFrame", { data: "x", metadata: META, sessionId: 99 }, S1);
    await flush();
    expect(c.got.some((f) => f.jpeg === "x")).toBe(false);
  });

  test("setTarget moves the capture and sets Emulation.setFocusEmulationEnabled on the new session", async () => {
    capture.setTarget(S1);
    const a = viewer(8, true);
    await until(() => expect(calls("Page.startScreencast", S1)).toHaveLength(1));
    expect(calls("Emulation.setFocusEmulationEnabled", S1)[0]?.params).toEqual({ enabled: true });

    capture.setTarget(S2);
    await until(() => expect(calls("Page.startScreencast", S2)).toHaveLength(1));
    expect(calls("Page.stopScreencast", S1)).toHaveLength(1);
    expect(calls("Emulation.setFocusEmulationEnabled", S2)[0]?.params).toEqual({ enabled: true });

    // The old tab's frames are ignored; the new tab's are shown.
    cdp.emit("Page.screencastFrame", { data: "old", metadata: META, sessionId: 50 }, S1);
    await screencastFrame(S2, jpeg(1280, 715, "new"));
    await until(() => expect(a.got.at(-1)?.jpeg).toBe(jpeg(1280, 715, "new")));
    expect(a.got.some((f) => f.jpeg === "old")).toBe(false);

    // The same target again is a no-op.
    capture.setTarget(S2);
    await flush();
    expect(calls("Page.startScreencast", S2)).toHaveLength(1);
  });

  test("a closed connection stops polling", async () => {
    cdp.respond("Page.captureScreenshot", () => ({ data: jpeg(1280, 715, "p") }));
    capture.setTarget(S1);
    viewer(8, true);
    await goBusy();
    await until(() => expect(calls("Page.captureScreenshot")).toHaveLength(1));
    await step(0);
    client.close();
    clock.advance(10_000);
    expect(clock.has(() => true)).toBe(false);
  });
  test("listeners are subscribed while capturing and unsubscribed when the last viewer leaves", async () => {
    const live = { frames: 0, close: 0 };
    const on = client.on.bind(client);
    const onClose = client.onClose.bind(client);
    vi.spyOn(client, "on").mockImplementation((event, fn) => {
      if (event !== "Page.screencastFrame") return on(event, fn);
      live.frames++;
      const off = on(event, fn);
      return () => {
        live.frames--;
        off();
      };
    });
    vi.spyOn(client, "onClose").mockImplementation((fn) => {
      live.close++;
      const off = onClose(fn);
      return () => {
        live.close--;
        return off();
      };
    });
    capture.setTarget(S1);
    expect(live).toEqual({ frames: 0, close: 0 });
    const a = viewer(8, true);
    const b = viewer(8, true);
    expect(live).toEqual({ frames: 1, close: 1 });
    // Moving the capture keeps one subscription each.
    capture.setTarget(S2);
    expect(live).toEqual({ frames: 1, close: 1 });
    a.tap.remove();
    expect(live).toEqual({ frames: 1, close: 1 });
    b.tap.remove();
    expect(live).toEqual({ frames: 0, close: 0 });
    await flush();
  });

  test("restart polls again at once while polling and does nothing while screencasting", async () => {
    let n = 0;
    cdp.respond("Page.captureScreenshot", () =>
      n++ === 1 ? undefined : { data: jpeg(1280, 715, `poll${n}`) },
    );
    capture.setTarget(S1);
    viewer(8, true);
    await until(() => expect(calls("Page.startScreencast", S1)).toHaveLength(1));
    capture.restart();
    await flush();
    expect(calls("Page.captureScreenshot")).toHaveLength(0);
    expect(calls("Page.startScreencast")).toHaveLength(1);

    await goBusy();
    await until(() => expect(calls("Page.captureScreenshot")).toHaveLength(1));
    await step(125);
    // The second capture never answers (a navigation): restart doesn't wait for its timeout.
    await until(() => expect(calls("Page.captureScreenshot")).toHaveLength(2));
    capture.restart();
    await until(() => expect(calls("Page.captureScreenshot")).toHaveLength(3));
    // The stuck capture's timeout went with it: the next poll is scheduled with no capture timeout pending.
    await until(() => expect(pollScheduled()).toBe(true));
    await step(125);
    await until(() => expect(calls("Page.captureScreenshot")).toHaveLength(4));
  });

  test("a viewer whose send throws still gets the next frame", async () => {
    capture.setTarget(S1);
    const got: Frame[] = [];
    let fail = true;
    const tap = capture.addViewer({
      maxFps: 8,
      send: (f) => {
        if (fail) {
          fail = false;
          throw new Error("socket gone");
        }
        got.push(f);
        queueMicrotask(() => tap.ack(f.seq));
      },
    });
    await until(() => expect(calls("Page.startScreencast", S1)).toHaveLength(1));
    await screencastFrame(S1, jpeg(1280, 715, "lost"));
    await screencastFrame(S1, jpeg(1280, 715, "next"));
    await until(() => expect(got.map((f) => f.jpeg)).toEqual([jpeg(1280, 715, "next")]));
  });

  test("a viewer whose send keeps throwing is warned about once", async () => {
    capture.setTarget(S1);
    capture.addViewer({
      maxFps: 8,
      send: () => {
        throw new Error("socket gone");
      },
    });
    await until(() => expect(calls("Page.startScreencast", S1)).toHaveLength(1));
    for (const t of ["a", "b", "c"]) await screencastFrame(S1, jpeg(1280, 715, t));
    await until(() => expect(calls("Page.screencastFrameAck", S1)).toHaveLength(3));
    expect(warns.filter((w) => w[1] === "browser capture viewer send failed")).toHaveLength(1);
  });
});
