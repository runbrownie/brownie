import { describe, expect, test } from "vitest";
import {
  anyEventSchema,
  handbackReasonSchema,
  harnessEventSchema,
  MAX_BODY_BYTES,
  sendMessagesBodySchema,
  sessionEventSchema,
  toolDetailSchema,
} from "./index.ts";

describe("event schemas", () => {
  test("rejects an unknown type and an unknown spawn error fix", () => {
    expect(anyEventSchema.safeParse({ type: "nope" }).success).toBe(false);
    expect(
      anyEventSchema.safeParse({ type: "error", source: "spawn", message: "x", fix: "nope" })
        .success,
    ).toBe(false);
  });

  test("session event DTO nests the event", () => {
    const dto = {
      seq: 3,
      agentRef: "devdevde",
      turnId: null,
      at: "2026-11-18T00:00:00.000Z",
      event: { type: "turn_started" },
      truncated: { "event.content": 2_000_000 },
    };
    expect(sessionEventSchema.parse(dto)).toEqual(dto);
  });
});

describe("sendMessagesBodySchema", () => {
  test("trims and rejects empty", () => {
    expect(
      sendMessagesBodySchema.safeParse({ to: ["dev"], body: "   ", urgent: false }).success,
    ).toBe(false);
    expect(sendMessagesBodySchema.parse({ to: ["dev"], body: " hi ", urgent: true })).toEqual({
      to: ["dev"],
      body: "hi",
      urgent: true,
    });
  });
  test("limits UTF-8 bytes, not chars", () => {
    const ok = "é".repeat(MAX_BODY_BYTES / 2);
    const tooBig = `${ok}x`;
    expect(sendMessagesBodySchema.safeParse({ to: ["dev"], body: ok, urgent: false }).success).toBe(
      true,
    );
    expect(
      sendMessagesBodySchema.safeParse({ to: ["dev"], body: tooBig, urgent: false }).success,
    ).toBe(false);
  });
});

describe("neutral harness events", () => {
  test("compacted with its context sizes", () => {
    const out = harnessEventSchema.parse({
      type: "compacted",
      trigger: "manual",
      preTokens: 11550,
      postTokens: 3120,
    });
    expect(out).toEqual({
      type: "compacted",
      trigger: "manual",
      preTokens: 11550,
      postTokens: 3120,
    });
  });

  test("compacted without sizes (the context didn't shrink) is valid", () => {
    expect(harnessEventSchema.parse({ type: "compacted", trigger: "manual" })).toEqual({
      type: "compacted",
      trigger: "manual",
    });
  });

  test("a tool call whose args don't match their op is refused", () => {
    expect(
      harnessEventSchema.safeParse({
        type: "tool_call",
        callId: "c",
        name: "Bash",
        input: {},
        args: { op: "shell" },
      }).success,
    ).toBe(false);
  });

  test("an edit result keeps hunks in the one format", () => {
    const hunks = [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-a", "+b"] }];
    const detail = {
      op: "edit",
      files: [{ path: "/a", change: "update", hunks }],
    };
    const parsed = toolDetailSchema.safeParse(detail);
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data).toEqual(detail);
  });

  test("usage accepts a null cost", () => {
    const usage = {
      type: "usage",
      model: "m",
      inputTokens: 1,
      cachedInputTokens: 0,
      outputTokens: 1,
      costUsd: null,
      durationMs: 1,
    };
    expect(harnessEventSchema.safeParse(usage).success).toBe(true);
    expect(harnessEventSchema.safeParse({ ...usage, costUsd: "1" }).success).toBe(false);
  });

  test("a notice needs its native type", () => {
    expect(
      harnessEventSchema.safeParse({
        type: "notice",
        harness: "claude",
        text: "x",
        level: "info",
      }).success,
    ).toBe(false);
  });

  test("native is a typed {type, payload} record", () => {
    const call = {
      type: "tool_call",
      callId: "c",
      name: "Bash",
      input: {},
      args: { op: "shell", command: "ls" },
    };
    expect(harnessEventSchema.safeParse({ ...call, native: "x" }).success).toBe(false);
    expect(
      harnessEventSchema.safeParse({ ...call, native: { type: "x", payload: 1 } }).success,
    ).toBe(true);
  });

  test("assistant_text and tool_call keep itemKey and parentCallId", () => {
    const text = anyEventSchema.parse({
      type: "assistant_text",
      text: "hi",
      itemKey: "msg_1:1",
      parentCallId: "p1",
    });
    expect(text).toEqual({
      type: "assistant_text",
      text: "hi",
      itemKey: "msg_1:1",
      parentCallId: "p1",
    });
    const call = anyEventSchema.parse({
      type: "tool_call",
      callId: "c1",
      name: "Write",
      input: {},
      args: { op: "edit", files: [{ path: "/a", change: "create" }] },
      itemKey: "msg_1:2",
    });
    expect(call).toMatchObject({ itemKey: "msg_1:2", args: { op: "edit" } });
    expect(
      anyEventSchema.safeParse({ type: "assistant_text", text: "x", itemKey: 1.5 }).success,
    ).toBe(false);
  });

  test("background_task_finished carries optional usage", () => {
    const done = anyEventSchema.parse({
      type: "background_task_finished",
      taskId: "b1",
      outcome: "completed",
      summary: "ok",
      usage: { toolUses: 4, tokens: 23000, durationMs: 41000 },
    });
    expect(done).toMatchObject({ usage: { toolUses: 4, tokens: 23000, durationMs: 41000 } });
    expect(
      anyEventSchema.safeParse({
        type: "background_task_finished",
        taskId: "b1",
        outcome: "completed",
        summary: "ok",
        usage: { toolUses: 4 },
      }).success,
    ).toBe(false);
  });

  test("turn_end carries an optional cutId and context size", () => {
    const end = anyEventSchema.parse({
      type: "turn_end",
      isError: false,
      cutId: "msg_9",
      context: { tokens: 1200, window: 1000000 },
    });
    expect(end).toMatchObject({ cutId: "msg_9", context: { tokens: 1200, window: 1000000 } });
    expect(anyEventSchema.parse({ type: "turn_end", isError: false })).not.toHaveProperty("cutId");
    const bad = (extra: object) =>
      anyEventSchema.safeParse({ type: "turn_end", isError: false, ...extra }).success;
    expect(bad({ cutId: "m".repeat(201) })).toBe(false);
    expect(bad({ context: { tokens: -1 } })).toBe(false);
    expect(bad({ context: { tokens: 1.5 } })).toBe(false);
    expect(bad({ context: { tokens: 1, window: 0 } })).toBe(false);
  });
});

