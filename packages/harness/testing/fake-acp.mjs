#!/usr/bin/env node
// Test double for a generic ACP v1 agent (JSON-RPC 2.0, one object per line over stdio). Config comes from env (set by
// the wrapper script createFakeAcp writes): FAKE_ACP_SCENARIO (path), FAKE_ACP_DIR (log and gates), and optionally
// FAKE_ACP_HOOK_URL (where `{hook}` steps POST). It needs no network and no key. See testing/acp.ts for the scenario.
// It is also an engine: `runFakeAcp(agent)` runs it with an agent's own answers (fake-agy.mjs does, for agy).
import { appendFileSync, existsSync, readFileSync, realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const VERSION = "0.0.1";
const CONFIG_OPTIONS = { configOptions: [] };

/** The generic agent: every answer an agent may override (`runFakeAcp`'s argument). */
const GENERIC = {
  /** Where the scenario, the log and the hook URL come from. */
  scenarioEnv: "FAKE_ACP_SCENARIO",
  dirEnv: "FAKE_ACP_DIR",
  hookUrlEnv: "FAKE_ACP_HOOK_URL",
  /** The parsed scenario; read from `scenarioEnv` when absent. */
  scenario: undefined,
  initialize: () => ({
    protocolVersion: 1,
    agentCapabilities: {
      loadSession: false,
      sessionCapabilities: { resume: {}, close: {}, fork: {} },
      mcpCapabilities: { http: true },
    },
    agentInfo: { name: "Fake ACP", version: VERSION },
    authMethods: [],
  }),
  /** A new session's id; `n` counts this kind's calls from 1. */
  sessionId: (kind, n) => (kind === "newSession" ? `fake-session-${n}` : `fake-fork-${n}`),
  /** The answer to new, resume or fork (the session id is added for new and fork). */
  sessionResult: () => CONFIG_OPTIONS,
  /** Updates sent after a session answer, before the scenario's own. */
  sessionUpdates: () => [],
  /** `session/set_config_option`: its answer and the updates after it. */
  setConfig: () => ({ result: CONFIG_OPTIONS, updates: [] }),
  /** Extra headers on a hook POST. */
  hookHeaders: () => ({}),
  /** A wait before each hook POST, so the updates already written reach the client first (hooks race ACP). */
  hookDelayMs: 0,
};

export function runFakeAcp(overrides = {}) {
  const agent = { ...GENERIC, ...overrides };
  const scenario =
    agent.scenario ?? JSON.parse(readFileSync(process.env[agent.scenarioEnv], "utf8"));
  const dir = process.env[agent.dirEnv];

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
  const calls = { newSession: 0, resume: 0, fork: 0 };
  const made = { newSession: 0, fork: 0 };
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
      const url = process.env[agent.hookUrlEnv];
      const body = sub(step.hook);
      log({ kind: "hook", payload: body });
      if (agent.hookDelayMs > 0) await abortable(sleep(agent.hookDelayMs));
      if (url)
        await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", ...agent.hookHeaders() },
          body: JSON.stringify(body),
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
    if (open) {
      // What the agent reports as it stops (a running tool's `failed` update), then the `cancelled` answer: the
      // prompt's `results` entry when that is a `cancelled` one (with its usage).
      for (const step of scenario.onCancel ?? []) if (step.update) runStep(step);
      const r = resultOf(open.n);
      answerPrompt(open.id, r?.stopReason === "cancelled" ? r : { stopReason: "cancelled" });
    }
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
    for (const update of agent.sessionUpdates(kind))
      notify("session/update", { sessionId, update });
    for (const update of cfg.updates ?? []) notify("session/update", { sessionId, update });
  }

  function handle(msg) {
    const { id, method, params = {} } = msg;
    switch (method) {
      case "initialize":
        return respond(id, agent.initialize());
      case "authenticate":
        return respond(id, {});
      case "session/new":
      case "session/fork": {
        const kind = method === "session/new" ? "newSession" : "fork";
        const next = agent.sessionId(kind, ++made[kind]);
        return sessionAnswer(
          kind,
          id,
          { sessionId: next, ...agent.sessionResult(kind, next) },
          next,
        );
      }
      case "session/resume":
        return sessionAnswer(
          "resume",
          id,
          agent.sessionResult("resume", params.sessionId),
          params.sessionId,
        );
      case "session/set_config_option": {
        const { result, updates } = agent.setConfig(params);
        respond(id, result);
        for (const update of updates) notify("session/update", { sessionId, update });
        return;
      }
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
}

/** Run as a script (not imported as the engine): the generic agent. */
const self = fileURLToPath(import.meta.url);
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(self)) runFakeAcp();
