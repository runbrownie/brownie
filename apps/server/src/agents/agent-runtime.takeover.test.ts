import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { localTransport } from "@brownie/harness";
import { createFakeCodex } from "@brownie/harness/testing";
import {
  BROWSER_TURNED_OFF,
  type ConfigSnapshot,
  type QueueItem,
  type ServerMessage,
} from "@brownie/shared";
import { afterAll, beforeAll, expect, onTestFinished, test, vi } from "vitest";
import type { BrowserState } from "../browser/manager.ts";
import { createCodexAdapter } from "../harnesses/codex/adapter.ts";
import { createHarnessRegistry } from "../harnesses/registry.ts";
import type { TakeoverState } from "./takeover.ts";
import { ev } from "./testing/fake-driver.ts";
import { insertAgent, insertSchedule, insertScheduledMessage } from "./testing/rows.ts";
import { okSpec, RuntimeHarness } from "./testing/runtime-harness.ts";
import { RecordingSlots } from "./testing/slots.ts";

/** Spec §5.1-§5.2: a human takes over an agent's browser; the agent is held like a rate limit until it hands back. */
const h = new RuntimeHarness();
const tmpDirs: string[] = [];
beforeAll(() => h.setup());
afterAll(async () => {
  vi.useRealTimers();
  await h.close();
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

const BY = "<@orref01>";
const take = (o: { stopBackground?: boolean; device?: string } = {}) =>
  h.rt.beginTakeover({ by: BY, name: "Or", ...o });
const events = async () => (await h.store.after(h.agentId, 0, 1000)).map((e) => e.event);
const takeover = () => h.rt.live().takeover;
const phaseAtTake = async () => {
  const s = await take();
  return [s.phase, s.pausingFor];
};
/** Started and idle: one whole turn done. */
async function idle() {
  await h.send("boot");
  await h.answeredTurn();
}
/** Started and mid-turn. */
async function openTurn() {
  await h.send("go");
  h.driver.last.emit(ev.session(), ev.turn());
  await h.rt.settled();
}
const lastQueue = () =>
  h.frames.filter((f): f is Extract<ServerMessage, { type: "queue" }> => f.type === "queue").at(-1)
    ?.items as QueueItem[];

test("under a takeover a human message, an agent message, a scheduled row and a task message are queued and not written", async () => {
  await h.makeRuntime();
  await idle();
  await take();
  const written = h.driver.last.sent.length;

  await h.send("from a human");
  const peer = `${h.agentId}-peer`;
  await insertAgent(h.t.sql, { id: peer, handle: `${h.agentId}peer` });
  const agentRow = await h.store.createMessage({
    from: { agentId: peer },
    toAgentId: h.agentId,
    recipientIds: [h.agentId],
    body: "from an agent",
    urgent: false,
  });
  await h.rt.deliver(agentRow, { sender: "agent", fromLabel: "@peer" });
  await insertSchedule(h.t.sql, { id: `s-${h.agentId}`, targetAgentId: h.agentId });
  await insertScheduledMessage(h.t.sql, {
    id: `sm-${h.agentId}`,
    toAgentId: h.agentId,
    scheduleId: `s-${h.agentId}`,
  });
  const scheduledRow = await h.store.pendingRow(`sm-${h.agentId}`);
  await h.rt.deliver(scheduledRow, {
    sender: "agent",
    fromLabel: "@scheduler",
    reason: "scheduled",
  });
  const taskId = `task-${h.agentId}`;
  await h.t.sql`insert into tasks (id, title, created_by_id) values (${taskId}, 'Plan', 'u1')`;
  const taskRow = await h.store.createTaskMessage(h.t.db, {
    kind: "task_assigned",
    taskId,
    toAgentId: h.agentId,
    body: "@or assigned you T-1",
  });
  await h.rt.deliver(taskRow, { sender: "agent", fromLabel: "@brownie", reason: "task_message" });
  await h.rt.settled();

  expect(h.driver.last.sent).toHaveLength(written);
  const items = lastQueue();
  expect(items.map((i) => i.id)).toEqual(
    expect.arrayContaining([agentRow.id, scheduledRow.id, taskRow.id]),
  );
  expect(items).toHaveLength(4);
  expect(items.map((i) => i.waitReason)).toEqual(["paused", "paused", "paused", "paused"]);
});

test("a hibernated agent under a takeover is not woken by a message", async () => {
  await h.makeRuntime();
  await take();
  await h.send("hello");
  await h.rt.settled();
  // The wake goes to the Supervisor, which keeps it queued (supervisor.test.ts); a grant that reaches the agent anyway
  // is refused before the launch.
  expect(h.driver.starts).toHaveLength(0);
  expect((await events()).some((e) => e.type === "process_started")).toBe(false);
  expect(h.rt.queueItems().map((i) => i.body)).toEqual(["hello"]);
});

test("an agent under a takeover doesn't hibernate at its warm window", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    await h.makeRuntime({ warmWindowMinutes: 1 });
    await idle();
    expect(h.rt.hibernatable()).toBe(true);
    await take();
    expect(h.rt.hibernatable()).toBe(false);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await h.rt.settled();
    expect(h.driver.last.stopped).toBe(false);
    expect((await events()).some((e) => e.type === "hibernated")).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

test("status is paused while taken over, even with a turn open", async () => {
  await h.makeRuntime();
  await openTurn();
  expect(h.rt.live().status).toBe("working");
  await take();
  expect(h.rt.live().status).toBe("paused");
  expect(takeover()).toEqual({
    by: BY,
    name: "Or",
    since: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
    phase: "pausing",
    pausingFor: "turn",
  });
  expect(h.rt.takenOver()).toBe(true);
});

test("take over a hibernated agent is held at once and records viewport_takeover", async () => {
  await h.makeRuntime();
  const s = await take({ device: "iPhone" });
  expect(s.phase).toBe("held");
  expect(takeover()?.phase).toBe("held");
  expect(h.rt.live().status).toBe("paused");
  const evs = (await events()).filter((e) => e.type === "viewport_takeover");
  expect(evs).toEqual([{ type: "viewport_takeover", by: BY, device: "iPhone" }]);
});

test("Drive here records viewport_driver_moved with both devices and keeps the takeover", async () => {
  await h.makeRuntime();
  await take({ device: "MacBook · Chrome" });
  await h.rt.recordDriverMoved({ by: BY, from: "MacBook · Chrome", to: "iPhone · Safari" });
  const evs = (await events()).filter(
    (e) => e.type === "viewport_driver_moved" || e.type === "viewport_handback",
  );
  expect(evs).toEqual([
    { type: "viewport_driver_moved", by: BY, from: "MacBook · Chrome", to: "iPhone · Safari" },
  ]);
  expect(takeover()?.phase).toBe("held");
});

test("take over an agent that ran and then hibernated is held at once", async () => {
  await h.makeRuntime();
  await idle();
  expect(await h.rt.hibernate("warm_window")).toBe(true);
  await h.rt.settled();
  expect(h.driver.last.exited).toBe(true);
  // `stopping` outlives the exit until a fresh start: with no process left it is nothing to wait for.
  expect(await take()).toMatchObject({ phase: "held" });
  expect(takeover()?.pausingFor).toBeUndefined();
});

test("take over a stop_failed agent is held at once", async () => {
  await h.makeRuntime();
  await idle();
  const p = h.driver.last;
  p.stopResult = { code: null, signal: null, timedOut: true };
  p.emitExitOnStop = false;
  p.forceKill = async () => {
    throw new Error("EPERM");
  };
  await h.rt.hibernate("warm_window");
  await h.rt.settled();
  expect(h.rt.live()).toMatchObject({ status: "errored", errorKind: "stop_failed" });
  // Errored is quiet (spec §5.2): the process it couldn't stop is not a stop to wait for.
  expect(await take()).toMatchObject({ phase: "held" });
});

/** The next event's write fails (onJobFailure: errored `internal`, `deadProc`) and the process never exits. */
async function failJobKeepingProcess() {
  const p = h.driver.last;
  p.emitExitOnStop = false;
  const append = vi.spyOn(h.store, "append").mockRejectedValueOnce(new Error("db down"));
  try {
    p.emit(ev.text("x"));
    await h.rt.settled();
  } finally {
    append.mockRestore();
  }
  expect(h.rt.live()).toMatchObject({ status: "errored", errorKind: "internal" });
  expect(p.exited).toBe(false);
}

test("take over an agent errored before its session started is held at once", async () => {
  await h.makeRuntime();
  await h.send("go");
  await h.rt.settled();
  await failJobKeepingProcess();
  // Its open start and the batch written at it belong to a process that errored: nothing to wait for (spec §5.2).
  expect(await phaseAtTake()).toEqual(["held", undefined]);
});

test("take over an agent errored with a turn open is held at once", async () => {
  await h.makeRuntime();
  await openTurn();
  await failJobKeepingProcess();
  expect(await phaseAtTake()).toEqual(["held", undefined]);
  // The errored process is not interrupted: nothing it does is waited for.
  expect(h.driver.last.controls.map((c) => c.cmd)).not.toContain("interrupt");
});

test("stop and take over an agent errored with a task live is held at once, sending no stop_task", async () => {
  await h.makeRuntime();
  await idle();
  h.driver.last.emit(ev.background([{ taskId: "t1", kind: "shell", description: "npm run dev" }]));
  await h.rt.settled();
  await failJobKeepingProcess();
  const s = await take({ stopBackground: true });
  expect([s.phase, s.pausingFor]).toEqual(["held", undefined]);
  expect(h.driver.last.controls.map((c) => c.cmd)).not.toContain("stop_task");
});

test("take over an agent whose resume failed and whose process won't stop is held at once", async () => {
  await h.makeRuntime({ sessionId: "sess-1" });
  await h.send("go");
  await h.rt.settled();
  h.driver.last.emitExitOnStop = false;
  h.driver.last.emit({ type: "error", source: "resume", message: "Connection reset" });
  await h.rt.settled();
  expect(h.rt.live()).toMatchObject({ status: "errored", errorKind: "resume" });
  expect(h.driver.last.exited).toBe(false);
  expect(await phaseAtTake()).toEqual(["held", undefined]);
});

// Already quiet before the fix: the exit resets the start and turn state (onExited). The crash recovery's start fails,
// so no new process is live.
test.each([
  ["mid-start", () => h.send("go").then(() => h.rt.settled())],
  ["with a turn open", openTurn],
])("take over after a crash %s whose recovery can't start is held at once", async (_, before) => {
  await h.makeRuntime();
  await before();
  const p = h.driver.last;
  h.startError = new Error("no credential");
  p.exit(1);
  await h.rt.settled();
  expect(p.exited).toBe(true);
  expect(h.driver.last).toBe(p);
  expect(h.rt.live().status).toBe("errored");
  expect(await phaseAtTake()).toEqual(["held", undefined]);
});

test("a takeover whose viewport_takeover append fails is not left on", async () => {
  await h.makeRuntime();
  const append = vi.spyOn(h.store, "append").mockRejectedValueOnce(new Error("db down"));
  try {
    await expect(take()).rejects.toThrow("db down");
  } finally {
    append.mockRestore();
  }
  expect(h.rt.takenOver()).toBe(false);
  expect(takeover()).toBeUndefined();
});

test("a take over that fails after it was recorded ends cancelled and leaves the agent free to take over again", async () => {
  await h.makeRuntime();
  await openTurn();
  const seen: unknown[] = [];
  h.rt.onTakeover((_s, ended) => {
    if (ended) seen.push(ended);
  });
  const real = h.store.append.bind(h.store);
  const append = vi
    .spyOn(h.store, "append")
    .mockImplementation((agentId, turnId, event, tx) =>
      event.type === "control" && event.cmd === "interrupt"
        ? Promise.reject(new Error("db down"))
        : real(agentId, turnId, event, tx),
    );
  try {
    await expect(take()).rejects.toThrow("db down");
  } finally {
    append.mockRestore();
  }
  await h.rt.settled();

  expect(h.rt.takenOver()).toBe(false);
  expect(takeover()).toBeUndefined();
  expect(seen).toEqual([{ reason: "cancelled" }]);
  expect(
    (await events()).filter(
      (e) => e.type === "viewport_takeover" || e.type === "viewport_handback",
    ),
  ).toMatchObject([
    { type: "viewport_takeover", by: BY },
    { type: "viewport_handback", by: BY, driver: BY, reason: "cancelled" },
  ]);
  expect(await take()).toMatchObject({ phase: "held" }); // not refused driver_present
});

test("a stop and take over whose stop_task write fails ends cancelled and isn't left on", async () => {
  await h.makeRuntime();
  await idle();
  h.driver.last.emit(ev.background(TWO_TASKS));
  await h.rt.settled();
  const seen: unknown[] = [];
  h.rt.onTakeover((_s, ended) => {
    if (ended) seen.push(ended);
  });
  const control = vi.spyOn(h.driver.last, "control").mockRejectedValueOnce(new Error("pipe broke"));
  try {
    await expect(take({ stopBackground: true })).rejects.toThrow("pipe broke");
  } finally {
    control.mockRestore();
  }
  await h.rt.settled();

  expect(h.rt.takenOver()).toBe(false);
  expect(seen).toEqual([{ reason: "cancelled" }]);
  expect(
    (await events()).some((e) => e.type === "viewport_takeover" || e.type === "viewport_handback"),
  ).toBe(false); // never recorded, so nothing to close
  expect(await take()).toMatchObject({ phase: "held" });
});

test("take over with an open turn interrupts it and is held only after turn_end", async () => {
  await h.makeRuntime();
  await openTurn();
  const seen: [TakeoverState["phase"] | undefined, TakeoverState["pausingFor"]][] = [];
  h.rt.onTakeover((s) => seen.push([s?.phase, s?.pausingFor]));
  const s = await take();
  expect(s).toMatchObject({ phase: "pausing", pausingFor: "turn" });
  expect(h.driver.last.controls.map((c) => c.cmd)).toContain("interrupt");
  h.driver.last.emit(ev.end({ terminalReason: "aborted_streaming" }));
  await h.rt.settled();
  expect(takeover()).toMatchObject({ phase: "held" });
  expect(takeover()?.pausingFor).toBeUndefined();
  expect(seen).toEqual([
    ["pausing", "turn"],
    ["held", undefined],
  ]);
  expect(h.driver.last.stopped).toBe(false);
});

test("an unconfirmed interrupt leaves the takeover pausing on turn", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    await h.makeRuntime({ holdTimeoutMs: 10_000 });
    await openTurn();
    await take();
    await vi.advanceTimersByTimeAsync(11_000);
    await h.rt.settled();
    expect((await events()).some((e) => e.type === "interrupt_unconfirmed")).toBe(true);
    expect(takeover()).toMatchObject({ phase: "pausing", pausingFor: "turn" });
    expect(h.driver.last.stopped).toBe(false);
    expect(h.driver.last.sent).toHaveLength(1); // nothing queued behind the turn was written
  } finally {
    vi.useRealTimers();
  }
});

test("take over during a compaction waits for it, then holds", async () => {
  await h.makeRuntime();
  await idle();
  await h.rt.compact({ by: BY });
  await h.rt.settled();
  expect(h.driver.last.controls.map((c) => c.cmd)).toEqual(["compact"]);
  const s = await take();
  expect(s).toMatchObject({ phase: "pausing", pausingFor: "compaction" });
  expect(h.driver.last.controls.map((c) => c.cmd)).toEqual(["compact"]); // never interrupted
  h.driver.last.emit(ev.end({ command: "compact" }));
  await h.rt.settled();
  expect(takeover()).toMatchObject({ phase: "held" });
});

test("take over during a start is held once the process has started and is quiet", async () => {
  await h.makeRuntime();
  let open = () => {};
  h.prepareGate = new Promise<void>((r) => {
    open = r;
  });
  const sending = h.send("go");
  await h.prepared(1);
  const taking = take(); // queued behind the start's job
  open();
  await sending;
  expect(await taking).toMatchObject({ phase: "pausing", pausingFor: "start" });
  h.driver.last.emit(ev.session());
  await h.rt.settled();
  // The batch written at the start is about to open a turn: not quiet yet.
  expect(takeover()).toMatchObject({ phase: "pausing", pausingFor: "turn" });
  h.driver.last.emit(ev.turn());
  await h.rt.settled();
  expect(h.driver.last.controls.map((c) => c.cmd)).toContain("interrupt");
  h.driver.last.emit(ev.end({ terminalReason: "aborted_streaming" }));
  await h.rt.settled();
  expect(takeover()).toMatchObject({ phase: "held" });
});

test("a second take over is refused driver_present", async () => {
  await h.makeRuntime();
  await take();
  await expect(h.rt.beginTakeover({ by: "<@other01|sam>", name: "Sam" })).rejects.toMatchObject({
    code: "driver_present",
  });
  expect(takeover()?.by).toBe(BY);
  expect((await events()).filter((e) => e.type === "viewport_takeover")).toHaveLength(1);
});

test.each([
  [
    "archived",
    async () => {
      await h.t.sql`update agents set archived_at = now() where id = ${h.agentId}`;
      await h.rt.reload();
    },
  ],
  ["terminated", async () => h.rt.markTerminated({ committed: true })],
])("take over of an %s agent is refused agent_ended", async (_name, end) => {
  await h.makeRuntime();
  await end();
  await expect(take()).rejects.toMatchObject({ code: "agent_ended" });
  expect(h.rt.takenOver()).toBe(false);
  expect((await events()).some((e) => e.type === "viewport_takeover")).toBe(false);
});

test("a live shell refuses background_work with the task list", async () => {
  await h.makeRuntime();
  await idle();
  h.driver.last.emit(ev.background([{ taskId: "t1", kind: "shell", description: "npm run dev" }]));
  await h.rt.settled();
  await expect(take()).rejects.toMatchObject({
    code: "background_work",
    background: [{ taskId: "t1", description: "npm run dev", kind: "shell" }],
  });
  expect(h.rt.takenOver()).toBe(false);
  expect((await events()).some((e) => e.type === "viewport_takeover")).toBe(false);
});

test("an ambient task does not refuse", async () => {
  await h.makeRuntime();
  await idle();
  h.driver.last.emit(
    ev.background([{ taskId: "t2", kind: "shell", ambient: true, description: "watch" }]),
  );
  await h.rt.settled();
  expect(await take()).toMatchObject({ phase: "held" });
});

const TWO_TASKS = [
  { taskId: "t1", kind: "shell" as const, description: "npm run dev" },
  { taskId: "t2", kind: "monitor" as const, description: "tail logs" },
];
const stopTasks = () =>
  h.driver.last.controls.filter((c) => c.kind === "control" && c.cmd === "stop_task");
const pendingNotices = () =>
  h.t.sql<{ notice: string; body: string }[]>`
    select notice, body from messages where to_id = ${h.agentId} and kind = 'system' and state = 'pending'`;

test("stop and take over sends stop_task for each live task and holds once they finish", async () => {
  await h.makeRuntime();
  await idle();
  h.driver.last.emit(ev.cron("c1"), ev.background(TWO_TASKS));
  await h.rt.settled();
  const crons = h.rt.live().crons;
  expect(crons).toHaveLength(1);

  expect(await take({ stopBackground: true })).toMatchObject({
    phase: "pausing",
    pausingFor: "tasks",
  });
  expect(stopTasks()).toEqual([
    { kind: "control", cmd: "stop_task", arg: "t1" },
    { kind: "control", cmd: "stop_task", arg: "t2" },
  ]);
  h.driver.last.emit(ev.taskFinished("t1", "stopped"));
  await h.rt.settled();
  expect(takeover()).toMatchObject({ phase: "pausing", pausingFor: "tasks" });
  h.driver.last.emit(ev.taskFinished("t2", "stopped"));
  await h.rt.settled();

  expect(takeover()).toMatchObject({ phase: "held" });
  expect(takeover()?.pausingFor).toBeUndefined();
  expect((await events()).filter((e) => e.type === "viewport_takeover")).toEqual([
    { type: "viewport_takeover", by: BY, stoppedBackground: ["npm run dev", "tail logs"] },
  ]);
  expect(h.driver.last.stopped).toBe(false);
  expect(h.driver.starts).toHaveLength(1);
  expect(h.rt.live().crons).toEqual(crons);
});

test("a task that doesn't finish in 10s refuses stop_failed and clears the takeover", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    await h.makeRuntime();
    await idle();
    h.driver.last.emit(ev.background(TWO_TASKS));
    await h.rt.settled();
    const seen: unknown[] = [];
    h.rt.onTakeover((_s, ended) => {
      if (ended) seen.push(ended);
    });
    await take({ stopBackground: true });
    await h.send("while stopping");
    await h.rt.settled();
    const written = h.driver.last.sent.length;

    await vi.advanceTimersByTimeAsync(9_000);
    await h.rt.settled();
    expect(h.rt.takenOver()).toBe(true);
    await vi.advanceTimersByTimeAsync(1_500);
    await h.rt.settled();

    expect(seen).toEqual([
      {
        refused: "stop_failed",
        background: [
          { taskId: "t1", description: "npm run dev", kind: "shell" },
          { taskId: "t2", description: "tail logs", kind: "monitor" },
        ],
      },
    ]);
    expect(h.rt.takenOver()).toBe(false);
    expect(takeover()).toBeUndefined();
    expect(h.rt.live().status).not.toBe("paused");
    expect(h.driver.last.sent.length).toBe(written + 1); // the held message is written now
    expect(JSON.stringify(h.driver.last.sent.at(-1))).toContain("while stopping");
    const evs = await events();
    expect(evs.some((e) => e.type === "viewport_takeover")).toBe(false);
    expect(evs.some((e) => e.type === "viewport_tasks_stopped")).toBe(false); // none stopped
    expect(evs.some((e) => e.type === "viewport_handback")).toBe(false); // and none skipped
    expect(await pendingNotices()).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

test("on stop_failed the tasks that did stop are recorded and the agent is told", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    await h.makeRuntime();
    await idle();
    h.driver.last.emit(ev.background(TWO_TASKS));
    await h.rt.settled();
    const seen: unknown[] = [];
    h.rt.onTakeover((_s, ended) => {
      if (ended) seen.push(ended);
    });
    await take({ stopBackground: true });
    h.driver.last.emit(ev.taskFinished("t1", "stopped"));
    await h.rt.settled();
    await vi.advanceTimersByTimeAsync(10_500);
    await h.rt.settled();

    expect(h.rt.takenOver()).toBe(false);
    // The refusal names only the task that didn't stop.
    expect(seen).toEqual([
      {
        refused: "stop_failed",
        background: [{ taskId: "t2", description: "tail logs", kind: "monitor" }],
      },
    ]);
    expect((await events()).filter((e) => e.type === "viewport_tasks_stopped")).toEqual([
      { type: "viewport_tasks_stopped", by: BY, tasks: ["npm run dev"], tookOver: false },
    ]);
    // Written in the notice's transaction, then published as any row is.
    expect(
      h.frames.some(
        (f) => f.type === "session_event" && f.event.event.type === "viewport_tasks_stopped",
      ),
    ).toBe(true);
    const body =
      "Or stopped `npm run dev` to take over your browser; the takeover didn't go ahead.";
    expect(await pendingNotices()).toEqual([{ notice: "viewport_tasks_stopped", body }]);
    // Passive: it isn't written on its own, and rides along with the next delivery.
    const written = h.driver.last.sent.length;
    await h.rt.settled();
    expect(h.driver.last.sent.length).toBe(written);
    await h.send("next");
    await h.rt.settled();
    const batch = JSON.stringify(h.driver.last.sent.at(-1));
    expect(batch).toContain("Or stopped `npm run dev` to take over your browser");
    expect(batch).toContain("next");
  } finally {
    vi.useRealTimers();
  }
});

