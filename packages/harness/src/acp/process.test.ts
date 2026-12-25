import type { HarnessEvent, HarnessHookPayload } from "@brownie/shared";
import { expect, onTestFinished, test, vi } from "vitest";
import {
  createFakeAcp,
  type FakeAcp,
  type FakeAcpLogEntry,
  type FakeAcpScenario,
} from "../../testing/index.ts";
import type { RpcError } from "../jsonrpc.ts";
import type { LiveEvent } from "../live.ts";
import type { DriverLog } from "../process-support.ts";
import { localTransport } from "../transport/local.ts";
import type { TransportFactory } from "../transport/types.ts";
import {
  type AgentRuntimeSpec,
  type BrownieMessage,
  type HarnessStartOptions,
  ProcessNotRunningError,
} from "../types.ts";
import { createAcpDriver } from "./driver.ts";
import { type AcpProfile, type AcpTracker, noTracker } from "./profile.ts";
import { testProfile } from "./test-profile.ts";

const human = (id: string, body: string): BrownieMessage => ({
  id,
  from: "@or",
  fromKind: "human",
  kind: "message",
  urgent: false,
  body,
  parts: [{ id, body, createdAt: "2026-12-24T10:00:00.000Z" }],
});

const spec = (bin: string, over: Partial<AgentRuntimeSpec> = {}): AgentRuntimeSpec => ({
  agentId: "a1",
  ref: "dev",
  cwd: "/tmp",
  env: { PATH: process.env.PATH ?? "" },
  bin,
  model: "test-model",
  harness: { id: "antigravity", permissionMode: "auto" },
  mounts: [],
  ...over,
});

const chunk = (text: string, messageId: string) => ({
  sessionUpdate: "agent_message_chunk",
  content: { type: "text", text },
  messageId,
});
const usageUpdate = (used: number, input = 10, output = 5) => ({
  sessionUpdate: "usage_update",
  used,
  size: 1000,
  _meta: { test: { usage: { input, output } } },
});
const thought = (text: string) => ({
  sessionUpdate: "agent_thought_chunk",
  content: { type: "text", text },
});
/** A plan update: its `plan_updated` event shows the updates before it were handled. */
const marker = { sessionUpdate: "plan", entries: [] };
const toolCall = (toolCallId: string) => ({
  sessionUpdate: "tool_call",
  toolCallId,
  name: "run",
  status: "in_progress",
  rawInput: { CommandLine: "sleep 5" },
});

type Captured = DriverLog & { calls: unknown[][] };
const capture = (): Captured => {
  const calls: unknown[][] = [];
  return {
    debug: (...a) => calls.push(a),
    warn: (...a) => calls.push(a),
    error: (...a) => calls.push(a),
    calls,
  };
};

function run(
  scenario: FakeAcpScenario,
  o: {
    profile?: AcpProfile;
    start?: Omit<HarnessStartOptions, "transport">;
    spec?: Partial<AgentRuntimeSpec>;
    transport?: TransportFactory;
  } = {},
) {
  const fake = createFakeAcp(scenario);
  onTestFinished(() => fake.cleanup());
  const log = capture();
  const p = createAcpDriver(o.profile ?? testProfile, { log }).start(spec(fake.bin, o.spec), {
    ...o.start,
    transport: o.transport ?? localTransport,
  });
  onTestFinished(async () => {
    await p.stop({ graceMs: 1000, termWaitMs: 1000 });
  });
  const events: HarnessEvent[] = [];
  const drained = (async () => {
    for await (const e of p.events) events.push(e);
  })();
  const live: LiveEvent[] = [];
  void (async () => {
    if (p.live) for await (const l of p.live) live.push(l);
  })();
  return { fake, p, events, live, log, drained };
}

const types = (events: HarnessEvent[]) => events.map((e) => e.type);
const until = (cond: () => unknown) =>
  vi.waitFor(() => expect(cond()).toBeTruthy(), { timeout: 5000, interval: 10 });
/** Lets the callbacks already queued run (a negative check after a synchronous call). */
const settle = () => new Promise((r) => setImmediate(r));
const count = (events: HarnessEvent[], type: HarnessEvent["type"]) =>
  events.filter((e) => e.type === type).length;
