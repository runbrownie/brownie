import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { HarnessEvent } from "@brownie/shared";
import { expect, onTestFinished, test, vi } from "vitest";
import { createFakeCodex, FakeTransport } from "../../testing/index.ts";
import { renderEnvelopes } from "../envelope.ts";
import { type DriverLog, MCP_NOT_READY_MSG, MCP_READY_TIMEOUT_MS } from "../process-support.ts";
import { localTransport } from "../transport/local.ts";
import {
  type AgentRuntimeSpec,
  type BrownieMessage,
  type HarnessStartOptions,
  ProcessNotRunningError,
} from "../types.ts";
import { CODEX_APP_SERVER_ARGS, createCodexDriver, isCodexResumeUnrecoverable } from "./driver.ts";
import type { CodexProcess } from "./process.ts";
import { RpcClient, RpcError } from "./rpc.ts";

const FIXTURES = fileURLToPath(new URL("../../fixtures/codex/", import.meta.url));
/** The recorded agent thread and its turns (`main.jsonl`). */
const OWN = "01a22d77-9ac5-7010-8232-25557ac1304e";
const EPHEMERAL = "01a22d77-8c21-75d2-b014-c303db406ae1";
const HELLO_TURN = "01a22d77-9acf-78b0-abc8-b2fce87b6032";
const SUB_TURN = "01a22d77-b9cb-7691-8465-790a43e34bd1";
const SYNTH_THREAD = "00000000-0000-7000-8000-000000000001";
const SYNTH_TURN = "00000000-0000-7000-8000-0000000000a1";
const COMPACT_TURN = "00000000-0000-7000-8000-0000000000c1";
/** The thread a `thread/fork` answers with. */
const FORK = "00000000-0000-7000-8000-0000000000f1";

const ANSWER = "No one can answer here. Use send_message to ask your manager, or decide yourself.";

