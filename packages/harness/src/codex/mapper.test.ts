import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CODEX_IGNORED, type HarnessEvent, harnessEventSchema } from "@brownie/shared";
import { describe, expect, test } from "vitest";
import type { LiveEvent } from "../live.ts";
import { type CodexMapper, createCodexMapper } from "./mapper.ts";
import type { ServerNotification } from "./protocol/ServerNotification.ts";

const FIXTURES = fileURLToPath(new URL("../../fixtures/codex/", import.meta.url));
/** The recorded agent thread (`main`, `resume`, `nocode`) and the synthetic files' thread and turn. */
const OWN = "01a22d77-9ac5-7010-8232-25557ac1304e";
const CHILD = "01a22d77-be7f-7681-badd-3ec75784d8d4";
const SYNTH_THREAD = "00000000-0000-7000-8000-000000000001";
const SYNTH_TURN = "00000000-0000-7000-8000-0000000000a1";

type Note = { msg: ServerNotification; line: number };

/** The server notifications of fixture lines `from`..`to` (1-based, inclusive). `ids` rewrites the synthetic thread and
 *  turn ids, as the fake does, so a synthetic slice can follow a recorded one. */
function slice(
  fixture: string,
  from: number,
  to: number,
  ids?: { thread: string; turn: string },
): Note[] {
  const records = readFileSync(`${FIXTURES}${fixture}.jsonl`, "utf8").split("\n");
  const out: Note[] = [];
  for (let n = from; n <= to; n++) {
    const raw = records[n - 1];
    if (!raw) continue;
    const r = JSON.parse(raw) as { dir: string; line: string };
    if (r.dir !== "<<") continue;
    let line = r.line;
    if (ids) line = line.replaceAll(SYNTH_THREAD, ids.thread).replaceAll(SYNTH_TURN, ids.turn);
    const msg = JSON.parse(line) as { id?: unknown; method?: string };
    if (msg.id !== undefined || typeof msg.method !== "string") continue; // responses and server requests
    out.push({ msg: msg as ServerNotification, line: n });
  }
  return out;
}

/** The notification of fixture line `line` in `notes`. */
function lineOf(notes: Note[], line: number): Note {
  const n = notes.find((x) => x.line === line);
  if (!n) throw new Error(`no notification at line ${line}`);
  return n;
}

function run(m: CodexMapper, ...notes: Note[][]) {
  const events: HarnessEvent[] = [];
  const live: LiveEvent[] = [];
  for (const { msg, line } of notes.flat()) {
    const out = m.map(msg, line);
    events.push(...out.events);
    live.push(...out.live);
  }
  return { events, live, types: events.map((e) => e.type) };
}

function mapper() {
  const unmapped: string[] = [];
  const m = createCodexMapper({ onUnmapped: (t) => unmapped.push(t) });
  return { m, unmapped };
}

const ofType = <T extends HarnessEvent["type"]>(evs: HarnessEvent[], t: T) =>
  evs.filter((e): e is Extract<HarnessEvent, { type: T }> => e.type === t);

// Hand-built notifications for what the recordings don't hold.
const T = "thread-1";
const TURN = "turn-1";
const note = (method: string, params: unknown): ServerNotification =>
  ({ method, params }) as ServerNotification;
const turn = (status: string, extra: Record<string, unknown> = {}) => ({
  id: TURN,
  rootTurnId: TURN,
  items: [],
  itemsView: "notLoaded",
  status,
  error: null,
  startedAt: 1,
  completedAt: null,
  durationMs: null,
  ...extra,
});
const turnStarted = (threadId = T) => note("turn/started", { threadId, turn: turn("inProgress") });
const turnCompleted = (status: string, extra: Record<string, unknown> = {}, threadId = T) =>
  note("turn/completed", { threadId, turn: turn(status, extra) });
const itemStarted = (item: unknown, threadId = T) =>
  note("item/started", { item, threadId, turnId: TURN, startedAtMs: 1 });
const itemCompleted = (item: unknown, threadId = T) =>
  note("item/completed", { item, threadId, turnId: TURN, completedAtMs: 2 });
const usage = (total: number, extra: Partial<Record<string, number>> = {}, threadId = T) => {
  const b = {
    totalTokens: total,
    inputTokens: total,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    ...extra,
  };
  return note("thread/tokenUsage/updated", {
    threadId,
    turnId: TURN,
    tokenUsage: { total: b, last: b, modelContextWindow: 1000 },
  });
};
const command = (over: Record<string, unknown>) => ({
  type: "commandExecution",
  id: "cmd-1",
  pluginId: null,
  scriptPath: null,
  command: "/bin/bash -lc 'true'",
  cwd: "/workspace",
  processId: null,
  source: "agent",
  status: "inProgress",
  commandActions: [],
  aggregatedOutput: null,
  exitCode: null,
  durationMs: null,
  ...over,
});
const at = (msgs: ServerNotification[]): Note[] => msgs.map((msg, i) => ({ msg, line: i + 1 }));

describe("every recorded and synthetic slice", () => {
  test.each([
    ["main", 37, 231],
    ["resume", 1, 28],
    ["nocode", 1, 59],
    ["synthetic/compact", 1, 8],
    ["synthetic/user-input", 1, 10],
    ["synthetic/spend-limit", 1, 9],
    ["synthetic/auth-failure", 1, 9],
    ["synthetic/rate-limit", 1, 7],
    ["synthetic/unknown-notification", 1, 12],
  ] as const)("%s %i-%i: valid events, turns balanced", (fixture, from, to) => {
    const { m, unmapped } = mapper();
    const { events } = run(m, slice(fixture, from, to));
    for (const e of events) expect(harnessEventSchema.safeParse(e).error).toBeUndefined();
    expect(ofType(events, "turn_end")).toHaveLength(ofType(events, "turn_started").length);
    // Only types with no mapping yet reach a notice; nothing in the recordings is a malformed known type.
    expect(unmapped.every((t) => ["deprecationNotice", "thread/goal/updated"].includes(t))).toBe(
      true,
    );
  });
});