const rpcs = (fake: FakeAcp, method: string) =>
  fake
    .log()
    .filter(
      (e): e is Extract<FakeAcpLogEntry, { kind: "rpc" }> =>
        e.kind === "rpc" && e.method === method,
    );
const responses = (fake: FakeAcp) =>
  fake
    .log()
    .filter((e): e is Extract<FakeAcpLogEntry, { kind: "response" }> => e.kind === "response");

test("a turn: turn_started, assistant_text, usage, turn_end with cutId and context", async () => {
  const { fake, p, events } = run({
    onPrompt: [
      [
        { update: chunk("Hel", "step-1") },
        { update: chunk("lo", "step-1") },
        { update: usageUpdate(120) },
      ],
    ],
  });
  await p.send([human("m1", "hi")]);
  await until(() => events.some((e) => e.type === "turn_end"));
  expect(types(events)).toEqual([
    "session_started",
    "turn_started",
    "input_accepted",
    "assistant_text",
    "usage",
    "turn_end",
  ]);
  expect(events[0]).toEqual({
    type: "session_started",
    sessionId: "fake-session-1",
    model: "test-model",
    cwd: "/tmp",
    harness: "antigravity",
    harnessVersion: "0.0.1",
  });
  expect(events[3]).toEqual({
    type: "assistant_text",
    text: "Hello",
    itemKey: "fake-session-1:step-1",
  });
  expect(events[4]).toMatchObject({
    type: "usage",
    model: "test-model",
    inputTokens: 10,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 5,
    reasoningTokens: 0,
    costUsd: null,
  });
  expect(events[5]).toEqual({
    type: "turn_end",
    isError: false,
    terminalReason: "end_turn",
    cutId: "step-1",
    context: { tokens: 120, window: 1000 },
  });
  // The handshake, in order, with ACP's jsonrpc member and the session id on the prompt.
  const methods = fake
    .log()
    .filter((e) => e.kind === "rpc")
    .map((e) => (e.kind === "rpc" ? e.method : ""));
  expect(methods.slice(0, 2)).toEqual(["initialize", "session/new"]);
  expect(rpcs(fake, "initialize")[0]?.params).toEqual({
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { name: "brownie", version: "1" },
  });
  expect(rpcs(fake, "session/new")[0]?.params).toEqual({ cwd: "/tmp", mcpServers: [] });
  const prompt = rpcs(fake, "session/prompt")[0];
  expect(prompt?.jsonrpc).toBe("2.0");
  expect(prompt?.params).toEqual({
    sessionId: "fake-session-1",
    prompt: [
      {
        type: "text",
        text: '<brownie-message from="@or" from_kind="human" kind="message" urgent="false" id="m1">\nhi\n</brownie-message>',
      },
    ],
  });
});

test("config options are set after the session, in order", async () => {
  const profile: AcpProfile = {
    ...testProfile,
    configOptions: (s) => [
      ["model", s.model ?? ""],
      ["thought_level", "high"],
    ],
  };
  const { fake, events } = run({ onPrompt: [] }, { profile });
  await until(() => events.some((e) => e.type === "session_started"));
  expect(rpcs(fake, "session/set_config_option").map((r) => r.params)).toEqual([
    { sessionId: "fake-session-1", configId: "model", value: "test-model" },
    { sessionId: "fake-session-1", configId: "thought_level", value: "high" },
  ]);
});

