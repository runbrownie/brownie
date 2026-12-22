import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { notices } from "./notices.ts";
import { ev } from "./testing/fake-driver.ts";
import { RuntimeHarness } from "./testing/runtime-harness.ts";

const h = new RuntimeHarness();
beforeAll(() => h.setup());
afterAll(() => h.close());
// These tests drive the reminder's turn themselves; the fake process would otherwise end it (as a real agent does).
const fresh = async (o: Parameters<typeof h.makeRuntime>[0] = {}) => {
  const rt = await h.makeRuntime(o);
  h.driver.autoEndReminder = false;
  return rt;
};
beforeEach(() => fresh());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const work = (id: string) => ev.toolCall(id, { op: "shell", command: "ls" });

/** A first message and the session start; the turn is left open. */
async function begin(body = "go") {
  await h.send(body);
  h.driver.last.emit(ev.session("sess-1"), ev.turn());
  await h.rt.settled();
}
const reminders = async () =>
  h.t.sql<{ body: string }[]>`select body from messages
    where to_id = ${h.agentId} and kind = 'system' and notice = 'reminder' order by created_at`;
const owedText = async (untold: boolean) =>
  notices.reminderText({ untold, owed: [await h.store.principalMention("u1")] });
test("a loop that made a tool call and told no one gets one hint when it goes idle", async () => {
  await begin();
  h.driver.last.emit(work("t1"), ev.toolResult("t1"), ev.usage(), ev.end());
  await h.rt.settled();
  expect((await reminders()).map((r) => r.body)).toEqual([await owedText(true)]);
  const batches = h.driver.last.sent;
  const last = batches[batches.length - 1] ?? [];
  expect(last).toHaveLength(1);
  expect(last[0]?.kind).toBe("system");
  expect(last[0]?.body).toContain("you did work and told no one");
  expect(last[0]?.notice).toBe("reminder"); // the UI keys on it
  // The emitted event (what the UI is sent), not only the stored row, carries the notice.
  const sent = h.frames.flatMap((f) =>
    f.type === "session_event" && f.event.event.type === "message_in"
      ? f.event.event.messages.filter((m) => m.kind === "system")
      : [],
  );
  expect(sent.map((m) => (m as { notice?: string }).notice)).toContain("reminder");
});

test("the hint's own loop gets no second hint", async () => {
  await begin();
  h.driver.last.emit(work("t1"), ev.usage(), ev.end());
  await h.rt.settled();
  h.driver.last.emit(ev.turn(), work("t2"), ev.usage(), ev.end());
  await h.rt.settled();
  expect(await reminders()).toHaveLength(1);
});

test("a loop that sent a message through the store gets no hint", async () => {
  await begin();
  await h.reply();
  h.driver.last.emit(
    ev.toolCall("t1", { op: "mcp", server: "brownie", tool: "send_message", arguments: {} }),
    ev.usage(),
    ev.end(),
  );
  await h.rt.settled();
  expect(await reminders()).toHaveLength(0);
});

test("an unanswered human message gets a hint naming them, even with no tool calls", async () => {
  await begin("anyone there?");
  h.driver.last.emit(ev.usage(), ev.end());
  await h.rt.settled();
  const [r] = await reminders();
  expect(r?.body).toBe(await owedText(false));
  expect(r?.body).toContain(await h.store.principalMention("u1"));
});

test("no hint when the last turn was stopped or errored", async () => {
  await begin();
  h.driver.last.emit(work("t1"), ev.usage(), ev.end({ terminalReason: "aborted_tools" }));
  await h.rt.settled();
  expect(await reminders()).toHaveLength(0);
  await fresh();
  await begin();
  h.driver.last.emit(work("t1"), ev.usage(), ev.end({ isError: true }));
  await h.rt.settled();
  expect(await reminders()).toHaveLength(0);
});

test("status is never idle between a loop and its reminder loop", async () => {
  await begin();
  const statuses = () =>
    h.frames.flatMap((f) => (f.type === "agent_status" ? [f.status as string] : []));
  h.frames.length = 0;
  h.driver.last.emit(work("t1"), ev.usage(), ev.end());
  await h.rt.settled();
  expect(await reminders()).toHaveLength(1);
  expect(statuses()).not.toContain("idle");
  h.driver.last.emit(ev.turn(), ev.usage(), ev.end());
  await h.rt.settled();
  expect(statuses().filter((s) => s === "idle")).toHaveLength(1);
  expect(statuses().at(-1)).toBe("idle");
});

test("a loop that ends by hibernating sends no hint, and the next loop starts fresh", async () => {
  await begin();
  h.driver.last.emit(work("t1"));
  await h.rt.settled();
  await h.rt.stop();
  expect(await reminders()).toHaveLength(0);
  await h.send("again");
  h.driver.last.emit(ev.session("sess-1"), ev.turn());
  await h.rt.settled();
  await h.reply();
  h.driver.last.emit(ev.usage(), ev.end());
  await h.rt.settled();
  expect(await reminders()).toHaveLength(0);
});

const gate = () => {
  let release!: () => void;
  const open = new Promise<void>((r) => {
    release = r;
  });
  return { open, release };
};

