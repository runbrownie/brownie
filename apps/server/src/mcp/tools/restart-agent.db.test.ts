import { agentMentionOf, mentionOf } from "@brownie/shared/mentions";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { TURN_CUT_OFF } from "../../agents/notices.ts";
import { agentDoc, docAt, setAgentDoc } from "../../agents/testing/config-agents.ts";
import { ev, FakeDriver } from "../../agents/testing/fake-driver.ts";
import { makeTestApp, runtimeOf, signUp } from "../../test/helpers.ts";
import { testRef } from "../../test/principals.ts";
import { callTool, mcpCall } from "../testing/mcp-client.ts";

// I7 §9.1: restart_agent(target, note?, force?), for persistent agents only.
let h: Awaited<ReturnType<typeof makeTestApp>>;
let drv: FakeDriver;
let url: string;
let cookie: string;
const ids: Record<string, string> = {};
const tok: Record<string, string> = {};

beforeEach(async () => {
  drv = new FakeDriver();
  h = await makeTestApp({ harnesses: { claude: { driver: drv } } });
  url = `http://127.0.0.1:${h.app.agentListener.port}`;
  cookie = (await signUp(h.app, { handle: "or" })).cookie;
  for (const handle of ["lead", "dev", "qa"]) {
    ids[handle] = (await h.seedAgent({ handle })).id;
    tok[handle] = h.app.agentTokens.mint(ids[handle] as string).token;
  }
  // A spawned report of lead, and dev and kid are lead's reports.
  ids.kid = (await h.seedAgent({ handle: "kid" })).id;
  tok.kid = h.app.agentTokens.mint(ids.kid as string).token;
  await h.sql`update agents set kind = 'ephemeral', reports_to = ${ids.lead as string} where id = (select id from principals where handle = 'kid')`;
  await h.sql`update agents set reports_to = ${ids.lead as string} where id = (select id from principals where handle = 'dev')`;
});
afterEach(() => h.close());

const text = (r: { content: { text: string }[] }) => r.content[0]?.text ?? "";
const call = async (who: string, args: object) => {
  const r = await callTool(url, tok[who] as string, "restart_agent", args);
  return {
    err: r.isError === true,
    text: text(r),
    json: r.isError ? undefined : JSON.parse(text(r)),
  };
};
const names = async (who: string) =>
  (
    (await mcpCall(url, tok[who] as string, "tools/list", {})).json.result.tools as {
      name: string;
    }[]
  ).map((t) => t.name);
const post = (url: string, payload: Record<string, unknown>) =>
  h.app.inject({ method: "POST", url, headers: { cookie }, payload });
/** The processes the driver has started for an agent, in order. */
const startsOf = (handle: string) => drv.starts.filter((p) => p.spec.agentId === ids[handle]);
/** What a process was sent, as [from, body] pairs in order. */
const delivered = (p: { sent: { from: string; body: string }[][] }) =>
  p.sent.flat().map((m) => [handleOf(m.from), m.body]);
/** An envelope sender is a mention; the test reads its handle. */
const handleOf = (from: string) => from.replace(/^<@[0-9a-z]{8}\|(.+)>$/, "@$1");
/** A report of lead that is running with a turn open (a cut restart interrupts it). */
async function runningMidTurn(handle: string) {
  await post("/api/messages", { to: [h.seededRef(handle)], body: "work", urgent: false });
  const p = startsOf(handle).at(-1);
  if (!p) throw new Error("never started");
  p.emit(ev.session(), ev.turn());
  await (await runtimeOf(h.app, handle))?.settled();
  return p;
}

test("restart_agent is listed for persistent agents and not for a spawned one", async () => {
  expect(await names("lead")).toContain("restart_agent");
  expect(await names("kid")).not.toContain("restart_agent");
  const r = await mcpCall(url, tok.kid as string, "tools/call", {
    name: "restart_agent",
    arguments: { target: "dev" },
  });
  expect(r.json.error ?? r.json.result?.isError).toBeTruthy();
});

test("a direct report, spawned ones included, is restarted; a hibernated one reports not_running", async () => {
  expect(await call("lead", { target: "@dev" })).toMatchObject({
    err: false,
    json: { target: expect.stringMatching(/^<@[0-9a-z]{8}\|dev>$/), status: "not_running" },
  });
  expect(await call("lead", { target: "kid" })).toMatchObject({
    json: { target: expect.stringMatching(/^<@[0-9a-z]{8}\|kid>$/), status: "not_running" },
  });
});

