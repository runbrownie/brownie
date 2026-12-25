import path from "node:path";
import { HARNESSES } from "@brownie/shared";
import { mentionOf } from "@brownie/shared/mentions";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ev, FakeDriver, type FakeProcess } from "../agents/testing/fake-driver.ts";
import { hostMountPoint } from "../drive/mount-config.ts";
import type { AgentRecord } from "../principals/principal-store.ts";
import { agentRowOf, makeTestApp, runtimeOf } from "../test/helpers.ts";
import { compactThreshold } from "./session-service.ts";
import {
  claudeProjectDir,
  claudeSession,
  codexRollout,
  compactedSession,
  completeTurn,
  driveTree,
  sessionTranscript,
  unfinishedSession,
} from "./testing.ts";

// B2 §7.3: SessionService.start, against real Postgres and the scripted harness driver.
let t: Awaited<ReturnType<typeof makeTestApp>>;
let driver: FakeDriver;
let cookie: string;
let or: { id: string; name: string };
let cpo: AgentRecord;
let workdir: string;

const ANCHOR = "a-1";
const missing = (handle: string) => `Couldn't find @${handle}'s last completed turn.`;

beforeEach(async () => {
  driver = new FakeDriver();
  t = await makeTestApp({
    harnesses: { claude: { driver }, codex: { driver }, antigravity: { driver } },
  });
  const me = await t.signUpUser({ handle: "or", name: "Or" });
  cookie = me.cookie;
  or = { id: me.user.id, name: me.user.name };
  await t.seedAgent({ handle: "cpo" });
  cpo = (await agentRowOf(t.app, "cpo")) as AgentRecord;
  workdir = t.seededWorkdir("cpo");
});
afterEach(() => t.close());

/** One of the parent's config folders on the drive, where every process of its workspace keeps its files. */
const cfgOf = (dir = ".claude-config") => `/agents/${cpo.ref}/${dir}`;
const put = async (file: string, content: string) => {
  await t.drive.write(file, Buffer.from(content));
};
const read = async (file: string) => (await t.drive.read(file))?.body.toString("utf8");
const tree = (dir: string) => driveTree(t.drive, dir);
/** The files a start generated in one of the parent's config folders on the drive, by path. */
const driveFilesOf = (ref: string, dir: string) =>
  Object.fromEntries(
    [...t.drive.files()]
      .filter(([f]) => f.startsWith(`/agents/${ref}/${dir}/`))
      .map(([f, body]) => [f, body.toString("base64")]),
  );
/** The parent ran one completed turn on session `sess-p`, whose JSONL is on the drive. */
async function parentRan(
  o: { anchor?: string; contextTokens?: number; recorded?: string; unfinished?: true } = {},
) {
  await completeTurn(t, driver, {
    handle: "cpo",
    ref: t.seededRef("cpo"),
    cookie,
    sessionId: "sess-p",
  });
  await put(
    path.join(claudeProjectDir(cfgOf(), workdir), "sess-p.jsonl"),
    o.unfinished ? unfinishedSession() : claudeSession(o.anchor ?? ANCHOR, o.contextTokens),
  );
}
const human = () => ({ kind: "human" as const, id: or.id });
const start = (o: Partial<Parameters<typeof t.app.sessions.start>[0]> = {}) =>
  t.app.sessions.start({
    agent: cpo,
    starter: human(),
    from: "main",
    name: "pricing",
    firstMessage: "Work out the pricing.\nThen tell me.",
    ...o,
  });
/** The handle a session named `name` got: its suffix is random, so a test finds the session by its name. */
const handleNamed = async (name: string): Promise<string> => {
  const [r] = await t.sql<{ handle: string }[]>`
    select p.handle from agents a join principals p on p.id = a.id
    where a.session_name = ${name} order by a.created_at desc limit 1`;
  if (!r) throw new Error(`no session named ${name}`);
  return r.handle;
};
const procOf = async (handle: string): Promise<FakeProcess> => {
  await vi.waitFor(() => {
    if (!driver.startsOf(handle).length) throw new Error(`${handle} not started`);
  });
  return driver.startsOf(handle).at(-1) as FakeProcess;
};
const rows = (sql: typeof t.sql, toId: string) =>
  sql<{ kind: string; notice: string | null; body: string; subject_agent_id: string | null }[]>`
    select kind, notice, body, subject_agent_id from messages where to_id = ${toId} order by created_at`;
test("a human's Session request makes a session forked at the parent's last completed turn and delivers the brief as that human's message", async () => {
  await parentRan();
  const { session, started } = await start();
  await started;
  expect(session).toMatchObject({
    kind: "session",
    reportsTo: cpo.id,
    handle: expect.stringMatching(/^cpo-pricing-/),
    sessionName: "pricing",
    displayName: "Test agent · pricing",
  });
  const p = await procOf(await handleNamed("pricing"));
  const fork = p.opts.fork as { snapshotId: string };
  expect(fork.snapshotId).toBe(session.id); // named by the session, so a restart finds it (Q90)
  // The snapshot is the cut copy (bookkeeping after the anchor dropped), in the session's own config dir.
  const sessionCfg = cfgOf(`.claude-config-${session.ref}`);
  expect(
    await read(path.join(claudeProjectDir(sessionCfg, workdir), `${fork.snapshotId}.jsonl`)),
  ).toBe(`${claudeSession(ANCHOR).split("\n").slice(0, 2).join("\n")}\n`);
  // The process runs with that config folder, as its runner shows the drive: it finds the copy there.
  expect(p.spec.env.CLAUDE_CONFIG_DIR).toBe(
    path.join(hostMountPoint(cpo.ref, t.home), "agents", cpo.ref, `.claude-config-${session.ref}`),
  );
  p.emit(ev.session("sess-b"));
  await vi.waitFor(async () =>
    expect((await agentRowOf(t.app, await handleNamed("pricing")))?.sessionId).toBe("sess-b"),
  );
  // The brief is the first input, from the human.
  await vi.waitFor(() => expect(p.sent.length).toBe(1));
  expect(p.sent[0]?.[0]).toMatchObject({
    kind: "message",
    fromKind: "human",
    parts: [expect.objectContaining({ body: "Work out the pricing.\nThen tell me." })],
  });
  expect(p.controls).toEqual([]); // a small context: no compaction
});

