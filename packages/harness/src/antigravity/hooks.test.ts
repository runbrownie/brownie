import { createHash } from "node:crypto";
import type { HarnessEvent, HarnessHookPayload } from "@brownie/shared";
import { describe, expect, test } from "vitest";
import type { AcpToolCall } from "../acp/profile.ts";
import { AgyTracker } from "./waiting.ts";

const ROOT = "11111111-1111-4111-8111-111111111111";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

const clock = (start = 1_000_000) => {
  let t = start;
  return { now: () => t, tick: (ms: number) => (t += ms) };
};

const invoke = (
  toolCallId: string,
  subagents: { Prompt?: string; Role?: string; TypeName?: string }[],
  status: AcpToolCall["status"] = "in_progress",
): AcpToolCall => ({
  toolCallId,
  name: "invoke_subagent",
  status,
  rawInput: { Subagents: subagents },
});

const start = (child: string, prompt?: string): HarnessHookPayload => ({
  hookEventName: "SessionStart",
  conversationId: child,
  rootConversationId: ROOT,
  ...(prompt === undefined ? {} : { promptHash: hash(prompt) }),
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

describe("matching children to entries", () => {
  test("invoke_subagent with two same-Role entries: children matched by promptHash get two cards", () => {
    const t = new AgyTracker(clock().now);
    t.onTool(
      invoke("call_i", [
        { Prompt: "check the api", Role: "checker", TypeName: "self" },
        { Prompt: "check the web", Role: "checker", TypeName: "reviewer" },
      ]),
      undefined,
    );
    // The second entry's child starts first: its hash, not its order, picks the entry.
    const b = t.onHook(start(B, "check the web"));
    expect(started(b.events)).toEqual([
      {
        type: "background_task_started",
        taskId: `call_i/${B}`,
        callId: "call_i",
        kind: "agent",
        description: "checker",
        subagentType: "reviewer",
      },
    ]);
    expect(b.events.at(-1)).toEqual({
      type: "background_tasks",
      tasks: [{ taskId: `call_i/${B}`, kind: "agent", description: "checker" }],
    });
    const a = t.onHook(start(A, "check the api"));
    expect(started(a.events)).toEqual([
      {
        type: "background_task_started",
        taskId: `call_i/${A}`,
        callId: "call_i",
        kind: "agent",
        description: "checker",
      },
    ]);
    expect(t.parentOf(A)).toBe(`call_i/${A}`);
    expect(t.parentOf(B)).toBe(`call_i/${B}`);
    expect(t.waitState()).toEqual({
      holds: true,
      event: { type: "waiting", reason: "subagents" },
    });
  });

  test("a child with no matching hash takes the oldest free entry", () => {
    const t = new AgyTracker(clock().now);
    t.onTool(
      invoke("call_i", [
        { Prompt: "one", Role: "first" },
        { Prompt: "two", Role: "second" },
      ]),
      undefined,
    );
    const a = t.onHook(start(A, "something else"));
    // Matched without its hash in a two-entry call: no Role on the card.
    expect(started(a.events)).toEqual([
      { type: "background_task_started", taskId: `call_i/${A}`, callId: "call_i", kind: "agent" },
    ]);
    // The next child (no hash at all) takes the next free entry.
    const b = t.onHook(start(B));
    expect(started(b.events)[0]?.taskId).toBe(`call_i/${B}`);
  });

  test("a hash-less child of a single-entry call keeps its Role", () => {
    const t = new AgyTracker(clock().now);
    t.onTool(invoke("call_i", [{ Prompt: "one", Role: "solo", TypeName: "self" }]), undefined);
    const a = t.onHook(start(A));
    expect(started(a.events)[0]).toMatchObject({ description: "solo" });
  });

  test("a single entry and a non-matching hash still yields a card with the Role", () => {
    const t = new AgyTracker(clock().now);
    t.onTool(invoke("call_i", [{ Prompt: "one", Role: "solo", TypeName: "self" }]), undefined);
    const a = t.onHook(start(A, "not the prompt"));
    expect(started(a.events)[0]).toMatchObject({ description: "solo" });
  });

  test("the flat rawInput (Prompt, Role, TypeName) is one entry", () => {
    const t = new AgyTracker(clock().now);
    t.onTool(
      {
        toolCallId: "call_i",
        name: "invoke_subagent",
        status: "in_progress",
        rawInput: { Prompt: "echo", Role: "echoer", TypeName: "self" },
      },
      undefined,
    );
    const a = t.onHook(start(A, "echo"));
    expect(started(a.events)[0]).toMatchObject({ taskId: `call_i/${A}`, description: "echoer" });
  });

  test("a child's SessionStart before the invoke call is held, then matched", () => {
    const c = clock();
    const t = new AgyTracker(c.now);
    const early = t.onHook(start(A, "late call"));
    expect(early).toEqual({ events: [], live: [], ownStop: false });
    expect(t.parentOf(A)).toBeUndefined();
    // Held, it still counts as subagent work.
    expect(t.waitState()).toMatchObject({ holds: true });
    // Its tool use before the match is kept, not dropped.
    t.onHook(postTool(A, "call_7", "send_message"));
    c.tick(3000);
    const matched = t.onTool(invoke("call_i", [{ Prompt: "late call", Role: "late" }]), undefined);
    expect(matched.map((e) => e.type)).toEqual([
      "background_task_started",
      "tool_call",
      "tool_result",
      "background_tasks",
    ]);
    expect(matched[0]).toMatchObject({ taskId: `call_i/${A}`, description: "late" });
    expect(t.parentOf(A)).toBe(`call_i/${A}`);
  });
});

describe("child hooks", () => {
  test("a child's PostToolUse is live progress on its card", () => {
    const c = clock();
    const t = new AgyTracker(c.now);
    t.onTool(invoke("call_i", [{ Prompt: "p", Role: "tester", TypeName: "self" }]), undefined);
    t.onHook(start(A, "p"));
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
        tokens: 0,
        durationMs: 4000,
        lastTool: "run_command",
      },
    ]);
  });

  test("a child's send_message PostToolUse becomes a tool row under its card", () => {
    const t = new AgyTracker(clock().now);
    t.onTool(invoke("call_i", [{ Prompt: "p", Role: "r" }]), undefined);
    t.onHook(start(A, "p"));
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
    t.onTool(
      invoke("call_i", [
        { Prompt: "a", Role: "ra" },
        { Prompt: "b", Role: "rb" },
      ]),
      undefined,
    );
    t.onHook(start(A, "a"));
    t.onHook(start(B, "b"));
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
        tasks: [{ taskId: `call_i/${B}`, kind: "agent", description: "rb" }],
      },
    ]);
    expect(t.wakeOrigin()).toBe("background_task");
    const b = t.onHook(stop(B, { error: true }));
    expect(b.events[0]).toMatchObject({ taskId: `call_i/${B}`, outcome: "failed" });
    expect(t.waitState()).toEqual({ holds: false });
  });

  test("an error terminationReason fails the card", () => {
    const t = new AgyTracker(clock().now);
    t.onTool(invoke("call_i", [{ Prompt: "a", Role: "ra" }]), undefined);
    t.onHook(start(A, "a"));
    const out = t.onHook(stop(A, { terminationReason: "error" }));
    expect(out.events[0]).toMatchObject({ outcome: "failed" });
  });

  test("manage_subagents kill stops the named child", () => {
    const t = new AgyTracker(clock().now);
    t.onTool(
      invoke("call_i", [
        { Prompt: "a", Role: "ra" },
        { Prompt: "b", Role: "rb" },
      ]),
      undefined,
    );
    t.onHook(start(A, "a"));
    t.onHook(start(B, "b"));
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
        tasks: [{ taskId: `call_i/${B}`, kind: "agent", description: "rb" }],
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
      taskId: `call_i/${B}`,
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
    t.onTool(
      invoke("call_i", [
        { Prompt: "a", Role: "ra" },
        { Prompt: "b", Role: "rb" },
      ]),
      undefined,
    );
    t.onHook(start(A, "a"));
    const out = t.onStop();
    expect(out).toEqual([
      { type: "background_task_finished", taskId: `call_i/${A}`, outcome: "stopped", summary: "" },
      { type: "background_tasks", tasks: [] },
    ]);
    expect(t.waitState()).toEqual({ holds: false });
  });

  test("a failed invoke_subagent drops its unmatched entries", () => {
    const t = new AgyTracker(clock().now);
    t.onTool(invoke("call_i", [{ Prompt: "a", Role: "ra" }]), undefined);
    t.onTool(invoke("call_i", [{ Prompt: "a", Role: "ra" }], "failed"), undefined);
    expect(t.waitState()).toEqual({ holds: false });
  });
});
