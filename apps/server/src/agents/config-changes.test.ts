import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type ConfigDoc, describeChanges, resolveCapabilities } from "@brownie/shared";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { loadConfig } from "../config.ts";
import { driveOfHome } from "../drive/testing/home-drive.ts";
import { fakeKitRefs, noKitSaves } from "../kits/testing/fake-kits.ts";
import { ProfileIndex } from "../profiles/profile-index.ts";
import { writeProfileFiles } from "../profiles/testing/profile-files.ts";
import { thisMachineTestRunners } from "../runners/testing/this-machine.ts";
import { folderSource, hostOnlyLibrary } from "../test/library.ts";
import { ConfigChanges, dbConfigChangeAgents } from "./config-changes.ts";
import type { ConfigResolver, Effective } from "./config-resolver.ts";
import { AgentStartError } from "./errors.ts";
import { EventBus } from "./event-bus.ts";
import { parseConfigNotice } from "./notices.ts";
import { PolicyInputs } from "./policy-inputs.ts";
import { AgentRuntimes } from "./runtimes.ts";
import type { PrepareStart } from "./start.ts";
import { testConfigStore } from "./testing/config-agents.ts";
import { ev, FakeDriver } from "./testing/fake-driver.ts";
import { testHarnesses } from "./testing/harnesses.ts";
import { insertAgent } from "./testing/rows.ts";
import {
  hostRun,
  noForward,
  noopTokens,
  okSpec,
  RuntimeHarness,
  replyAsAgent,
  silentLog,
  testEffective,
} from "./testing/runtime-harness.ts";

/** Spec §8.3 over a test DB and real runtimes (fake driver): the SQL reads, the rows written and the restart decision. */
const h = new RuntimeHarness();
beforeAll(() => h.setup());
afterAll(() => h.close());
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

const SECRET = "ghp_TOPSECRETvalue1234567890";

const doc = (yaml: Record<string, unknown> = {}, more: Partial<ConfigDoc> = {}): ConfigDoc => ({
  yaml: { runner: "this-machine-host", ...yaml },
  settings: {},
  mcp: { mcpServers: {} },
  ...more,
});

let n = 0;
async function agent(o: Omit<Parameters<typeof insertAgent>[1], "id" | "handle"> = {}) {
  n += 1;
  const id = `cc${n}`;
  await insertAgent(h.t.sql, { id, handle: `cc-${n}`, ...o });
  return id;
}
async function rowOf(id: string) {
  const row = await h.store.agentByIdSystem(id);
  if (!row) throw new Error(`no agent ${id}`);
  return row;
}

/** A resolver for the SQL reads alone: it hands back the row's display name as the doc's settings. */
const echoResolver: Pick<ConfigResolver, "effective"> = {
  effective: async (row) => ({
    ...testEffective(),
    doc: { ...doc(), settings: { displayName: row.displayName } },
  }),
};

/** No agent's config is read here (no kit is saved): every one is unreadable. */
const noConfigs = { parsed: async () => ({ issues: [] }) as never };

const NO_LIBRARY = { skills: {} };
const eff = (d: ConfigDoc): Effective => ({ ...testEffective(), doc: d, library: NO_LIBRARY });
const snap = (d: ConfigDoc) => ({ doc: d, library: NO_LIBRARY });
/** A config check that reads `d` (what the runtime's job sees when it re-reads the agent). */
const at = (d: ConfigDoc | undefined) => ({ current: async () => (d ? snap(d) : undefined) });

/**
 * Runtimes whose every start runs on `startedDoc` (what `started` holds), plus the change path over them. `current`
 * is each agent's effective doc as the runtime's re-read sees it (the committed state), `reads` counts those reads.
 */
