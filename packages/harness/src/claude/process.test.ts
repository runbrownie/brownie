import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { HarnessEvent } from "@brownie/shared";
import { describe, expect, test, vi } from "vitest";
import { createFakeClaude, FakeTransport } from "../../testing/index.ts";
import { MCP_READY_TIMEOUT_MS, StderrTail } from "../process-support.ts";
import { readFixture } from "../test-fixtures.ts";
import { localTransport } from "../transport/local.ts";
import { type AgentRuntimeSpec, type BrownieMessage, ProcessNotRunningError } from "../types.ts";
import { createClaudeDriver } from "./driver.ts";
import { ClaudeProcess } from "./process.ts";

/** A human's one-part message envelope. */
const human = (id: string, body: string): BrownieMessage => ({
  id,
  from: "@or",
  fromKind: "human",
  kind: "message",
  urgent: false,
  body,
  parts: [{ id, body, createdAt: "2026-11-24T10:00:00.000Z" }],
});

const spec = (bin: string, over: Partial<AgentRuntimeSpec> = {}): AgentRuntimeSpec => ({
  agentId: "a1",
  ref: "dev",
  cwd: mkdtempSync(path.join(tmpdir(), "agent-")),
  env: {
    PATH: process.env.PATH ?? "",
    CLAUDE_CONFIG_DIR: "/tmp/cfg",
    CLAUDE_CODE_OAUTH_TOKEN: "tok",
  },
  bin,
  harness: { id: "claude", permissionMode: "auto" },
  mounts: [],
  ...over,
});

async function collectUntil(
  it: AsyncIterable<HarnessEvent>,
  pred: (e: HarnessEvent) => boolean,
  into: HarnessEvent[],
) {
  for await (const e of it) {
    into.push(e);
    if (pred(e)) return;
  }
}

test("send writes one envelope turn; events are mapped; env passes through unchanged", async () => {
  const fake = createFakeClaude({ scenario: "reply" });
  const p = createClaudeDriver().start(spec(fake.bin), { transport: localTransport });
  const events: HarnessEvent[] = [];
  const done = collectUntil(p.events, (e) => e.type === "turn_end", events);
  await p.send([human("m1", "hi")]);
  await done;
  expect(events.map((e) => e.type)).toEqual([
    "session_started",
    "turn_started",
    "assistant_text",
    "rate_limit_status",
    "usage",
    "turn_end",
  ]);
  const log = fake.log();
  const stdin = log.find((e) => e.kind === "stdin" && JSON.parse(e.line).type === "user");
  expect(stdin?.kind === "stdin" && JSON.parse(stdin.line)).toEqual({
    type: "user",
    message: {
      role: "user",
      content:
        '<brownie-message from="@or" from_kind="human" kind="message" urgent="false" id="m1">\nhi\n</brownie-message>',
    },
  });
  const start = log.find((e) => e.kind === "start");
  expect(start?.kind === "start" && start.env.CLAUDE_CONFIG_DIR).toBe("/tmp/cfg");
  expect(start?.kind === "start" && start.env.DATABASE_URL).toBeUndefined();
  await p.stop({ graceMs: 2000 });
});

test("the fake answers initialize with its scenario's commands", async () => {
  const fake = createFakeClaude({
    scenario: {
      onUser: [],
      commands: [{ name: "spike-echo", description: "Echo (project)", argumentHint: "[words]" }],
    },
  });
  const p = createClaudeDriver().start(spec(fake.bin), { transport: localTransport });
  await expect(p.commands?.()).resolves.toEqual([
    { name: "spike-echo", description: "Echo (project)", argumentHint: "[words]" },
  ]);
  expect(p.harnessVersion).toBe("2.1.331");
  await p.stop({ graceMs: 2000 });
});