test("a steer: two sends, one turn_started, one turn_end, after the second answer", async () => {
  const { fake, p, events } = run({
    onPrompt: [
      [
        { update: chunk("STARTED", "step-1") },
        { gate: "steered" },
        { update: chunk("\nSTEERED", "step-1") },
      ],
      [],
    ],
  });
  await p.send([human("m1", "start")]);
  await until(() => events.some((e) => e.type === "input_accepted"));
  await p.send([human("m2", "steer")]);
  // The first prompt was answered at once (taken over): the turn is still open.
  await until(
    () => responses(fake).length === 0 && fake.log().some((e) => e.kind === "prompt_answered"),
  );
  expect(count(events, "turn_end")).toBe(0);
  fake.open("steered");
  await until(() => events.some((e) => e.type === "turn_end"));
  expect(count(events, "turn_started")).toBe(1);
  expect(count(events, "turn_end")).toBe(1);
  expect(count(events, "input_accepted")).toBe(2);
  expect(types(events).slice(-2)).toEqual(["assistant_text", "turn_end"]);
  expect(events.find((e) => e.type === "assistant_text")).toMatchObject({
    text: "STARTED\nSTEERED",
  });
  expect(rpcs(fake, "session/prompt")).toHaveLength(2);
});

test("a taken-over prompt's usage is added to the turn's", async () => {
  const { fake, p, events } = run({
    onPrompt: [[{ update: chunk("STARTED", "step-1") }, { gate: "steered" }], []],
    results: [
      { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 10, thoughtTokens: 3 } },
      { stopReason: "end_turn", usage: { inputTokens: 40, outputTokens: 4 } },
    ],
  });
  await p.send([human("m1", "start")]);
  await until(() => events.some((e) => e.type === "input_accepted"));
  await p.send([human("m2", "steer")]);
  await until(() => fake.log().some((e) => e.kind === "prompt_answered"));
  fake.open("steered");
  await until(() => events.some((e) => e.type === "turn_end"));
  expect(count(events, "turn_end")).toBe(1);
  expect(events.filter((e) => e.type === "usage")).toEqual([
    expect.objectContaining({ inputTokens: 140, outputTokens: 14, reasoningTokens: 3 }),
  ]);
});

test("a pushed update starts a self-started turn and the next send closes it", async () => {
  const { p, events } = run({
    onPrompt: [[{ update: chunk("hi", "step-1") }], []],
    afterTurn: [{ sleep: 20 }, { update: chunk("PUSHED", "step-2") }],
  });
  await p.send([human("m1", "hi")]);
  await until(() => count(events, "turn_started") === 2);
  expect(types(events)).toEqual([
    "session_started",
    "turn_started",
    "input_accepted",
    "assistant_text",
    "turn_end",
    "turn_started",
  ]);
  await p.send([human("m2", "next")]);
  await until(() => count(events, "turn_end") === 3);
  expect(types(events).slice(5)).toEqual([
    "turn_started",
    "assistant_text",
    "turn_end",
    "turn_started",
    "input_accepted",
    "turn_end",
  ]);
  expect(events[6]).toMatchObject({ text: "PUSHED" });
  expect(events[7]).toMatchObject({ type: "turn_end", isError: false, cutId: "step-2" });
});

/** A tracker whose open task holds the prompt (a timer), and that reads the root's Stop as the agent's own. */
const holdingTracker = (): AcpTracker => ({
  onTool: () => [],
  onHook: (h) => ({
    events: [],
    ownStop: h.hookEventName === "Stop" && h.conversationId === h.rootConversationId,
  }),
  waitState: () => ({
    holds: true,
    event: { type: "waiting", reason: "sleep", durationMs: 20_000 },
  }),
  wakeOrigin: () => "background_task",
  onStop: () => [],
  parentOf: () => undefined,
});
/** A tracker with one open task: a stop ends it (`stopped`), and a wake-up reads as the task's. */
const stoppingTracker = (): AcpTracker => ({
  ...noTracker(),
  wakeOrigin: () => "background_task",
  onStop: () => [
    { type: "background_task_finished", taskId: "t1", outcome: "stopped", summary: "stopped" },
  ],
});
const stop = (conversationId = "root"): HarnessHookPayload => ({
  hookEventName: "Stop",
  conversationId,
  rootConversationId: "root",
  fullyIdle: true,
});

