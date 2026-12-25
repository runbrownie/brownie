import { type AnyEvent, isFactEnvelope, type SessionEvent, type ToolArgs } from "@brownie/shared";
import { expect, test } from "vitest";
import { refFor } from "@/test/refs";
import { envelope, toolCallEv } from "@/test/session-fixtures";
import { childrenOf } from "./display-passes";
import {
  buildRows,
  deliveryFailedIds,
  interruptedTurnEnds,
  isNoticeKind,
  isSpeechRow,
  type Row,
  speechCount,
  stabilizeRows,
  stableSet,
} from "./rows";

const R1 = "<@r1aaaaaa|dev>";
const R2 = "<@r2bbbbbb|qa>";
/** A report's fact as an envelope: `@brownie`, `kind="system"`, its fact code, `about` the report. */
const fact = (about: string, id: string) => ({
  id,
  from: "@brownie",
  fromKind: "system" as const,
  kind: "system" as const,
  fact: "denied",
  about,
  urgent: false,
  body: "Denied.",
  parts: [{ id, body: "Denied.", createdAt: at }],
});

let seq = 0;
const at = "2026-11-18T10:00:00.000Z";
const rowsOf = (evs: SessionEvent[]): Row[] => buildRows(evs).rows;
const e = (event: AnyEvent, turnId: string | null = "t1"): SessionEvent => ({
  seq: ++seq,
  agentRef: refFor("dev"),
  turnId,
  at,
  event,
});

test("identical consecutive facts about one report merge with a count; different reports never merge", () => {
  seq = 0;
  const rows = rowsOf([
    e({ type: "message_in", messages: [fact(R1, "f1"), fact(R1, "f2")] } as never, null),
    e({ type: "message_in", messages: [fact(R1, "f3")] } as never, null),
    e({ type: "message_in", messages: [fact(R2, "f4")] } as never, null),
  ]);
  expect(rows).toMatchObject([
    { kind: "report_fact", about: R1, count: 3 },
    { kind: "report_fact", about: R2, count: 1 },
  ]);
});

test("a fact's source event seq reaches its row", () => {
  const rows = rowsOf([
    e(
      {
        type: "message_in",
        messages: [{ ...fact(R1, "f1"), subjectSeq: 9 }, fact(R2, "f2")],
      } as never,
      null,
    ),
  ]);
  expect(rows[0]).toMatchObject({ kind: "report_fact", about: R1, subjectSeq: 9 });
  expect(rows[1]).not.toHaveProperty("subjectSeq");
});

test("two different fact codes about one report never merge, even back to back", () => {
  seq = 0;
  const rows = rowsOf([
    e(
      {
        type: "message_in",
        messages: [fact(R1, "f1"), { ...fact(R1, "f2"), fact: "errored" }],
      } as never,
      null,
    ),
  ]);
  expect(rows).toMatchObject([
    { kind: "report_fact", fact: "denied", count: 1 },
    { kind: "report_fact", fact: "errored", count: 1 },
  ]);
});

test("report facts are not speech: they never count toward the new-messages count", () => {
  const message = {
    id: "m1",
    from: "@or",
    fromKind: "human",
    kind: "message",
    urgent: false,
    body: "hi",
    parts: [],
  };
  expect(speechCount({ type: "message_in", messages: [fact(R1, "f1")] } as AnyEvent)).toBe(0);
  expect(
    speechCount({ type: "message_in", messages: [fact(R1, "f1"), message] } as unknown as AnyEvent),
  ).toBe(1);
});

test("a reminder notice doesn't count as a new message", () => {
  seq = 0;
  const reminder = {
    id: "r1",
    from: "@brownie",
    fromKind: "system" as const,
    kind: "system" as const,
    notice: "reminder",
    urgent: false,
    body: "You did work and told no one.",
    parts: [{ id: "r1", body: "You did work and told no one.", createdAt: at }],
  };
  const event = { type: "message_in", messages: [reminder] } as unknown as AnyEvent;
  expect(speechCount(event)).toBe(0);
  const [row] = rowsOf([e(event, null)]);
  expect(row?.kind).toBe("message"); // still a quiet Brownie line in the timeline
  expect(isSpeechRow(row as Row)).toBe(false);
  expect(isFactEnvelope(reminder)).toBe(false);
  // another system notice still counts, as before
  const other = { ...reminder, id: "n1", notice: undefined };
  expect(speechCount({ type: "message_in", messages: [other] } as unknown as AnyEvent)).toBe(1);
});

test("hidden types are dropped (a finished turn leaves its footer); text and messages become rows", () => {
  seq = 0;
  const rows = rowsOf([
    e({ type: "process_started", resumed: false }, null),
    e(
      {
        type: "message_in",
        messages: [
          envelope({
            id: "m1",
            from: "@or",
            fromKind: "human",
            kind: "message",
            urgent: false,
            body: "a",
          }),
          envelope({
            id: "m2",
            from: "@or",
            fromKind: "human",
            kind: "message",
            urgent: true,
            body: "b",
          }),
        ],
      },
      null,
    ),
    e(
      {
        type: "session_started",
        sessionId: "s",
        model: "m",
        cwd: "/",
        harness: "claude",
        harnessVersion: "x",
      },
      null,
    ),
    e({ type: "turn_started" }),
    e({ type: "assistant_text", text: "hi" }),
    e({
      type: "usage",
      model: "m",
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      costUsd: 0,
      durationMs: 0,
      numTurns: 1,
    }),
    e({ type: "turn_end", isError: false, terminalReason: "completed", numTurns: 1 }),
  ]);
  expect(rows.map((r) => r.kind)).toEqual(["quiet", "message", "message", "text", "turn_footer"]);
});

