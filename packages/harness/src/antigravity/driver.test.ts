import { readFileSync } from "node:fs";
import type { HarnessEvent, HarnessHookPayload } from "@brownie/shared";
import { expect, onTestFinished, test, vi } from "vitest";
import {
  createFakeAgy,
  type FakeAgy,
  type FakeAgyLogEntry,
  type FakeAgyScenario,
} from "../../testing/index.ts";
import type { DriverLog } from "../process-support.ts";
import { localTransport } from "../transport/local.ts";
import type {
  AgentRuntimeSpec,
  BrownieMessage,
  HarnessProcess,
  HarnessStartOptions,
} from "../types.ts";
import { createAgyDriver } from "./index.ts";

/**
 * Spec §13: `createAgyDriver` over `localTransport` against the fake `agy acp` and its scenarios. The fake POSTs its
 * hooks to its `hookSink`, which hands them to `proc.hook` as the server's hook route would.
 */

const TOKEN = "fake-agent-token";
/** The probe's session (a fresh UUID in the fixtures): the fake's first `session/new`. */
const SESSION = "2a6b74a8-2827-4424-b0d2-26b3801fa444";
const FORK = "9ffc2e05-b758-44b7-8196-3ea58075a73b";
const CHILD = "9a39500b-56e3-4ed4-98fd-cd1cddd21b6c";
const INVOKE = "call_3271272202919360170";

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
  env: {
    PATH: process.env.PATH ?? "",
    BROWNIE_AGY_HOME: "/tmp/agy-home-dev",
    BROWNIE_AGENT_TOKEN: TOKEN,
  },
  bin,
  model: "gemini-helium",
  effort: "low",
  harness: { id: "antigravity", permissionMode: "auto" },
  mounts: [],
  ...over,
});

const silent: DriverLog = { debug: () => {}, warn: () => {}, error: () => {} };

async function run(
  scenario: string | FakeAgyScenario,
  o: { start?: Omit<HarnessStartOptions, "transport">; spec?: Partial<AgentRuntimeSpec> } = {},
) {
  let proc: HarnessProcess | undefined;
  const fake = await createFakeAgy(scenario, { hookSink: (payload) => proc?.hook?.(payload) });
  onTestFinished(() => fake.cleanup());
  const s = spec(fake.bin, o.spec);
  const p = createAgyDriver({ log: silent }).start(s, {
    ...o.start,
    transport: localTransport,
  });
  proc = p;
  onTestFinished(async () => {
    await p.stop({ graceMs: 1000, termWaitMs: 1000 });
  });
  const events: HarnessEvent[] = [];
  const drained = (async () => {
    for await (const e of p.events) events.push(e);
  })();
  return { fake, p, events, drained, auth: fake.hookAuth };
}

const types = (events: HarnessEvent[]) => events.map((e) => e.type);
const until = (cond: () => unknown) =>
  vi.waitFor(() => expect(cond()).toBeTruthy(), { timeout: 8000, interval: 10 });
const count = (events: HarnessEvent[], type: HarnessEvent["type"]) =>
  events.filter((e) => e.type === type).length;
const ofType = <T extends HarnessEvent["type"]>(events: HarnessEvent[], type: T) =>
  events.filter((e): e is Extract<HarnessEvent, { type: T }> => e.type === type);
const rpcs = (fake: FakeAgy, method: string) =>
  fake
    .log()
    .filter(
      (e): e is Extract<FakeAgyLogEntry, { kind: "rpc" }> =>
        e.kind === "rpc" && e.method === method,
    );
const responses = (fake: FakeAgy) =>
  fake
    .log()
    .filter((e): e is Extract<FakeAgyLogEntry, { kind: "response" }> => e.kind === "response");
/** The events after the `n`-th (0-based) of this type. */
const after = (events: HarnessEvent[], type: HarnessEvent["type"], n = 0) => {
  let seen = -1;
  const at = events.findIndex((e) => e.type === type && ++seen === n);
  return at === -1 ? [] : events.slice(at + 1);
};

test("the fake refuses to start without --gemini-dir (exit 2)", async () => {
  const fake = await createFakeAgy("reply");
  onTestFinished(() => fake.cleanup());
  const p = localTransport(spec(fake.bin), ["acp"]);
  const exit = await p.exit;
  expect(exit.code).toBe(2);
});