function world(
  startedDoc: ConfigDoc,
  startedLibrary: Effective["library"] = NO_LIBRARY,
  libraryOf: (names: string[]) => Effective["library"] = () => NO_LIBRARY,
  over: { kitsOf?: () => Promise<string[]> } = {},
) {
  const driver = new FakeDriver();
  const prepareStart: PrepareStart = async (a) => {
    const effective: Effective = { ...testEffective(), doc: startedDoc, library: startedLibrary };
    return { ...hostRun(a), ...okSpec(a), effective };
  };
  const bus = new EventBus();
  const frames: unknown[] = [];
  bus.subscribeAll((m) => frames.push(m));
  const runtimes = new AgentRuntimes({
    store: h.store,
    bus,
    harnesses: testHarnesses(driver),
    prepareStart,
    tokens: noopTokens,
    log: silentLog,
    forward: noForward,
    configs: { runnerOf: async () => "this-machine-host" },
  });
  closers.push(() => runtimes.stopAll());
  const current = new Map<string, ConfigDoc>();
  /** The Library's resolution now, which a re-read returns beside the doc. */
  let libraryNow: Effective["library"] = NO_LIBRARY;
  let reads = 0;
  const changes = new ConfigChanges({
    agents: {
      ...dbConfigChangeAgents(h.t.db, echoResolver, noConfigs),
      ...(over.kitsOf ? { kitsOf: over.kitsOf } : {}),
      currentEffective: async (id) => {
        reads += 1;
        const d = current.get(id);
        return d ? { ...testEffective(), doc: d, library: libraryNow } : undefined;
      },
    },
    store: h.store,
    runtimes,
    bus,
    log: silentLog,
    resolver: { libraryOf: async (names) => libraryOf(names) },
    kits: { ...noKitSaves, peekDoc: async () => undefined },
    profiles: { scan: async () => [] },
  });
  /** Starts the agent and leaves a turn open, so a requested restart stays pending. */
  const runBusy = async (agentId: string) => {
    const row = await h.store.createMessage({
      from: { userId: "u1" },
      toAgentId: agentId,
      recipientIds: [agentId],
      body: "hi",
      urgent: false,
    });
    await runtimes.deliver(row, "human");
    const rt = await runtimes.get(agentId);
    // The agent answers the human (no end-of-loop reminder is owed), ends its turn, and starts another.
    driver.last.emit(ev.session("sess-1"), ev.turn());
    await rt?.settled();
    await replyAsAgent(h.store, agentId);
    driver.last.emit(ev.usage(), ev.end(), ev.turn());
    await rt?.settled();
    return rt;
  };
  return {
    driver,
    harnesses: testHarnesses(driver),
    runtimes,
    changes,
    frames,
    runBusy,
    current,
    reads: () => reads,
    setLibrary: (l: Effective["library"]) => {
      libraryNow = l;
    },
  };
}

const events = (agentId: string) =>
  h.t.sql<{ type: string; payload: { by: string; changes: string[] } }[]>`
    select type, payload from session_events where agent_id = ${agentId} and type = 'config_changed'`;
const noticeLines = async (agentId: string) => {
  const rows = await h.t.sql<{ body: string }[]>`
    select body from messages where to_id = ${agentId} and notice = 'config_changed' and state = 'pending'`;
  return rows.map((r) => parseConfigNotice(r.body));
};

test("the SQL reads: live agents, never archived or terminated; live children", async () => {
  const lead = await agent();
  const kid = await agent({ kind: "ephemeral", reportsTo: lead });
  // Ephemeral, so only the terminated filter can exclude it.
  const gone = await agent({ kind: "ephemeral", reportsTo: lead, terminatedAt: new Date() });
  const archived = await agent({ archived: true });
  const q = dbConfigChangeAgents(h.t.db, echoResolver, noConfigs);
  const ids = (await q.allLive()).map((r) => r.id);
  expect(ids).toEqual(expect.arrayContaining([lead, kid]));
  expect(ids).not.toContain(gone);
  expect(ids).not.toContain(archived);
  expect(await q.liveChildren(lead)).toEqual([kid]);
});

test("liveChildren followingCredential keeps the children without their own credential, and those that can't be read", async () => {
  const lead = await agent();
  const own = await agent({ kind: "ephemeral", reportsTo: lead });
  const follower = await agent({ kind: "ephemeral", reportsTo: lead });
  const unreadable = await agent({ kind: "ephemeral", reportsTo: lead });
  const byRef = new Map([
    [(await rowOf(own)).ref, { yaml: { runner: "this-machine-host", credential: "mine" } }],
    [(await rowOf(follower)).ref, { yaml: { runner: "this-machine-host" } }],
  ]);
  const configs = {
    parsed: async (ref: string) => byRef.get(ref) ?? { issues: [] },
  } as never;
  const q = dbConfigChangeAgents(h.t.db, echoResolver, configs);
  expect(await q.liveChildren(lead)).toEqual([own, follower, unreadable].sort());
  expect(await q.liveChildren(lead, { followingCredential: true })).toEqual(
    [follower, unreadable].sort(),
  );
});