test("the session's runtime holds its fork before it is published; a failed publish doesn't lose the brief (M2)", async () => {
  await parentRan();
  // biome-ignore lint/suspicious/noExplicitAny: the service's deps are private; the test swaps one port
  const deps = (t.app.sessions as any).d as { publishPrincipal: (id: string) => Promise<void> };
  const forkHeld: boolean[] = [];
  vi.spyOn(deps, "publishPrincipal").mockImplementation(async (id) => {
    // Anything that reaches the session from here on finds its fork already set: never FORK_LOST.
    forkHeld.push(t.app.runtimes.byId(id)?.needsFork(null) === false);
    throw new Error("publish failed");
  });
  const { session, started } = await start();
  await started;
  expect(forkHeld).toEqual([true]);
  const p = await procOf(await handleNamed("pricing"));
  expect(p.opts).toEqual({ fork: { snapshotId: session.id }, transport: expect.any(Function) });
  p.emit(ev.session("sess-b"));
  await vi.waitFor(() => expect(p.sent.length).toBe(1));
  expect(JSON.stringify(p.sent[0])).toContain("Work out the pricing.");
});

test("a session's brief from a human, unanswered at loop end, earns the session a reminder", async () => {
  await parentRan();
  await (await start()).started;
  const p = await procOf(await handleNamed("pricing"));
  p.emit(ev.session("sess-b"), ev.turn(), ev.usage());
  await vi.waitFor(() => expect(p.sent.length).toBe(1));
  p.emit(ev.end());
  await vi.waitFor(() => expect(p.sent.length).toBe(2));
  expect(p.sent[1]?.[0]?.parts[0]?.body).toContain("Before you go idle:");
});

test("a session start sends peer_joined to the parent only, and a session_started action row to the human who started it", async () => {
  // Another report of the parent: a peer of the session in the org tree, told nothing.
  await t.seedAgent({ handle: "dev", reportsTo: cpo.id });
  const dev = (await agentRowOf(t.app, "dev")) as AgentRecord;
  await parentRan();
  const { session, started } = await start();
  await started;
  const notes = (await rows(t.sql, cpo.id)).filter((r) => r.kind === "peer_joined");
  expect(notes).toEqual([
    {
      kind: "peer_joined",
      notice: "report",
      subject_agent_id: session.id,
      body: `${mentionOf(session.ref)} joined as one of your sessions, started by Or.`,
    },
  ]);
  expect((await rows(t.sql, dev.id)).filter((r) => r.kind.startsWith("peer_"))).toEqual([]);
  const actions = await t.sql<{ from_id: string; action: Record<string, unknown> }[]>`
    select from_id, action from messages where notice = 'chat_action' and to_id = ${or.id}`;
  expect(actions).toEqual([
    {
      from_id: cpo.id,
      action: expect.objectContaining({
        verb: "session_started",
        subjectKind: "agent",
        subject: session.ref,
        actor: { kind: "human", name: "Or" },
        failed: false,
      }),
    },
  ]);
});

test("the parent's instruction file, config dirs and config documents are unchanged by a session start", async () => {
  await parentRan();
  const own = await tree(cfgOf());
  const generated = driveFilesOf(cpo.ref, ".claude-config");
  const docs = await t.app.configStore.read(t.seededRef("cpo"));
  expect(Object.keys(generated)).toContain(`/agents/${cpo.ref}/.claude-config/CLAUDE.md`);
  await (await start()).started;
  const p = await procOf(await handleNamed("pricing"));
  p.emit(ev.session("sess-b"), ev.turn(), ev.usage(), ev.end());
  await (await runtimeOf(t.app, await handleNamed("pricing")))?.settled();
  // The one addition: the shared memory folder the session links to, created (empty) in the parent's project folder.
  const memory = path.relative(cfgOf(), path.join(claudeProjectDir(cfgOf(), workdir), "memory"));
  expect(own).not.toHaveProperty(memory);
  expect(await tree(cfgOf())).toEqual({ ...own, [memory]: "<dir>" });
  expect(driveFilesOf(cpo.ref, ".claude-config")).toEqual(generated);
  expect(await t.app.configStore.read(t.seededRef("cpo"))).toEqual(docs);
});

test("a fork cuts main's transcript and writes the copy under the session's config folder", async () => {
  await parentRan();
  const project = claudeProjectDir(cfgOf(), workdir);
  // Main's transcript runs on past its last clean point, and has a sidecar folder (its subagents' transcripts).
  await put(
    path.join(project, "sess-p.jsonl"),
    `${claudeSession(ANCHOR)}${JSON.stringify({ type: "user", uuid: "p-2", sessionId: "sess-p" })}\n`,
  );
  await put(path.join(project, "sess-p", "subagents", "agent-1.jsonl"), '{"uuid":"s"}\n');
  const { session, started } = await start();
  await started;
  const sessionProject = claudeProjectDir(cfgOf(`.claude-config-${session.ref}`), workdir);
  expect(await tree(sessionProject)).toEqual({
    [`${session.id}.jsonl`]: Buffer.from(
      `${claudeSession(ANCHOR).split("\n").slice(0, 2).join("\n")}\n`,
    ).toString("base64"),
    [session.id]: "<dir>",
    [`${session.id}/subagents`]: "<dir>",
    [`${session.id}/subagents/agent-1.jsonl`]: Buffer.from('{"uuid":"s"}\n').toString("base64"),
    memory: `<link ${path.join(project, "memory")}>`,
  });
  // Main's own files are left as they were.
  expect(await read(path.join(project, "sess-p.jsonl"))).toContain('"uuid":"p-2"');
  expect(await read(path.join(project, "sess-p", "subagents", "agent-1.jsonl"))).toBe(
    '{"uuid":"s"}\n',
  );
});

test("a fork's memory folder is a link to main's", async () => {
  await parentRan();
  const project = claudeProjectDir(cfgOf(), workdir);
  const { session, started } = await start();
  await started;
  const sessionProject = claudeProjectDir(cfgOf(`.claude-config-${session.ref}`), workdir);
  // A server link, to main's memory folder, made (empty) for it: a link's target must exist.
  expect(await t.drive.stat(path.join(sessionProject, "memory"))).toMatchObject({
    kind: "link",
    linkTarget: path.join(project, "memory"),
  });
  expect((await t.drive.stat(path.join(project, "memory")))?.kind).toBe("dir");
  // What the session writes there is main's.
  await put(path.join(project, "memory", "MEMORY.md"), "shared");
  expect(await t.drive.list(path.join(project, "memory"))).toEqual([
    expect.objectContaining({ name: "MEMORY.md", kind: "file" }),
  ]);
});

test("a From-main start with no completed turn is refused for a person and an agent, with no row; an Empty one needs none", async () => {
  const message = "@cpo can start sessions from main once it finishes a turn.";
  await expect(start({ starter: { kind: "agent", id: cpo.id } })).rejects.toMatchObject({
    status: 409,
    code: "no_completed_turn",
    message,
  });
  await expect(start()).rejects.toMatchObject({ code: "no_completed_turn", message });
  expect(await t.sql`select id from agents where kind = 'session'`).toEqual([]);
  const empty = await start({ from: "empty" });
  expect(empty.session).toMatchObject({ startedFrom: "empty", startedBy: or.id });
});