test("reply: session_started, a turn with text, usage without cost, turn_end with cutId and context", async () => {
  const { fake, p, events, auth } = await run("reply");
  await p.send([human("m1", "Reply with exactly: hi")]);
  await until(() => count(events, "turn_end") === 1);
  expect(events[0]).toMatchObject({
    type: "session_started",
    sessionId: SESSION,
    harness: "antigravity",
    harnessVersion: "1.6.4",
    model: "gemini-helium",
  });
  expect(types(events)).toEqual([
    "session_started",
    "turn_started",
    "input_accepted",
    "assistant_text",
    "usage",
    "turn_end",
  ]);
  expect(ofType(events, "assistant_text")[0]).toMatchObject({ text: "hi" });
  expect(ofType(events, "usage")[0]).toMatchObject({
    inputTokens: 11186,
    outputTokens: 12,
    reasoningTokens: 10,
    costUsd: null,
  });
  expect(ofType(events, "turn_end")[0]).toMatchObject({
    isError: false,
    cutId: "step-1",
    context: { tokens: 11198, window: 1048576 },
  });
  // The handshake as agy takes it: argv, model then thought level, the commands from available_commands_update.
  const start = fake.log()[0];
  expect(start).toMatchObject({
    kind: "start",
    argv: ["acp", "--disable-telemetry", "--gemini-dir", "/tmp/agy-home-dev"],
  });
  expect(
    rpcs(fake, "session/set_config_option").map((r) => (r.params as { configId: string }).configId),
  ).toEqual(["model", "thought_level"]);
  expect(rpcs(fake, "authenticate")).toEqual([]);
  expect((await p.commands?.())?.map((c) => c.name)).toContain("compact");
  // The root's Stop hook reached the process with the agent's token.
  expect(auth).toEqual([`Bearer ${TOKEN}`]);
});

test("tool-call: a run_command that ends in time is a may-go-async shell call (background: true, from WaitMsBeforeAsync) with its result and no task, its permission allowed once", async () => {
  const { fake, p, events } = await run("tool-call");
  await p.send([human("m1", "Run echo ok")]);
  await until(() => count(events, "turn_end") === 1);
  expect(ofType(events, "tool_call")[0]).toMatchObject({
    callId: "call_4120938571029384756",
    name: "run_command",
    // Every agy run_command carries WaitMsBeforeAsync, so `background` means "may go async", not "went".
    args: { op: "shell", command: "echo ok", background: true },
  });
  expect(ofType(events, "tool_result")[0]).toMatchObject({
    callId: "call_4120938571029384756",
    isError: false,
  });
  expect(responses(fake).map((r) => r.result)).toEqual([
    { outcome: { outcome: "selected", optionId: "allow" } },
  ]);
  expect(count(events, "background_task_started")).toBe(0);
  expect(ofType(events, "turn_end")[0]).toMatchObject({ isError: false, cutId: "step-3" });
});

test("subagent: one card per invoke_subagent call, the lone waiting call joined exactly (Role kept), its tool rows under the card, Waiting on subagents, the card done", async () => {
  const { fake, p, events } = await run("subagent");
  await p.send([human("m1", "Start one subagent")]);
  await until(() => events.some((e) => e.type === "turn_end" && e.originKind !== undefined));
  const key = `${INVOKE}/${CHILD}`;
  expect(ofType(events, "background_task_started")).toEqual([
    {
      type: "background_task_started",
      taskId: key,
      callId: INVOKE,
      kind: "agent",
      description: "echoer",
    },
  ]);
  // The parent's own Stop while the child runs ends the turn: Waiting on subagents.
  const firstEnd = events.findIndex((e) => e.type === "turn_end");
  expect(events[firstEnd + 1]).toEqual({ type: "waiting", reason: "subagents" });
  // The child's ACP call (prefixed id) and its hook-only send_message are rows under the card.
  const child = ofType(events, "tool_call").filter((e) => e.callId.startsWith(`${CHILD}:`));
  expect(child.map((e) => [e.name, e.parentCallId])).toEqual([
    ["run_command", key],
    ["send_message", key],
  ]);
  // The bubbled permission was answered with the allow_once option.
  expect(responses(fake).map((r) => r.result)).toEqual([
    { outcome: { outcome: "selected", optionId: "allow" } },
  ]);
  expect(ofType(events, "background_task_finished")).toMatchObject([
    { taskId: key, outcome: "completed" },
  ]);
  const ends = ofType(events, "turn_end");
  expect(ends.at(-1)).toMatchObject({ isError: false, originKind: "background_task" });
  expect(ends.at(-1)?.cutId).toBe("step-7");
});