test("a tool call pairs with its result; nested work goes under its parent", () => {
  seq = 0;
  const rows = rowsOf([
    e({ type: "turn_started" }),
    e(
      toolCallEv({
        type: "tool_call",
        callId: "p",
        name: "Agent",
        input: { description: "research" },
        args: { op: "subagent", description: "research" },
      }),
    ),
    e(
      toolCallEv({
        type: "tool_call",
        callId: "c",
        name: "Bash",
        input: { command: "ls" },
        parentCallId: "p",
        args: { op: "shell", command: "ls" },
      }),
    ),
    e({ type: "tool_result", callId: "c", text: "x", isError: false, parentCallId: "p" }),
    e({ type: "assistant_text", text: "sub says hi", parentCallId: "p" }),
    e({ type: "tool_result", callId: "p", text: "done", isError: false }),
  ]);
  expect(rows).toHaveLength(1);
  const tool = rows[0];
  // A Task call is a subagent row (U3 §12): its transcript nests under it.
  expect(tool).toMatchObject({ kind: "subagent", state: "done" });
  if (tool?.kind !== "subagent") throw new Error();
  expect(tool.children.map((c) => c.kind)).toEqual(["tool", "text"]);
});

test("tool state: running while the turn is open; no_result after it ends; failed on isError", () => {
  seq = 0;
  const open = rowsOf([
    e({ type: "turn_started" }),
    e(
      toolCallEv({
        type: "tool_call",
        callId: "a",
        name: "Bash",
        input: {},
        args: { op: "shell", command: "" },
      }),
    ),
  ]);
  expect(open[0]).toMatchObject({ state: "running" });
  const ended = rowsOf([
    e({ type: "turn_started" }),
    e(
      toolCallEv({
        type: "tool_call",
        callId: "a",
        name: "Bash",
        input: {},
        args: { op: "shell", command: "" },
      }),
    ),
    e({ type: "turn_end", isError: true, terminalReason: "aborted_tools", numTurns: 1 }),
  ]);
  expect(ended[0]).toMatchObject({ state: "no_result" });
  const exited = rowsOf([
    e(
      toolCallEv({
        type: "tool_call",
        callId: "a",
        name: "Bash",
        input: {},
        args: { op: "shell", command: "" },
      }),
    ),
    e({ type: "exited", code: 1, signal: null, stderrTail: "", expected: false }, null),
  ]);
  expect(exited[0]).toMatchObject({ state: "no_result" });
  const failed = rowsOf([
    e(
      toolCallEv({
        type: "tool_call",
        callId: "a",
        name: "Bash",
        input: {},
        args: { op: "shell", command: "" },
      }),
    ),
    e({ type: "tool_result", callId: "a", text: "no", isError: true }),
  ]);
  expect(failed[0]).toMatchObject({ state: "failed" });
});

test("a result whose call is on an earlier page renders on its own", () => {
  seq = 10;
  expect(
    rowsOf([e({ type: "tool_result", callId: "zz", text: "x", isError: false })])[0],
  ).toMatchObject({ kind: "orphan_result" });
});

test("turn_end renders only when it is an error; delivery_failed ids are collected", () => {
  seq = 0;
  const evs = [
    e({ type: "turn_end", isError: true, terminalReason: "aborted_tools", numTurns: 1 }),
    e({ type: "delivery_failed", messageIds: ["m1", "m2"], reason: "exited" }, null),
  ];
  expect(rowsOf(evs).map((r) => r.kind)).toEqual(["quiet", "quiet"]);
  expect(deliveryFailedIds(evs)).toEqual(new Set(["m1", "m2"]));
});

test("compaction, error and denied events get their own rows", () => {
  seq = 0;
  const rows = rowsOf([
    e({
      type: "compacted",
      trigger: "manual",
      preTokens: 1,
      postTokens: 1,
      durationMs: 1,
    } as never),
    e({ type: "error", message: "bad" } as never),
    e({ type: "permission_denied", toolName: "Bash", reason: "no" } as never),
  ]);
  expect(rows.map((r) => r.kind)).toEqual(["compaction", "error", "denied"]);
});

test("truncated fields on a call and its result merge, result fields prefixed", () => {
  seq = 0;
  const call = {
    ...e(
      toolCallEv({
        type: "tool_call",
        callId: "a",
        name: "Bash",
        input: {},
        args: { op: "shell", command: "" },
      }),
    ),
    truncated: { "input.command": 5 },
  };
  const res = {
    ...e({ type: "tool_result", callId: "a", text: "x", isError: false }),
    truncated: { content: 9 },
  };
  const [row] = rowsOf([call, res]);
  expect(row).toMatchObject({
    kind: "tool",
    truncated: { "input.command": 5, "result.content": 9 },
  });
});

test("an orphan result with a known parent nests under that parent", () => {
  seq = 0;
  const rows = rowsOf([
    e({ type: "turn_started" }),
    e(
      toolCallEv({
        type: "tool_call",
        callId: "p",
        name: "Agent",
        input: {},
        args: { op: "subagent" },
      }),
    ),
    e({
      type: "tool_result",
      callId: "gone",
      text: "x",
      isError: false,
      parentCallId: "p",
    }),
  ]);
  const parent = rows[0];
  if (parent?.kind !== "subagent") throw new Error();
  expect(parent.children.map((c) => c.kind)).toEqual(["orphan_result"]);
});

test("a later turn_started makes an unpaired call no_result", () => {
  seq = 0;
  const rows = rowsOf([
    e({ type: "turn_started" }, "t1"),
    e(
      toolCallEv({
        type: "tool_call",
        callId: "a",
        name: "Bash",
        input: {},
        args: { op: "shell", command: "" },
      }),
      "t1",
    ),
    e({ type: "turn_started" }, "t2"),
  ]);
  expect(rows[0]).toMatchObject({ kind: "tool", state: "no_result" });
});

test("interruptedTurnEnds: an errored turn_end after a control interrupt in the same turn", () => {
  seq = 0;
  const events = [
    e({ type: "turn_started" }),
    e({ type: "control", cmd: "interrupt", by: "@or" }),
    e({ type: "turn_end", isError: true, terminalReason: "max_turns", numTurns: 1 }),
    e({ type: "turn_started" }, "t2"),
    e({ type: "turn_end", isError: true, terminalReason: "error", numTurns: 1 }, "t2"),
  ];
  expect([...interruptedTurnEnds(events)]).toEqual([3]);
});

