import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ev, FakeDriver, type FakeProcess } from "../agents/testing/fake-driver.ts";
import { DriveFs } from "../drive/drive-fs.ts";
import type { AgentRecord } from "../principals/principal-store.ts";
import { agentRowOf, makeTestApp, runtimeOf } from "../test/helpers.ts";
import { claudeProjectDir, codexRollout, completeTurn } from "./testing.ts";

// Spec §6.2: Start over keeps the broken conversation as an ended session, against real Postgres and the fake driver.
let t: Awaited<ReturnType<typeof makeTestApp>>;
let driver: FakeDriver;
let cookie: string;
let or: { id: string; name: string };

beforeEach(async () => {
  driver = new FakeDriver();
  t = await makeTestApp({ harnesses: { claude: { driver }, codex: { driver } } });
  const me = await t.signUpUser({ handle: "or", name: "Or" });
  cookie = me.cookie;
  or = { id: me.user.id, name: me.user.name };
});
afterEach(() => {
  vi.restoreAllMocks();
  return t.close();
});

const post = (ref: string, headers: Record<string, string> = { cookie }) =>
  t.app.inject({ method: "POST", url: `/api/agents/${ref}/start-over`, headers });

const SID = "sess-old";
const put = async (file: string, content: string) => {
  await t.drive.write(file, Buffer.from(content));
};
const read = async (file: string) => (await t.drive.read(file))?.body.toString("utf8");
const exists = async (p: string) => (await t.drive.stat(p)) !== undefined;

/**
 * An agent that ran a turn on `SID` (its session file, and a sidecar, in its drive folder), was messaged "again", and
 * then failed to resume it: errored `resume_unrecoverable`, "again" still pending. `file` is relative to `folder`.
 */
async function brokenMain(o: { handle?: string; codex?: boolean; keepProcess?: boolean } = {}) {
  const handle = o.handle ?? "dev";
  await t.seedAgent({ handle, ...(o.codex ? { harness: "codex" as const } : {}) });
  const main = (await agentRowOf(t.app, handle)) as AgentRecord;
  // The agent's drive folder; its cwd on its runner keys Claude's project folder.
  const folder = `/agents/${main.ref}`;
  const cwd = t.seededWorkdir(handle);
  await completeTurn(t, driver, { handle, ref: main.ref, cookie, sessionId: SID });
  const rt = await runtimeOf(t.app, handle);
  if (!rt) throw new Error("no runtime");
  let file: string;
  if (o.codex) {
    file = path.join(".codex-home", "sessions", "2026", "12", "10", `rollout-x-${SID}.jsonl`);
    await put(path.join(folder, file), codexRollout("turn-1"));
  } else {
    file = path.join(
      path.relative(folder, claudeProjectDir(path.join(folder, ".claude-config"), cwd)),
      `${SID}.jsonl`,
    );
    await put(path.join(folder, file), '{"type":"user"}\n');
    await put(path.join(folder, file.replace(/\.jsonl$/, ""), "subagents", "a.jsonl"), "sub\n");
  }
  await rt.hibernate("apply_changes");
  await rt.settled();
  await t.app.router.send({ userId: or.id, handle: "or" }, [`<@${main.ref}>`], "again", false);
  const p = (await vi.waitFor(() => {
    const last = driver.startsOf(handle).at(-1);
    if (!last || driver.startsOf(handle).length < 2) throw new Error("not restarted");
    return last;
  })) as FakeProcess;
  if (o.keepProcess) p.emitExitOnStop = false;
  p.emit({
    type: "error",
    source: "resume",
    message: `No conversation found with session ID ${SID}`,
  });
  await rt.settled();
  expect(rt.live().status).toBe("errored");
  expect(rt.live().errorKind).toMatch(/^resume/); // Codex words the loss differently
  return { main, rt, folder, file, p, handle };
}

const exOf = async (mainId: string) => {
  const [r] = await t.sql<{ id: string; ref: string; handle: string }[]>`
    select a.id, p.ref, p.handle from agents a join principals p on p.id = a.id
    where a.reports_to = ${mainId} and a.kind = 'session'`;
  if (!r) throw new Error("no ex-main");
  return r;
};
const seqs = async (agentId: string) =>
  (
    await t.sql<
      { seq: number }[]
    >`select seq from session_events where agent_id = ${agentId} order by seq`
  ).map((r) => r.seq);