test("a session file with no finished turn refuses the start (422 fork_failed) and leaves no session (Claude)", async () => {
  await parentRan({ unfinished: true });
  await expect(start()).rejects.toMatchObject({
    status: 422,
    code: "fork_failed",
    message: "Couldn't start from main.",
  });
  expect(await t.sql`select id from agents where kind = 'session'`).toEqual([]);
  expect(await t.sql`select id from principals where handle like 'cpo-pricing%'`).toEqual([]);
  expect((await rows(t.sql, cpo.id)).filter((r) => r.kind.startsWith("peer_"))).toEqual([]);
  expect(
    (await t.drive.list(`/agents/${cpo.ref}`))
      .map((e) => e.name)
      .filter((n) => n.startsWith(".claude-config-")),
  ).toEqual([]);
});

test("a session started right after a manual compact is cut at the compaction's summary, not at the turn before it (Claude)", async () => {
  // The compact's turn records no anchor: the last recorded one is the turn before the compaction.
  await parentRan();
  await put(
    path.join(claudeProjectDir(cfgOf(), workdir), "sess-p.jsonl"),
    compactedSession(ANCHOR, "summary-1"),
  );
  const { session, started } = await start();
  await started;
  const p = await procOf(await handleNamed("pricing"));
  const fork = p.opts.fork as { snapshotId: string };
  const copy = await read(path.join(sessionProjectOf(session), `${fork.snapshotId}.jsonl`));
  // Up to and including the summary: the boundary is kept, the parent's running turn isn't.
  expect(copy).toBe(
    `${compactedSession(ANCHOR, "summary-1").split("\n").slice(0, 5).join("\n")}\n`,
  );
  expect(copy).not.toContain("tu-next");
});

test.each([
  [undefined, 100_000],
  [200_000, 100_000],
  [1_000_000, 500_000],
])("compactThreshold: a context window of %s compacts from %i tokens", (window, tokens) => {
  expect(compactThreshold(window)).toBe(tokens);
});

test("a large context starts with a compact around the brief; a small one doesn't", async () => {
  const COMPACT_THRESHOLD = compactThreshold();
  await parentRan({ contextTokens: COMPACT_THRESHOLD });
  const { session, started } = await start();
  await started;
  const p = await procOf(await handleNamed("pricing"));
  await vi.waitFor(() => expect(p.controls.length).toBe(1));
  const mention = await t.app.store.agentMention(session.id);
  const parent = await t.app.store.agentMention(cpo.id);
  expect(p.controls[0]).toEqual({
    kind: "control",
    cmd: "compact",
    arg: `Keep what this new topic needs and drop the rest. You are now ${mention}, an agent session of ${parent}, for this topic: Work out the pricing.\nThen tell me.`,
  });
  // The brief waits for the compaction's turn to end.
  expect(p.sent).toEqual([]);
  p.emit(ev.session("sess-b"), ev.turn(), ev.end({ command: "compact" }));
  await vi.waitFor(() => expect(p.sent.length).toBe(1));
  expect(p.sent[0]?.[0]).toMatchObject({ fromKind: "human" });
  // Small: one token under the threshold, no compaction.
  await put(
    path.join(claudeProjectDir(cfgOf(), workdir), "sess-p.jsonl"),
    claudeSession(ANCHOR, COMPACT_THRESHOLD - 1),
  );
  await (await start({ name: "small" })).started;
  const q = await procOf(await handleNamed("small"));
  await vi.waitFor(() => expect(q.sent.length).toBe(1));
  expect(q.controls).toEqual([]);
});

test("a session's start makes a sibling under the original, forked from main's file, not the caller's; the original gets one passive peer_joined naming both", async () => {
  await parentRan();
  const first = await start();
  await first.started;
  const p = await procOf(await handleNamed("pricing"));
  p.emit(ev.session("sess-b"), ev.turn(), ev.usage(), ev.end());
  await (await runtimeOf(t.app, await handleNamed("pricing")))?.settled();
  await put(
    path.join(
      claudeProjectDir(cfgOf(`.claude-config-${first.session.ref}`), workdir),
      "sess-b.jsonl",
    ),
    claudeSession("b-1"),
  );
  const pricing = (await agentRowOf(t.app, await handleNamed("pricing"))) as AgentRecord;
  const before = (await rows(t.sql, cpo.id)).length;
  const sib = await start({
    starter: { kind: "agent", id: pricing.id },
    name: "launch",
    firstMessage: "Plan the launch.",
  });
  await sib.started;
  expect(sib.session).toMatchObject({
    handle: expect.stringMatching(/^cpo-launch-/),
    reportsTo: cpo.id,
  });
  const q = await procOf(await handleNamed("launch"));
  const sessionCfg = cfgOf(`.claude-config-${sib.session.ref}`);
  const { snapshotId } = q.opts.fork as { snapshotId: string };
  expect(
    await read(path.join(claudeProjectDir(sessionCfg, workdir), `${snapshotId}.jsonl`)),
  ).toContain(`"uuid":"${ANCHOR}"`);
  expect(
    await read(path.join(claudeProjectDir(sessionCfg, workdir), `${snapshotId}.jsonl`)),
  ).not.toContain('"uuid":"b-1"');
  const added = (await rows(t.sql, cpo.id)).slice(before);
  expect(added.filter((r) => r.kind === "peer_joined")).toEqual([
    expect.objectContaining({
      body: `${mentionOf(sib.session.ref)} joined as your session, started by ${mentionOf(pricing.ref)} from its session.`,
    }),
  ]);
  // The calling session gets no note of its own; its brief came from it.
  expect((await rows(t.sql, pricing.id)).filter((r) => r.kind === "peer_joined")).toEqual([]);
  await vi.waitFor(() => expect(q.sent.length).toBe(1));
  expect(q.sent[0]?.[0]).toMatchObject({ fromKind: "agent" });
  // Its human starter (Or, who started pricing) gets the sibling's action row; the actor is an agent.
  const actions = await t.sql<{ action: { subject: string; actor: unknown } }[]>`
    select action from messages where notice = 'chat_action' and to_id = ${or.id} order by created_at`;
  expect(actions.at(-1)?.action).toMatchObject({
    subject: sib.session.ref,
    actor: { kind: "agent" },
  });
});