test("a stop and take over whose viewport_takeover append fails is refused and still records what it stopped", async () => {
  await h.makeRuntime();
  await idle();
  h.driver.last.emit(ev.background(TWO_TASKS));
  await h.rt.settled();
  const seen: unknown[] = [];
  h.rt.onTakeover((_s, ended) => {
    if (ended) seen.push(ended);
  });
  await take({ stopBackground: true });
  const real = h.store.append.bind(h.store);
  const append = vi
    .spyOn(h.store, "append")
    .mockImplementation((agentId, turnId, event, tx) =>
      event.type === "viewport_takeover"
        ? Promise.reject(new Error("db down"))
        : real(agentId, turnId, event, tx),
    );
  try {
    h.driver.last.emit(ev.taskFinished("t1", "stopped"), ev.taskFinished("t2", "stopped"));
    await h.rt.settled();
  } finally {
    append.mockRestore();
  }

  expect(h.rt.takenOver()).toBe(false);
  expect(seen).toEqual([{ refused: "stop_failed", background: [] }]);
  const evs = await events();
  expect(evs.some((e) => e.type === "viewport_takeover")).toBe(false);
  expect(evs.filter((e) => e.type === "viewport_tasks_stopped")).toEqual([
    {
      type: "viewport_tasks_stopped",
      by: BY,
      tasks: ["npm run dev", "tail logs"],
      tookOver: false,
    },
  ]);
  expect(await pendingNotices()).toEqual([
    {
      notice: "viewport_tasks_stopped",
      body: "Or stopped `npm run dev`, `tail logs` to take over your browser; the takeover didn't go ahead.",
    },
  ]);
});