test("an interrupt and the errored turn_end it causes make one quiet row; an unrelated error keeps its row", () => {
  seq = 0;
  const rows = rowsOf([
    e({ type: "turn_started" }),
    e({ type: "control", cmd: "interrupt", by: "@or" }),
    e({ type: "turn_end", isError: true, terminalReason: "aborted_streaming", numTurns: 1 }),
    e({ type: "turn_started" }, "t2"),
    e({ type: "turn_end", isError: true, terminalReason: "error", numTurns: 1 }, "t2"),
  ]);
  const quiet = rows
    .filter((r) => r.kind === "quiet")
    .map((r) => (r as { event: { type: string } }).event.type);
  expect(quiet).toEqual(["control", "turn_end"]);
});

test("a denial whose callId matches a loaded call attaches to it; an unpaired one keeps its row", () => {
  seq = 0;
  const denial = {
    type: "permission_denied",
    toolName: "Read",
    callId: "a",
    reasonType: "rule",
    reason: "no",
  } as const;
  const rows = rowsOf([
    e(
      toolCallEv({
        type: "tool_call",
        callId: "a",
        name: "Read",
        input: {},
        args: { op: "read", path: "" },
      }),
    ),
    e(denial),
    e({ type: "tool_result", callId: "a", text: "x", isError: true }),
    e({ ...denial, callId: "elsewhere" }),
  ]);
  expect(rows.map((r) => r.kind)).toEqual(["tool", "denied"]);
  const tool = rows[0] as Extract<(typeof rows)[number], { kind: "tool" }>;
  expect(tool.denial).toEqual(denial);
  expect(tool.state).toBe("failed");
});

test("a denial pairs with a nested call too", () => {
  seq = 0;
  const rows = rowsOf([
    e(
      toolCallEv({
        type: "tool_call",
        callId: "p",
        name: "Agent",
        input: {},
        args: { op: "subagent" },
      }),
    ),
    e(
      toolCallEv({
        type: "tool_call",
        callId: "c",
        name: "Bash",
        input: {},
        parentCallId: "p",
        args: { op: "shell", command: "" },
      }),
    ),
    e({
      type: "permission_denied",
      toolName: "Bash",
      callId: "c",
      reasonType: "subcommandResults",
      reason: "",
    }),
  ]);
  expect(rows.map((r) => r.kind)).toEqual(["subagent"]);
  const child = (rows[0] as Extract<(typeof rows)[number], { kind: "subagent" }>).children[0];
  expect(child && "denial" in child && child.denial?.callId).toBe("c");
});

test("spawn_agent and terminate_agent calls with the right shape pair with their results; others fall back", () => {
  seq = 0;
  const spawnInput = { profile: "tech-lead", description: "writes the spec", prompt: "Brief" };
  const denial = {
    type: "permission_denied",
    toolName: "mcp__brownie__terminate_agent",
    callId: "t2",
    reasonType: "rule",
    reason: "no",
  } as const;
  const rows = rowsOf([
    e({ type: "turn_started" }),
    e(
      toolCallEv({
        type: "tool_call",
        callId: "s1",
        name: "mcp__brownie__spawn_agent",
        input: spawnInput,
        args: { op: "mcp", server: "brownie", tool: "spawn_agent", arguments: spawnInput },
      }),
    ),
    e({
      type: "tool_result",
      callId: "s1",
      text: '{"handle":"tech-lead-ab12"}',
      isError: false,
    }),
    e(
      toolCallEv({
        type: "tool_call",
        callId: "t1",
        name: "mcp__brownie__terminate_agent",
        input: { target: "x" },
        args: { op: "mcp", server: "brownie", tool: "terminate_agent", arguments: { target: "x" } },
      }),
    ),
    e(
      toolCallEv({
        type: "tool_call",
        callId: "t2",
        name: "mcp__brownie__terminate_agent",
        input: { target: "y" },
        args: { op: "mcp", server: "brownie", tool: "terminate_agent", arguments: { target: "y" } },
      }),
    ),
    e(denial),
    // Wrong shapes: a non-string prompt, a missing target.
    e(
      toolCallEv({
        type: "tool_call",
        callId: "s2",
        name: "mcp__brownie__spawn_agent",
        input: { ...spawnInput, prompt: 1 },
        args: {
          op: "mcp",
          server: "brownie",
          tool: "spawn_agent",
          arguments: { ...spawnInput, prompt: 1 },
        },
      }),
    ),
    e(
      toolCallEv({
        type: "tool_call",
        callId: "t3",
        name: "mcp__brownie__terminate_agent",
        input: {},
        args: { op: "mcp", server: "brownie", tool: "terminate_agent", arguments: {} },
      }),
    ),
    // Nested inside a subagent, it stays nested.
    e(
      toolCallEv({
        type: "tool_call",
        callId: "p",
        name: "Agent",
        input: {},
        args: { op: "subagent" },
      }),
    ),
    e(
      toolCallEv({
        type: "tool_call",
        callId: "s3",
        name: "mcp__brownie__spawn_agent",
        input: spawnInput,
        args: { op: "mcp", server: "brownie", tool: "spawn_agent", arguments: spawnInput },
        parentCallId: "p",
      }),
    ),
  ]);
  expect(rows.map((r) => r.kind)).toEqual([
    "spawn",
    "terminate",
    "terminate",
    "tool",
    "tool",
    "subagent",
  ]);
  expect(rows[0]).toMatchObject({ kind: "spawn", turnOpen: true, result: { callId: "s1" } });
  expect(rows[1]).toMatchObject({ kind: "terminate", turnOpen: true });
  expect(rows[1] && "result" in rows[1] && rows[1].result).toBeFalsy();
  expect(rows[2]).toMatchObject({ kind: "terminate", denial });
  const task = rows[5] as Extract<(typeof rows)[number], { kind: "subagent" }>;
  expect(task.children.map((c) => c.kind)).toEqual(["spawn"]);
});