test("own Stop with a test tracker holding: turn_end, then waiting, and the prompt stays open; a later update starts a self turn", async () => {
  const { fake, p, events } = run(
    {
      onPrompt: [
        [
          { update: chunk("Waiting on the timer.", "step-1") },
          { update: toolCall("call_1") },
          { update: usageUpdate(200) },
          { update: marker },
          { gate: "woken" },
          { update: chunk("WOKE", "step-3") },
          { update: usageUpdate(260, 30, 9) },
        ],
      ],
    },
    { profile: { ...testProfile, createTracker: holdingTracker } },
  );
  await p.send([human("m1", "wait")]);
  await until(() => events.some((e) => e.type === "plan_updated"));
  // A child's Stop is not the agent's own.
  p.hook?.(stop("child-1"));
  await settle();
  expect(count(events, "turn_end")).toBe(0);
  p.hook?.(stop());
  await until(() => events.some((e) => e.type === "waiting"));
  expect(types(events).slice(-3)).toEqual(["usage", "turn_end", "waiting"]);
  expect(events.at(-2)).toEqual({
    type: "turn_end",
    isError: false,
    cutId: "step-1",
    context: { tokens: 200, window: 1000 },
  });
  expect(events.at(-1)).toEqual({ type: "waiting", reason: "sleep", durationMs: 20_000 });
  // The prompt is still open: nothing answered it.
  expect(fake.log().some((e) => e.kind === "prompt_answered")).toBe(false);
  fake.open("woken");
  await until(() => count(events, "turn_end") === 2);
  const after = events.slice(events.findIndex((e) => e.type === "waiting") + 1);
  expect(types(after)).toEqual(["turn_started", "assistant_text", "usage", "turn_end"]);
  expect(after[2]).toMatchObject({ type: "usage", inputTokens: 20, outputTokens: 4 });
  expect(after[3]).toMatchObject({
    type: "turn_end",
    isError: false,
    originKind: "background_task",
    cutId: "step-3",
  });
});

test("a Waiting prompt taken over counts only its usage after the Stop, in the next turn", async () => {
  const { fake, p, events } = run(
    {
      onPrompt: [
        [
          { update: chunk("Waiting on the timer.", "step-1") },
          { update: usageUpdate(200, 10, 5) },
          { update: marker },
          { gate: "next" },
        ],
        [],
      ],
      results: [
        { stopReason: "end_turn", usage: { inputTokens: 30, outputTokens: 9 } },
        { stopReason: "end_turn", usage: { inputTokens: 7, outputTokens: 2 } },
      ],
    },
    { profile: { ...testProfile, createTracker: holdingTracker } },
  );
  await p.send([human("m1", "wait")]);
  await until(() => events.some((e) => e.type === "plan_updated"));
  p.hook?.(stop());
  await until(() => events.some((e) => e.type === "waiting"));
  await p.send([human("m2", "next")]);
  await until(() => fake.log().some((e) => e.kind === "prompt_answered"));
  fake.open("next");
  await until(() => count(events, "turn_end") === 2);
  const usages = events.filter((e) => e.type === "usage");
  expect(usages).toEqual([
    expect.objectContaining({ inputTokens: 10, outputTokens: 5 }),
    // (30 - 10) + 7 and (9 - 5) + 2: what the Stop reported is not counted again.
    expect.objectContaining({ inputTokens: 27, outputTokens: 6 }),
  ]);
});

test("a hook's live progress from the tracker goes to the live stream", async () => {
  const progress = {
    type: "subagent_progress",
    callId: "call_i/child-1",
    description: "tester",
    subagentType: "",
    toolUses: 1,
    durationMs: 10,
  } as const;
  const { p, events, live } = run(
    { onPrompt: [[{ update: chunk("hi", "step-1") }, { update: marker }, { hang: true }]] },
    {
      profile: {
        ...testProfile,
        createTracker: () => ({
          ...noTracker(),
          onHook: () => ({ events: [], live: [progress], ownStop: false }),
        }),
      },
    },
  );
  await p.send([human("m1", "hi")]);
  await until(() => events.some((e) => e.type === "plan_updated"));
  p.hook?.(stop("child-1"));
  await until(() => live.some((l) => l.type === "subagent_progress"));
  expect(live.find((l) => l.type === "subagent_progress")).toMatchObject(progress);
});

