import { expect, test } from "vitest";
import { AGY_HOOK_EVENTS, harnessHookPayloadSchema } from "./harness-hooks.ts";

const CHILD = "11111111-2222-3333-4444-555555555555";
const ROOT = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

test("the hook events are agy's six", () => {
  expect(AGY_HOOK_EVENTS).toEqual([
    "SessionStart",
    "PreToolUse",
    "PostToolUse",
    "PreInvocation",
    "PostInvocation",
    "Stop",
  ]);
});

test("a live PreToolUse payload keeps only allowlisted fields", () => {
  // F§4's shape: the common fields, toolCall {id, name, args}, stepIdx, result, error; plus the text that must never travel.
  const live = {
    hookEventName: "PreToolUse",
    conversationId: CHILD,
    rootConversationId: ROOT,
    cwd: "/workspace",
    modelName: "gemini-model",
    transcriptPath: "/home/agent/.gemini/transcript.jsonl",
    lastUserInput: "secret first prompt",
    stepIdx: 3,
    result: "sub-ok",
    error: false,
    toolCall: {
      id: "call_3336",
      name: "run_command",
      args: { CommandLine: "echo sub-ok", Cwd: "/workspace", Prompt: "do the thing" },
    },
  };
  expect(harnessHookPayloadSchema.parse(live)).toEqual({
    hookEventName: "PreToolUse",
    conversationId: CHILD,
    rootConversationId: ROOT,
    error: false,
    toolCall: { id: "call_3336", name: "run_command", args: { CommandLine: "echo sub-ok" } },
  });
});

test("invoke_subagent keeps its Subagents' Role and TypeName only", () => {
  const out = harnessHookPayloadSchema.parse({
    hookEventName: "PreToolUse",
    conversationId: ROOT,
    rootConversationId: ROOT,
    toolCall: {
      id: "call_1",
      name: "invoke_subagent",
      args: { Subagents: [{ Role: "echoer", TypeName: "self", Prompt: "run echo" }] },
    },
  });
  expect(out.toolCall?.args?.Subagents).toEqual([{ Role: "echoer", TypeName: "self" }]);
});

test("a CommandLine over 500 chars is refused", () => {
  const payload = (len: number) => ({
    hookEventName: "PreToolUse",
    conversationId: ROOT,
    rootConversationId: ROOT,
    toolCall: { id: "call_1", name: "run_command", args: { CommandLine: "x".repeat(len) } },
  });
  expect(harnessHookPayloadSchema.safeParse(payload(500)).success).toBe(true);
  expect(harnessHookPayloadSchema.safeParse(payload(501)).success).toBe(false);
});

test("ids over 200 chars and too many ConversationIds or Subagents are refused", () => {
  const base = { hookEventName: "PostToolUse", conversationId: ROOT, rootConversationId: ROOT };
  expect(
    harnessHookPayloadSchema.safeParse({ ...base, conversationId: "c".repeat(201) }).success,
  ).toBe(false);
  const tool = (args: object) => ({
    ...base,
    toolCall: { id: "call_1", name: "manage_subagents", args },
  });
  expect(
    harnessHookPayloadSchema.safeParse(tool({ ConversationIds: Array(50).fill(CHILD) })).success,
  ).toBe(true);
  expect(
    harnessHookPayloadSchema.safeParse(tool({ ConversationIds: Array(51).fill(CHILD) })).success,
  ).toBe(false);
  expect(
    harnessHookPayloadSchema.safeParse(tool({ Subagents: Array(21).fill({ Role: "r" }) })).success,
  ).toBe(false);
});

test("an unknown hookEventName is refused", () => {
  expect(
    harnessHookPayloadSchema.safeParse({
      hookEventName: "Notification",
      conversationId: ROOT,
      rootConversationId: ROOT,
    }).success,
  ).toBe(false);
});

test("Stop keeps fullyIdle and terminationReason", () => {
  const out = harnessHookPayloadSchema.parse({
    hookEventName: "Stop",
    conversationId: CHILD,
    rootConversationId: ROOT,
    continuationActive: false,
    executionNum: 2,
    error: false,
    fullyIdle: true,
    terminationReason: "completed",
  });
  expect(out).toEqual({
    hookEventName: "Stop",
    conversationId: CHILD,
    rootConversationId: ROOT,
    error: false,
    fullyIdle: true,
    terminationReason: "completed",
  });
});

test("a child's SessionStart keeps promptHash", () => {
  const out = harnessHookPayloadSchema.parse({
    hookEventName: "SessionStart",
    conversationId: CHILD,
    rootConversationId: ROOT,
    promptHash: "0123456789abcdef",
  });
  expect(out.promptHash).toBe("0123456789abcdef");
});

test("promptHash on the root's SessionStart or on PreToolUse is refused", () => {
  expect(
    harnessHookPayloadSchema.safeParse({
      hookEventName: "SessionStart",
      conversationId: ROOT,
      rootConversationId: ROOT,
      promptHash: "0123456789abcdef",
    }).success,
  ).toBe(false);
  expect(
    harnessHookPayloadSchema.safeParse({
      hookEventName: "PreToolUse",
      conversationId: CHILD,
      rootConversationId: ROOT,
      promptHash: "0123456789abcdef",
      toolCall: { id: "call_1", name: "run_command" },
    }).success,
  ).toBe(false);
});

test("a promptHash that isn't 16 hex chars is refused", () => {
  const withHash = (promptHash: string) =>
    harnessHookPayloadSchema.safeParse({
      hookEventName: "SessionStart",
      conversationId: CHILD,
      rootConversationId: ROOT,
      promptHash,
    }).success;
  expect(withHash("0123456789abcde")).toBe(false);
  expect(withHash("0123456789abcdef0")).toBe(false);
  expect(withHash("0123456789ABCDEF")).toBe(false);
  expect(withHash("0123456789abcdeg")).toBe(false);
});
