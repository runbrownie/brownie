import type { HarnessEvent, HarnessHookPayload } from "@brownie/shared";
import { nextRun } from "@brownie/shared";
import { describe, expect, test } from "vitest";
import type { AcpToolCall } from "../acp/profile.ts";
import { AgyTracker } from "./waiting.ts";

const ROOT = "11111111-1111-4111-8111-111111111111";

const clock = (start = 1_000_000) => {
  let t = start;
  return { now: () => t, tick: (ms: number) => (t += ms) };
};

const call = (
  toolCallId: string,
  name: string,
  status: AcpToolCall["status"],
  rawInput?: unknown,
): AcpToolCall => ({ toolCallId, name, status, rawInput });

const ownStop = (): HarnessHookPayload => ({
  hookEventName: "Stop",
  conversationId: ROOT,
  rootConversationId: ROOT,
  fullyIdle: true,
});

const types = (events: HarnessEvent[]) => events.map((e) => e.type);
const of = <T extends HarnessEvent["type"]>(events: HarnessEvent[], type: T) =>
  events.filter((e): e is Extract<HarnessEvent, { type: T }> => e.type === type);

describe("run_command", () => {
  test("a background run_command starts a shell task that holds the wait", () => {
    const c = clock();
    const t = new AgyTracker(c.now);
    const input = { CommandLine: "sleep 25 && echo bg", IsDaemon: false, WaitMsBeforeAsync: 1000 };
    expect(t.onTool(call("call_1", "run_command", "pending", input), undefined)).toEqual([]);
    expect(t.onTool(call("call_1", "run_command", "in_progress", input), undefined)).toEqual([]);
    // Still running at the agent's own Stop: it went to the background.
    const stop = t.onHook(ownStop());
    expect(stop.ownStop).toBe(true);
    expect(stop.events).toEqual([
      {
        type: "background_task_started",
        taskId: "call_1",
        callId: "call_1",
        kind: "shell",
        command: "sleep 25 && echo bg",
      },
      { type: "background_tasks", tasks: [{ taskId: "call_1", kind: "shell" }] },
    ]);
    // A shell alone holds, with no `waiting` event.
    expect(t.waitState()).toEqual({ holds: true });
    const done = t.onTool(call("call_1", "run_command", "completed", input), undefined);
    expect(done).toEqual([
      { type: "background_task_finished", taskId: "call_1", outcome: "completed", summary: "" },
      { type: "background_tasks", tasks: [] },
    ]);
    expect(t.waitState()).toEqual({ holds: false });
    expect(t.wakeOrigin()).toBe("background_task");
  });

  test("a shell still in_progress past its async threshold starts at the next update", () => {
    const c = clock();
    const t = new AgyTracker(c.now);
    const input = { CommandLine: "npm test", WaitMsBeforeAsync: 1000 };
    t.onTool(call("call_1", "run_command", "pending", input), undefined);
    expect(t.onTool(call("call_1", "run_command", "in_progress", input), undefined)).toEqual([]);
    c.tick(1500);
    // Any later tool call shows it is still running.
    const next = t.onTool(call("call_2", "view_file", "in_progress", {}), undefined);
    expect(types(next)).toEqual(["background_task_started", "background_tasks"]);
    const failed = t.onTool(call("call_1", "run_command", "failed", input), undefined);
    expect(failed[0]).toEqual({
      type: "background_task_finished",
      taskId: "call_1",
      outcome: "failed",
      summary: "",
    });
  });

  test("a quick foreground run_command never becomes a task", () => {
    const c = clock();
    const t = new AgyTracker(c.now);
    const input = { CommandLine: "echo ok", WaitMsBeforeAsync: 5000 };
    t.onTool(call("call_1", "run_command", "pending", input), undefined);
    t.onTool(call("call_1", "run_command", "in_progress", input), undefined);
    c.tick(200);
    expect(t.onTool(call("call_1", "run_command", "completed", input), undefined)).toEqual([]);
    expect(t.onHook(ownStop()).events).toEqual([]);
    expect(t.waitState()).toEqual({ holds: false });
  });

  test("a daemon run_command doesn't hold the wait", () => {
    const c = clock();
    const t = new AgyTracker(c.now);
    const input = { CommandLine: "node server.js", IsDaemon: true, WaitMsBeforeAsync: 500 };
    t.onTool(call("call_d", "run_command", "in_progress", input), undefined);
    const stop = t.onHook(ownStop());
    expect(stop.ownStop).toBe(true);
    expect(stop.events[0]).toEqual({
      type: "background_task_started",
      taskId: "call_d",
      callId: "call_d",
      kind: "shell",
      command: "node server.js",
      monitor: { persistent: true },
    });
    // The turn ends with no `waiting` event and nothing holds.
    expect(t.waitState()).toEqual({ holds: false });
  });

  test("manage_task kill naming a daemon stops it", () => {
    const t = new AgyTracker(clock().now);
    const input = { CommandLine: "node server.js", IsDaemon: true };
    t.onTool(call("call_d", "run_command", "in_progress", input), undefined);
    t.onHook(ownStop());
    const kill = { Action: "kill", TaskId: "call_d" };
    expect(t.onTool(call("call_k", "manage_task", "in_progress", kill), undefined)).toEqual([]);
    const out = t.onTool(call("call_k", "manage_task", "completed", kill), undefined);
    expect(out).toEqual([
      { type: "background_task_finished", taskId: "call_d", outcome: "stopped", summary: "" },
      { type: "background_tasks", tasks: [] },
    ]);
  });

  test("a child's run_command is not the session's background work", () => {
    const t = new AgyTracker(clock().now);
    const id = "22222222-2222-4222-8222-222222222222:call_9";
    t.onTool(
      call(id, "run_command", "in_progress", { CommandLine: "x", WaitMsBeforeAsync: 1 }),
      "k",
    );
    expect(t.onHook(ownStop()).events).toEqual([]);
    expect(t.waitState()).toEqual({ holds: false });
  });
});

