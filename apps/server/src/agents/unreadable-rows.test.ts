import { expect, test } from "vitest";
import { z } from "zod";
import { MAX_REMEMBERED, UnreadableRows, unreadableReason } from "./unreadable-rows.ts";

const sink = () => {
  const lines: { obj: Record<string, unknown>; msg: string }[] = [];
  return {
    lines,
    log: { warn: (obj: object, msg: string) => lines.push({ obj: { ...obj }, msg }) },
  };
};

test("a parse error is logged as its first three issues, path and message, not the error object", () => {
  const r = z
    .object({ a: z.string(), b: z.number(), c: z.boolean(), d: z.string() })
    .safeParse({ a: 1, b: "x", c: "y", d: 2 });
  if (r.success) throw new Error("expected a parse error");
  const { lines, log } = sink();
  new UnreadableRows(log).note("session_events", "a1:1", r.error);
  expect(lines).toHaveLength(1);
  expect(lines[0]?.msg).toBe("event.unreadable");
  expect(lines[0]?.obj).toEqual({
    table: "session_events",
    id: "a1:1",
    reason: unreadableReason(r.error),
  });
  const reason = lines[0]?.obj.reason as string;
  expect(reason.split("; ").map((s) => s.split(":")[0])).toEqual(["a", "b", "c"]);
});

test("another error is logged as its message", () => {
  expect(unreadableReason(new Error("bad row"))).toBe("bad row");
});

test("a row is logged once; at the cap the oldest is forgotten, not the whole set", () => {
  const { lines, log } = sink();
  const rows = new UnreadableRows(log);
  for (let i = 0; i < MAX_REMEMBERED; i++) rows.note("messages", `m${i}`, new Error("x"));
  rows.note("messages", "m1", new Error("x"));
  expect(lines).toHaveLength(MAX_REMEMBERED);
  rows.note("messages", "new", new Error("x")); // evicts m0
  rows.note("messages", "m1", new Error("x")); // still remembered
  expect(lines).toHaveLength(MAX_REMEMBERED + 1);
  rows.note("messages", "m0", new Error("x")); // forgotten, so logged again
  expect(lines).toHaveLength(MAX_REMEMBERED + 2);
});