describe("shell", () => {
  test("main 54-91: an unwrapped command and its output", () => {
    const { m } = mapper();
    const { events, live, types } = run(m, slice("main", 54, 91));
    expect(types).toEqual([
      "turn_started",
      "assistant_text",
      "tool_call",
      "tool_result",
      "assistant_text",
      "usage",
      "turn_end",
    ]);
    const callId = "exec-9f47809c-784a-41c5-9d62-f391f469edf3";
    expect(ofType(events, "tool_call")[0]).toMatchObject({
      callId,
      name: "commandExecution",
      itemKey: callId,
      args: { op: "shell", command: "echo spike-ok && ls -a" },
    });
    expect(ofType(events, "tool_result")[0]).toEqual({
      type: "tool_result",
      callId,
      isError: false,
      text: "spike-ok\n.\n..\n",
      detail: { op: "shell", exitCode: 0 },
    });
    expect(live.filter((l) => l.type === "tool_start")).toEqual([
      {
        type: "tool_start",
        itemKey: callId,
        callId,
        op: "shell",
        name: "commandExecution",
        target: "echo spike-ok && ls -a",
        line: 77,
      },
    ]);
    expect(events).toMatchSnapshot();
  });

  const classify = (actions: unknown[], cmd: string) => {
    const { m } = mapper();
    const { events } = run(
      m,
      at([turnStarted(), itemStarted(command({ command: cmd, commandActions: actions }))]),
    );
    return ofType(events, "tool_call")[0]?.args;
  };

  test("every action a read: a read of the action's path", () => {
    expect(
      classify(
        [{ type: "read", command: "cat a.txt", name: "a.txt", path: "/workspace/a.txt" }],
        "/bin/bash -lc 'cat a.txt'",
      ),
    ).toEqual({ op: "read", path: "/workspace/a.txt" });
  });

  test("quoting in the command doesn't stop a read (actions are re-joined without quotes)", () => {
    expect(
      classify(
        [{ type: "read", command: "sed -n 1,20p a.txt", name: "a.txt", path: "/w/a.txt" }],
        "/usr/bin/zsh -lc 'sed -n \"1,20p\" a.txt'",
      ),
    ).toEqual({ op: "read", path: "/w/a.txt" });
  });

  test("every action a search or a listing: a search", () => {
    expect(
      classify(
        [
          { type: "search", command: "rg foo src", query: "foo", path: "src" },
          { type: "listFiles", command: "ls src", path: "src" },
        ],
        "/bin/bash -lc 'rg foo src && ls src'",
      ),
    ).toEqual({ op: "search", pattern: "foo", path: "src", mode: "content" });
    expect(
      classify([{ type: "listFiles", command: "ls -a", path: null }], "/bin/bash -lc 'ls -a'"),
    ).toEqual({ op: "search", mode: "files" });
  });

  test("mixed actions, or actions that don't cover the whole command: a shell call", () => {
    expect(
      classify(
        [
          { type: "read", command: "cat a", name: "a", path: "/w/a" },
          { type: "unknown", command: "make" },
        ],
        "/bin/bash -lc 'cat a && make'",
      ),
    ).toEqual({ op: "shell", command: "cat a && make" });
    // Codex left `echo` out of the actions (main line 77): the listing alone isn't the command.
    expect(
      classify(
        [{ type: "listFiles", command: "ls -a", path: null }],
        "/bin/bash -lc 'echo spike-ok && ls -a'",
      ),
    ).toEqual({ op: "shell", command: "echo spike-ok && ls -a" });
    expect(classify([], "/bin/bash -lc 'make'")).toEqual({ op: "shell", command: "make" });
    // Reads of two files are not one read.
    expect(
      classify(
        [
          { type: "read", command: "cat a", name: "a", path: "/w/a" },
          { type: "read", command: "cat b", name: "b", path: "/w/b" },
        ],
        "/bin/bash -lc 'cat a && cat b'",
      ),
    ).toEqual({ op: "shell", command: "cat a && cat b" });
  });

  test("a failing command is an error result with its exit code", () => {
    const { m } = mapper();
    const { events } = run(
      m,
      at([
        turnStarted(),
        itemStarted(command({ command: "/bin/bash -lc 'false'" })),
        itemCompleted(
          command({
            command: "/bin/bash -lc 'false'",
            status: "failed",
            aggregatedOutput: "boom\n",
            exitCode: 2,
          }),
        ),
      ]),
    );
    expect(ofType(events, "tool_result")).toEqual([
      {
        type: "tool_result",
        callId: "cmd-1",
        isError: true,
        text: "boom\n",
        detail: { op: "shell", exitCode: 2 },
      },
    ]);
  });
});