// A plain takeover pausing on tasks that started under it: begun mid-turn, the turn launched them before its interrupt.
async function pausingOnTasks(o: Parameters<typeof h.makeRuntime>[0] = {}) {
  await h.makeRuntime(o);
  await openTurn();
  await take();
  h.driver.last.emit(ev.background(TWO_TASKS));
  h.driver.last.emit(ev.end({ terminalReason: "aborted_streaming" }));
  await h.rt.settled();
  expect(takeover()).toMatchObject({ phase: "pausing", pausingFor: "tasks" });
}
const takeoverRows = async () =>
  (await events()).filter((e) =>
    ["viewport_takeover", "viewport_tasks_stopped", "viewport_handback"].includes(e.type),
  );

test("an upgrade while pausing stops the tasks and reaches held with no cancel notice", async () => {
  await pausingOnTasks();
  const seen: unknown[] = [];
  h.rt.onTakeover((s, ended) => seen.push(ended ?? s?.phase));
  const written = h.driver.last.sent.length;

  expect(await take({ stopBackground: true })).toMatchObject({
    by: BY,
    phase: "pausing",
    pausingFor: "tasks",
  });
  expect(stopTasks()).toEqual([
    { kind: "control", cmd: "stop_task", arg: "t1" },
    { kind: "control", cmd: "stop_task", arg: "t2" },
  ]);
  h.driver.last.emit(ev.taskFinished("t1", "stopped"), ev.taskFinished("t2", "stopped"));
  await h.rt.settled();

  expect(takeover()).toMatchObject({ phase: "held" });
  expect(seen).toEqual(["held"]); // no cancelled end, no second begin
  // One takeover row; the stop is recorded by its own row. No hand-back.
  expect(await takeoverRows()).toEqual([
    { type: "viewport_takeover", by: BY },
    { type: "viewport_tasks_stopped", by: BY, tasks: ["npm run dev", "tail logs"], tookOver: true },
  ]);
  expect(await pendingNotices()).toEqual([]);
  expect(h.driver.last.sent.length).toBe(written); // nothing flushed
  expect(h.driver.starts).toHaveLength(1);
  expect(h.driver.last.stopped).toBe(false);

  // The hand-back names what the upgrade stopped.
  await handBack();
  await h.rt.settled();
  const [first] = bodies(h.driver.last.sent.at(-1));
  expect(first).toMatch(
    new RegExp(
      `^Or finished at your browser\\. ${PAUSED} These background tasks were stopped: \`npm run dev\`, \`tail logs\`\\. Or stopped them to take over your browser\\.$`,
    ),
  );
});

test("an upgrade from another user is refused driver_present", async () => {
  await pausingOnTasks();
  await expect(
    h.rt.beginTakeover({ by: "<@other01|sam>", name: "Sam", stopBackground: true }),
  ).rejects.toMatchObject({ code: "driver_present" });
  expect(stopTasks()).toEqual([]);
  expect(takeover()).toMatchObject({ by: BY, phase: "pausing", pausingFor: "tasks" });
});

test("a second take over by the same driver without stopBackground is still refused driver_present", async () => {
  await pausingOnTasks();
  await expect(take()).rejects.toMatchObject({ code: "driver_present" });
  expect(stopTasks()).toEqual([]);
});

test("a repeated upgrade is idempotent: one stop_task per task and one stop_failed", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    await pausingOnTasks();
    const seen = endedSeen();
    const first = await take({ stopBackground: true });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await take({ stopBackground: true })).toEqual(first);
    expect(stopTasks()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(5_500); // 10 s after the first upgrade
    await h.rt.settled();
    expect(seen).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_000);
    await h.rt.settled();
    expect(seen).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

test("stop_failed after an upgrade ends the takeover as a fresh one, and closes its recorded row", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    await pausingOnTasks();
    const seen = endedSeen();
    await take({ stopBackground: true });
    h.driver.last.emit(ev.taskFinished("t1", "stopped"));
    await h.rt.settled();
    await vi.advanceTimersByTimeAsync(10_500);
    await h.rt.settled();

    expect(h.rt.takenOver()).toBe(false);
    expect(seen).toEqual([
      {
        refused: "stop_failed",
        background: [{ taskId: "t2", description: "tail logs", kind: "monitor" }],
      },
    ]);
    expect(await takeoverRows()).toMatchObject([
      { type: "viewport_takeover", by: BY },
      { type: "viewport_tasks_stopped", by: BY, tasks: ["npm run dev"], tookOver: false },
      { type: "viewport_handback", by: BY, driver: BY, reason: "stop_failed" },
    ]);
    expect(await pendingNotices()).toEqual([
      {
        notice: "viewport_tasks_stopped",
        body: "Or stopped `npm run dev` to take over your browser; the takeover didn't go ahead.",
      },
    ]);
  } finally {
    vi.useRealTimers();
  }
});

/** What boot reconcile (§5.7) would list for the agent's open takeover. */
async function bootSince() {
  const open = (await h.store.openTakeovers()).find((o) => o.agentId === h.agentId);
  if (!open) throw new Error("no open takeover");
  return h.store.viewportSinceTakeover(h.agentId, open.seq);
}
const HHMM_RE = "\\d\\d:\\d\\d"; // as HHMM below, needed before it is defined
const SKIPPED_CRON = `Skipped while you were paused: every 5 minutes at ${HHMM_RE}\\. Catch up on anything you need\\.`;
/** A cron fires under the takeover (`stopping` or pausing): its turn is interrupted and recorded. */
async function cronFires() {
  h.driver.last.emit(ev.turn());
  await h.rt.settled();
  h.driver.last.emit(ev.end({ terminalReason: "aborted_streaming", originKind: "cron" }));
  await h.rt.settled();
  expect(await interruptedRows()).toHaveLength(1);
}
/** After a refused stop, the remaining tasks end, a new takeover is held and left open (as at a crash). */
async function laterOpenTakeover(remaining: string[]) {
  h.driver.last.emit(...remaining.map((id) => ev.taskFinished(id, "stopped")));
  await h.rt.settled();
  expect(await take()).toMatchObject({ phase: "held" });
}