test("two sessions named pricing get different handles", async () => {
  await parentRan();
  const a = await start();
  await a.started;
  const b = await start();
  await b.started;
  expect(a.session.handle).toMatch(/^cpo-pricing-[a-z0-9]{5}$/);
  expect(b.session.handle).toMatch(/^cpo-pricing-[a-z0-9]{5}$/);
  expect(b.session.handle).not.toBe(a.session.handle);
  expect(b.session.sessionName).toBe("pricing");
  await expect(start({ name: "x".repeat(25) })).rejects.toMatchObject({
    status: 422,
    code: "name_too_long",
    extra: { limit: 24 },
  });
});

test("a name with no usable slug keeps its display name and gets the agent-id handle", async () => {
  await parentRan();
  const { session, started } = await start({ name: "🙂🙂" });
  await started;
  expect(session.handle).toMatch(/^cpo-[a-z0-9]{5}$/);
  expect(session.sessionName).toBe("🙂🙂");
  expect(session.displayName).toBe(`${cpo.displayName} · 🙂🙂`);
});

test("a Chief of Staff, a spawned agent, or a Codex agent with sessions off can't have sessions", async () => {
  await parentRan();
  await t.sql`update agents set chief_of_staff = true where id = ${cpo.id}`;
  await expect(start()).rejects.toMatchObject({ status: 409, code: "sessions_unavailable" });
  await t.sql`update agents set chief_of_staff = false, kind = 'ephemeral', reports_to = ${(await t.seedAgent({ handle: "boss" })).id} where id = ${cpo.id}`;
  await expect(start()).rejects.toMatchObject({ status: 409, code: "sessions_unavailable" });
  expect(await t.sql`select id from agents where kind = 'session'`).toEqual([]);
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
  await t.signUpUser({ handle: "or2" });
  await t.seedAgent({ handle: "cx", harness: "codex" });
  const cx = (await agentRowOf(t.app, "cx")) as AgentRecord;
  await expect(
    t.app.sessions.start({
      agent: cx,
      from: "main",
      starter: { kind: "agent", id: cx.id },
      name: "a",
      firstMessage: "b",
    }),
  ).rejects.toMatchObject({
    status: 409,
    code: "sessions_unavailable",
    message: "@cx can't have sessions.",
  });
});

test("a Codex session copies the rollout into its own CODEX_HOME and forks the source thread at the cut turn", async () => {
  await t.seedAgent({ handle: "cx", harness: "codex" });
  const cx = (await agentRowOf(t.app, "cx")) as AgentRecord;
  const cxDir = `/agents/${cx.ref}`;
  await completeTurn(t, driver, {
    handle: "cx",
    ref: cx.ref,
    cookie,
    sessionId: "thread-1",
  });
  const rel = path.join(
    "sessions",
    "2026",
    "12",
    "10",
    "rollout-2026-12-10T10-00-00-thread-1.jsonl",
  );
  await put(path.join(cxDir, ".codex-home", rel), codexRollout("turn-1"));
  const run = await t.app.sessions.start({
    agent: cx,
    from: "main",
    starter: human(),
    name: "pricing",
    firstMessage: "Price it.",
  });
  await run.started;
  const p = await procOf(await handleNamed("pricing"));
  expect(p.opts.fork).toEqual({ threadId: "thread-1", lastTurnId: "turn-1" });
  expect(await read(path.join(cxDir, `.codex-home-${run.session.ref}`, rel))).toBe(
    codexRollout("turn-1"),
  );
});

test("a Codex session started right after a compact forks at the compaction's turn, whatever turn was recorded last", async () => {
  await t.seedAgent({ handle: "cx", harness: "codex" });
  const cx = (await agentRowOf(t.app, "cx")) as AgentRecord;
  await completeTurn(t, driver, {
    handle: "cx",
    ref: cx.ref,
    cookie,
    sessionId: "thread-1",
  });
  // The rollout went on after the last recorded turn: a compaction (its own turn, completed) and a running turn.
  const line = (payload: object) => JSON.stringify({ type: "event_msg", payload });
  await put(
    path.join(
      `/agents/${cx.ref}`,
      ".codex-home",
      "sessions",
      "2026",
      "12",
      "10",
      "rollout-x-thread-1.jsonl",
    ),
    `${[
      codexRollout("turn-1").trimEnd(),
      line({ type: "task_started", turn_id: "turn-compact" }),
      JSON.stringify({ type: "compacted", payload: { message: "[summary]" } }),
      line({ type: "token_count", info: { last_token_usage: { total_tokens: 900 } } }),
      line({ type: "task_complete", turn_id: "turn-compact" }),
      line({ type: "task_started", turn_id: "turn-running" }),
    ].join("\n")}\n`,
  );
  const run = await t.app.sessions.start({
    agent: cx,
    from: "main",
    starter: human(),
    name: "pricing",
    firstMessage: "Price it.",
  });
  await run.started;
  expect((await procOf(await handleNamed("pricing"))).opts.fork).toEqual({
    threadId: "thread-1",
    lastTurnId: "turn-compact",
  });
});

test("a rollout with no completed turn refuses the start and leaves no session (Codex)", async () => {
  await t.seedAgent({ handle: "cx", harness: "codex" });
  const cx = (await agentRowOf(t.app, "cx")) as AgentRecord;
  await completeTurn(t, driver, {
    handle: "cx",
    ref: cx.ref,
    cookie,
    sessionId: "thread-1",
  });
  await put(
    path.join(
      `/agents/${cx.ref}`,
      ".codex-home",
      "sessions",
      "2026",
      "12",
      "10",
      "rollout-x-thread-1.jsonl",
    ),
    codexRollout("turn-2").split("\n").slice(0, 3).join("\n"),
  );
  await expect(
    t.app.sessions.start({
      agent: cx,
      from: "main",
      starter: human(),
      name: "pricing",
      firstMessage: "Price it.",
    }),
  ).rejects.toMatchObject({
    status: 422,
    code: "fork_failed",
    message: "Couldn't start from main.",
  });
  expect(await t.sql`select id from agents where kind = 'session'`).toEqual([]);
});

test("a Codex rollout is found only through real folders: a sessions folder or level that is a link isn't listed (I1)", async () => {
  await t.seedAgent({ handle: "cx", harness: "codex" });
  const cx = (await agentRowOf(t.app, "cx")) as AgentRecord;
  const cxDir = `/agents/${cx.ref}`;
  await completeTurn(t, driver, {
    handle: "cx",
    ref: cx.ref,
    cookie,
    sessionId: "thread-1",
  });
  // The rollout sits in a tree outside the agent's folder; the agent links its sessions folder (then a level) to it.
  const outside = "/agents/someone-else/.codex-home/sessions";
  await put(
    path.join(outside, "2026", "12", "10", "rollout-2026-12-10T10-00-00-thread-1.jsonl"),
    codexRollout("turn-1"),
  );
  const sessions = path.join(cxDir, ".codex-home", "sessions");
  await t.drive.removeFolder(sessions);
  await t.drive.link(sessions, outside);
  const go = (name: string) =>
    t.app.sessions.start({
      agent: cx,
      from: "main",
      starter: human(),
      name,
      firstMessage: "Price it.",
    });
  await expect(go("one")).rejects.toMatchObject({ code: "fork_failed" });
  await t.drive.unlink(sessions);
  await t.drive.link(path.join(sessions, "2026"), path.join(outside, "2026"));
  await expect(go("two")).rejects.toMatchObject({ code: "fork_failed" });
  expect(await t.sql`select id from agents where kind = 'session'`).toEqual([]);
});

