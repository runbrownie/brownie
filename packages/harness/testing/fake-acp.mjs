#!/usr/bin/env node
// Test double for a generic ACP v1 agent (JSON-RPC 2.0, one object per line over stdio). Config comes from env (set by
// the wrapper script createFakeAcp writes): FAKE_ACP_SCENARIO (path), FAKE_ACP_DIR (log and gates), and optionally
// FAKE_ACP_HOOK_URL (where `{hook}` steps POST). It needs no network and no key. See testing/acp.ts for the scenario.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const VERSION = "0.0.1";
const scenario = JSON.parse(readFileSync(process.env.FAKE_ACP_SCENARIO, "utf8"));
const dir = process.env.FAKE_ACP_DIR;

const log = (entry) => {
  try {
    appendFileSync(`${dir}/log.jsonl`, `${JSON.stringify(entry)}\n`);
  } catch (err) {
    // The test already removed this fake's folder: nothing reads it.
    if (err?.code !== "ENOENT") throw err;
  }
};
const SECRET_ENV = /KEY|TOKEN|SECRET|PASSWORD/i;
const logEnv = Object.fromEntries(
  Object.entries(process.env).map(([k, v]) => [
    k,
    SECRET_ENV.test(k) ? `<redacted:${v.length}>` : v,
  ]),
);
const exit = (code) => {
  log({ kind: "exit", code });
  process.exit(code);
};
process.on("SIGTERM", () => exit(143));
log({ kind: "start", argv: process.argv.slice(2), env: logEnv });

const out = (obj) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...obj })}\n`);
const respond = (id, result) => out({ id, result });
const fail = (id, error) => out({ id, error });
const notify = (method, params) => {
  log({ kind: "notify", method, params });
  out({ method, params });
};

// ---- state -------------------------------------------------------------------
let sessionId;
let sessions = 0;
let forks = 0;
const calls = { newSession: 0, resume: 0, fork: 0 };
let prompts = 0;
/** The open prompt: `{ id, n }`, n its index in `onPrompt`. */
let open;
const queue = [];
let running = false;
let afterTurnDone = false;
let nextServerId = 0;
const serverReplies = new Map();
/** Ends the step that is waiting (a hang, sleep, gate or server request). */
let abort = () => {};

const sub = (v) => JSON.parse(JSON.stringify(v ?? {}).replaceAll("$SESSION", sessionId ?? ""));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const abortable = (promise) =>
  new Promise((resolve) => {
    abort = () => resolve(true);
    promise.then(() => resolve(false));
  });
const gate = async (name) => {
  while (!existsSync(`${dir}/gate-${name}`)) await sleep(10);
};

const resultOf = (n) => scenario.results?.[n] ?? { stopReason: "end_turn" };

function answerPrompt(id, result) {
  log({ kind: "prompt_answered", id, result });
  respond(id, result);
}

async function runStep(step) {
  if (step.update) notify("session/update", { sessionId, update: sub(step.update) });
  else if (step.request) {
    const id = `fake-req-${++nextServerId}`;
    const answered = new Promise((r) => serverReplies.set(id, r));
    out({ id, method: step.request.method, params: sub(step.request.params) });
    await abortable(answered);
    serverReplies.delete(id);
  } else if (step.sleep) await abortable(sleep(step.sleep));
  else if (step.hang) await abortable(new Promise(() => {}));
  else if (step.gate) await abortable(gate(step.gate));
  else if (step.hook) {
    const url = process.env.FAKE_ACP_HOOK_URL;
    if (url)
      await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(sub(step.hook)),
      }).catch(() => {});
  } else if (step.exit !== undefined) exit(step.exit);
}

/** Runs queued steps in order; when they run out, answers the open prompt (then `afterTurn`, once). */
async function runner() {
  if (running) return;
  running = true;
  for (;;) {
    const step = queue.shift();
    if (step) {
      await runStep(step);
      continue;
    }
    if (!open) break;
    answerPrompt(open.id, resultOf(open.n));
    open = undefined;
    if (scenario.afterTurn && !afterTurnDone) {
      afterTurnDone = true;
      queue.push(...scenario.afterTurn);
    }
  }
  running = false;
}

function cancel() {
  queue.length = 0;
  abort();
  if (open) answerPrompt(open.id, { stopReason: "cancelled" });
  open = undefined;
}

/** `session/new`, `session/resume` or `session/fork` by the scenario: an exit, an error, or the result (then updates). */
function sessionAnswer(kind, id, result, nextSessionId) {
  const cfg = scenario[kind] ?? {};
  calls[kind]++;
  if (cfg.exit !== undefined) return exit(cfg.exit);
  if (cfg.error && (cfg.errorTimes === undefined || calls[kind] <= cfg.errorTimes))
    return fail(id, cfg.error);
  sessionId = nextSessionId;
  respond(id, { ...result, ...cfg.result });
  for (const update of cfg.updates ?? []) notify("session/update", { sessionId, update });
}

const CONFIG_OPTIONS = { configOptions: [] };

function handle(msg) {
  const { id, method, params = {} } = msg;
  switch (method) {
    case "initialize":
      return respond(id, {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: false,
          sessionCapabilities: { resume: {}, close: {}, fork: {} },
          mcpCapabilities: { http: true },
        },
        agentInfo: { name: "Fake ACP", version: VERSION },
        authMethods: [],
      });
    case "authenticate":
      return respond(id, {});
    case "session/new":
    case "session/fork": {
      const next = method === "session/new" ? `fake-session-${++sessions}` : `fake-fork-${++forks}`;
      const kind = method === "session/new" ? "newSession" : "fork";
      return sessionAnswer(kind, id, { sessionId: next, ...CONFIG_OPTIONS }, next);
    }
    case "session/resume":
      return sessionAnswer("resume", id, CONFIG_OPTIONS, params.sessionId);
    case "session/set_config_option":
      return respond(id, CONFIG_OPTIONS);
    case "session/close":
      return respond(id, {});
    case "session/prompt": {
      if (params.sessionId !== sessionId)
        return fail(id, { code: -32002, message: `Session not found: ${params.sessionId}` });
      // A prompt while one is open takes it over: the open one ends at once (with its result), its steps go on.
      if (open) answerPrompt(open.id, resultOf(open.n));
      const n = prompts++;
      open = { id, n };
      queue.push(...(scenario.onPrompt[n] ?? []));
      void runner();
      return;
    }
    default:
      return fail(id, { code: -32601, message: `Method not found: ${method}` });
  }
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return out({ id: null, error: { code: -32700, message: "Parse error" } });
  }
  if (msg.method === undefined) {
    log({
      kind: "response",
      jsonrpc: msg.jsonrpc,
      id: msg.id,
      result: msg.result,
      error: msg.error,
    });
    serverReplies.get(msg.id)?.();
    return;
  }
  log({ kind: "rpc", jsonrpc: msg.jsonrpc, id: msg.id, method: msg.method, params: msg.params });
  if (msg.id === undefined) {
    if (msg.method === "session/cancel") cancel();
    return;
  }
  handle(msg);
});
rl.on("close", () => exit(0));