test("currentEffective resolves the row as it is now; undefined for a gone agent or a config that can't be resolved", async () => {
  const id = await agent();
  const q = dbConfigChangeAgents(h.t.db, echoResolver, noConfigs);
  await h.t.sql`update agents set display_name = 'Renamed' where id = ${id}`;
  expect((await q.currentEffective(id))?.doc.settings).toEqual({ displayName: "Renamed" });
  expect(await q.currentEffective("no-such-agent")).toBeUndefined();
  const failing = dbConfigChangeAgents(
    h.t.db,
    {
      effective: async () => {
        throw new AgentStartError(
          "The configuration of @x is invalid. Fix it in Configure.",
          "config",
        );
      },
    },
    noConfigs,
  );
  expect(await failing.currentEffective(id)).toBeUndefined();
});

test("a start already running on the new config doesn't restart (compared in the runtime's job)", async () => {
  const after = doc({ model: "opus" });
  const w = world(after);
  const id = await agent();
  const rt = await w.runBusy(id);
  await w.runtimes.requestRestart(id, at(after));
  expect(rt?.live()).toMatchObject({ restartPending: false, restartChanges: [] });
  await w.runtimes.requestRestart(id, at(doc({ model: "haiku" })));
  expect(rt?.live()).toMatchObject({
    restartPending: true,
    restartChanges: ["model: opus → haiku"],
  });
});

test("plan Task 6: a kit's capability change the doc doesn't show (a secret added through a kit) restarts a running agent, by name only", async () => {
  const d = doc({ kits: ["github"] });
  const w = world(d);
  const id = await agent();
  const rt = await w.runBusy(id);
  const withKit = (secrets: Record<string, string>) => ({
    current: async () => ({
      doc: d,
      library: NO_LIBRARY,
      capabilities: resolveCapabilities([
        {
          source: { kind: "kit", name: "github" },
          env: {},
          secrets,
          git: {},
          mcpServers: {},
          skills: [],
          projects: [],
        },
      ]),
    }),
  });
  await w.runtimes.requestRestart(id, withKit({}));
  expect(rt?.live()).toMatchObject({ restartPending: false, restartChanges: [] });
  await w.runtimes.requestRestart(id, withKit({ NEW: "vault-key-zq" }));
  expect(rt?.live()).toMatchObject({ restartPending: true, restartChanges: ["added secret NEW"] });
});

test("two edits that cancel out while busy drop the pending restart; a second edit replaces the lines", async () => {
  const w = world(doc({ model: "opus" }));
  const id = await agent();
  const rt = await w.runBusy(id);
  await w.runtimes.requestRestart(id, at(doc({ model: "haiku" })));
  expect(rt?.live()).toMatchObject({
    restartPending: true,
    restartChanges: ["model: opus → haiku"],
  });
  // Edit then edit: exactly the started → latest line.
  await w.runtimes.requestRestart(id, at(doc({ model: "sonnet" })));
  expect(rt?.live().restartChanges).toEqual(["model: opus → sonnet"]);
  // Revert: nothing to apply, so nothing restarts.
  await w.runtimes.requestRestart(id, at(doc({ model: "opus" })));
  expect(rt?.live()).toMatchObject({ restartPending: false, restartChanges: [] });
  // The cleared state is published (the restart line goes away in every open view).
  const statuses = w.frames.filter(
    (f): f is { type: string; agent: string; restartPending: boolean } =>
      (f as { type?: string }).type === "agent_status",
  );
  expect(statuses.at(-1)).toMatchObject({ restartPending: false, restartChanges: [] });
});

test("a revert keeps a restart another cause asked for, without the config lines", async () => {
  const w = world(doc({ model: "opus" }));
  const id = await agent();
  const rt = await w.runBusy(id);
  await w.runtimes.requestRestart(id, at(doc({ model: "haiku" })));
  await w.runtimes.requestRestart(id); // e.g. a credential change
  await w.runtimes.requestRestart(id, at(doc({ model: "opus" })));
  expect(rt?.live()).toMatchObject({ restartPending: true, restartChanges: [] });
});

test("a config that can't be read now leaves the pending restart as it is", async () => {
  const w = world(doc({ model: "opus" }));
  const id = await agent();
  const rt = await w.runBusy(id);
  await w.runtimes.requestRestart(id, at(undefined));
  expect(rt?.live()).toMatchObject({ restartPending: false, restartChanges: [] });
  await w.runtimes.requestRestart(id, at(doc({ model: "haiku" })));
  await w.runtimes.requestRestart(id, at(undefined));
  expect(rt?.live()).toMatchObject({
    restartPending: true,
    restartChanges: ["model: opus → haiku"],
  });
});

