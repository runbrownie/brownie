import type { HarnessEvent } from "@brownie/shared";
import { describe, expect, it } from "vitest";
import { createAcpMapper } from "./mapper.ts";
import type { AcpTracker } from "./profile.ts";
import { noTracker } from "./profile.ts";
import { testProfile } from "./test-profile.ts";
import { parseSessionUpdate } from "./wire.ts";

const SID = "sess-1";

const parsed = (update: Record<string, unknown>) => {
  const p = parseSessionUpdate({ sessionId: SID, update });
  if (!p) throw new Error("unparseable");
  return p.update;
};
const chunk = (text: string, messageId?: string, kind = "agent_message_chunk") =>
  parsed({
    sessionUpdate: kind,
    content: { type: "text", text },
    ...(messageId ? { messageId } : {}),
  });
const toolCall = (toolCallId: string, extra: Record<string, unknown> = {}) =>
  parsed({ sessionUpdate: "tool_call", toolCallId, name: "run", status: "in_progress", ...extra });
const toolUpdate = (toolCallId: string, extra: Record<string, unknown>) =>
  parsed({ sessionUpdate: "tool_call_update", toolCallId, ...extra });

const make = (tracker: AcpTracker = noTracker()) => createAcpMapper(testProfile, tracker);
const types = (events: HarnessEvent[]) => events.map((e) => e.type);

