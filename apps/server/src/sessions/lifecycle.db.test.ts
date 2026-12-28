import path from "node:path";
import { type BrownieMessage, renderEnvelopes } from "@brownie/harness";
import type { Actor, ChatPage } from "@brownie/shared";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { OrgRefusedError } from "../agents/errors.ts";
import { notices } from "../agents/notices.ts";
import { ev, FakeDriver, type FakeProcess } from "../agents/testing/fake-driver.ts";
import { insertAgent } from "../agents/testing/rows.ts";
import { callTool, mcpCall } from "../mcp/testing/mcp-client.ts";
import { agentActor } from "../principals/agent-actor.ts";
import type { AgentRecord } from "../principals/principal-store.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { agentRowOf, makeTestApp, runtimeOf } from "../test/helpers.ts";
import {
  claudeProjectDir,
  claudeSession,
  completeTurn,
  driveConfigOf,
  driveTree,
  putDriveFile,
} from "./testing.ts";

// B3 §8.1: ending a session (archive), the confirm protocol and the parent cascade, against real Postgres and the
// scripted harness driver.
let t: Awaited<ReturnType<typeof makeTestApp>>;
let driver: FakeDriver;
let cookie: string;
let or: { id: string; ref: string };
let cpo: AgentRecord;
let url: string;
let parentProc: FakeProcess;

beforeEach(async () => {
  driver = new FakeDriver();
  t = await makeTestApp({ harnesses: { claude: { driver }, codex: { driver } } });
  url = `http://127.0.0.1:${t.app.agentListener.port}`;
  const me = await t.signUpUser({ handle: "or", name: "Or" });
  cookie = me.cookie;
  const [p] = await t.sql<{ ref: string }[]>`select ref from principals where id = ${me.user.id}`;
  or = { id: me.user.id, ref: p?.ref ?? "" };
  await t.seedAgent({ handle: "cpo" });
  cpo = (await agentRowOf(t.app, "cpo")) as AgentRecord;
  parentProc = await completeTurn(t, driver, {
    handle: "cpo",
    ref: t.seededRef("cpo"),
    cookie,
    sessionId: "sess-p",
  });
  await putDriveFile(
    t.drive,
    path.join(claudeProjectDir(driveConfigOf(cpo.ref), t.seededWorkdir("cpo")), "sess-p.jsonl"),
    claudeSession("a-1"),
  );
});
afterEach(() => t.close());

const human = (): Actor => ({ kind: "human", ref: or.ref, handle: "or" });
const tokenOf = (p: FakeProcess) => p.spec.env.BROWNIE_AGENT_TOKEN as string;
const procOf = async (handle: string) => {
  await vi.waitFor(() => {
    if (!driver.startsOf(handle).length) throw new Error(`${handle} not started`);
  });
  return driver.startsOf(handle).at(-1) as FakeProcess;
};
/** A session of cpo started by Or, whose first turn (the brief) has ended. */
async function startSession(name: string) {
  const { session, started } = await t.app.sessions.start({
    agent: cpo,
    from: "main",
    starter: { kind: "human", id: or.id },
    name,
    firstMessage: `Look into ${name}.`,
  });
  await started;
  const p = await procOf(session.handle);
  await vi.waitFor(() => expect(p.sent.length).toBeGreaterThan(0));
  p.emit(ev.session(`sess-${name}`), ev.turn(), ev.usage(), ev.end());
  await (await runtimeOf(t.app, session.handle))?.settled();
  return { session, p };
}
/** `archived_at` as epoch milliseconds (null while live), `archived_by` and `archived_with_parent`. */
const archivedOf = async (id: string) => {
  const [r] = await t.sql<
    { archived_at: number | null; archived_by: string | null; archived_with_parent: boolean }[]
  >`select (extract(epoch from archived_at) * 1000)::float8 as archived_at, archived_by, archived_with_parent
    from agents where id = ${id}`;
  return r;
};
/** `terminated_at` as epoch milliseconds (null while live) and `terminated_by`. */
const terminatedOf = async (id: string) => {
  const [r] = await t.sql<{ terminated_at: number | null; terminated_by: string | null }[]>`
    select (extract(epoch from terminated_at) * 1000)::float8 as terminated_at, terminated_by
    from agents where id = ${id}`;
  return r;
};
/** A spawned agent of `spawnerId`, inserted as a row (it never starts). */
async function spawnedOf(spawnerId: string, handle: string) {
  const id = `id-${handle}`;
  await insertAgent(t.sql, { id, handle, kind: "ephemeral", reportsTo: spawnerId });
  return id;
}
/** The runtime says these agents work (they never started: their rows say hibernated). */
function working(...ids: string[]) {
  const real = t.app.runtimes.statusOf.bind(t.app.runtimes);
  vi.spyOn(t.app.runtimes, "statusOf").mockImplementation((a) =>
    ids.includes(a.id) ? "working" : real(a),
  );
}

test("a session archives itself with archive_agent: archived, archived_by itself, its process stopped, the parent's process untouched", async () => {
  const { session, p } = await startSession("pricing");
  const r = await callTool(url, tokenOf(p), "archive_agent", { target: `<@${session.ref}>` });
  expect(r.isError).not.toBe(true);
  expect(JSON.parse(r.content[0]?.text ?? "")).toMatchObject({ archived: true });
  expect(await archivedOf(session.id)).toMatchObject({
    archived_at: expect.any(Number),
    archived_by: session.id,
    archived_with_parent: false,
  });
  expect(p.stopped).toBe(true);
  expect(parentProc.stopped).toBe(false);
  const [s] = await t.app.agents.summaries([session.ref], SYSTEM);
  expect(s?.session).toMatchObject({ endedHow: "handed_back", parentArchived: false });
});

test("the parent archives its session; another non-Chief-of-Staff agent can't, and can't archive any non-session either", async () => {
  const { session } = await startSession("pricing");
  await t.seedAgent({ handle: "dev" });
  await t.seedAgent({ handle: "solo" });
  const dev = await agentActor(t.app.db, (await agentRowOf(t.app, "dev"))?.id ?? "");
  await expect(t.app.agents.archive(session.ref, dev)).rejects.toBeInstanceOf(OrgRefusedError);
  await expect(t.app.agents.archive(t.seededRef("solo"), dev)).rejects.toBeInstanceOf(
    OrgRefusedError,
  );
  // The parent may not archive itself either: that is still a human's.
  const parent = await agentActor(t.app.db, cpo.id);
  await expect(t.app.agents.archive(cpo.ref, parent)).rejects.toThrow(
    new OrgRefusedError("Ask a human to archive you."),
  );
  expect((await archivedOf(session.id))?.archived_at).toBeNull();
  expect((await archivedOf((await agentRowOf(t.app, "solo"))?.id ?? ""))?.archived_at).toBeNull();
  await t.app.agents.archive(session.ref, parent);
  expect(await archivedOf(session.id)).toMatchObject({ archived_by: cpo.id });
  const [s] = await t.app.agents.summaries([session.ref], SYSTEM);
  expect(s?.session).toMatchObject({ endedHow: "parent" });
  // A session_ended row from the parent to Or, who started the session; the parent acted.
  const rows = await t.sql<{ from_id: string; to_id: string; action: Record<string, unknown> }[]>`
    select from_id, to_id, action from messages where notice = 'chat_action' and action->>'verb' = 'session_ended'`;
  expect(rows).toEqual([
    {
      from_id: cpo.id,
      to_id: or.id,
      action: expect.objectContaining({ subject: session.ref, actor: { kind: "agent" } }),
    },
  ]);
});

test("a Chief of Staff ends a session for its owner: the summary and the session_ended row both read as the owner's", async () => {
  const { session } = await startSession("pricing");
  await t.seedAgent({ handle: "chief" });
  await t.sql`update agents set chief_of_staff = true, reports_to = ${or.id}
    where id = (select id from principals where handle = 'chief')`;
  const chief = await agentActor(t.app.db, (await agentRowOf(t.app, "chief"))?.id ?? "");
  await t.app.agents.archive(session.ref, chief);
  const [s] = await t.app.agents.summaries([session.ref], SYSTEM);
  expect(s?.session).toMatchObject({ endedHow: "human", endedByName: "Or" });
  // One row, to Or (who is both the owner and the starter: no duplicate), with Or as the human actor.
  const rows = await t.sql<{ from_id: string; to_id: string; action: Record<string, unknown> }[]>`
    select from_id, to_id, action from messages where notice = 'chat_action' and action->>'verb' = 'session_ended'`;
  expect(rows).toEqual([
    {
      from_id: cpo.id,
      to_id: or.id,
      action: expect.objectContaining({
        subject: session.ref,
        actor: { kind: "human", name: "Or" },
      }),
    },
  ]);
});

test("the parent's Chat carries each session row's actor: Or's start reads as Or's, the parent's end as an agent's", async () => {
  const { session } = await startSession("pricing");
  await t.app.agents.archive(session.ref, await agentActor(t.app.db, cpo.id));
  const chat = await t.app.inject({
    method: "GET",
    url: `/api/agents/${cpo.ref}/chat`,
    headers: { cookie },
  });
  expect(chat.statusCode).toBe(200);
  const rows = (chat.json() as ChatPage).entries.flatMap((e) =>
    e.kind === "action" && e.subject === session.ref ? [[e.verb, e.actor]] : [],
  );
  expect(rows).toEqual([
    ["session_started", { kind: "human", name: "Or" }],
    ["session_ended", { kind: "agent" }],
  ]);
});

test("a session's open tasks move to the parent with the parent as actor; the parent gets task_assigned and doesn't owe it", async () => {
  const { session } = await startSession("pricing");
  const asOr = { kind: "human" as const, id: or.id, ref: or.ref, handle: "or" };
  const open = await t.app.tasks.create(asOr, { title: "Price it", assignee: session.ref });
  const done = await t.app.tasks.create(asOr, { title: "Old", assignee: session.ref });
  await t.app.tasks.update(asOr, done.task.key, { status: "done" });
  const since = new Date();
  await t.app.agents.archive(session.ref, human());
  await vi.waitFor(async () => {
    const [task] = await t.sql<{ assignee_agent_id: string }[]>`
      select assignee_agent_id from tasks where number = ${Number(open.task.key.slice(2))}`;
    expect(task?.assignee_agent_id).toBe(cpo.id);
  });
  const [kept] = await t.sql<{ assignee_agent_id: string }[]>`
    select assignee_agent_id from tasks where number = ${Number(done.task.key.slice(2))}`;
  expect(kept?.assignee_agent_id).toBe(session.id);
  const events = await t.sql<{ actor_id: string; from: unknown; to: unknown }[]>`
    select e.actor_id, e.from_value as "from", e.to_value as "to" from task_events e join tasks k on k.id = e.task_id
    where k.number = ${Number(open.task.key.slice(2))} and e.type = 'assignee' order by e.at`;
  expect(events.at(-1)).toEqual({ actor_id: cpo.id, from: session.id, to: cpo.id });
  const assigned = await t.sql<{ id: string }[]>`
    select id from messages where to_id = ${cpo.id} and kind = 'task_assigned' and created_at >= ${since.toISOString()}::timestamptz`;
  expect(assigned).toHaveLength(1);
  await t.sql`update messages set delivered_at = coalesce(delivered_at, now()) where id = ${assigned[0]?.id ?? ""}`;
  const { owed } = await t.app.store.loopOutcome(cpo.id, since);
  expect(owed).not.toContain(cpo.id);
});