/*
 * Spec §8.3, the race: each save computes its `after` from files it read earlier. Whichever request reaches the runtime
 * last, the decision is made against the config committed now (`current`), so a request built on stale reads can't
 * cancel a restart the newer change needs.
 */
test("a save built on stale reads arriving after a newer save doesn't cancel the newer save's restart", async () => {
  const started = doc();
  const committed = doc({ model: "opus" });
  const w = world(started);
  const id = await agent();
  const rt = await w.runBusy(id);
  w.current.set(id, committed);
  const or = { kind: "human", ref: "k7x2m9qd", handle: "or" } as const;
  await w.changes.configSaved(await rowOf(id), or, eff(started), eff(committed));
  await vi.waitFor(() => expect(rt?.live()).toMatchObject({ restartPending: true }));
  // A revert whose files were read before the newer save: its `after` equals what the process started on.
  await w.changes.configSaved(await rowOf(id), or, eff(doc({ model: "haiku" })), eff(started));
  await vi.waitFor(() => expect(w.reads()).toBe(2));
  await rt?.settled();
  expect(rt?.live()).toMatchObject({
    restartPending: true,
    restartChanges: describeChanges(snap(started), snap(committed)),
  });
});

test("a parent's credential change restarts its idle live session, which resumes its own session; an archived session isn't touched", async () => {
  const before = doc({ credential: "work" });
  const after = doc({ credential: "home" });
  const w = world(before);
  const lead = await agent();
  const session = await agent({ kind: "session", reportsTo: lead, sessionId: "sess-0" });
  const archived = await agent({ kind: "session", reportsTo: lead, archived: true });
  // The session ran a turn on its own session and is idle.
  const rt = await w.runBusy(session);
  w.driver.last.emit(ev.usage(), ev.end());
  await rt?.settled();
  expect(rt?.live().status).toBe("idle");
  // Only the session runs in this world: every start is its own.
  expect(w.driver.starts).toHaveLength(1);
  const first = w.driver.last;
  await w.changes.configSaved(
    await rowOf(lead),
    { kind: "human", ref: "k7x2m9qd", handle: "or" },
    eff(before),
    eff(after),
  );
  // Restarted when idle: the process stops, and the next start resumes the session's own session.
  await vi.waitFor(() => expect(first.stopped).toBe(true));
  await rt?.settled();
  const row = await h.store.createMessage({
    from: { userId: "u1" },
    toAgentId: session,
    recipientIds: [session],
    body: "again",
    urgent: false,
  });
  await w.runtimes.deliver(row, "human");
  await vi.waitFor(() => expect(w.driver.starts).toHaveLength(2));
  const own = (await rowOf(session)).sessionId;
  expect(own).toBeTruthy();
  expect(w.driver.last.opts).toEqual({ transport: expect.any(Function), resumeSessionId: own });
  const notices = async (id: string) =>
    (
      await h.t.sql<{ body: string }[]>`
        select body from messages where to_id = ${id} and notice = 'config_changed'`
    ).map((r) => parseConfigNotice(r.body));
  expect(await notices(session)).toEqual([describeChanges(snap(before), snap(after))]);
  expect(await notices(archived)).toEqual([]);
});

test("a kit newly applying to a parent, and one removed, each reach its live session once; an archived session isn't touched", async () => {
  const human = { kind: "human", ref: "k7x2m9qd", handle: "or" } as const;
  for (const applies of [true, false]) {
    const w = world(doc(), NO_LIBRARY, () => NO_LIBRARY, { kitsOf: async () => ["tools"] });
    const lead = await agent();
    const session = await agent({ kind: "session", reportsTo: lead });
    const archived = await agent({ kind: "session", reportsTo: lead, archived: true });
    // The kit applies to the lead after the write (or before it).
    if (!applies) w.current.set(lead, doc());
    const restarts = vi.spyOn(w.runtimes, "requestRestart");
    await w.changes.kitSaved("tools", human, async () => {
      if (applies) w.current.set(lead, doc());
      else w.current.delete(lead);
    });
    await vi.waitFor(() =>
      expect(restarts.mock.calls.filter(([id]) => id === session)).toHaveLength(1),
    );
    await Promise.resolve();
    const reached = (id: string) => restarts.mock.calls.filter(([to]) => to === id).length;
    expect(reached(session)).toBe(1);
    expect(reached(archived)).toBe(0);
  }
});

