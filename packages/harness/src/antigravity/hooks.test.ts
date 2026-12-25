import type { HarnessEvent, HarnessHookPayload } from "@brownie/shared";
import { describe, expect, test } from "vitest";
import type { AcpToolCall } from "../acp/profile.ts";
import { AgyTracker } from "./waiting.ts";

const ROOT = "11111111-1111-4111-8111-111111111111";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const clock = (start = 1_000_000) => {
  let t = start;
  return { now: () => t, tick: (ms: number) => (t += ms) };
};

/** agy 1.6.4's `invoke_subagent` input: one flat `{Prompt, Role, TypeName}` per call. */
const invoke = (
  toolCallId: string,
  input: { Prompt?: string; Role?: string; TypeName?: string },
  status: AcpToolCall["status"] = "in_progress",
): AcpToolCall => ({
  toolCallId,
  name: "invoke_subagent",
  status,
  rawInput: input,
});

const start = (child: string): HarnessHookPayload => ({
  hookEventName: "SessionStart",
  conversationId: child,
  rootConversationId: ROOT,
});
const postTool = (
  child: string,
  id: string,
  name: string,
  error?: boolean,
): HarnessHookPayload => ({
  hookEventName: "PostToolUse",
  conversationId: child,
  rootConversationId: ROOT,
  toolCall: { id, name },
  ...(error === undefined ? {} : { error }),
});
const stop = (child: string, extra: Partial<HarnessHookPayload> = {}): HarnessHookPayload => ({
  hookEventName: "Stop",
  conversationId: child,
  rootConversationId: ROOT,
  fullyIdle: true,
  ...extra,
});

const started = (events: HarnessEvent[]) =>
  events.filter(
    (e): e is Extract<HarnessEvent, { type: "background_task_started" }> =>
      e.type === "background_task_started",
  );

