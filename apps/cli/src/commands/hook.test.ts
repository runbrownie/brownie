// `bwn hook antigravity` end to end: a stub agent listener on port 0 stands in for POST /api/harness-hooks.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { type Io, run } from "../commands.ts";

const TOKEN = "synthetic-token-abcdefgh";
const PROMPT = "synthetic prompt: summarize the repo";

let server: Server;
let url: string;
let seen: { auth: string | undefined; path: string | undefined; body: unknown }[];
let status: number;

beforeAll(async () => {
  server = createServer((req, res) => {
    let text = "";
    req.on("data", (c) => {
      text += c;
    });
    req.on("end", () => {
      seen.push({ auth: req.headers.authorization, path: req.url, body: JSON.parse(text) });
      res.writeHead(status);
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});
beforeEach(() => {
  seen = [];
  status = 204;
});

function harness(stdin: string, env: Record<string, string> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    ask: async () => "",
    askHidden: async () => "",
    stdin: async () => stdin,
    env: { BROWNIE_URL: url, BROWNIE_AGENT_TOKEN: TOKEN, ...env },
    fetch,
  };
  return { io, out, err };
}

/** A live-shaped PreToolUse input (agy 1.6.4), with the fields that must never travel. */
const LIVE = {
  hookEventName: "PreToolUse",
  conversationId: "conv-child",
  rootConversationId: "conv-root",
  transcriptPath: "/home/agent/.gemini/transcripts/conv-child.jsonl",
  lastUserInput: PROMPT,
  result: "synthetic tool output",
  cwd: "/workspace",
  toolCall: {
    id: "call-1",
    name: "run_command",
    args: {
      CommandLine: `echo ${"x".repeat(600)}`,
      Cwd: "/workspace",
      Role: "reviewer",
      SafeToAutoRun: true,
      IsDaemon: false,
      WaitMsBeforeAsync: 500,
      Prompt: PROMPT,
    },
  },
};

test("forwards only allowlisted fields", async () => {
  const h = harness(JSON.stringify(LIVE));
  expect(await run(["hook", "antigravity"], h.io)).toBe(0);
  expect(h.out).toEqual(["{}"]);
  expect(h.err).toEqual([]);
  expect(seen).toHaveLength(1);
  expect(seen[0]?.auth).toBe(`Bearer ${TOKEN}`);
  expect(seen[0]?.path).toBe("/api/harness-hooks");
  expect(seen[0]?.body).toEqual({
    hookEventName: "PreToolUse",
    conversationId: "conv-child",
    rootConversationId: "conv-root",
    toolCall: {
      id: "call-1",
      name: "run_command",
      args: {
        CommandLine: `echo ${"x".repeat(495)}`,
        Role: "reviewer",
        IsDaemon: false,
        WaitMsBeforeAsync: 500,
      },
    },
  });
  const posted = JSON.stringify(seen[0]?.body);
  for (const leak of ["lastUserInput", "transcriptPath", "result", "Cwd", "Prompt", PROMPT])
    expect(posted).not.toContain(leak);
});

test("a child SessionStart posts no prompt hash and never the text", async () => {
  const h = harness(
    JSON.stringify({
      hookEventName: "SessionStart",
      conversationId: "conv-child",
      rootConversationId: "conv-root",
      lastUserInput: PROMPT,
      transcriptPath: "/t.jsonl",
    }),
  );
  expect(await run(["hook", "antigravity"], h.io)).toBe(0);
  expect(h.out).toEqual(["{}"]);
  expect(seen.map((s) => s.body)).toEqual([
    {
      hookEventName: "SessionStart",
      conversationId: "conv-child",
      rootConversationId: "conv-root",
    },
  ]);
  const posted = JSON.stringify(seen[0]?.body);
  expect(posted).not.toContain(PROMPT);
  expect(posted).not.toMatch(/hash|lastUserInput/i);
});

test("a string error becomes error: true; an empty one is dropped", async () => {
  const base = { hookEventName: "PostToolUse", conversationId: "c", rootConversationId: "c" };
  expect(
    await run(["hook", "antigravity"], harness(JSON.stringify({ ...base, error: "exit 1" })).io),
  ).toBe(0);
  expect(
    await run(["hook", "antigravity"], harness(JSON.stringify({ ...base, error: "" })).io),
  ).toBe(0);
  expect(await run(["hook", "antigravity"], harness(JSON.stringify(base)).io)).toBe(0);
  expect(
    await run(["hook", "antigravity"], harness(JSON.stringify({ ...base, error: true })).io),
  ).toBe(0);
  expect(seen.map((s) => s.body)).toEqual([
    { ...base, error: true },
    base,
    base,
    { ...base, error: true },
  ]);
});

test("Stop carries fullyIdle and terminationReason", async () => {
  const h = harness(
    JSON.stringify({
      hookEventName: "Stop",
      conversationId: "c",
      rootConversationId: "c",
      fullyIdle: true,
      terminationReason: "completed",
    }),
  );
  expect(await run(["hook", "antigravity"], h.io)).toBe(0);
  expect(seen.map((s) => s.body)).toEqual([
    {
      hookEventName: "Stop",
      conversationId: "c",
      rootConversationId: "c",
      fullyIdle: true,
      terminationReason: "completed",
    },
  ]);
});

test("long values are cut to the shared schema's limits, so the hook still posts", async () => {
  const ids = Array.from({ length: 60 }, (_, i) => `conv-${i}`);
  const h = harness(
    JSON.stringify({
      hookEventName: "Stop",
      conversationId: "c",
      rootConversationId: "c",
      terminationReason: "r".repeat(150),
      toolCall: {
        id: "call-1",
        name: "manage_subagents",
        args: {
          TypeName: "t".repeat(150),
          Action: "a".repeat(150),
          CronExpression: "*".repeat(150),
          // One id over the schema's 200 chars is dropped, never cut into another id.
          ConversationIds: ["x".repeat(201), ...ids],
        },
      },
    }),
  );
  expect(await run(["hook", "antigravity"], h.io)).toBe(0);
  expect(h.out).toEqual(["{}"]);
  expect(seen.map((s) => s.body)).toEqual([
    {
      hookEventName: "Stop",
      conversationId: "c",
      rootConversationId: "c",
      terminationReason: "r".repeat(100),
      toolCall: {
        id: "call-1",
        name: "manage_subagents",
        args: {
          TypeName: "t".repeat(100),
          Action: "a".repeat(100),
          CronExpression: "*".repeat(100),
          ConversationIds: ids.slice(0, 50),
        },
      },
    },
  ]);
});

test("a failed POST still prints {} and exits 0", async () => {
  status = 500;
  const refused = harness(JSON.stringify(LIVE));
  expect(await run(["hook", "antigravity"], refused.io)).toBe(0);
  expect(refused.out).toEqual(["{}"]);
  expect(refused.err).toEqual([]);

  const unreachable = harness(JSON.stringify(LIVE), { BROWNIE_URL: "http://127.0.0.1:1" });
  expect(await run(["hook", "antigravity"], unreachable.io)).toBe(0);
  expect(unreachable.out).toEqual(["{}"]);
  expect(unreachable.err).toEqual([]);
});

test("over 256 KB posts nothing", async () => {
  const big = JSON.stringify({ ...LIVE, transcriptPath: "x".repeat(256 * 1024) });
  const h = harness(big);
  expect(await run(["hook", "antigravity"], h.io)).toBe(0);
  expect(h.out).toEqual(["{}"]);
  expect(seen).toEqual([]);
});

test("bad input, a bad payload, no env or another harness posts nothing and still prints {}", async () => {
  const cases: [string[], string, Record<string, string>?][] = [
    [["hook", "antigravity"], "not json"],
    [["hook", "antigravity"], "[]"],
    [["hook", "antigravity"], JSON.stringify({ hookEventName: "Nope", conversationId: "c" })],
    [["hook", "antigravity"], JSON.stringify(LIVE), { BROWNIE_AGENT_TOKEN: "" }],
    [["hook", "antigravity"], JSON.stringify(LIVE), { BROWNIE_URL: "" }],
    [["hook", "claude"], JSON.stringify(LIVE)],
    [["hook"], JSON.stringify(LIVE)],
  ];
  for (const [argv, stdin, env] of cases) {
    const h = harness(stdin, env);
    expect(await run(argv, h.io)).toBe(0);
    expect(h.out).toEqual(["{}"]);
    expect(h.err).toEqual([]);
  }
  expect(seen).toEqual([]);
});