test("a session with a working spawned agent: confirm_required for a human and an agent; with confirm the child is terminated and the session archived", async () => {
  const { session } = await startSession("pricing");
  const kid = await spawnedOf(session.id, "cpo-pricing-kid");
  working(kid);
  await expect(t.app.agents.archive(session.ref, human())).rejects.toMatchObject({
    status: 409,
    code: "confirm_required",
    extra: { sessions: [], working: ["cpo-pricing-kid"] },
  });
  await expect(
    t.app.agents.archive(session.ref, await agentActor(t.app.db, cpo.id)),
  ).rejects.toThrow(
    new OrgRefusedError(
      `Archiving @${session.handle} also ends: working spawned agents @cpo-pricing-kid. Call archive_agent again with confirm: true to archive them all.`,
    ),
  );
  expect((await archivedOf(session.id))?.archived_at).toBeNull();
  await t.app.agents.archive(session.ref, human(), { confirm: true });
  const k = await terminatedOf(kid);
  expect(k).toEqual({ terminated_at: expect.any(Number), terminated_by: null });
  expect(await archivedOf(session.id)).toMatchObject({
    archived_at: expect.any(Number),
    archived_by: or.id,
  });
  expect(k?.terminated_at).toBeLessThanOrEqual((await archivedOf(session.id))?.archived_at ?? 0);
});

test("a session whose spawned agents are idle is archived without confirm; they are terminated", async () => {
  const { session } = await startSession("pricing");
  const kid = await spawnedOf(session.id, "cpo-pricing-idle");
  await t.app.agents.archive(session.ref, human());
  const k = await terminatedOf(kid);
  expect(k?.terminated_at).toEqual(expect.any(Number));
  expect((await archivedOf(session.id))?.archived_at).toEqual(expect.any(Number));
});

test("a parent with live sessions: confirm_required lists them and their working children; with confirm each session is archived (archived_by the actor), then the parent", async () => {
  const pricing = (await startSession("pricing")).session;
  const hiring = (await startSession("hiring")).session;
  const kid = await spawnedOf(pricing.id, "cpo-pricing-kid");
  working(kid);
  const archive = (payload?: object) =>
    t.app.inject({
      method: "POST",
      url: `/api/agents/${cpo.ref}/archive`,
      headers: { cookie },
      ...(payload ? { payload } : {}),
    });
  const refused = await archive();
  expect(refused.statusCode).toBe(409);
  const listed = [hiring.handle, pricing.handle].sort();
  expect(refused.json().error).toEqual({
    code: "confirm_required",
    message: `Archiving @cpo also ends: sessions @${listed.join(", @")}; working spawned agents @cpo-pricing-kid. Call archive_agent again with confirm: true to archive them all.`,
    sessions: listed,
    working: ["cpo-pricing-kid"],
  });
  for (const id of [cpo.id, pricing.id, hiring.id])
    expect((await archivedOf(id))?.archived_at).toBeNull();
  const ok = await archive({ confirm: true });
  expect(ok.statusCode).toBe(200);
  const parent = await archivedOf(cpo.id);
  expect(parent).toMatchObject({ archived_by: or.id, archived_with_parent: false });
  for (const b of [pricing, hiring]) {
    const r = await archivedOf(b.id);
    expect(r).toMatchObject({ archived_by: or.id, archived_with_parent: true });
    expect(r?.archived_at).toBeLessThanOrEqual(parent?.archived_at ?? 0);
  }
  const k = await terminatedOf(kid);
  expect(k?.terminated_at).toEqual(expect.any(Number));
  const [s] = await t.app.agents.summaries([pricing.ref], SYSTEM);
  expect(s?.session).toMatchObject({ endedHow: "with_parent", parentArchived: true });
});

/** Resolves as `p`, or as "still waiting" after 3 s. */
const inTime = <T>(p: Promise<T>) =>
  Promise.race([p, new Promise((r) => setTimeout(r, 3000, "still waiting"))]);

test("a parent's archive ends its live session and stops both while the drive answers nothing", async () => {
  const { session, p } = await startSession("pricing");
  const release = t.drive.holdAll();
  let ended: Promise<unknown> | undefined;
  try {
    // Its answer reads the avatar, so it comes only after the release.
    ended = t.app.agents.archive(cpo.ref, human(), { confirm: true });
    await vi.waitFor(() => expect([p.stopped, parentProc.stopped]).toEqual([true, true]), {
      timeout: 3000,
    });
    for (const id of [session.id, cpo.id])
      expect((await archivedOf(id))?.archived_at).toEqual(expect.any(Number));
    await vi.waitFor(() => expect(t.drive.waiting("stat")).toBeGreaterThan(0));
  } finally {
    release();
    await ended;
  }
});

test("a session with a spawned agent ends, with it, while the drive answers nothing", async () => {
  const { session, p } = await startSession("pricing");
  const kid = await spawnedOf(session.id, "cpo-pricing-idle");
  const release = t.drive.holdAll();
  let ended: Promise<unknown> | undefined;
  try {
    ended = t.app.agents.archiveByServer(session.id);
    expect(await inTime(ended)).toBe(true);
    expect(p.stopped).toBe(true);
    expect((await terminatedOf(kid))?.terminated_at).toEqual(expect.any(Number));
    expect((await archivedOf(session.id))?.archived_at).toEqual(expect.any(Number));
    await vi.waitFor(() => expect(t.drive.waiting("stat")).toBeGreaterThan(0));
  } finally {
    release();
    await ended;
  }
});

test("a restored ex-main ends again while the drive answers nothing", async () => {
  const { session, p } = await startSession("pricing");
  await t.sql`update agents set was_main_until = now() where id = ${session.id}`;
  const release = t.drive.holdAll();
  let ended: Promise<unknown> | undefined;
  try {
    ended = t.app.agents.rearchiveExMain(session.id);
    expect(await inTime(ended)).toBeUndefined();
    expect(p.stopped).toBe(true);
    expect((await archivedOf(session.id))?.archived_at).toEqual(expect.any(Number));
  } finally {
    release();
    await ended;
  }
});

test("a confirmed archive whose retry finds a session the confirm didn't cover asks again; the sessions already archived stay so", async () => {
  const { session: pricing } = await startSession("pricing");
  const refresh = t.app.runtimes.refresh.bind(t.app.runtimes);
  vi.spyOn(t.app.runtimes, "refresh").mockImplementationOnce(async (id) => {
    // A session started while the cascade archived pricing.
    await insertAgent(t.sql, {
      id: "id-cpo-legal",
      handle: "cpo-legal",
      kind: "session",
      reportsTo: cpo.id,
    });
    return refresh(id);
  });
  await expect(t.app.agents.archive(cpo.ref, human(), { confirm: true })).rejects.toMatchObject({
    code: "confirm_required",
    extra: { sessions: ["cpo-legal"], working: [] },
  });
  expect((await archivedOf(cpo.id))?.archived_at).toBeNull();
  expect((await archivedOf("id-cpo-legal"))?.archived_at).toBeNull();
  expect((await archivedOf(pricing.id))?.archived_at).toEqual(expect.any(Number));
});

test("Brownie's idle archive skips a session whose spawned agent works, and ends nothing", async () => {
  const { session } = await startSession("pricing");
  const kid = await spawnedOf(session.id, "cpo-pricing-kid");
  working(kid);
  expect(await t.app.agents.archiveByServer(session.id)).toBe(false);
  expect((await archivedOf(session.id))?.archived_at).toBeNull();
  expect((await terminatedOf(kid))?.terminated_at).toBeNull();
});

test("a parent with live sessions and another live report is refused with has_reports, and nothing is archived", async () => {
  const { session } = await startSession("pricing");
  await insertAgent(t.sql, { id: "id-cpo-rep", handle: "cpo-rep", reportsTo: cpo.id });
  await expect(t.app.agents.archive(cpo.ref, human(), { confirm: true })).rejects.toMatchObject({
    code: "has_reports",
    extra: { reports: ["cpo-rep"] },
  });
  expect((await archivedOf(cpo.id))?.archived_at).toBeNull();
  expect((await archivedOf(session.id))?.archived_at).toBeNull();
});

test("endedHow follows archived_by", async () => {
  const add = async (handle: string, set: { by: string | null; withParent?: boolean }) => {
    const id = `id-${handle}`;
    await insertAgent(t.sql, { id, handle, kind: "session", reportsTo: cpo.id, archived: true });
    await t.sql`update agents set archived_by = ${set.by === "self" ? id : set.by},
      archived_with_parent = ${set.withParent ?? false} where id = ${id}`;
    return (await agentRowOf(t.app, handle))?.ref ?? "";
  };
  const refs = [
    await add("cpo-self", { by: "self" }),
    await add("cpo-byparent", { by: cpo.id }),
    await add("cpo-byhuman", { by: or.id }),
    await add("cpo-idle", { by: null }),
    await add("cpo-cascade", { by: or.id, withParent: true }),
  ];
  await insertAgent(t.sql, {
    id: "id-cpo-live",
    handle: "cpo-live",
    kind: "session",
    reportsTo: cpo.id,
  });
  refs.push((await agentRowOf(t.app, "cpo-live"))?.ref ?? "");
  const out = (await t.app.agents.summaries(refs, SYSTEM)).map((s) => s.session);
  expect(out).toEqual([
    expect.objectContaining({ endedHow: "handed_back", parentArchived: false }),
    expect.objectContaining({ endedHow: "parent" }),
    expect.objectContaining({ endedHow: "human", endedByName: "Or" }),
    expect.objectContaining({ endedHow: "idle" }),
    expect.objectContaining({ endedHow: "with_parent" }),
    expect.not.objectContaining({ endedHow: expect.anything() }),
  ]);
});

test("archive_agent and unarchive_agent are listed for a session and a parent that may have sessions, and once for a Chief of Staff", async () => {
  const { p } = await startSession("pricing");
  const list = async (token: string) =>
    (await mcpCall(url, token, "tools/list", {})).json.result.tools as {
      name: string;
      description: string;
      inputSchema: { properties: Record<string, unknown> };
    }[];
  for (const tools of [await list(tokenOf(p)), await list(tokenOf(parentProc))]) {
    const names = tools.map((x) => x.name);
    expect(names).toContain("archive_agent");
    expect(names).toContain("unarchive_agent");
    const archive = tools.find((x) => x.name === "archive_agent");
    expect(Object.keys(archive?.inputSchema.properties ?? {}).sort()).toEqual([
      "confirm",
      "target",
    ]);
    // Sessions never have sessions: the restore is an agent's own sessions'.
    expect(tools.find((x) => x.name === "unarchive_agent")?.description).toContain(
      "An agent can unarchive only its own sessions",
    );
  }
  // A Chief of Staff lists them once, with its org tools, and can't session.
  await t.seedAgent({ handle: "chief" });
  await t.sql`update agents set chief_of_staff = true, reports_to = ${or.id}
    where id = (select id from principals where handle = 'chief')`;
  const chief = await completeTurn(t, driver, {
    handle: "chief",
    ref: t.seededRef("chief"),
    cookie,
    sessionId: "sess-c",
  });
  const names = (await list(tokenOf(chief))).map((x) => x.name);
  expect(names.filter((n) => n === "archive_agent")).toHaveLength(1);
  expect(names.filter((n) => n === "unarchive_agent")).toHaveLength(1);
  expect(names).not.toContain("start_session");
});

// B3 §8.3: what is meant for an archived session goes to its live parent, marked; with the parent archived too, nothing
// is redirected (Q74).
/** A session of cpo, archived by Or (its parent stays live). */
async function archivedSession(name = "pricing") {
  const started = await startSession(name);
  await t.app.agents.archive(started.session.ref, human());
  return started;
}
/** The parent's newest process once it has been handed a message matching `pred`, and that message. */
async function parentGot(pred: (m: BrownieMessage) => boolean) {
  return vi.waitFor(() => {
    for (const p of [...driver.startsOf("cpo")].reverse()) {
      const m = p.sent.flat().find(pred);
      if (m) return { p, m };
    }
    throw new Error("the parent wasn't handed it");
  });
}
const mentionOfAgent = (a: { ref: string; handle: string }) => `<@${a.ref}|${a.handle}>`;
const redirectedRows = () =>
  t.sql<{ kind: string; to_id: string; redirected_from: string }[]>`
    select kind, to_id, redirected_from from messages where redirected_from is not null order by created_at`;