test("an unanswered spawn after its turn ended is no longer open", () => {
  seq = 0;
  const rows = rowsOf([
    e({ type: "turn_started" }),
    e(
      toolCallEv({
        type: "tool_call",
        callId: "s1",
        name: "mcp__brownie__spawn_agent",
        input: { profile: "dev", description: "d", prompt: "p" },
        args: {
          op: "mcp",
          server: "brownie",
          tool: "spawn_agent",
          arguments: { profile: "dev", description: "d", prompt: "p" },
        },
      }),
    ),
    e({ type: "turn_end", isError: false, numTurns: 1 }),
  ]);
  expect(rows).toMatchObject([{ kind: "spawn", turnOpen: false }]);
});

// Stable rows (spec §9.3).
const toolRow = (r: Row | undefined) => {
  if (r?.kind !== "tool") throw new Error("not a tool row");
  return r;
};
const subRow = (r: Row | undefined) => {
  if (r?.kind !== "subagent") throw new Error("not a subagent row");
  return r;
};

test("stabilizing a rebuild of the same events returns the previous array", () => {
  seq = 0;
  const evs = [
    e({ type: "turn_started" }),
    e({ type: "assistant_text", text: "hi" }),
    e(
      toolCallEv({
        type: "tool_call",
        callId: "a",
        name: "Bash",
        input: {},
        args: { op: "shell", command: "" },
      }),
    ),
  ];
  const prev = rowsOf(evs);
  expect(stabilizeRows(prev, rowsOf(evs))).toBe(prev);
  const empty = rowsOf([]);
  expect(stabilizeRows(empty, rowsOf([]))).toBe(empty);
});

test("appending an event reuses every previous row and adds the new one", () => {
  seq = 0;
  const evs = [
    e({ type: "turn_started" }),
    e({ type: "assistant_text", text: "a" }),
    e({ type: "assistant_text", text: "b" }),
  ];
  const prev = rowsOf(evs);
  const next = stabilizeRows(prev, rowsOf([...evs, e({ type: "assistant_text", text: "c" })]));
  expect(next).not.toBe(prev);
  expect(next).toHaveLength(3);
  for (const [i, r] of prev.entries()) expect(next[i]).toBe(r);
  expect(next[2]).toMatchObject({ kind: "text", text: "c" });
});

test("a report fact rebuilt from the same fact is reused", () => {
  seq = 0;
  const evs = [e({ type: "message_in", messages: [fact(R1, "f1")] } as never, null)];
  const prev = rowsOf(evs);
  const next = rowsOf(evs);
  expect(prev[0]?.kind).toBe("report_fact");
  expect(next[0]).not.toBe(prev[0]);
  expect(stabilizeRows(prev, next)).toBe(prev);
});

test("a tool row whose truncated object is rebuilt with the same values is reused", () => {
  seq = 0;
  const evs = [
    {
      ...e(
        toolCallEv({
          type: "tool_call",
          callId: "a",
          name: "Bash",
          input: {},
          args: { op: "shell", command: "" },
        }),
      ),
      truncated: { x: 1 } as Record<string, number>,
    },
    {
      ...e({ type: "tool_result", callId: "a", text: "x", isError: false }),
      truncated: { content: 9 },
    },
  ];
  const prev = rowsOf(evs);
  const next = rowsOf(evs);
  expect(toolRow(next[0]).truncated).not.toBe(toolRow(prev[0]).truncated);
  expect(stabilizeRows(prev, next)).toBe(prev);
});

test("a later result, denial or truncated replaces the tool row but keeps its unchanged children", () => {
  seq = 0;
  const base = [
    e({ type: "turn_started" }),
    e(
      toolCallEv({
        type: "tool_call",
        callId: "p",
        name: "Agent",
        input: {},
        args: { op: "subagent" },
      }),
    ),
    e(
      toolCallEv({
        type: "tool_call",
        callId: "c",
        name: "Bash",
        input: {},
        parentCallId: "p",
        args: { op: "shell", command: "" },
      }),
    ),
    e({ type: "tool_result", callId: "c", text: "x", isError: false, parentCallId: "p" }),
    e({ type: "assistant_text", text: "sub", parentCallId: "p" }),
  ];
  const prev = rowsOf(base);
  const later = [
    e({ type: "tool_result", callId: "p", text: "done", isError: false }),
    e({
      type: "permission_denied",
      toolName: "Agent",
      callId: "p",
      reasonType: "rule",
      reason: "no",
    }),
    {
      ...e({ type: "tool_result", callId: "p", text: "done", isError: false }),
      truncated: { content: 3 },
    },
  ];
  for (const ev of later) {
    const next = stabilizeRows(prev, rowsOf([...base, ev]));
    const [was, now] = [subRow(prev[0]), subRow(next[0])];
    expect(now).not.toBe(was);
    expect(now.children).toHaveLength(2);
    for (const [i, c] of was.children.entries()) expect(now.children[i]).toBe(c);
  }
  // The replaced rows carry the new fields, not the old ones.
  const withEv = (ev: SessionEvent) => subRow(stabilizeRows(prev, rowsOf([...base, ev]))[0]);
  expect(withEv(later[0] as SessionEvent).result).toBe(later[0]?.event);
  expect(withEv(later[1] as SessionEvent).denial).toBe(later[1]?.event);
  const t = withEv(later[2] as SessionEvent);
  expect(t.result).toBe(later[2]?.event);
  expect(t.truncated).toEqual({ "result.content": 3 });
});