describe("edit", () => {
  test("main 94-135: a create then an update, with hunks", () => {
    const { m } = mapper();
    const { events, live } = run(m, slice("main", 94, 135));
    const calls = ofType(events, "tool_call");
    expect(calls.map((c) => [c.name, c.args])).toEqual([
      ["fileChange", { op: "edit", files: [{ path: "/workspace/notes.txt", change: "create" }] }],
      ["fileChange", { op: "edit", files: [{ path: "/workspace/notes.txt", change: "update" }] }],
    ]);
    const results = ofType(events, "tool_result");
    expect(results.map((r) => [r.callId, r.isError, r.detail])).toEqual([
      [
        "exec-81881762-e228-4442-948f-d6961bde8025",
        false,
        {
          op: "edit",
          files: [
            {
              path: "/workspace/notes.txt",
              change: "create",
              hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, lines: ["+alpha"] }],
            },
          ],
        },
      ],
      [
        "exec-13a48c65-b4d4-4564-8113-5425912f226c",
        false,
        {
          op: "edit",
          files: [
            {
              path: "/workspace/notes.txt",
              change: "update",
              hunks: [
                { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-alpha", "+beta"] },
              ],
            },
          ],
        },
      ],
    ]);
    expect(live.filter((l) => l.type === "tool_start")).toMatchObject([
      { op: "edit", target: "/workspace/notes.txt", create: true },
      { op: "edit", target: "/workspace/notes.txt" },
    ]);
    expect(live.filter((l) => l.type === "tool_start")[1]).not.toHaveProperty("create");
    expect(events).toMatchSnapshot();
  });

  test("a move and a delete", () => {
    const { m } = mapper();
    const item = {
      type: "fileChange",
      id: "fc-1",
      status: "completed",
      changes: [
        {
          path: "/w/a",
          kind: { type: "update", move_path: "/w/b" },
          diff: "@@ -1 +1 @@\n-x\n+y\n",
        },
        { path: "/w/c", kind: { type: "delete" }, diff: "gone\n" },
      ],
    };
    const { events } = run(m, at([turnStarted(), itemStarted(item), itemCompleted(item)]));
    expect(ofType(events, "tool_call")[0]?.args).toEqual({
      op: "edit",
      files: [
        { path: "/w/a", change: "move", movePath: "/w/b" },
        { path: "/w/c", change: "delete" },
      ],
    });
    expect(ofType(events, "tool_result")[0]?.detail).toMatchObject({
      files: [
        { change: "move", movePath: "/w/b", hunks: [{ lines: ["-x", "+y"] }] },
        { change: "delete", hunks: [{ lines: ["-gone"] }] },
      ],
    });
  });
});

describe("file change detail size (spec §9.1, as Claude's)", () => {
  const fileOf = (change: object) => {
    const { m } = mapper();
    const item = { type: "fileChange", id: "fc-big", status: "completed", changes: [change] };
    const { events } = run(m, at([turnStarted(), itemStarted(item), itemCompleted(item)]));
    const detail = ofType(events, "tool_result")[0]?.detail as
      | { files: Record<string, unknown>[] }
      | undefined;
    return detail?.files[0] as { hunks: { newLines: number; lines: string[] }[]; partial?: true };
  };
  const big = Array.from({ length: 5_000 }, (_, n) => `line ${n} ${"x".repeat(40)}`);
  const fits = (f: { hunks: unknown[] }) => Buffer.byteLength(JSON.stringify(f.hunks)) <= 32 * 1024;

  test("a large created file keeps the lines that fit in 32 KiB, its full line count, and sets partial", () => {
    const f = fileOf({ path: "/w/big", kind: { type: "add" }, diff: `${big.join("\n")}\n` });
    expect(f.partial).toBe(true);
    expect(fits(f)).toBe(true);
    expect(f.hunks[0]?.newLines).toBe(5_000);
    expect(f.hunks[0]?.lines[0]).toBe(`+${big[0]}`);
  });

  test("a large deleted file and a large update are cut to 32 KiB too", () => {
    const del = fileOf({ path: "/w/old", kind: { type: "delete" }, diff: big.join("\n") });
    expect(del.partial).toBe(true);
    expect(fits(del)).toBe(true);
    const hunks = big.map((l, n) => `@@ -${n + 1} +${n + 1} @@\n-${l}\n+${l}!`).join("\n");
    const upd = fileOf({ path: "/w/a", kind: { type: "update" }, diff: `${hunks}\n` });
    expect(upd.partial).toBe(true);
    expect(fits(upd)).toBe(true);
  });

  test("a small change is whole, with no partial", () => {
    expect(fileOf({ path: "/w/s", kind: { type: "add" }, diff: "a\n" })).not.toHaveProperty(
      "partial",
    );
  });
});