test("runs in its own process group", async () => {
  const fake = createFakeClaude({ scenario: "reply" });
  const p = createClaudeDriver().start(spec(fake.bin), { transport: localTransport });
  // spawn() returns once the child has exec'd, so its setsid() already happened: no wait needed. The wrapper execs
  // node, so the pid is the fake itself.
  const pgid = Number(
    execFileSync("ps", ["-o", "pgid=", "-p", String(p.pid)])
      .toString()
      .trim(),
  );
  expect(pgid).toBe(p.pid);
  await p.stop({ graceMs: 2000 });
});

test("compact writes /compact with focus and marks the mapper so a failure is manual", async () => {
  const fake = createFakeClaude({ scenario: "reply" });
  const p = createClaudeDriver().start(spec(fake.bin), { transport: localTransport });
  const events: HarnessEvent[] = [];
  const done = collectUntil(p.events, (e) => e.type === "turn_end", events);
  await p.control("compact", "keep the API");
  await done;
  expect(
    fake.log().find((e) => e.kind === "stdin" && JSON.parse(e.line).type === "user"),
  ).toMatchObject({
    line: JSON.stringify({
      type: "user",
      message: { role: "user", content: "/compact keep the API" },
    }),
  });
  expect(events.find((e) => e.type === "compacted")).toMatchObject({ trigger: "manual" });
  await p.stop({ graceMs: 2000 });
});

test("stop_task writes a stop_task control request with the task id", async () => {
  const fake = createFakeClaude({ scenario: "long-tool" });
  const p = createClaudeDriver().start(spec(fake.bin), { transport: localTransport });
  await p.control("stop_task", "task-1");
  const stdin = () =>
    fake
      .log()
      .filter((e) => e.kind === "stdin")
      .map((e) => (e.kind === "stdin" ? JSON.parse(e.line) : null));
  await vi.waitFor(() =>
    expect(stdin().some((l) => l.request?.subtype === "stop_task")).toBe(true),
  );
  const stop = stdin().find((l) => l.request?.subtype === "stop_task");
  expect(stop).toMatchObject({
    type: "control_request",
    request: { subtype: "stop_task", task_id: "task-1" },
  });
  expect(typeof stop.request_id).toBe("string");
  await p.stop({ graceMs: 2000 });
});

test("stop_task without a task id rejects", async () => {
  const fake = createFakeClaude({ scenario: "long-tool" });
  const p = createClaudeDriver().start(spec(fake.bin), { transport: localTransport });
  await expect(p.control("stop_task")).rejects.toThrow("stop_task needs a task id");
  await p.stop({ graceMs: 2000 });
});

test("interrupt writes a control_request", async () => {
  const fake = createFakeClaude({ scenario: "long-tool" });
  const p = createClaudeDriver().start(spec(fake.bin), { transport: localTransport });
  const events: HarnessEvent[] = [];
  await p.send([human("m1", "ping")]);
  await collectUntil(p.events, (e) => e.type === "tool_call", events);
  await p.control("interrupt");
  await collectUntil(p.events, (e) => e.type === "turn_end", events);
  expect(events.at(-1)).toMatchObject({
    type: "turn_end",
    isError: true,
    terminalReason: "aborted_tools",
  });
  const ctl = fake
    .log()
    .filter((e) => e.kind === "stdin")
    .map((e) => (e.kind === "stdin" ? JSON.parse(e.line) : null));
  expect(ctl.map((l) => l.request?.subtype ?? l.type)).toEqual([
    "initialize",
    "mcp_status",
    "user",
    "interrupt",
  ]);
  await p.stop({ graceMs: 2000 });
});

test("stop closes stdin; the process exits 0 and emits exited{expected:true}", async () => {
  const fake = createFakeClaude({ scenario: "reply" });
  const p = createClaudeDriver().start(spec(fake.bin), { transport: localTransport });
  const events: HarnessEvent[] = [];
  // A finished turn proves the fake is up and reading stdin. Stopping a process that hasn't booted yet races the
  // grace against node's startup (seconds under full-suite load), and a SIGTERM then wins instead of the stdin close.
  await p.send([human("m1", "hi")]);
  await collectUntil(p.events, (e) => e.type === "turn_end", events);
  const all = collectUntil(p.events, () => false, events);
  const info = await p.stop({ graceMs: 3000 });
  await all;
  expect(info).toMatchObject({ code: 0 });
  expect(events.at(-1)).toMatchObject({ type: "exited", code: 0, expected: true });
  await expect(p.send([human("m", "x")])).rejects.toBeInstanceOf(ProcessNotRunningError);
});