type Json = Record<string, unknown>;
type Rec = { dir: string; line: string };
const records = (fixture: string): Rec[] =>
  readFileSync(`${FIXTURES}${fixture}.jsonl`, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
/** The payload of one fixture line. */
const message = (fixture: string, n: number): Json =>
  JSON.parse((records(fixture)[n - 1] as Rec).line);

/**
 * The server-to-client lines of fixture lines `from`..`to` (1-based, inclusive), without the recorded responses (the
 * scripted server answers requests itself). `sub` rewrites ids as the fake does; `edit` changes one line by number.
 */
function lines(
  fixture: string,
  [from, to]: [number, number],
  o: { sub?: Record<string, string>; edit?: Record<number, (l: string) => string> } = {},
): string[] {
  const out: string[] = [];
  records(fixture).forEach((r, i) => {
    const n = i + 1;
    if (n < from || n > to || r.dir !== "<<") return;
    let line = r.line;
    for (const [a, b] of Object.entries(o.sub ?? {})) line = line.replaceAll(a, b);
    const edit = o.edit?.[n];
    if (edit) line = edit(line);
    const msg = JSON.parse(line) as Json;
    if ("id" in msg && !("method" in msg)) return;
    out.push(line);
  });
  return out;
}
/** A recorded `userMessage` that names the driver's `clientUserMessageId`, as Codex echoes it. */
const withClient = (clientId: string) => (l: string) =>
  l.replace('"clientId":null', `"clientId":${JSON.stringify(clientId)}`);

const human = (id: string, body: string): BrownieMessage => ({
  id,
  from: "@or",
  fromKind: "human",
  kind: "message",
  urgent: false,
  body,
  parts: [{ id, body, createdAt: "2026-12-01T10:00:00.000Z" }],
});

const spec = (over: Partial<AgentRuntimeSpec> = {}): AgentRuntimeSpec => ({
  agentId: "a1",
  ref: "dev",
  cwd: "/workspace",
  env: { PATH: process.env.PATH ?? "", CODEX_HOME: "/workspace/.codex-home" },
  bin: "codex",
  harness: { id: "codex", permissionMode: "bypass" },
  mounts: [],
  ...over,
});

type Request = { id: number; method: string; params: Json };
type Answer = { result: unknown } | { error: { code: number; message: string; data?: unknown } };

/**
 * A scripted `codex app-server` on a FakeTransport: it records every line the driver writes and answers requests from
 * `answers` (the spike's own results by default). An answer of `undefined` leaves the request for the test.
 */
class Server {
  readonly requests: Request[] = [];
  readonly notifications: { method: string; params: unknown }[] = [];
  /** The driver's answers to server requests. */
  readonly answers: Json[] = [];
  readonly t: FakeTransport;
  turnIds: string[] = [HELLO_TURN];

  constructor(
    readonly on: Record<string, ((params: Json) => Answer | undefined) | undefined> = {},
    o: { exitOnEndInput?: number; terminateResult?: boolean } = {},
  ) {
    this.t = new FakeTransport({ ...o, onWrite: (l) => this.heard(l) });
  }

  private defaults: Record<string, (params: Json) => Answer> = {
    initialize: () => ({ result: message("main", 2).result }),
    "thread/start": () => ({
      result: JSON.parse(JSON.stringify(message("main", 14).result).replaceAll(EPHEMERAL, OWN)),
    }),
    "thread/resume": () => ({ result: message("resume", 10).result }),
    "thread/fork": () => ({
      result: JSON.parse(JSON.stringify(message("main", 14).result).replaceAll(EPHEMERAL, FORK)),
    }),
    "turn/start": () => ({
      result: { turn: { id: this.turnIds.shift() ?? HELLO_TURN, status: "inProgress" } },
    }),
    "turn/steer": (p) => ({ result: { turnId: p.expectedTurnId } }),
    "turn/interrupt": () => ({ result: {} }),
    "thread/compact/start": () => ({ result: {} }),
    // #425: no Brownie server configured, as most of these tests have it.
    "mcpServerStatus/list": () => ({ result: { data: [], nextCursor: null } }),
  };

  private heard(line: string) {
    const msg = JSON.parse(line) as Json;
    if (typeof msg.method !== "string") {
      this.answers.push(msg);
      return;
    }
    if (msg.id === undefined) {
      this.notifications.push({ method: msg.method, params: msg.params });
      return;
    }
    const req = { id: msg.id as number, method: msg.method, params: (msg.params ?? {}) as Json };
    this.requests.push(req);
    const answer =
      msg.method in this.on
        ? this.on[msg.method]?.(req.params)
        : this.defaults[msg.method]?.(req.params);
    if (answer) this.reply(req, answer);
  }

  reply(req: Request, answer: Answer) {
    this.t.emitStdout(JSON.stringify({ id: req.id, ...answer }));
  }
  emit(...ls: string[]) {
    this.t.emitStdout(...ls);
  }
  requested(method: string): Request[] {
    return this.requests.filter((r) => r.method === method);
  }
}

const quiet = (): DriverLog & { warns: unknown[][] } => {
  const warns: unknown[][] = [];
  return { debug() {}, warn: (...a) => warns.push(a), error() {}, warns };
};

function start(server: Server, opts: Omit<HarnessStartOptions, "transport"> = {}, s = spec()) {
  const log = quiet();
  const factory = vi.fn(() => server.t);
  const p = createCodexDriver({ log }).start(s, { ...opts, transport: factory }) as CodexProcess;
  const events: HarnessEvent[] = [];
  const drained = (async () => {
    for await (const e of p.events) events.push(e);
  })();
  return { p, events, log, factory, drained };
}

const types = (events: HarnessEvent[]) => events.map((e) => e.type);
const until = (cond: () => unknown) => vi.waitFor(() => expect(cond()).toBeTruthy());

test("the driver spawns `codex app-server` with every unused feature disabled, on the start's transport", () => {
  const server = new Server();
  const { factory } = start(server);
  expect(CODEX_APP_SERVER_ARGS).toEqual([
    "app-server",
    "--disable",
    "plugins",
    "--disable",
    "remote_plugin",
    "--disable",
    "apps",
    "--disable",
    "goals",
    "--disable",
    "image_generation",
    "--disable",
    "browser_use",
    "--disable",
    "computer_use",
    "--disable",
    "memories",
  ]);
  expect(factory).toHaveBeenCalledWith(spec(), [...CODEX_APP_SERVER_ARGS]);
});

test("a fresh start: initialize, initialized, thread/start; session_started waits for the first turn/started", async () => {
  const server = new Server();
  const { p, events } = start(server);
  await until(() => server.requested("thread/start").length);
  expect(server.requests[0]).toMatchObject({
    method: "initialize",
    params: { clientInfo: { name: "brownie" }, capabilities: { experimentalApi: false } },
  });
  expect(server.notifications).toEqual([{ method: "initialized", params: {} }]);
  const [threadStart] = server.requested("thread/start");
  expect(threadStart?.params).toEqual({
    cwd: "/workspace",
    approvalPolicy: "never",
    sandbox: "danger-full-access",
  });
  expect(server.t.writes.some((l) => "jsonrpc" in JSON.parse(l))).toBe(false);
  // The order on the wire: initialize, then initialized, then thread/start.
  expect(server.t.writes.map((l) => JSON.parse(l).method)).toEqual([
    "initialize",
    "initialized",
    "thread/start",
  ]);
  await until(() => p.harnessVersion);
  expect(p.harnessVersion).toBe("0.172.0");

  // MCP statuses arrive before the first turn; nothing is emitted yet (a thread with no turn is never on disk, F5).
  server.emit(...lines("synthetic/unknown-notification", [1, 2], { sub: { [SYNTH_THREAD]: OWN } }));
  await new Promise((r) => setTimeout(r, 20));
  expect(events).toEqual([]);

  const send = p.send([human("m1", "Reply with exactly: hello")]);
  await until(() => server.requested("turn/start").length);
  await send;
  const clientId = String(server.requested("turn/start")[0]?.params.clientUserMessageId);
  server.emit(...lines("main", [40, 51], { edit: { 43: withClient(clientId) } }));
  await until(() => events.some((e) => e.type === "turn_end"));
  expect(events[0]).toEqual({
    type: "session_started",
    sessionId: OWN,
    model: "gpt-5-nano",
    cwd: "/workspace",
    harness: "codex",
    harnessVersion: "0.172.0",
    mcpServers: [{ name: "brownie", status: "connected" }],
  });
  expect(types(events)).toEqual([
    "session_started",
    "turn_started",
    "input_accepted",
    "assistant_text",
    "usage",
    "turn_end",
  ]);
  // Each event knows its stdout line, and the line numbers increase.
  const nums = events.map((e) => p.lineOf(e));
  expect(nums.every((n) => typeof n === "number")).toBe(true);
  expect([...nums].sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual(nums);
});

test("a model goes on thread/start and an effort on turn/start, only when set", async () => {
  const server = new Server();
  const { p } = start(server, {}, spec({ model: "gpt-6-luna", effort: "low" }));
  await p.send([human("m1", "hi")]);
  expect(server.requested("thread/start")[0]?.params).toEqual({
    cwd: "/workspace",
    approvalPolicy: "never",
    sandbox: "danger-full-access",
    model: "gpt-6-luna",
  });
  expect(server.requested("turn/start")[0]?.params.effort).toBe("low");

  const bare = new Server();
  const b = start(bare);
  await b.p.send([human("m1", "hi")]);
  expect("effort" in (bare.requested("turn/start")[0]?.params ?? {})).toBe(false);
  expect("model" in (bare.requested("thread/start")[0]?.params ?? {})).toBe(false);
});

test("a resume sends thread/resume and emits session_started at its answer", async () => {
  const server = new Server();
  const { events } = start(server, { resumeSessionId: OWN }, spec({ model: "gpt-6-luna" }));
  await until(() => events.length);
  expect(server.requested("thread/start")).toEqual([]);
  expect(server.requested("thread/resume")[0]?.params).toEqual({
    threadId: OWN,
    cwd: "/workspace",
    approvalPolicy: "never",
    sandbox: "danger-full-access",
    model: "gpt-6-luna",
  });
  expect(events).toEqual([
    {
      type: "session_started",
      sessionId: OWN,
      model: "gpt-6-luna",
      cwd: "/workspace",
      harness: "codex",
      harnessVersion: "0.172.0",
    },
  ]);
});

test("a Codex fork start sends thread/fork with the cut turn id and stores the returned thread id", async () => {
  const server = new Server();
  const { p, events } = start(
    server,
    { fork: { threadId: OWN, lastTurnId: HELLO_TURN } },
    spec({ model: "gpt-6-luna" }),
  );
  // The forked thread is on disk already: its session starts at the answer, before any turn (like a resume).
  await until(() => events.length);
  expect(server.requested("thread/start")).toEqual([]);
  expect(server.requested("thread/resume")).toEqual([]);
  expect(server.requested("thread/fork")[0]?.params).toEqual({
    threadId: OWN,
    lastTurnId: HELLO_TURN,
    cwd: "/workspace",
    approvalPolicy: "never",
    sandbox: "danger-full-access",
    model: "gpt-6-luna",
  });
  expect(events[0]).toMatchObject({ type: "session_started", sessionId: FORK });
  // Turns go to the fork, not the source.
  await p.send([human("m1", "hi")]);
  expect(server.requested("turn/start")[0]?.params.threadId).toBe(FORK);
});

test("a failed fork is a start failure, not a resume one", async () => {
  const server = new Server({
    "thread/fork": (p) => ({
      error: { code: -32600, message: `no rollout found for thread id ${p.threadId}` },
    }),
  });
  const { events } = start(server, { fork: { threadId: OWN, lastTurnId: HELLO_TURN } });
  await until(() => events.length);
  expect(events[0]).toMatchObject({ type: "error", source: "spawn", code: "-32600" });
});

test("a Claude snapshot isn't a Codex fork point", () => {
  expect(() => start(new Server(), { fork: { snapshotId: "s" } })).toThrow(
    /Codex forks from a thread/,
  );
});

test("an ACP session isn't a Codex fork point", () => {
  expect(() => start(new Server(), { fork: { sessionId: "s", messageId: "m" } })).toThrow(
    /Codex forks from a thread/,
  );
});

test("a resume of a thread with no rollout is an unrecoverable resume error; sends are refused", async () => {
  const server = new Server({
    "thread/resume": (p) => ({
      error: { code: -32600, message: `no rollout found for thread id ${p.threadId}` },
    }),
  });
  const { p, events } = start(server, { resumeSessionId: OWN });
  const send = p.send([human("m1", "hi")]);
  await expect(send).rejects.toBeInstanceOf(ProcessNotRunningError);
  await until(() => events.length);
  const [error] = events;
  expect(error).toEqual({
    type: "error",
    source: "resume",
    code: "-32600",
    message: `no rollout found for thread id ${OWN}`,
  });
  expect(error?.type === "error" && isCodexResumeUnrecoverable(error)).toBe(true);
  expect(
    isCodexResumeUnrecoverable({ type: "error", source: "resume", message: "timed out" }),
  ).toBe(false);
  expect(server.requested("turn/start")).toEqual([]);
});

test("send with no active turn is a turn/start; with one, a turn/steer; each is accepted at its userMessage", async () => {
  const server = new Server();
  server.turnIds = [SUB_TURN];
  const { p, events } = start(server);
  const first = human("m1", "Run the shell command `sleep 25`, then reply 'slept'.");
  await p.send([first]);
  const [turnStart] = server.requested("turn/start");
  const firstId = String(turnStart?.params.clientUserMessageId);
  expect(firstId).toMatch(/^[0-9a-f-]{36}$/);
  expect(turnStart?.params).toEqual({
    threadId: OWN,
    input: [{ type: "text", text: renderEnvelopes([first]), text_elements: [] }],
    clientUserMessageId: firstId,
  });
  server.emit(
    ...lines("main", [177, 178]),
    ...lines("main", [203, 219], { edit: { 203: withClient(firstId) } }),
  );
  await until(() => types(events).includes("input_accepted"));
  expect(types(events).filter((t) => t === "input_accepted")).toHaveLength(1);

  const second = human("m2", "Also add the word 'steered' to your final reply.");
  await p.send([second]);
  expect(server.requested("turn/start")).toHaveLength(1);
  const [steer] = server.requested("turn/steer");
  const secondId = String(steer?.params.clientUserMessageId);
  expect(secondId).not.toBe(firstId);
  expect(steer?.params).toEqual({
    threadId: OWN,
    input: [{ type: "text", text: renderEnvelopes([second]), text_elements: [] }],
    expectedTurnId: SUB_TURN,
    clientUserMessageId: secondId,
  });
  const before = events.length;
  server.emit(...lines("main", [222, 226], { edit: { 223: withClient(secondId) } }));
  await until(() => events.length > before);
  await new Promise((r) => setTimeout(r, 20));
  expect(types(events).filter((t) => t === "input_accepted")).toHaveLength(2);
});

test("a userMessage that echoes no clientId is matched to its input by text", async () => {
  const server = new Server();
  const { p, events } = start(server);
  const msg = human("m1", "hi");
  await p.send([msg]);
  const asSent = (l: string) =>
    l.replace(
      '"text":"Reply with exactly: hello"',
      `"text":${JSON.stringify(renderEnvelopes([msg]))}`,
    );
  server.emit(...lines("main", [40, 51], { edit: { 43: asSent, 44: asSent } }));
  await until(() => types(events).includes("turn_end"));
  expect(types(events).filter((t) => t === "input_accepted")).toHaveLength(1);
});

test("a userMessage that echoes an unknown clientId is still matched to its input by text", async () => {
  const server = new Server();
  const { p, events } = start(server);
  const msg = human("m1", "hi");
  await p.send([msg]);
  const asSent = (l: string) =>
    withClient("not-ours")(
      l.replace(
        '"text":"Reply with exactly: hello"',
        `"text":${JSON.stringify(renderEnvelopes([msg]))}`,
      ),
    );
  server.emit(...lines("main", [40, 51], { edit: { 43: asSent, 44: asSent } }));
  await until(() => types(events).includes("turn_end"));
  expect(types(events).filter((t) => t === "input_accepted")).toHaveLength(1);
});

test("a failed thread/compact/start leaves no manual flag: Codex's own compaction is automatic", async () => {
  const server = new Server({
    "thread/compact/start": () => ({ error: { code: -32600, message: "no" } }),
  });
  const { p, events } = start(server, { resumeSessionId: OWN });
  await until(() => events.length);
  await expect(p.control("compact")).rejects.toThrow();
  server.emit(
    ...lines("synthetic/compact", [1, 8], {
      sub: { [SYNTH_THREAD]: OWN, [SYNTH_TURN]: COMPACT_TURN },
    }),
  );
  await until(() => types(events).includes("compacted"));
  expect(events.find((e) => e.type === "compacted")).toMatchObject({ trigger: "auto" });
});

// Review focus: a message that arrives while compaction runs is held, not dropped.
test("a steer refused with activeTurnNotSteerable holds the input; it starts a turn when the compaction ends", async () => {
  // Only the compaction's turn refuses a steer; a normal turn takes one.
  const server = new Server({
    "turn/steer": (p) =>
      p.expectedTurnId === COMPACT_TURN
        ? {
            error: {
              code: -32600,
              message: "the active turn cannot be steered",
              data: { codexErrorInfo: { activeTurnNotSteerable: { turnKind: "compact" } } },
            },
          }
        : { result: { turnId: p.expectedTurnId } },
  });
  const { p, events } = start(server, { resumeSessionId: OWN });
  await until(() => events.length);

  await p.control("compact");
  expect(server.requested("thread/compact/start")[0]?.params).toEqual({ threadId: OWN });
  const compact = { sub: { [SYNTH_THREAD]: OWN, [SYNTH_TURN]: COMPACT_TURN } };
  server.emit(...lines("synthetic/compact", [1, 2], compact));
  await until(() => types(events).includes("turn_started"));

  const held = human("m1", "Are you there?");
  const later = human("m2", "And this one?");
  await p.send([held]); // resolves: the input is held, not lost
  await p.send([later]); // queued behind it
  const [steer] = server.requested("turn/steer");
  expect(steer?.params.expectedTurnId).toBe(COMPACT_TURN);
  const heldId = String(steer?.params.clientUserMessageId);
  await new Promise((r) => setTimeout(r, 20));
  expect(server.requested("turn/start")).toEqual([]);
  expect(server.requested("turn/steer")).toHaveLength(1);
  expect(types(events)).not.toContain("input_accepted");

  server.emit(...lines("synthetic/compact", [3, 8], compact));
  await until(() => server.requested("turn/start").length);
  const [turnStart] = server.requested("turn/start");
  expect(turnStart?.params).toEqual({
    threadId: OWN,
    input: [{ type: "text", text: renderEnvelopes([held]), text_elements: [] }],
    clientUserMessageId: heldId,
  });
  // The compaction's turn ended before the held input started its own.
  const compactEnd = types(events).indexOf("turn_end");
  expect(compactEnd).toBeGreaterThan(-1);
  expect(types(events)).toContain("compacted");
  expect(types(events)).not.toContain("input_accepted");

  // The queued input waits for the new turn's id, then steers into it.
  server.emit(...lines("main", [40, 44], { edit: { 43: withClient(heldId) } }));
  await until(() => types(events).includes("input_accepted"));
  expect(types(events).indexOf("input_accepted")).toBeGreaterThan(compactEnd);
  await until(() => server.requested("turn/steer").length === 2);
  const second = server.requested("turn/steer")[1];
  expect(second?.params.expectedTurnId).toBe(HELLO_TURN);
  expect(second?.params.input).toEqual([
    { type: "text", text: renderEnvelopes([later]), text_elements: [] },
  ]);
  expect(server.requested("turn/start")).toHaveLength(1);
});

test("a steer refused after its turn already ended starts a turn at once", async () => {
  let server!: Server;
  server = new Server({
    "turn/steer": () => {
      // The turn ends on the wire before the refusal is read.
      server.emit(...lines("main", [49, 51]));
      return {
        error: {
          code: -32600,
          message: "turn kind compact is not steerable",
          data: { codexErrorInfo: { activeTurnNotSteerable: { turnKind: "compact" } } },
        },
      };
    },
  });
  server.turnIds = [HELLO_TURN, "01a22d77-0000-7000-8000-0000000000b3"];
  const { p, events } = start(server);
  await p.send([human("m1", "one")]);
  server.emit(...lines("main", [40, 42]));
  await until(() => types(events).includes("turn_started"));
  await p.send([human("m2", "two")]);
  await until(() => server.requested("turn/start").length === 2);
  expect(server.requested("turn/start")[1]?.params.input).toEqual([
    { type: "text", text: renderEnvelopes([human("m2", "two")]), text_elements: [] },
  ]);
});

test("Codex refuses stop_task", async () => {
  const server = new Server();
  const { p } = start(server);
  await expect(p.control("stop_task", "t1")).rejects.toThrow("stop_task is not supported by Codex");
});

test("interrupt is turn/interrupt on the active turn; compact is thread/compact/start", async () => {
  const server = new Server();
  server.turnIds = [SUB_TURN];
  const { p, events } = start(server);
  await p.control("interrupt"); // no active turn: nothing to interrupt
  expect(server.requested("turn/interrupt")).toEqual([]);
  await p.send([human("m1", "sleep")]);
  server.emit(...lines("main", [177, 178]), ...lines("main", [203, 219]));
  await until(() => types(events).includes("turn_started"));
  await p.control("interrupt");
  expect(server.requested("turn/interrupt")[0]?.params).toEqual({
    threadId: OWN,
    turnId: SUB_TURN,
  });
  server.emit(...lines("main", [228, 231]));
  await until(() => types(events).includes("turn_end"));
  expect(events.find((e) => e.type === "turn_end")).toEqual({
    type: "turn_end",
    isError: true,
    terminalReason: "aborted",
  });
  await p.control("compact");
  expect(server.requested("thread/compact/start")[0]?.params).toEqual({ threadId: OWN });
  await expect(p.control("clear")).rejects.toThrow();
});

test("request_user_input is answered with the fixed text, plus a notice", async () => {
  const server = new Server();
  const { p, events } = start(server, { resumeSessionId: OWN });
  await until(() => events.length);
  await p.send([human("m1", "ask")]);
  server.emit(
    ...lines("synthetic/user-input", [1, 5], {
      sub: { [SYNTH_THREAD]: OWN, [SYNTH_TURN]: HELLO_TURN },
    }),
  );
  await until(() => server.answers.length);
  expect(server.answers[0]).toEqual({
    id: "synthetic-req-1",
    result: { answers: { q1: { answers: [ANSWER] } } },
  });
  await until(() => types(events).includes("notice"));
  expect(events.find((e) => e.type === "notice")).toMatchObject({
    type: "notice",
    harness: "codex",
    nativeType: "item/tool/requestUserInput",
    level: "info",
    text: "Codex asked a question. It was answered automatically: no one can answer here.",
  });
});

test("an approval request is declined, an unknown request refused, each with a notice", async () => {
  const server = new Server();
  const { events } = start(server, { resumeSessionId: OWN });
  await until(() => events.length);
  server.emit(
    JSON.stringify({
      id: 7,
      method: "item/commandExecution/requestApproval",
      params: { threadId: OWN, turnId: HELLO_TURN, itemId: "c1", command: "rm -rf /" },
    }),
    JSON.stringify({ id: "x8", method: "item/tool/call", params: { threadId: OWN } }),
  );
  await until(() => server.answers.length === 2);
  expect(server.answers).toEqual([
    { id: 7, result: { decision: "decline" } },
    { id: "x8", error: { code: -32601, message: "not supported by this host" } },
  ]);
  await until(() => types(events).filter((t) => t === "notice").length === 2);
  expect(
    events.filter((e) => e.type === "notice").map((e) => e.type === "notice" && e.text),
  ).toEqual([
    "Codex asked for approval and it was declined.",
    "Codex sent an event this view doesn't show · item/tool/call",
  ]);
});

test("stop closes stdin and emits exited{expected:true}", async () => {
  const server = new Server({}, { exitOnEndInput: 0 });
  const { p, events, drained } = start(server);
  const info = await p.stop({ graceMs: 1000 });
  await drained;
  expect(info).toEqual({ code: 0, signal: null });
  expect(server.t.endInputCalls).toBe(1);
  expect(server.t.terminateCalls).toBe(0);
  expect(events.at(-1)).toMatchObject({ type: "exited", code: 0, expected: true });
  await expect(p.send([human("m1", "late")])).rejects.toBeInstanceOf(ProcessNotRunningError);
});

test("stop sends SIGTERM after the grace when stdin close isn't enough", async () => {
  const server = new Server();
  const { p, events, drained } = start(server);
  const stopping = p.stop({ graceMs: 10, termWaitMs: 1000 });
  await until(() => server.t.terminateCalls === 1);
  server.t.exitWith(null, "SIGTERM");
  expect(await stopping).toEqual({ code: null, signal: "SIGTERM" });
  await drained;
  expect(events.at(-1)).toMatchObject({ type: "exited", signal: "SIGTERM", expected: true });
  expect(p.stop()).toBe(stopping);
});

test("a missing binary is a spawn error naming BROWNIE_CODEX_BIN, then exited", async () => {
  const server = new Server();
  const { p, events, drained } = start(server);
  server.t.exitWith(null, null, { code: "ENOENT", message: "spawn codex ENOENT" });
  await drained;
  expect(events).toEqual([
    {
      type: "error",
      source: "spawn",
      message: "Codex not found: set BROWNIE_CODEX_BIN or put codex on PATH",
    },
    expect.objectContaining({ type: "exited", expected: false }),
  ]);
  await expect(p.send([human("m1", "hi")])).rejects.toBeInstanceOf(ProcessNotRunningError);
});

test("commands() lists Brownie's compact only", async () => {
  const server = new Server();
  const { p } = start(server);
  const commands = await p.commands();
  expect(commands?.map((c) => c.name)).toEqual(["compact"]);
});

test("a non-JSON stdout line goes to a warn log only", async () => {
  const server = new Server();
  const { events, log } = start(server, { resumeSessionId: OWN });
  await until(() => events.length);
  server.emit("not json at all");
  await until(() => log.warns.some((w) => w[1] === "non-JSON stdout line"));
  expect(types(events)).toEqual(["session_started"]);
});

test("raw() sends the text as typed, without an envelope", async () => {
  const server = new Server();
  const { p } = start(server);
  await p.raw?.("just this");
  expect(server.requested("turn/start")[0]?.params.input).toEqual([
    { type: "text", text: "just this", text_elements: [] },
  ]);
});

test("RpcClient: requests get ids and their answers, errors reject as RpcError, a timeout rejects", async () => {
  const t = new FakeTransport();
  const rpc = new RpcClient(t);
  const ok = rpc.request("a", { x: 1 }, 1000);
  const bad = rpc.request("b", {}, 1000);
  const slow = rpc.request("c", {}, 10);
  await until(() => t.writes.length === 3);
  const [a, b] = t.writes.map((l) => JSON.parse(l));
  expect(a).toEqual({ id: a.id, method: "a", params: { x: 1 } });
  t.emitStdout(
    JSON.stringify({ id: b.id, error: { code: -32600, message: "nope", data: { k: 1 } } }),
  );
  t.emitStdout(JSON.stringify({ id: a.id, result: { fine: true } }));
  expect(await ok).toEqual({ fine: true });
  const err = await bad.catch((e) => e);
  expect(err).toBeInstanceOf(RpcError);
  expect(err).toMatchObject({ code: -32600, message: "nope", data: { k: 1 } });
  await expect(slow).rejects.toThrow(/timed out/);
  await rpc.notify("n", { y: 2 });
  expect(JSON.parse(t.writes[3] ?? "")).toEqual({ method: "n", params: { y: 2 } });
  const pending = rpc.request("d", {}, 1000);
  t.exitWith(0);
  rpc.close();
  await expect(pending).rejects.toBeInstanceOf(ProcessNotRunningError);
});

test("the real fake app-server over the local transport: a reply turn end to end", async () => {
  const fake = createFakeCodex({ scenario: "reply" });
  onTestFinished(fake.cleanup);
  const cwd = mkdtempSync(path.join(tmpdir(), "codex-agent-"));
  const p = createCodexDriver({ log: quiet() }).start(
    spec({ bin: fake.bin, cwd, env: { PATH: process.env.PATH ?? "" } }),
    { transport: localTransport },
  );
  const events: HarnessEvent[] = [];
  const done = (async () => {
    for await (const e of p.events) {
      events.push(e);
      if (e.type === "turn_end") return;
    }
  })();
  await p.send([human("m1", "Reply with exactly: hello")]);
  await done;
  expect(types(events)).toEqual([
    "session_started",
    "turn_started",
    "input_accepted",
    "assistant_text",
    "usage",
    "turn_end",
  ]);
  expect(p.harnessVersion).toBe("0.172.0");
  const start = fake.log().find((e) => e.kind === "start");
  expect(start?.kind === "start" && start.argv).toEqual([...CODEX_APP_SERVER_ARGS]);
  const info = await p.stop({ graceMs: 2000 });
  expect(info.code).toBe(0);
});

test("#425: the first turn/start waits for the thread's Brownie MCP server; later inputs don't ask again", async () => {
  const server = new Server({ "mcpServerStatus/list": () => undefined });
  server.turnIds = [SUB_TURN];
  const { p } = start(server);
  let sent = false;
  const first = p.send([human("m1", "hi")]).then(() => {
    sent = true;
  });
  await until(() => server.requested("mcpServerStatus/list").length === 1);
  const [ask] = server.requested("mcpServerStatus/list");
  // With the thread and the server's name, Codex answers once that connection is up (or failed).
  expect(ask?.params).toEqual({ threadId: OWN, serverName: "brownie", detail: "toolsAndAuthOnly" });
  await new Promise((r) => setTimeout(r, 20));
  expect(server.requested("turn/start")).toHaveLength(0);
  expect(sent).toBe(false);
  server.reply(ask as Request, {
    result: { data: [{ name: "brownie", runtimeStatus: "connected" }], nextCursor: null },
  });
  await first;
  expect(server.requested("turn/start")).toHaveLength(1);
  await p.send([human("m2", "more")]);
  expect(server.requested("mcpServerStatus/list")).toHaveLength(1);
});

test("#425: an exit during the wait rejects the first input at once", async () => {
  const server = new Server({ "mcpServerStatus/list": () => undefined });
  const { p } = start(server);
  const send = p.send([human("m1", "hi")]);
  await until(() => server.requested("mcpServerStatus/list").length === 1);
  server.t.exitWith(1);
  await expect(send).rejects.toBeInstanceOf(ProcessNotRunningError);
  expect(server.requested("turn/start")).toHaveLength(0);
});

test("#425: an app-server that refuses mcpServerStatus/list doesn't hold the first turn", async () => {
  const server = new Server({
    "mcpServerStatus/list": () => ({ error: { code: -32601, message: "Method not found" } }),
  });
  const { p } = start(server);
  await p.send([human("m1", "hi")]);
  expect(server.requested("turn/start")).toHaveLength(1);
});

test("#425: no answer within MCP_READY_TIMEOUT_MS: the first turn starts anyway and the wait is logged", async () => {
  vi.useFakeTimers();
  try {
    const server = new Server({ "mcpServerStatus/list": () => undefined });
    const { p, log } = start(server);
    let sent = false;
    void p.send([human("m1", "hi")]).then(() => {
      sent = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(server.requested("mcpServerStatus/list")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(MCP_READY_TIMEOUT_MS - 1);
    expect(server.requested("turn/start")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(server.requested("turn/start")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toBe(true);
    expect(log.warns.map((w) => w[1])).toContain(MCP_NOT_READY_MSG);
  } finally {
    vi.useRealTimers();
  }
});

test("#425: with the fake app-server, the first turn/start goes only after the Brownie server is ready", async () => {
  const fake = createFakeCodex({
    scenario: {
      onTurn: [{ emit: { fixture: "main", lines: [177, 178] } }],
      brownieMcp: { connectAfterMs: 400 },
    },
  });
  onTestFinished(fake.cleanup);
  const cwd = mkdtempSync(path.join(tmpdir(), "codex-agent-"));
  const p = createCodexDriver({ log: quiet() }).start(
    spec({ bin: fake.bin, cwd, env: { PATH: process.env.PATH ?? "" } }),
    { transport: localTransport },
  );
  await p.send([human("m1", "hi")]);
  const log = fake.log();
  const connected = log.findIndex((e) => e.kind === "mcp_connected");
  const turnStart = log.findIndex((e) => e.kind === "rpc" && e.method === "turn/start");
  expect(connected).toBeGreaterThan(-1);
  expect(turnStart).toBeGreaterThan(connected);
  await p.stop({ graceMs: 2000 });
});