describe("subagents (spec §12.4, F10)", () => {
  const PARENT_TURN = "01a22d77-b9cb-7691-8465-790a43e34bd1";
  const CALL = "call_dc516cb228d74d4b8a10289cfaf93b68";
  const subagentTurn = () => [
    ...slice("main", 178, 200),
    ...slice("synthetic/subagent-tail", 1, 5, { thread: OWN, turn: PARENT_TURN }),
  ];

  test("main 178-200 + subagent-tail: one card, the child's text nested, one turn end", () => {
    const { m } = mapper();
    const { events, types } = run(m, subagentTurn());
    expect(types).toEqual([
      "turn_started",
      "tool_call",
      "notice", // the child's own config warning (line 185)
      "waiting",
      "assistant_text",
      "tool_result",
      "assistant_text",
      "usage",
      "turn_end",
    ]);
    expect(ofType(events, "tool_call")[0]).toMatchObject({
      callId: CALL,
      name: "subAgentActivity",
      args: { op: "subagent", description: "two_plus_two", model: "gpt-6-luna" },
    });
    expect(ofType(events, "assistant_text")[0]).toMatchObject({ text: "4", parentCallId: CALL });
    expect(ofType(events, "waiting")).toEqual([{ type: "waiting", reason: "subagents" }]);
    expect(ofType(events, "tool_result")).toEqual([
      {
        type: "tool_result",
        callId: CALL,
        isError: false,
        text: "4",
        detail: { op: "subagent" },
      },
    ]);
    expect(ofType(events, "assistant_text")[1]).not.toHaveProperty("parentCallId");
    expect(events).toMatchSnapshot();
  });

  test("the child's turn/started and turn/completed neither start nor end the agent's turn", () => {
    const { m } = mapper();
    const notes = slice("main", 178, 200);
    const tail = slice("synthetic/subagent-tail", 1, 5, { thread: OWN, turn: PARENT_TURN });
    run(
      m,
      notes.filter((n) => n.line < 188),
    );
    expect(m.map(lineOf(notes, 188).msg, 188).events).toEqual([]);
    run(
      m,
      notes.filter((n) => n.line > 188 && n.line < 197),
    );
    // Review focus: a child's turn/completed while the parent's turn is open.
    const childDone = lineOf(notes, 197);
    expect((childDone.msg.params as { threadId: string }).threadId).toBe(CHILD);
    expect(m.map(childDone.msg, 197)).toEqual({ events: [], live: [] });
    expect(m.state.activeTurnId).toBe(PARENT_TURN);
    const rest = run(m, [...notes.filter((n) => n.line > 197), ...tail]);
    expect(rest.types.filter((t) => t === "turn_end")).toHaveLength(1);
  });

  test("a child's tokens count toward the turn's usage", () => {
    const { m } = mapper();
    const started = {
      type: "subAgentActivity",
      id: "call-1",
      kind: "started",
      agentThreadId: "child-1",
      agentPath: "/root/helper",
      model: null,
      reasoningEffort: null,
    };
    const { events } = run(
      m,
      at([
        usage(100),
        turnStarted(),
        itemStarted(started),
        usage(40, {}, "child-1"),
        usage(70, {}, "child-1"),
        usage(300),
        turnCompleted("completed"),
      ]),
    );
    expect(ofType(events, "usage")[0]).toMatchObject({ inputTokens: 270 });
  });

  test("a child still running at the turn's end is closed as async, with a notice; its later output is dropped", () => {
    const { m } = mapper();
    const started = {
      type: "subAgentActivity",
      id: "call-1",
      kind: "started",
      agentThreadId: "child-1",
      agentPath: "/root/helper",
      model: null,
      reasoningEffort: null,
    };
    const { events } = run(
      m,
      at([turnStarted(), itemStarted(started), turnCompleted("completed")]),
    );
    expect(ofType(events, "tool_result")).toEqual([
      {
        type: "tool_result",
        callId: "call-1",
        isError: false,
        text: "",
        detail: { op: "subagent", async: true },
      },
    ]);
    expect(ofType(events, "notice")).toMatchObject([
      { text: "Codex subagent still running after the turn; its later output is not shown" },
    ]);
    const msg = { type: "agentMessage", id: "late", text: "late", phase: null };
    expect(m.map(itemCompleted(msg, "child-1"), 9)).toEqual({ events: [], live: [] });
  });
});

describe("steer and interrupt (F7, F8)", () => {
  const CMD = "exec-c5d92a7b-76fc-4386-b7f2-5f77c5279b64";
  const notes = () => [
    ...slice("main", 177, 178),
    ...slice("main", 203, 219),
    ...slice("main", 222, 226),
    ...slice("main", 228, 231),
  ];

  test("an open command is closed as interrupted before the aborted turn end", () => {
    const { m } = mapper();
    const { events, types } = run(m, notes());
    expect(types.slice(-3)).toEqual(["tool_result", "usage", "turn_end"]);
    expect(ofType(events, "tool_result")).toEqual([
      {
        type: "tool_result",
        callId: CMD,
        isError: true,
        text: "",
        detail: { op: "shell", interrupted: true },
      },
    ]);
    expect(ofType(events, "turn_end")).toEqual([
      { type: "turn_end", isError: true, terminalReason: "aborted" },
    ]);
    expect(ofType(events, "tool_call").map((c) => c.args)).toEqual([
      { op: "shell", command: "sleep 25" },
    ]);
    expect(events).toMatchSnapshot();
  });

  test("closeTurn closes open items first; a late turn/completed for that turn adds nothing", () => {
    const { m } = mapper();
    const all = notes();
    const last = lineOf(all, 231);
    run(m, all.slice(0, -1));
    expect(m.closeTurn("interrupted")).toEqual([
      {
        type: "tool_result",
        callId: CMD,
        isError: true,
        text: "",
        detail: { op: "shell", interrupted: true },
      },
      { type: "turn_end", isError: true, terminalReason: "aborted" },
    ]);
    expect(m.closeTurn("interrupted")).toEqual([]);
    expect(m.map(last.msg, last.line).events).toEqual([]);
  });

  test("closeTurn(failed) closes open items as errors", () => {
    const { m } = mapper();
    run(m, at([turnStarted(), itemStarted(command({}))]));
    expect(m.closeTurn("failed")).toEqual([
      { type: "tool_result", callId: "cmd-1", isError: true, text: "" },
      { type: "turn_end", isError: true },
    ]);
  });
});