test("rows whose content really changed are never reused", () => {
  seq = 0;
  // A spawn row whose turn closes after the first build.
  const spawn = e(
    toolCallEv({
      type: "tool_call",
      callId: "s1",
      name: "mcp__brownie__spawn_agent",
      input: { profile: "tech-lead", description: "d", prompt: "Brief" },
      args: {
        op: "mcp",
        server: "brownie",
        tool: "spawn_agent",
        arguments: { profile: "tech-lead", description: "d", prompt: "Brief" },
      },
    }),
  );
  const open = rowsOf([spawn]);
  const closed = rowsOf([spawn, e({ type: "turn_end", isError: false, numTurns: 1 })]);
  expect(open[0]).toMatchObject({ kind: "spawn", turnOpen: true });
  expect(closed[0]).toMatchObject({ kind: "spawn", turnOpen: false });
  expect(stabilizeRows(open, closed)[0]).not.toBe(open[0]);
  expect(stabilizeRows(open, closed)[0]).toMatchObject({ turnOpen: false });

  // A tool row going running -> no_result.
  const call = e(
    toolCallEv({
      type: "tool_call",
      callId: "b",
      name: "Bash",
      input: {},
      args: { op: "shell", command: "" },
    }),
  );
  const running = rowsOf([call]);
  const gone = rowsOf([call, e({ type: "turn_end", isError: false, numTurns: 1 })]);
  expect(toolRow(running[0]).state).toBe("running");
  expect(toolRow(gone[0]).state).toBe("no_result");
  expect(stabilizeRows(running, gone)[0]).not.toBe(running[0]);
  expect(stabilizeRows(running, gone)[0]).toMatchObject({ state: "no_result" });

  // A report fact gaining an identical fact: its count grows.
  const one = e({ type: "message_in", messages: [fact(R1, "f1")] } as never, null);
  const before = rowsOf([one]);
  const after = rowsOf([one, e({ type: "message_in", messages: [fact(R1, "f2")] } as never, null)]);
  const grown = stabilizeRows(before, after)[0];
  expect(grown).not.toBe(before[0]);
  expect(grown).toMatchObject({ kind: "report_fact", count: 2 });
});

test("stableSet keeps the previous set when the contents are equal", () => {
  const prev = new Set(["a", "b"]);
  expect(stableSet(prev, new Set(prev))).toBe(prev);
  const grown = new Set(["a", "b", "c"]);
  expect(stableSet(prev, grown)).toBe(grown);
  const swapped = new Set(["a", "c"]);
  expect(stableSet(prev, swapped)).toBe(swapped);
  expect(stableSet(undefined, swapped)).toBe(swapped);
});

// Turn footer and the open turn (U3 §5.1, §5.3).
const ts = (): SessionEvent => e({ type: "turn_started" });
const toolCall = (
  id: string,
  name = "Bash",
  input: unknown = { command: "ls" },
  args: ToolArgs = { op: "shell", command: "ls" },
) => e(toolCallEv({ type: "tool_call", callId: id, name, input, args }));
const toolResult = (id: string) =>
  e({ type: "tool_result", callId: id, text: "ok", isError: false });
const usageEv = (durationMs: number, costUsd: number) =>
  e({
    type: "usage",
    model: "m",
    inputTokens: 1,
    outputTokens: 1,
    cachedInputTokens: 0,
    costUsd,
    durationMs,
    numTurns: 1,
  });
const turnEnd = (over: Partial<Extract<AnyEvent, { type: "turn_end" }>> = {}) =>
  e({ type: "turn_end", isError: false, numTurns: 1, ...over });

test("a non-error turn_end with its usage makes one footer row", () => {
  const rows = rowsOf([ts(), toolCall("a"), toolResult("a"), usageEv(133_000, 0.42), turnEnd()]);
  expect(rows.at(-1)).toMatchObject({
    kind: "turn_footer",
    durationMs: 133_000,
    toolCalls: 1,
    costUsd: 0.42,
    tokens: 2,
  });
  expect(rows.filter((r) => r.kind === "turn_footer")).toHaveLength(1);
});

test("command turns, errored turns and turns without usage have no footer", () => {
  const kinds = (evs: SessionEvent[]) => rowsOf(evs).map((r) => r.kind);
  expect(kinds([ts(), usageEv(1000, 0), turnEnd({ command: "compact" })])).not.toContain(
    "turn_footer",
  );
  expect(kinds([ts(), usageEv(1000, 0), turnEnd({ isError: true })])).toEqual(["quiet"]);
  expect(kinds([ts(), turnEnd()])).toEqual([]);
});

test("toolCalls is omitted when the turn's start isn't loaded", () => {
  const rows = rowsOf([toolCall("a"), usageEv(5000, 0), turnEnd()]);
  const footer = rows.at(-1);
  expect(footer?.kind).toBe("turn_footer");
  expect(footer && "toolCalls" in footer).toBe(false);
});

test("cron and task-notification origins are tagged", () => {
  const origin = (originKind: string) =>
    rowsOf([ts(), usageEv(12_000, 0), turnEnd({ originKind })]).at(-1);
  expect(origin("cron")).toMatchObject({ origin: "cron" });
  expect(origin("task-notification")).toMatchObject({ origin: "task" });
});

test("a launch card that joined its child counts once among the open subagents", () => {
  const start = ts();
  const launch = toolCall(
    "inv1",
    "invoke_subagent",
    { Role: "tester" },
    { op: "subagent", description: "tester" },
  );
  const joined = e({
    type: "background_task_started",
    taskId: "inv1/c1",
    callId: "inv1",
    kind: "agent",
    description: "tester",
  });
  const { open } = buildRows([start, launch, toolResult("inv1"), joined]);
  expect(open?.openSubagents.map((r) => r.call.callId)).toEqual(["inv1"]);
});

test("open tracks the newest unresolved call of the open turn", () => {
  const start = ts();
  const a = toolCall("a");
  const ra = toolResult("a");
  const b = toolCall("b");
  const agent = toolCall(
    "s",
    "Agent",
    { description: "dig" },
    { op: "subagent", description: "dig" },
  );
  const { open } = buildRows([start, a, ra, b, agent]);
  expect(open?.newestOpenTool?.call.callId).toBe("b");
  expect(open?.openSubagents.map((r) => r.call.callId)).toEqual(["s"]);
  expect(buildRows([a, b]).open).toBeUndefined();
  const closed = buildRows([start, toolCall("c"), turnEnd()]).open;
  expect(closed?.newestOpenTool).toBeUndefined();
});

test("a tool row carries when it was called and when its result arrived", () => {
  const call = toolCall("a");
  const result = { ...toolResult("a"), at: "2026-11-18T10:00:07.000Z" };
  const [row] = rowsOf([call, result]);
  expect(row).toMatchObject({ kind: "tool", at, resultAt: "2026-11-18T10:00:07.000Z" });
});