test("a fresh stop_failed lists the turns it skipped in its notice, with what stopped, and boot doesn't re-list them", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    await h.makeRuntime();
    await idle();
    h.driver.last.emit(
      ev.cron("c1", { humanSchedule: "every 5 minutes" }),
      ev.background(TWO_TASKS),
    );
    await h.rt.settled();
    await take({ stopBackground: true });
    await cronFires();
    h.driver.last.emit(ev.taskFinished("t1", "stopped"));
    await h.rt.settled();
    await vi.advanceTimersByTimeAsync(10_500); // stop_failed
    await h.rt.settled();

    expect(h.rt.takenOver()).toBe(false);
    const notices = await pendingNotices();
    expect(notices).toHaveLength(1);
    expect(notices[0]?.notice).toBe("viewport_tasks_stopped");
    expect(notices[0]?.body).toMatch(
      new RegExp(
        `^Or stopped \`npm run dev\` to take over your browser; the takeover didn't go ahead\\. ${SKIPPED_CRON}$`,
      ),
    );
    // The tasks-stopped row bounds the boot list; no closing row is needed.
    expect(await takeoverRows()).toEqual([
      { type: "viewport_tasks_stopped", by: BY, tasks: ["npm run dev"], tookOver: false },
    ]);
    await laterOpenTakeover(["t2"]);
    expect((await bootSince()).skipped).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

test("a fresh stop_failed that stopped nothing but skipped a turn sends the notice and closes with a stop_failed row", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    await h.makeRuntime();
    await idle();
    h.driver.last.emit(
      ev.cron("c1", { humanSchedule: "every 5 minutes" }),
      ev.background(TWO_TASKS),
    );
    await h.rt.settled();
    await take({ stopBackground: true });
    await cronFires();
    await vi.advanceTimersByTimeAsync(10_500); // stop_failed, no task stopped
    await h.rt.settled();

    expect(h.rt.takenOver()).toBe(false);
    const notices = await pendingNotices();
    expect(notices).toHaveLength(1);
    expect(notices[0]?.notice).toBe("viewport_tasks_stopped");
    expect(notices[0]?.body).toMatch(
      new RegExp(
        `^Or started to take over your browser; the takeover didn't go ahead\\. ${SKIPPED_CRON}$`,
      ),
    );
    // No takeover row was written: the closing row alone bounds what a later boot lists.
    expect(await takeoverRows()).toMatchObject([
      { type: "viewport_handback", by: BY, driver: BY, reason: "stop_failed" },
    ]);
    // Passive: nothing is written on its own.
    const written = h.driver.last.sent.length;
    await h.rt.settled();
    expect(h.driver.last.sent.length).toBe(written);

    await laterOpenTakeover(["t1", "t2"]);
    expect((await bootSince()).skipped).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

test("an upgraded stop_failed lists the turns its takeover skipped, and boot doesn't re-list them", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    await pausingOnTasks();
    await cronFires(); // while pausing, before the upgrade
    await take({ stopBackground: true });
    h.driver.last.emit(ev.taskFinished("t1", "stopped"));
    await h.rt.settled();
    await vi.advanceTimersByTimeAsync(10_500);
    await h.rt.settled();

    expect(h.rt.takenOver()).toBe(false);
    const notices = await pendingNotices();
    expect(notices).toHaveLength(1);
    expect(notices[0]?.body).toMatch(
      new RegExp(
        `^Or stopped \`npm run dev\` to take over your browser; the takeover didn't go ahead\\. Skipped while you were paused: a self-started turn at ${HHMM_RE}\\. Catch up on anything you need\\.$`,
      ),
    );
    await laterOpenTakeover(["t2"]);
    expect((await bootSince()).skipped).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

test("an upgraded stop_failed that stopped nothing still tells the agent the turns it skipped", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    await pausingOnTasks();
    await cronFires();
    await take({ stopBackground: true });
    await vi.advanceTimersByTimeAsync(10_500);
    await h.rt.settled();

    const notices = await pendingNotices();
    expect(notices).toHaveLength(1);
    expect(notices[0]?.body).toMatch(
      new RegExp(
        `^Or started to take over your browser; the takeover didn't go ahead\\. Skipped while you were paused: a self-started turn at ${HHMM_RE}\\. Catch up on anything you need\\.$`,
      ),
    );
    expect(await takeoverRows()).toMatchObject([
      { type: "viewport_takeover" },
      { type: "viewport_handback", reason: "stop_failed" },
    ]);
  } finally {
    vi.useRealTimers();
  }
});

/**
 * A fresh Stop and take over that skips a cron's turn and fails `stop_failed` (t2 never stops; t1 stops when `stopOne`),
 * with the tasks-stopped append or the notice's insert rejected.
 */
async function freshStopFailsWith(failing: "tasks_stopped" | "notice", stopOne: boolean) {
  await h.makeRuntime();
  await idle();
  h.driver.last.emit(ev.cron("c1", { humanSchedule: "every 5 minutes" }), ev.background(TWO_TASKS));
  await h.rt.settled();
  await take({ stopBackground: true });
  await cronFires();
  if (stopOne) {
    h.driver.last.emit(ev.taskFinished("t1", "stopped"));
    await h.rt.settled();
  }
  const realAppend = h.store.append.bind(h.store);
  const append = vi
    .spyOn(h.store, "append")
    .mockImplementation((agentId, turnId, event, tx) =>
      failing === "tasks_stopped" && event.type === "viewport_tasks_stopped"
        ? Promise.reject(new Error("db down"))
        : realAppend(agentId, turnId, event, tx),
    );
  const realInsert = h.store.insertNotice.bind(h.store);
  const insert = vi
    .spyOn(h.store, "insertNotice")
    .mockImplementation((m, tx) =>
      failing === "notice" && m.notice === "viewport_tasks_stopped"
        ? Promise.reject(new Error("db down"))
        : realInsert(m, tx),
    );
  try {
    await vi.advanceTimersByTimeAsync(10_500); // stop_failed
    await h.rt.settled();
  } finally {
    append.mockRestore();
    insert.mockRestore();
  }
  expect(h.rt.takenOver()).toBe(false);
}

for (const [failing, stopOne] of [
  ["tasks_stopped", true],
  ["notice", true],
  ["notice", false],
] as const)
  test(`a fresh stop_failed whose ${failing} write fails (${stopOne ? "a task stopped" : "nothing stopped"}) writes no bound: boot still lists the skipped turn`, async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      await freshStopFailsWith(failing, stopOne);
      // The agent wasn't told, so nothing may stop a later boot from listing the turn.
      expect(await takeoverRows()).toEqual([]);
      expect(await pendingNotices()).toEqual([]);
      const open = (await h.store.openTakeovers()).find((o) => o.agentId === h.agentId);
      expect(open).toBeUndefined();
      // As a later takeover left open at a crash: boot's list starts before the skipped turn.
      await h.store.append(h.agentId, null, { type: "viewport_takeover", by: BY });
      expect((await bootSince()).skipped).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

test("two stop_failed notices pending at once are both kept: the second doesn't overwrite the first", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    await h.makeRuntime();
    await idle();
    h.driver.last.emit(
      ev.cron("c1", { humanSchedule: "every 5 minutes" }),
      ev.background(TWO_TASKS),
    );
    await h.rt.settled();
    // First: t1 stops, t2 doesn't, a cron's turn skipped.
    await take({ stopBackground: true });
    await cronFires();
    h.driver.last.emit(ev.taskFinished("t1", "stopped"));
    await h.rt.settled();
    await vi.advanceTimersByTimeAsync(10_500);
    await h.rt.settled();
    expect(h.rt.takenOver()).toBe(false);
    // Second, a minute later: t3 stops, t2 still doesn't, another self-started turn skipped.
    await vi.advanceTimersByTimeAsync(60_000);
    h.driver.last.emit(ev.taskStarted("t3", { description: "build" }));
    await h.rt.settled();
    await take({ stopBackground: true });
    h.driver.last.emit(ev.turn());
    await h.rt.settled();
    h.driver.last.emit(ev.end({ terminalReason: "aborted_streaming", originKind: "cron" }));
    await h.rt.settled();
    h.driver.last.emit(ev.taskFinished("t3", "stopped"));
    await h.rt.settled();
    await vi.advanceTimersByTimeAsync(10_500);
    await h.rt.settled();
    expect(h.rt.takenOver()).toBe(false);

    const notices = await pendingNotices();
    expect(notices.map((n) => n.notice)).toEqual([
      "viewport_tasks_stopped",
      "viewport_tasks_stopped",
    ]);
    const bodies = notices.map((n) => n.body).sort();
    expect(bodies[0]).toMatch(new RegExp(`^Or stopped \`build\` .* ${SKIPPED_CRON}$`));
    expect(bodies[1]).toMatch(new RegExp(`^Or stopped \`npm run dev\` .* ${SKIPPED_CRON}$`));
    // Both reach the agent, in the order they happened, with the next delivery.
    await h.send("next");
    await h.rt.settled();
    const batch = JSON.stringify(h.driver.last.sent.at(-1));
    const first = batch.indexOf("Or stopped `npm run dev`");
    const second = batch.indexOf("Or stopped `build`");
    expect(first).toBeGreaterThan(-1);
    expect(second).toBeGreaterThan(first);
  } finally {
    vi.useRealTimers();
  }
});

/** An upgrade whose stop fails (t2 never stops), with `failing` rows' appends rejected. */
async function upgradeStopFailsWith(failing: string) {
  await pausingOnTasks();
  const seen = endedSeen();
  await take({ stopBackground: true });
  h.driver.last.emit(ev.taskFinished("t1", "stopped"));
  await h.rt.settled();
  const real = h.store.append.bind(h.store);
  const append = vi
    .spyOn(h.store, "append")
    .mockImplementation((agentId, turnId, event, tx) =>
      event.type === failing
        ? Promise.reject(new Error("db down"))
        : real(agentId, turnId, event, tx),
    );
  try {
    await vi.advanceTimersByTimeAsync(10_500);
    await h.rt.settled();
  } finally {
    append.mockRestore();
  }
  return seen;
}

test("a failed closing row after an upgrade's stop_failed is best effort: the agent isn't errored", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    const seen = await upgradeStopFailsWith("viewport_handback");
    expect(h.rt.takenOver()).toBe(false);
    expect(seen).toHaveLength(1);
    expect(h.rt.live().status).not.toBe("errored");
    expect(h.driver.last.stopped).toBe(false);
    // Left open for boot to close.
    expect(await takeoverRows()).toMatchObject([
      { type: "viewport_takeover" },
      { type: "viewport_tasks_stopped", tasks: ["npm run dev"], tookOver: false },
    ]);
    expect(await pendingNotices()).toMatchObject([{ notice: "viewport_tasks_stopped" }]);
  } finally {
    vi.useRealTimers();
  }
});

test("a failed tasks-stopped row after an upgrade's stop_failed still closes the takeover's row", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    const seen = await upgradeStopFailsWith("viewport_tasks_stopped");
    expect(h.rt.takenOver()).toBe(false);
    expect(seen).toHaveLength(1);
    expect(await takeoverRows()).toMatchObject([
      { type: "viewport_takeover" },
      { type: "viewport_handback", reason: "stop_failed" },
    ]);
  } finally {
    vi.useRealTimers();
  }
});

test("an upgrade while the interrupt is still pending stops the tasks and holds once the turn ends too", async () => {
  await h.makeRuntime();
  await openTurn();
  await take();
  h.driver.last.emit(ev.background(TWO_TASKS));
  await h.rt.settled();
  expect(takeover()).toMatchObject({ phase: "pausing", pausingFor: "turn" });

  expect(await take({ stopBackground: true })).toMatchObject({ pausingFor: "turn" });
  expect(interrupts()).toHaveLength(1); // no second interrupt
  expect(stopTasks()).toHaveLength(2);
  h.driver.last.emit(ev.taskFinished("t1", "stopped"), ev.taskFinished("t2", "stopped"));
  await h.rt.settled();
  expect(takeover()).toMatchObject({ phase: "pausing", pausingFor: "turn" });
  h.driver.last.emit(ev.end({ terminalReason: "aborted_streaming" }));
  await h.rt.settled();
  expect(takeover()).toMatchObject({ phase: "held" });
  expect(await takeoverRows()).toEqual([
    { type: "viewport_takeover", by: BY },
    { type: "viewport_tasks_stopped", by: BY, tasks: ["npm run dev", "tail logs"], tookOver: true },
  ]);
});

test("an upgrade with no task live any more is a no-op", async () => {
  await h.makeRuntime();
  await openTurn();
  await take();
  expect(await take({ stopBackground: true })).toMatchObject({
    phase: "pausing",
    pausingFor: "turn",
  });
  expect(stopTasks()).toEqual([]);
  h.driver.last.emit(ev.end({ terminalReason: "aborted_streaming" }));
  await h.rt.settled();
  expect(takeover()).toMatchObject({ phase: "held" });
  expect(await takeoverRows()).toEqual([{ type: "viewport_takeover", by: BY }]);
});

test("an upgrade that arrives once the takeover is held is refused driver_present and stops nothing", async () => {
  await pausingOnTasks();
  // The tasks end on their own and the takeover is held before the upgrade's job runs.
  h.driver.last.emit(ev.taskFinished("t1"), ev.taskFinished("t2"));
  await h.rt.settled();
  expect(takeover()).toMatchObject({ phase: "held" });
  await expect(take({ stopBackground: true })).rejects.toMatchObject({ code: "driver_present" });
  expect(stopTasks()).toEqual([]);
  // A task started under the held takeover isn't stopped either: held is never ended by a stop_failed.
  h.driver.last.emit(ev.background(TWO_TASKS.slice(0, 1)));
  await h.rt.settled();
  await expect(take({ stopBackground: true })).rejects.toMatchObject({ code: "driver_present" });
  expect(stopTasks()).toEqual([]);
  expect(await takeoverRows()).toEqual([{ type: "viewport_takeover", by: BY }]);
});

test("an upgrade racing the tasks' own end leaves no task live and records the stop once", async () => {
  await pausingOnTasks();
  // Same tick: the tasks' end and the upgrade are queued together; the upgrade's job runs first.
  h.driver.last.emit(ev.taskFinished("t1"), ev.taskFinished("t2"));
  expect(await take({ stopBackground: true })).toMatchObject({ phase: "pausing" });
  await h.rt.settled();
  expect(takeover()).toMatchObject({ phase: "held" });
  expect(stopTasks()).toHaveLength(2);
  expect(await takeoverRows()).toEqual([
    { type: "viewport_takeover", by: BY },
    { type: "viewport_tasks_stopped", by: BY, tasks: ["npm run dev", "tail logs"], tookOver: true },
  ]);
});

const interruptedRows = async () =>
  (await events()).filter((e) => e.type === "viewport_turn_interrupted");
const interrupts = () => h.driver.last.controls.filter((c) => c.cmd === "interrupt");

test("a self-started turn under a held takeover is interrupted and recorded", async () => {
  await h.makeRuntime();
  await idle();
  h.driver.last.emit(ev.cron("c1", { humanSchedule: "every 5 minutes" }));
  await h.rt.settled();
  expect(await take()).toMatchObject({ phase: "held" });
  expect(interrupts()).toHaveLength(0);

  h.driver.last.emit(ev.turn()); // the cron fired
  await h.rt.settled();
  expect(interrupts()).toHaveLength(1);
  expect(await interruptedRows()).toEqual([
    {
      type: "viewport_turn_interrupted",
      cause: "cron",
      by: BY,
      cron: { id: "c1", humanSchedule: "every 5 minutes" },
    },
  ]);
  expect(h.rt.live().status).toBe("paused");
  h.driver.last.emit(ev.end({ terminalReason: "aborted_streaming", originKind: "cron" }));
  await h.rt.settled();
  expect(takeover()).toMatchObject({ phase: "held" });
  expect(h.rt.live().status).toBe("paused");
  expect(await interruptedRows()).toHaveLength(1); // once per interrupted turn
  expect(h.driver.last.sent).toHaveLength(1); // nothing written to the agent
});