describe("schedule", () => {
  test("schedule DurationSeconds 20 → waiting sleep 20000 after Stop, no cron", () => {
    const t = new AgyTracker(clock().now);
    const input = { DurationSeconds: 20, Prompt: "wake" };
    expect(t.onTool(call("call_s", "schedule", "in_progress", input), undefined)).toEqual([]);
    expect(t.onHook(ownStop()).events).toEqual([]);
    expect(t.waitState()).toEqual({
      holds: true,
      event: { type: "waiting", reason: "sleep", durationMs: 20_000 },
    });
    expect(t.onTool(call("call_s", "schedule", "completed", input), undefined)).toEqual([]);
    expect(t.waitState()).toEqual({ holds: false });
    expect(t.wakeOrigin()).toBe("cron");
  });

  test("schedule CronExpression → cron_created with a croner nextFireAt", () => {
    const c = clock(Date.UTC(2026, 11, 24, 10, 0, 30));
    const t = new AgyTracker(c.now);
    const input = { CronExpression: "*/5 * * * *", IsDaemon: true, MaxIterations: 3, Prompt: "p" };
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const expected = nextRun("*/5 * * * *", zone, new Date(c.now()))?.getTime();
    const out = t.onTool(call("call_c", "schedule", "in_progress", input), undefined);
    expect(out).toEqual([
      {
        type: "cron_created",
        cronId: "call_c",
        recurring: true,
        humanSchedule: "*/5 * * * *",
        nextFireAt: expected,
      },
    ]);
    expect(expected).toBeGreaterThan(c.now());
    // A cron never holds the wait.
    expect(t.waitState()).toEqual({ holds: false });
    expect(t.onTool(call("call_c", "schedule", "completed", input), undefined)).toEqual([
      { type: "cron_deleted", cronId: "call_c" },
    ]);
    expect(t.wakeOrigin()).toBe("cron");
  });

  test("MaxIterations 1 is not recurring", () => {
    const t = new AgyTracker(clock().now);
    const input = { CronExpression: "* * * * *", MaxIterations: 1 };
    const [e] = t.onTool(call("call_c", "schedule", "in_progress", input), undefined);
    expect(e).toMatchObject({ type: "cron_created", recurring: false });
  });

  test("a malformed CronExpression → nextFireAt 0", () => {
    const t = new AgyTracker(clock().now);
    const input = { CronExpression: "every tuesday-ish", MaxIterations: 2 };
    let out: HarnessEvent[] = [];
    expect(() => {
      out = t.onTool(call("call_c", "schedule", "in_progress", input), undefined);
    }).not.toThrow();
    expect(out).toEqual([
      {
        type: "cron_created",
        cronId: "call_c",
        recurring: true,
        humanSchedule: "every tuesday-ish",
        nextFireAt: 0,
      },
    ]);
  });
});