test("background-command: the own Stop ends the turn with no waiting; the command's end wakes a turn", async () => {
  const { p, events } = await run("background-command");
  await p.send([human("m1", "Run sleep in the background")]);
  await until(() => count(events, "turn_end") === 2);
  const firstEnd = events.findIndex((e) => e.type === "turn_end");
  expect(ofType(events, "turn_end")[0]).toMatchObject({ isError: false });
  expect(events.slice(0, firstEnd).map((e) => e.type)).toContain("background_task_started");
  expect(ofType(events, "background_task_started")[0]).toMatchObject({
    kind: "shell",
    command: "sleep 25 && echo bg-done",
  });
  expect(count(events, "waiting")).toBe(0);
  const woke = events.slice(firstEnd + 1).map((e) => e.type);
  expect(woke[0]).toBe("turn_started");
  expect(woke).toContain("background_task_finished");
  expect(woke).toContain("assistant_text");
  expect(woke.at(-1)).toBe("turn_end");
  expect(ofType(events, "assistant_text").at(-1)).toMatchObject({ text: "\n\nBGDONE" });
  expect(ofType(events, "turn_end")[1]).toMatchObject({
    isError: false,
    originKind: "background_task",
    cutId: "step-14",
  });
  expect(count(events, "turn_started")).toBe(2);
});

test("schedule-wake: a push with no prompt open is a self-started turn the Stop hook closes (cron)", async () => {
  const { p, events } = await run("schedule-wake");
  await p.send([human("m1", "Schedule a push")]);
  await until(() => count(events, "turn_end") === 2);
  expect(ofType(events, "cron_created")[0]).toMatchObject({
    cronId: "call_6670872758294595365",
    recurring: false,
    humanSchedule: "* * * * *",
  });
  const pushed = after(events, "turn_end").map((e) => e.type);
  expect(pushed[0]).toBe("turn_started");
  expect(pushed).toContain("cron_deleted");
  expect(pushed.at(-1)).toBe("turn_end");
  expect(ofType(events, "assistant_text").at(-1)).toMatchObject({ text: "\n\nPUSHED" });
  expect(ofType(events, "turn_end")[1]).toMatchObject({
    isError: false,
    originKind: "cron",
    cutId: "step-6",
  });
});

test("steer: a message mid-turn is another prompt; one turn, one turn_end", async () => {
  const { fake, p, events } = await run("steer");
  await p.send([human("m1", "Run sleep in the background")]);
  await until(() => count(events, "tool_call") === 1);
  await p.send([human("m2", "Also reply with the single word STEERED.")]);
  // The fake took the first prompt over (answered it) before its steps go on.
  await until(() => fake.log().some((e) => e.kind === "prompt_answered"));
  fake.open("steer");
  await until(() => count(events, "turn_end") === 1);
  await new Promise((r) => setTimeout(r, 100));
  expect(rpcs(fake, "session/prompt")).toHaveLength(2);
  expect(count(events, "turn_started")).toBe(1);
  expect(count(events, "turn_end")).toBe(1);
  expect(count(events, "input_accepted")).toBe(2);
  expect(ofType(events, "assistant_text").map((e) => e.text)).toEqual([
    "STARTED\nSTEERED",
    "\n\nBGDONE",
  ]);
  expect(types(events).at(-1)).toBe("turn_end");
});

test("cancel: interrupt sends session/cancel; the running call fails and the turn ends aborted", async () => {
  const { fake, p, events } = await run("cancel");
  await p.send([human("m1", "Run sleep 60")]);
  await until(() => responses(fake).length === 1);
  await p.control("interrupt");
  await until(() => count(events, "turn_end") === 1);
  expect(rpcs(fake, "session/cancel")).toHaveLength(1);
  expect(ofType(events, "tool_result")[0]).toMatchObject({
    callId: "call_11660082475284796005",
    isError: true,
  });
  // PR 2 reads a `cancelled` stop as Brownie's interrupt (`aborted`, as the other harnesses).
  expect(ofType(events, "turn_end")[0]).toMatchObject({ isError: true, terminalReason: "aborted" });
});

test("resume: session/resume with the session's MCP servers; nothing is replayed", async () => {
  const mcp = {
    type: "http" as const,
    name: "brownie",
    url: "http://127.0.0.1:3347/mcp",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal ${VAR} placeholder, as a profile writes it
    headers: [{ name: "Authorization", value: "Bearer ${BROWNIE_AGENT_TOKEN}" }],
  };
  const { fake, p, events } = await run("resume", {
    start: { resumeSessionId: SESSION },
    spec: { sessionMcpServers: [mcp] },
  });
  await until(() => count(events, "session_started") === 1);
  expect(rpcs(fake, "session/resume")[0]?.params).toMatchObject({
    sessionId: SESSION,
    mcpServers: [{ ...mcp, headers: [{ name: "Authorization", value: `Bearer ${TOKEN}` }] }],
  });
  expect(rpcs(fake, "session/new")).toEqual([]);
  expect(events).toEqual([
    expect.objectContaining({ type: "session_started", sessionId: SESSION }),
  ]);
  await p.send([human("m1", "What did you reply first?")]);
  await until(() => count(events, "turn_end") === 1);
  expect(types(events)).toEqual([
    "session_started",
    "turn_started",
    "input_accepted",
    "assistant_text",
    "usage",
    "turn_end",
  ]);
  expect(ofType(events, "turn_end")[0]).toMatchObject({ cutId: "step-27" });
});