describe("usage", () => {
  test("the turn's delta of the thread total: input is everything not cached, no cache write, no cost", () => {
    const { m } = mapper();
    const { events } = run(m, slice("main", 40, 91));
    const [, shell] = ofType(events, "usage");
    // main 48 (end of the hello turn) to main 88: input 36073-11962, cached 23950-0. Codex's cache write (12114-11959)
    // is part of the uncached input, so it stays in inputTokens (#248).
    expect(shell).toEqual({
      type: "usage",
      model: "gpt-6-luna",
      inputTokens: 36073 - 11962 - 23950,
      cachedInputTokens: 23950,
      outputTokens: 109 - 5,
      reasoningTokens: 20,
      costUsd: null,
      durationMs: 2360,
    });
  });

  test("#248: a first turn's fresh input is inputTokens, not a cache write", () => {
    const { m } = mapper();
    const { events } = run(m, slice("main", 40, 91));
    const [hello] = ofType(events, "usage");
    // main 48, a real gpt-6-luna breakdown: input 11962, cached 0, cache write 11959. The 11959 written to the cache
    // are the uncached input OpenAI bills at the input rate; inputTokens used to come out as 3.
    expect(hello).toMatchObject({ inputTokens: 11962, cachedInputTokens: 0, outputTokens: 5 });
    expect(hello).not.toHaveProperty("cacheWriteTokens");
  });

  test("a resumed thread's first report is the baseline", () => {
    const { m } = mapper();
    const { events } = run(m, slice("resume", 1, 28));
    const [first] = ofType(events, "usage");
    expect(first).toMatchObject({
      inputTokens: 150002 - 136813 - (136740 - 123692),
      cachedInputTokens: 136740 - 123692,
      outputTokens: 737 - 709,
    });
    expect(first).not.toHaveProperty("cacheWriteTokens");
  });
});

describe("errors and retries (F13, F14, §8.3)", () => {
  test("spend limit: retries count up, then one credentials error and a failed turn", () => {
    const { m } = mapper();
    const { events, types } = run(m, slice("synthetic/spend-limit", 1, 9));
    expect(ofType(events, "retrying")).toEqual([
      { type: "retrying", attempt: 1, max: 5, message: "Reconnecting... 1/5" },
      { type: "retrying", attempt: 2, max: 5, message: "Reconnecting... 2/5" },
    ]);
    expect(ofType(events, "error")).toEqual([
      {
        type: "error",
        source: "api",
        message: "You exceeded your current quota, please check your plan and billing details.",
        code: "apiKeySpendLimitExceeded",
        fix: "credentials",
      },
    ]);
    expect(types.slice(-2)).toEqual(["usage", "turn_end"]);
    expect(ofType(events, "turn_end")).toEqual([{ type: "turn_end", isError: true }]);
  });

  test("the retry count resets at the next turn", () => {
    const { m } = mapper();
    run(m, slice("synthetic/spend-limit", 1, 9));
    const again = run(m, slice("synthetic/spend-limit", 1, 6));
    expect(ofType(again.events, "retrying").map((r) => r.attempt)).toEqual([1, 2]);
  });

  test("auth failure: code auth, fix credentials", () => {
    const { m } = mapper();
    const { events } = run(m, slice("synthetic/auth-failure", 1, 9));
    expect(ofType(events, "error")).toEqual([
      {
        type: "error",
        source: "api",
        message: "exceeded retry limit, last status: 401 Unauthorized",
        code: "auth",
        fix: "credentials",
      },
    ]);
  });

  test("Codex 0.179.0's gatewaySpendLimitExceeded is a plain error with Codex's message, not a rate limit", () => {
    // A 429 `usage_limit_reached` + `spend_limit_reached` was `usageLimitExceeded` (a paused credential) up to 0.172.0;
    // 0.179.0 splits it off. It doesn't reset with time, so the human reads Codex's (the gateway's) words as they are.
    const { m } = mapper();
    const message = "You've reached your spend limit. Contact your administrator for more access.";
    const { events } = run(
      m,
      at([
        turnStarted(),
        note("error", {
          error: { message, codexErrorInfo: "gatewaySpendLimitExceeded", additionalDetails: null },
          willRetry: false,
          threadId: T,
          turnId: TURN,
        }),
      ]),
    );
    expect(ofType(events, "rate_limited")).toEqual([]);
    expect(ofType(events, "error")).toEqual([
      { type: "error", source: "api", message, code: "gatewaySpendLimitExceeded" },
    ]);
  });

  test.each([
    ["httpConnectionFailed", { httpConnectionFailed: { httpStatusCode: 401 } }],
    ["responseStreamConnectionFailed", { responseStreamConnectionFailed: { httpStatusCode: 403 } }],
    ["responseTooManyFailedAttempts", { responseTooManyFailedAttempts: { httpStatusCode: 401 } }],
    ["responseStreamDisconnected", { responseStreamDisconnected: { httpStatusCode: 401 } }],
  ])("a final %s carrying 401/403 is an auth error", (_n, info) => {
    const { m } = mapper();
    const { events } = run(
      m,
      at([
        turnStarted(),
        note("error", {
          error: { message: "bad key", codexErrorInfo: info, additionalDetails: null },
          willRetry: false,
          threadId: T,
          turnId: TURN,
        }),
      ]),
    );
    expect(ofType(events, "error")).toEqual([
      { type: "error", source: "api", message: "bad key", code: "auth", fix: "credentials" },
    ]);
  });

  test("a connection failure with another status keeps its own code", () => {
    const { m } = mapper();
    const { events } = run(
      m,
      at([
        turnStarted(),
        note("error", {
          error: {
            message: "down",
            codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 502 } },
            additionalDetails: null,
          },
          willRetry: false,
          threadId: T,
          turnId: TURN,
        }),
      ]),
    );
    expect(ofType(events, "error")).toMatchObject([{ code: "httpConnectionFailed" }]);
  });

  test("auth failure: the observed 401 retries end in one auth error and a failed turn", () => {
    const { m } = mapper();
    const { events } = run(m, slice("synthetic/auth-failure", 1, 9));
    expect(ofType(events, "retrying")).toHaveLength(2);
    expect(ofType(events, "error")).toHaveLength(1);
    expect(ofType(events, "turn_end")).toEqual([{ type: "turn_end", isError: true }]);
  });

  test("retry attempt and max come from the message, so a fallback phase never exceeds max", () => {
    const { m } = mapper();
    const retry = (message: string) =>
      note("error", {
        error: { message, codexErrorInfo: null, additionalDetails: null },
        willRetry: true,
        threadId: T,
        turnId: TURN,
      });
    const { events } = run(
      m,
      at([turnStarted(), retry("Reconnecting... 5/5"), retry("Reconnecting... 1/5"), retry("x")]),
    );
    expect(ofType(events, "retrying").map((r) => [r.attempt, r.max])).toEqual([
      [5, 5],
      [1, 5],
      [3, undefined],
    ]);
  });

  test("an item/completed after closeTurn already closed its call adds no second result", () => {
    const { m } = mapper();
    run(m, at([turnStarted(), itemStarted(command({}))]));
    m.closeTurn("failed");
    const late = m.map(
      itemCompleted(command({ status: "completed", exitCode: 0, aggregatedOutput: "x" })),
      1,
    );
    expect(late.events).toEqual([]);
  });

  test("an own turn/completed that fails parsing still ends the turn", () => {
    const { m } = mapper();
    run(m, at([turnStarted()]));
    m.setThread(T);
    const { events } = run(m, at([turnCompleted("somethingNew")]));
    expect(events.map((e) => e.type)).toEqual(["notice", "turn_end"]);
    expect(ofType(events, "turn_end")).toEqual([{ type: "turn_end", isError: true }]);
    expect(m.state.activeTurnId).toBeUndefined();
  });

  test("rate limit on an API key: rate_limited with no reset time, and the error", () => {
    const { m } = mapper();
    const { events } = run(m, slice("synthetic/rate-limit", 1, 7));
    expect(ofType(events, "rate_limited")).toEqual([
      { type: "rate_limited", status: "rejected", resetsAt: 0, rateLimitType: "rateLimitExceeded" },
    ]);
    expect(ofType(events, "error")).toMatchObject([{ code: "rateLimitExceeded" }]);
  });

  test("a failed turn with no error notification reports the turn's error", () => {
    const { m } = mapper();
    const err = { message: "boom", codexErrorInfo: "internalServerError", additionalDetails: "x" };
    const { events } = run(m, at([turnStarted(), turnCompleted("failed", { error: err })]));
    expect(ofType(events, "error")).toEqual([
      {
        type: "error",
        source: "api",
        message: "boom",
        detail: "x",
        code: "internalServerError",
      },
    ]);
  });
});