test("a self-started turn with no cron and no finished task is recorded as unknown", async () => {
  await h.makeRuntime();
  await idle();
  await take();
  h.driver.last.emit(ev.turn());
  await h.rt.settled();
  expect(interrupts()).toHaveLength(1);
  expect(await interruptedRows()).toEqual([
    { type: "viewport_turn_interrupted", cause: "unknown", by: BY },
  ]);
  expect(h.rt.live().status).toBe("paused");
});

test("with more than one cron live, the cron isn't named", async () => {
  await h.makeRuntime();
  await idle();
  h.driver.last.emit(ev.cron("c1"), ev.cron("c2", { humanSchedule: "hourly" }));
  await h.rt.settled();
  await take();
  h.driver.last.emit(ev.turn());
  await h.rt.settled();
  expect(await interruptedRows()).toEqual([
    { type: "viewport_turn_interrupted", cause: "cron", by: BY },
  ]);
});

test("a task's notification turn opened while the takeover is still pausing is interrupted and recorded as task", async () => {
  await h.makeRuntime();
  await idle();
  h.driver.last.emit(ev.cron("c1"), ev.background(TWO_TASKS));
  await h.rt.settled();
  await take({ stopBackground: true });
  h.driver.last.emit(ev.taskFinished("t1", "stopped"));
  await h.rt.settled();
  expect(takeover()).toMatchObject({ phase: "pausing", pausingFor: "tasks" });

  h.driver.last.emit(ev.turn()); // t1's notification turn, t2 still stopping
  await h.rt.settled();
  expect(interrupts()).toHaveLength(1);
  expect(await interruptedRows()).toEqual([
    { type: "viewport_turn_interrupted", cause: "task", by: BY },
  ]);
  expect(h.rt.live().status).toBe("paused");
  h.driver.last.emit(
    ev.end({ terminalReason: "aborted_streaming", originKind: "task-notification" }),
    ev.taskFinished("t2", "stopped"),
  );
  await h.rt.settled();
  expect(takeover()).toMatchObject({ phase: "held" });

  // t2's notification turn, now held: still a task's.
  h.driver.last.emit(ev.turn());
  await h.rt.settled();
  expect(interrupts()).toHaveLength(2);
  h.driver.last.emit(
    ev.end({ terminalReason: "aborted_streaming", originKind: "task-notification" }),
  );
  await h.rt.settled();
  // No task finished since: the next one is the cron's.
  h.driver.last.emit(ev.turn());
  await h.rt.settled();
  expect(interrupts()).toHaveLength(3);
  expect(
    (await interruptedRows()).map((e) => e.type === "viewport_turn_interrupted" && e.cause),
  ).toEqual(["task", "task", "cron"]);
  expect(h.rt.live().status).toBe("paused");
});

test("when two tasks finish before the first notification turn opens, both notification turns are recorded as task", async () => {
  await h.makeRuntime();
  await idle();
  h.driver.last.emit(ev.cron("c1", { humanSchedule: "every 5 minutes" }), ev.background(TWO_TASKS));
  await h.rt.settled();
  await take({ stopBackground: true });
  h.driver.last.emit(ev.taskFinished("t1", "stopped"), ev.taskFinished("t2", "stopped"));
  await h.rt.settled();
  expect(takeover()).toMatchObject({ phase: "held" });

  for (let i = 0; i < 2; i++) {
    h.driver.last.emit(ev.turn());
    h.driver.last.emit(
      ev.end({ terminalReason: "aborted_streaming", originKind: "task-notification" }),
    );
    await h.rt.settled();
  }
  h.driver.last.emit(ev.turn()); // both notifications delivered: the next one is the cron's
  await h.rt.settled();

  expect(interrupts()).toHaveLength(3);
  expect(await interruptedRows()).toEqual([
    { type: "viewport_turn_interrupted", cause: "task", by: BY },
    { type: "viewport_turn_interrupted", cause: "task", by: BY },
    {
      type: "viewport_turn_interrupted",
      cause: "cron",
      by: BY,
      cron: { id: "c1", humanSchedule: "every 5 minutes" },
    },
  ]);
  expect(h.rt.live().status).toBe("paused");
});

test("a command written before the takeover that ends with no turn (a local one) leaves the next self-started turn recorded", async () => {
  await h.makeRuntime();
  await idle();
  await h.rt.rawInput({ text: "/cost", userId: "u1", by: "<@or>" });
  await h.rt.settled();
  expect(await take()).toMatchObject({ phase: "held" });
  h.driver.last.emit(ev.end({ command: "cost" })); // a local command: a turn end with no turn_started
  await h.rt.settled();

  h.driver.last.emit(ev.turn());
  await h.rt.settled();
  expect(interrupts()).toHaveLength(1);
  expect(await interruptedRows()).toEqual([
    { type: "viewport_turn_interrupted", cause: "unknown", by: BY },
  ]);
});

test("the turn of a batch written before the takeover is interrupted but not recorded as self-started", async () => {
  await h.makeRuntime();
  await idle();
  await h.send("before");
  await h.rt.settled();
  expect(await take()).toMatchObject({ phase: "pausing", pausingFor: "turn" });
  h.driver.last.emit(ev.turn());
  await h.rt.settled();
  expect(interrupts()).toHaveLength(1);
  expect(await interruptedRows()).toEqual([]);
});

test("a command written before the takeover whose turn opens once held is interrupted and not recorded; the next self-started turn is", async () => {
  await h.makeRuntime();
  await idle();
  await h.rt.rawInput({ text: "/code-review secret-arg", userId: "u1", by: "<@or>" });
  await h.rt.settled();
  expect(h.driver.last.writes.filter((w) => w.kind === "raw")).toHaveLength(1);
  expect(await take()).toMatchObject({ phase: "held" }); // the command's barrier ended at Take over

  h.driver.last.emit(ev.turn()); // the command's turn, late
  await h.rt.settled();
  expect(interrupts()).toHaveLength(1);
  expect(await interruptedRows()).toEqual([]);
  expect(h.rt.live().status).toBe("paused");
  h.driver.last.emit(ev.end({ terminalReason: "aborted_streaming" }));
  await h.rt.settled();

  h.driver.last.emit(ev.turn());
  await h.rt.settled();
  expect(interrupts()).toHaveLength(2);
  expect(await interruptedRows()).toEqual([
    { type: "viewport_turn_interrupted", cause: "unknown", by: BY },
  ]);
  expect(JSON.stringify(await interruptedRows())).not.toContain("secret-arg");
});

test("Codex: take over with an open turn sends turn interrupt", async () => {
  const fake = createFakeCodex({ scenario: "interrupt" });
  onTestFinished(() => fake.cleanup());
  const stateDir = mkdtempSync(path.join(tmpdir(), "takeover-codex-state-"));
  const cwd = mkdtempSync(path.join(tmpdir(), "takeover-codex-"));
  tmpDirs.push(stateDir, cwd);
  const codex = createCodexAdapter({
    bins: { host: fake.bin, docker: fake.bin },
    stateDir,
  });
  try {
    await h.makeRuntime({
      harnesses: createHarnessRegistry([codex]),
      transport: localTransport,
      spec: (a) => ({
        ...okSpec(a),
        cwd,
        bin: fake.bin,
        env: { PATH: process.env.PATH ?? "" },
        harness: { id: "codex", permissionMode: "bypass" },
      }),
    });
    await h.rt.settled();
    await h.t
      .sql`update credentials set kind = 'api_key', harness = 'codex' where id = ${`cred-${h.agentId}`}`;
    await h.send("Run something long.");
    await vi.waitFor(() => expect(h.rt.live().turnOpen).toBe(true), { timeout: 20_000 });
    expect(await take()).toMatchObject({ phase: "pausing", pausingFor: "turn" });
    await vi.waitFor(
      () =>
        expect(fake.log().some((l) => l.kind === "rpc" && l.method === "turn/interrupt")).toBe(
          true,
        ),
      { timeout: 20_000 },
    );
    await vi.waitFor(() => expect(takeover()?.phase).toBe("held"), { timeout: 20_000 });
  } finally {
    await h.rt.stop();
  }
}, 60_000);

// ---------- Task 1.6: hand back (viewport spec §5.4) ----------

const handBack = (
  o: { reason?: "handed_back" | "cancelled" | "agent_ended"; note?: string } = {},
) =>
  h.rt.endTakeover({
    by: BY,
    reason: o.reason ?? "handed_back",
    ...(o.note ? { note: o.note } : {}),
  });
const HHMM = "\\d\\d:\\d\\d";
const PAUSED = `You were paused from ${HHMM} to ${HHMM}; anything that arrived meanwhile follows\\.`;
const endedSeen = () => {
  const seen: unknown[] = [];
  h.rt.onTakeover((_s, ended) => {
    if (ended) seen.push(ended);
  });
  return seen;
};
const bodies = (batch: { body: string }[] | undefined) => (batch ?? []).map((m) => m.body);

test("hand back places the notice first and then delivers what was held, in order", async () => {
  await h.makeRuntime();
  await idle();
  await take();
  const seen = endedSeen();
  await h.send("m1");
  await h.rt.postNotice("rate_limit_reset", "an earlier notice"); // held too: notices go ahead of messages
  await h.send("m2");
  await h.rt.settled();
  const written = h.driver.last.sent.length;

  await handBack({ note: "Signed in, 2FA done" });
  await h.rt.settled();

  expect(h.rt.takenOver()).toBe(false);
  expect(takeover()).toBeUndefined();
  expect(seen).toEqual([{ reason: "handed_back" }]);
  expect(h.driver.last.sent).toHaveLength(written + 1); // one batch
  const [first, ...rest] = bodies(h.driver.last.sent.at(-1));
  expect(first).toMatch(
    new RegExp(`^Or finished at your browser: Signed in, 2FA done\\. ${PAUSED}$`),
  );
  expect(rest).toEqual(["an earlier notice", "m1", "m2"]);
  const back = (await events()).filter((e) => e.type === "viewport_handback");
  expect(back).toEqual([
    {
      type: "viewport_handback",
      by: BY,
      driver: BY,
      from: expect.stringMatching(/^\d{4}-/),
      to: expect.stringMatching(/^\d{4}-/),
      reason: "handed_back",
      note: "Signed in, 2FA done",
    },
  ]);
  // The takeover is cleared before the flush: the hand-back's own turn runs, it isn't interrupted.
  h.driver.last.emit(ev.turn());
  await h.rt.settled();
  expect(interrupts()).toHaveLength(0);
  expect(await interruptedRows()).toEqual([]);
  expect(h.rt.live().status).toBe("working");
});

test("a hand-back note over 500 characters is stored cut to 500 and the session log still reads", async () => {
  await h.makeRuntime();
  await idle();
  await take();
  await handBack({ note: `Signed in\n\n${"x".repeat(600)}` });
  await h.rt.settled();

  const [back] = (await events()).filter((e) => e.type === "viewport_handback");
  const note = back?.type === "viewport_handback" ? back.note : undefined;
  expect(note).toBe(`Signed in ${"x".repeat(490)}`);
});

test("hand back without a takeover is a no-op", async () => {
  await h.makeRuntime();
  await idle();
  const seen = endedSeen();
  await handBack();
  await h.rt.settled();
  expect(seen).toEqual([]);
  expect((await events()).some((e) => e.type === "viewport_handback")).toBe(false);
  expect(await pendingNotices()).toEqual([]);
});

