import path from "node:path";
import { HARNESSES } from "@brownie/shared";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ev, FakeDriver, type FakeProcess } from "../../agents/testing/fake-driver.ts";
import {
  claudeProjectDir,
  claudeSession,
  completeTurn,
  driveConfigOf,
  putDriveFile,
  unfinishedSession,
} from "../../sessions/testing.ts";
import { agentRowOf, makeTestApp, runtimeOf } from "../../test/helpers.ts";
import { callTool, mcpCall } from "../testing/mcp-client.ts";

// B2 §7.2: start_session(name, brief) for a live persistent agent (not a Chief of Staff) and for a session.
let t: Awaited<ReturnType<typeof makeTestApp>>;
let driver: FakeDriver;
let cookie: string;
let url: string;
let lead: FakeProcess;

beforeEach(async () => {
  driver = new FakeDriver();
  t = await makeTestApp({ harnesses: { claude: { driver }, codex: { driver } } });
  url = `http://127.0.0.1:${t.app.agentListener.port}`;
  cookie = (await t.signUpUser({ handle: "or", name: "Or" })).cookie;
  await t.seedAgent({ handle: "cpo" });
  lead = await completeTurn(t, driver, {
    handle: "cpo",
    ref: t.seededRef("cpo"),
    cookie,
    sessionId: "sess-p",
  });
  // The workspace's cwd on its runner, which keys Claude's project folder.
  const cwd = t.seededWorkdir("cpo");
  await putDriveFile(
    t.drive,
    path.join(
      claudeProjectDir(driveConfigOf(t.seededRef("cpo"), ".claude-config"), cwd),
      "sess-p.jsonl",
    ),
    claudeSession("a-1"),
  );
});
afterEach(() => t.close());

const tokenOf = (p: FakeProcess) => p.spec.env.BROWNIE_AGENT_TOKEN as string;
const toolNames = async (token: string) =>
  ((await mcpCall(url, token, "tools/list", {})).json.result.tools as { name: string }[]).map(
    (x) => x.name,
  );
const startSession = async (token: string, args: object) => {
  const r = await callTool(url, token, "start_session", args);
  const text = r.content[0]?.text ?? "";
  return { err: r.isError === true, text, json: r.isError ? undefined : JSON.parse(text) };
};
/** The handle a session named `name` got: its suffix is random, so a test finds the session by its name. */
const handleNamed = async (name: string): Promise<string> => {
  const [r] = await t.sql<{ handle: string }[]>`
    select p.handle from agents a join principals p on p.id = a.id
    where a.session_name = ${name} order by a.created_at desc limit 1`;
  if (!r) throw new Error(`no session named ${name}`);
  return r.handle;
};
const procOf = async (handle: string) => {
  await vi.waitFor(() => {
    if (!driver.startsOf(handle).length) throw new Error(`${handle} not started`);
  });
  return driver.startsOf(handle).at(-1) as FakeProcess;
};

test("start_session creates a session under the caller, forked at its last completed turn, and returns at once while the caller's turn continues", async () => {
  // The caller is mid-turn: a second message opened a turn that is still running.
  await t.app.inject({
    method: "POST",
    url: "/api/messages",
    headers: { cookie },
    payload: { to: [t.seededRef("cpo")], body: "session it", urgent: false },
  });
  await vi.waitFor(() => expect(lead.sent.length).toBeGreaterThan(1));
  lead.emit(ev.turn());
  const rt = await runtimeOf(t.app, "cpo");
  await rt?.settled();
  const r = await startSession(tokenOf(lead), { name: "pricing", brief: "Price it." });
  expect(r.err).toBe(false);
  const session = await agentRowOf(t.app, await handleNamed("pricing"));
  expect(r.json).toEqual({ session: `<@${session?.ref}|${session?.handle}>` });
  expect(rt?.live().turnOpen).toBe(true);
  expect(session).toMatchObject({ kind: "session", reportsTo: lead.spec.agentId });
  // Q79: the parent acted, so the row goes to every human whose message it got in this loop (Or), in this turn.
  const actions = await t.sql<{ from_id: string; action: Record<string, unknown> }[]>`
    select from_id, action from messages where notice = 'chat_action'`;
  expect(actions).toEqual([
    {
      from_id: lead.spec.agentId,
      action: expect.objectContaining({
        verb: "session_started",
        subject: session?.ref,
        actor: { kind: "agent" },
        turnId: expect.any(String),
      }),
    },
  ]);
  const p = await procOf(await handleNamed("pricing"));
  expect(p.opts.fork).toEqual({ snapshotId: expect.any(String) });
  p.emit(ev.session("sess-b"));
  await vi.waitFor(async () =>
    expect((await agentRowOf(t.app, await handleNamed("pricing")))?.sessionId).toBe("sess-b"),
  );
  await vi.waitFor(() => expect(p.sent.length).toBe(1));
  expect(p.sent[0]?.[0]).toMatchObject({
    kind: "message",
    fromKind: "agent",
    from: expect.stringMatching(/\|cpo>$/),
    parts: [expect.objectContaining({ body: "Price it." })],
  });
});

