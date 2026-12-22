import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { FakeDockerClient } from "../runtime/docker/testing/fake-docker.ts";
import { makeTestApp, runtimeOf } from "../test/helpers.ts";
import { ev, FakeDriver } from "./testing/fake-driver.ts";
import { insertAgent } from "./testing/rows.ts";
import { sendAs } from "./testing/runtime-harness.ts";

let t: Awaited<ReturnType<typeof makeTestApp>>;
const driver = new FakeDriver();
beforeAll(async () => {
  // The Browser setting test removes a browser: Docker lists no containers.
  t = await makeTestApp({ harnesses: { claude: { driver } }, docker: new FakeDockerClient() });
  await t.seedAgent();
});
afterAll(() => t.close());

test("get never creates a runtime; byRef caches one per agent; liveFields has defaults without one", async () => {
  const [row] =
    await t.sql`select a.id, p.ref from agents a join principals p on p.id = a.id where p.handle = 'dev'`;
  const id = String(row?.id);
  const ref = String(row?.ref);
  expect(await t.app.runtimes.get(id)).toBeUndefined();
  expect(await t.app.runtimes.liveFields(id, { ref, status: "hibernated" })).toEqual({
    status: "hibernated",
    pendingMove: null,
    turnOpen: false,
    restartPending: false,
    restartWaitingOn: 0,
    restartChanges: [],
    background: { tasks: [], crons: 0 },
    crons: [],
    cronZone: expect.any(String),
    stopCronsPending: false,
    browser: null,
    dockerInside: "off",
  });
  expect((await t.app.runtimes.liveFields(id, { ref, status: "errored" })).status).toBe("errored");
  await t.app.runtimes.refresh(id); // no-op without a runtime
  await t.app.runtimes.requestRestart(id); // likewise
  expect(await t.app.runtimes.get(id)).toBeUndefined();
  const a = await runtimeOf(t.app, "dev");
  expect(await runtimeOf(t.app, "dev")).toBe(a);
  expect(await t.app.runtimes.get(id)).toBe(a);
  expect(await runtimeOf(t.app, "nope")).toBeUndefined();
  await t.sql`update agents set display_name = 'Renamed' where id = ${id}`;
  await t.app.runtimes.refresh(id);
  expect(a?.agent.displayName).toBe("Renamed");
  await t.sql`update agents set display_name = 'Test agent' where id = ${id}`;
});

test("the first GET /api/agents after boot carries runnerOff for a local agent no runtime has loaded (spec §8.2)", async () => {
  await t.seedAgent({ handle: "gated" });
  const { cookie } = await t.signUpUser({ handle: "gate" });
  const [row] =
    await t.sql`select id from agents where id = (select id from principals where handle = 'gated')`;
  const config = t.app.config as { allowHostRunners: boolean };
  const list = async () => {
    const r = await t.app.inject({ method: "GET", url: "/api/agents", headers: { cookie } });
    expect(r.statusCode).toBe(200);
    return (r.json() as { agents: { handle: string; runnerOff?: string }[] }).agents.find(
      (a) => a.handle === "gated",
    );
  };
  config.allowHostRunners = false;
  try {
    expect(await t.app.runtimes.get(String(row?.id))).toBeUndefined();
    expect((await list())?.runnerOff).toBe("Host runners are turned off on this server.");
  } finally {
    config.allowHostRunners = true;
  }
  expect((await list())?.runnerOff).toBeUndefined();
  expect(await t.app.runtimes.get(String(row?.id))).toBeUndefined(); // listing never loads one
});

test("app.close stops running agents gracefully", async () => {
  const u = await t.signUpUser();
  const rt = await runtimeOf(t.app, "dev");
  await sendAs(t.app.store, rt, {
    fromUserId: u.user.id,
    fromHandle: u.user.handle,
    body: "hi",
    urgent: false,
  });
  expect(driver.starts).toHaveLength(1);
  // the first batch is in flight, so the restart waits; stopAll clears it
  await t.app.runtimes.requestRestart(String(rt?.agent.id));
  expect(rt?.live().restartPending).toBe(true);
  await t.app.runtimes.stopAll();
  expect(rt?.live()).toMatchObject({ status: "hibernated", restartPending: false });
  expect(driver.starts).toHaveLength(1);
});

test("a rejected init is evicted, so the next lookup retries", async () => {
  await insertAgent(t.sql, { id: "agent-b", handle: "b" });
  const spy = vi.spyOn(t.app.store, "pendingQueue").mockRejectedValueOnce(new Error("db blip"));
  try {
    await expect(runtimeOf(t.app, "b")).rejects.toThrow("db blip");
    const rt = await runtimeOf(t.app, "b");
    expect(rt?.agent.handle).toBe("b");
    expect(spy).toHaveBeenCalledTimes(2);
  } finally {
    spy.mockRestore();
  }
});

test("stopAll still stops healthy runtimes when another init fails", async () => {
  await insertAgent(t.sql, { id: "agent-c", handle: "c" });
  let rejectInit: ((e: Error) => void) | undefined;
  const spy = vi.spyOn(t.app.store, "pendingQueue").mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        rejectInit = reject;
      }),
  );
  try {
    const pendingC = runtimeOf(t.app, "c");
    pendingC.catch(() => {});
    await vi.waitFor(() => expect(rejectInit).toBeDefined());
    const u = await t.signUpUser();
    const dev = await runtimeOf(t.app, "dev");
    const before = driver.starts.length;
    await sendAs(t.app.store, dev, {
      fromUserId: u.user.id,
      fromHandle: u.user.handle,
      body: "again",
      urgent: false,
    });
    expect(driver.starts.length).toBe(before + 1);
    expect(dev?.live().status).not.toBe("hibernated");
    const stopping = t.app.runtimes.stopAll();
    rejectInit?.(new Error("db blip"));
    await expect(stopping).resolves.toBeUndefined();
    expect(dev?.live().status).toBe("hibernated");
  } finally {
    spy.mockRestore();
  }
});