test("a hibernated taken-over agent is woken by none of a message, a scheduled firing or a task message; hand back wakes it once, notice first, then the three in order", async () => {
  const slots = new RecordingSlots();
  await h.makeRuntime({ slots });
  await take();
  slots.answer = "queued"; // the Supervisor holds a taken-over agent's wake (supervisor.test.ts)
  slots.events.length = 0;

  await h.send("while away");
  await insertSchedule(h.t.sql, { id: `s-${h.agentId}`, targetAgentId: h.agentId });
  await insertScheduledMessage(h.t.sql, {
    id: `sm-${h.agentId}`,
    toAgentId: h.agentId,
    scheduleId: `s-${h.agentId}`,
    body: "Daily review",
    createdAt: h.store.clock(), // it fires now, on the server's clock
  });
  const scheduledRow = await h.store.pendingRow(`sm-${h.agentId}`);
  await h.rt.deliver(scheduledRow, {
    sender: "agent",
    fromLabel: "@scheduler",
    reason: "scheduled",
  });
  const taskId = `task-${h.agentId}`;
  await h.t.sql`insert into tasks (id, title, created_by_id) values (${taskId}, 'Plan', 'u1')`;
  const taskRow = await h.store.createTaskMessage(h.t.db, {
    kind: "task_assigned",
    taskId,
    toAgentId: h.agentId,
    body: "@or assigned you T-1",
  });
  await h.rt.deliver(taskRow, { sender: "agent", fromLabel: "@brownie", reason: "task_message" });
  await h.rt.settled();

  // Every wake went to the Supervisor, which holds it; nothing started.
  expect(slots.events.length).toBeGreaterThan(0);
  expect(slots.events.every(([kind]) => kind === "request")).toBe(true);
  expect(h.driver.starts).toHaveLength(0);
  expect((await events()).some((e) => e.type === "process_started")).toBe(false);
  slots.answer = "granted";
  slots.events.length = 0;

  await handBack();
  await h.rt.settled();

  expect(slots.events.slice(0, 2)).toEqual([["takeover_ended"], ["request", "viewport_handback"]]);
  expect(h.driver.starts).toHaveLength(1);
  expect((await events()).filter((e) => e.type === "process_started")).toMatchObject([
    { reason: "viewport_handback" },
  ]);
  const [first, ...rest] = bodies(h.driver.last.sent[0]);
  expect(first).toMatch(new RegExp(`^Or finished at your browser\\. ${PAUSED}$`));
  expect(rest).toEqual([
    "while away",
    expect.stringContaining("Daily review"),
    expect.stringContaining("@or assigned you T-1"),
  ]);
});

test("cancel while pausing ends with reason cancelled and the cancelled notice", async () => {
  await h.makeRuntime();
  await openTurn();
  expect(await take()).toMatchObject({ phase: "pausing", pausingFor: "turn" });
  const seen = endedSeen();
  await handBack({ reason: "cancelled" });
  await h.rt.settled();

  expect(h.rt.takenOver()).toBe(false);
  expect(seen).toEqual([{ reason: "cancelled" }]);
  expect((await events()).filter((e) => e.type === "viewport_handback")).toMatchObject([
    { reason: "cancelled", by: BY, driver: BY },
  ]);
  const [notice] = await pendingNotices();
  expect(notice?.notice).toBe("viewport_handback");
  expect(notice?.body).toMatch(
    new RegExp(`^Or started to take over your browser and cancelled\\. ${PAUSED}$`),
  );
  // The interrupted turn ends; the notice goes out then.
  h.driver.last.emit(ev.end({ terminalReason: "aborted_streaming" }));
  await h.rt.settled();
  expect(bodies(h.driver.last.sent.at(-1))[0]).toBe(notice?.body);
});

test("hand back of an errored agent queues the notice without waking it", async () => {
  const slots = new RecordingSlots();
  await h.makeRuntime({ slots, errorKind: "crash", status: "errored" });
  expect(h.rt.live().status).toBe("errored");
  await take();
  slots.events.length = 0;
  await handBack();
  await h.rt.settled();

  expect(h.rt.takenOver()).toBe(false);
  expect(slots.events).toEqual([["takeover_ended"]]); // no wake asked for
  expect(h.driver.starts).toHaveLength(0);
  expect(h.rt.live().status).toBe("errored");
  expect(h.rt.acceptsWake("viewport_handback")).toBe(false);
  expect((await pendingNotices()).map((n) => n.notice)).toEqual(["viewport_handback"]);
});

test("two hand-backs before the first notice is delivered keep both notices, first before second, before what was held", async () => {
  await h.makeRuntime({ errorKind: "crash", status: "errored" });
  await take();
  await h.send("held");
  await handBack({ note: "first" });
  await h.rt.settled();
  await take();
  await handBack({ note: "second" });
  await h.rt.settled();
  expect(h.driver.starts).toHaveLength(0); // errored: not woken, both notices wait
  expect((await pendingNotices()).map((n) => n.body).sort()).toEqual([
    expect.stringMatching(/^Or finished at your browser: first\. /),
    expect.stringMatching(/^Or finished at your browser: second\. /),
  ]);

  await h.send("after"); // a message recovers the errored agent
  await h.rt.settled();

  expect(h.driver.starts).toHaveLength(1);
  expect(bodies(h.driver.last.sent[0])).toEqual([
    expect.stringMatching(/^Or finished at your browser: first\. /),
    expect.stringMatching(/^Or finished at your browser: second\. /),
    "held",
    "after",
  ]);
});

test("a cron interrupted during the takeover is named in the hand-back notice", async () => {
  await h.makeRuntime();
  await idle();
  h.driver.last.emit(ev.cron("c1", { humanSchedule: "every 5 minutes" }));
  await h.rt.settled();
  await take();
  h.driver.last.emit(ev.turn()); // the cron fired
  await h.rt.settled();
  h.driver.last.emit(ev.end({ terminalReason: "aborted_streaming", originKind: "cron" }));
  await h.rt.settled();

  await handBack();
  await h.rt.settled();
  const [first] = bodies(h.driver.last.sent.at(-1));
  expect(first).toMatch(
    new RegExp(
      `^Or finished at your browser\\. ${PAUSED} Skipped while you were paused: every 5 minutes at ${HHMM}\\. Catch up on anything you need\\.$`,
    ),
  );
});

test("a self-started turn interrupted while a Stop and take over is still stopping is in its notice, with what it stopped", async () => {
  await h.makeRuntime();
  await idle();
  h.driver.last.emit(ev.cron("c1", { humanSchedule: "every 5 minutes" }), ev.background(TWO_TASKS));
  await h.rt.settled();
  await take({ stopBackground: true });
  // The cron fires before any task stops (so before viewport_takeover is recorded).
  h.driver.last.emit(ev.turn());
  await h.rt.settled();
  h.driver.last.emit(ev.end({ terminalReason: "aborted_streaming", originKind: "cron" }));
  h.driver.last.emit(ev.taskFinished("t1", "stopped"), ev.taskFinished("t2", "stopped"));
  await h.rt.settled();
  expect(takeover()).toMatchObject({ phase: "held" });

  await handBack();
  await h.rt.settled();
  const [first] = bodies(h.driver.last.sent.at(-1));
  expect(first).toMatch(
    new RegExp(
      `^Or finished at your browser\\. ${PAUSED} Skipped while you were paused: every 5 minutes at ${HHMM}\\. Catch up on anything you need\\. These background tasks were stopped: \`npm run dev\`, \`tail logs\`\\. Or stopped them to take over your browser\\.$`,
    ),
  );
});

test("a turn interrupted under a refused stop_failed takeover is not in a later hand-back notice", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    await h.makeRuntime();
    await idle();
    h.driver.last.emit(ev.background(TWO_TASKS));
    await h.rt.settled();
    await take({ stopBackground: true });
    h.driver.last.emit(ev.turn()); // self-started, interrupted and recorded
    await h.rt.settled();
    h.driver.last.emit(ev.end({ terminalReason: "aborted_streaming" }));
    await h.rt.settled();
    expect(await interruptedRows()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_500); // stop_failed
    await h.rt.settled();
    expect(h.rt.takenOver()).toBe(false);
    h.driver.last.emit(ev.taskFinished("t1", "stopped"), ev.taskFinished("t2", "stopped"));
    await h.rt.settled();

    expect(await take()).toMatchObject({ phase: "held" });
    await handBack();
    await h.rt.settled();
    const [first] = bodies(h.driver.last.sent.at(-1));
    expect(first).toMatch(new RegExp(`^Or finished at your browser\\. ${PAUSED}$`));
  } finally {
    vi.useRealTimers();
  }
});

test("cancel during a Stop and take over's stop clears its timer and names what did stop", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    await h.makeRuntime();
    await idle();
    h.driver.last.emit(ev.background(TWO_TASKS));
    await h.rt.settled();
    const seen = endedSeen();
    await take({ stopBackground: true });
    h.driver.last.emit(ev.taskFinished("t1", "stopped"));
    await h.rt.settled();
    await handBack({ reason: "cancelled" });
    await h.rt.settled();
    await vi.advanceTimersByTimeAsync(10_500);
    await h.rt.settled();

    expect(seen).toEqual([{ reason: "cancelled" }]); // no stop_failed after the hand-back
    expect(
      (await events()).filter((e) =>
        ["viewport_takeover", "viewport_tasks_stopped", "viewport_handback"].includes(e.type),
      ),
    ).toMatchObject([
      { type: "viewport_tasks_stopped", by: BY, tasks: ["npm run dev"], tookOver: false },
      { type: "viewport_handback", reason: "cancelled" },
    ]);
    const [first] = bodies(h.driver.last.sent.at(-1));
    expect(first).toMatch(
      new RegExp(
        `^Or started to take over your browser and cancelled\\. ${PAUSED} These background tasks were stopped: \`npm run dev\`\\. Or stopped them to take over your browser\\.$`,
      ),
    );
  } finally {
    vi.useRealTimers();
  }
});

test("a @scheduler firing during the takeover is held and delivered after the notice, not skipped", async () => {
  await h.makeRuntime();
  await idle();
  await take();
  await insertSchedule(h.t.sql, { id: `s-${h.agentId}`, targetAgentId: h.agentId });
  await insertScheduledMessage(h.t.sql, {
    id: `sm-${h.agentId}`,
    toAgentId: h.agentId,
    scheduleId: `s-${h.agentId}`,
    body: "Daily review",
  });
  const scheduledRow = await h.store.pendingRow(`sm-${h.agentId}`);
  await h.rt.deliver(scheduledRow, {
    sender: "agent",
    fromLabel: "@scheduler",
    reason: "scheduled",
  });
  await h.rt.settled();
  const written = h.driver.last.sent.length;

  await handBack();
  await h.rt.settled();
  expect(h.driver.last.sent).toHaveLength(written + 1);
  const [first, ...rest] = bodies(h.driver.last.sent.at(-1));
  expect(first).toMatch(new RegExp(`^Or finished at your browser\\. ${PAUSED}$`)); // nothing skipped
  expect(rest).toEqual([expect.stringContaining("Daily review")]);
});

test("hand back as agent_ended records it and ends the takeover with no notice and no wake", async () => {
  const slots = new RecordingSlots();
  await h.makeRuntime({ slots });
  await take();
  const seen = endedSeen();
  slots.events.length = 0;
  await handBack({ reason: "agent_ended" });
  await h.rt.settled();
  expect(seen).toEqual([{ reason: "agent_ended" }]);
  expect(slots.events).toEqual([["takeover_ended"]]);
  expect((await events()).filter((e) => e.type === "viewport_handback")).toMatchObject([
    { reason: "agent_ended" },
  ]);
  expect(await pendingNotices()).toEqual([]);
});

// ---------- Task 1.7: archive, terminate and Restart under a takeover (viewport spec §5.6) ----------

const ENDER = "<@boss0001|boss>";
const handbackThenEnd = async (end: "hibernated" | "terminated") =>
  (await events()).filter((e) => e.type === "viewport_handback" || e.type === end);