const sessionProjectOf = (session: AgentRecord) =>
  claudeProjectDir(cfgOf(`.claude-config-${session.ref}`), workdir);
const messageSession = (session: AgentRecord, body = "anything?") =>
  t.app.inject({
    method: "POST",
    url: "/api/messages",
    headers: { cookie },
    payload: { to: [session.ref], body, urgent: false },
  });
const restart = (session: AgentRecord) =>
  t.app.inject({ method: "POST", url: `/api/agents/${session.ref}/restart`, headers: { cookie } });
const pendingTo = async (id: string) =>
  (
    await t.sql<{ body: string }[]>`
      select body from messages where to_id = ${id} and kind = 'message' and state = 'pending' order by created_at`
  ).map((r) => r.body);

test("a fork failure is not retried, and a message doesn't start a blank session", async () => {
  await parentRan();
  const { session, started } = await start();
  await started;
  const rt = await forkCarried(session);
  expect(rt?.live()).toMatchObject({
    status: "errored",
    errorKind: "fork_failed",
    lastError: CARRIED,
  });
  const before = driver.startsOf(session.handle).length;
  // A human's message queues like any message to an errored agent: nothing starts, so no session without the parent's context.
  expect((await messageSession(session)).statusCode).toBeLessThan(300);
  await rt?.settled();
  expect(driver.startsOf(session.handle)).toHaveLength(before);
  expect(await pendingTo(session.id)).toEqual(["anything?"]);
  expect(rt?.live()).toMatchObject({ status: "errored", errorKind: "fork_failed" });
});

test("a session with no session and no fork to take refuses to start: errored fork_failed, never a blank session", async () => {
  await parentRan();
  // A session whose pending fork was lost (it lives in memory only: a server restart before its first start).
  const lost = await t.seedAgent({ handle: "cpo-lost", reportsTo: cpo.id });
  await t.sql`update agents set kind = 'session', started_by = ${cpo.id}, started_from = 'main' where id = ${lost.id}`;
  const session = (await agentRowOf(t.app, "cpo-lost")) as AgentRecord;
  await messageSession(session);
  const rt = await runtimeOf(t.app, "cpo-lost");
  await rt?.settled();
  expect(driver.startsOf("cpo-lost")).toEqual([]);
  expect(rt?.live()).toMatchObject({ status: "errored", errorKind: "fork_failed" });
  expect(await pendingTo(session.id)).toEqual(["anything?"]);
  // A Restart forks again; the message still waiting is delivered by the start and sent no second time.
  expect((await restart(session)).statusCode).toBe(202);
  const p = await procOf("cpo-lost");
  expect(p.opts).toEqual({ fork: { snapshotId: session.id }, transport: expect.any(Function) });
  expect(await bodiesTo(session.id)).toEqual(["anything?"]);
});

test("a From-main session started with no first message, its fork lost to a server restart, forks from its kept snapshot at the first message", async () => {
  await parentRan();
  const { session, started } = await start({ firstMessage: undefined });
  await started;
  const rt = await runtimeOf(t.app, session.handle);
  expect(driver.startsOf(session.handle)).toEqual([]);
  // The restart: the fork lived in memory only (`pendingFork`); the snapshot it wrote is on disk.
  // biome-ignore lint/suspicious/noExplicitAny: simulating a restart
  (rt as any).pendingFork = undefined;
  expect((await messageSession(session)).statusCode).toBeLessThan(300);
  const p = await procOf(session.handle);
  expect(p.opts).toEqual({ fork: { snapshotId: session.id }, transport: expect.any(Function) });
  expect(rt?.live()).not.toMatchObject({ errorKind: "fork_failed" });
  p.emit(ev.session("sess-b"));
  await vi.waitFor(() => expect(p.sent.length).toBe(1));
  expect(JSON.stringify(p.sent[0])).toContain("anything?");
});

test("a restart whose fork still fails keeps the session errored fork_failed and starts nothing", async () => {
  await parentRan();
  const { session, started } = await start();
  await started;
  await forkCarried(session);
  const before = driver.startsOf(session.handle).length;
  // The parent's file has no clean point to cut at any more.
  await put(path.join(claudeProjectDir(cfgOf(), workdir), "sess-p.jsonl"), unfinishedSession());
  const res = await restart(session);
  expect(res.statusCode).toBe(409);
  expect(res.json().error).toMatchObject({ code: "fork_failed", message: missing("cpo") });
  expect(driver.startsOf(session.handle)).toHaveLength(before);
  expect((await runtimeOf(t.app, session.handle))?.live()).toMatchObject({
    status: "errored",
    errorKind: "fork_failed",
  });
});

/** The parent closed another turn, anchored at `anchor`, and its session file now ends there. */
let moved = 0;
async function parentMovedOn(anchor: string) {
  moved += 1;
  await t.sql`
    insert into turns (id, agent_id, started_at, ended_at)
    values (${`turn-${anchor}`}, ${cpo.id}, now() + ${`${moved} minutes`}::interval, now() + ${`${moved} minutes`}::interval)`;
  await put(path.join(claudeProjectDir(cfgOf(), workdir), "sess-p.jsonl"), claudeSession(anchor));
}
const BRIEF = "Work out the pricing.\nThen tell me.";
const CARRIED = "The fork carried the parent's in-flight turn.";
const briefsTo = async (id: string) =>
  (
    await t.sql<{ from_id: string }[]>`
      select from_id from messages where to_id = ${id} and kind = 'message' and body = ${BRIEF}`
  ).map((r) => r.from_id);