test("a save on an archived agent writes the event only; values never reach rows", async () => {
  const w = world(doc());
  const id = await agent({ archived: true });
  const out = await w.changes.configSaved(
    await rowOf(id),
    { kind: "human", ref: "k7x2m9qd", handle: "or" },
    eff(doc()),
    eff(doc({ env: { GH: SECRET } })),
  );
  expect(out).toEqual({ changes: ["env GH added"], restartChecked: false });
  expect((await events(id)).map((e) => e.payload)).toEqual([
    { by: "<@k7x2m9qd>", changes: ["env GH added"] },
  ]);
  expect(await noticeLines(id)).toEqual([]);
  const all = await h.t.sql`select payload::text as p from session_events where agent_id = ${id}`;
  expect(JSON.stringify(all)).not.toContain(SECRET);
});

const GH = (c: string) => `github:${c.repeat(40)}`;

test("a GitHub update writes config_changed for every agent using the skill and requests a restart only for the running one, compared against started.library", async () => {
  const d = doc({ skills: ["tdd"] });
  const w = world(d, { skills: { tdd: GH("a") } });
  const user = await agent();
  const bystander = await agent();
  const rt = await w.runBusy(user);
  w.current.set(user, d);
  w.current.set(bystander, d);
  w.setLibrary({ skills: { tdd: GH("b") } });
  await w.changes.libraryChanged({
    skills: ["tdd"],
    by: "orlevi",
    before: { skills: { tdd: GH("a") } },
  });
  await rt?.settled();

  const line = "skill tdd updated aaaaaaa → bbbbbbb";
  expect((await events(user)).map((e) => e.payload)).toEqual([{ by: "orlevi", changes: [line] }]);
  expect(rt?.live()).toMatchObject({ restartPending: true, restartChanges: [line] });
  // Not running: it gets the event too, from the Library captured before the change, and no restart.
  expect((await events(bystander)).map((e) => e.payload)).toEqual([
    { by: "orlevi", changes: [line] },
  ]);
  // A name nobody uses changes nothing.
  await w.changes.libraryChanged({ skills: ["release"], by: "orlevi" });
  expect((await events(user)).length).toBe(1);
  expect((await events(bystander)).length).toBe(1);
});

test("a profile whose skill became missing shows the issue after libraryChanged, not before", async () => {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), "bwn-lib-cc-")));
  const src = path.join(home, "src");
  mkdirSync(path.join(src, "tdd"), { recursive: true });
  writeFileSync(path.join(src, "tdd", "SKILL.md"), "---\nname: tdd\n---\n# tdd\n");
  await writeProfileFiles(h.t.db, home, "lib-t", {
    "profile.yaml": "harness: claude\ndescription: T.\nskills: [tdd]\n",
    "AGENTS.md": "# T\n",
  });
  const cfg = loadConfig({
    DATABASE_URL: h.t.url,
    BROWNIE_SECRET_KEY: "k".repeat(40),
    BROWNIE_HOME: home,
  });
  const library = hostOnlyLibrary(path.join(home, "claude"), [folderSource(src, ["tdd"])]);
  const runners = thisMachineTestRunners();
  const profiles = new ProfileIndex({
    db: h.t.db,
    drive: driveOfHome(home),
    config: cfg,
    library,
    policy: new PolicyInputs({ runners }),
    runners,
    configs: testConfigStore(h.t.db, home),
    kits: fakeKitRefs(),
  });
  await profiles.scan();
  const problem = "Skill tdd is missing from its folder.";
  const messages = async () =>
    (
      await h.t.sql<{ issues: { message: string }[] }[]>`
        select issues from profiles where name = 'lib-t'`
    ).flatMap((r) => r.issues.map((i) => i.message));
  expect(await messages()).not.toContain(problem);

  rmSync(path.join(src, "tdd"), { recursive: true });
  // The stored issues are as of the last scan until the change is announced.
  expect(await messages()).not.toContain(problem);
  const changes = new ConfigChanges({
    agents: dbConfigChangeAgents(h.t.db, echoResolver, noConfigs),
    store: h.store,
    runtimes: { startedOf: () => undefined } as never,
    bus: new EventBus(),
    log: silentLog,
    resolver: { libraryOf: async () => NO_LIBRARY },
    kits: noKitSaves,
    profiles,
  });
  await changes.libraryChanged({ skills: ["tdd"], by: "orlevi" });
  expect(await messages()).toContain(problem);
  rmSync(home, { recursive: true, force: true });
});