test("interrupt during a self-started turn with no prompt open ends it here", async () => {
  const { fake, p, events } = run(
    {
      onPrompt: [[{ update: chunk("hi", "step-1") }]],
      afterTurn: [{ update: chunk("PUSHED", "step-2") }, { hang: true }],
    },
    { profile: { ...testProfile, createTracker: stoppingTracker } },
  );
  await p.send([human("m1", "hi")]);
  await until(() => count(events, "turn_started") === 2);
  await p.control("interrupt");
  await until(() => count(events, "turn_end") === 2);
  expect(types(events).slice(-3)).toEqual([
    "background_task_finished",
    "assistant_text",
    "turn_end",
  ]);
  expect(events.at(-1)).toEqual({
    type: "turn_end",
    isError: true,
    terminalReason: "aborted",
    originKind: "background_task",
    cutId: "step-2",
  });
  await until(() => rpcs(fake, "session/cancel").length === 1);
  await settle();
  expect(count(events, "turn_end")).toBe(2);
});

test("a throw while handling a prompt's answer still closes the turn", async () => {
  let throws = 1;
  const profile: AcpProfile = {
    ...testProfile,
    classifyFinal: () => {
      if (throws-- > 0) throw new Error("classify broke");
      return undefined;
    },
  };
  const { p, events, log } = run(
    { onPrompt: [[{ update: chunk("one", "step-1") }], [{ update: chunk("two", "step-2") }]] },
    { profile },
  );
  await p.send([human("m1", "hi")]);
  await until(() => count(events, "turn_end") === 1);
  expect(events.at(-1)).toMatchObject({ type: "turn_end", isError: true, terminalReason: "error" });
  expect(log.calls).toContainEqual([
    expect.objectContaining({ err: new Error("classify broke") }),
    "could not handle a session/prompt answer",
  ]);
  await p.send([human("m2", "again")]);
  await until(() => count(events, "turn_end") === 2);
  expect(count(events, "turn_started")).toBe(2);
  expect(events.at(-1)).toMatchObject({ type: "turn_end", isError: false, cutId: "step-2" });
});

test("a failed write rejects the send with ProcessNotRunningError and reports no error", async () => {
  const epipeOnPrompt: TransportFactory = (s, args) => {
    const t = localTransport(s, args);
    return {
      get pid() {
        return t.pid;
      },
      write: (line) =>
        line.includes('"session/prompt"')
          ? Promise.reject(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }))
          : t.write(line),
      endInput: () => t.endInput(),
      stdout: t.stdout,
      stderr: t.stderr,
      exit: t.exit,
      terminate: () => t.terminate(),
      forceKill: () => t.forceKill(),
    };
  };
  const { p, events } = run({ onPrompt: [] }, { transport: epipeOnPrompt });
  await expect(p.send([human("m1", "hi")])).rejects.toBeInstanceOf(ProcessNotRunningError);
  await settle();
  expect(count(events, "error")).toBe(0);
  expect(count(events, "turn_end")).toBe(0);
});

test("live thinking still on when the turn ends stops with it", async () => {
  const { p, events, live } = run({ onPrompt: [[{ update: thought("hmm") }]] });
  await p.send([human("m1", "hi")]);
  await until(() => events.some((e) => e.type === "turn_end"));
  await until(() => live.some((l) => l.type === "thinking_stop"));
  expect(live.map((l) => l.type)).toEqual(["thinking_start", "thinking_stop"]);
});

test("interrupt sends session/cancel and the turn ends cancelled", async () => {
  const { fake, p, events } = run({ onPrompt: [[{ update: toolCall("call_1") }, { hang: true }]] });
  await p.send([human("m1", "go")]);
  await until(() => events.some((e) => e.type === "tool_call"));
  await p.control("interrupt");
  await until(() => events.some((e) => e.type === "turn_end"));
  expect(rpcs(fake, "session/cancel")[0]?.params).toEqual({ sessionId: "fake-session-1" });
  expect(events.at(-1)).toMatchObject({
    type: "turn_end",
    isError: true,
    terminalReason: "aborted",
  });
  await expect(p.control("stop_task")).rejects.toThrow();
  await expect(p.control("clear")).rejects.toThrow();
});