test("a message to an archived session is delivered to its parent, marked, and the sender is told", async () => {
  const { session } = await archivedSession();
  const res = await t.app.inject({
    method: "POST",
    url: "/api/messages",
    headers: { cookie },
    payload: { to: [session.ref], body: "Is the price final?", urgent: false },
  });
  expect(res.statusCode).toBe(202);
  const b = mentionOfAgent(session);
  const p = mentionOfAgent(cpo);
  expect(res.json().results).toEqual([
    expect.objectContaining({
      to: b,
      status: "queued",
      deliveredTo: [p],
      note: `${b} has ended; delivered to ${p}.`,
    }),
  ]);
  expect(await redirectedRows()).toEqual([
    { kind: "message", to_id: cpo.id, redirected_from: session.id },
  ]);
  const { m } = await parentGot((x) => x.kind === "message" && x.redirectedFrom !== undefined);
  expect(m.redirectedFrom).toBe(b);
  const text = renderEnvelopes([m]);
  expect(text).toContain(` for="${b}"`);
  expect(text).toContain(`\n(for ${b}, archived) Is the price final?\n`);
  // An agent sender is told the same.
  await t.seedAgent({ handle: "dev" });
  const dev = (await agentRowOf(t.app, "dev")) as AgentRecord;
  const sent = await t.app.router.send(
    { agentId: dev.id },
    [`<@${session.ref}>`],
    "Numbers attached.",
    false,
  );
  expect(sent.results).toEqual([
    expect.objectContaining({
      to: b,
      delivered_to: [p],
      note: `${b} has ended; delivered to ${p}.`,
    }),
  ]);
});

test("a send naming an archived session and its parent writes the parent one row and a line for each, in either order", async () => {
  const { session } = await archivedSession();
  await t.seedAgent({ handle: "dev" });
  const dev = (await agentRowOf(t.app, "dev")) as AgentRecord;
  const b = mentionOfAgent(session);
  const p = mentionOfAgent(cpo);
  for (const [order, body] of [
    [[session.ref, cpo.ref], "session first"],
    [[cpo.ref, session.ref], "parent first"],
  ] as const) {
    const sent = await t.app.router.send(
      { agentId: dev.id },
      order.map((r) => `<@${r}>`),
      body,
      false,
    );
    const lines = sent.results.map((r) => [r.to, "note" in r ? r.note : undefined]);
    const sessionLine = [b, `${b} has ended; delivered to ${p}.`];
    const parentLine = [p, undefined];
    expect(lines).toEqual(
      order[0] === session.ref ? [sessionLine, parentLine] : [parentLine, sessionLine],
    );
    const rows = await t.sql<{ to_id: string; recipient_ids: string[] }[]>`
      select to_id, recipient_ids from messages where body = ${body}`;
    expect(rows).toEqual([{ to_id: cpo.id, recipient_ids: [cpo.id] }]);
  }
});

test("a redirected start_failed says the redirect once, in note", async () => {
  const { session } = await archivedSession();
  const spy = vi.spyOn(t.app.runtimes, "deliver").mockRejectedValue(new Error("boom"));
  try {
    const res = await t.app.inject({
      method: "POST",
      url: "/api/messages",
      headers: { cookie },
      payload: { to: [session.ref], body: "Fails to start", urgent: false },
    });
    const b = mentionOfAgent(session);
    const p = mentionOfAgent(cpo);
    expect(res.json().results).toEqual([
      {
        to: b,
        status: "start_failed",
        id: expect.any(String),
        reason: "boom",
        deliveredTo: [p],
        note: `${b} has ended; delivered to ${p}.`,
      },
    ]);
  } finally {
    spy.mockRestore();
  }
});

test("the archived session isn't woken", async () => {
  const { session } = await archivedSession();
  const starts = driver.startsOf(session.handle).length;
  await t.app.inject({
    method: "POST",
    url: "/api/messages",
    headers: { cookie },
    payload: { to: [session.ref], body: "Still there?", urgent: false },
  });
  await parentGot((x) => x.parts.some((part) => part.body === "Still there?"));
  await (await runtimeOf(t.app, session.handle))?.settled();
  expect(driver.startsOf(session.handle)).toHaveLength(starts);
  const [n] = await t.sql<{ n: number }[]>`
    select count(*)::int as n from messages where to_id = ${session.id} and body = 'Still there?'`;
  expect(n?.n).toBe(0);
});

test("a human's message redirected to the parent, unanswered at loop end, earns the parent a reminder naming that human; an agent's doesn't", async () => {
  const { session } = await archivedSession();
  const reminders = (since: Date) =>
    t.sql<{ body: string }[]>`select body from messages where to_id = ${cpo.id}
      and notice = 'reminder' and created_at >= ${since.toISOString()}::timestamptz`;
  // An agent's redirected message: the parent's loop ends with no reply, and no reminder.
  await t.seedAgent({ handle: "dev" });
  const dev = (await agentRowOf(t.app, "dev")) as AgentRecord;
  const before = new Date();
  await t.app.router.send({ agentId: dev.id }, [`<@${session.ref}>`], "FYI: numbers in.", false);
  const first = await parentGot((x) => x.parts.some((part) => part.body === "FYI: numbers in."));
  first.p.emit(ev.turn(), ev.usage(), ev.end());
  await (await runtimeOf(t.app, "cpo"))?.settled();
  expect(await reminders(before)).toEqual([]);
  // A human's: the reminder names Or.
  const since = new Date();
  await t.app.inject({
    method: "POST",
    url: "/api/messages",
    headers: { cookie },
    payload: { to: [session.ref], body: "Is the price final?", urgent: false },
  });
  const second = await parentGot((x) =>
    x.parts.some((part) => part.body === "Is the price final?"),
  );
  second.p.emit(ev.turn(), ev.usage(), ev.end());
  await (await runtimeOf(t.app, "cpo"))?.settled();
  await vi.waitFor(async () =>
    expect((await reminders(since)).map((r) => r.body)).toEqual([
      notices.reminderText({ untold: false, owed: [await t.app.store.principalMention(or.id)] }),
    ]),
  );
});

test("a comment mentioning the archived session on its task reaches the parent, marked, and is owed", async () => {
  const { session } = await startSession("pricing");
  const asOr = { kind: "human" as const, id: or.id, ref: or.ref, handle: "or" };
  const made = await t.app.tasks.create(await agentActor(t.app.db, session.id), {
    title: "Check the price",
  });
  await t.app.agents.archive(session.ref, human());
  const since = new Date();
  const r = await t.app.tasks.comment(asOr, made.task.key, `<@${session.ref}> did you check it?`);
  expect(r.notReached).toEqual([]);
  expect(r.deliveredTo.map((d) => d.ref)).toEqual([cpo.ref]);
  expect(await redirectedRows()).toEqual([
    { kind: "task_comment", to_id: cpo.id, redirected_from: session.id },
  ]);
  const { m } = await parentGot((x) => x.kind === "task_comment");
  expect(m.redirectedFrom).toBe(mentionOfAgent(session));
  // Delivered in the parent's loop, it is owed to Or (it mentions the session, not the parent).
  expect((await t.app.store.loopOutcome(cpo.id, since)).owed).toEqual([or.id]);
});

test("a task the archived session created: its done notice reaches the parent, marked", async () => {
  const { session } = await startSession("pricing");
  const asOr = { kind: "human" as const, id: or.id, ref: or.ref, handle: "or" };
  const made = await t.app.tasks.create(await agentActor(t.app.db, session.id), {
    title: "Check the price",
  });
  await t.app.agents.archive(session.ref, human());
  await t.app.tasks.update(asOr, made.task.key, { status: "done" });
  expect(await redirectedRows()).toEqual([
    { kind: "task_update", to_id: cpo.id, redirected_from: session.id },
  ]);
});

test("a schedule aimed at an archived session fires to the parent, marked", async () => {
  const { session } = await startSession("pricing");
  const { item } = await t.app.schedules.create(
    { kind: "human", id: or.id },
    { target: session.ref, cron: "0 9 * * *", timezone: "UTC", body: "Daily price check." },
  );
  await t.app.agents.archive(session.ref, human());
  // It fires to the parent, so it reads as active (aimed at the session still).
  expect(await t.app.schedules.get(SYSTEM, item.key)).toMatchObject({
    state: "active",
    target: { ref: session.ref, archived: true },
  });
  await t.sql`update schedules set next_run_at = now() - interval '1 minute'
    where number = ${Number(item.key.slice(2))}`;
  await t.app.scheduler.tick();
  await t.app.scheduler.idle();
  expect(await redirectedRows()).toEqual([
    { kind: "scheduled", to_id: cpo.id, redirected_from: session.id },
  ]);
  const { m } = await parentGot((x) => x.kind === "scheduled");
  expect(m).toMatchObject({ scheduleKey: item.key, redirectedFrom: mentionOfAgent(session) });
});

test("when the parent is archived too, a message to the session is refused as archived and nothing is redirected", async () => {
  const { session } = await startSession("pricing");
  const made = await t.app.tasks.create(await agentActor(t.app.db, session.id), {
    title: "Check the price",
  });
  const { item } = await t.app.schedules.create(
    { kind: "human", id: or.id },
    { target: session.ref, cron: "0 9 * * *", timezone: "UTC", body: "Daily price check." },
  );
  await t.app.agents.archive(cpo.ref, human(), { confirm: true });
  expect((await t.app.schedules.get(SYSTEM, item.key))?.state).toBe("skipped_archived");
  const res = await t.app.inject({
    method: "POST",
    url: "/api/messages",
    headers: { cookie },
    payload: { to: [session.ref], body: "Is the price final?", urgent: false },
  });
  expect(res.json().results).toEqual([
    expect.objectContaining({
      status: "refused",
      code: "archived",
      reason: `@${session.handle} is archived and can't receive messages.`,
    }),
  ]);
  const asOr = { kind: "human" as const, id: or.id, ref: or.ref, handle: "or" };
  const r = await t.app.tasks.comment(asOr, made.task.key, `<@${session.ref}> did you check it?`);
  expect(r.notReached).toEqual([{ name: session.handle, reason: "archived" }]);
  await t.sql`update schedules set next_run_at = now() - interval '1 minute'
    where number = ${Number(item.key.slice(2))}`;
  await t.app.scheduler.tick();
  await t.app.scheduler.idle();
  expect(await redirectedRows()).toEqual([]);
  const [n] = await t.sql<{ n: number }[]>`
    select count(*)::int as n from messages where kind = 'scheduled'`;
  expect(n?.n).toBe(0);
});

/** Waits for the latest start's reason: it is saved after the process is started, which `procOf` doesn't wait for. */
const startedAs = (agentId: string, reason: string) =>
  vi.waitFor(async () => expect((await wakeReasons(agentId)).at(-1)).toBe(reason));

// B3 §8.2: restoring a session (unarchive).
const restoredRows = () =>
  t.sql<{ from_id: string; to_id: string; action: Record<string, unknown> }[]>`
    select from_id, to_id, action from messages where notice = 'chat_action' and action->>'verb' = 'session_restored'`;
const wakeReasons = async (agentId: string) =>
  (await t.app.store.after(agentId, 0, 500))
    .map((e) => e.event)
    .filter((e) => e.type === "process_started")
    .map((e) => (e as { reason?: string }).reason);