describe("backgroundOf", () => {
  const idOf = async (handle: string) => {
    const row = (await t.sql`select id from principals where handle = ${handle}`)[0];
    if (!row) throw new Error(`no principal ${handle}`);
    return String(row.id);
  };
  const started = async (handle: string) => {
    await t.seedAgent({ handle });
    const id = await idOf(handle);
    const u = await t.signUpUser();
    const rt = await runtimeOf(t.app, handle);
    if (!rt) throw new Error("no runtime");
    await sendAs(t.app.store, rt, {
      fromUserId: u.user.id,
      fromHandle: u.user.handle,
      body: "hi",
      urgent: false,
    });
    const proc = driver.startsOf(handle).at(-1);
    if (!proc) throw new Error("not started");
    return { rt, proc, id };
  };
  const shell = [
    ev.toolCall("u1", { op: "shell", command: "sleep 9", background: true }),
    ev.taskStarted("t1", { callId: "u1" }),
  ];
  const monitor = [
    ev.toolCall("u2", { op: "other" }, "Monitor"),
    ev.taskStarted("t2", { callId: "u2", kind: "monitor" }),
  ];

  test("working with an open turn and tasks is undefined", async () => {
    const { proc, rt, id } = await started("bgopen");
    proc.emit(ev.session(), ev.turn(), ...shell);
    await rt.settled();
    expect(rt.live()).toMatchObject({ status: "working", turnOpen: true });
    expect(t.app.runtimes.backgroundOf({ id })).toBeUndefined();
  });

  test("working with no open turn and listed tasks gives the counts", async () => {
    const { proc, rt, id } = await started("bgnoturn");
    proc.emit(ev.session(), ev.turn(), ...shell, ev.usage(), ev.end());
    await rt.settled();
    // a message to the waiting agent: it is working before its next turn opens
    const u = await t.signUpUser();
    await sendAs(t.app.store, rt, {
      fromUserId: u.user.id,
      fromHandle: u.user.handle,
      body: "again",
      urgent: false,
    });
    expect(rt.live()).toMatchObject({ status: "working", turnOpen: false });
    expect(t.app.runtimes.backgroundOf({ id })).toBe("1 shell");
  });

  test("crons only is undefined", async () => {
    const { proc, rt, id } = await started("bgcron");
    proc.emit(...ev.fullTurn(), ev.cron("c1"));
    await rt.settled();
    expect(rt.live().crons).toHaveLength(1);
    expect(t.app.runtimes.backgroundOf({ id })).toBeUndefined();
  });

  test("ambient tasks only is undefined", async () => {
    const { proc, rt, id } = await started("bgambient");
    proc.emit(...ev.fullTurn(), ev.background([{ taskId: "a1", ambient: true }]));
    await rt.settled();
    expect(rt.live().status).toBe("idle");
    expect(t.app.runtimes.backgroundOf({ id })).toBeUndefined();
  });

  test("idle with nothing live is undefined", async () => {
    const { proc, rt, id } = await started("bgidle");
    proc.emit(...ev.fullTurn());
    await rt.settled();
    expect(rt.live().status).toBe("idle");
    expect(t.app.runtimes.backgroundOf({ id })).toBeUndefined();
  });

  test("an unloaded runtime is undefined", async () => {
    await t.seedAgent({ handle: "bgunloaded" });
    expect(t.app.runtimes.backgroundOf({ id: await idOf("bgunloaded") })).toBeUndefined();
  });

  test("waiting on a shell and a monitor gives both counts", async () => {
    const { proc, rt, id } = await started("bgwait");
    proc.emit(ev.session(), ev.turn(), ...shell, ...monitor, ev.usage(), ev.end());
    await rt.settled();
    expect(rt.live().status).toBe("waiting");
    expect(t.app.runtimes.backgroundOf({ id })).toBe("1 shell, 1 monitor");
  });
});

test("live.browser follows the Browser setting read from agent.yaml, loaded or not (browser spec §4.1)", async () => {
  const on = await t.seedAgent({ handle: "web-on", yaml: { browser: { enabled: true } } });
  const off = await t.seedAgent({ handle: "web-off", yaml: { browser: { enabled: false } } });
  const unset = await t.seedAgent({ handle: "web-unset" });
  const live = (a: { id: string; ref: string }, extra: { archivedAt?: Date } = {}) =>
    t.app.runtimes.liveFields(a.id, { status: "hibernated", ref: a.ref, ...extra });
  expect((await live(on)).browser).toEqual({ state: "sleeping" });
  expect((await live(off)).browser).toBeNull();
  expect((await live(unset)).browser).toBeNull();
  expect((await live(on, { archivedAt: new Date() })).browser).toBeNull();
  expect(await t.app.runtimes.get(on.id)).toBeUndefined();
  // Loaded, a runtime that never started reads the setting at load: off is null, not sleeping.
  expect((await runtimeOf(t.app, "web-off"))?.statusFrame().browser).toBeNull();
  expect((await runtimeOf(t.app, "web-on"))?.statusFrame().browser).toEqual({ state: "sleeping" });
  // The manager's off (the setting's last remove) reads sleeping while the setting is on.
  await t.app.browsers.remove(on.id, "setting_off");
  expect(t.app.browsers.state(on.id)).toBe("off");
  expect((await runtimeOf(t.app, "web-on"))?.statusFrame().browser).toEqual({ state: "sleeping" });
});