// Speaker lines (U3 §7.2): `head` marks the text rows that open a speaker line.
test("head: a turn's first text, and the first text after a message row in the same turn", () => {
  seq = 0;
  const msg = (id: string) =>
    e(
      {
        type: "message_in",
        messages: [
          envelope({
            id,
            from: "@or",
            fromKind: "human",
            kind: "message",
            urgent: false,
            body: id,
          }),
        ],
      },
      null,
    );
  const rows = rowsOf([
    e({ type: "turn_started" }),
    e({ type: "assistant_text", text: "a" }), // first of turn 1
    e({ type: "assistant_text", text: "b" }),
    msg("m1"),
    e({ type: "assistant_text", text: "c" }), // first after a message, same turn
    e({ type: "assistant_text", text: "d" }),
    e({ type: "turn_end", isError: false, numTurns: 1 }),
    e({ type: "turn_started" }, "t2"),
    e({ type: "assistant_text", text: "e" }, "t2"), // first of turn 2
  ]);
  const heads = rows.flatMap((r) => (r.kind === "text" ? [[r.text, r.head]] : []));
  expect(heads).toEqual([
    ["a", true],
    ["b", false],
    ["c", true],
    ["d", false],
    ["e", true],
  ]);
});

test("head: a turn whose start isn't loaded still heads its first text; a tool row in between doesn't", () => {
  seq = 0;
  const rows = rowsOf([
    e({ type: "assistant_text", text: "a" }),
    e(
      toolCallEv({
        type: "tool_call",
        callId: "tu",
        name: "Bash",
        input: { command: "ls" },
        args: { op: "shell", command: "ls" },
      }),
    ),
    e({ type: "tool_result", callId: "tu", text: "x", isError: false }),
    e({ type: "assistant_text", text: "b" }),
  ]);
  expect(rows.flatMap((r) => (r.kind === "text" ? [r.head] : []))).toEqual([true, false]);
});

test("head: never on a subagent's children, and they don't consume the turn's head", () => {
  seq = 0;
  const rows = rowsOf([
    e({ type: "turn_started" }),
    e(
      toolCallEv({
        type: "tool_call",
        callId: "ag",
        name: "Agent",
        input: {},
        args: { op: "subagent" },
      }),
    ),
    e({ type: "assistant_text", text: "inside", parentCallId: "ag" }),
    e({ type: "assistant_text", text: "inside 2", parentCallId: "ag" }),
    e({ type: "assistant_text", text: "outside" }),
  ]);
  const agent = rows[0];
  if (agent?.kind !== "subagent") throw new Error("no agent row");
  expect(agent.children.map((c) => c.kind === "text" && c.head)).toEqual([false, false]);
  expect(rows[1]).toMatchObject({ kind: "text", text: "outside", head: true });
});

// The rows pipeline (U3 §7.7): one helper knows which rows hold children.
test("childrenOf: a subagent row's children; none for a leaf row", () => {
  seq = 0;
  const rows = rowsOf([
    e(
      toolCallEv({
        type: "tool_call",
        callId: "ag",
        name: "Agent",
        input: {},
        args: { op: "subagent" },
      }),
    ),
    e({ type: "assistant_text", text: "inside", parentCallId: "ag" }),
    e({ type: "assistant_text", text: "outside" }),
  ]);
  const [tool, text] = rows;
  if (tool?.kind !== "subagent" || !text) throw new Error("rows");
  expect(childrenOf(tool)).toBe(tool.children);
  expect(childrenOf(text)).toEqual([]);
  expect(childrenOf(text)).toBe(childrenOf(text)); // one shared empty array, never a fresh one
});

test("stabilizeRows recurses through childrenOf: an unchanged nested child keeps its identity", () => {
  seq = 0;
  const evs = [
    e(
      toolCallEv({
        type: "tool_call",
        callId: "ag",
        name: "Agent",
        input: {},
        args: { op: "subagent" },
      }),
    ),
    e({ type: "assistant_text", text: "inside", parentCallId: "ag" }),
  ];
  const first = rowsOf(evs);
  const grown = stabilizeRows(
    first,
    rowsOf([...evs, e({ type: "assistant_text", text: "more", parentCallId: "ag" })]),
  );
  const [a, b] = [first[0], grown[0]];
  if (a?.kind !== "subagent" || b?.kind !== "subagent") throw new Error("rows");
  expect(b).not.toBe(a);
  expect(b.children[0]).toBe(a.children[0]);
});

// Background tasks on their call row (U3 §9.5).
const bgCall = () => [
  e(
    toolCallEv({
      type: "tool_call",
      callId: "tu-bg",
      name: "Bash",
      input: { command: "make watch" },
      args: { op: "shell", command: "make watch" },
    }),
  ),
  e({ type: "tool_result", callId: "tu-bg", text: "Running in background", isError: false }),
];
const started = (callId?: string) =>
  e({
    type: "background_task_started",
    taskId: "bg1",
    kind: "shell",
    description: "make watch",
    ...(callId ? { callId } : {}),
  });
const finished = (outcome: "completed" | "failed" | "stopped") =>
  e({ type: "background_task_finished", taskId: "bg1", outcome, summary: "Build ok" });
const toolOf = (rows: Row[]) =>
  rows.find((r) => r.kind === "tool") as Extract<Row, { kind: "tool" }>;

test("a started background task lives on its call row: running, and no quiet line", () => {
  seq = 0;
  const rows = rowsOf([...bgCall(), started("tu-bg")]);
  expect(rows.map((r) => r.kind)).toEqual(["tool"]);
  expect(toolOf(rows).backgroundTask).toEqual({ taskId: "bg1", state: "running" });
});

test("a finished task says finished with its summary; a failed one failed", () => {
  seq = 0;
  const done = rowsOf([...bgCall(), started("tu-bg"), finished("completed")]);
  expect(done.map((r) => r.kind)).toEqual(["tool"]);
  expect(toolOf(done).backgroundTask).toEqual({
    taskId: "bg1",
    state: "finished",
    summary: "Build ok",
  });
  seq = 0;
  const failed = rowsOf([...bgCall(), started("tu-bg"), finished("failed")]);
  expect(toolOf(failed).backgroundTask).toMatchObject({ state: "failed", summary: "Build ok" });
  seq = 0;
  const killed = rowsOf([...bgCall(), started("tu-bg"), finished("stopped")]);
  expect(toolOf(killed).backgroundTask).toMatchObject({ state: "stopped", summary: "Build ok" });
});