describe("ACP mapper", () => {
  it("chunks of one message become one assistant_text at the next message", () => {
    const m = make();
    expect(m.update(chunk("Hel", "m1"), 1, SID).events).toEqual([]);
    expect(m.update(chunk("lo", "m1"), 2, SID).events).toEqual([]);
    const r = m.update(chunk("next", "m2"), 3, SID);
    expect(r.events).toEqual([{ type: "assistant_text", text: "Hello", itemKey: "sess-1:m1" }]);
    expect(m.lastMessageId()).toBe("m2");
    expect(m.flush()).toEqual([{ type: "assistant_text", text: "next", itemKey: "sess-1:m2" }]);
    expect(m.flush()).toEqual([]);
  });

  it("each chunk emits live text_start once and a text_delta", () => {
    const m = make();
    expect(m.update(chunk("a", "m1"), 4, SID).live).toEqual([
      { type: "text_start", itemKey: "sess-1:m1" },
      { type: "text_delta", itemKey: "sess-1:m1", text: "a" },
    ]);
    expect(m.update(chunk("b", "m1"), 5, SID).live).toEqual([
      { type: "text_delta", itemKey: "sess-1:m1", text: "b" },
    ]);
  });

  it("thoughts are live only and stop at the next non-thought update", () => {
    const m = make();
    const a = m.update(chunk("hmm", "t1", "agent_thought_chunk"), 1, SID);
    expect(a.events).toEqual([]);
    expect(a.live).toEqual([{ type: "thinking_start" }]);
    expect(m.update(chunk("more", "t1", "agent_thought_chunk"), 2, SID).live).toEqual([]);
    const b = m.update(chunk("answer", "m1"), 3, SID);
    expect(b.live[0]).toEqual({ type: "thinking_stop" });
    expect(m.lastText()).toBe("answer");
  });

  it("stopThinking ends live thinking still on at a turn's end, once", () => {
    const m = make();
    expect(m.stopThinking()).toEqual([]);
    m.update(chunk("hmm", "t1", "agent_thought_chunk"), 1, SID);
    expect(m.stopThinking()).toEqual([{ type: "thinking_stop" }]);
    expect(m.stopThinking()).toEqual([]);
    // The next thought starts it again.
    expect(m.update(chunk("again", "t2", "agent_thought_chunk"), 2, SID).live).toEqual([
      { type: "thinking_start" },
    ]);
  });

  it("a tool call flushes the open text first", () => {
    const m = make();
    m.update(chunk("before", "m1"), 1, SID);
    const r = m.update(toolCall("c1", { rawInput: { x: 1 } }), 2, SID);
    expect(r.events).toEqual([
      { type: "assistant_text", text: "before", itemKey: "sess-1:m1" },
      {
        type: "tool_call",
        callId: "c1",
        name: "run",
        input: { x: 1 },
        args: { op: "shell", command: "run" },
        itemKey: "sess-1:c1",
      },
    ]);
  });

  it("a completed call becomes a tool_result with its text", () => {
    const m = make();
    m.update(toolCall("c1"), 1, SID);
    const r = m.update(
      toolUpdate("c1", {
        status: "completed",
        content: [
          { type: "content", content: { type: "text", text: "line1" } },
          { type: "content", content: { type: "text", text: "line2" } },
        ],
      }),
      2,
      SID,
    );
    expect(r.events).toEqual([
      { type: "tool_result", callId: "c1", isError: false, text: "line1\nline2" },
    ]);
  });

  it("an in-progress update emits no result", () => {
    const m = make();
    m.update(toolCall("c1"), 1, SID);
    expect(m.update(toolUpdate("c1", { status: "in_progress" }), 2, SID).events).toEqual([]);
  });

  it("a child's call gets its parent's call id once the tracker knows it", () => {
    const tracker: AcpTracker = {
      ...noTracker(),
      parentOf: (c) => (c === "kid" ? "inv/kid" : undefined),
    };
    const m = make(tracker);
    const r = m.update(toolCall("kid:t1"), 1, SID);
    expect(r.events[0]).toMatchObject({
      type: "tool_call",
      callId: "kid:t1",
      parentCallId: "inv/kid",
    });
    const done = m.update(toolUpdate("kid:t1", { status: "completed" }), 2, SID);
    expect(done.events[0]).toMatchObject({
      type: "tool_result",
      callId: "kid:t1",
      parentCallId: "inv/kid",
    });
  });

  it("a child's call with no known parent is still a tool call", () => {
    const m = make();
    const r = m.update(toolCall("unknownkid:t1"), 1, SID);
    expect(r.events).toHaveLength(1);
    expect(r.events[0]).toMatchObject({ type: "tool_call", callId: "unknownkid:t1" });
    expect(r.events[0]).not.toHaveProperty("parentCallId");
    const done = m.update(toolUpdate("unknownkid:t1", { status: "completed" }), 2, SID);
    expect(done.events[0]).toMatchObject({ type: "tool_result", callId: "unknownkid:t1" });
    expect(done.events[0]).not.toHaveProperty("parentCallId");
  });

  it("a failed call with the profile's denial text adds permission_denied", () => {
    const m = make();
    m.update(toolCall("c1"), 1, SID);
    const r = m.update(
      toolUpdate("c1", {
        status: "failed",
        content: [{ type: "content", content: { type: "text", text: "DENIED by policy" } }],
      }),
      2,
      SID,
    );
    expect(r.events).toEqual([
      { type: "tool_result", callId: "c1", isError: true, text: "DENIED by policy" },
      {
        type: "permission_denied",
        callId: "c1",
        toolName: "run",
        reasonType: "policy",
        reason: "DENIED by policy",
      },
    ]);
  });

  it("a failed call without denial text is only an error result", () => {
    const m = make();
    const r = m.update(toolUpdate("c1", { status: "failed", name: "run" }), 1, SID);
    expect(types(r.events)).toEqual(["tool_result"]);
  });

  it("tool events are followed by the tracker's events", () => {
    const seen: string[] = [];
    const tracker: AcpTracker = {
      ...noTracker(),
      onTool: (call) => {
        seen.push(call.toolCallId);
        return [{ type: "cron_deleted", cronId: call.toolCallId }];
      },
    };
    const m = make(tracker);
    const r = m.update(toolCall("c1"), 1, SID);
    expect(types(r.events)).toEqual(["tool_call", "cron_deleted"]);
    expect(seen).toEqual(["c1"]);
  });

  it("a plan becomes plan_updated", () => {
    const m = make();
    const r = m.update(
      parsed({
        sessionUpdate: "plan",
        entries: [
          { content: "one", status: "completed", priority: "high" },
          { content: "two", status: "pending", priority: "low" },
        ],
      }),
      1,
      SID,
    );
    expect(r.events).toEqual([
      {
        type: "plan_updated",
        steps: [
          { text: "one", status: "completed" },
          { text: "two", status: "pending" },
        ],
      },
    ]);
  });

  it("usage_update feeds context() and turnUsage()", () => {
    const m = make();
    expect(m.context()).toBeUndefined();
    expect(m.turnUsage()).toBeUndefined();
    const r = m.update(
      parsed({
        sessionUpdate: "usage_update",
        used: 100,
        size: 1000,
        _meta: { test: { usage: { input: 7, output: 3 } } },
      }),
      1,
      SID,
    );
    expect(r).toEqual({ events: [], live: [] });
    expect(m.context()).toEqual({ tokens: 100, window: 1000 });
    expect(m.turnUsage()).toMatchObject({ inputTokens: 7, outputTokens: 3 });
    m.resetTurn();
    expect(m.turnUsage()).toBeUndefined();
    expect(m.context()).toEqual({ tokens: 100, window: 1000 });
  });

  it("available_commands_update becomes the command list", () => {
    const m = make();
    expect(m.commands()).toBeUndefined();
    m.update(
      parsed({
        sessionUpdate: "available_commands_update",
        availableCommands: [
          { name: "compact", description: "Compact it.", input: { hint: "instructions" } },
          { name: "bare" },
        ],
      }),
      1,
      SID,
    );
    expect(m.commands()).toEqual([
      { name: "compact", description: "Compact it.", argumentHint: "instructions" },
      { name: "bare", description: "", argumentHint: "" },
    ]);
  });

  it("unknown updates map to nothing", () => {
    const m = make();
    for (const kind of [
      "something_new",
      "config_option_update",
      "session_info_update",
      "current_mode_update",
      "user_message_chunk",
    ]) {
      expect(m.update(parsed({ sessionUpdate: kind }), 1, SID)).toEqual({ events: [], live: [] });
    }
  });

  it("lastText is the final message's text and resetTurn clears it", () => {
    const m = make();
    m.update(chunk("first", "m1"), 1, SID);
    m.update(chunk("second", "m2"), 2, SID);
    expect(m.lastText()).toBe("second");
    m.flush();
    expect(m.lastText()).toBe("second");
    m.resetTurn();
    expect(m.lastText()).toBe("");
  });

  it("resetTurn clears lastMessageId: a turn with no assistant message has none", () => {
    const m = make();
    m.update(chunk("first", "m1"), 1, SID);
    m.flush();
    expect(m.lastMessageId()).toBe("m1");
    m.resetTurn();
    expect(m.lastMessageId()).toBeUndefined();
    m.update(toolCall("c1"), 2, SID);
    expect(m.lastMessageId()).toBeUndefined();
  });
});