test("a non-report is refused, and is not restarted", async () => {
  expect(await call("lead", { target: "qa" })).toMatchObject({
    err: true,
    text: "@qa isn't one of your direct reports.",
  });
  expect(await call("dev", { target: "lead" })).toMatchObject({
    err: true,
    text: "@lead isn't one of your direct reports.",
  });
});

/** Makes `lead` the Chief of Staff of the signed-in human, who may be disabled. */
async function leadIsChiefOfStaff(ownerDisabled = false) {
  await h.sql`update agents set chief_of_staff = true, reports_to = (select id from principals where handle = 'or') where id = (select id from principals where handle = 'lead')`;
  if (ownerDisabled)
    await h.sql`update users set disabled_at = now() where id = (select id from principals where handle = 'or')`;
}

test.each([
  ["a regular agent is refused a non-report", "regular", false],
  ["a Chief of Staff of an enabled owner reaches any live agent", "cos", true],
  ["a Chief of Staff of a disabled owner is refused like a regular agent", "disabled", false],
] as const)("restart a non-report: %s", async (_name, kind, allowed) => {
  if (kind !== "regular") await leadIsChiefOfStaff(kind === "disabled");
  const r = await call("lead", { target: "qa" });
  if (allowed)
    expect(r).toMatchObject({
      err: false,
      json: { target: expect.stringMatching(/^<@[0-9a-z]{8}\|qa>$/), status: "not_running" },
    });
  else expect(r).toMatchObject({ err: true, text: "@qa isn't one of your direct reports." });
});

test("the caller can't restart itself, even as a Chief of Staff", async () => {
  await leadIsChiefOfStaff();
  expect(await call("lead", { target: "@lead" })).toMatchObject({
    err: true,
    text: "Your config changes apply when you're idle; you can't restart yourself.",
  });
});

test("an archived report gets the messaging sentence and is not restarted", async () => {
  await h.sql`update agents set archived_at = now() where id = (select id from principals where handle = 'dev')`;
  expect(await call("lead", { target: "dev" })).toMatchObject({
    err: true,
    text: "@dev is archived and can't receive messages.",
  });
  expect(startsOf("dev")).toHaveLength(0);
});

// Only an ephemeral agent can be terminated (a schema rule), so a terminated report is a spawned one.
test("a terminated report gets the messaging sentence and is not restarted", async () => {
  await h.sql`update agents set terminated_at = now() where id = (select id from principals where handle = 'kid')`;
  expect(await call("lead", { target: "kid" })).toMatchObject({
    err: true,
    text: "@kid was terminated and can't receive messages.",
  });
  expect(startsOf("kid")).toHaveLength(0);
});

test("a cut restart delivers the note from the caller after the restart notice", async () => {
  const p = await runningMidTurn("dev");
  expect(await call("lead", { target: "dev", note: "Rerun the tests." })).toMatchObject({
    json: { target: expect.stringMatching(/^<@[0-9a-z]{8}\|dev>$/), status: "restarting" },
  });
  p.emit(ev.end()); // the turn ends: the stop begins and the exit makes the attempt
  await (await runtimeOf(h.app, "dev"))?.settled();
  const next = startsOf("dev").at(-1);
  expect(next).not.toBe(p);
  const got = delivered(next as (typeof drv.starts)[number]);
  // Task 15b: the cut turn's nudge leads, then the restart notice, then the caller's note.
  expect(got).toEqual([
    ["@brownie", TURN_CUT_OFF],
    [
      "@brownie",
      expect.stringContaining(
        `Restarted by ${agentMentionOf({ ref: testRef(ids.lead as string), handle: "lead" })}`,
      ),
    ],
    ["@lead", "Rerun the tests."],
  ]);
});

test("restart_agent with a note names its target by mention and returns no warnings", async () => {
  await runningMidTurn("dev");
  const dev = agentMentionOf({ ref: testRef(ids.dev as string), handle: "dev" });
  const r = await call("lead", { target: dev, note: "Rerun the tests." });
  expect(r.err).toBe(false);
  expect(r.json.warnings).toBeUndefined();
});

