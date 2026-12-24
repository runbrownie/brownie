import { describe, expect, it } from "vitest";
import fixtures from "./__fixtures__/updates.json" with { type: "json" };
import { parsePromptResult, parseSessionUpdate } from "./wire.ts";

describe("ACP wire parsers", () => {
  it("agent_message_chunk keeps messageId and text", () => {
    expect(parseSessionUpdate(fixtures.agent_message_chunk)?.update).toEqual({
      sessionUpdate: "agent_message_chunk",
      text: "hi",
      messageId: "step-1",
    });
  });

  it("tool_call keeps toolCallId, name, status, rawInput", () => {
    const u = parseSessionUpdate(fixtures.tool_call)?.update;
    expect(u).toMatchObject({
      sessionUpdate: "tool_call",
      call: {
        toolCallId: "call_3271272202919360170",
        name: "invoke_subagent",
        status: "in_progress",
        rawInput: { Role: "echoer", TypeName: "self" },
      },
    });
  });

  it("tool_call_update keeps the new status", () => {
    const u = parseSessionUpdate(fixtures.tool_call_update)?.update;
    expect(u).toMatchObject({ sessionUpdate: "tool_call_update", call: { status: "completed" } });
  });

  it("usage_update reads used, size and _meta turnUsage", () => {
    const u = parseSessionUpdate(fixtures.usage_update)?.update as {
      used: number;
      size: number;
      _meta: { antigravity: { turnUsage: { inputTokens: number } } };
    };
    expect(u.used).toBe(11198);
    expect(u.size).toBe(1048576);
    expect(u._meta.antigravity.turnUsage.inputTokens).toBe(11186);
  });

  it("available_commands_update keeps the commands", () => {
    const u = parseSessionUpdate(fixtures.available_commands_update)?.update;
    expect(u).toMatchObject({
      sessionUpdate: "available_commands_update",
      commands: [{ name: "compact" }],
    });
  });

  it("an unknown sessionUpdate parses as unknown, not an error", () => {
    expect(parseSessionUpdate(fixtures.unknown)?.update).toEqual({
      sessionUpdate: "plan_progress",
    });
  });

  it("a malformed known update degrades to unknown; a non-update is undefined", () => {
    expect(
      parseSessionUpdate({ sessionId: "s", update: { sessionUpdate: "tool_call" } })?.update,
    ).toEqual({ sessionUpdate: "tool_call" });
    expect(parseSessionUpdate({ nope: 1 })).toBeUndefined();
  });

  it("the prompt result keeps stopReason and usage", () => {
    expect(parsePromptResult(fixtures.promptResult)).toMatchObject({
      stopReason: "end_turn",
      usage: { inputTokens: 11186 },
    });
    expect(parsePromptResult({ stopReason: "end_turn" })).toEqual({ stopReason: "end_turn" });
    expect(parsePromptResult({})).toBeUndefined();
  });
});

describe("ACP plan update", () => {
  it("plan keeps entries' content and status", () => {
    const p = parseSessionUpdate({
      sessionId: "s",
      update: {
        sessionUpdate: "plan",
        entries: [{ content: "do it", status: "in_progress", priority: "high" }],
      },
    });
    expect(p?.update).toEqual({
      sessionUpdate: "plan",
      entries: [{ content: "do it", status: "in_progress" }],
    });
  });
});