describe("wake origin", () => {
  test("a self turn reads it once; a user turn starting clears it", () => {
    const t = new AgyTracker(clock().now);
    const input = { DurationSeconds: 1 };
    t.onTool(call("call_s", "schedule", "in_progress", input), undefined);
    t.onTool(call("call_s", "schedule", "completed", input), undefined);
    // Read by the self turn it woke, then gone: the next self turn isn't stale.
    expect(t.wakeOrigin()).toBe("cron");
    expect(t.wakeOrigin()).toBeUndefined();
    // A shell that ended during a user turn woke nothing once the next user turn starts.
    const sh = { CommandLine: "sleep 9", WaitMsBeforeAsync: 1 };
    t.onTool(call("call_1", "run_command", "in_progress", sh), undefined);
    t.onHook(ownStop());
    t.onTool(call("call_1", "run_command", "completed", sh), undefined);
    t.turnStarted(true);
    expect(t.wakeOrigin()).toBe("background_task");
    t.onTool(call("call_2", "run_command", "in_progress", sh), undefined);
    t.onHook(ownStop());
    t.onTool(call("call_2", "run_command", "completed", sh), undefined);
    t.turnStarted(false);
    expect(t.wakeOrigin()).toBeUndefined();
  });
});

describe("invoke_subagent and stop", () => {
  test("invoke_subagent completing ends nothing", () => {
    const t = new AgyTracker(clock().now);
    const input = { Prompt: "p", Role: "echoer", TypeName: "self" };
    expect(t.onTool(call("call_i", "invoke_subagent", "in_progress", input), undefined)).toEqual(
      [],
    );
    expect(t.onTool(call("call_i", "invoke_subagent", "completed", input), undefined)).toEqual([]);
    // Its entry has no child yet, but it is pending: it holds as a subagent.
    expect(t.waitState()).toEqual({
      holds: true,
      event: { type: "waiting", reason: "subagents" },
    });
  });

  test("onStop ends every task stopped and deletes crons", () => {
    const t = new AgyTracker(clock().now);
    t.onTool(
      call("call_1", "run_command", "in_progress", {
        CommandLine: "sleep 9",
        WaitMsBeforeAsync: 1,
      }),
      undefined,
    );
    t.onTool(
      call("call_d", "run_command", "in_progress", { CommandLine: "srv", IsDaemon: true }),
      undefined,
    );
    t.onTool(call("call_s", "schedule", "in_progress", { DurationSeconds: 5 }), undefined);
    t.onTool(call("call_c", "schedule", "in_progress", { CronExpression: "* * * * *" }), undefined);
    t.onHook(ownStop());
    const out = t.onStop();
    expect(of(out, "background_task_finished")).toEqual([
      { type: "background_task_finished", taskId: "call_1", outcome: "stopped", summary: "" },
      { type: "background_task_finished", taskId: "call_d", outcome: "stopped", summary: "" },
    ]);
    expect(of(out, "cron_deleted")).toEqual([{ type: "cron_deleted", cronId: "call_c" }]);
    expect(out.at(-1)).toEqual({ type: "background_tasks", tasks: [] });
    expect(t.waitState()).toEqual({ holds: false });
    // Stopped tasks are not what woke anything.
    expect(t.wakeOrigin()).toBeUndefined();
    // Their late updates end nothing more.
    expect(t.onTool(call("call_1", "run_command", "failed", {}), undefined)).toEqual([]);
  });
});