describe("notices (spec §10.1, §13.3)", () => {
  test("an unmapped notification is a visible notice, reported once", () => {
    const { m, unmapped } = mapper();
    const { events } = run(m, slice("synthetic/unknown-notification", 1, 12));
    expect(ofType(events, "notice")).toEqual([
      {
        type: "notice",
        harness: "codex",
        nativeType: "thread/goal/updated",
        text: "Codex sent an event this view doesn't show · thread/goal/updated",
        level: "info",
        payload: expect.objectContaining({ goal: expect.anything() }),
      },
    ]);
    expect(unmapped).toEqual(["thread/goal/updated"]);
    // MCP startup statuses are kept for the session start, not shown as notices.
    expect(m.mcpServers()).toEqual([{ name: "brownie", status: "ready" }]);
  });

  test.each(Object.keys(CODEX_IGNORED))("ignored: %s maps to nothing", (method) => {
    const { m, unmapped } = mapper();
    run(m, at([turnStarted()]));
    const out = m.map(note(method, { threadId: T, turnId: TURN }), 5);
    expect(out).toEqual({ events: [], live: [] });
    expect(unmapped).toEqual([]);
  });

  test("warning and configWarning are notices with their message", () => {
    const { m } = mapper();
    const { events } = run(
      m,
      at([
        note("warning", { threadId: T, message: "Careful." }),
        note("configWarning", { summary: "Bad key.", details: null }),
      ]),
    );
    expect(ofType(events, "notice")).toMatchObject([
      { nativeType: "warning", text: "Careful.", level: "warning" },
      { nativeType: "configWarning", text: "Bad key.", level: "warning" },
    ]);
  });

  test.each([
    ["a fileChange item missing changes", { type: "fileChange", id: "f1", status: "inProgress" }],
    ["a commandExecution with a numeric command", command({ command: 42 })],
  ])("%s: one notice and nothing else", (_, item) => {
    const { m, unmapped } = mapper();
    run(m, at([turnStarted()]));
    const a = m.map(itemStarted(item), 2);
    const b = m.map(itemCompleted(item), 3);
    expect(a.live).toEqual([]);
    expect(b).toEqual({ events: [], live: [] });
    expect(a.events).toHaveLength(1);
    const type = (item as { type: string }).type;
    expect(a.events[0]).toMatchObject({
      type: "notice",
      nativeType: type,
      text: `Codex sent an event this view doesn't show · ${type}`,
      payload: { issue: expect.any(String) },
    });
    expect(unmapped).toEqual([type]);
  });

  test("a known method with the wrong shape is a notice, never a half-filled row", () => {
    const { m } = mapper();
    run(m, at([turnStarted()]));
    const out = m.map(note("turn/completed", { threadId: T }), 2);
    // The notice, and the own turn still ends (failed) so the agent isn't stuck Working.
    expect(out.events).toMatchObject([
      { type: "notice", nativeType: "turn/completed" },
      { type: "turn_end", isError: true },
    ]);
    expect(m.map(note("not json", undefined), 3).events).toMatchObject([{ type: "notice" }]);
    expect(m.map(null as unknown as ServerNotification, 4).events).toMatchObject([
      { type: "notice", nativeType: "unknown" },
    ]);
  });

  test("an unknown item type is one notice", () => {
    const { m } = mapper();
    const item = { type: "imageGeneration", id: "ig-1" };
    const { events } = run(m, at([turnStarted(), itemStarted(item), itemCompleted(item)]));
    expect(ofType(events, "notice")).toMatchObject([{ nativeType: "imageGeneration" }]);
  });
});