test("status stays working, seen from outside the job, while the loop's end is decided", async () => {
  await begin();
  const g = gate();
  const real = h.store.loopOutcome.bind(h.store);
  const entered = gate();
  vi.spyOn(h.store, "loopOutcome").mockImplementation(async (...a) => {
    entered.release();
    await g.open;
    return real(...a);
  });
  h.driver.last.emit(work("t1"), ev.usage(), ev.end());
  await entered.open;
  expect(h.rt.statusFrame().status).toBe("working");
  expect(h.rt.live().status).toBe("working");
  g.release();
  await h.rt.settled();
  expect(await reminders()).toHaveLength(1);
  expect(h.rt.statusFrame().status).toBe("working"); // the reminder's loop
  vi.restoreAllMocks();
});

test("a failing outcome query leaves the agent healthy and idle, with no reminder", async () => {
  await begin();
  vi.spyOn(h.store, "loopOutcome").mockRejectedValue(new Error("db down"));
  h.driver.last.emit(work("t1"), ev.usage(), ev.end());
  await h.rt.settled();
  expect(await reminders()).toHaveLength(0);
  expect(h.rt.live().status).toBe("idle");
  expect(h.driver.last.stopped).toBe(false);
  vi.restoreAllMocks();
  // and the next loop still gets its reminder
  h.driver.last.emit(ev.turn(), work("t2"), ev.usage(), ev.end());
  await h.rt.settled();
  expect(await reminders()).toHaveLength(1);
});

test("a crash with recovery ends the loop: the recovery's loop starts fresh", async () => {
  await begin();
  h.driver.last.emit(work("t1"));
  h.driver.last.exit(137);
  await h.rt.settled();
  expect(h.driver.starts).toHaveLength(2);
  h.driver.last.emit(ev.session("sess-2"), ev.turn(), ev.end({ originKind: "task-notification" }));
  await h.rt.settled();
  expect(await reminders()).toHaveLength(0); // the dead process's work is not this loop's
});

test("a human Restart ends the loop: the new process's loop is hinted normally", async () => {
  await begin();
  h.driver.last.emit(work("t1"));
  await h.rt.settled();
  await h.rt.restartNow({ by: "@or", force: false, changes: [] });
  h.driver.last.emit(ev.usage(), ev.end({ terminalReason: "aborted_streaming" }));
  await h.rt.settled();
  expect(h.driver.starts).toHaveLength(2);
  expect(await reminders()).toHaveLength(0);
  await h.send("after");
  h.driver.last.emit(ev.session("sess-1"), ev.turn(), ev.usage(), ev.end());
  await h.rt.settled();
  expect((await reminders()).map((r) => r.body)).toEqual([await owedText(false)]);
});

test("a human Stop of a command that never opened a turn earns no hint", async () => {
  await begin("owed");
  await h.rt.rawInput({ text: "/context", userId: "u1", by: "<@or>" }); // held behind the open turn
  h.driver.last.emit(ev.usage(), ev.end()); // the loop goes on: the command is written, its turn never opens
  await h.rt.settled();
  expect(h.driver.last.writes.some((w) => w.kind === "raw")).toBe(true);
  expect(await reminders()).toHaveLength(0);
  await h.rt.interrupt({ by: "<@or>" });
  await h.rt.settled();
  expect(await reminders()).toHaveLength(0);
  expect(h.rt.live().status).toBe("idle");
});

test("after the reminder's loop ends, the agent hibernates at its warm window", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  await fresh({ warmWindowMinutes: 1 });
  await begin();
  h.driver.last.emit(work("t1"), ev.usage(), ev.end());
  await h.rt.settled();
  expect(await reminders()).toHaveLength(1);
  h.driver.last.emit(ev.turn(), ev.usage(), ev.end());
  await h.rt.settled();
  await vi.advanceTimersByTimeAsync(59_000);
  await h.rt.settled();
  expect(h.driver.last.stopped).toBe(false);
  await vi.advanceTimersByTimeAsync(1_000);
  await h.rt.settled();
  expect(h.driver.last.stopped).toBe(true);
  expect(h.rt.live().status).toBe("hibernated");
});

test("a stop under way wins over a due reminder: none is enqueued while the process is closing", async () => {
  await begin("owed"); // owed: a reminder would be due at the turn's end
  const p = h.driver.last;
  p.holdStop = true;
  const stopping = h.rt.stop(); // the stop grace: the process is still alive and can end its turn
  await vi.waitFor(() => expect(p.stopped).toBe(true));
  p.emit(ev.usage(), ev.end());
  await h.rt.settled();
  expect(await reminders()).toHaveLength(0);
  expect(p.sent.flat().filter((m) => m.kind === "system")).toHaveLength(0);
  p.releaseStop();
  await stopping;
  await h.rt.settled();
  expect(await reminders()).toHaveLength(0);
});

test("a pending apply-restart wins over a due reminder: the restart is not held up by one", async () => {
  await begin("owed");
  await h.rt.requestRestart(); // waits for the turn to end
  expect(h.rt.live().restartPending).toBe(true);
  h.driver.last.emit(ev.usage(), ev.end());
  await h.rt.settled();
  expect(await reminders()).toHaveLength(0);
  expect(h.rt.live().restartPending).toBe(false);
});