describe("joining children to calls", () => {
  test("sequential calls: each child joins its call exactly and keeps its Role", () => {
    const t = new AgyTracker(clock().now);
    t.onTool(
      invoke("call_1", { Prompt: "check the api", Role: "checker", TypeName: "reviewer" }),
      undefined,
    );
    const a = t.onHook(start(A));
    expect(started(a.events)).toEqual([
      {
        type: "background_task_started",
        taskId: `call_1/${A}`,
        callId: "call_1",
        kind: "agent",
        description: "checker",
        subagentType: "reviewer",
      },
    ]);
    expect(a.events.at(-1)).toEqual({
      type: "background_tasks",
      tasks: [{ taskId: `call_1/${A}`, kind: "agent", description: "checker" }],
    });
    t.onTool(
      invoke("call_2", { Prompt: "check the web", Role: "checker", TypeName: "self" }),
      undefined,
    );
    const b = t.onHook(start(B));
    expect(started(b.events)).toEqual([
      {
        type: "background_task_started",
        taskId: `call_2/${B}`,
        callId: "call_2",
        kind: "agent",
        description: "checker",
      },
    ]);
    expect(t.parentOf(A)).toBe(`call_1/${A}`);
    expect(t.parentOf(B)).toBe(`call_2/${B}`);
    expect(t.waitState()).toEqual({
      holds: true,
      event: { type: "waiting", reason: "subagents" },
    });
  });

  test("a certain join of a call with no Role and TypeName self says neither, and isn't uncertain", () => {
    const t = new AgyTracker(clock().now);
    t.onTool(invoke("call_1", { Prompt: "plain", TypeName: "self" }), undefined);
    expect(started(t.onHook(start(A)).events)).toEqual([
      { type: "background_task_started", taskId: `call_1/${A}`, callId: "call_1", kind: "agent" },
    ]);
  });

  test("two parallel calls, children starting in reverse order: oldest call first, both cards uncertain", () => {
    const t = new AgyTracker(clock().now);
    t.onTool(invoke("call_1", { Prompt: "one", Role: "first", TypeName: "reviewer" }), undefined);
    t.onTool(invoke("call_2", { Prompt: "two", Role: "second", TypeName: "reviewer" }), undefined);
    // B is really call_2's child, but nothing on the wire says so: it joins the oldest waiting call.
    const b = t.onHook(start(B));
    expect(started(b.events)).toEqual([
      {
        type: "background_task_started",
        taskId: `call_1/${B}`,
        callId: "call_1",
        kind: "agent",
        uncertain: true,
      },
    ]);
    // Only one call waits now, but it was already in doubt: still no Role.
    const a = t.onHook(start(A));
    expect(started(a.events)).toEqual([
      {
        type: "background_task_started",
        taskId: `call_2/${A}`,
        callId: "call_2",
        kind: "agent",
        uncertain: true,
      },
    ]);
    expect(a.events.at(-1)).toEqual({
      type: "background_tasks",
      tasks: [
        { taskId: `call_1/${B}`, kind: "agent" },
        { taskId: `call_2/${A}`, kind: "agent" },
      ],
    });
  });

  test("two held children, then two sequential calls: both cards uncertain", () => {
    const t = new AgyTracker(clock().now);
    t.onHook(start(A));
    t.onHook(start(B));
    const one = t.onTool(
      invoke("call_1", { Prompt: "one", Role: "first", TypeName: "reviewer" }),
      undefined,
    );
    expect(started(one)).toEqual([
      {
        type: "background_task_started",
        taskId: `call_1/${A}`,
        callId: "call_1",
        kind: "agent",
        uncertain: true,
      },
    ]);
    // B is the only held child for the only waiting call, but it might as well be call_1's: still no Role.
    const two = t.onTool(
      invoke("call_2", { Prompt: "two", Role: "second", TypeName: "reviewer" }),
      undefined,
    );
    expect(started(two)).toEqual([
      {
        type: "background_task_started",
        taskId: `call_2/${B}`,
        callId: "call_2",
        kind: "agent",
        uncertain: true,
      },
    ]);
  });

  test("a child that starts after a stop doesn't join the next turn's call", () => {
    const t = new AgyTracker(clock().now);
    t.turnStarted(false);
    t.onTool(invoke("call_1", { Prompt: "one", Role: "first" }), undefined);
    t.onStop();
    expect(t.onHook(start(A)).events).toEqual([]);
    t.turnStarted(false);
    expect(
      started(t.onTool(invoke("call_2", { Prompt: "two", Role: "second" }), undefined)),
    ).toEqual([]);
    expect(t.parentOf(A)).toBeUndefined();
    // The next turn's own child joins its call exactly.
    expect(started(t.onHook(start(B)).events)).toEqual([
      {
        type: "background_task_started",
        taskId: `call_2/${B}`,
        callId: "call_2",
        kind: "agent",
        description: "second",
      },
    ]);
  });

  test("a call input without Prompt or Role waits for its update; the call keeps one card", () => {
    const t = new AgyTracker(clock().now);
    t.onTool({ toolCallId: "call_i", name: "invoke_subagent", status: "pending" }, undefined);
    expect(t.waitState()).toEqual({ holds: false });
    t.onTool(invoke("call_i", { Prompt: "echo", Role: "echoer", TypeName: "self" }), undefined);
    // The same call seen again adds no second card.
    t.onTool(invoke("call_i", { Prompt: "echo", Role: "echoer", TypeName: "self" }), undefined);
    const a = t.onHook(start(A));
    expect(started(a.events)[0]).toMatchObject({ taskId: `call_i/${A}`, description: "echoer" });
    expect(started(t.onHook(start(B)).events)).toEqual([]);
  });

  test("a child's SessionStart before the invoke call is held, then joined", () => {
    const c = clock();
    const t = new AgyTracker(c.now);
    const early = t.onHook(start(A));
    expect(early).toEqual({ events: [], live: [], ownStop: false });
    expect(t.parentOf(A)).toBeUndefined();
    // Its tool use before the join is kept, not dropped.
    t.onHook(postTool(A, "call_7", "send_message"));
    c.tick(3000);
    const matched = t.onTool(invoke("call_i", { Prompt: "late call", Role: "late" }), undefined);
    expect(matched.map((e) => e.type)).toEqual([
      "background_task_started",
      "tool_call",
      "tool_result",
      "background_tasks",
    ]);
    expect(matched[0]).toMatchObject({ taskId: `call_i/${A}`, description: "late" });
    expect(t.parentOf(A)).toBe(`call_i/${A}`);
  });

  test("an unmatched held child alone doesn't hold the wait", () => {
    const t = new AgyTracker(clock().now);
    t.onHook(start(A));
    expect(t.waitState()).toEqual({ holds: false });
  });

  test("a late child SessionStart after a stop brings no Waiting back", () => {
    const t = new AgyTracker(clock().now);
    t.onTool(invoke("call_i", { Prompt: "a", Role: "ra" }), undefined);
    expect(t.waitState()).toMatchObject({ holds: true });
    t.onStop();
    expect(t.waitState()).toEqual({ holds: false });
    const late = t.onHook(start(A));
    expect(late.events).toEqual([]);
    expect(t.waitState()).toEqual({ holds: false });
  });
});