describe("compaction", () => {
  test("the item and thread/compacted are one auto compaction", () => {
    const { m } = mapper();
    const { events } = run(m, slice("synthetic/compact", 1, 8));
    expect(ofType(events, "compacted")).toMatchObject([{ trigger: "auto" }]);
  });

  test("manual when the driver flagged a pending compact, once", () => {
    const { m } = mapper();
    m.markCompactPending();
    const first = run(m, slice("synthetic/compact", 1, 8));
    expect(ofType(first.events, "compacted")).toMatchObject([{ trigger: "manual" }]);
    const second = run(m, slice("synthetic/compact", 1, 8));
    expect(ofType(second.events, "compacted")).toMatchObject([{ trigger: "auto" }]);
  });

  test("the turn a requested compact runs in ends as the compact's (command: compact); an auto one doesn't", () => {
    const { m } = mapper();
    m.markCompactPending();
    const manual = run(m, slice("synthetic/compact", 1, 8));
    expect(ofType(manual.events, "turn_end")).toEqual([
      { type: "turn_end", isError: false, command: "compact" },
    ]);
    const auto = run(mapper().m, slice("synthetic/compact", 1, 8));
    expect(ofType(auto.events, "turn_end")).toEqual([{ type: "turn_end", isError: false }]);
  });

  test("a flag whose turn ended with no compaction doesn't make a later automatic one manual", () => {
    const { m } = mapper();
    m.markCompactPending();
    run(m, slice("synthetic/compact", 2, 2), slice("synthetic/compact", 8, 8)); // a turn, no compaction
    const later = run(m, slice("synthetic/compact", 1, 8));
    expect(ofType(later.events, "compacted")).toMatchObject([{ trigger: "auto" }]);
  });

  test("clearCompactPending (a failed request) makes the next compaction automatic", () => {
    const { m } = mapper();
    m.markCompactPending();
    m.clearCompactPending();
    const got = run(m, slice("synthetic/compact", 1, 8));
    expect(ofType(got.events, "compacted")).toMatchObject([{ trigger: "auto" }]);
    expect(ofType(got.events, "turn_end")).toEqual([{ type: "turn_end", isError: false }]);
  });

  test("its token counts come from the reports around it", () => {
    const { m } = mapper();
    const { events } = run(
      m,
      at([
        turnStarted(),
        usage(900),
        itemCompleted({ type: "contextCompaction", id: "cc" }),
        note("thread/compacted", { threadId: T, turnId: TURN }),
        usage(1000, { totalTokens: 1000 }),
        turnCompleted("completed"),
      ]),
    );
    // `last` of the report before and after: the context size on each side.
    expect(ofType(events, "compacted")).toEqual([
      { type: "compacted", trigger: "auto", preTokens: 900, postTokens: 1000 },
    ]);
  });
});

describe("model and rate limits", () => {
  test("model/rerouted is a model fallback, and later usage names the new model", () => {
    const { m } = mapper();
    const { events } = run(
      m,
      at([
        turnStarted(),
        note("model/rerouted", {
          threadId: T,
          turnId: TURN,
          fromModel: "gpt-a",
          toModel: "gpt-b",
          reason: "highRiskCyberActivity",
        }),
        turnCompleted("completed"),
      ]),
    );
    expect(ofType(events, "model_fallback")).toEqual([
      {
        type: "model_fallback",
        message: "Codex switched this turn from gpt-a to gpt-b (highRiskCyberActivity).",
      },
    ]);
    expect(ofType(events, "usage")[0]).toMatchObject({ model: "gpt-b" });
  });

  test("account/rateLimits/updated: the higher window's utilization and reset", () => {
    const { m } = mapper();
    const limits = (rateLimitReachedType: string | null) =>
      note("account/rateLimits/updated", {
        rateLimits: {
          limitId: null,
          limitName: null,
          normalModelSlug: null,
          primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: 111 },
          secondary: { usedPercent: 75, windowDurationMins: 10080, resetsAt: 222 },
          credits: null,
          individualLimit: null,
          spendControlReached: null,
          planType: null,
          rateLimitReachedType,
        },
      });
    expect(m.map(limits(null), 1).events).toEqual([
      { type: "rate_limit_status", status: "allowed", utilization: 0.75, resetsAt: 222 },
    ]);
    expect(m.map(limits("rate_limit_reached"), 2).events).toEqual([
      { type: "rate_limit_status", status: "rejected", utilization: 0.75, resetsAt: 222 },
      {
        type: "rate_limited",
        status: "rejected",
        resetsAt: 222,
        rateLimitType: "rate_limit_reached",
        utilization: 0.75,
      },
    ]);
  });
});

describe("plan", () => {
  test("turn/plan/updated is plan_updated", () => {
    const { m } = mapper();
    const { events } = run(
      m,
      at([
        turnStarted(),
        note("turn/plan/updated", {
          threadId: T,
          turnId: TURN,
          explanation: null,
          plan: [
            { step: "a", status: "completed" },
            { step: "b", status: "inProgress" },
            { step: "c", status: "pending" },
          ],
        }),
      ]),
    );
    expect(ofType(events, "plan_updated")).toEqual([
      {
        type: "plan_updated",
        steps: [
          { text: "a", status: "completed" },
          { text: "b", status: "in_progress" },
          { text: "c", status: "pending" },
        ],
      },
    ]);
  });
});