test("Start over moves the old events and turns to an ended session; main's next seq continues after the marker", async () => {
  const { main, rt } = await brokenMain();
  const beforeEvents = await seqs(main.id);
  const [counted] = await t.sql<
    { n: number }[]
  >`select count(*)::int as n from turns where agent_id = ${main.id}`;
  const turns = counted?.n ?? 0;
  expect(turns).toBeGreaterThan(0);
  const published: { seq: number; event: { type: string } }[] = [];
  const unsubscribe = t.app.bus.subscribe(main.id, (m) => {
    if (m.type === "session_event") published.push(m.event);
  });
  const res = await post(main.ref);
  unsubscribe();
  expect(res.statusCode).toBe(202);
  await rt.settled();
  const ex = await exOf(main.id);
  expect(res.json()).toEqual({ endedSession: ex.ref });
  // The live event is the marker itself, not whatever main's last event is.
  expect(published.find((e) => e.event.type === "session_reset")?.seq).toBe(
    Math.max(...beforeEvents) + 1,
  );
  expect(await seqs(ex.id)).toEqual(beforeEvents);
  const [marker] = await t.sql<{ seq: number; payload: Record<string, unknown> }[]>`
    select seq, payload from session_events where agent_id = ${main.id} and type = 'session_reset'`;
  expect(marker?.seq).toBe(Math.max(...beforeEvents) + 1);
  expect(marker?.payload).toMatchObject({ endedSession: ex.ref });
  const turnsOf = (id: string) => t.sql`select id from turns where agent_id = ${id}`;
  expect(await turnsOf(main.id)).toHaveLength(0);
  expect(await turnsOf(ex.id)).toHaveLength(turns);
  // The attempt's process started, and main keeps appending after the marker.
  const p = driver.startsOf("dev").at(-1) as FakeProcess;
  p.emit(...ev.fullTurn("sess-new"));
  await rt.settled();
  const after = await seqs(main.id);
  expect(after[0]).toBe(marker?.seq);
  expect(Math.min(...after)).toBeGreaterThan(Math.max(...beforeEvents));
  expect(after.length).toBeGreaterThan(1);
  // Main's Session view starts at the marker: nothing earlier to load, and a page before it is empty.
  const events = async (qs: string) =>
    (
      await t.app.inject({
        method: "GET",
        url: `/api/agents/${main.ref}/events?${qs}`,
        headers: { cookie },
      })
    ).json() as { events: { seq: number }[]; hasMore: { before: boolean; after: boolean } };
  const tail = await events("limit=100");
  expect(tail.events[0]?.seq).toBe(marker?.seq);
  expect(tail.hasMore.before).toBe(false);
  const below = await events(`before=${marker?.seq}&limit=100`);
  expect(below.events).toEqual([]);
  expect(below.hasMore.before).toBe(false);
  const top = await events(`before=${(marker?.seq ?? 0) + 1}&limit=1`);
  expect(top.events.map((e) => e.seq)).toEqual([marker?.seq]);
  expect(top.hasMore.before).toBe(false);
});

test("the ex-main is ended by the human, was main until now, and holds the old session id", async () => {
  const { main } = await brokenMain();
  expect((await post(main.ref)).statusCode).toBe(202);
  const ex = await exOf(main.id);
  const [r] = await t.sql`
    select a.session_id, a.archived_by, a.started_by, a.started_from, a.error_kind, a.last_error, a.session_name,
      (a.was_main_until = a.archived_at) as same, a.archived_at is not null as ended, a.archived_at <= now() as past
    from agents a where a.id = ${ex.id}`;
  expect(r).toMatchObject({
    session_id: SID,
    archived_by: or.id,
    started_by: null,
    started_from: null,
    error_kind: "resume_unrecoverable",
    session_name: null,
    same: true,
    ended: true,
    past: true,
  });
  expect(ex.handle).toMatch(/^dev-/);
  const [m] = await t.sql`select session_id, status, error_kind from agents where id = ${main.id}`;
  expect(m).toMatchObject({ session_id: null, error_kind: null });
});