test("unarchive resumes the same session and its first input says how long it was archived", async () => {
  const { session } = await archivedSession();
  const starts = driver.startsOf(session.handle).length;
  await t.sql`update agents set archived_at = now() - interval '3 days 5 hours' where id = ${session.id}`;
  await t.app.agents.unarchive(session.ref, human());
  expect(await archivedOf(session.id)).toEqual({
    archived_at: null,
    archived_by: null,
    archived_with_parent: false,
  });
  await vi.waitFor(() => expect(driver.startsOf(session.handle).length).toBe(starts + 1));
  const p = driver.startsOf(session.handle).at(-1) as FakeProcess;
  expect(p.opts.resumeSessionId).toBe("sess-pricing");
  await vi.waitFor(() => expect(p.sent.length).toBeGreaterThan(0));
  expect(p.sent[0]).toEqual([
    expect.objectContaining({
      kind: "system",
      fromKind: "system",
      body: "You were archived for 3 days. Files and tasks may have changed since: re-read the files before you decide.",
    }),
  ]);
  expect((await wakeReasons(session.id)).at(-1)).toBe("unarchived");
  const [row] = await t.sql<{ notice: string }[]>`
    select notice from messages where to_id = ${session.id} and kind = 'system' order by created_at desc limit 1`;
  expect(row?.notice).toBe("session_restored");
  // A session_restored row from the parent to Or, who acted (and started the session): one, no duplicate.
  expect(await restoredRows()).toEqual([
    {
      from_id: cpo.id,
      to_id: or.id,
      action: expect.objectContaining({
        subject: session.ref,
        actor: { kind: "human", name: "Or" },
      }),
    },
  ]);
});

/** The parent's passive `peer_joined` notes about `subjectId`, oldest first. */
const joinedNotes = (subjectId: string) =>
  t.sql<{ body: string }[]>`
    select body from messages where kind = 'peer_joined' and to_id = ${cpo.id}
      and subject_agent_id = ${subjectId} order by created_at`;

test("restoring a session notes its parent: is back as your session, restored by the human's name", async () => {
  const { session } = await archivedSession();
  await t.app.agents.unarchive(session.ref, human());
  const bodies = (await joinedNotes(session.id)).map((r) => r.body);
  expect(bodies.at(-1)).toBe(`<@${session.ref}> is back as your session, restored by Or.`);
  expect(bodies).toHaveLength(2);
});

test("a person with an empty name is restored by 'a person'", async () => {
  const { session } = await archivedSession();
  await t.sql`update users set name = '' where id = ${or.id}`;
  await t.app.agents.unarchive(session.ref, human());
  expect((await joinedNotes(session.id)).at(-1)?.body).toBe(
    `<@${session.ref}> is back as your session, restored by a person.`,
  );
});

test("a failed lookup of who restored still unarchives the session, its note naming nobody", async () => {
  const { session } = await archivedSession();
  const svc = t.app.agents as unknown as { restorerOf(): Promise<unknown> };
  vi.spyOn(svc, "restorerOf").mockRejectedValue(new Error("db down"));
  const summary = await t.app.agents.unarchive(session.ref, human());
  expect(summary.archivedAt).toBeNull();
  expect((await joinedNotes(session.id)).at(-1)?.body).toBe(
    `<@${session.ref}> is back as your session.`,
  );
});

test("a Chief of Staff restoring a session is named by mention in the parent's note", async () => {
  const { session } = await archivedSession();
  await t.seedAgent({ handle: "chief" });
  await t.sql`update agents set chief_of_staff = true, reports_to = ${or.id}
    where id = (select id from principals where handle = 'chief')`;
  const chiefRow = await agentRowOf(t.app, "chief");
  const chief = await agentActor(t.app.db, chiefRow?.id ?? "");
  await t.app.agents.unarchive(session.ref, chief);
  const bodies = (await joinedNotes(session.id)).map((r) => r.body);
  expect(bodies.at(-1)).toBe(
    `<@${session.ref}> is back as your session, restored by <@${t.seededRef("chief")}>.`,
  );
});

test("a parent restoring its own session is told no name; a non-session agent keeps 'joined as your report'", async () => {
  const { session } = await archivedSession();
  await t.app.agents.unarchive(session.ref, await agentActor(t.app.db, cpo.id));
  expect((await joinedNotes(session.id)).at(-1)?.body).toBe(
    `<@${session.ref}> is back as your session.`,
  );
  await t.seedAgent({ handle: "dev", reportsTo: cpo.id });
  const dev = (await agentRowOf(t.app, "dev")) as AgentRecord;
  await t.app.agents.archive(t.seededRef("dev"), human());
  await t.app.agents.unarchive(t.seededRef("dev"), human());
  const bodies = (await joinedNotes(dev.id)).map((r) => r.body);
  expect(bodies.at(-1)).toBe(`<@${t.seededRef("dev")}> (Test agent) joined as your report.`);
});

test("the restore notice leads its batch, ahead of an older notice left pending at archive time", async () => {
  const { session } = await archivedSession();
  const starts = driver.startsOf(session.handle).length;
  const rt = await runtimeOf(t.app, session.handle);
  await rt?.postNotice("crash", "Left over from before the archive.");
  await t.sql`update messages set created_at = now() - interval '1 hour'
    where to_id = ${session.id} and notice = 'crash'`;
  await t.app.agents.unarchive(session.ref, human());
  await vi.waitFor(() => expect(driver.startsOf(session.handle).length).toBe(starts + 1));
  const p = driver.startsOf(session.handle).at(-1) as FakeProcess;
  await vi.waitFor(() => expect(p.sent.flat().length).toBeGreaterThan(1));
  expect(p.sent.flat().map((m) => m.body)).toEqual([
    expect.stringMatching(/^You were archived for/),
    "Left over from before the archive.",
  ]);
});

test("restoring an errored session doesn't wake it; the notice waits and rides ahead of a human's next message", async () => {
  const { session } = await archivedSession();
  const starts = driver.startsOf(session.handle).length;
  const rt = await runtimeOf(t.app, session.handle);
  // The runtime outlives the archive, so the error is set on it (and the row), as a failed start would.
  await (rt as unknown as { setErrored(m: string, k: string): Promise<void> }).setErrored(
    "boom",
    "start",
  );
  await t.app.agents.unarchive(session.ref, human());
  await rt?.settled();
  // `unarchived` isn't one of ERRORED_WAKES: no start, and the notice stays queued.
  expect(driver.startsOf(session.handle)).toHaveLength(starts);
  const [queued] = await t.sql<{ n: number }[]>`
    select count(*)::int as n from messages
    where to_id = ${session.id} and notice = 'session_restored' and delivered_at is null`;
  expect(queued?.n).toBe(1);
  const res = await t.app.inject({
    method: "POST",
    url: "/api/messages",
    headers: { cookie },
    payload: { to: [session.ref], body: "Try again.", urgent: false },
  });
  expect(res.statusCode).toBe(202);
  await vi.waitFor(() => expect(driver.startsOf(session.handle).length).toBe(starts + 1));
  const p = driver.startsOf(session.handle).at(-1) as FakeProcess;
  await vi.waitFor(() => expect(p.sent.flat().length).toBeGreaterThan(1));
  const bodies = p.sent.flat().map((m) => m.body ?? m.parts?.map((x) => x.body).join(""));
  const at = (re: RegExp) => bodies.findIndex((b) => re.test(String(b)));
  expect(at(/You were archived for/)).toBeGreaterThanOrEqual(0);
  expect(at(/You were archived for/)).toBeLessThan(at(/Try again\./));
});

test("the restore notice names the largest whole unit", () => {
  const min = 60_000;
  expect(notices.sessionRestored(40 * min + 59_000)).toBe(
    "You were archived for 40 minutes. Files and tasks may have changed since: re-read the files before you decide.",
  );
  expect(notices.sessionRestored(5 * 60 * min + 59 * min)).toContain("archived for 5 hours.");
  expect(notices.sessionRestored(3 * 24 * 60 * min + 23 * 60 * min)).toContain(
    "archived for 3 days.",
  );
  expect(notices.sessionRestored(24 * 60 * min)).toContain("archived for 1 day.");
  expect(notices.sessionRestored(60 * min)).toContain("archived for 1 hour.");
  expect(notices.sessionRestored(10_000)).toContain("archived for 1 minute.");
});

test("the parent can restore its session with unarchive_agent; another non-Chief-of-Staff agent can't", async () => {
  const { session } = await archivedSession();
  await t.seedAgent({ handle: "dev" });
  await t.seedAgent({ handle: "solo" });
  await t.app.agents.archive(t.seededRef("solo"), human());
  const dev = await agentActor(t.app.db, (await agentRowOf(t.app, "dev"))?.id ?? "");
  await expect(t.app.agents.unarchive(session.ref, dev)).rejects.toBeInstanceOf(OrgRefusedError);
  await expect(t.app.agents.unarchive(t.seededRef("solo"), dev)).rejects.toBeInstanceOf(
    OrgRefusedError,
  );
  // The parent can't restore an agent that isn't its session either.
  await expect(
    t.app.agents.unarchive(t.seededRef("solo"), await agentActor(t.app.db, cpo.id)),
  ).rejects.toBeInstanceOf(OrgRefusedError);
  expect((await archivedOf(session.id))?.archived_at).toEqual(expect.any(Number));
  const r = await callTool(url, tokenOf(parentProc), "unarchive_agent", {
    target: `<@${session.ref}>`,
  });
  expect(r.isError).not.toBe(true);
  expect(JSON.parse(r.content[0]?.text ?? "")).toMatchObject({ archived: false });
  expect(await archivedOf(session.id)).toMatchObject({ archived_at: null, archived_by: null });
  // The parent acted: the row goes to Or, who started the session, worded as the parent's.
  expect(await restoredRows()).toEqual([
    {
      from_id: cpo.id,
      to_id: or.id,
      action: expect.objectContaining({ subject: session.ref, actor: { kind: "agent" } }),
    },
  ]);
});

test("a session whose parent is archived can't be restored: parent_archived", async () => {
  const { session } = await startSession("pricing");
  await t.app.agents.archive(cpo.ref, human(), { confirm: true });
  const res = await t.app.inject({
    method: "POST",
    url: `/api/agents/${session.ref}/unarchive`,
    headers: { cookie },
  });
  expect(res.statusCode).toBe(409);
  expect(res.json().error).toEqual({
    code: "parent_archived",
    message: `Restore ${mentionOfAgent(cpo)} first.`,
    parentRef: cpo.ref,
  });
  expect((await archivedOf(session.id))?.archived_at).toEqual(expect.any(Number));
});

test("a session's restore waits on its parent's archive in flight and is then refused: parent_archived", async () => {
  const { session } = await archivedSession();
  // The parent's archive, holding its row lock (as `archiveRow` does) and not yet committed.
  let commit = () => {};
  const held = new Promise<void>((r) => {
    commit = r;
  });
  let locked = () => {};
  const isLocked = new Promise<void>((r) => {
    locked = r;
  });
  const archive = t.sql.begin(async (sql) => {
    await sql`select id from agents where id = ${cpo.id} for no key update`;
    await sql`update agents set archived_at = now() where id = ${cpo.id}`;
    locked();
    await held;
  });
  await isLocked;
  const restore = t.app.agents.unarchive(session.ref, human()).then(
    () => "restored",
    (e: { code?: string }) => e.code,
  );
  // Proof that the restore is blocked on the parent's row lock: a backend waiting on a lock, running its `for share`.
  await vi.waitFor(async () => {
    const waiting = await t.sql`
      select 1 from pg_stat_activity
      where wait_event_type = 'Lock' and query ilike '%for share%'`;
    expect(waiting.length).toBeGreaterThan(0);
  });
  commit();
  await archive;
  expect(await restore).toBe("parent_archived");
  expect((await archivedOf(session.id))?.archived_at).toEqual(expect.any(Number));
});