describe("child hooks", () => {
  test("a child's PostToolUse is live progress on its card", () => {
    const c = clock();
    const t = new AgyTracker(c.now);
    t.onTool(invoke("call_i", { Prompt: "p", Role: "tester", TypeName: "self" }), undefined);
    t.onHook(start(A));
    c.tick(4000);
    const out = t.onHook(postTool(A, "call_1", "run_command"));
    expect(out.events).toEqual([]);
    expect(out.live).toEqual([
      {
        type: "subagent_progress",
        callId: `call_i/${A}`,
        description: "tester",
        subagentType: "",
        toolUses: 1,
        durationMs: 4000,
        lastTool: "run_command",
      },
    ]);
  });

  test("a child's send_message PostToolUse becomes a tool row under its card", () => {
    const t = new AgyTracker(clock().now);
    t.onTool(invoke("call_i", { Prompt: "p", Role: "r" }), undefined);
    t.onHook(start(A));
    const out = t.onHook(postTool(A, "call_5", "send_message"));
    expect(out.events).toEqual([
      {
        type: "tool_call",
        callId: `${A}:call_5`,
        name: "send_message",
        input: {},
        args: { op: "other" },
        parentCallId: `call_i/${A}`,
      },
      {
        type: "tool_result",
        callId: `${A}:call_5`,
        isError: false,
        text: "",
        parentCallId: `call_i/${A}`,
      },
    ]);
    expect(out.live).toHaveLength(1);
  });

  test("a child's Stop fullyIdle finishes its card completed; with error, failed", () => {
    const c = clock();
    const t = new AgyTracker(c.now);
    t.onTool(invoke("call_i", { Prompt: "a", Role: "ra" }), undefined);
    t.onHook(start(A));
    t.onTool(invoke("call_j", { Prompt: "b", Role: "rb" }), undefined);
    t.onHook(start(B));
    t.onHook(postTool(A, "call_1", "view_file"));
    t.onHook(postTool(A, "call_2", "run_command"));
    c.tick(72_000);
    // A Stop that isn't fully idle ends nothing.
    expect(t.onHook(stop(A, { fullyIdle: false })).events).toEqual([]);
    const a = t.onHook(stop(A));
    expect(a.ownStop).toBe(false);
    expect(a.events).toEqual([
      {
        type: "background_task_finished",
        taskId: `call_i/${A}`,
        outcome: "completed",
        summary: "",
        usage: { toolUses: 2, tokens: 0, durationMs: 72_000 },
      },
      {
        type: "background_tasks",
        tasks: [{ taskId: `call_j/${B}`, kind: "agent", description: "rb" }],
      },
    ]);
    expect(t.wakeOrigin()).toBe("background_task");
    const b = t.onHook(stop(B, { error: true }));
    expect(b.events[0]).toMatchObject({ taskId: `call_j/${B}`, outcome: "failed" });
    expect(t.waitState()).toEqual({ holds: false });
  });

  test("an error terminationReason fails the card", () => {
    const t = new AgyTracker(clock().now);
    t.onTool(invoke("call_i", { Prompt: "a", Role: "ra" }), undefined);
    t.onHook(start(A));
    const out = t.onHook(stop(A, { terminationReason: "error" }));
    expect(out.events[0]).toMatchObject({ outcome: "failed" });
  });

  test("manage_subagents kill stops the named child", () => {
    const t = new AgyTracker(clock().now);
    t.onTool(invoke("call_i", { Prompt: "a", Role: "ra" }), undefined);
    t.onHook(start(A));
    t.onTool(invoke("call_j", { Prompt: "b", Role: "rb" }), undefined);
    t.onHook(start(B));
    const kill: AcpToolCall = {
      toolCallId: "call_k",
      name: "manage_subagents",
      status: "completed",
      rawInput: { Action: "kill", ConversationIds: [A] },
    };
    expect(t.onTool(kill, undefined)).toEqual([
      { type: "background_task_finished", taskId: `call_i/${A}`, outcome: "stopped", summary: "" },
      {
        type: "background_tasks",
        tasks: [{ taskId: `call_j/${B}`, kind: "agent", description: "rb" }],
      },
    ]);
    // The same kill arriving as the root's hook ends nothing twice; kill_all ends the rest.
    const viaHook = t.onHook({
      hookEventName: "PostToolUse",
      conversationId: ROOT,
      rootConversationId: ROOT,
      toolCall: { id: "call_k2", name: "manage_subagents", args: { Action: "kill_all" } },
    });
    expect(viaHook.events[0]).toEqual({
      type: "background_task_finished",
      taskId: `call_j/${B}`,
      outcome: "stopped",
      summary: "",
    });
    expect(t.waitState()).toEqual({ holds: false });
    // A killed child's late Stop ends nothing.
    expect(t.onHook(stop(A)).events).toEqual([]);
  });

  test("Stop with rootConversationId = conversationId is ownStop; a child's isn't", () => {
    const t = new AgyTracker(clock().now);
    expect(t.onHook(stop(ROOT)).ownStop).toBe(true);
    expect(t.onHook(stop(A)).ownStop).toBe(false);
    expect(
      t.onHook({ hookEventName: "PostToolUse", conversationId: ROOT, rootConversationId: ROOT })
        .ownStop,
    ).toBe(false);
  });

  test("onStop stops running children and drops pending entries", () => {
    const t = new AgyTracker(clock().now);
    t.onTool(invoke("call_i", { Prompt: "a", Role: "ra" }), undefined);
    t.onTool(invoke("call_j", { Prompt: "b", Role: "rb" }), undefined);
    t.onHook(start(A));
    const out = t.onStop();
    expect(out).toEqual([
      { type: "background_task_finished", taskId: `call_i/${A}`, outcome: "stopped", summary: "" },
      { type: "background_tasks", tasks: [] },
    ]);
    expect(t.waitState()).toEqual({ holds: false });
  });

  test("a failed invoke_subagent drops its waiting entry", () => {
    const t = new AgyTracker(clock().now);
    t.onTool(invoke("call_i", { Prompt: "a", Role: "ra" }), undefined);
    t.onTool(invoke("call_i", { Prompt: "a", Role: "ra" }, "failed"), undefined);
    expect(t.waitState()).toEqual({ holds: false });
  });
});