describe("live (spec §10.4)", () => {
  test("agent text deltas are keyed by the item id; reasoning is thinking", () => {
    const { m } = mapper();
    const { live, events } = run(m, slice("main", 40, 51));
    const key = "msg_0d9dcaea55a14f4a016b0db007fa4087d296c0cecaff297e91";
    expect(live).toEqual([
      { type: "text_start", itemKey: key, line: 45 },
      { type: "text_delta", itemKey: key, text: "hello", line: 46 },
    ]);
    expect(ofType(events, "assistant_text")).toEqual([
      { type: "assistant_text", text: "hello", itemKey: key },
    ]);
    const shell = run(mapper().m, slice("main", 54, 60)).live;
    expect(shell.map((l) => l.type)).toEqual(["thinking_start", "thinking_stop", "text_start"]);
  });

  test("an empty agent message retires its live text", () => {
    const { m } = mapper();
    const msg = { type: "agentMessage", id: "m1", text: "", phase: null };
    run(m, at([turnStarted()]));
    expect(m.map(itemCompleted(msg), 7)).toEqual({
      events: [],
      live: [{ type: "message_stop", itemKeyPrefix: "m1", line: 7 }],
    });
  });

  test("tool starts carry the target: path, pattern or server and tool", () => {
    const { m } = mapper();
    const { live } = run(
      m,
      at([
        turnStarted(),
        itemStarted(
          command({
            id: "r1",
            command: "/bin/bash -lc 'cat a.txt'",
            commandActions: [
              { type: "read", command: "cat a.txt", name: "a.txt", path: "/w/a.txt" },
            ],
          }),
        ),
        itemStarted({
          type: "mcpToolCall",
          id: "mcp-1",
          server: "brownie",
          environmentId: null,
          tool: "send_message",
          status: "inProgress",
          arguments: { to: "x" },
          appContext: null,
          mcpAppUi: null,
          pluginId: null,
          readOnlyHint: null,
          result: null,
          error: null,
          durationMs: null,
        }),
      ]),
    );
    expect(live.filter((l) => l.type === "tool_start")).toEqual([
      {
        type: "tool_start",
        itemKey: "r1",
        callId: "r1",
        op: "read",
        name: "commandExecution",
        target: "/w/a.txt",
        line: 2,
      },
      {
        type: "tool_start",
        itemKey: "mcp-1",
        callId: "mcp-1",
        op: "mcp",
        name: "mcpToolCall",
        target: "brownie · send_message",
        line: 3,
      },
    ]);
  });

  test("a child thread's items stream nothing live", () => {
    const { m } = mapper();
    const notes = slice("main", 178, 197);
    const { live } = run(m, notes);
    expect(live.filter((l) => l.type === "text_delta")).toEqual([]);
  });
});

describe("other items", () => {
  test("mcp, web, image view, sleep and dynamic tools", () => {
    const { m } = mapper();
    const mcp = {
      type: "mcpToolCall",
      id: "mcp-1",
      server: "brownie",
      environmentId: null,
      tool: "send_message",
      status: "inProgress",
      arguments: { to: "x" },
      appContext: null,
      mcpAppUi: null,
      pluginId: null,
      readOnlyHint: null,
      result: null,
      error: null,
      durationMs: null,
    };
    const web = { type: "webSearch", id: "w-1", query: "codex", action: null, results: null };
    const image = { type: "imageView", id: "i-1", path: "/w/shot.png" };
    const dyn = {
      type: "dynamicToolCall",
      id: "d-1",
      namespace: null,
      tool: "lookup",
      arguments: {},
      status: "inProgress",
      contentItems: null,
      success: null,
      durationMs: null,
    };
    const { events } = run(
      m,
      at([
        turnStarted(),
        itemStarted(mcp),
        itemCompleted({
          ...mcp,
          status: "completed",
          result: {
            content: [{ type: "text", text: "sent" }],
            structuredContent: { ok: true },
            _meta: null,
          },
        }),
        itemStarted(web),
        itemCompleted(web),
        itemStarted(image),
        itemCompleted(image),
        itemStarted({ type: "sleep", id: "s-1", durationMs: 30000 }),
        itemCompleted({ type: "sleep", id: "s-1", durationMs: 30000 }),
        itemStarted(dyn),
        itemCompleted({
          ...dyn,
          status: "failed",
          success: false,
          contentItems: [{ type: "inputText", text: "nope" }],
        }),
      ]),
    );
    expect(ofType(events, "tool_call").map((c) => [c.name, c.args])).toEqual([
      [
        "mcpToolCall",
        { op: "mcp", server: "brownie", tool: "send_message", arguments: { to: "x" } },
      ],
      ["webSearch", { op: "web", query: "codex" }],
      ["imageView", { op: "read", path: "/w/shot.png" }],
      ["lookup", { op: "other" }],
    ]);
    expect(
      ofType(events, "tool_result").map((r) => [r.callId, r.isError, r.text, r.detail]),
    ).toEqual([
      ["mcp-1", false, "sent", { op: "mcp", structured: { ok: true } }],
      ["w-1", false, "", undefined],
      ["i-1", false, "", { op: "read", image: {} }],
      ["d-1", true, "nope", undefined],
    ]);
    expect(ofType(events, "waiting")).toEqual([
      { type: "waiting", reason: "sleep", durationMs: 30000 },
    ]);
  });

  test("a user message maps to nothing (the driver accepts input by its client id)", () => {
    const { m } = mapper();
    const { events } = run(m, slice("main", 42, 44));
    expect(events.map((e) => e.type)).toEqual(["turn_started"]);
  });
});