test("a fork that carried the parent's in-flight turn errors the session after its first turn, stops it and drops its session; a restart cuts again at the parent's current turn and resends the brief from its starter", async () => {
  await parentRan();
  const { session, started } = await start();
  await started;
  const p = await procOf(await handleNamed("pricing"));
  const project = sessionProjectOf(session);
  await put(
    path.join(project, "sess-b.jsonl"),
    sessionTranscript(ANCHOR, "sess-b", { foreign: true }),
  );
  p.emit(ev.session("sess-b"), ev.turn(), ev.usage(), ev.end());
  const rt = await runtimeOf(t.app, await handleNamed("pricing"));
  await vi.waitFor(() =>
    expect(rt?.live()).toMatchObject({
      status: "errored",
      errorKind: "fork_failed",
      lastError: CARRIED,
    }),
  );
  // The errored status is published before the process is told to stop.
  await vi.waitFor(() => expect(p.stopped).toBe(true));
  await rt?.settled();
  // D62: the failure drops the bad session, so the Restart forks again instead of resuming it.
  expect((await agentRowOf(t.app, await handleNamed("pricing")))?.sessionId).toBeNull();
  // M1: the kept snapshot is the copy that carried the turn, so the Restart cuts again at the parent's current turn.
  await parentMovedOn("a-2");
  expect((await restart(session)).statusCode).toBe(202);
  const pricingHandle = await handleNamed("pricing");
  await vi.waitFor(() => expect(driver.startsOf(pricingHandle)).toHaveLength(2));
  const q = driver.startsOf(await handleNamed("pricing")).at(-1) as FakeProcess;
  expect(q.opts).toEqual({ fork: { snapshotId: session.id }, transport: expect.any(Function) });
  expect(await read(path.join(project, `${session.id}.jsonl`))).toContain('"uuid":"a-2"');
  // D59: the brief went to the dropped session, so the re-fork sends it again, once, from the human who started it.
  q.emit(ev.session("sess-b2"));
  await vi.waitFor(() => expect(q.sent.length).toBe(1));
  expect(q.sent[0]?.filter((e) => e.kind === "message")).toEqual([
    expect.objectContaining({
      kind: "message",
      fromKind: "human",
      parts: [expect.objectContaining({ body: BRIEF })],
    }),
  ]);
  expect(await briefsTo(session.id)).toEqual([or.id, or.id]);
});

test("each successful re-fork resends the brief once; a re-fork whose brief still waits sends none", async () => {
  await parentRan();
  const { session, started } = await start({ starter: { kind: "agent", id: cpo.id } });
  await started;
  const rt = await runtimeOf(t.app, await handleNamed("pricing"));
  for (const n of [1, 2]) {
    const p = await procOf(await handleNamed("pricing"));
    await put(
      path.join(sessionProjectOf(session), `sess-b${n}.jsonl`),
      sessionTranscript(n === 1 ? ANCHOR : "a-2", `sess-b${n}`, { foreign: true }),
    );
    p.emit(ev.session(`sess-b${n}`));
    await vi.waitFor(() => expect(p.sent.length).toBeGreaterThan(0)); // the brief was taken
    p.emit(ev.turn(), ev.usage(), ev.end());
    await vi.waitFor(() => expect(rt?.live()).toMatchObject({ errorKind: "fork_failed" }));
    await rt?.settled();
    if (n === 1) await parentMovedOn("a-2");
    expect((await restart(session)).statusCode).toBe(202);
    const pricingHandle = await handleNamed("pricing");
    await vi.waitFor(() => expect(driver.startsOf(pricingHandle)).toHaveLength(n + 1));
  }
  // From the agent that started it, once per re-fork: the first plus two.
  expect(await briefsTo(session.id)).toEqual([cpo.id, cpo.id, cpo.id]);
});

test("a carried turn whose lines took the session's own session id is caught by their uuids (D61)", async () => {
  await parentRan();
  const { session, started } = await start();
  await started;
  const p = await procOf(await handleNamed("pricing"));
  // The parent kept going after the cut: its in-flight prompt `p-2` follows the anchor in its own file.
  await put(
    path.join(claudeProjectDir(cfgOf(), workdir), "sess-p.jsonl"),
    `${claudeSession(ANCHOR)}${JSON.stringify({ type: "user", uuid: "p-2", sessionId: "sess-p" })}\n`,
  );
  await put(
    path.join(sessionProjectOf(session), "sess-b.jsonl"),
    sessionTranscript(ANCHOR, "sess-b", { foreign: "rewritten" }),
  );
  p.emit(ev.session("sess-b"), ev.turn(), ev.usage(), ev.end());
  const rt = await runtimeOf(t.app, await handleNamed("pricing"));
  await vi.waitFor(() =>
    expect(rt?.live()).toMatchObject({ errorKind: "fork_failed", lastError: CARRIED }),
  );
});

test("after a compact, the fork check still reads the source's own file: a carried line with the session's session id is caught (D61)", async () => {
  await parentRan();
  const compacted = compactedSession(ANCHOR, "summary-1");
  await put(path.join(claudeProjectDir(cfgOf(), workdir), "sess-p.jsonl"), compacted);
  const { session, started } = await start();
  await started;
  const p = await procOf(await handleNamed("pricing"));
  // The copy up to the summary, then the parent's running prompt carried in under the session's own session id.
  const copy = compacted.split("\n").slice(0, 5);
  await put(
    path.join(sessionProjectOf(session), "sess-b.jsonl"),
    `${[
      ...copy,
      JSON.stringify({
        type: "user",
        uuid: "p-next",
        sessionId: "sess-b",
        message: { content: "next" },
      }),
      JSON.stringify({
        type: "user",
        uuid: "b-u1",
        sessionId: "sess-b",
        message: { content: "brief" },
      }),
    ].join("\n")}\n`,
  );
  p.emit(ev.session("sess-b"), ev.turn(), ev.usage(), ev.end());
  const rt = await runtimeOf(t.app, await handleNamed("pricing"));
  await vi.waitFor(() =>
    expect(rt?.live()).toMatchObject({ errorKind: "fork_failed", lastError: CARRIED }),
  );
});

test("a restart of a session with a session of its own resumes it and never forks again (D62)", async () => {
  await parentRan();
  const { session, started } = await start();
  await started;
  const p = await procOf(await handleNamed("pricing"));
  const snapshot = path.join(sessionProjectOf(session), `${session.id}.jsonl`);
  await put(
    path.join(sessionProjectOf(session), "sess-b.jsonl"),
    sessionTranscript(ANCHOR, "sess-b"),
  );
  p.emit(ev.session("sess-b"), ev.turn(), ev.usage(), ev.end());
  const rt = await runtimeOf(t.app, await handleNamed("pricing"));
  await rt?.settled();
  const kept = await read(snapshot);
  await parentMovedOn("a-2");
  // An idle session's Restart hibernates it; the next message starts it again.
  expect((await restart(session)).statusCode).toBe(202);
  await rt?.settled();
  await messageSession(session);
  const pricingHandle = await handleNamed("pricing");
  await vi.waitFor(() => expect(driver.startsOf(pricingHandle)).toHaveLength(2));
  expect((driver.startsOf(await handleNamed("pricing")).at(-1) as FakeProcess).opts).toEqual({
    resumeSessionId: "sess-b",
    transport: expect.any(Function),
  });
  expect(await read(snapshot)).toBe(kept);
  expect(await briefsTo(session.id)).toEqual([or.id]);
});