test("an errored report with a note restarts, resumes its session, and gets the notice then the note", async () => {
  await post("/api/messages", { to: [h.seededRef("dev")], body: "start", urgent: false });
  startsOf("dev")
    .at(-1)
    ?.emit(...ev.fullTurn("sess-old"));
  const rt = await runtimeOf(h.app, "dev");
  await rt?.settled();
  await rt?.hibernate("apply_changes");
  await rt?.settled();
  await post("/api/messages", { to: [h.seededRef("dev")], body: "again", urgent: false });
  startsOf("dev")
    .at(-1)
    ?.emit({ type: "error", source: "resume", message: "API Error: 500 overloaded" });
  await rt?.settled();
  expect(rt?.live().status).toBe("errored");
  const before = startsOf("dev").length;
  expect(await call("lead", { target: "dev", note: "Rerun the tests." })).toMatchObject({
    err: false,
    json: { target: expect.stringMatching(/^<@[0-9a-z]{8}\|dev>$/), status: "restarting" },
  });
  await rt?.settled();
  expect(startsOf("dev")).toHaveLength(before + 1);
  const next = startsOf("dev").at(-1) as (typeof drv.starts)[number];
  expect(next.opts.resumeSessionId).toBe("sess-old");
  // The message that was pending when it errored is delivered too, between the notice and the note.
  expect(delivered(next)).toEqual([
    [
      "@brownie",
      `Restarted by ${agentMentionOf({ ref: testRef(ids.lead as string), handle: "lead" })} after an error.`,
    ],
    ["@or", "again"],
    ["@lead", "Rerun the tests."],
  ]);
  expect(next.sent).toHaveLength(1); // one batch: the note did not arrive as a second turn
});

test("an errored report whose restart is refused up front gets no note", async () => {
  // The row is read fresh by the runtime (as the task-lifecycle test does), so an errored status is set in the db.
  await h.sql`update agents set status = 'errored', last_error = 'boom', error_kind = 'resume_unrecoverable' where id = (select id from principals where handle = 'dev')`;
  const r = await call("lead", { target: "dev", note: "Rerun the tests." });
  expect(r).toMatchObject({ err: true });
  const rows = await h.sql`select 1 from messages where body = 'Rerun the tests.'`;
  expect(rows).toHaveLength(0);
});

test("a refused restart (background work and no force) restarts nothing and sends no note", async () => {
  await post("/api/messages", { to: [h.seededRef("dev")], body: "hi", urgent: false });
  startsOf("dev")
    .at(-1)
    ?.emit(...ev.fullTurn(), ev.background([{ taskId: "t1", description: "pnpm test" }]));
  await (await runtimeOf(h.app, "dev"))?.settled();
  const before = startsOf("dev").length;
  const r = await call("lead", { target: "dev", note: "Rerun the tests." });
  expect(r).toMatchObject({ err: true });
  expect(r.text).toContain("pass force: true");
  expect(startsOf("dev")).toHaveLength(before);
  expect(startsOf("dev").at(-1)?.exited).toBe(false);
  expect(
    startsOf("dev")
      .at(-1)
      ?.sent.flat()
      .map((m) => handleOf(m.from)),
  ).not.toContain("@lead");
});

test("force: true restarts the report with its background work stopped, and the note follows", async () => {
  await post("/api/messages", { to: [h.seededRef("dev")], body: "hi", urgent: false });
  startsOf("dev")
    .at(-1)
    ?.emit(...ev.fullTurn(), ev.background([{ taskId: "t1", description: "pnpm test" }]));
  await (await runtimeOf(h.app, "dev"))?.settled();
  expect(
    await call("lead", { target: "dev", note: "Rerun the tests.", force: true }),
  ).toMatchObject({
    json: { target: expect.stringMatching(/^<@[0-9a-z]{8}\|dev>$/), status: "restarting" },
  });
  await (await runtimeOf(h.app, "dev"))?.settled();
  const next = startsOf("dev").at(-1) as (typeof drv.starts)[number];
  expect(delivered(next).at(-1)).toEqual(["@lead", "Rerun the tests."]);
});

test("a resolver failure (a broken config) still restarts the report and records the restart", async () => {
  const p = await runningMidTurn("dev");
  vi.spyOn(h.app.resolver, "effective").mockRejectedValueOnce(new Error("config is broken"));
  expect(await call("lead", { target: "dev" })).toMatchObject({
    json: { target: expect.stringMatching(/^<@[0-9a-z]{8}\|dev>$/), status: "restarting" },
  });
  p.emit(ev.end());
  await (await runtimeOf(h.app, "dev"))?.settled();
  const events = (await h.app.store.after(ids.dev as string, 0, 1000)).map((e) => e.event);
  expect(events).toContainEqual({
    type: "control",
    cmd: "restart",
    by: mentionOf(testRef(ids.lead as string)),
  });
});