test("stop falls back to SIGTERM when the process doesn't exit on stdin close", async () => {
  const fake = createFakeClaude({ scenario: "long-tool" });
  const p = createClaudeDriver().start(spec(fake.bin), { transport: localTransport });
  await p.send([human("m1", "ping")]);
  // Mid-tool, so the fake is up (its SIGTERM handler installed) and won't exit on the stdin close.
  await collectUntil(p.events, (e) => e.type === "tool_call", []);
  const info = await p.stop({ graceMs: 200, termWaitMs: 5000 });
  expect(info).toMatchObject({ code: 143 });
});

test("resume of an unknown id maps to a resume error and exits 1", async () => {
  const fake = createFakeClaude({ scenario: "reply" });
  const p = createClaudeDriver().start(spec(fake.bin), {
    transport: localTransport,
    resumeSessionId: "00000000-0000-4000-8000-000000000009",
  });
  const events: HarnessEvent[] = [];
  const done = collectUntil(p.events, (e) => e.type === "error", events);
  await done;
  expect(events[0]).toMatchObject({ type: "error", source: "resume" });
  const exited = events.find((e) => e.type === "exited");
  expect(exited).toBeUndefined(); // collection stopped at the error; exited follows
  const info = await p.stop({ graceMs: 2000 });
  expect(info.code).toBe(1);
});

test("a missing binary is a spawn error followed by exited", async () => {
  const p = createClaudeDriver().start(spec("/nonexistent/claude"), { transport: localTransport });
  const events: HarnessEvent[] = [];
  await collectUntil(p.events, () => false, events);
  expect(events.map((e) => e.type)).toEqual(["error", "exited"]);
  expect(events[0]).toMatchObject({
    source: "spawn",
    message: "Claude Code not found: set BROWNIE_CLAUDE_BIN or put claude on PATH",
  });
  expect(events[1]).toMatchObject({ expected: false });
});

const scriptBin = (body: string) => {
  const p = path.join(mkdtempSync(path.join(tmpdir(), "script-")), "claude");
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
};

test("an unexpected exit carries the stderr tail in exited", async () => {
  const bin = scriptBin("echo boom-1 >&2\necho boom-2 >&2\nexit 3");
  const p = createClaudeDriver().start(spec(bin), { transport: localTransport });
  const events: HarnessEvent[] = [];
  await collectUntil(p.events, () => false, events);
  expect(events.at(-1)).toMatchObject({
    type: "exited",
    code: 3,
    expected: false,
    stderrTail: "boom-1\nboom-2",
  });
});

test("StderrTail keeps the last 50 lines, caps bytes, and truncates an over-long line to its tail", () => {
  const lines = new StderrTail();
  for (let i = 0; i < 80; i++) lines.push(`l${i}`);
  const kept = lines.toString().split("\n");
  expect(kept).toHaveLength(50);
  expect(kept[0]).toBe("l30");
  expect(kept.at(-1)).toBe("l79");

  const bytes = new StderrTail();
  for (let i = 0; i < 20; i++) bytes.push("é".repeat(500)); // 1000 bytes each
  expect(Buffer.byteLength(bytes.toString())).toBeLessThanOrEqual(8 * 1024);
  expect(bytes.toString().split("\n").length).toBeLessThanOrEqual(8);

  const long = new StderrTail();
  long.push(`${"x".repeat(20_000)}END`);
  expect(long.toString().endsWith("xxxEND")).toBe(true);
  expect(Buffer.byteLength(long.toString())).toBeLessThanOrEqual(8 * 1024);
});