test('"Start a new session" on a session is refused (D60)', async () => {
  await parentRan();
  const { session, started } = await start();
  await started;
  const res = await t.app.inject({
    method: "POST",
    url: `/api/agents/${session.ref}/start-over`,
    headers: { cookie },
  });
  expect(res.statusCode).toBe(409);
  expect(res.json().error).toMatchObject({
    code: "reset_not_allowed",
    message: "A session can't start over. To start fresh, end it and start a new session.",
  });
});

test("a clean first turn passes the fork check", async () => {
  await parentRan();
  const { session, started } = await start();
  await started;
  const p = await procOf(await handleNamed("pricing"));
  await put(
    path.join(sessionProjectOf(session), "sess-b.jsonl"),
    sessionTranscript(ANCHOR, "sess-b"),
  );
  p.emit(ev.session("sess-b"), ev.turn(), ev.usage(), ev.end());
  const rt = await runtimeOf(t.app, await handleNamed("pricing"));
  await rt?.settled();
  expect(rt?.live().status).not.toBe("errored");
  expect(p.stopped).toBe(false);
});

/** The carried fork of the session's first turn: it errors, stops and drops its session; the parent then moves on. */
async function forkCarried(session: AgentRecord) {
  const p = await procOf(session.handle);
  await put(
    path.join(sessionProjectOf(session), "sess-b.jsonl"),
    sessionTranscript(ANCHOR, "sess-b", { foreign: true }),
  );
  p.emit(ev.session("sess-b"), ev.turn(), ev.usage(), ev.end());
  const rt = await runtimeOf(t.app, session.handle);
  await vi.waitFor(() => expect(rt?.live()).toMatchObject({ lastError: CARRIED }));
  await rt?.settled();
  await parentMovedOn("a-2");
  return rt;
}
const sessionInfo = async (session: AgentRecord) =>
  (
    await t.app.inject({
      method: "GET",
      url: `/api/agents/${session.ref}/session-info`,
      headers: { cookie },
    })
  ).json();
/** A message from `fromId` that reached the session before anything else (it was delivered). */
async function earlierMessage(session: AgentRecord, fromId: string, body: string) {
  await t.sql`
    insert into messages (id, kind, from_id, to_id, recipient_ids, body, state, created_at)
    values (${`m-${body}`}, 'message', ${fromId}, ${session.id}, ${[session.id]}, ${body}, 'delivered', ${new Date(session.createdAt.getTime() - 1000).toISOString()})`;
}
const bodiesTo = async (id: string) =>
  (
    await t.sql<{ body: string }[]>`
      select body from messages where to_id = ${id} and kind = 'message' order by created_at`
  ).map((r) => r.body);

test("session-info's first message is the earliest message to the session, from whoever wrote first; startedBy stays the starter", async () => {
  const dev = await t.seedAgent({ handle: "dev" });
  await parentRan();
  const { session, started } = await start();
  await started;
  await earlierMessage(session, dev.id, "Hi from dev.");
  const [first] = await t.sql<{ id: string }[]>`
    select id from messages where to_id = ${session.id} and body = 'Hi from dev.'`;
  expect(await sessionInfo(session)).toMatchObject({
    startedBy: { kind: "human", name: "Or" },
    startedFrom: "main",
    wasMainUntil: null,
    firstMessage: { id: first?.id, body: "Hi from dev." },
  });
  // A re-fork sends the first message again from its own sender.
  await forkCarried(session);
  expect((await restart(session)).statusCode).toBe(202);
  expect(await bodiesTo(session.id)).toEqual(["Hi from dev.", BRIEF, "Hi from dev."]);
  expect(
    await t.sql`select from_id from messages where to_id = ${session.id} and body = 'Hi from dev.' and from_id = ${dev.id}`,
  ).toHaveLength(2);
});

test("a refused first message: startedBy stays the starter and there is no first message until someone writes", async () => {
  // The starter is archived by the time the message goes: the router refuses its send.
  const gone = await t.seedAgent({ handle: "gone" });
  await t.sql`update agents set archived_at = now() where id = ${gone.id}`;
  const dev = await t.seedAgent({ handle: "dev" });
  await parentRan();
  const { session, started } = await start({ starter: { kind: "agent", id: gone.id } });
  await started;
  expect(await bodiesTo(session.id)).toEqual([]);
  expect(await sessionInfo(session)).toMatchObject({
    startedBy: { kind: "agent", handle: "gone" },
    firstMessage: null,
  });
  await earlierMessage(session, dev.id, "Hi from dev.");
  expect(await sessionInfo(session)).toMatchObject({
    startedBy: { kind: "agent", handle: "gone" },
    firstMessage: { body: "Hi from dev." },
  });
});

test("a carried fork that later fails with FORK_LOST still cuts again on Restart", async () => {
  await parentRan();
  const { session, started } = await start();
  await started;
  const rt = await forkCarried(session);
  // A start with no fork to take (a Restart that didn't fork again first) fails FORK_LOST.
  await rt?.restartNow({ by: "@or", force: false, changes: null }).catch(() => undefined);
  await rt?.settled();
  expect(rt?.live()).toMatchObject({ errorKind: "fork_failed", lastError: CARRIED });
  expect(driver.startsOf(await handleNamed("pricing"))).toHaveLength(1);
  expect((await restart(session)).statusCode).toBe(202);
  const pricingHandle = await handleNamed("pricing");
  await vi.waitFor(() => expect(driver.startsOf(pricingHandle)).toHaveLength(2));
  // Cut again at the parent's current turn, not the kept snapshot that carried its turn.
  expect(await read(path.join(sessionProjectOf(session), `${session.id}.jsonl`))).toContain(
    '"uuid":"a-2"',
  );
});

test("two Restarts at once send the brief once", async () => {
  await parentRan();
  const { session, started } = await start();
  await started;
  await forkCarried(session);
  const codes = (await Promise.all([restart(session), restart(session)])).map((r) => r.statusCode);
  expect(codes).toContain(202);
  const pricingHandle = await handleNamed("pricing");
  await vi.waitFor(() => expect(driver.startsOf(pricingHandle)).toHaveLength(2));
  expect(await briefsTo(session.id)).toEqual([or.id, or.id]);
});