test("a session's start_session makes a sibling under the original and says so", async () => {
  await startSession(tokenOf(lead), { name: "pricing", brief: "Price it." });
  const p = await procOf(await handleNamed("pricing"));
  p.emit(ev.session("sess-b"), ev.turn(), ev.usage(), ev.end());
  await (await runtimeOf(t.app, await handleNamed("pricing")))?.settled();
  const pricing = await agentRowOf(t.app, await handleNamed("pricing"));
  // The workspace's cwd on its runner, which keys Claude's project folder.
  const cwd = t.seededWorkdir("cpo");
  await putDriveFile(
    t.drive,
    path.join(
      claudeProjectDir(driveConfigOf(t.seededRef("cpo"), `.claude-config-${pricing?.ref}`), cwd),
      "sess-b.jsonl",
    ),
    claudeSession("b-1"),
  );
  const r = await startSession(tokenOf(p), { name: "launch", brief: "Launch it." });
  const launch = await agentRowOf(t.app, await handleNamed("launch"));
  expect(launch).toMatchObject({ kind: "session", reportsTo: lead.spec.agentId });
  const cpoRef = t.seededRef("cpo");
  expect(r.json).toEqual({
    session: `<@${launch?.ref}|${launch?.handle}>`,
    note: `<@${launch?.ref}|${launch?.handle}> reports to <@${cpoRef}|cpo>, like you.`,
  });
});

test("a session lists restart_agent and the schedule tools like a persistent agent (Q68), and start_session", async () => {
  await startSession(tokenOf(lead), { name: "pricing", brief: "Price it." });
  const p = await procOf(await handleNamed("pricing"));
  const names = await toolNames(tokenOf(p));
  for (const name of [
    "restart_agent",
    "schedule_message",
    "list_schedules",
    "cancel_schedule",
    "start_session",
  ])
    expect(names, name).toContain(name);
});

test("two sessions named pricing get different handles", async () => {
  const a = await startSession(tokenOf(lead), { name: "pricing", brief: "Price it." });
  const b = await startSession(tokenOf(lead), { name: "pricing", brief: "Again." });
  expect(a.err).toBe(false);
  expect(b.err).toBe(false);
  expect(a.json.session).toMatch(/\|cpo-pricing-[a-z0-9]{5}>$/);
  expect(b.json.session).toMatch(/\|cpo-pricing-[a-z0-9]{5}>$/);
  expect(b.json.session).not.toBe(a.json.session);
});