test("restoring a parent doesn't restore its sessions", async () => {
  const { session } = await startSession("pricing");
  await t.app.agents.archive(cpo.ref, human(), { confirm: true });
  const starts = driver.startsOf(session.handle).length;
  await t.app.agents.unarchive(cpo.ref, human());
  expect((await archivedOf(cpo.id))?.archived_at).toBeNull();
  expect(await archivedOf(session.id)).toMatchObject({
    archived_at: expect.any(Number),
    archived_with_parent: true,
  });
  expect(driver.startsOf(session.handle)).toHaveLength(starts);
  expect(await restoredRows()).toEqual([]);
  // Now the session itself can be restored.
  await t.app.agents.unarchive(session.ref, human());
  expect(await archivedOf(session.id)).toEqual({
    archived_at: null,
    archived_by: null,
    archived_with_parent: false,
  });
});

test("after unarchive, messages reach the session again", async () => {
  const { session } = await archivedSession();
  await t.app.agents.unarchive(session.ref, human());
  const p = await procOf(session.handle);
  await vi.waitFor(() => expect(p.sent.length).toBeGreaterThan(0));
  p.emit(ev.turn(), ev.usage(), ev.end());
  await (await runtimeOf(t.app, session.handle))?.settled();
  const res = await t.app.inject({
    method: "POST",
    url: "/api/messages",
    headers: { cookie },
    payload: { to: [session.ref], body: "Back on it?", urgent: false },
  });
  expect(res.json().results).toEqual([
    expect.not.objectContaining({ deliveredTo: expect.anything() }),
  ]);
  const [row] = await t.sql<{ to_id: string; redirected_from: string | null }[]>`
    select to_id, redirected_from from messages where body = 'Back on it?'`;
  expect(row).toEqual({ to_id: session.id, redirected_from: null });
  await vi.waitFor(() => {
    const got = driver
      .startsOf(session.handle)
      .flatMap((x) => x.sent.flat())
      .some((m) => m.parts.some((part) => part.body === "Back on it?"));
    if (!got) throw new Error("the session wasn't handed it");
  });
});

// B3 §8.5 (Q112): only a human deletes an archived session; its own data goes, the tombstone stays, the workspace stays.
const del = (ref: string, headers: Record<string, string> = { cookie }) =>
  t.app.inject({ method: "DELETE", url: `/api/agents/${ref}`, headers });
const tombstoneOf = async (id: string) => {
  const [r] = await t.sql<
    { handle: string; ref: string; deleted: boolean; archived: boolean }[]
  >`select p.handle, p.ref, a.deleted_at is not null as deleted, a.archived_at is not null as archived
    from principals p join agents a on a.id = p.id where p.id = ${id}`;
  return r;
};
/** cpo renamed "Factory CPO" first, so its session's stored display name is "Factory CPO · <name>" (Q64). */
async function renamedParent() {
  await t.sql`update agents set display_name = 'Factory CPO' where id = ${cpo.id}`;
  cpo = (await agentRowOf(t.app, "cpo")) as AgentRecord;
}

test("deleting a session removes its config folder and nothing else", async () => {
  const { session } = await startSession("pricing");
  const other = await startSession("launch");
  const folder = `/agents/${cpo.ref}`;
  // The session's own folders: Claude's with its snapshot and memory link, a Codex and an Antigravity home with a file in each.
  await putDriveFile(t.drive, path.join(folder, `.codex-home-${session.ref}`, "x.json"), "{}");
  await putDriveFile(t.drive, path.join(folder, `.agy-home-${session.ref}`, "x.json"), "{}");
  const mine = [
    `.agy-home-${session.ref}`,
    `.claude-config-${session.ref}`,
    `.codex-home-${session.ref}`,
  ];
  const before = await driveTree(t.drive, folder);
  expect(Object.keys(before).filter((k) => mine.includes(k))).toEqual(mine);
  await t.app.agents.archive(session.ref, human());
  expect((await del(session.ref)).statusCode).toBe(204);
  const kept = Object.fromEntries(
    Object.entries(before).filter(([k]) => !mine.some((m) => k === m || k.startsWith(`${m}/`))),
  );
  expect(await driveTree(t.drive, folder)).toEqual(kept);
  // The other session's folder, and main's memory folder the deleted one linked to, are still there.
  expect(kept).toHaveProperty(`.claude-config-${other.session.ref}`, "<dir>");
  expect(
    Object.keys(kept).some(
      (k) => k.startsWith(".claude-config/projects/") && k.endsWith("/memory"),
    ),
  ).toBe(true);
});

test("a human deletes an archived session: its own data and config dir go, every workspace file stays, and the tasks and messages it wrote still show it as 'Factory CPO · pricing' with deleted: true; the agent envelope still says '(deleted)'", async () => {
  await renamedParent();
  const { session } = await startSession("pricing");
  // Q117: the web reads the stored name bare and a `deleted` flag; an agent reads the name marked " (deleted)".
  const name = "Factory CPO · pricing";
  const label = "Factory CPO · pricing (deleted)";
  const asSession = await agentActor(t.app.db, session.id);
  // What others hold: a message it sent to Or, a task it created and a comment it wrote.
  await t.app.router.send({ agentId: session.id }, [`<@${or.ref}>`], "Prices are in.", false);
  const made = await t.app.tasks.create(asSession, { title: "Check the price" });
  await t.app.tasks.comment(asSession, made.task.key, `Started on it, <@${or.ref}>.`);
  // Its own: a loop hold with its parent.
  const [lo, hi] = [session.id, cpo.id].sort();
  await t.sql`insert into loop_holds (id, agent_a, agent_b, opened_at) values ('hold-1', ${lo ?? ""}, ${hi ?? ""}, now())`;
  const cwd = t.seededWorkdir("cpo");
  const folder = `/agents/${cpo.ref}`;
  await putDriveFile(t.drive, path.join(folder, "notes.md"), "shared work");
  const sessionCfg = driveConfigOf(cpo.ref, `.claude-config-${session.ref}`);
  const ownerSession = path.join(claudeProjectDir(driveConfigOf(cpo.ref), cwd), "sess-p.jsonl");
  const exists = async (p: string) => (await t.drive.stat(p)) !== undefined;
  const readText = async (p: string) => (await t.drive.read(p))?.body.toString("utf8");
  expect(await exists(sessionCfg)).toBe(true); // its snapshot lives there
  // Its `memory` entry is a link to the owner's memory folder; a file written there is the owner's.
  const ownerMemory = path.join(path.dirname(ownerSession), "memory");
  const sessionMemory = path.join(claudeProjectDir(sessionCfg, cwd), "memory");
  expect((await t.drive.stat(sessionMemory))?.linkTarget).toBe(ownerMemory);
  await putDriveFile(t.drive, path.join(ownerMemory, "kept.md"), "owner memory");
  const counts = async () => {
    const [c] = await t.sql<
      { turns: number; events: number; to_it: number; holds: number; from_it: number }[]
    >`select
        (select count(*)::int from turns where agent_id = ${session.id}) as turns,
        (select count(*)::int from session_events where agent_id = ${session.id}) as events,
        (select count(*)::int from messages where to_id = ${session.id}) as to_it,
        (select count(*)::int from loop_holds where agent_a = ${session.id} or agent_b = ${session.id}) as holds,
        (select count(*)::int from messages where from_id = ${session.id}) as from_it`;
    return c;
  };
  const before = await counts();
  expect(before).toMatchObject({
    turns: expect.any(Number),
    to_it: expect.any(Number),
    holds: 1,
  });
  expect(before?.turns).toBeGreaterThan(0);
  expect(before?.events).toBeGreaterThan(0);
  expect(before?.to_it).toBeGreaterThan(0);
  await t.app.agents.archive(session.ref, human());
  const inboxOf = () => t.app.inject({ method: "GET", url: "/api/inbox", headers: { cookie } });
  expect((await inboxOf()).json().chats).toEqual([
    expect.objectContaining({ agent: expect.objectContaining({ ref: session.ref }) }),
  ]);

  const res = await del(session.ref);
  expect(res.statusCode).toBe(204);
  expect(await counts()).toEqual({
    turns: 0,
    events: 0,
    to_it: 0,
    holds: 0,
    from_it: before?.from_it,
  });
  expect(await exists(sessionCfg)).toBe(false);
  expect(await readText(path.join(folder, "notes.md"))).toBe("shared work");
  expect(await readText(ownerSession)).toBe(claudeSession("a-1"));
  // The owner's memory folder, which the session's project linked to, is untouched.
  expect(await readText(path.join(ownerMemory, "kept.md"))).toBe("owner memory");
  expect(await tombstoneOf(session.id)).toEqual({
    handle: `~${session.ref}`,
    ref: session.ref,
    deleted: true,
    archived: true,
  });
  // The Chat (and Session) name a sender through the principals list: the stored name, flagged.
  const principals = await t.app.inject({
    method: "GET",
    url: `/api/principals?refs=${session.ref}`,
    headers: { cookie },
  });
  expect(principals.json().principals).toEqual([
    expect.objectContaining({ ref: session.ref, handle: name, name, deleted: true }),
  ]);
  // The task thread: its creator and its comment's author.
  const task = await t.app.inject({
    method: "GET",
    url: `/api/tasks/${made.task.key}`,
    headers: { cookie },
  });
  const shown = { kind: "agent", ref: session.ref, handle: name, deleted: true };
  expect(task.json().createdBy).toEqual(shown);
  // The task list's creator too.
  const list = await t.app.inject({ method: "GET", url: "/api/tasks", headers: { cookie } });
  expect(
    list.json().tasks.find((i: { key: string }) => i.key === made.task.key)?.createdBy,
  ).toEqual(shown);
  expect(
    task
      .json()
      .activity.map((a: { type: string; author?: unknown; actor?: unknown }) => [
        a.type,
        a.author ?? a.actor,
      ]),
  ).toEqual([
    ["event", shown],
    ["comment", shown],
  ]);
  // A message row it sent: the joined row (what an envelope's from= and the Chat's sender name read) shows the
  // stored name, marked, never `~<ref>`.
  const [sent] = await t.sql<
    { id: string }[]
  >`select id from messages where from_id = ${session.id}`;
  const joined = await t.app.store.pendingRow(sent?.id ?? "");
  expect(joined.fromHandle).toBe(label);
  // An agent reading the task gets the marked name, bare: tool results keep " (deleted)".
  const read = await callTool(url, tokenOf(parentProc), "get_task", { id: made.task.key });
  const got = JSON.parse(read.content[0]?.text ?? "");
  expect(got.created_by).toBe(label);
  expect(got.comments.map((c: { author: string }) => c.author)).toEqual([label]);
  // Or's Inbox (Q132): the comment's mention of Or is still from it, flagged, with its parent to open; its chat with
  // Or is gone, so no chat row opens nothing.
  const inbox = await inboxOf();
  expect(inbox.statusCode).toBe(200);
  expect(inbox.json().items).toContainEqual(
    expect.objectContaining({ kind: "mention", from: shown, deleted: true, parentRef: cpo.ref }),
  );
  expect(inbox.json().chats).toEqual([]);
  // Gone from every reader of the agent itself.
  expect(
    (await t.app.inject({ method: "GET", url: `/api/agents/${session.ref}`, headers: { cookie } }))
      .statusCode,
  ).toBe(404);
  expect(
    (
      await t.app.inject({
        method: "POST",
        url: `/api/agents/${session.ref}/unarchive`,
        headers: { cookie },
      })
    ).statusCode,
  ).toBe(404);
  expect((await del(session.ref)).statusCode).toBe(404);
});