test("stop reports timedOut when the process ignores SIGTERM", async () => {
  const ready = path.join(mkdtempSync(path.join(tmpdir(), "ready-")), "up");
  // Ignores SIGTERM and stdin close; exits by itself after ~3 s so nothing is left behind.
  const bin = scriptBin(
    `trap '' TERM\ntouch "$READY"\ni=0\nwhile [ $i -lt 30 ]; do sleep 0.1; i=$((i+1)); done`,
  );
  const base = spec(bin);
  const p = createClaudeDriver().start(
    { ...base, env: { ...base.env, READY: ready } },
    { transport: localTransport },
  );
  while (!existsSync(ready)) await new Promise((r) => setTimeout(r, 20));
  const info = await p.stop({ graceMs: 100, termWaitMs: 200 });
  expect(info).toEqual({ code: null, signal: null, timedOut: true });
  // The escalation's SIGKILL, awaited, so the test leaves no process behind.
  await p.forceKill();
  const events: HarnessEvent[] = [];
  await collectUntil(p.events, () => false, events);
  expect(events.at(-1)).toMatchObject({ type: "exited", signal: "SIGKILL" });
});

test("stop() is idempotent: one stdin close, one SIGTERM, one promise", async () => {
  const t = new FakeTransport();
  const p = new ClaudeProcess(spec("c"), {}, t);
  const a = p.stop({ graceMs: 10, termWaitMs: 1000 });
  const b = p.stop({ graceMs: 10, termWaitMs: 1000 });
  expect(a).toBe(b);
  await new Promise((r) => setTimeout(r, 50));
  t.exitWith(143);
  await a;
  expect(t.endInputCalls).toBe(1);
  expect(t.terminateCalls).toBe(1);
});

test("terminate() returning false falls through to the timeout", async () => {
  const t = new FakeTransport({ terminateResult: false });
  const p = new ClaudeProcess(spec("c"), {}, t);
  await expect(p.stop({ graceMs: 5, termWaitMs: 5 })).resolves.toMatchObject({ timedOut: true });
});

test("forceKill reaches the transport", async () => {
  const t = new FakeTransport();
  const p = new ClaudeProcess(spec("c"), {}, t);
  await p.forceKill();
  expect(t.forceKillCalls).toBe(1);
});

test("a throwing mapper line is logged and exited is still emitted", async () => {
  const warns: string[] = [];
  const t = new FakeTransport();
  const p = new ClaudeProcess(spec("c"), {}, t, {
    debug() {},
    error() {},
    warn: (_o, msg) => void warns.push(msg),
  });
  // `message` is a getter that throws, so the mapper blows up on this line.
  const bad = '{"type":"assistant"}';
  const orig = JSON.parse;
  JSON.parse = ((s: string, r?: never) =>
    s === bad
      ? Object.defineProperty({ type: "system" }, "subtype", {
          get() {
            throw new Error("boom");
          },
        })
      : orig(s, r)) as typeof JSON.parse;
  try {
    t.emitStdout(bad);
    t.exitWith(0);
    const events: HarnessEvent[] = [];
    await collectUntil(p.events, () => false, events);
    expect(events.at(-1)).toMatchObject({ type: "exited" });
    expect(warns).toContain("could not map stdout line");
  } finally {
    JSON.parse = orig;
  }
});

test("FakeTransport.write rejects after endInput and after exit", async () => {
  const a = new FakeTransport();
  a.endInput();
  await expect(a.write("x")).rejects.toBeInstanceOf(ProcessNotRunningError);
  const b = new FakeTransport();
  b.exitWith(0);
  await expect(b.write("x")).rejects.toBeInstanceOf(ProcessNotRunningError);
});

// U3 §13.3: `initialize` lists the commands; the result never enters the event log.
const initTrace = readFixture("u3/control-initialize-commands") as {
  dir: string;
  type: string;
  response?: { request_id: string };
}[];
const tick = () => new Promise((r) => setImmediate(r));
const written = (t: FakeTransport) => t.writes.map((w) => JSON.parse(w));
/** The spike's `initialize` answer, re-addressed to the request this process wrote. */
/** An `mcp_status` answer listing `servers`, addressed to `requestId`. */
const mcpAnswer = (requestId: string, servers: Record<string, unknown>[]) =>
  JSON.stringify({
    type: "control_response",
    response: { subtype: "success", request_id: requestId, response: { mcpServers: servers } },
  });