const permission = (options: { optionId: string; kind: string }[]) => ({
  request: {
    method: "session/request_permission",
    params: {
      sessionId: "$SESSION",
      toolCall: { toolCallId: "call_1" },
      options: options.map((o) => ({ ...o, name: o.kind })),
    },
  },
});

test("a permission request is answered allow_once", async () => {
  const { fake, p, events } = run({
    onPrompt: [
      [
        permission([
          { optionId: "always", kind: "allow_always" },
          { optionId: "once", kind: "allow_once" },
          { optionId: "no", kind: "reject_once" },
        ]),
      ],
    ],
  });
  await p.send([human("m1", "go")]);
  await until(() => events.some((e) => e.type === "turn_end"));
  expect(responses(fake)[0]?.result).toEqual({
    outcome: { outcome: "selected", optionId: "once" },
  });
  expect(responses(fake)[0]?.jsonrpc).toBe("2.0");
});

test("a request with no allow_once is answered cancelled", async () => {
  const { fake, p, events } = run({
    onPrompt: [
      [
        permission([
          { optionId: "always", kind: "allow_always" },
          { optionId: "no", kind: "reject_once" },
        ]),
        { request: { method: "session/elicitation", params: { sessionId: "$SESSION" } } },
        { request: { method: "fs/read_text_file", params: { sessionId: "$SESSION", path: "/x" } } },
      ],
    ],
  });
  await p.send([human("m1", "go")]);
  await until(() => events.some((e) => e.type === "turn_end"));
  const [perm, elicit, fs] = responses(fake);
  expect(perm?.result).toEqual({ outcome: { outcome: "cancelled" } });
  expect(elicit?.result).toEqual({ outcome: { outcome: "cancelled" } });
  expect(fs?.error).toMatchObject({ code: -32601 });
});

const mcpServers = [
  {
    type: "http" as const,
    name: "brownie",
    url: "http://127.0.0.1:1/mcp",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal ${VAR} placeholder, as a profile writes it
    headers: [{ name: "Authorization", value: "Bearer ${MCP_TOKEN}" }],
  },
  {
    name: "tools",
    command: "tools-mcp",
    args: ["--stdio"],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal ${VAR} placeholder, as a profile writes it
    env: [{ name: "API_KEY", value: "${MCP_TOKEN}-x" }],
  },
];

test("resume sends session/resume with mcpServers and the profile's meta", async () => {
  const profile: AcpProfile = { ...testProfile, sessionMeta: () => ({ test: { append: "x" } }) };
  const { fake, events } = run(
    { onPrompt: [] },
    {
      profile,
      start: { resumeSessionId: "old-session" },
      spec: {
        sessionMcpServers: mcpServers.slice(1),
        env: { PATH: process.env.PATH ?? "", MCP_TOKEN: "t" },
      },
    },
  );
  await until(() => events.some((e) => e.type === "session_started"));
  expect(rpcs(fake, "session/new")).toHaveLength(0);
  expect(rpcs(fake, "session/resume")[0]?.params).toEqual({
    sessionId: "old-session",
    cwd: "/tmp",
    mcpServers: [
      {
        name: "tools",
        command: "tools-mcp",
        args: ["--stdio"],
        env: [{ name: "API_KEY", value: "t-x" }],
      },
    ],
    _meta: { test: { append: "x" } },
  });
  expect(events[0]).toMatchObject({ type: "session_started", sessionId: "old-session" });
});

test("fork sends session/fork with forkMeta(messageId)", async () => {
  const { fake, events } = run(
    { onPrompt: [] },
    { start: { fork: { sessionId: "source-session", messageId: "step-3" } } },
  );
  await until(() => events.some((e) => e.type === "session_started"));
  expect(rpcs(fake, "session/fork")[0]?.params).toEqual({
    sessionId: "source-session",
    cwd: "/tmp",
    mcpServers: [],
    _meta: { forkAfter: "step-3" },
  });
  expect(events[0]).toMatchObject({ type: "session_started", sessionId: "fake-fork-1" });
  expect(() =>
    createAcpDriver(testProfile, { log: capture() }).start(spec("/nonexistent"), {
      transport: localTransport,
      fork: { threadId: "t", lastTurnId: "u" },
    }),
  ).toThrow("Test agent forks from a session, not");
});