test("after delete, a new session can take the same name, and the old mentions still resolve to the deleted one", async () => {
  await renamedParent();
  const { session: old } = await archivedSession("pricing");
  expect((await del(old.ref)).statusCode).toBe(204);
  const { session: fresh } = await startSession("pricing");
  expect(fresh.sessionName).toBe(old.sessionName);
  expect(fresh.handle).not.toBe(old.handle);
  expect(fresh.ref).not.toBe(old.ref);
  const facing = await t.app.store.facing(
    { texts: [`<@${old.ref}> and <@${fresh.ref}>`] },
    await t.app.store.viewerOfAgent(cpo.id),
  );
  // An agent reads the deleted one by its stored name, bare (never `~<ref>`), and the new one as a mention.
  expect(facing.render(`<@${old.ref}> and <@${fresh.ref}>`)).toBe(
    `Factory CPO · pricing (deleted) and <@${fresh.ref}|${fresh.handle}>`,
  );
});

test("a deleted session gets nothing redirected: a message to it is refused, a comment doesn't reach it and its schedule is skipped", async () => {
  const { session } = await startSession("pricing");
  const made = await t.app.tasks.create(await agentActor(t.app.db, session.id), {
    title: "Check the price",
  });
  const { item } = await t.app.schedules.create(
    { kind: "human", id: or.id },
    { target: session.ref, cron: "0 9 * * *", timezone: "UTC", body: "Daily price check." },
  );
  await t.app.agents.archive(session.ref, human());
  expect((await del(session.ref)).statusCode).toBe(204);
  const res = await t.app.inject({
    method: "POST",
    url: "/api/messages",
    headers: { cookie },
    payload: { to: [session.ref], body: "Is the price final?", urgent: false },
  });
  expect(res.json().results).toEqual([
    expect.objectContaining({ status: "refused", code: "archived" }),
  ]);
  const asOr = { kind: "human" as const, id: or.id, ref: or.ref, handle: "or" };
  const r = await t.app.tasks.comment(asOr, made.task.key, `<@${session.ref}> did you check it?`);
  expect(r.notReached).toEqual([expect.objectContaining({ reason: "archived" })]);
  await t.sql`update schedules set next_run_at = now() - interval '1 minute'
    where number = ${Number(item.key.slice(2))}`;
  await t.app.scheduler.tick();
  await t.app.scheduler.idle();
  expect(await redirectedRows()).toEqual([]);
  const [n] = await t.sql<{ n: number }[]>`
    select count(*)::int as n from messages where kind = 'scheduled'`;
  expect(n?.n).toBe(0);
});

test("an agent can't delete a session", async () => {
  const { session, p } = await archivedSession();
  // The REST API never reads an agent's token, and the service refuses an agent actor.
  expect((await del(session.ref, { authorization: `Bearer ${tokenOf(p)}` })).statusCode).toBe(401);
  expect(
    (await del(session.ref, { authorization: `Bearer ${tokenOf(parentProc)}` })).statusCode,
  ).toBe(401);
  await expect(
    t.app.agents.deleteSession(session.ref, await agentActor(t.app.db, cpo.id)),
  ).rejects.toMatchObject({ status: 409, code: "human_only" });
  expect(await tombstoneOf(session.id)).toMatchObject({ handle: session.handle, deleted: false });
});

test("a live session can't be deleted, nor an archived agent that isn't a session", async () => {
  const { session } = await startSession("pricing");
  const live = await del(session.ref);
  expect(live.statusCode).toBe(409);
  expect(live.json().error.code).toBe("not_archived");
  expect(await tombstoneOf(session.id)).toMatchObject({ handle: session.handle, deleted: false });
  await t.seedAgent({ handle: "solo" });
  const solo = (await agentRowOf(t.app, "solo")) as AgentRecord;
  await t.app.agents.archive(solo.ref, human());
  const other = await del(solo.ref);
  expect(other.statusCode).toBe(409);
  expect(other.json().error.code).toBe("not_a_session");
  expect(await tombstoneOf(solo.id)).toMatchObject({ handle: "solo", deleted: false });
});

test("the Ended list has no sessions, and ended=sessions is refused", async () => {
  await archivedSession("pricing");
  await startSession("live");
  await t.seedAgent({ handle: "solo" });
  await t.app.agents.archive(t.seededRef("solo"), human());
  const list = async (ended: string) =>
    t.app.inject({ method: "GET", url: `/api/agents?ended=${ended}`, headers: { cookie } });
  expect((await list("only")).json().agents.map((a: { ref: string }) => a.ref)).toEqual([
    t.seededRef("solo"),
  ]);
  expect((await list("sessions")).statusCode).toBe(400);
});

// Task 4.6: what is still waiting for an ended session moves to its main, as a send-time redirect would have written it.
/** Rows waiting for `session` (pending, never read): Or's and an agent's message, a task update, and two notices. */
async function waitingFor(session: { id: string; ref: string }) {
  await t.seedAgent({ handle: "dev" });
  const dev = (await agentRowOf(t.app, "dev")) as AgentRecord;
  const asOr = { kind: "human" as const, id: or.id, ref: or.ref, handle: "or" };
  const made = await t.app.tasks.create(asOr, { title: "Waiting task", assignee: cpo.ref });
  const [task] = await t.sql<{ id: string }[]>`select id from tasks where title = 'Waiting task'`;
  void made;
  const to = session.id;
  await t.sql`insert into messages (id, kind, from_id, to_id, recipient_ids, body, created_at)
    values ('w-human', 'message', ${or.id}, ${to}, ${[to]}, 'body w-human', now() - interval '1 hour'),
           ('w-agent', 'message', ${dev.id}, ${to}, ${[to]}, 'body w-agent', now() - interval '1 hour')`;
  await t.sql`insert into messages (id, kind, to_id, task_id, notice, body, created_at)
    values ('w-task', 'task_update', ${to}, ${task?.id ?? ""}, 'edited', 'body w-task', now() - interval '1 hour')`;
  await t.sql`insert into messages (id, kind, to_id, notice, body, created_at)
    values ('w-notice', 'system', ${to}, 'config_changed', 'body w-notice', now() - interval '1 hour')`;
  await t.sql`insert into messages (id, kind, to_id, subject_agent_id, notice, body, created_at)
    values ('w-peer', 'peer_left', ${to}, ${dev.id}, 'left', 'body w-peer', now() - interval '1 hour')`;
}
const stateOf = (id: string) =>
  t.sql<
    {
      to_id: string;
      redirected_from: string | null;
      state: string;
      from_id: string | null;
      body: string;
      recipient_ids: string[] | null;
      created_at: number;
    }[]
  >`select to_id, redirected_from, state, from_id, body, recipient_ids,
      (extract(epoch from created_at) * 1000)::float8 as created_at from messages where id = ${id}`.then(
    (r) => r[0],
  );
const WAITING = ["w-human", "w-agent", "w-task", "w-notice", "w-peer"];
const snapshotOf = async () =>
  Object.fromEntries(await Promise.all(WAITING.map(async (id) => [id, await stateOf(id)])));

test.each([
  ["a person ends it", (s: { ref: string }) => t.app.agents.archive(s.ref, human())],
  ["Brownie's idle end", (s: { id: string }) => t.app.agents.archiveByServer(s.id)],
  [
    "its own hand-back",
    async (s: { ref: string }, p: FakeProcess) => {
      const r = await callTool(url, tokenOf(p), "archive_agent", { target: `<@${s.ref}>` });
      expect(r.isError).not.toBe(true);
    },
  ],
])(
  "ending a session moves its pending messages to main, marked redirected from it: %s",
  async (_n, end) => {
    const { session, p } = await startSession("pricing");
    await waitingFor(session);
    // Main's hand-over is its own tests': here the moved rows stay pending, so where they are is what is read.
    vi.spyOn(t.app.runtimes, "deliver").mockResolvedValue(undefined);
    const before = await snapshotOf();
    await end(session as never, p as never);
    const after = await snapshotOf();
    for (const id of ["w-human", "w-agent", "w-task"]) {
      expect(after[id]).toEqual({
        ...before[id],
        to_id: cpo.id,
        redirected_from: session.id,
        state: "pending",
        recipient_ids: before[id]?.recipient_ids ? [cpo.id] : null,
      });
    }
    // The notices about the session itself mean nothing to main.
    expect(after["w-notice"]).toEqual({ ...before["w-notice"], state: "cancelled" });
    expect(after["w-peer"]).toEqual({ ...before["w-peer"], state: "cancelled" });
  },
);

test("a message already written to the session's process (delivered_event_seq set, still pending before session_started) isn't moved or cancelled, so main never gets it twice", async () => {
  const { session } = await startSession("pricing");
  await waitingFor(session);
  await t.sql`update messages set delivered_event_seq = 5 where id = 'w-human'`;
  vi.spyOn(t.app.runtimes, "deliver").mockResolvedValue(undefined);
  const before = await snapshotOf();
  await t.app.agents.archive(session.ref, human());
  const after = await snapshotOf();
  expect(after["w-human"]).toEqual(before["w-human"]);
  expect(after["w-agent"]).toMatchObject({ to_id: cpo.id, redirected_from: session.id });
  // The session's runtime marks its batch delivered afterwards: it can only flip its own rows.
  await t.app.store.markDelivered(["w-human", "w-agent"], undefined, session.id);
  expect((await stateOf("w-human"))?.state).toBe("delivered");
  expect((await stateOf("w-agent"))?.state).toBe("pending");
});

// These waits span a process exit and a database transaction: more than the default 1 s on a loaded machine.
const LOADED = { timeout: 10_000 };

/**
 * Holds a session's end between its two statements on the messages: the move, which passes over a written row, and
 * the cancel. `reached` waits for the end to get there, `release` lets it go on and `undo` removes the trigger (pooled
 * test databases keep functions).
 */
async function holdAfterMove() {
  await t.sql`create or replace function hold_end() returns trigger language plpgsql as $$ begin
    perform pg_advisory_xact_lock(1); return null; end $$`;
  await t.sql`create or replace trigger hold_end after update of to_id on messages
    for each statement execute function hold_end()`;
  const lock = await t.sql.reserve();
  await lock`select pg_advisory_lock(1)`;
  let held = true;
  const release = async () => {
    if (!held) return;
    held = false;
    await lock`select pg_advisory_unlock(1)`;
    lock.release();
  };
  return {
    reached: () =>
      vi.waitFor(async () => {
        const waiting =
          await t.sql`select 1 from pg_locks l join pg_database d on d.oid = l.database
          where d.datname = current_database() and l.locktype = 'advisory' and not l.granted`;
        expect(waiting).toHaveLength(1);
      }, LOADED),
    release,
    undo: async () => {
      await release();
      await t.sql`drop function hold_end() cascade`;
    },
  };
}

test("a message handed back while its session is being ended moves to main, not cancelled", async () => {
  const { session } = await startSession("pricing");
  await t.sql`insert into messages (id, kind, from_id, to_id, recipient_ids, body, delivered_event_seq)
    values ('w-back', 'message', ${or.id}, ${session.id}, ${[session.id]}, 'handed back', 5)`;
  vi.spyOn(t.app.runtimes, "deliver").mockResolvedValue(undefined);
  const hold = await holdAfterMove();
  try {
    const ended = t.app.agents.archive(session.ref, human());
    await hold.reached();
    await t.app.store.markPending(["w-back"]); // what a process's exit does to a row written before session_started
    await hold.release();
    await ended;
    expect(await stateOf("w-back")).toMatchObject({
      to_id: cpo.id,
      redirected_from: session.id,
      state: "pending",
    });
  } finally {
    await hold.undo();
  }
});

