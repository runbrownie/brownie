#!/usr/bin/env node
// Test double for `agy acp` 1.6.4 (spec §13): PR 2's fake ACP engine with agy's own answers, taken from the scrubbed
// probe logs in fixtures/agy/ (F§1-§8). Config comes from env (set by the wrapper createFakeAgy writes):
// FAKE_AGY_SCENARIO (path), FAKE_AGY_DIR (log and gates), and optionally FAKE_AGY_HOOK_URL, where `{hook}` steps POST
// the payload `bwn hook antigravity` would forward, with `Authorization: Bearer $BROWNIE_AGENT_TOKEN`.
// It needs no network, no account and no key. See testing/agy.ts for the scenario.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { runFakeAcp } from "./fake-acp.mjs";

const FIXTURES = new URL("./fixtures/agy/", import.meta.url);

/** A fixture: probe lines `{t, dir, msg}`, `dir` `>` for the client's, `<` for agy's. */
const fixture = (name) =>
  readFileSync(new URL(`${name}.jsonl`, FIXTURES), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));

const handshake = fixture("handshake");
const resumeFork = fixture("resume-fork");

/** agy's first successful answer to a client's `method` request in these lines. */
function answerTo(lines, method) {
  for (const req of lines.filter((l) => l.dir === ">" && l.msg.method === method)) {
    const res = lines.find((l) => l.dir === "<" && l.msg.id === req.msg.id && !l.msg.method);
    if (res?.msg.result) return res.msg.result;
  }
  throw new Error(`fixture: no answer to ${method}`);
}
/** agy's first update of this kind in these lines. */
function updateOf(lines, kind) {
  const l = lines.find(
    (x) => x.msg.method === "session/update" && x.msg.params.update.sessionUpdate === kind,
  );
  if (!l) throw new Error(`fixture: no ${kind}`);
  return l.msg.params.update;
}

// The boot probe's `agy --version` (spec §12): the version, as a pinned agy answers it, and nothing else runs.
const argv = process.argv.slice(2);
if (argv[0] === "--version") {
  process.stdout.write("1.6.4\n");
  process.exit(0);
}

// agy refuses nothing without `--gemini-dir`; the fake does, so a test proves the profile passes it (exit 2, as a CLI
// usage error).
const at = argv.indexOf("--gemini-dir");
if (argv[0] !== "acp" || at === -1 || !argv[at + 1]?.startsWith("/")) {
  process.stderr.write("fake agy: usage: agy acp --gemini-dir <absolute dir>\n");
  process.exit(2);
}

const initialize = answerTo(handshake, "initialize");
const { sessionId: firstSession, ...sessionBody } = answerTo(handshake, "session/new");
const { sessionId: firstFork } = answerTo(resumeFork, "session/fork");
const commands = updateOf(handshake, "available_commands_update");
const usage0 = updateOf(handshake, "usage_update");
/** The session's config options, as `session/set_config_option` leaves them. */
const configOptions = structuredClone(sessionBody.configOptions);

/** Each line of a scenario's `{emit: {fixture, lines: [from, to]}}` (1-based, inclusive) that agy sent, as engine steps:
 *  an update, or a server request (a bubbled permission). The client's lines and agy's answers are skipped. */
function expand(steps) {
  return (steps ?? []).flatMap((step) => {
    if (!step.emit) return [step];
    const { fixture: name, lines } = step.emit;
    return fixture(name)
      .slice(lines[0] - 1, lines[1])
      .filter((l) => l.dir === "<" && l.msg.method)
      .map((l) =>
        l.msg.method === "session/update"
          ? { update: l.msg.params.update }
          : {
              request: { method: l.msg.method, params: { ...l.msg.params, sessionId: "$SESSION" } },
            },
      );
  });
}

// With no hook URL of its own, a hook goes where `bwn hook antigravity` sends it: the agent's listener (`BROWNIE_URL`).
if (!process.env.FAKE_AGY_HOOK_URL && process.env.BROWNIE_URL)
  process.env.FAKE_AGY_HOOK_URL = `${process.env.BROWNIE_URL}/api/harness-hooks`;

const raw = JSON.parse(readFileSync(process.env.FAKE_AGY_SCENARIO, "utf8"));
const scenario = {
  ...raw,
  onPrompt: (raw.onPrompt ?? []).map(expand),
  ...(raw.afterTurn ? { afterTurn: expand(raw.afterTurn) } : {}),
  ...(raw.onCancel ? { onCancel: expand(raw.onCancel) } : {}),
};

runFakeAcp({
  scenarioEnv: "FAKE_AGY_SCENARIO",
  dirEnv: "FAKE_AGY_DIR",
  hookUrlEnv: "FAKE_AGY_HOOK_URL",
  scenario,
  initialize: () => initialize,
  // The probe's ids first (fresh UUIDs in the fixtures), then new ones.
  sessionId: (kind, n) => (n > 1 ? randomUUID() : kind === "newSession" ? firstSession : firstFork),
  sessionResult: (kind, id) => ({
    ...(kind === "resume" ? { sessionId: id } : {}),
    ...sessionBody,
    configOptions,
  }),
  // A new session starts empty; a resumed or forked one reports its size in the scenario's `updates`.
  sessionUpdates: (kind) => (kind === "newSession" ? [commands, usage0] : [commands]),
  setConfig: ({ configId, value }) => {
    const option = configOptions.find((o) => o.id === configId);
    if (option) option.currentValue = value;
    return {
      result: { configOptions },
      updates: [{ sessionUpdate: "config_option_update", configOptions }, commands],
    };
  },
  hookDelayMs: 20,
  hookHeaders: () =>
    process.env.BROWNIE_AGENT_TOKEN
      ? { authorization: `Bearer ${process.env.BROWNIE_AGENT_TOKEN}` }
      : {},
});