test("archiving a taken-over agent ends the takeover with agent_ended first", async () => {
  await h.makeRuntime();
  await idle();
  await take();
  const seen = endedSeen();
  h.rt.markArchived(ENDER);
  await h.rt.stop();
  await h.rt.settled();
  expect(await handbackThenEnd("hibernated")).toEqual([
    {
      type: "viewport_handback",
      by: ENDER,
      driver: BY,
      from: expect.any(String),
      to: expect.any(String),
      reason: "agent_ended",
    },
    { type: "hibernated", reason: "archived" },
  ]);
  expect(await pendingNotices()).toEqual([]);
  expect(h.rt.takenOver()).toBe(false);
  expect(seen).toEqual([{ reason: "agent_ended" }]);
});

test("archiving goes ahead when the agent_ended hand-back can't be recorded: the takeover still ends", async () => {
  await h.makeRuntime();
  await idle();
  await take();
  const seen = endedSeen();
  const append = vi.spyOn(h.store, "append").mockRejectedValueOnce(new Error("db down"));
  try {
    h.rt.markArchived(ENDER);
    await h.rt.stop();
    await h.rt.settled();
  } finally {
    append.mockRestore();
  }
  expect(await handbackThenEnd("hibernated")).toEqual([{ type: "hibernated", reason: "archived" }]);
  expect(h.driver.last.exited).toBe(true);
  expect(h.rt.takenOver()).toBe(false);
  expect(seen).toEqual([{ reason: "agent_ended" }]);
});

test("the TTL reaper doesn't reap an idle spawned agent while a human holds its browser", async () => {
  await h.makeRuntime();
  await h.t
    .sql`update agents set kind = 'ephemeral', last_activity_at = '2020-01-01' where id = ${h.agentId}`;
  await take();
  expect(await h.rt.reaperCheck(Date.now())).toBe(false);
  await handBack({ reason: "agent_ended" });
  await h.rt.settled();
  expect(await h.rt.reaperCheck(Date.now())).toBe(true); // nothing else held it
});

test("archiving a taken-over hibernated agent records the hand-back without starting it", async () => {
  await h.makeRuntime();
  await take();
  h.rt.markArchived(ENDER);
  await h.rt.stop();
  await h.rt.settled();
  expect((await events()).filter((e) => e.type === "viewport_handback")).toMatchObject([
    { by: ENDER, reason: "agent_ended" },
  ]);
  expect(h.driver.starts).toHaveLength(0);
  expect(await pendingNotices()).toEqual([]);
});

test("terminating a taken-over agent ends the takeover with agent_ended first", async () => {
  await h.makeRuntime();
  await idle();
  await take();
  const seen = endedSeen();
  h.rt.markTerminated({ committed: true });
  await h.rt.terminateStop(ENDER);
  await h.rt.settled();
  expect(await handbackThenEnd("terminated")).toEqual([
    {
      type: "viewport_handback",
      by: ENDER,
      driver: BY,
      from: expect.any(String),
      to: expect.any(String),
      reason: "agent_ended",
    },
    { type: "terminated", by: ENDER },
  ]);
  expect(await pendingNotices()).toEqual([]);
  expect(h.rt.takenOver()).toBe(false);
  expect(seen).toEqual([{ reason: "agent_ended" }]);
});

test("a shutdown under a takeover leaves it open for boot to close", async () => {
  await h.makeRuntime();
  await idle();
  await take();
  await h.rt.stop();
  await h.rt.settled();
  expect((await events()).some((e) => e.type === "viewport_handback")).toBe(false);
  expect(h.rt.takenOver()).toBe(true);
});

test("restart now and reset session are refused taken_over during a takeover", async () => {
  await h.makeRuntime();
  await idle();
  await take();
  await expect(h.rt.restartNow({ by: ENDER, force: true, changes: [] })).rejects.toMatchObject({
    code: "taken_over",
    message: `Or has @${h.rt.agent.handle}'s browser; hand back first.`,
  });
  await expect(h.rt.startOver({ by: ENDER, byId: "u1" })).rejects.toMatchObject({
    code: "taken_over",
  });
  expect(h.driver.last.stopped).toBe(false);
  expect(h.rt.takenOver()).toBe(true);
  expect((await events()).some((e) => e.type === "control" && e.cmd === "restart")).toBe(false);
});

test("restart now of an errored agent is refused taken_over during a takeover", async () => {
  await h.makeRuntime();
  await h.send("hi");
  h.driver.last.emit({ type: "error", source: "resume", message: "API Error: 500 overloaded" });
  await h.rt.settled();
  expect(h.rt.live().status).toBe("errored");
  await take();
  const starts = h.driver.starts.length;
  await expect(h.rt.restartNow({ by: ENDER, force: false, changes: [] })).rejects.toMatchObject({
    code: "taken_over",
  });
  await expect(h.rt.startOver({ by: ENDER, byId: "u1" })).rejects.toMatchObject({
    code: "taken_over",
  });
  await h.rt.settled();
  expect(h.driver.starts).toHaveLength(starts);
  expect(h.rt.live().errorKind).toBe("resume");
});

// ---------- Task 3.1: the open handoff request (viewport spec §6) ----------

/** A handoff port over one open request, recording what the runtime resolves. */
function openRequest() {
  const resolved: { by: string; resolution: string }[] = [];
  const open = {
    id: "req-1",
    reason: "Log in to X",
    to: { ref: "orref01", name: "Or" },
    at: new Date().toISOString(),
  };
  return {
    resolved,
    open,
    port: {
      open: async () => open,
      resolveOpen: async (_agentId: string, o: { by: string; resolution: string }) => {
        resolved.push(o);
      },
    },
  };
}

test("a stop_failed hand-back leaves the handoff request open", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    const req = openRequest();
    await pausingOnTasks({ handoffs: req.port });
    expect(h.rt.live().handoff).toEqual({
      reason: req.open.reason,
      to: req.open.to,
      at: req.open.at,
    });
    await take({ stopBackground: true });
    await vi.advanceTimersByTimeAsync(10_500);
    await h.rt.settled();

    expect(h.rt.takenOver()).toBe(false);
    // The closing row names the request, and it stays open: no takeover went ahead (D43).
    expect(await takeoverRows()).toMatchObject([
      { type: "viewport_takeover", by: BY, requestId: "req-1" },
      { type: "viewport_handback", reason: "stop_failed", requestId: "req-1" },
    ]);
    expect(req.resolved).toEqual([]);
    expect(h.rt.live().handoff).toMatchObject({ reason: "Log in to X" });
    expect(h.rt.hibernatable()).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

test("archiving resolves the open request as agent_ended, with or without a takeover", async () => {
  for (const taken of [false, true]) {
    const req = openRequest();
    await h.makeRuntime({ handoffs: req.port });
    await idle();
    if (taken) await take();
    h.rt.markArchived(ENDER);
    await h.rt.stop();
    await h.rt.settled();
    expect(req.resolved).toEqual([{ by: ENDER, resolution: "agent_ended" }]);
  }
});

test("terminating resolves the open request as agent_ended", async () => {
  const req = openRequest();
  await h.makeRuntime({ handoffs: req.port });
  h.rt.markTerminated({ committed: true });
  await h.rt.terminateStop(ENDER);
  await h.rt.settled();
  expect(req.resolved).toEqual([{ by: ENDER, resolution: "agent_ended" }]);
});

// ---------- Built-in browser, Task 2.6: the runtime's browser hooks (browser spec §4.2, §4.6, §6.5) ----------

/** A browser port recording each hook call, in order. */
function browserPort(o: { failReevaluate?: boolean; state?: BrowserState } = {}) {
  const calls: unknown[][] = [];
  const state = o.state;
  return {
    calls,
    port: {
      ...(state ? { state: () => state } : {}),
      reevaluate: async (id: string) => {
        calls.push(["reevaluate", id]);
        if (o.failReevaluate)
          throw Object.assign(new Error("docker down"), { code: "start_failed" });
      },
      remove: async (id: string, why: string) => {
        calls.push(["remove", id, why]);
      },
      sleep: async (id: string, why: string) => {
        calls.push(["sleep", id, why]);
        return true;
      },
      cut: (id: string) => {
        calls.push(["cut", id]);
      },
      restore: (id: string) => {
        calls.push(["restore", id]);
      },
    },
  };
}
const ops = (calls: unknown[][]) => calls.map((c) => c[0]);

test.each([
  "handed_back",
  "cancelled",
  "idle",
  "disconnected",
  "server_restart",
  "agent_ended",
] as const)(
  "a takeover entering pausing cuts the agent's browser, and its end restores it (%s)",
  async (reason) => {
    const b = browserPort();
    await h.makeRuntime({ browser: b.port });
    await openTurn();
    await take();
    expect(takeover()?.phase).toBe("pausing");
    expect(b.calls).toContainEqual(["cut", h.agentId]);
    expect(ops(b.calls)).not.toContain("restore");

    await h.rt.endTakeover({ by: BY, reason });
    await h.rt.settled();

    expect(b.calls).toContainEqual(["restore", h.agentId]);
    const tail = b.calls.slice(b.calls.findIndex((c) => c[0] === "restore"));
    expect(tail.slice(0, 2)).toEqual([
      ["restore", h.agentId],
      ["reevaluate", h.agentId],
    ]);
  },
);

test("a takeover entering pausing cuts the agent's browser, and its end restores it (stop_failed)", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    const b = browserPort();
    await h.makeRuntime({ browser: b.port });
    await idle();
    h.driver.last.emit(ev.background(TWO_TASKS));
    await h.rt.settled();
    await take({ stopBackground: true });
    expect(b.calls).toContainEqual(["cut", h.agentId]);
    await vi.advanceTimersByTimeAsync(10_500);
    await h.rt.settled();

    expect(h.rt.takenOver()).toBe(false);
    expect(b.calls).toContainEqual(["restore", h.agentId]);
    expect(ops(b.calls).lastIndexOf("restore")).toBeGreaterThan(ops(b.calls).lastIndexOf("cut"));
  } finally {
    vi.useRealTimers();
  }
});

test("a takeover of a hibernated agent cuts at once and its cancel restores and reevaluates", async () => {
  const b = browserPort();
  await h.makeRuntime({ browser: b.port });
  await take();
  expect(b.calls).toContainEqual(["cut", h.agentId]);
  await handBack({ reason: "cancelled" });
  await h.rt.settled();
  expect(b.calls.slice(-2)).toEqual([
    ["restore", h.agentId],
    ["reevaluate", h.agentId],
  ]);
});

// Either end leaves a hand-back notice (first in the queue), so the agent wakes once to read it: working, not paused.
test.each(["cancelled", "handed_back"] as const)(
  "a hibernated agent taken over is published paused while held; %s, the notice wakes it and its browser is reevaluated",
  async (reason) => {
    const b = browserPort();
    await h.makeRuntime({ browser: b.port });
    const statuses = () =>
      h.frames
        .filter(
          (f): f is Extract<ServerMessage, { type: "agent_status" }> => f.type === "agent_status",
        )
        .map((f) => f.status);
    expect(h.rt.live().status).toBe("hibernated");
    const s = await take();
    expect(s.phase).toBe("held");
    expect(h.rt.live().status).toBe("paused");
    expect(statuses().at(-1)).toBe("paused");
    // The row keeps what an unloaded agent reads as (hibernated or errored only); the live status is the runtime's.
    expect((await h.store.agentByIdSystem(h.agentId))?.status).toBe("hibernated");
    const before = b.calls.length;
    await handBack({ reason });
    await h.rt.settled();
    expect(h.rt.live().status).toBe("working");
    expect(statuses().at(-1)).toBe("working");
    expect(b.calls.slice(before).slice(0, 2)).toEqual([
      ["restore", h.agentId],
      ["reevaluate", h.agentId],
    ]);
  },
);