test("ending a session cancels a firing its parent already has pending", async () => {
  const { session } = await startSession("pricing");
  const { item } = await t.app.schedules.create(
    { kind: "human", id: or.id },
    { target: session.ref, cron: "0 9 * * *", timezone: "UTC", body: "Daily price check." },
  );
  const [s] = await t.sql<{ id: string }[]>`
    select id from schedules where number = ${Number(item.key.slice(2))}`;
  for (const [id, to] of [
    ["w-own", session.id],
    ["w-parents", cpo.id],
  ] as const)
    await t.sql`insert into messages (id, kind, to_id, schedule_id, author_id, due_at, firings, late, body)
      values (${id}, 'scheduled', ${to}, ${s?.id ?? ""}, ${or.id}, now(), 1, false, 'Daily price check.')`;
  vi.spyOn(t.app.runtimes, "deliver").mockResolvedValue(undefined);
  await t.app.agents.archive(session.ref, human());
  expect(await stateOf("w-own")).toMatchObject({ to_id: session.id, state: "cancelled" });
  expect(await stateOf("w-parents")).toMatchObject({ to_id: cpo.id, state: "pending" });
});

test("the parent cascade moves nothing", async () => {
  const { session } = await startSession("pricing");
  await waitingFor(session);
  const before = await snapshotOf();
  await t.app.agents.archive(cpo.ref, human(), { confirm: true });
  expect((await archivedOf(session.id))?.archived_with_parent).toBe(true);
  expect(await snapshotOf()).toEqual(before);
});

test("a message the session already read isn't moved; notices about the session are cancelled, not moved", async () => {
  const { session } = await startSession("pricing");
  await waitingFor(session);
  await t.sql`update messages set state = 'delivered', delivered_at = now() where id = 'w-human'`;
  const before = await snapshotOf();
  await t.app.agents.archive(session.ref, human());
  const after = await snapshotOf();
  expect(after["w-human"]).toEqual(before["w-human"]);
  expect(after["w-notice"]).toMatchObject({
    to_id: session.id,
    state: "cancelled",
    redirected_from: null,
  });
  expect(after["w-agent"]).toMatchObject({ to_id: cpo.id, redirected_from: session.id });
});

test("restoring the session moves nothing back; a new message to it is its own", async () => {
  const { session } = await startSession("pricing");
  await waitingFor(session);
  await t.app.agents.archive(session.ref, human());
  const moved = await snapshotOf();
  await t.app.agents.unarchive(session.ref, human());
  const p = await procOf(session.handle);
  await vi.waitFor(() => expect(p.sent.length).toBeGreaterThan(0));
  expect(await snapshotOf()).toEqual(moved);
  const sent = await t.app.router.send(
    { userId: or.id, handle: "or" },
    [`<@${session.ref}>`],
    "Welcome back",
    false,
  );
  expect(sent.results[0]).toMatchObject({ status: "queued" });
  const [own] = await t.sql<{ to_id: string; redirected_from: string | null }[]>`
    select to_id, redirected_from from messages where body = 'Welcome back'`;
  expect(own).toEqual({ to_id: session.id, redirected_from: null });
  // Nothing the session read after its restore is a moved row.
  const got = driver
    .startsOf(session.handle)
    .flatMap((x) => x.sent.flat())
    .map((m) => m.parts.map((part) => part.body).join(""))
    .join("\n");
  expect(got).not.toContain("body w-human");
});

/** Backends waiting on a row lock whose statement matches `like`. */
const lockWaiters = async (like: string) =>
  (
    await t.sql`select 1 from pg_stat_activity
      where wait_event_type = 'Lock' and query ilike ${`%${like}%`} and pid <> pg_backend_pid()`
  ).length;

test.each([
  ["the send gets the locks first, so the end moves its row", "send"],
  ["the end gets the locks first, so the send is redirected", "end"],
] as const)("a send racing the End reaches main once: %s", async (_n, first) => {
  const { session } = await startSession("pricing");
  // Handing over is out of this test: the rows stay pending, so where they are is what is read.
  vi.spyOn(t.app.runtimes, "deliver").mockResolvedValue(undefined);
  // Something holds both agents' rows (as an End in flight would); the first to queue behind it gets them first.
  let release = () => {};
  const held = new Promise<void>((r) => {
    release = r;
  });
  let holding = () => {};
  const isHolding = new Promise<void>((r) => {
    holding = r;
  });
  const holder = t.sql.begin(async (sql) => {
    await sql`select id from agents where id in (${cpo.id}, ${session.id}) order by id for no key update`;
    holding();
    await held;
  });
  await isHolding;
  const send = () =>
    t.app.router
      .send({ userId: or.id, handle: "or" }, [`<@${session.ref}>`], "Racing", false)
      .then((r) => r.results[0]);
  const end = () => t.app.agents.archive(session.ref, human());
  let result: Promise<unknown>;
  let ended: Promise<unknown>;
  if (first === "send") {
    result = send();
    await vi.waitFor(async () => expect(await lockWaiters("for share")).toBe(1));
    ended = end();
    await vi.waitFor(async () => expect(await lockWaiters("for no key update")).toBe(1));
  } else {
    ended = end();
    await vi.waitFor(async () => expect(await lockWaiters("for no key update")).toBe(1));
    result = send();
    await vi.waitFor(async () => expect(await lockWaiters("for share")).toBe(1));
  }
  release();
  await holder;
  const [r] = (await Promise.all([result, ended])) as [Record<string, unknown>, unknown];
  expect(r).toMatchObject({ status: "queued" });
  const rows = await t.sql<{ to_id: string; redirected_from: string | null; state: string }[]>`
    select to_id, redirected_from, state from messages where body = 'Racing'`;
  expect(rows).toEqual([{ to_id: cpo.id, redirected_from: session.id, state: "pending" }]);
});

test("a send naming a session and its main, the session ended between resolve and lock, writes one row to main", async () => {
  const { session } = await startSession("pricing");
  vi.spyOn(t.app.runtimes, "deliver").mockResolvedValue(undefined);
  let release = () => {};
  const held = new Promise<void>((r) => {
    release = r;
  });
  let holding = () => {};
  const isHolding = new Promise<void>((r) => {
    holding = r;
  });
  const holder = t.sql.begin(async (sql) => {
    await sql`select id from agents where id in (${cpo.id}, ${session.id}) order by id for no key update`;
    holding();
    await held;
  });
  await isHolding;
  const ended = t.app.agents.archive(session.ref, human());
  await vi.waitFor(async () => expect(await lockWaiters("for no key update")).toBe(1));
  const result = t.app.router.send(
    { userId: or.id, handle: "or" },
    [`<@${session.ref}>`, "@cpo"],
    "Both",
    false,
  );
  await vi.waitFor(async () => expect(await lockWaiters("for share")).toBe(1));
  release();
  await holder;
  const [r] = await Promise.all([result, ended]);
  expect(r.results).toHaveLength(2);
  const rows = await t.sql<{ to_id: string; redirected_from: string | null }[]>`
    select to_id, redirected_from from messages where body = 'Both'`;
  expect(rows).toHaveLength(1);
  expect(rows[0]?.to_id).toBe(cpo.id);
});

test("with main not live, the End moves nothing: the rows stay pending on the ended session (Q74)", async () => {
  const { session } = await startSession("pricing");
  await t.sql`insert into messages (id, kind, from_id, to_id, recipient_ids, body)
    values ('w-stay', 'message', ${or.id}, ${session.id}, ${[session.id]}, 'Stays')`;
  await t.sql`update agents set archived_at = now() where id = ${cpo.id}`;
  await t.app.agents.archive(session.ref, human());
  const [row] = await t.sql<{ to_id: string; state: string; redirected_from: string | null }[]>`
    select to_id, state, redirected_from from messages where id = 'w-stay'`;
  expect(row).toEqual({ to_id: session.id, state: "pending", redirected_from: null });
});

/** The rendered envelope of a message main was handed, with what differs per session and per row blanked out. */
const shapeOf = (m: BrownieMessage, s: { ref: string; handle: string }) =>
  renderEnvelopes([m])
    .replaceAll(mentionOfAgent(s), "<SESSION>")
    .replace(/ (id|at|time|ts|seq)="[^"]*"/g, "");

test("main receives a moved message exactly as a send-time redirect, and a running main reads it in its next batch", async () => {
  const { session } = await startSession("pricing");
  const other = await archivedSession("other");
  await t.sql`insert into messages (id, kind, from_id, to_id, recipient_ids, body)
    values ('w-moved', 'message', ${or.id}, ${session.id}, ${[session.id]}, 'Is the price final?')`;
  await t.app.agents.archive(session.ref, human());
  const moved = await parentGot(
    (x) => x.kind === "message" && x.redirectedFrom === mentionOfAgent(session),
  );
  await t.app.inject({
    method: "POST",
    url: "/api/messages",
    headers: { cookie },
    payload: { to: [other.session.ref], body: "Is the price final?", urgent: false },
  });
  const sent = await parentGot(
    (x) => x.kind === "message" && x.redirectedFrom === mentionOfAgent(other.session),
  );
  const text = renderEnvelopes([moved.m]);
  expect(text).toContain(` for="${mentionOfAgent(session)}"`);
  expect(text).toContain(`\n(for ${mentionOfAgent(session)}, archived) Is the price final?\n`);
  expect(shapeOf(moved.m, session)).toBe(shapeOf(sent.m, other.session));
});

test("a hibernated main is woken by moved messages", async () => {
  const { session } = await startSession("pricing");
  await t.sql`insert into messages (id, kind, from_id, to_id, recipient_ids, body)
    values ('w-wake', 'message', ${or.id}, ${session.id}, ${[session.id]}, 'Wake main')`;
  await (await runtimeOf(t.app, "cpo"))?.stop({ graceMs: 1000, termWaitMs: 2000 });
  const starts = driver.startsOf("cpo").length;
  await t.app.agents.archive(session.ref, human());
  await vi.waitFor(() => expect(driver.startsOf("cpo").length).toBeGreaterThan(starts));
  const { m } = await parentGot((x) => x.parts.some((part) => part.body === "Wake main"));
  expect(m.redirectedFrom).toBe(mentionOfAgent(session));
});

test("the sender's chat shows a moved message as redirected to main, not Waiting, and the human sender is told", async () => {
  const { session } = await startSession("pricing");
  const other = await archivedSession("other");
  await t.sql`insert into messages (id, kind, from_id, to_id, recipient_ids, body)
    values ('w-chat', 'message', ${or.id}, ${session.id}, ${[session.id]}, 'Moved words')`;
  const frames: unknown[] = [];
  t.app.bus.subscribeUser(or.id, (f) => frames.push(f));
  await t.app.agents.archive(session.ref, human());
  await t.app.inject({
    method: "POST",
    url: "/api/messages",
    headers: { cookie },
    payload: { to: [other.session.ref], body: "Sent words", urgent: false },
  });
  const chat = async (ref: string) =>
    (
      (
        await t.app.inject({ method: "GET", url: `/api/agents/${ref}/chat`, headers: { cookie } })
      ).json() as ChatPage
    ).entries;
  const rowOf = async (body: string) =>
    (await chat(cpo.ref)).find((e) => e.kind === "message" && e.body === body);
  const moved = await rowOf("Moved words");
  const sent = await rowOf("Sent words");
  expect(moved).toMatchObject({
    redirectedFrom: { ref: session.ref },
    recipients: [{ ref: cpo.ref }],
  });
  expect(Object.keys(moved ?? {}).sort()).toEqual(Object.keys(sent ?? {}).sort());
  // Not in the ended session's own chat any more.
  expect(
    (await chat(session.ref)).some((e) => e.kind === "message" && e.body === "Moved words"),
  ).toBe(false);
  expect(frames).toEqual(
    expect.arrayContaining([
      { type: "chat_changed", agent: session.ref },
      { type: "chat_changed", agent: cpo.ref },
    ]),
  );
});