test("an unmatched task keeps its quiet lines", () => {
  seq = 0;
  const rows = rowsOf([...bgCall(), started(), finished("completed")]);
  expect(rows.map((r) => r.kind)).toEqual(["tool", "quiet", "quiet"]);
  expect(toolOf(rows).backgroundTask).toBeUndefined();
  seq = 0;
  // A callId with no loaded call (a resume, or an earlier page) is unmatched too.
  expect(rowsOf([started("tu-gone"), finished("completed")]).map((r) => r.kind)).toEqual([
    "quiet",
    "quiet",
  ]);
});

test("a later exit with no finish stops the task; a finish before the exit stays", () => {
  seq = 0;
  const exit = () => e({ type: "exited", code: 0, signal: null, expected: true } as AnyEvent, null);
  const stopped = rowsOf([...bgCall(), started("tu-bg"), exit()]);
  expect(toolOf(stopped).backgroundTask).toEqual({ taskId: "bg1", state: "stopped" });
  seq = 0;
  const kept = rowsOf([...bgCall(), started("tu-bg"), finished("completed"), exit()]);
  expect(toolOf(kept).backgroundTask).toMatchObject({ state: "finished" });
});

test("isNoticeKind: Brownie notices (system, task assigned, task update), never a message or comment", () => {
  expect(["system", "task_assigned", "task_update"].every(isNoticeKind)).toBe(true);
  expect(["message", "task_comment", "scheduled"].some(isNoticeKind)).toBe(false);
});

test("a keyed assistant_text renders under t:<messageId>:<blockIndex>, capped when its text was cut; textHead says whether the next text heads", () => {
  seq = 0;
  const built = buildRows([
    e({ type: "turn_started" }),
    { ...e({ type: "assistant_text", text: "Hi", itemKey: "m1:1" }) },
    {
      ...e({ type: "assistant_text", text: "Long", itemKey: "m1:2" }),
      truncated: { text: 70000 },
    },
    e({ type: "assistant_text", text: "Old" }),
  ]);
  expect(built.rows.map((r) => r.key)).toEqual(["t:m1:1", "t:m1:2", "4"]);
  const [a, b] = built.rows as Extract<Row, { kind: "text" }>[];
  expect(a?.capped).toBeUndefined();
  expect(b?.capped).toBe(true);
  expect(built.textHead).toBe(false);
  expect(buildRows([e({ type: "turn_started" })]).textHead).toBe(true);
  expect(
    buildRows([
      e({ type: "assistant_text", text: "x" }),
      e(
        {
          type: "message_in",
          messages: [
            envelope({
              id: "q",
              from: "@or",
              fromKind: "human",
              kind: "message",
              urgent: false,
              body: "b",
            }),
          ],
        },
        null,
      ),
    ]).textHead,
  ).toBe(true);
});

test("textHead follows the persisted head rule: a turn id change with no turn edge loaded heads the next text too", () => {
  seq = 0;
  const before = [
    e({ type: "turn_started" }, "t1"),
    e({ type: "assistant_text", text: "a" }, "t1"),
    e(
      toolCallEv({
        type: "tool_call",
        callId: "x",
        name: "Bash",
        input: {},
        args: { op: "shell", command: "" },
      }),
      "t2",
    ),
  ];
  const live = buildRows(before).textHead;
  const persisted = rowsOf([...before, e({ type: "assistant_text", text: "b" }, "t2")]).at(-1);
  expect(persisted).toMatchObject({ kind: "text", head: true });
  expect(live).toBe(true);
  // Same turn, no edge: neither heads.
  seq = 0;
  const same = [
    e({ type: "turn_started" }, "t1"),
    e({ type: "assistant_text", text: "a" }, "t1"),
    e(
      toolCallEv({
        type: "tool_call",
        callId: "x",
        name: "Bash",
        input: {},
        args: { op: "shell", command: "" },
      }),
      "t1",
    ),
  ];
  expect(buildRows(same).textHead).toBe(false);
  expect(rowsOf([...same, e({ type: "assistant_text", text: "b" }, "t1")]).at(-1)).toMatchObject({
    head: false,
  });
});

test("a finished async subagent takes only the usage figures it knows", () => {
  seq = 0;
  const [row] = rowsOf([
    e(
      toolCallEv({
        type: "tool_call",
        callId: "ag",
        name: "Agent",
        input: {},
        args: { op: "subagent" },
      }),
    ),
    e({
      type: "tool_result",
      callId: "ag",
      text: "launched",
      isError: false,
      detail: { op: "subagent", async: true },
    }),
    e({ type: "background_task_started", taskId: "k", callId: "ag", kind: "agent" }),
    e({
      type: "background_task_finished",
      taskId: "k",
      outcome: "completed",
      summary: "ok",
      usage: { toolUses: 2, tokens: 5, durationMs: 9, kind: "oops" } as never,
    }),
  ]);
  expect(row).toMatchObject({
    kind: "subagent",
    state: "done",
    toolUses: 2,
    tokens: 5,
    durationMs: 9,
  });
});