test("start_session called from a session forks main's file, not the caller's", async () => {
  await startSession(tokenOf(lead), { name: "pricing", brief: "Price it." });
  const p = await procOf(await handleNamed("pricing"));
  p.emit(ev.session("sess-b"), ev.turn(), ev.usage(), ev.end());
  await (await runtimeOf(t.app, await handleNamed("pricing")))?.settled();
  const pricing = await agentRowOf(t.app, await handleNamed("pricing"));
  // The workspace's cwd on its runner, which keys Claude's project folder.
  const cwd = t.seededWorkdir("cpo");
  // The caller's own file has a turn of its own, which the new session must not carry.
  await putDriveFile(
    t.drive,
    path.join(
      claudeProjectDir(driveConfigOf(t.seededRef("cpo"), `.claude-config-${pricing?.ref}`), cwd),
      "sess-b.jsonl",
    ),
    claudeSession("b-1"),
  );
  const r = await startSession(tokenOf(p), { name: "launch", brief: "Launch it." });
  expect(r.err).toBe(false);
  const q = await procOf(await handleNamed("launch"));
  const launch = await agentRowOf(t.app, await handleNamed("launch"));
  const { snapshotId } = q.opts.fork as { snapshotId: string };
  const copy = (
    await t.drive.read(
      path.join(
        claudeProjectDir(driveConfigOf(t.seededRef("cpo"), `.claude-config-${launch?.ref}`), cwd),
        `${snapshotId}.jsonl`,
      ),
    )
  )?.body.toString("utf8");
  expect(copy).toContain('"uuid":"a-1"');
  expect(copy).not.toContain('"uuid":"b-1"');
  expect(launch).toMatchObject({ reportsTo: lead.spec.agentId, startedBy: pricing?.id });
});

test("start_session from main with no completed turn tells the agent to start empty", async () => {
  await t.sql`delete from turns where agent_id = ${lead.spec.agentId}`;
  const refused = await startSession(tokenOf(lead), { name: "pricing", brief: "Price it." });
  expect(refused).toMatchObject({
    err: true,
    text: '@cpo can start sessions from main once it finishes a turn. Call start_session again with from: "empty" to start a fresh session.',
  });
  expect(await t.sql`select id from agents where kind = 'session'`).toEqual([]);
});

test("start_session with an unforkable main refuses, and from: empty starts a fresh session", async () => {
  // The workspace's cwd on its runner, which keys Claude's project folder.
  const cwd = t.seededWorkdir("cpo");
  await putDriveFile(
    t.drive,
    path.join(
      claudeProjectDir(driveConfigOf(t.seededRef("cpo"), ".claude-config"), cwd),
      "sess-p.jsonl",
    ),
    unfinishedSession(),
  );
  const refused = await startSession(tokenOf(lead), { name: "pricing", brief: "Price it." });
  expect(refused).toMatchObject({
    err: true,
    text: 'Couldn\'t start from main. Call start_session again with from: "empty" to start a fresh session.',
  });
  expect(await t.sql`select id from agents where kind = 'session'`).toEqual([]);
  const empty = await startSession(tokenOf(lead), {
    name: "fresh",
    brief: "All the context.",
    from: "empty",
  });
  expect(empty.err).toBe(false);
  const p = await procOf(await handleNamed("fresh"));
  expect(p.opts.fork).toBeUndefined();
  const fresh = await agentRowOf(t.app, await handleNamed("fresh"));
  expect(fresh).toMatchObject({ startedFrom: "empty", startedBy: lead.spec.agentId });
});

test("a Chief of Staff, a spawned agent, or a Codex agent with sessions off doesn't see start_session", async () => {
  const token = tokenOf(lead);
  expect(await toolNames(token)).toContain("start_session");
  await t.sql`update agents set chief_of_staff = true where id = ${lead.spec.agentId}`;
  expect(await toolNames(token)).not.toContain("start_session");
  const boss = await t.seedAgent({ handle: "boss" });
  await t.sql`update agents set chief_of_staff = false, kind = 'ephemeral', reports_to = ${boss.id} where id = ${lead.spec.agentId}`;
  expect(await toolNames(token)).not.toContain("start_session");
  await t.close();

  const off = new FakeDriver();
  t = await makeTestApp({
    harnesses: {
      claude: { driver: off },
      codex: {
        driver: off,
        harnessCapabilities: { ...HARNESSES.codex.capabilities, sessions: false },
      },
    },
  });
  url = `http://127.0.0.1:${t.app.agentListener.port}`;
  const me = await t.signUpUser({ handle: "or2" });
  await t.seedAgent({ handle: "cx", harness: "codex" });
  const cx = await completeTurn(t, off, {
    handle: "cx",
    ref: t.seededRef("cx"),
    cookie: me.cookie,
    sessionId: "thread-1",
  });
  expect(await toolNames(tokenOf(cx))).not.toContain("start_session");
});