test("a message written to the session's process before session_started, then End: the exit re-pends it and it moves to main once", async () => {
  const { session, started } = await t.app.sessions.start({
    agent: cpo,
    from: "main",
    starter: { kind: "human", id: or.id },
    name: "pricing",
    firstMessage: "Look into pricing.",
  });
  await started;
  const p = await procOf(session.handle);
  await vi.waitFor(() => expect(p.sent.length).toBeGreaterThan(0));
  const [first] = await t.sql<{ id: string; seq: number | null; state: string }[]>`
    select id, delivered_event_seq as seq, state from messages where to_id = ${session.id}`;
  expect(first?.seq).not.toBeNull(); // written to the process, session_started not seen
  vi.spyOn(t.app.runtimes, "deliver").mockResolvedValue(undefined);
  await t.app.agents.archive(session.ref, human());
  await vi.waitFor(async () => {
    const r = await stateOf(first?.id ?? "");
    expect(r).toMatchObject({ to_id: cpo.id, redirected_from: session.id, state: "pending" });
  });
  const left =
    await t.sql`select id from messages where to_id = ${session.id} and state = 'pending'`;
  expect(left).toEqual([]);
  const copies =
    await t.sql`select id from messages where body = ${(await stateOf(first?.id ?? ""))?.body ?? ""}`;
  expect(copies).toHaveLength(1);
});

// Spec §6.4: restoring an ex-main (the conversation Start over set aside).
/** cpo failed to resume ("again" was sent), and Or started it over: the ended conversation is the ex-main. */
async function exMain() {
  const rt = await runtimeOf(t.app, "cpo");
  if (!rt) throw new Error("no runtime");
  await rt.hibernate("apply_changes");
  await rt.settled();
  await t.app.router.send({ userId: or.id, handle: "or" }, [`<@${cpo.ref}>`], "again", false);
  const p = (await vi.waitFor(() => {
    const last = driver.startsOf("cpo").at(-1);
    if (!last || driver.startsOf("cpo").length < 2) throw new Error("not restarted");
    return last;
  })) as FakeProcess;
  p.emit({
    type: "error",
    source: "resume",
    message: "No conversation found with session ID sess-p",
  });
  await rt.settled();
  const res = await t.app.inject({
    method: "POST",
    url: `/api/agents/${cpo.ref}/start-over`,
    headers: { cookie },
  });
  expect(res.statusCode).toBe(202);
  await rt.settled();
  const ref = res.json().endedSession as string;
  const [ex] = await t.sql<{ id: string; handle: string }[]>`
    select p.id, p.handle from principals p where p.ref = ${ref}`;
  if (!ex) throw new Error("no ex-main");
  return { ex: { ...ex, ref }, before: await archivedOf(ex.id) };
}
const restoreRoute = (ref: string) =>
  t.app.inject({ method: "POST", url: `/api/agents/${ref}/unarchive`, headers: { cookie } });
const failResume = async (handle: string) => {
  const p = await procOf(handle);
  p.emit({
    type: "error",
    source: "resume",
    message: "No conversation found with session ID sess-p",
  });
  return p;
};
const errorOf = async (id: string) =>
  (await t.sql<{ error_kind: string | null }[]>`select error_kind from agents where id = ${id}`)[0]
    ?.error_kind;

test("an ex-main restored whose resume fails is ended again, keeps who ended it and reads resume_unrecoverable", async () => {
  const { ex, before } = await exMain();
  expect(before?.archived_by).toBe(or.id);
  const res = await restoreRoute(ex.ref);
  expect(res.statusCode).toBe(200); // answers at once: the outcome comes later
  await failResume(ex.handle);
  await vi.waitFor(async () => expect((await archivedOf(ex.id))?.archived_at).not.toBeNull());
  expect(await archivedOf(ex.id)).toEqual(before);
  expect(await errorOf(ex.id)).toBe("resume_unrecoverable");
  const [wasMain] = await t.sql<{ was_main: boolean }[]>`
    select (was_main_until = archived_at) as was_main from agents where id = ${ex.id}`;
  expect(wasMain?.was_main).toBe(true);
  // No notes of an end: the ex-main was ended by Start over, and ends again as it was.
  expect(
    await t.sql`select id from messages where (notice = 'chat_action' and action->>'verb' = 'session_ended')
      or (kind = 'peer_left' and subject_agent_id = ${ex.id})`,
  ).toEqual([]);
});

test("an ex-main whose resume succeeds is live and its idle clock restarts", async () => {
  const { ex } = await exMain();
  const activity = async () =>
    (
      await t.sql<
        { at: number }[]
      >`select (extract(epoch from last_activity_at) * 1000)::float8 as at from agents where id = ${ex.id}`
    )[0]?.at ?? 0;
  const was = await activity();
  await restoreRoute(ex.ref);
  const p = await procOf(ex.handle);
  expect(p.opts.resumeSessionId).toBe("sess-p");
  await startedAs(ex.id, "ex_main_restore");
  await vi.waitFor(() => expect(p.sent.length).toBeGreaterThan(0));
  p.emit(ev.session("sess-p"), ev.turn(), ev.usage(), ev.end());
  await (await runtimeOf(t.app, ex.handle))?.settled();
  expect((await archivedOf(ex.id))?.archived_at).toBeNull();
  expect(await errorOf(ex.id)).toBeNull();
  expect(await activity()).toBeGreaterThan(was);
});

/** Restore the ex-main and let its resume succeed: it is live, an ordinary session again. */
async function restoredAndLive() {
  const made = await exMain();
  await restoreRoute(made.ex.ref);
  const p = await procOf(made.ex.handle);
  await vi.waitFor(() => expect(p.sent.length).toBeGreaterThan(0));
  p.emit(ev.session("sess-p"), ev.turn(), ev.usage(), ev.end());
  await (await runtimeOf(t.app, made.ex.handle))?.settled();
  expect((await archivedOf(made.ex.id))?.archived_at).toBeNull();
  return made;
}

test("a restored ex-main's summary has no wasMainUntil, so it reads as an ordinary session", async () => {
  const { ex } = await restoredAndLive();
  const list = await t.app.inject({ method: "GET", url: "/api/agents", headers: { cookie } });
  const row = (
    list.json() as { agents: { ref: string; session?: { wasMainUntil?: string } }[] }
  ).agents.find((a) => a.ref === ex.ref);
  expect(row?.session).toBeDefined();
  expect(row?.session?.wasMainUntil).toBeUndefined();
});

test("a later ordinary resume failure of a restored ex-main does not end it again", async () => {
  const { ex } = await restoredAndLive();
  const rt = await runtimeOf(t.app, ex.handle);
  await rt?.hibernate("apply_changes");
  await rt?.settled();
  const starts = driver.startsOf(ex.handle).length;
  await t.app.router.send({ userId: or.id, handle: "or" }, [`<@${ex.ref}>`], "hello again", false);
  await vi.waitFor(() => expect(driver.startsOf(ex.handle).length).toBe(starts + 1));
  await failResume(ex.handle);
  await rt?.settled();
  await vi.waitFor(async () => expect(await errorOf(ex.id)).toMatch(/^resume/));
  // Handled like any session's: errored and still live, not re-archived as an ex-main.
  await new Promise((r) => setTimeout(r, 200));
  expect((await archivedOf(ex.id))?.archived_at).toBeNull();
});

test("restoring an ex-main with no pending message starts a resume", async () => {
  const { ex } = await exMain();
  const starts = driver.startsOf(ex.handle).length;
  await restoreRoute(ex.ref);
  await vi.waitFor(() => expect(driver.startsOf(ex.handle).length).toBe(starts + 1));
  await startedAs(ex.id, "ex_main_restore");
  await failResume(ex.handle);
  await vi.waitFor(async () => expect((await archivedOf(ex.id))?.archived_at).not.toBeNull());
});

test("an ex-main can't be restored while its agent is archived", async () => {
  const { ex } = await exMain();
  await t.app.agents.archive(cpo.ref, human(), { confirm: true });
  const res = await restoreRoute(ex.ref);
  expect(res.statusCode).toBe(409);
  expect(res.json().error).toMatchObject({
    code: "parent_archived",
    message: `Restore ${mentionOfAgent(cpo)} first.`,
  });
  expect((await archivedOf(ex.id))?.archived_at).toEqual(expect.any(Number));
});

test("a Chief of Staff's ex-main can't be restored", async () => {
  const { ex } = await exMain();
  await t.sql`update agents set chief_of_staff = true where id = ${cpo.id}`;
  const res = await restoreRoute(ex.ref);
  expect(res.statusCode).toBe(409);
  expect((await archivedOf(ex.id))?.archived_at).toEqual(expect.any(Number));
});

test("a message sent to an ex-main while it restores moves to main when the resume fails", async () => {
  const { ex } = await exMain();
  await restoreRoute(ex.ref);
  const p = await procOf(ex.handle);
  await t.app.router.send(
    { userId: or.id, handle: "or" },
    [`<@${ex.ref}>`],
    "hello old one",
    false,
  );
  await failResume(ex.handle);
  await vi.waitFor(async () => expect((await archivedOf(ex.id))?.archived_at).not.toBeNull());
  await vi.waitFor(async () => {
    const [r] = await t.sql<{ to_id: string; redirected_from: string | null }[]>`
      select to_id, redirected_from from messages where body = 'hello old one'`;
    expect(r).toEqual({ to_id: cpo.id, redirected_from: ex.id });
  });
  expect(p).toBeDefined();
});

test("a message the failed restore's exit hands back while the ex-main is being ended again moves to main", async () => {
  const { ex } = await exMain();
  await restoreRoute(ex.ref);
  const p = await procOf(ex.handle);
  await t.app.router.send({ userId: or.id, handle: "or" }, [`<@${ex.ref}>`], "too soon", false);
  const row = async () =>
    (
      await t.sql<
        {
          to_id: string;
          redirected_from: string | null;
          state: string;
          delivered_event_seq: number | null;
        }[]
      >`select to_id, redirected_from, state, delivered_event_seq from messages where body = 'too soon'`
    )[0];
  expect((await row())?.delivered_event_seq).not.toBeNull(); // written to the process
  const hold = await holdAfterMove();
  try {
    p.holdStop = true; // the process's exit waits until the end is between its two statements
    await failResume(ex.handle);
    await hold.reached();
    p.releaseStop();
    // Handed back by the exit.
    await vi.waitFor(async () => expect((await row())?.delivered_event_seq).toBeNull(), LOADED);
    await hold.release();
    await vi.waitFor(
      async () =>
        expect(await row()).toMatchObject({
          to_id: cpo.id,
          redirected_from: ex.id,
          state: "pending",
        }),
      LOADED,
    );
  } finally {
    await hold.undo();
  }
});

test("a person's message moved to an errored main wakes it as a human message and makes a resume attempt", async () => {
  const { session } = await startSession("pricing");
  // Pending on the session (a send would be written to its running process, which read it).
  await t.sql`insert into messages (id, kind, from_id, to_id, recipient_ids, body)
    values ('w-human', 'message', ${or.id}, ${session.id}, ${[session.id]}, 'still there?')`;
  // Main errors (a resume failure a human's message may retry), after the session already has the person's message.
  const rt = await runtimeOf(t.app, "cpo");
  if (!rt) throw new Error("no runtime");
  await rt.hibernate("apply_changes");
  await rt.settled();
  await t.app.router.send({ userId: or.id, handle: "or" }, [`<@${cpo.ref}>`], "again", false);
  const p = await vi.waitFor(() => {
    if (driver.startsOf("cpo").length < 2) throw new Error("not restarted");
    return driver.startsOf("cpo").at(-1) as FakeProcess;
  });
  p.emit({ type: "error", source: "resume", message: "boom" });
  await rt.settled();
  expect(rt.live().status).toBe("errored");
  const starts = driver.startsOf("cpo").length;
  await t.app.agents.archive(session.ref, human());
  await vi.waitFor(() => expect(driver.startsOf("cpo").length).toBe(starts + 1));
  expect((await wakeReasons(cpo.id)).at(-1)).toBe("message");
});