test("a -32000 on session/new is the profile's error", async () => {
  const profile: AcpProfile = {
    ...testProfile,
    classifyRpcError: (err, during) => ({
      type: "error",
      source: "spawn",
      message: `${during}: ${err.message}`,
      code: String(err.code),
      fix: "credential",
    }),
  };
  const { p, events } = run(
    { newSession: { error: { code: -32000, message: "Authentication required" } }, onPrompt: [] },
    { profile },
  );
  await until(() => events.some((e) => e.type === "error"));
  expect(events.find((e) => e.type === "error")).toEqual({
    type: "error",
    source: "spawn",
    message: "new: Authentication required",
    code: "-32000",
    fix: "credential",
  });
  expect(count(events, "session_started")).toBe(0);
  await expect(p.send([human("m1", "hi")])).rejects.toBeInstanceOf(ProcessNotRunningError);
});

test("a resume error with retryResume is retried once, then classified", async () => {
  const profile: AcpProfile = {
    ...testProfile,
    retryResume: (err: RpcError) => err.code === -32603,
  };
  const failing = { error: { code: -32603, message: "Failed to read session" } };
  // Once: the retry succeeds.
  const once = run(
    { resume: { ...failing, errorTimes: 1 }, onPrompt: [] },
    { profile, start: { resumeSessionId: "s1" } },
  );
  await until(() => once.events.some((e) => e.type === "session_started"));
  expect(rpcs(once.fake, "session/resume")).toHaveLength(2);
  expect(count(once.events, "error")).toBe(0);
  // Always: one retry, then the profile's error.
  const always = run(
    { resume: failing, onPrompt: [] },
    { profile, start: { resumeSessionId: "s1" } },
  );
  await until(() => always.events.some((e) => e.type === "error"));
  expect(rpcs(always.fake, "session/resume")).toHaveLength(2);
  expect(always.events.filter((e) => e.type === "error")).toEqual([
    { type: "error", source: "resume", message: "Failed to read session" },
  ]);
  // A -32002 is not retried.
  const notFound = run(
    { resume: { error: { code: -32002, message: "Session not found" } }, onPrompt: [] },
    { profile, start: { resumeSessionId: "s1" } },
  );
  await until(() => notFound.events.some((e) => e.type === "error"));
  expect(rpcs(notFound.fake, "session/resume")).toHaveLength(1);
});

test("exit mid-prompt rejects pending sends and ends with exited", async () => {
  const { p, events, drained } = run({
    onPrompt: [
      [{ update: chunk("partial", "step-1") }, { update: toolCall("call_1") }, { exit: 3 }],
    ],
  });
  await p.send([human("m1", "go")]);
  await drained;
  expect(events.at(-1)).toMatchObject({ type: "exited", code: 3, expected: false });
  expect(count(events, "turn_end")).toBe(0);
  await expect(p.send([human("m2", "again")])).rejects.toBeInstanceOf(ProcessNotRunningError);
  await expect(p.control("interrupt")).rejects.toBeInstanceOf(ProcessNotRunningError);

  // A send still waiting on the handshake rejects when the process dies there; the tracker's stop comes before exited.
  const early = run(
    { newSession: { exit: 2 }, onPrompt: [] },
    { profile: { ...testProfile, createTracker: stoppingTracker } },
  );
  const pending = early.p.send([human("m1", "hi")]);
  await expect(pending).rejects.toBeInstanceOf(ProcessNotRunningError);
  await early.drained;
  expect(types(early.events)).toEqual(["background_task_finished", "exited"]);
  expect(early.events.at(-1)).toMatchObject({ type: "exited", code: 2 });
});