test("the agent's process exiting reevaluates the browser", async () => {
  const b = browserPort();
  await h.makeRuntime({ browser: b.port });
  await idle();
  expect(ops(b.calls)).not.toContain("reevaluate");

  await h.rt.hibernate("warm_window");
  await h.rt.settled();

  expect((await events()).some((e) => e.type === "hibernated")).toBe(true);
  expect(h.rt.hasProcess()).toBe(false);
  expect(b.calls).toContainEqual(["reevaluate", h.agentId]);
});

test("a crash exit reevaluates the browser too", async () => {
  const b = browserPort();
  await h.makeRuntime({ browser: b.port });
  await idle();
  h.driver.last.exit(1);
  await h.rt.settled();
  expect(b.calls).toContainEqual(["reevaluate", h.agentId]);
});

test("a handoff request opening or resolving reevaluates the browser", async () => {
  const b = browserPort();
  await h.makeRuntime({ browser: b.port });
  h.rt.handoffChanged(openRequest().open);
  expect(b.calls).toEqual([["reevaluate", h.agentId]]);
  h.rt.handoffChanged(undefined);
  expect(b.calls).toEqual([
    ["reevaluate", h.agentId],
    ["reevaluate", h.agentId],
  ]);
  expect(h.rt.requestOpen()).toBe(false);
});

test("terminate and archive remove the browser container", async () => {
  const archived = browserPort();
  await h.makeRuntime({ browser: archived.port });
  await idle();
  h.rt.markArchived(ENDER);
  await h.rt.stop();
  await h.rt.settled();
  expect(archived.calls).toContainEqual(["remove", h.agentId, "ended"]);

  const terminated = browserPort();
  await h.makeRuntime({ browser: terminated.port });
  await idle();
  h.rt.markTerminated({ committed: true });
  await h.rt.terminateStop(ENDER);
  await h.rt.settled();
  expect(terminated.calls).toContainEqual(["remove", h.agentId, "ended"]);
});

test("a shutdown doesn't remove the browser", async () => {
  const b = browserPort();
  await h.makeRuntime({ browser: b.port });
  await idle();
  await h.rt.stop();
  await h.rt.settled();
  expect(ops(b.calls)).not.toContain("remove");
  expect(ops(b.calls)).toContain("reevaluate");
});

test("a failing browser hook is logged with the agent and a code, and never fails the runtime", async () => {
  const b = browserPort({ failReevaluate: true });
  const warned: { obj: object; msg: string }[] = [];
  const log = {
    debug() {},
    info() {},
    warn: (obj: object, msg: string) => void warned.push({ obj, msg }),
    error: (obj: object, msg: string) => void warned.push({ obj, msg }),
  };
  await h.makeRuntime({ browser: b.port, log });
  await idle();
  await h.rt.hibernate("warm_window");
  await h.rt.settled();
  await new Promise((r) => setTimeout(r, 0));

  expect((await events()).some((e) => e.type === "hibernated")).toBe(true);
  expect(warned).toContainEqual({
    obj: { agent: h.rt.agent.handle, code: "start_failed" },
    msg: expect.stringContaining("browser"),
  });
});

/**
 * Archive and terminate cut the agent's browser immediately before removing it, and an ended agent's browser is never
 * restored (browser spec §4.6, §6.5): its process may still be alive and must not reconnect.
 */
async function endedCalls(how: "archive" | "terminate", o: { takenOver: boolean }) {
  const b = browserPort();
  await h.makeRuntime({ browser: b.port });
  await idle();
  if (o.takenOver) await take();
  if (how === "archive") {
    h.rt.markArchived(ENDER);
    await h.rt.stop();
  } else {
    h.rt.markTerminated({ committed: true });
    await h.rt.terminateStop(ENDER);
  }
  await h.rt.settled();
  return b.calls;
}

test.each([
  ["archive", false],
  ["archive", true],
  ["terminate", false],
  ["terminate", true],
] as const)(
  "%s (taken over: %s) cuts the browser right before removing it, and never restores it",
  async (how, takenOver) => {
    const calls = await endedCalls(how, { takenOver });
    const removeAt = calls.findIndex((c) => c[0] === "remove");
    expect(calls[removeAt]).toEqual(["remove", h.agentId, "ended"]);
    expect(calls[removeAt - 1]).toEqual(["cut", h.agentId]);
    const firstCut = calls.findIndex((c) => c[0] === "cut");
    expect(calls.slice(firstCut).map((c) => c[0])).not.toContain("restore");
  },
);

// ---------- The Browser setting turned off (browser spec §4.6, §9): the config restart removes the container ----------

/** A config with the Browser setting on or off, as `current` reads it after a save. */
const browserDoc = (enabled: boolean, proxy?: Record<string, unknown>): ConfigSnapshot => ({
  doc: {
    yaml: { browser: { enabled, ...(proxy ? { proxy } : {}) } },
    settings: {},
    mcp: { mcpServers: {} },
  },
  library: { skills: {} },
  persona: null,
});

/** A runtime whose process starts with the Browser setting on. */
async function browserOnRuntime(o: { state?: BrowserState } = {}) {
  const b = browserPort(o);
  await h.makeRuntime({
    browser: b.port,
    spec: (a) => {
      const s = okSpec(a);
      s.effective.doc.yaml = { browser: { enabled: true } };
      return s;
    },
  });
  return b;
}

test("turning the Browser setting off removes the container at the config restart, not mid-turn", async () => {
  const b = await browserOnRuntime();
  await openTurn();
  await h.rt.requestRestart({ current: async () => browserDoc(false) });
  await h.rt.settled();
  expect(ops(b.calls)).not.toContain("remove"); // the turn holds the restart

  h.driver.last.emit(ev.usage(), ev.end());
  await h.rt.settled();

  expect(h.rt.hasProcess()).toBe(false);
  expect(b.calls).toContainEqual(["remove", h.agentId, "setting_off"]);
});

// #358: the browser runs until the restart that removes it, so until then Agent details keeps its running state (and the
// web adds "· off after this turn"), never Off early, while live.browser is null for everything else.
test("while the restart turning the Browser setting off waits for the turn, browserUntilRestart carries the running state", async () => {
  await browserOnRuntime({ state: "awake" });
  await openTurn();
  expect(h.rt.statusFrame()).not.toHaveProperty("browserUntilRestart");
  await h.rt.requestRestart({ current: async () => browserDoc(false) });
  await h.rt.settled();
  expect(h.rt.statusFrame()).toMatchObject({
    restartPending: true,
    restartChanges: [BROWSER_TURNED_OFF],
    // The setting off wins at once for the view and a takeover; the running browser is a separate field.
    browser: null,
    browserUntilRestart: { state: "awake" },
  });

  h.driver.last.emit(ev.usage(), ev.end());
  await h.rt.settled();
  expect(h.rt.hasProcess()).toBe(false);
  expect(h.rt.statusFrame().browser).toBeNull();
  expect(h.rt.statusFrame()).not.toHaveProperty("browserUntilRestart");
});

test("the setting turned off and on again before the restart reads the browser as on, with no pending off", async () => {
  await browserOnRuntime({ state: "awake" });
  await openTurn();
  await h.rt.requestRestart({ current: async () => browserDoc(false) });
  await h.rt.requestRestart({ current: async () => browserDoc(true) });
  await h.rt.settled();
  expect(h.rt.statusFrame().browser).toEqual({ state: "awake" });
  expect(h.rt.statusFrame()).not.toHaveProperty("browserUntilRestart");
});

test("a proxy change, or the setting turned off and on again, removes nothing", async () => {
  const b = await browserOnRuntime();
  await openTurn();
  await h.rt.requestRestart({ current: async () => browserDoc(false) });
  await h.rt.requestRestart({
    current: async () => browserDoc(true, { server: "socks5://10.0.0.1:1080" }),
  });
  h.driver.last.emit(ev.usage(), ev.end());
  await h.rt.settled();
  expect(h.rt.hasProcess()).toBe(false); // the proxy change restarted it
  expect(ops(b.calls)).not.toContain("remove");
});

test("a proxy change sleeps the browser at the config restart (graceful) and removes nothing", async () => {
  const b = await browserOnRuntime();
  await openTurn();
  await h.rt.requestRestart({
    current: async () => browserDoc(true, { server: "socks5://10.0.0.1:1080" }),
  });
  await h.rt.settled();
  expect(ops(b.calls)).not.toContain("sleep"); // the turn holds the restart
  h.driver.last.emit(ev.usage(), ev.end());
  await h.rt.settled();
  expect(b.calls).toContainEqual(["sleep", h.agentId, "config"]);
  expect(ops(b.calls)).not.toContain("remove");
});

test("a change that isn't the proxy's never sleeps the browser at the restart", async () => {
  const b = await browserOnRuntime();
  await idle();
  await h.rt.requestRestart({
    current: async () => ({
      ...browserDoc(true),
      doc: { ...browserDoc(true).doc, yaml: { browser: { enabled: true }, model: "opus" } },
    }),
  });
  await h.rt.settled();
  expect(h.rt.hasProcess()).toBe(false);
  expect(ops(b.calls)).not.toContain("sleep");
});

test("turning the Browser setting off for a hibernated agent removes the container at once", async () => {
  const b = await browserOnRuntime();
  await idle();
  await h.rt.hibernate("warm_window");
  await h.rt.settled();
  expect(h.rt.hasProcess()).toBe(false);

  await h.rt.requestRestart({ current: async () => browserDoc(true) });
  await h.rt.settled();
  expect(ops(b.calls)).not.toContain("remove");

  await h.rt.requestRestart({ current: async () => browserDoc(false) });
  await h.rt.settled();
  expect(b.calls).toContainEqual(["remove", h.agentId, "setting_off"]);
});

test("a proxy change for an agent with no process sleeps the browser at once (config)", async () => {
  const b = await browserOnRuntime();
  await idle();
  // Asleep while the browser keeps running (a person's hold): the manager runs the sleep or makes it owed.
  await h.rt.hibernate("warm_window");
  await h.rt.settled();
  expect(h.rt.hasProcess()).toBe(false);

  await h.rt.requestRestart({
    current: async () => browserDoc(true, { server: "socks5://10.0.0.1:1080" }),
    browserProxyChanged: true,
  });
  await h.rt.settled();
  expect(b.calls).toContainEqual(["sleep", h.agentId, "config"]);
  expect(ops(b.calls)).not.toContain("remove");
});

test("a proxy change together with the setting off, with no process, removes (no config sleep)", async () => {
  const b = await browserOnRuntime();
  await idle();
  await h.rt.hibernate("warm_window");
  await h.rt.settled();
  await h.rt.requestRestart({
    current: async () => browserDoc(false, { server: "socks5://10.0.0.1:1080" }),
    browserProxyChanged: true,
  });
  await h.rt.settled();
  expect(b.calls).toContainEqual(["remove", h.agentId, "setting_off"]);
  expect(b.calls).not.toContainEqual(["sleep", h.agentId, "config"]);
});

test("a failing setting_off remove is logged and never fails the restart", async () => {
  const b = browserPort();
  b.port.remove = async (id: string, why: string) => {
    b.calls.push(["remove", id, why]);
    throw Object.assign(new Error("docker down"), { code: "start_failed" });
  };
  const warned: { obj: object; msg: string }[] = [];
  const log = {
    debug() {},
    info() {},
    warn: (obj: object, msg: string) => void warned.push({ obj, msg }),
    error: (obj: object, msg: string) => void warned.push({ obj, msg }),
  };
  await h.makeRuntime({
    browser: b.port,
    log,
    spec: (a) => {
      const s = okSpec(a);
      s.effective.doc.yaml = { browser: { enabled: true } };
      return s;
    },
  });
  await idle();
  await h.rt.requestRestart({ current: async () => browserDoc(false) });
  await h.rt.settled();
  await new Promise((r) => setTimeout(r, 0));

  expect(h.rt.hasProcess()).toBe(false);
  expect(warned).toContainEqual({
    obj: { agent: h.rt.agent.handle, code: "start_failed" },
    msg: "browser remove failed",
  });
});
