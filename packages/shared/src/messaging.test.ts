import { expect, test } from "vitest";
import { anyEventSchema } from "./events.ts";
import {
  isFactEnvelope,
  isFactRow,
  readFromBodySchema,
  readFromResponseSchema,
  signInLostTitle,
  unreadCountSchema,
} from "./messaging.ts";

test("a merged envelope with parts and a Brownie fact parse", () => {
  const e = {
    type: "message_in",
    messages: [
      {
        id: "m1",
        ids: ["m1", "m2"],
        from: "@dev",
        fromKind: "agent",
        kind: "message",
        urgent: false,
        body: "a\n\nb",
        parts: [
          { id: "m1", body: "a", createdAt: "2026-11-19T10:00:00.000Z" },
          { id: "m2", body: "b", createdAt: "2026-11-19T10:00:01.000Z" },
        ],
      },
      {
        id: "m3",
        from: "@brownie",
        fromKind: "system",
        kind: "system",
        about: "dev",
        fact: "denied",
        urgent: false,
        body: "Bash was denied for @dev.",
        parts: [
          { id: "m3", body: "Bash was denied for @dev.", createdAt: "2026-11-24T10:00:00.000Z" },
        ],
      },
      {
        id: "m4",
        from: "@brownie",
        fromKind: "system",
        kind: "peer_left",
        about: "dev",
        urgent: false,
        body: "…",
        parts: [{ id: "m4", body: "…", createdAt: "2026-11-24T10:00:00.000Z" }],
        subject: {
          handle: "dev",
          displayName: "Dev",
          relation: "peer",
          left: { reason: "moved", to: "or" },
        },
      },
    ],
  };
  expect(anyEventSchema.parse(e)).toEqual(e);
});

test("process_started accepts the S6 wake reasons; mcp_unavailable parses", () => {
  expect(
    anyEventSchema.parse({ type: "process_started", resumed: true, reason: "agent_message" }),
  ).toBeTruthy();
  expect(
    anyEventSchema.parse({ type: "process_started", resumed: true, reason: "fact" }),
  ).toBeTruthy();
  expect(anyEventSchema.parse({ type: "mcp_unavailable", status: "failed" })).toBeTruthy();
});

test("unread count carries byAgent and defaults it", () => {
  expect(unreadCountSchema.parse({ count: 2 })).toEqual({ count: 2, byAgent: {} });
  expect(unreadCountSchema.parse({ count: 2, byAgent: { ada: 2 } }).byAgent).toEqual({ ada: 2 });
});

test("read-from body and response", () => {
  expect(readFromBodySchema.safeParse({ upTo: "" }).success).toBe(false);
  expect(
    readFromResponseSchema.parse({ marked: 1, readAt: "2026-11-21T00:00:00.000Z" }).marked,
  ).toBe(1);
});

test("a fact row is a system notice with a fact code about someone other than its recipient", () => {
  const row = { kind: "system", notice: "errored", subjectAgentId: "a1", toId: "a2" };
  expect(isFactRow(row)).toBe(true);
  expect(isFactRow({ ...row, subjectAgentId: "a2" })).toBe(false);
  expect(isFactRow({ ...row, notice: "crash_recovered" })).toBe(false);
  expect(isFactRow({ ...row, subjectAgentId: null })).toBe(false);
  expect(isFactEnvelope({ kind: "system", fact: "denied", about: "<@abcdefgh|dev>" })).toBe(true);
  expect(isFactEnvelope({ kind: "message", fact: "denied", about: "<@abcdefgh|dev>" })).toBe(false);
});

test("the lost Google sign-in line matches the CPO copy", () => {
  expect(`${signInLostTitle("google", "work-google")}, sign in again`).toBe(
    "Google sign-in for work-google expired, sign in again",
  );
});