test("a terminate or archive while the outcome is gated leaves no reminder", async () => {
  for (const end of ["terminate", "archive"] as const) {
    await fresh();
    await begin("owed");
    const g = gate();
    const entered = gate();
    const real = h.store.loopOutcome.bind(h.store);
    vi.spyOn(h.store, "loopOutcome").mockImplementation(async (...a) => {
      entered.release();
      await g.open;
      return real(...a);
    });
    h.driver.last.emit(ev.usage(), ev.end());
    await entered.open;
    if (end === "terminate") h.rt.markTerminated({ committed: false });
    else h.rt.markArchived();
    g.release();
    await h.rt.settled();
    expect(await reminders()).toHaveLength(0);
    vi.restoreAllMocks();
    await h.t.sql`delete from messages where to_id = ${h.agentId}`;
  }
});

test("a reminder queued when the process exits wakes a hint loop: no second reminder", async () => {
  await begin("owed");
  h.driver.last.failWrites = true; // the reminder is queued, never delivered
  h.driver.last.emit(ev.usage(), ev.end());
  await h.rt.settled();
  h.driver.last.exit(0);
  await h.rt.settled();
  expect(await reminders()).toHaveLength(1);
  expect(h.driver.starts).toHaveLength(2);
  h.driver.last.emit(
    ev.session("sess-2"),
    ev.turn(),
    work("t2"),
    ev.toolResult("t2"),
    ev.usage(),
    ev.end(),
  ); // did work, told no one
  await h.rt.settled();
  expect(await reminders()).toHaveLength(1);
});

test("no Chat frame for the loop is sent before its reminder is queued", async () => {
  await begin("owed");
  const queuedBefore: boolean[] = [];
  let created = false; // the reminder row exists (the queue entry is placed right after, in the same step)
  const create = h.store.createNotice.bind(h.store);
  vi.spyOn(h.store, "createNotice").mockImplementation(async (...a) => {
    const r = await create(...a);
    created = true;
    return r;
  });
  const reminderSeen = () => created;
  h.bus.subscribeUser("u1", (m) => {
    if (m.type === "chat_changed") queuedBefore.push(reminderSeen());
  });
  h.driver.last.emit(ev.usage(), ev.end());
  await h.rt.settled();
  expect(await reminders()).toHaveLength(1);
  expect(queuedBefore.length).toBeGreaterThanOrEqual(2);
  expect(queuedBefore[0]).toBe(true); // a fetch on the first frame already sees the reminder
});

test("the owed human's Chat is told when the reminder is queued and when its loop ends", async () => {
  await begin("owed");
  const heard: string[] = [];
  h.bus.subscribeUser("u1", (m) => {
    if (m.type === "chat_changed") heard.push("chat");
  });
  h.driver.last.emit(ev.usage(), ev.end());
  await h.rt.settled();
  expect(await reminders()).toHaveLength(1);
  // The reminder's queueing, then the first turn's close: at least two frames.
  const afterQueue = heard.length;
  expect(afterQueue).toBeGreaterThanOrEqual(2);
  h.driver.last.emit(ev.turn());
  await h.rt.settled();
  const atReminderTurn = heard.length;
  h.driver.last.emit(ev.usage(), ev.end());
  await h.rt.settled();
  expect(heard.length).toBeGreaterThan(atReminderTurn); // the reminder's loop ended with a frame to the owed human
});

test("a reminder that could not be delivered still tells the owed human once the loop settles", async () => {
  await begin("owed");
  const heard: string[] = [];
  h.bus.subscribeUser("u1", (m) => {
    if (m.type === "chat_changed") heard.push("chat");
  });
  h.driver.last.failWrites = true;
  h.driver.last.emit(ev.usage(), ev.end());
  await h.rt.settled();
  expect(await reminders()).toHaveLength(1);
  expect(heard.length).toBeGreaterThanOrEqual(3); // the queued reminder, the close, then its settling
  expect(h.rt.live().status).toBe("idle");
});

/** A clean, answered first loop, so the next turn is self-started from idle. */
async function idleAfterAnswer() {
  await begin();
  await h.reply();
  h.driver.last.emit(ev.usage(), ev.end());
  await h.rt.settled();
  expect(await reminders()).toHaveLength(0);
}

test("a loop started by the agent's own cron gets no told-no-one reminder", async () => {
  await idleAfterAnswer();
  h.driver.last.emit(ev.turn(), work("c1"), ev.usage(), ev.end({ originKind: "cron" }));
  await h.rt.settled();
  expect(await reminders()).toHaveLength(0);
});

test("a self-started loop that isn't the agent's cron still gets the told-no-one reminder", async () => {
  await idleAfterAnswer();
  h.driver.last.emit(
    ev.turn(),
    work("n1"),
    ev.usage(),
    ev.end({ originKind: "task-notification" }),
  );
  await h.rt.settled();
  expect((await reminders()).map((r) => r.body)).toEqual([
    notices.reminderText({ untold: true, owed: [] }),
  ]);
});