describe("viewport_handback", () => {
  const ok = {
    type: "viewport_handback",
    by: "<@abc|orlevi>",
    driver: "<@abc|orlevi>",
    from: "2026-12-03T10:00:00.000Z",
    to: "2026-12-03T10:04:00.000Z",
    reason: "handed_back",
  };

  test("a viewport_handback with an unknown reason is refused", () => {
    expect(anyEventSchema.safeParse(ok).success).toBe(true);
    expect(anyEventSchema.safeParse({ ...ok, reason: "bored" }).success).toBe(false);
  });

  test("a viewport_handback note over 500 chars is refused", () => {
    expect(anyEventSchema.safeParse({ ...ok, note: "x".repeat(500) }).success).toBe(true);
    expect(anyEventSchema.safeParse({ ...ok, note: "x".repeat(501) }).success).toBe(false);
  });

  test("stop_failed closes a row but is never a hand-back reason on the wire", () => {
    expect(anyEventSchema.safeParse({ ...ok, reason: "stop_failed" }).success).toBe(true);
    expect(handbackReasonSchema.safeParse("stop_failed").success).toBe(false);
  });
});

describe("viewport_tasks_stopped", () => {
  const ok = { type: "viewport_tasks_stopped", by: "<@abc|orlevi>", tasks: ["npm run dev"] };

  test("the writer says whether the takeover went ahead", () => {
    expect(anyEventSchema.safeParse({ ...ok, tookOver: true }).success).toBe(true);
    expect(anyEventSchema.safeParse({ ...ok, tookOver: false }).success).toBe(true);
    expect(anyEventSchema.safeParse(ok).success).toBe(false);
  });
});

describe("viewport_driver_moved", () => {
  test("a viewport_driver_moved device over 60 chars is refused", () => {
    const ok = { type: "viewport_driver_moved", by: "<@abc|orlevi>", from: "MacBook · Chrome" };
    expect(anyEventSchema.safeParse(ok).success).toBe(true);
    expect(anyEventSchema.safeParse({ ...ok, to: "x".repeat(60) }).success).toBe(true);
    expect(anyEventSchema.safeParse({ ...ok, to: "x".repeat(61) }).success).toBe(false);
    expect(anyEventSchema.safeParse({ ...ok, from: "x".repeat(61) }).success).toBe(false);
  });
});
