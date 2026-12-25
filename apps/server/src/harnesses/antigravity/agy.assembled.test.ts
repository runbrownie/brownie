import {
  createFakeAgy,
  type FakeAgy,
  type FakeAgyLogEntry,
  type FakeAgyScenario,
} from "@brownie/harness/testing";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { AgentRuntime } from "../../agents/agent-runtime.ts";
import type { AgentRecord } from "../../principals/principal-store.ts";
import { agentRowOf, makeTestApp } from "../../test/helpers.ts";

/**
 * The Antigravity harness assembled (plan PR 4 Task 6): the registered adapter, the real ACP driver and agy profile,
 * the local transport, the real listener's hook route and real Postgres, against the fake `agy acp`. The fake's hooks
 * go where `bwn hook antigravity` sends them: the agent's `BROWNIE_URL`, with its token.
 */
const KEY = "AIzaFAKE-assembled-test-key-0000000000";
const STOP = {
  hook: {
    hookEventName: "Stop",
    conversationId: "$SESSION",
    rootConversationId: "$SESSION",
    fullyIdle: true,
    error: false,
  },
} as const;
/**
 * The fake's `schedule-wake` (agy-scenarios/schedule-wake.json), held at a gate before its prompt is answered, so the
 * agent can answer its human first: a loop that told its sender owes no end-of-loop reminder, whose prompt would
 * otherwise take the push over.
 */
const WAKE: FakeAgyScenario = {
  onPrompt: [[{ emit: { fixture: "schedule-push", lines: [2, 8] } }, { gate: "told" }, STOP]],
  results: [
    {
      stopReason: "end_turn",
      usage: {
        inputTokens: 13695,
        outputTokens: 126,
        cachedReadTokens: 8998,
        cachedWriteTokens: 0,
        thoughtTokens: 81,
        totalTokens: 22819,
      },
    },
  ],
  afterTurn: [{ sleep: 50 }, { emit: { fixture: "schedule-push", lines: [10, 12] } }, STOP],
};

let fake: FakeAgy;
let t: Awaited<ReturnType<typeof makeTestApp>>;
let cookie: string;
let logs = "";
beforeAll(async () => {
  fake = await createFakeAgy(WAKE);
  t = await makeTestApp({
    env: { BROWNIE_AGY_BIN: fake.bin },
    logStream: {
      write: (s: string) => {
        logs += s;
      },
    },
    logLevel: "debug",
  });
  cookie = (await t.signUpUser({ handle: "or" })).cookie;
});
afterAll(async () => {
  try {
    await t?.close();
  } finally {
    fake?.cleanup();
  }
});

const until = async (pred: () => boolean | Promise<boolean>, ms = 10_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("timeout");
};
const seed = async (handle: string) => {
  await t.seedAgent({
    handle,
    harness: "antigravity",
    credentialKind: "api_key",
    credentialValue: KEY,
  });
  return (await agentRowOf(t.app, handle)) as AgentRecord;
};
const send = async (ref: string, body: string) =>
  t.app.inject({
    method: "POST",
    url: "/api/messages",
    headers: { cookie },
    payload: { to: [ref], body, urgent: false },
  });
type Ev = { type: string } & Record<string, unknown>;
const events = async (id: string): Promise<Ev[]> =>
  (await t.app.store.after(id, 0, 1000)).map((e) => e.event as Ev);
const ofType = async (id: string, type: string) =>
  (await events(id)).filter((e) => e.type === type);
const rpcs = (method: string) =>
  fake
    .log()
    .filter(
      (e): e is Extract<FakeAgyLogEntry, { kind: "rpc" }> =>
        e.kind === "rpc" && e.method === method,
    );
const row = async (id: string) =>
  JSON.stringify(
    await t.sql`select * from agents a join principals p on p.id = a.id where a.id = ${id}`,
  );
/** Everything the start wrote on the drive for an agent (its folder: config, gemini dir, instructions). */
const driveText = (ref: string) =>
  [...t.drive.files()]
    .filter(([f]) => f.startsWith(`/agents/${ref}/`))
    .map(([f, body]) => `${f}\n${body.toString("utf8")}`)
    .join("\n");