test("a hibernated report: the note wakes it, and it is the first message it gets", async () => {
  expect(await call("lead", { target: "dev", note: "Start on the plan." })).toMatchObject({
    json: { status: "not_running" },
  });
  await (await runtimeOf(h.app, "dev"))?.settled();
  const started = startsOf("dev").at(-1);
  expect(started && delivered(started)).toEqual([["@lead", "Start on the plan."]]);
});

test("a note over 64 KB is refused by the input schema and the report is not restarted", async () => {
  const r = await call("lead", { target: "dev", note: "x".repeat(64 * 1024 + 1) });
  expect(r.err).toBe(true);
  expect(startsOf("dev")).toHaveLength(0);
});

test("a refused note is surfaced in the result, and the restart still happened", async () => {
  const p = await runningMidTurn("dev");
  vi.spyOn(h.app.router, "send").mockResolvedValueOnce({
    results: [
      {
        to: "@dev",
        status: "refused",
        reason: "@dev is archived and can't receive messages.",
        code: "agent_archived",
      },
    ],
  } as never);
  const r = await call("lead", { target: "dev", note: "Rerun the tests." });
  expect(r).toMatchObject({
    err: false,
    json: {
      status: "restarting",
      note_delivered: false,
      note_error: "Your note wasn't delivered: @dev is archived and can't receive messages.",
    },
  });
  p.emit(ev.end());
  await (await runtimeOf(h.app, "dev"))?.settled();
  expect(startsOf("dev").at(-1)).not.toBe(p);
});

test("a note whose recipient can't be started is reported as queued, in a fixed sentence", async () => {
  const p = await runningMidTurn("dev");
  vi.spyOn(h.app.router, "send").mockResolvedValueOnce({
    results: [
      { to: "@dev", kind: "agent", status: "start_failed", id: "m1", note: "/secret/path boom" },
    ],
  } as never);
  const r = await call("lead", { target: "dev", note: "Rerun the tests." });
  expect(r.json).toMatchObject({
    status: "restarting",
    note_delivered: false,
    note_error: expect.stringMatching(
      /^Your note is queued, but <@[0-9a-z]{8}\|dev> couldn't be started\.$/,
    ),
  });
  p.emit(ev.end());
  await (await runtimeOf(h.app, "dev"))?.settled();
});

test("an idle report: the restart notice comes before the note on the next process", async () => {
  await post("/api/messages", { to: [h.seededRef("dev")], body: "hi", urgent: false });
  const p = startsOf("dev").at(-1);
  p?.emit(...ev.fullTurn());
  await (await runtimeOf(h.app, "dev"))?.settled();
  // A hand edit of agent.yaml (seeded as JSON, which is YAML) changes the model the next start uses.
  const file = docAt(h.db, h.seededRef("dev"), "agent.yaml");
  await setAgentDoc(file, JSON.stringify({ ...JSON.parse(await agentDoc(file)), model: "opus" }));
  const r = await call("lead", { target: "dev", note: "Pick up the new model." });
  expect(r.json).toMatchObject({ status: "restarted_idle" });
  await (await runtimeOf(h.app, "dev"))?.settled();
  const next = startsOf("dev").at(-1);
  expect(next).not.toBe(p);
  expect(delivered(next as (typeof drv.starts)[number])).toEqual([
    ["@brownie", expect.stringContaining("model")],
    ["@lead", "Pick up the new model."],
  ]);
});

test("restart_pending: the note goes to the running process; the restart follows once idle", async () => {
  await post("/api/messages", { to: [h.seededRef("dev")], body: "hi", urgent: false });
  const p = startsOf("dev").at(-1);
  p?.emit(
    ...ev.fullTurn(),
    ev.background([{ taskId: "t1" }]),
    ev.background([]),
    ev.taskFinished("t1"),
  );
  await (await runtimeOf(h.app, "dev"))?.settled();
  const r = await call("lead", { target: "dev", note: "After the task." });
  expect(r).toMatchObject({ json: { status: "restart_pending" } });
  expect(r.json.note).toContain("restarts in a moment");
  expect(r.json.note_delivered).toBeUndefined();
  // The note is an ordinary message from the caller, sent to the running process (no restart yet). It reaches the
  // process through the runtime's delivery job, after the tool has answered: waited for, not read once.
  await vi.waitFor(() =>
    expect(
      startsOf("dev")
        .at(-1)
        ?.sent.flat()
        .map((m) => handleOf(m.from)),
    ).toContain("@lead"),
  );
});