const brownie = (status: string) => ({ name: "brownie", status });
/** A transport whose peer answers every `mcp_status` with `servers` (the CLI's answer), and nothing else. */
const mcpPeer = (servers: Record<string, unknown>[] | (() => Record<string, unknown>[])) => {
  const t: FakeTransport = new FakeTransport({
    onWrite: (line) => {
      const w = JSON.parse(line);
      if (w.request?.subtype === "mcp_status")
        t.emitStdout(mcpAnswer(w.request_id, typeof servers === "function" ? servers() : servers));
    },
  });
  return t;
};
const initAnswer = (requestId: string) => {
  const out = initTrace.find((l) => l.dir === "out" && l.type === "control_response");
  if (!out?.response) throw new Error("no control_response in the trace");
  const { t: _t, dir: _d, ...line } = out as typeof out & { t: number };
  return JSON.stringify({ ...line, response: { ...line.response, request_id: requestId } });
};

describe("commands", () => {
  test("start writes one initialize control_request; its control_response resolves commands()", async () => {
    const t = new FakeTransport();
    const p = new ClaudeProcess(spec("c"), {}, t);
    await tick();
    const [init, ...rest] = written(t);
    expect(rest).toEqual([]);
    expect(init).toMatchObject({ type: "control_request", request: { subtype: "initialize" } });
    expect(typeof init.request_id).toBe("string");
    t.emitStdout(initAnswer(init.request_id));
    const list = await p.commands();
    // 56 in the trace; `__remote-workflow` (an internal built-in) is left out.
    expect(list).toHaveLength(55);
    expect(list?.find((c) => c.name === "__remote-workflow")).toBeUndefined();
    expect(list?.find((c) => c.name === "spike-echo")).toEqual({
      name: "spike-echo",
      description:
        "Spike test skill. Replies with the marker ECHO-SKILL-RAN and the arguments it received. (project)",
      argumentHint: "[words]",
    });
    expect(list?.find((c) => c.name === "usage")).toMatchObject({
      builtin: true,
      aliases: ["cost", "stats"],
    });
    expect(p.harnessVersion).toBe("2.1.327");
    // Never an event: the list goes to the runtime directly.
    t.exitWith(0);
    const events: HarnessEvent[] = [];
    await collectUntil(p.events, () => false, events);
    expect(events.map((e) => e.type)).toEqual(["exited"]);
  });

  test("a send before the list arrives doesn't wait for it", async () => {
    const t = mcpPeer([]);
    const p = new ClaudeProcess(spec("c"), {}, t);
    await p.send([human("m1", "hi")]);
    expect(written(t).map((w) => w.request?.subtype ?? w.type)).toEqual([
      "initialize",
      "mcp_status",
      "user",
    ]);
    t.exitWith(0);
    await expect(p.commands()).resolves.toBeUndefined();
  });

  test("an error response resolves to no list", async () => {
    const t = new FakeTransport();
    const p = new ClaudeProcess(spec("c"), {}, t);
    await tick();
    const [init] = written(t);
    t.emitStdout(
      JSON.stringify({
        type: "control_response",
        response: { subtype: "error", request_id: init.request_id, error: "nope" },
      }),
    );
    await expect(p.commands()).resolves.toBeUndefined();
  });

  test("no answer within 5s resolves to no list", async () => {
    vi.useFakeTimers();
    try {
      const t = new FakeTransport();
      const p = new ClaudeProcess(spec("c"), {}, t);
      const list = p.commands();
      await vi.advanceTimersByTimeAsync(4_999);
      let settled = false;
      void list.then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(list).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test("an interrupt's control_response resolves only its own request", async () => {
    const t = new FakeTransport();
    const p = new ClaudeProcess(spec("c"), {}, t);
    await tick();
    await p.control("interrupt");
    const [init, interrupt] = written(t);
    expect(interrupt.request.subtype).toBe("interrupt");
    expect(interrupt.request_id).not.toBe(init.request_id);
    let settled = false;
    const list = p.commands().then((l) => {
      settled = true;
      return l;
    });
    t.emitStdout(
      JSON.stringify({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: interrupt.request_id,
          response: { still_queued: [] },
        },
      }),
    );
    await tick();
    expect(settled).toBe(false);
    t.emitStdout(initAnswer(init.request_id));
    expect(await list).toHaveLength(55);
  });

  test("an inbound control_request from Claude is answered with an error", async () => {
    const t = new FakeTransport();
    new ClaudeProcess(spec("c"), {}, t);
    t.emitStdout(
      JSON.stringify({
        type: "control_request",
        request_id: "cc-1",
        request: { subtype: "can_use_tool", tool_name: "Bash", input: {} },
      }),
    );
    await tick();
    expect(written(t).at(-1)).toEqual({
      type: "control_response",
      response: {
        subtype: "error",
        request_id: "cc-1",
        error: "Not supported by this host",
      },
    });
  });

  test("raw() writes the raw text as one user line", async () => {
    const t = mcpPeer([]);
    const p = new ClaudeProcess(spec("c"), {}, t);
    await p.raw("/code-review src/");
    expect(t.writes.at(-1)).toBe(
      '{"type":"user","message":{"role":"user","content":"/code-review src/"}}',
    );
  });
});

test("malformed command entries are dropped with a warning; a bad version is ignored", async () => {
  const warns: string[] = [];
  const t = new FakeTransport();
  const p = new ClaudeProcess(spec("c"), {}, t, {
    debug() {},
    error() {},
    warn: (_o, msg) => void warns.push(msg),
  });
  await tick();
  const [init] = t.writes.map((w) => JSON.parse(w));
  t.emitStdout(
    JSON.stringify({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: init.request_id,
        response: {
          claude_code_version: "x".repeat(65),
          commands: [
            { name: "ok", description: "", argumentHint: "" },
            { name: "x\nmodel", description: "", argumentHint: "" },
            { name: "model", description: "", argumentHint: "", builtin: "true" },
          ],
        },
      },
    }),
  );
  expect((await p.commands())?.map((c) => c.name)).toEqual(["ok"]);
  expect(p.harnessVersion).toBeUndefined();
  expect(warns.filter((m) => m === "dropped a malformed command entry")).toHaveLength(2);
});

test("Claude Code 2.1.331's command list (with __remote-workflow) logs no drop", async () => {
  const trace = readFixture("u3/control-initialize-2.1.331-internal") as {
    response: { response: object };
  }[];
  const warns: string[] = [];
  const t = new FakeTransport();
  const p = new ClaudeProcess(spec("c"), {}, t, {
    debug() {},
    error() {},
    warn: (_o, msg) => void warns.push(msg),
  });
  await tick();
  const [init] = written(t);
  t.emitStdout(
    JSON.stringify({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: init.request_id,
        response: trace[0]?.response.response,
      },
    }),
  );
  expect((await p.commands())?.map((c) => c.name)).toEqual(["heron-fact"]);
  expect(p.harnessVersion).toBe("2.1.331");
  expect(warns).toEqual([]);
});