test("the harness list reports Antigravity installed when BROWNIE_AGY_BIN answers --version", async () => {
  const res = await t.app.inject({ method: "GET", url: "/api/harnesses", headers: { cookie } });
  const list = res.json().harnesses as { id: string; installed: boolean }[];
  expect(list.find((h) => h.id === "antigravity")?.installed).toBe(true);
});

test("an antigravity agent on an api key starts, replies, and its hook closes a self-started turn", async () => {
  const hook = vi.spyOn(AgentRuntime.prototype, "hook");
  try {
    const a = await seed("ag-run");
    expect((await send(a.ref, "Schedule a push")).statusCode).toBe(202);
    await until(async () => (await ofType(a.id, "cron_created")).length > 0);
    await t.app.router.send({ agentId: a.id }, ["@or"], "Scheduled.", false);
    fake.open("told");
    // The prompt's turn, then the push agy runs with no prompt open: a self-started turn only the agent's own Stop
    // hook closes (nothing else ends it while no prompt is open), delivered through the listener's hook route.
    await until(async () => (await ofType(a.id, "turn_end")).some((e) => e.originKind === "cron"));
    const started = (await ofType(a.id, "session_started"))[0];
    expect(started).toMatchObject({ harness: "antigravity", harnessVersion: "1.6.4" });
    expect(rpcs("session/new")).toHaveLength(1);
    expect((await ofType(a.id, "assistant_text")).length).toBeGreaterThan(0);
    const ends = await ofType(a.id, "turn_end");
    expect(ends[0]).toMatchObject({ isError: false });
    expect(ends.find((e) => e.originKind === "cron")).toMatchObject({
      isError: false,
      cutId: "step-6",
    });
    // No prompt was open for the push: the one message in, two turns.
    expect(await ofType(a.id, "message_in")).toHaveLength(1);
    expect(await ofType(a.id, "turn_started")).toHaveLength(2);
    expect(hook.mock.calls.some(([p]) => p.hookEventName === "Stop")).toBe(true);
    // The fake posted them with the agent's own token (the route's auth) to its BROWNIE_URL.
    expect(fake.log().filter((e) => e.kind === "hook").length).toBeGreaterThan(0);

    // From main forks agy's session at the last cut Brownie recorded (spec §9).
    const main = started?.sessionId as string;
    const run = await t.app.sessions.start({
      agent: a,
      from: "main",
      starter: { kind: "human", id: (await t.sql`select id from users limit 1`)[0]?.id as string },
      name: "pricing",
      firstMessage: "Price it.",
    });
    await run.started;
    await until(() => rpcs("session/fork").length > 0);
    expect(rpcs("session/fork")[0]?.params).toMatchObject({
      sessionId: main,
      _meta: { jetbrains: { air: { fork: { messageId: "step-6" } } } },
    });

    // The key reaches agy's env and nowhere Brownie keeps: not the log, the agent's row, its events or its files.
    expect(logs).not.toContain(KEY);
    expect(await row(a.id)).not.toContain(KEY);
    expect(JSON.stringify(await events(a.id))).not.toContain(KEY);
    expect(driveText(a.ref)).not.toContain(KEY);
  } finally {
    hook.mockRestore();
  }
});

test("a planted .agents/hooks.json errors the start with the §3.1 copy", async () => {
  const a = await seed("ag-planted");
  // A Host runner's cwd is the agent's folder on the drive.
  await t.drive.write(`/agents/${a.ref}/.agents/hooks.json`, Buffer.from("{}"));
  const starts = fake.log().filter((e) => e.kind === "start").length;
  await send(a.ref, "hello");
  const message =
    "Antigravity won't start: the workspace has .agents/hooks.json, which would add hooks Brownie doesn't control. Remove it, then Restart.";
  await until(async () => {
    const [r] = await t.sql`select status, last_error from agents where id = ${a.id}`;
    return r?.status === "errored";
  });
  const [r] = await t.sql`select last_error from agents where id = ${a.id}`;
  expect(r?.last_error).toBe(message);
  // agy never ran.
  expect(fake.log().filter((e) => e.kind === "start")).toHaveLength(starts);
  expect(logs).not.toContain(KEY);
  expect(await row(a.id)).not.toContain(KEY);
  expect(driveText(a.ref)).not.toContain(KEY);
});