test("an Empty session has no snapshot, gets the memory link and its first message is the starter's (Claude)", async () => {
  await parentRan();
  const { session, started } = await start({
    from: "empty",
    starter: { kind: "agent", id: cpo.id },
  });
  await started;
  expect(session).toMatchObject({ startedFrom: "empty", startedBy: cpo.id });
  const sessionProject = sessionProjectOf(session);
  // No snapshot: nothing is copied; only the memory link to main's memory folder exists.
  expect(await tree(sessionProject)).toEqual({
    memory: `<link ${path.join(claudeProjectDir(cfgOf(), workdir), "memory")}>`,
  });
  const p = await procOf(await handleNamed("pricing"));
  expect(p.opts.fork).toBeUndefined(); // a fresh conversation
  p.emit(ev.session("sess-e"));
  await vi.waitFor(() => expect(p.sent.length).toBe(1));
  expect(p.sent[0]?.[0]).toMatchObject({ kind: "message", fromKind: "agent" });
  expect(p.controls).toEqual([]);
  expect(await sessionInfo(session)).toMatchObject({
    startedBy: { kind: "agent", handle: "cpo" },
    startedFrom: "empty",
    firstMessage: { body: BRIEF },
  });
});

test("From main on an antigravity agent forks at the last cut", async () => {
  await t.seedAgent({ handle: "ag", harness: "antigravity", credentialKind: "api_key" });
  const ag = (await agentRowOf(t.app, "ag")) as AgentRecord;
  const main = await completeTurn(t, driver, {
    handle: "ag",
    ref: ag.ref,
    cookie,
    sessionId: "agy-sess-1",
    end: { cutId: "step-1", context: { tokens: 400, window: 1_000_000 } },
  });
  // A later turn (a self-started one) moves the cut; one that recorded no message leaves it.
  main.emit(ev.turn(), ev.end({ cutId: "step-3", context: { tokens: 1200, window: 1_000_000 } }));
  main.emit(ev.turn(), ev.end());
  await (await runtimeOf(t.app, "ag"))?.settled();
  const run = await t.app.sessions.start({
    agent: ag,
    from: "main",
    starter: human(),
    name: "pricing",
    firstMessage: "Price it.",
  });
  await run.started;
  const p = await procOf(await handleNamed("pricing"));
  expect(p.opts.fork).toEqual({ sessionId: "agy-sess-1", messageId: "step-3" });
});

test("From main with no completed turn is refused (antigravity)", async () => {
  await t.seedAgent({ handle: "ag", harness: "antigravity", credentialKind: "api_key" });
  const ag = (await agentRowOf(t.app, "ag")) as AgentRecord;
  const message = "@ag can start sessions from main once it finishes a turn.";
  const fromMain = () =>
    t.app.sessions.start({ agent: ag, from: "main", starter: human(), name: "pricing" });
  await expect(fromMain()).rejects.toMatchObject({
    status: 409,
    code: "no_completed_turn",
    message,
  });
  // A closed turn that recorded no cut (no assistant message) is still nothing to fork from: never a fork at an
  // undefined message.
  await completeTurn(t, driver, { handle: "ag", ref: ag.ref, cookie, sessionId: "agy-sess-1" });
  await expect(fromMain()).rejects.toMatchObject({
    status: 409,
    code: "no_completed_turn",
    message,
  });
  expect(await t.sql`select id from agents where kind = 'session'`).toEqual([]);
});

test("an Empty Codex session starts a fresh thread", async () => {
  await t.seedAgent({ handle: "cx", harness: "codex" });
  const cx = (await agentRowOf(t.app, "cx")) as AgentRecord;
  // Even a Codex main with no turn at all can start an Empty session.
  const run = await t.app.sessions.start({
    agent: cx,
    from: "empty",
    starter: human(),
    name: "pricing",
    firstMessage: "Price it.",
  });
  await run.started;
  const p = await procOf(await handleNamed("pricing"));
  expect(p.opts.fork).toBeUndefined();
  // Nothing was copied from main: no rollout in the session's own CODEX_HOME.
  expect(
    Object.keys(driveFilesOf(cx.ref, `.codex-home-${run.session.ref}`)).filter((n) =>
      n.includes("rollout-"),
    ),
  ).toEqual([]);
});

test("a session with no first message starts no process; the first message written to it starts one (From main and Empty)", async () => {
  await parentRan();
  const main = await start({ firstMessage: undefined, name: "one" });
  const empty = await start({ firstMessage: undefined, name: "two", from: "empty" });
  await Promise.all([main.started, empty.started]);
  for (const s of [main.session, empty.session]) {
    expect(await bodiesTo(s.id)).toEqual([]);
    expect(driver.startsOf(s.handle)).toEqual([]);
    expect((await agentRowOf(t.app, s.handle))?.status).toBe("hibernated");
  }
  // The From-main fork was cut at Start, so it holds main's context as of then.
  expect(
    await read(path.join(sessionProjectOf(main.session), `${main.session.id}.jsonl`)),
  ).toContain(`"uuid":"${ANCHOR}"`);
  await messageSession(main.session, "first!");
  await messageSession(empty.session, "first!");
  const m = await procOf(main.session.handle);
  const e = await procOf(empty.session.handle);
  expect(m.opts).toEqual({
    fork: { snapshotId: main.session.id },
    transport: expect.any(Function),
  });
  expect(e.opts.fork).toBeUndefined();
  for (const [s, proc] of [
    [main.session, m],
    [empty.session, e],
  ] as const) {
    proc.emit(ev.session(`sess-${s.id}`));
    await vi.waitFor(() => expect(proc.sent.length).toBe(1));
    expect(await sessionInfo(s)).toMatchObject({
      startedBy: { kind: "human", name: "Or" },
      firstMessage: { body: "first!" },
    });
  }
});

test("a parent archived between the start's checks and its insert refuses the start: no live session under an archived parent", async () => {
  await parentRan();
  const { resolver } = (
    t.app.sessions as unknown as { d: { resolver: { harnessOf: () => unknown } } }
  ).d;
  const real = resolver.harnessOf.bind(resolver);
  vi.spyOn(resolver, "harnessOf").mockImplementationOnce(async (...a: unknown[]) => {
    // The archive commits after the parent check, before the session's row is written.
    const [me] = await t.sql<{ ref: string }[]>`select ref from principals where id = ${or.id}`;
    await t.app.agents.archive(cpo.ref, { kind: "human", ref: me?.ref ?? "", handle: "or" });
    return (real as (...x: unknown[]) => unknown)(...a);
  });
  await expect(start()).rejects.toMatchObject({ status: 409, code: "sessions_unavailable" });
  expect(
    await t.sql`select a.id from agents a join agents p on p.id = a.reports_to
      where a.kind = 'session' and a.archived_at is null and p.archived_at is not null`,
  ).toEqual([]);
});