// biome-ignore lint/suspicious/noTemplateCurlyInString: a literal ${VAR} placeholder, as a profile writes it
test("${VAR} in an MCP header or env value is expanded from env and never logged", async () => {
  const secret = "s3cr3t-token-value";
  const { fake, p, events, log } = run(
    { onPrompt: [[{ update: chunk("ok", "step-1") }]] },
    {
      spec: {
        env: { PATH: process.env.PATH ?? "", MCP_TOKEN: secret },
        sessionMcpServers: mcpServers,
      },
    },
  );
  await p.send([human("m1", "hi")]);
  await until(() => events.some((e) => e.type === "turn_end"));
  expect(rpcs(fake, "session/new")[0]?.params).toEqual({
    cwd: "/tmp",
    mcpServers: [
      {
        type: "http",
        name: "brownie",
        url: "http://127.0.0.1:1/mcp",
        headers: [{ name: "Authorization", value: `Bearer ${secret}` }],
      },
      {
        name: "tools",
        command: "tools-mcp",
        args: ["--stdio"],
        env: [{ name: "API_KEY", value: `${secret}-x` }],
      },
    ],
  });
  expect(log.calls.length).toBeGreaterThan(0);
  expect(JSON.stringify(log.calls)).not.toContain(secret);
});

// biome-ignore lint/suspicious/noTemplateCurlyInString: a literal ${VAR} placeholder, as a profile writes it
test("an unset ${VAR} becomes empty and logs a warning with its name", async () => {
  const { fake, events, log } = run(
    { onPrompt: [] },
    { spec: { env: { PATH: process.env.PATH ?? "" }, sessionMcpServers: mcpServers.slice(1) } },
  );
  await until(() => events.some((e) => e.type === "session_started"));
  expect(rpcs(fake, "session/new")[0]?.params).toMatchObject({
    mcpServers: [{ env: [{ name: "API_KEY", value: "-x" }] }],
  });
  expect(log.calls).toContainEqual([
    expect.objectContaining({ variable: "MCP_TOKEN" }),
    expect.stringContaining("unset"),
  ]);
});

test("commands() resolves with available_commands_update", async () => {
  const { p } = run({
    newSession: {
      updates: [
        {
          sessionUpdate: "available_commands_update",
          availableCommands: [{ name: "compact", description: "Compact the conversation" }],
        },
      ],
    },
    onPrompt: [],
  });
  await expect(p.commands?.()).resolves.toEqual([
    { name: "compact", description: "Compact the conversation", argumentHint: "" },
  ]);
});

test("compact sends /compact and emits compacted with the sizes around it", async () => {
  const { fake, p, events } = run({
    onPrompt: [[{ update: usageUpdate(500) }], [{ update: usageUpdate(80) }]],
  });
  await p.send([human("m1", "hi")]);
  await until(() => count(events, "turn_end") === 1);
  await p.control("compact");
  await until(() => count(events, "turn_end") === 2);
  expect(
    (rpcs(fake, "session/prompt")[1]?.params as { prompt?: unknown } | undefined)?.prompt,
  ).toEqual([{ type: "text", text: "/compact" }]);
  expect(events.find((e) => e.type === "compacted")).toEqual({
    type: "compacted",
    trigger: "manual",
    preTokens: 500,
    postTokens: 80,
  });
  expect(events.at(-1)).toMatchObject({ type: "turn_end", command: "compact" });
});

test("compact whose context didn't shrink emits compacted without figures", async () => {
  const { p, events } = run({
    onPrompt: [[{ update: usageUpdate(500) }], [{ update: usageUpdate(500) }]],
  });
  await p.send([human("m1", "hi")]);
  await until(() => count(events, "turn_end") === 1);
  await p.control("compact");
  await until(() => count(events, "turn_end") === 2);
  expect(events.find((e) => e.type === "compacted")).toEqual({
    type: "compacted",
    trigger: "manual",
  });
});

test("stop sends session/close, then ends the process", async () => {
  const { fake, p, events, drained } = run({ onPrompt: [] });
  await until(() => events.some((e) => e.type === "session_started"));
  const info = await p.stop({ graceMs: 2000 });
  await drained;
  expect(rpcs(fake, "session/close")[0]?.params).toEqual({ sessionId: "fake-session-1" });
  expect(info.code).toBe(0);
  expect(events.at(-1)).toMatchObject({ type: "exited", expected: true });
});
