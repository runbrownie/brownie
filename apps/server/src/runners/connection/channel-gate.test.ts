import { expect, test } from "vitest";
import { ChannelGate, type ChannelKind, type ChannelSlot } from "./channel-gate.ts";

/** Whether a promise has settled, after the queued microtasks ran. */
async function settled(p: Promise<unknown>): Promise<boolean> {
  let done = false;
  void p.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  await new Promise((r) => setImmediate(r));
  return done;
}

const take = (g: ChannelGate, kind: ChannelKind, capped = true) => g.acquire(kind, { capped });

test("a gate refuses a cap under 3", () => {
  expect(() => new ChannelGate(2)).toThrow();
  expect(() => new ChannelGate(3.5)).toThrow();
  expect(new ChannelGate(3).cap).toBe(3);
});

test("opens past the cap wait and are let in oldest first as slots free", async () => {
  const g = new ChannelGate(3);
  const held = await Promise.all([take(g, "short"), take(g, "short"), take(g, "short")]);
  const order: string[] = [];
  const a = take(g, "short").then((s) => {
    order.push("a");
    return s;
  });
  const b = take(g, "short").then((s) => {
    order.push("b");
    return s;
  });
  expect(await settled(a)).toBe(false);
  expect(g.stats()).toMatchObject({ open: 3, queued: 2, peakQueued: 2 });

  (held[0] as ChannelSlot).release();
  await a;
  expect(await settled(b)).toBe(false);
  (held[1] as ChannelSlot).release();
  await b;
  expect(order).toEqual(["a", "b"]);
  expect(g.stats()).toMatchObject({ open: 3, peak: 3, queued: 0 });
});

test("long channels leave two slots for short ones, and a short one passes a long one held by that limit", async () => {
  const g = new ChannelGate(5);
  const longs = await Promise.all([take(g, "long"), take(g, "long"), take(g, "long")]);
  const fourth = take(g, "long");
  expect(await settled(fourth)).toBe(false);

  // The two kept slots go to short channels, though the long one asked first.
  const s1 = await take(g, "short");
  const s2 = await take(g, "short");
  expect(g.stats()).toMatchObject({ open: 5, queued: 1 });

  // A short slot freeing doesn't let the long one in: three long are already open.
  s1.release();
  expect(await settled(fourth)).toBe(false);
  (longs[0] as ChannelSlot).release();
  await fourth;
  s2.release();
});

test("admitsNow says whether a channel of a kind would get its slot at once", async () => {
  const g = new ChannelGate(4);
  const longs = await Promise.all([take(g, "long"), take(g, "long")]);
  // Long ones are at their limit; short ones still fit.
  expect([g.admitsNow("long"), g.admitsNow("short")]).toEqual([false, true]);
  const shorts = await Promise.all([take(g, "short"), take(g, "short")]);
  expect(g.admitsNow("short")).toBe(false);
  (longs[0] as ChannelSlot).release();
  expect(g.admitsNow("long")).toBe(true);
  for (const s of [...longs, ...shorts]) s.release();
});

test("a released slot is released once", async () => {
  const g = new ChannelGate(3);
  const s = await take(g, "short");
  s.release();
  s.release();
  expect(g.stats().open).toBe(0);
});

test("a reset rejects every waiter with the connection's error, and the slots from before it release nothing", async () => {
  const g = new ChannelGate(3);
  const held = await Promise.all([take(g, "short"), take(g, "short"), take(g, "short")]);
  const waiting = [take(g, "short"), take(g, "long")];
  g.reset(new Error("gone"));
  for (const w of waiting) await expect(w).rejects.toThrow("gone");
  expect(g.stats()).toMatchObject({ open: 0, queued: 0 });

  const fresh = await take(g, "short");
  for (const s of held) s.release();
  expect(g.stats().open).toBe(1);
  fresh.release();
});

test("the counters follow capped and uncapped channels, the tunnel's streams and the peaks, and resetPeak starts the peaks again", async () => {
  const g = new ChannelGate(8);
  const a = await take(g, "short", true);
  const b = await take(g, "long", false);
  const endTunnel = g.tunnelStream();
  expect(g.stats()).toEqual({
    open: 2,
    peak: 2,
    sessions: 1,
    peakSessions: 1,
    queued: 0,
    peakQueued: 0,
    tunnel: 1,
    peakTunnel: 1,
  });
  a.release();
  endTunnel();
  endTunnel();
  expect(g.stats()).toMatchObject({ open: 1, peak: 2, sessions: 0, tunnel: 0, peakTunnel: 1 });
  g.resetPeak();
  expect(g.stats()).toMatchObject({ peak: 1, peakSessions: 0, peakTunnel: 0 });
  b.release();
});

test("an uncapped channel never waits, and doesn't take a capped slot", async () => {
  const g = new ChannelGate(3);
  const held = await Promise.all([take(g, "short"), take(g, "short"), take(g, "short")]);
  const free = await take(g, "long", false);
  expect(g.stats()).toMatchObject({ open: 4, sessions: 3, queued: 0 });
  free.release();
  const w = take(g, "short");
  expect(await settled(w)).toBe(false);
  (held[0] as ChannelSlot).release();
  await w;
});