test("resume-missing: -32603 twice (one retry) is resume_unreadable", async () => {
  const { fake, events } = await run("resume-missing", {
    start: { resumeSessionId: "00000000-0000-0000-0000-000000000000" },
  });
  await until(() => count(events, "error") === 1);
  expect(rpcs(fake, "session/resume")).toHaveLength(2);
  expect(ofType(events, "error")[0]).toMatchObject({
    source: "resume",
    code: "resume_unreadable",
  });
  expect(count(events, "session_started")).toBe(0);
});

test("fork: session/fork cuts at the message id; the fork is a new session", async () => {
  const { fake, p, events } = await run("fork", {
    start: { fork: { sessionId: SESSION, messageId: "step-1" } },
  });
  await until(() => count(events, "session_started") === 1);
  expect(rpcs(fake, "session/fork")[0]?.params).toMatchObject({
    sessionId: SESSION,
    cwd: "/tmp",
    mcpServers: [],
    _meta: { jetbrains: { air: { fork: { messageId: "step-1" } } } },
  });
  expect(events[0]).toMatchObject({ type: "session_started", sessionId: FORK });
  await p.send([human("m1", "How many user messages before this one?")]);
  await until(() => count(events, "turn_end") === 1);
  expect(rpcs(fake, "session/prompt")[0]?.params).toMatchObject({ sessionId: FORK });
  expect(ofType(events, "assistant_text")[0]?.text).toBe(
    'One previous user message. It asked to reply with exactly "hi".',
  );
});

test("quota-refusal: a ⚠ 429 with a reset time is rate_limited with resetsAt", async () => {
  const { p, events } = await run("quota-refusal");
  const before = Math.floor(Date.now() / 1000);
  await p.send([human("m1", "hi")]);
  await until(() => count(events, "turn_end") === 1);
  const limited = ofType(events, "rate_limited")[0];
  expect(limited).toMatchObject({ status: "rejected", rateLimitType: "quota" });
  expect(limited?.resetsAt).toBeGreaterThanOrEqual(before + 2 * 3600 + 3 * 60);
  expect(ofType(events, "turn_end")[0]).toMatchObject({ isError: true });
});

test("credits-refusal: a ⚠ 402 is agy_out_of_quota", async () => {
  const { p, events } = await run("credits-refusal");
  await p.send([human("m1", "hi")]);
  await until(() => count(events, "turn_end") === 1);
  expect(ofType(events, "error")[0]).toMatchObject({
    source: "api",
    code: "agy_out_of_quota",
    fix: "credentials",
  });
  expect(ofType(events, "turn_end")[0]).toMatchObject({ isError: true });
});

test("expired-sign-in: a ⚠ Authentication required is agy_sign_in", async () => {
  const { p, events } = await run("expired-sign-in");
  await p.send([human("m1", "hi")]);
  await until(() => count(events, "turn_end") === 1);
  expect(ofType(events, "error")[0]).toMatchObject({
    source: "api",
    code: "agy_sign_in",
    fix: "credentials",
  });
  expect(ofType(events, "turn_end")[0]).toMatchObject({ isError: true });
});

test("invalid-key: an API key authenticates first; API_KEY_INVALID is agy_key_rejected and no key shows", async () => {
  const key = "AIzaFAKE";
  const { fake, p, events } = await run("invalid-key", {
    spec: {
      env: {
        PATH: process.env.PATH ?? "",
        BROWNIE_AGY_HOME: "/tmp/agy-home-dev",
        BROWNIE_AGENT_TOKEN: TOKEN,
        GEMINI_API_KEY: key,
      },
    },
  });
  await p.send([human("m1", "Reply with exactly: hi")]);
  await until(() => count(events, "turn_end") === 1);
  expect(rpcs(fake, "authenticate").map((r) => r.params)).toEqual([{ methodId: "gemini-api-key" }]);
  expect(ofType(events, "error")[0]).toMatchObject({
    source: "api",
    code: "agy_key_rejected",
    fix: "credentials",
  });
  expect(JSON.stringify(events)).not.toContain("AIza");
  // The fake logs the key only redacted.
  expect(JSON.stringify(fake.log())).not.toContain(key);
});