// U3 §11.2: every event carries its stdout line number beside it, never inside it.
test("events are stamped with increasing stdout line numbers; the shape is unchanged", async () => {
  const t = new FakeTransport();
  const p = new ClaudeProcess(spec("c"), {}, t);
  t.emitStdout(
    JSON.stringify({ type: "system", subtype: "init", session_id: "s", model: "m" }),
    "",
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "a" }] } }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "b" }] } }),
  );
  t.exitWith(0);
  const events: HarnessEvent[] = [];
  await collectUntil(p.events, () => false, events);
  expect(events.map((e) => e.type)).toEqual([
    "session_started",
    "turn_started",
    "assistant_text",
    "assistant_text",
    "exited",
  ]);
  expect(events[2]).toEqual({ type: "assistant_text", text: "a" });
  const lines = events.map((e) => p.lineOf(e));
  expect(lines).toEqual([1, 1, 2, 3, 4]);
  expect(p.lineOf({ type: "turn_started" })).toBeUndefined();
});

test("a non-JSON stdout line consumes a line number", async () => {
  const t = new FakeTransport();
  const p = new ClaudeProcess(spec("c"), {}, t, { debug() {}, warn() {}, error() {} });
  t.emitStdout(
    JSON.stringify({ type: "system", subtype: "init", session_id: "s", model: "m" }),
    "not json",
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "a" }] } }),
  );
  t.exitWith(0);
  const events: HarnessEvent[] = [];
  await collectUntil(p.events, () => false, events);
  const text = events.find((e) => e.type === "assistant_text");
  expect(text && p.lineOf(text)).toBe(3);
});