test("Start over moves main's transcript to the ended session atomically", async () => {
  const { main, folder, file } = await brokenMain();
  const move = vi.spyOn(t.drive, "move");
  expect((await post(main.ref)).statusCode).toBe(202);
  const ex = await exOf(main.id);
  const moved = path.join(
    folder,
    `.claude-config-${ex.ref}`,
    file.replace(/^\.claude-config\//, ""),
  );
  // One server-side move each for the transcript and its sidecar folder, never a copy and a delete.
  expect(move.mock.calls.map(([from, to]) => [from, to])).toEqual([
    [path.join(folder, file), moved],
    [path.join(folder, file.replace(/\.jsonl$/, "")), moved.replace(/\.jsonl$/, "")],
  ]);
  expect(await exists(path.join(folder, file))).toBe(false);
  expect(await exists(path.join(folder, file.replace(/\.jsonl$/, "")))).toBe(false);
  expect(await read(moved)).toBe('{"type":"user"}\n');
  expect(await read(path.join(moved.replace(/\.jsonl$/, ""), "subagents", "a.jsonl"))).toBe(
    "sub\n",
  );
  // The ended session shares main's memory folder, as any session does.
  expect(await t.drive.stat(path.join(path.dirname(moved), "memory"))).toMatchObject({
    kind: "link",
    linkTarget: path.join(folder, path.dirname(file), "memory"),
  });
});

test("the Codex rollout moves to the ex-main's CODEX_HOME", async () => {
  const { main, folder, file } = await brokenMain({ handle: "cx", codex: true });
  expect((await post(main.ref)).statusCode).toBe(202);
  const ex = await exOf(main.id);
  expect(await exists(path.join(folder, file))).toBe(false);
  expect(
    await read(path.join(folder, file.replace(/^\.codex-home\//, `.codex-home-${ex.ref}/`))),
  ).toBe(codexRollout("turn-1"));
});

test("pending messages become main's first turn of a fresh conversation (no resume)", async () => {
  const { main, rt, handle } = await brokenMain();
  const before = driver.startsOf(handle).length;
  expect((await post(main.ref)).statusCode).toBe(202);
  await rt.settled();
  expect(driver.startsOf(handle)).toHaveLength(before + 1);
  const p = driver.startsOf(handle).at(-1) as FakeProcess;
  expect(p.opts.resumeSessionId).toBeUndefined();
  expect(p.sent[0]?.map((m) => m.body)).toEqual(["again"]);
});

test("a failed file move is logged and leaves main started over", async () => {
  const { main, rt, handle } = await brokenMain();
  vi.spyOn(DriveFs.prototype, "move").mockRejectedValue(new Error("disk says no"));
  const warn = vi.spyOn(t.app.log, "warn");
  const before = driver.startsOf(handle).length;
  expect((await post(main.ref)).statusCode).toBe(202);
  await rt.settled();
  expect(warn).toHaveBeenCalledWith(
    expect.objectContaining({ err: expect.any(Error) }),
    "start over: moving the session file failed",
  );
  const ex = await exOf(main.id);
  expect((await t.sql`select session_id from agents where id = ${main.id}`)[0]).toMatchObject({
    session_id: null,
  });
  expect(ex.id).toBeDefined();
  expect(driver.startsOf(handle)).toHaveLength(before + 1);
});

test("Start over on a healthy main, on a session or by an agent is refused", async () => {
  await t.seedAgent({ handle: "ok" });
  const ok = (await agentRowOf(t.app, "ok")) as AgentRecord;
  const healthy = await post(ok.ref);
  expect(healthy.statusCode).toBe(409);
  expect(healthy.json().error.code).toBe("reset_not_allowed");

  const p = await completeTurn(t, driver, { handle: "ok", ref: ok.ref, cookie, sessionId: "s" });
  const started = await t.app.sessions.start({
    agent: ok,
    starter: { kind: "human", id: or.id },
    from: "empty",
    name: "side",
  });
  const onSession = await post(started.session.ref);
  expect(onSession.statusCode).toBe(409);
  expect(onSession.json().error.code).toBe("reset_not_allowed");

  const token = p.spec.env.BROWNIE_AGENT_TOKEN as string;
  const byAgent = await post(ok.ref, { authorization: `Bearer ${token}` });
  expect(byAgent.statusCode).toBe(401);
  // Nothing was made by the refusals.
  expect(await t.sql`select id from agents where was_main_until is not null`).toHaveLength(0);
});

test("Start over while the failed process is still exiting moves the file only after it exited", async () => {
  const { main, rt, folder, file, p } = await brokenMain({ keepProcess: true });
  p.holdStop = true;
  const pending = post(main.ref);
  // The request waits for the exit: nothing moved, no ex-main yet.
  await new Promise((r) => setTimeout(r, 100));
  expect(await exists(path.join(folder, file))).toBe(true);
  expect(await t.sql`select id from agents where was_main_until is not null`).toHaveLength(0);
  p.releaseStop();
  p.exit(0);
  const res = await pending;
  expect(res.statusCode).toBe(202);
  await rt.settled();
  expect(await exists(path.join(folder, file))).toBe(false);
  const ex = await exOf(main.id);
  expect(await exists(path.join(folder, `.claude-config-${ex.ref}`))).toBe(true);
});

test("after Start over, a message to the ex-main is redirected to main with the ended note; main's pending messages and tasks stay main's", async () => {
  const { main, rt } = await brokenMain();
  expect((await post(main.ref)).statusCode).toBe(202);
  await rt.settled();
  const ex = await exOf(main.id);
  const res = await t.app.inject({
    method: "POST",
    url: "/api/messages",
    headers: { cookie },
    payload: { to: [ex.ref], body: "Still there?", urgent: false },
  });
  expect(res.statusCode).toBe(202);
  expect(res.json().results[0]).toMatchObject({
    status: "queued",
    note: expect.stringContaining("has ended; delivered to"),
  });
  const rows = await t.sql<{ to_id: string; redirected_from: string | null; body: string }[]>`
    select to_id, redirected_from, body from messages where body in ('again', 'Still there?') order by created_at`;
  expect(rows).toEqual([
    expect.objectContaining({ to_id: main.id, redirected_from: null, body: "again" }),
    expect.objectContaining({ to_id: main.id, redirected_from: ex.id, body: "Still there?" }),
  ]);
});