test("auth-required: -32000 on session/new is agy_sign_in from spawn, then the process exits", async () => {
  const { p, events, drained } = await run("auth-required");
  await until(() => count(events, "error") === 1);
  expect(ofType(events, "error")[0]).toMatchObject({
    source: "spawn",
    code: "agy_sign_in",
    fix: "credentials",
  });
  await p.stop({ graceMs: 1000, termWaitMs: 1000 });
  await drained;
  expect(types(events)).toEqual(["error", "exited"]);
});

test("denied: a deny rule's failure is permission_denied and the turn goes on", async () => {
  const { fake, p, events } = await run("denied");
  await p.send([human("m1", "Run rm once")]);
  await until(() => count(events, "turn_end") === 1);
  const denied = ofType(events, "permission_denied")[0];
  expect(denied).toMatchObject({
    callId: "call_11779091964560259220",
    toolName: "run_command",
    reasonType: "deny_rule",
  });
  expect(denied?.reason).toContain("Matches user-configured deny rule.");
  // No permission was asked for: agy denies before asking.
  expect(responses(fake)).toEqual([]);
  const rest = after(events, "permission_denied").map((e) => e.type);
  expect(rest).toContain("assistant_text");
  expect(ofType(events, "turn_end")[0]).toMatchObject({ isError: false });
});

test("crash: agy exits mid-turn; exited with no turn_end", async () => {
  const { p, events, drained } = await run("crash");
  await p.send([human("m1", "hi")]);
  await drained;
  expect(events.at(-1)).toMatchObject({ type: "exited", code: 1, expected: false });
  expect(count(events, "turn_end")).toBe(0);
  expect(count(events, "turn_started")).toBe(1);
});

test("compact: /compact is a prompt; compacted manual with the context before and after", async () => {
  const { fake, p, events } = await run("compact");
  await p.send([human("m1", "hi")]);
  await until(() => count(events, "turn_end") === 1);
  await p.control("compact");
  await until(() => count(events, "turn_end") === 2);
  expect(rpcs(fake, "session/prompt")[1]?.params).toMatchObject({
    prompt: [{ type: "text", text: "/compact" }],
  });
  expect(ofType(events, "compacted")).toEqual([
    { type: "compacted", trigger: "manual", preTokens: 11550, postTokens: 3120 },
  ]);
  expect(ofType(events, "turn_end")[1]).toMatchObject({ isError: false, command: "compact" });
});

test("compact: when the context didn't shrink, compacted carries no figures", async () => {
  // The compact scenario with the size after /compact raised to the size before it.
  const scenario = JSON.parse(
    readFileSync(new URL("../../testing/agy-scenarios/compact.json", import.meta.url), "utf8"),
  ) as { onPrompt: { update: { used?: number } }[][] };
  const sized = scenario.onPrompt[1]?.[0];
  if (sized) sized.update.used = 11550;
  const { p, events } = await run(scenario as unknown as FakeAgyScenario);
  await p.send([human("m1", "hi")]);
  await until(() => count(events, "turn_end") === 1);
  await p.control("compact");
  await until(() => count(events, "turn_end") === 2);
  expect(ofType(events, "compacted")).toEqual([{ type: "compacted", trigger: "manual" }]);
  expect(ofType(events, "turn_end")[1]).toMatchObject({ isError: false, command: "compact" });
});

test("hooks from the fake reach proc.hook and close a self-started turn", async () => {
  let proc: HarnessProcess | undefined;
  const hooks: HarnessHookPayload[] = [];
  const fake = await createFakeAgy("schedule-wake", {
    hookSink: (payload) => {
      hooks.push(payload);
      proc?.hook?.(payload);
    },
  });
  onTestFinished(() => fake.cleanup());
  const p = createAgyDriver({ log: silent }).start(spec(fake.bin), { transport: localTransport });
  proc = p;
  onTestFinished(async () => {
    await p.stop({ graceMs: 1000, termWaitMs: 1000 });
  });
  const events: HarnessEvent[] = [];
  void (async () => {
    for await (const e of p.events) events.push(e);
  })();
  await p.send([human("m1", "Schedule a push")]);
  await until(() => count(events, "turn_end") === 2);
  expect(hooks.length).toBeGreaterThan(0);
  expect(hooks.some((h) => h.hookEventName === "Stop")).toBe(true);
  expect(ofType(events, "turn_end")[1]).toMatchObject({ originKind: "cron", isError: false });
  expect(fake.hookAuth.every((a) => a === `Bearer ${TOKEN}`)).toBe(true);
});