test("the live queue exists and ends with the process", async () => {
  const t = new FakeTransport();
  const p = new ClaudeProcess(spec("c"), {}, t);
  t.emitStdout(JSON.stringify({ type: "system", subtype: "init", session_id: "s", model: "m" }));
  t.exitWith(0);
  const live: unknown[] = [];
  for await (const l of p.live) live.push(l);
  expect(live).toEqual([]);
});

test("stream_event lines are not logged at debug", async () => {
  const debug: string[] = [];
  const t = new FakeTransport();
  const p = new ClaudeProcess(spec("c"), {}, t, {
    debug: (o) => void debug.push((o as { line: string }).line),
    warn() {},
    error() {},
  });
  const init = JSON.stringify({ type: "system", subtype: "init", session_id: "s", model: "m" });
  const delta = JSON.stringify({
    type: "stream_event",
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "x" } },
  });
  t.emitStdout(init, delta);
  t.exitWith(0);
  await collectUntil(p.events, () => false, []);
  expect(debug).toEqual([init]);
});

describe("#425: a process's first input waits for the Brownie MCP server", () => {
  const kinds = (t: FakeTransport) => written(t).map((w) => w.request?.subtype ?? w.type);

  test("while it is pending nothing is written; once it connects the input goes", async () => {
    let status = "pending";
    const t = mcpPeer(() => [brownie(status)]);
    const p = new ClaudeProcess(spec("c"), {}, t);
    let sent = false;
    const send = p.send([human("m1", "hi")]).then(() => {
      sent = true;
    });
    await vi.waitFor(() =>
      expect(kinds(t).filter((k) => k === "mcp_status").length).toBeGreaterThanOrEqual(2),
    );
    expect(kinds(t)).not.toContain("user");
    expect(sent).toBe(false);
    status = "connected";
    await send;
    expect(kinds(t).at(-1)).toBe("user");
    expect(kinds(t).filter((k) => k === "user")).toHaveLength(1);
  });

  test("a failed server, no Brownie server, or a CLI that refuses mcp_status doesn't hold the input", async () => {
    for (const servers of [[brownie("failed")], [{ name: "other", status: "pending" }]]) {
      const t = mcpPeer(servers);
      await new ClaudeProcess(spec("c"), {}, t).send([human("m1", "hi")]);
      expect(kinds(t)).toEqual(["initialize", "mcp_status", "user"]);
    }
    const t: FakeTransport = new FakeTransport({
      onWrite: (line) => {
        const w = JSON.parse(line);
        if (w.request?.subtype === "mcp_status")
          t.emitStdout(
            JSON.stringify({
              type: "control_response",
              response: { subtype: "error", request_id: w.request_id, error: "Unknown subtype" },
            }),
          );
      },
    });
    await new ClaudeProcess(spec("c"), {}, t).send([human("m1", "hi")]);
    expect(kinds(t)).toEqual(["initialize", "mcp_status", "user"]);
  });

  test("still pending after MCP_READY_TIMEOUT_MS: the input goes anyway and the wait is logged", async () => {
    vi.useFakeTimers();
    try {
      const warns: string[] = [];
      const t = mcpPeer([brownie("pending")]);
      const p = new ClaudeProcess(spec("c"), {}, t, {
        debug() {},
        error() {},
        warn: (_o, msg) => void warns.push(msg),
      });
      let sent = false;
      void p.send([human("m1", "hi")]).then(() => {
        sent = true;
      });
      await vi.advanceTimersByTimeAsync(MCP_READY_TIMEOUT_MS - 1);
      expect(kinds(t)).not.toContain("user");
      await vi.advanceTimersByTimeAsync(1);
      expect(sent).toBe(true);
      expect(kinds(t).at(-1)).toBe("user");
      expect(warns).toContain(
        "Brownie MCP server still not connected: sending the first input anyway",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  test("only the first input waits: later ones, raw lines and compactions follow it unchecked", async () => {
    let status = "pending";
    const t = mcpPeer(() => [brownie(status)]);
    const p = new ClaudeProcess(spec("c"), {}, t);
    const first = p.send([human("m1", "one")]);
    const second = p.raw("/context");
    const third = p.control("compact");
    await vi.waitFor(() => expect(kinds(t)).toContain("mcp_status"));
    // An interrupt is a control request, never held.
    await p.control("interrupt");
    expect(kinds(t)).not.toContain("user");
    status = "connected";
    await Promise.all([first, second, third]);
    await p.send([human("m2", "two")]);
    const users = written(t)
      .filter((w) => w.type === "user")
      .map((w) => (typeof w.message.content === "string" ? w.message.content : ""));
    expect(users.slice(1)).toEqual(["/context", "/compact", expect.stringContaining("two")]);
    expect(users[0]).toContain("one");
    expect(kinds(t).filter((k) => k === "mcp_status").length).toBeGreaterThanOrEqual(1);
    const lastCheck = kinds(t).lastIndexOf("mcp_status");
    expect(kinds(t).indexOf("user")).toBeGreaterThan(lastCheck);
  });

  test("an exit during the wait rejects the input at once", async () => {
    const t = mcpPeer([brownie("pending")]);
    const p = new ClaudeProcess(spec("c"), {}, t);
    const send = p.send([human("m1", "hi")]);
    await vi.waitFor(() => expect(kinds(t)).toContain("mcp_status"));
    t.exitWith(1);
    await expect(send).rejects.toBeInstanceOf(ProcessNotRunningError);
    expect(kinds(t)).not.toContain("user");
  });

  test("a failed resume (which answers no control request) doesn't hold the input", async () => {
    const fake = createFakeClaude({ scenario: "reply" });
    const p = createClaudeDriver().start(spec(fake.bin), {
      transport: localTransport,
      resumeSessionId: "00000000-0000-4000-8000-000000000000",
    });
    const errored = collectUntil(p.events, (e) => e.type === "error", []);
    const t0 = Date.now();
    await errored;
    await p.send([human("m1", "hi")]);
    expect(Date.now() - t0).toBeLessThan(MCP_READY_TIMEOUT_MS / 2);
    await p.stop({ graceMs: 2000 });
  });

  test("with the fake CLI: the first user line reaches stdin only after the server connected", async () => {
    const fake = createFakeClaude({
      scenario: {
        onUser: [{ emit: { fixture: "rate-limit-event-allowed", lines: [1, 5] } }],
        brownieMcp: { connectAfterMs: 400 },
      },
    });
    const p = createClaudeDriver().start(spec(fake.bin), { transport: localTransport });
    await p.send([human("m1", "hi")]);
    await collectUntil(p.events, (e) => e.type === "turn_end", []);
    const log = fake.log();
    const connected = log.findIndex((e) => e.kind === "mcp_connected");
    const firstUser = log.findIndex(
      (e) => e.kind === "stdin" && JSON.parse(e.line).type === "user",
    );
    expect(connected).toBeGreaterThan(-1);
    expect(firstUser).toBeGreaterThan(connected);
    await p.stop({ graceMs: 2000 });
  });
});