test("a background subagent stays In background after the main turn ends; only an exit with no finish stops it", () => {
  seq = 0;
  const launched = [
    e({ type: "turn_started" }),
    e(
      toolCallEv({
        type: "tool_call",
        callId: "ag",
        name: "Agent",
        input: {},
        args: { op: "subagent" },
      }),
    ),
    e({
      type: "tool_result",
      callId: "ag",
      text: "launched",
      isError: false,
      detail: { op: "subagent", async: true },
    }),
    e({ type: "background_task_started", taskId: "k", callId: "ag", kind: "agent" }),
    e({ type: "turn_end", isError: false, numTurns: 1 }),
  ];
  expect(rowsOf(launched)[0]).toMatchObject({ kind: "subagent", state: "background" });
  // Launched without a background_task_started line: the async result alone keeps it backgrounded.
  seq = 0;
  const bare = [
    e({ type: "turn_started" }),
    e(
      toolCallEv({
        type: "tool_call",
        callId: "ag",
        name: "Agent",
        input: {},
        args: { op: "subagent" },
      }),
    ),
    e({
      type: "tool_result",
      callId: "ag",
      text: "launched",
      isError: false,
      detail: { op: "subagent", async: true },
    }),
    e({ type: "turn_end", isError: false, numTurns: 1 }),
  ];
  expect(rowsOf(bare)[0]).toMatchObject({ state: "background" });
  const exited = rowsOf([
    ...launched,
    e({ type: "exited", code: 0, signal: null, stderrTail: "", expected: true }),
  ]);
  expect(exited[0]).toMatchObject({ state: "stopped" });
  // A foreground call left open when its turn ended is stopped.
  seq = 0;
  const open = rowsOf([
    e({ type: "turn_started" }),
    e(
      toolCallEv({
        type: "tool_call",
        callId: "fg",
        name: "Agent",
        input: {},
        args: { op: "subagent" },
      }),
    ),
    e({ type: "turn_end", isError: true, numTurns: 1 }),
  ]);
  expect(open[0]).toMatchObject({ state: "stopped" });
});

test("rows nest a child under its parentCallId", () => {
  seq = 0;
  const rows = rowsOf([
    e({ type: "turn_started" }),
    e(
      toolCallEv({
        type: "tool_call",
        callId: "p",
        name: "Delegate",
        input: {},
        args: { op: "subagent" },
      }),
    ),
    e(
      toolCallEv({
        type: "tool_call",
        callId: "c",
        name: "Bash",
        input: { command: "ls" },
        parentCallId: "p",
        args: { op: "shell", command: "ls" },
      }),
    ),
    e({ type: "tool_result", callId: "c", text: "x", isError: false, parentCallId: "p" }),
    e({ type: "assistant_text", text: "inside", parentCallId: "p", itemKey: "m:0" }),
    e({ type: "assistant_text", text: "outside", itemKey: "m:1" }),
  ]);
  expect(rows.map((r) => r.kind)).toEqual(["subagent", "text"]);
  const sub = rows[0];
  if (sub?.kind !== "subagent") throw new Error();
  expect(sub.children.map((c) => c.kind)).toEqual(["tool", "text"]);
  expect(sub.children[0]).toMatchObject({ kind: "tool", state: "done" });
  expect(rows[1]).toMatchObject({ key: "t:m:1", head: true });
});

test("an Agent call is a subagent card because its op is subagent", () => {
  seq = 0;
  const one = (name: string, args: Parameters<typeof toolCallEv>[0]["args"]) =>
    rowsOf([e(toolCallEv({ type: "tool_call", callId: "x", name, input: {}, args }))])[0]?.kind;
  expect(one("Agent", { op: "subagent" })).toBe("subagent");
  expect(one("spawn_thing", { op: "subagent" })).toBe("subagent");
  // The name alone decides nothing.
  expect(one("Agent", { op: "other" })).toBe("tool");
});

test("a subagent result's detail marks it async and carries its figures", () => {
  seq = 0;
  const rows = rowsOf([
    e({ type: "turn_started" }),
    e(
      toolCallEv({
        type: "tool_call",
        callId: "ag",
        name: "Agent",
        input: {},
        args: { op: "subagent" },
      }),
    ),
    e({
      type: "tool_result",
      callId: "ag",
      text: "ok",
      isError: false,
      detail: { op: "subagent", toolUses: 3, tokens: 90, durationMs: 4000 },
    }),
  ]);
  expect(rows[0]).toMatchObject({
    kind: "subagent",
    state: "done",
    toolUses: 3,
    tokens: 90,
    durationMs: 4000,
    async: false,
  });
});

test("a Brownie send_message call is its own block", () => {
  seq = 0;
  const send = (server: string, tool: string) =>
    rowsOf([
      e(
        toolCallEv({
          type: "tool_call",
          callId: "s",
          name: `mcp__${server}__${tool}`,
          input: { to: ["@a"], body: "hi" },
          args: {
            op: "mcp",
            server,
            tool,
            arguments: { to: ["@a"], body: "hi" },
          },
        }),
      ),
    ])[0]?.kind;
  expect(send("brownie", "send_message")).toBe("outgoing");
  expect(send("brownie", "spawn_agent")).toBe("tool"); // a spawn needs its own arguments
  expect(send("github", "send_message")).toBe("tool");
  seq = 0;
  const spawn = rowsOf([
    e(
      toolCallEv({
        type: "tool_call",
        callId: "sp",
        name: "mcp__brownie__spawn_agent",
        input: { profile: "dev", description: "d", prompt: "p" },
        args: {
          op: "mcp",
          server: "brownie",
          tool: "spawn_agent",
          arguments: { profile: "dev", description: "d", prompt: "p" },
        },
      }),
    ),
    e(
      toolCallEv({
        type: "tool_call",
        callId: "tm",
        name: "mcp__brownie__terminate_agent",
        input: { target: "@a" },
        args: {
          op: "mcp",
          server: "brownie",
          tool: "terminate_agent",
          arguments: { target: "@a" },
        },
      }),
    ),
  ]);
  expect(spawn.map((r) => r.kind)).toEqual(["spawn", "terminate"]);
});

test("a start_session call becomes a session row, not a tool row; a wrong shape falls back", () => {
  seq = 0;
  const input = { name: "pricing", brief: "Work out the tiers." };
  const call = (callId: string, args: Record<string, unknown>) =>
    e(
      toolCallEv({
        type: "tool_call",
        callId,
        name: "mcp__brownie__start_session",
        input: args,
        args: { op: "mcp", server: "brownie", tool: "start_session", arguments: args },
      }),
    );
  const rows = rowsOf([
    e({ type: "turn_started" }),
    call("b1", input),
    e({ type: "tool_result", callId: "b1", text: '{"session":"<@x|y>"}', isError: false }),
    call("b2", { name: "pricing", brief: 1 }),
  ]);
  expect(rows.filter((r) => r.kind === "session")).toMatchObject([
    { kind: "session", result: { text: '{"session":"<@x|y>"}' } },
  ]);
  expect(rows.filter((r) => r.kind === "tool")).toHaveLength(1);
});