test("restart_agent by plain handle warns; by its mention it does not", async () => {
  const [dev] = await h.sql`select ref from principals where handle = 'dev'`;
  const mentioned = await call("lead", { target: `<@${dev?.ref}|stale>` });
  expect(mentioned.json).toMatchObject({
    target: expect.stringMatching(/^<@[0-9a-z]{8}\|dev>$/),
    status: "not_running",
  });
  expect(mentioned.json).not.toHaveProperty("warnings");
  const plain = await call("lead", { target: "dev" });
  expect(plain.json.warnings).toEqual([
    `Plain mention detected: @dev was resolved to <@${dev?.ref}|dev>. Mention as <@ref|handle>.`,
  ]);
});

test("a person named by their full mention reads as their handle in the refusal", async () => {
  const [or] = await h.sql`select ref from principals where handle = 'or'`;
  const r = await call("lead", { target: `<@${or?.ref}|or>` });
  expect(r).toMatchObject({ err: true, text: "@or isn't one of your direct reports." });
});

// Viewport spec §5.6: a restart under a takeover would stop the process under the human driving its browser.
test("restart_agent is refused during a takeover, sends no note and restarts nothing", async () => {
  await post("/api/messages", { to: [h.seededRef("dev")], body: "hi", urgent: false });
  startsOf("dev")
    .at(-1)
    ?.emit(...ev.fullTurn());
  const rt = await runtimeOf(h.app, "dev");
  await rt?.settled();
  await rt?.beginTakeover({ by: "<@orref01>", name: "Or" });
  const before = startsOf("dev").length;
  const r = await call("lead", { target: "dev", note: "Rerun the tests.", force: true });
  expect(r).toMatchObject({ err: true, text: "Or has @dev's browser; hand back first." });
  expect(startsOf("dev")).toHaveLength(before);
  expect(startsOf("dev").at(-1)?.exited).toBe(false);
  expect(await h.sql`select 1 from messages where body = 'Rerun the tests.'`).toHaveLength(0);
  expect(rt?.takenOver()).toBe(true);
});

test("restart_agent of an errored report under a takeover is refused before its note is sent", async () => {
  await post("/api/messages", { to: [h.seededRef("dev")], body: "start", urgent: false });
  startsOf("dev")
    .at(-1)
    ?.emit({ type: "error", source: "resume", message: "API Error: 500 overloaded" });
  const rt = await runtimeOf(h.app, "dev");
  await rt?.settled();
  expect(rt?.live().status).toBe("errored");
  await rt?.beginTakeover({ by: "<@orref01>", name: "Or" });
  const before = startsOf("dev").length;
  const r = await call("lead", { target: "dev", note: "Rerun the tests." });
  expect(r).toMatchObject({ err: true, text: "Or has @dev's browser; hand back first." });
  await rt?.settled();
  expect(startsOf("dev")).toHaveLength(before);
  expect(await h.sql`select 1 from messages where body = 'Rerun the tests.'`).toHaveLength(0);
});

// Spec §6.2: a refused restart is one failed row in the owner's chat; an unknown ref the agent typed (in the target or
// in a note's mention) is never stored, as for every other tool.
test.each([
  ["the target", (ref: string) => ({ target: `<@${ref}>` })],
  ["a note's mention", (ref: string) => ({ target: "@dev", note: `ping <@${ref}>` })],
])("a Chief of Staff's refused restart never stores an unknown ref from %s", async (_, args) => {
  await leadIsChiefOfStaff();
  const unknown = "zq9xk2mw";
  const r = await call("lead", args(unknown));
  expect(r.err).toBe(true);
  expect(r.text).toContain(unknown);
  const rows = await h.sql<{ action: { verb: string; failed: boolean; reason: string } }[]>`
    select action from messages where notice = 'chat_action'`;
  expect(rows.map((x) => x.action)).toMatchObject([
    {
      verb: "agent_restarted",
      failed: true,
      reason: "A mention in the text isn't anyone on this team.",
    },
  ]);
  expect(JSON.stringify(rows)).not.toContain(unknown);
});
