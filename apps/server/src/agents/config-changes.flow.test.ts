import type {
  Actor,
  AnyEvent,
  ConfigDoc,
  ConfigSnapshot,
  Layer,
  ServerMessage,
} from "@brownie/shared";
import { resolveCapabilities } from "@brownie/shared";
import { describe, expect, test } from "vitest";
import type { AgentRecord } from "../principals/principal-store.ts";
import { testRef } from "../test/principals.ts";
import { ConfigChanges } from "./config-changes.ts";
import type { Effective } from "./config-resolver.ts";
import { ownCapabilities } from "./testing/capabilities.ts";

/**
 * Spec §8.3 without a database: the change flow over fake runtimes, store and bus (the SQL reads are covered by
 * config-changes.test.ts in CI).
 */

const SECRET = "ghp_TOPSECRETvalue1234567890";
const MCP_URL = `https://user:${SECRET}@mcp.example.com/sse`;

const doc = (yaml: Record<string, unknown> = {}, more: Partial<ConfigDoc> = {}): ConfigDoc => ({
  yaml: { runner: "this-machine-host", ...yaml },
  settings: {},
  mcp: { mcpServers: {} },
  ...more,
});
/**
 * An effective config over `d`: its skills resolve to `skills` ("host" for a name not listed); its capabilities are its
 * own layer's projects, or `capabilities` when given (what its kits add).
 */
const eff = (
  d: ConfigDoc,
  skills: Record<string, string> = {},
  persona: string | null = null,
  capabilities: Effective["capabilities"] = ownCapabilities({
    projects: Array.isArray(d.yaml.projects) ? (d.yaml.projects as string[]) : [],
  }),
): Effective =>
  ({
    doc: d,
    capabilities,
    config: { runner: d.yaml.runner, ...(d.yaml.image ? { image: d.yaml.image } : {}) },
    sources: {},
    persona,
    library: {
      skills: Object.fromEntries(
        (Array.isArray(d.yaml.skills) ? (d.yaml.skills as string[]) : []).map((n) => [
          n,
          skills[n] ?? "host",
        ]),
      ),
    },
  }) as never;
const human: Actor = { kind: "human", ref: "h4r5r6r7", handle: "orlevi" };

let n = 0;
const row = (o: Partial<AgentRecord> = {}): AgentRecord => {
  n += 1;
  return {
    id: `a${n}`,
    handle: `dev-${n}`,
    displayName: "Dev",
    description: "",
    sessionId: null,
    status: "hibernated",
    kind: "persistent",
    reportsTo: null,
    lastError: null,
    errorKind: null,
    attempting: false,
    erroredReported: false,
    runtimeJournal: null,
    rateLimitNoticeOwed: false,
    archivedAt: null,
    terminatedAt: null,
    terminatedBy: null,
    workspacePinned: false,
    workspaceDeletedAt: null,
    lastActivityAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
    ...o,
  } as AgentRecord;
};

type Rt = {
  running: boolean;
  appended: { by: string; changes: string[] }[];
  /** When set, the runtime's jobs never finish (a start that never finishes). */
  stuck?: boolean;
};

/** What the Library resolves skill names to in these tests: `refs[name]`, "host" for a name it doesn't list. */
const resolvedTo =
  (refs: Record<string, string>) =>
  async (names: string[]): Promise<ConfigSnapshot["library"]> => ({
    skills: Object.fromEntries(names.map((n) => [n, refs[n] ?? "host"])),
  });

function world(
  o: {
    agents?: AgentRecord[];
    children?: Record<string, string[]>;
    /** The children whose own agent.yaml names a `credential` (they don't follow their spawner's). */
    ownCredential?: string[];
    /** Each agent's own agent.yaml `kits:` (none when absent; undefined: its yaml can't be read). */
    kits?: Record<string, string[] | undefined>;
  } = {},
) {
  const runtimes = new Map<string, Rt>();
  const appendedToStore: { agentId: string; event: AnyEvent }[] = [];
  const notices: { id: string; lines: string[] }[] = [];
  /** `current` is what the request's re-read returned (absent for a restart with no config check). */
  const restarts: { id: string; current?: ConfigSnapshot | undefined; wake?: boolean }[] = [];
  /** What `currentEffective` reads for an agent now (its fresh row through the resolver). */
  const fresh = new Map<string, Effective>();
  /** What a running agent's process started with (`startedOf`). */
  const started = new Map<string, Effective>();
  /** The Library's resolution of each skill name now. */
  const refs: Record<string, string> = {};
  let scans = 0;
  const nextImage = new Map<string, string | undefined>();
  const frames: ServerMessage[] = [];
  const logged: unknown[] = [];
  /** Every `browserChanged` call (the setting off or a proxy change with no process to restart), as [id, proxyChanged]. */
  const browserCalls: [string, boolean][] = [];
  const never = new Promise<void>(() => {});
  const stuckOf = (id: string) => runtimes.get(id)?.stuck === true;
  /** The kit lock: whether it is held now, and every `currentEffective` read with whether it held it and read lock-free. */
  let held = false;
  const reads: { id: string; held: boolean; peek: boolean }[] = [];
  let peeks = 0;
  const peekLayer = async () => {
    peeks += 1;
    return {} as never;
  };
  const changes = new ConfigChanges({
    agents: {
      liveChildren: async (id, only) =>
        (o.children?.[id] ?? []).filter(
          (kid) => !only?.followingCredential || !o.ownCredential?.includes(kid),
        ),
      liveSessions: async () => [],
      allLive: async () => o.agents ?? [],
      currentEffective: async (id, kits) => {
        // A read through `kits` must reach the index's lock-free `peekLayer`.
        const was = peeks;
        await kits?.layerOf("github");
        reads.push({ id, held, peek: peeks > was });
        return fresh.get(id);
      },
      kitsOf: async (a) => (o.kits && a.id in o.kits ? o.kits[a.id] : []),
    },
    kits: {
      withLock: async <T>(_name: string, fn: () => Promise<T>): Promise<T> => {
        held = true;
        try {
          return await fn();
        } finally {
          held = false;
        }
      },
      peekLayer,
    },
    resolver: { libraryOf: (names: string[]) => resolvedTo(refs)(names) },
    profiles: {
      scan: async () => {
        scans += 1;
      },
    },
    store: {
      append: async (agentId: string, _turn: string | null, event: AnyEvent) => {
        appendedToStore.push({ agentId, event });
        return {} as never;
      },
      refOfAgent: async (id: string) => testRef(id),
    },
    runtimes: {
      browserChanged: async (id: string, _c: unknown, proxyChanged: boolean) =>
        void browserCalls.push([id, proxyChanged]),
      get: async (id: string) => {
        const rt = runtimes.get(id);
        if (!rt) return undefined;
        return {
          hasProcess: () => rt.running,
          appendConfigChanged: async (by: string, c: string[]) => {
            if (rt.stuck) return never;
            rt.appended.push({ by, changes: c });
          },
        } as never;
      },
      recordReportNotice: async () => {},
      recordConfigNotice: async (id: string, lines: string[]) => {
        if (stuckOf(id)) return never;
        notices.push({ id, lines });
      },
      requestRestart: async (
        id: string,
        opts?: { current?: () => Promise<ConfigSnapshot | undefined>; wake?: boolean },
      ) => {
        if (stuckOf(id)) return never;
        restarts.push({
          id,
          ...(opts?.current ? { current: await opts.current() } : {}),
          ...(opts?.wake !== undefined ? { wake: opts.wake } : {}),
        });
      },
      setNextImage: (id: string, ref: string | undefined) => void nextImage.set(id, ref),
      imageRef: (c: { runner: string; image?: string }) =>
        c.runner === "this-machine-docker" ? c.image : undefined,
      startedOf: (id: string): Effective | undefined => started.get(id),
    },
    bus: {
      publishAll: (m: ServerMessage) => void frames.push(m),
      publishToUser: (_u: string, m: ServerMessage) => void frames.push(m),
    },
    log: { error: (obj: unknown) => void logged.push(obj) },
  });
  const load = (a: AgentRecord, running: boolean, stuck = false) => {
    const rt: Rt = { running, appended: [], stuck };
    runtimes.set(a.id, rt);
    return rt;
  };
  return {
    changes,
    load,
    appendedToStore,
    notices,
    restarts,
    fresh,
    started,
    refs,
    scans: () => scans,
    nextImage,
    frames,
    logged,
    reads,
    browserCalls,
  };
}

test("a save: the event goes through a loaded runtime (else the store), the notice is recorded, and only a running process gets the restart check, decided against a fresh read", async () => {
  const running = row();
  const idle = row();
  const unloaded = row();
  const w = world({ agents: [running, idle, unloaded] });
  const rtRunning = w.load(running, true);
  const rtIdle = w.load(idle, false);
  const before = eff(doc({ skills: ["tdd"] }));
  const after = eff(doc({ skills: ["tdd", "release"] }));
  // What the runtime's job will read: newer than this save's `after` (another save landed since).
  const latest = eff(doc({ skills: ["tdd", "release"], model: "opus" }));
  w.fresh.set(running.id, latest);
  for (const a of [running, idle, unloaded]) await w.changes.configSaved(a, human, before, after);
  await new Promise((r) => setImmediate(r));

  const by = "<@h4r5r6r7>";
  expect(rtRunning.appended).toEqual([{ by, changes: ["added skill release"] }]);
  expect(rtIdle.appended).toEqual([{ by, changes: ["added skill release"] }]);
  expect(w.appendedToStore).toEqual([
    {
      agentId: unloaded.id,
      event: { type: "config_changed", by, changes: ["added skill release"] },
    },
  ]);
  expect(w.notices.map((x) => x.id).sort()).toEqual([running.id, idle.id, unloaded.id].sort());
  expect(w.restarts).toEqual([{ id: running.id, current: latest }]);
  expect(w.frames).toEqual([
    { type: "config_changed", agent: testRef(running.id) },
    { type: "config_changed", agent: testRef(idle.id) },
    { type: "config_changed", agent: testRef(unloaded.id) },
  ]);
});

test("a save with no effective difference writes nothing and restarts nothing", async () => {
  const a = row();
  const w = world({ agents: [a] });
  const rt = w.load(a, true);
  const out = await w.changes.configSaved(a, human, eff(doc()), eff(doc()));
  expect(out).toEqual({ changes: [], restartChecked: false });
  expect([rt.appended, w.appendedToStore, w.notices, w.restarts, w.frames]).toEqual([
    [],
    [],
    [],
    [],
    [],
  ]);
});

test("a persona change is a change line and asks a running process to restart", async () => {
  const a = row();
  const w = world({ agents: [a] });
  w.load(a, true);
  const out = await w.changes.configSaved(
    a,
    human,
    eff(doc(), {}, "You review UI."),
    eff(doc(), {}, "You write code."),
  );
  await new Promise((r) => setImmediate(r));
  expect(out).toEqual({ changes: ["persona changed"], restartChecked: true });
  expect(w.restarts.map((r) => r.id)).toEqual([a.id]);
});

test("before: null writes no event or notice but still runs the restart check", async () => {
  const running = row();
  const w = world({ agents: [running] });
  const rt = w.load(running, true);
  const after = eff(doc({ skills: ["release"] }));
  w.fresh.set(running.id, after);
  await w.changes.configSaved(running, human, null, after);
  await new Promise((r) => setImmediate(r));
  expect(rt.appended).toEqual([]);
  expect(w.appendedToStore).toEqual([]);
  expect(w.notices).toEqual([]);
  expect(w.restarts).toEqual([{ id: running.id, current: after }]);
  expect(w.frames).toEqual([]);
});

test("a spawner's new deny rule doesn't restart its children; a new credential does", async () => {
  const lead = row();
  const w = world({ agents: [lead], children: { [lead.id]: ["kid-1", "kid-2"] } });
  const cfg = (y: Record<string, unknown>, settings: Record<string, unknown> = {}) =>
    eff(doc({ may_spawn: ["dev"], ...y }, { settings }));

  // A child's secrets are its own, from its profile (spec §9): the spawner's secrets don't reach it.
  await w.changes.configSaved(
    lead,
    human,
    cfg({ secrets: { GH_TOKEN: "acme-bot" } }),
    cfg({ secrets: {} }),
  );
  await new Promise((r) => setImmediate(r));
  expect(w.restarts.filter((r) => r.id.startsWith("kid-"))).toEqual([]);
  expect(w.notices.filter((n) => n.id.startsWith("kid-"))).toEqual([]);

  w.restarts.length = 0;
  await w.changes.configSaved(
    lead,
    human,
    cfg({}),
    cfg({}, { permissions: { deny: ["Bash(rm:*)"] } }),
  );
  await new Promise((r) => setImmediate(r));
  // A child gets exactly its profile's permissions (spec §9.3): the spawner's deny rules don't reach it.
  expect(w.restarts.filter((r) => r.id.startsWith("kid-"))).toEqual([]);

  w.restarts.length = 0;
  await w.changes.configSaved(lead, human, cfg({ skills: [] }), cfg({ skills: ["x"] }));
  await new Promise((r) => setImmediate(r));
  expect(w.restarts).toEqual([]);

  w.restarts.length = 0;
  await w.changes.configSaved(
    lead,
    human,
    cfg({ credential: "work" }),
    cfg({ credential: "home" }),
  );
  await new Promise((r) => setImmediate(r));
  expect(w.restarts.map((r) => r.id).sort()).toEqual(["kid-1", "kid-2"]);
  // Children re-derive at their start: no config of theirs to compare.
  expect(w.restarts.every((r) => !("current" in r))).toBe(true);
});

test("a spawner whose credential or projects changed restarts its live children, each told what it inherits now", async () => {
  const lead = row();
  const w = world({ agents: [lead], children: { [lead.id]: ["kid-1", "kid-2"] } });
  const cfg = (y: Record<string, unknown>) =>
    eff(doc({ may_spawn: ["dev"], credential: "work", projects: ["site"], ...y }));

  await w.changes.configSaved(lead, human, cfg({}), cfg({ credential: "home" }));
  await new Promise((r) => setImmediate(r));
  expect(w.restarts.map((r) => r.id).sort()).toEqual(["kid-1", "kid-2"]);
  const kidNotices = () => w.notices.filter((n) => n.id.startsWith("kid-"));
  expect(kidNotices()).toEqual([
    { id: "kid-1", lines: ["credential: work → home"] },
    { id: "kid-2", lines: ["credential: work → home"] },
  ]);

  w.restarts.length = 0;
  w.notices.length = 0;
  await w.changes.configSaved(lead, human, cfg({}), cfg({ projects: ["site", "docs"] }));
  await new Promise((r) => setImmediate(r));
  expect(w.restarts.map((r) => r.id).sort()).toEqual(["kid-1", "kid-2"]);
  expect(kidNotices().map((n) => n.lines)).toEqual([
    ["added project docs"],
    ["added project docs"],
  ]);

  // What the children don't take from it (a model) restarts only the spawner's own process.
  w.restarts.length = 0;
  w.notices.length = 0;
  await w.changes.configSaved(lead, human, cfg({}), cfg({ model: "opus" }));
  await new Promise((r) => setImmediate(r));
  expect(w.restarts).toEqual([]);
  expect(kidNotices()).toEqual([]);
});

test("a spawner's credential change restarts only the children that follow it", async () => {
  const lead = row();
  const w = world({
    agents: [lead],
    children: { [lead.id]: ["follows", "own-key"] },
    ownCredential: ["own-key"],
  });
  const cfg = (y: Record<string, unknown>) =>
    eff(doc({ may_spawn: ["dev"], credential: "work", projects: ["site"], ...y }));
  const kids = () => w.restarts.filter((r) => ["follows", "own-key"].includes(r.id));
  const kidNotices = () => w.notices.filter((n) => ["follows", "own-key"].includes(n.id));

  await w.changes.configSaved(lead, human, cfg({}), cfg({ credential: "home" }));
  await new Promise((r) => setImmediate(r));
  expect(kids().map((r) => r.id)).toEqual(["follows"]);
  expect(kidNotices()).toEqual([{ id: "follows", lines: ["credential: work → home"] }]);

  // Projects are the spawner's for every child: both restart, and the credential line only reaches the follower.
  w.restarts.length = 0;
  w.notices.length = 0;
  await w.changes.configSaved(
    lead,
    human,
    cfg({}),
    cfg({ credential: "home", projects: ["site", "docs"] }),
  );
  await new Promise((r) => setImmediate(r));
  expect(
    kids()
      .map((r) => r.id)
      .sort(),
  ).toEqual(["follows", "own-key"]);
  expect(kidNotices().find((n) => n.id === "own-key")?.lines).toEqual(["added project docs"]);
});

/** Capabilities with a kit layer (`kitProjects`) before the agent's own projects. */
const withKit = (kitProjects: string[], own: string[] = []): Effective["capabilities"] =>
  resolveCapabilities([
    {
      source: { kind: "kit", name: "web" },
      env: {},
      secrets: {},
      git: {},
      mcpServers: {},
      skills: [],
      projects: kitProjects,
    },
    {
      source: { kind: "own" },
      env: {},
      secrets: {},
      git: {},
      mcpServers: {},
      skills: [],
      projects: own,
    },
  ]);

test("Review I1: a spawner that drops a kit carrying a project restarts its live children", async () => {
  const lead = row();
  const w = world({ agents: [lead], children: { [lead.id]: ["kid-1"] } });
  const before = eff(doc({ may_spawn: ["dev"], kits: ["web"] }), {}, null, withKit(["acme-web"]));
  const after = eff(doc({ may_spawn: ["dev"], kits: [] }), {}, null, withKit([]));
  await w.changes.configSaved(lead, human, before, after);
  await new Promise((r) => setImmediate(r));
  expect(w.restarts.map((r) => r.id)).toEqual(["kid-1"]);
  expect(w.notices.filter((n) => n.id === "kid-1")).toEqual([
    { id: "kid-1", lines: ["removed project acme-web"] },
  ]);
});

test("Review I1: a kit edit that adds or removes a project restarts the spawner's live children; one that keeps them doesn't", async () => {
  const lead = row();
  const w = world({ agents: [lead], children: { [lead.id]: ["kid-1", "kid-2"] } });
  const d = doc({ may_spawn: ["dev"], kits: ["web"], projects: ["site"] });
  const kidNotices = () => w.notices.filter((n) => n.id.startsWith("kid-"));

  await w.changes.configSaved(
    lead,
    human,
    eff(d, {}, null, withKit([], ["site"])),
    eff(d, {}, null, withKit(["acme-web"], ["site"])),
  );
  await new Promise((r) => setImmediate(r));
  expect(w.restarts.map((r) => r.id).sort()).toEqual(["kid-1", "kid-2"]);
  expect(kidNotices().map((n) => n.lines)).toEqual([
    ["added project acme-web"],
    ["added project acme-web"],
  ]);

  w.restarts.length = 0;
  w.notices.length = 0;
  await w.changes.configSaved(
    lead,
    human,
    eff(d, {}, null, withKit(["acme-web"], ["site"])),
    eff(d, {}, null, withKit([], ["site"])),
  );
  await new Promise((r) => setImmediate(r));
  expect(w.restarts.map((r) => r.id).sort()).toEqual(["kid-1", "kid-2"]);
  expect(kidNotices().map((n) => n.lines)).toEqual([
    ["removed project acme-web"],
    ["removed project acme-web"],
  ]);

  // The same project moving from the kit to the agent's own config: the effective set is unchanged.
  w.restarts.length = 0;
  w.notices.length = 0;
  await w.changes.configSaved(
    lead,
    human,
    eff(d, {}, null, withKit(["acme-web"], ["site"])),
    eff(doc({ may_spawn: ["dev"], kits: [], projects: ["site", "acme-web"] })),
  );
  await new Promise((r) => setImmediate(r));
  expect(w.restarts.filter((r) => r.id.startsWith("kid-"))).toEqual([]);
  expect(kidNotices()).toEqual([]);
});

test("a save on an archived agent writes the event only", async () => {
  const a = row({ archivedAt: new Date() });
  const w = world();
  const out = await w.changes.configSaved(
    a,
    human,
    eff(doc({ runner: "this-machine-docker" })),
    eff(doc({ runner: "this-machine-docker", model: "opus" })),
  );
  expect(out).toEqual({ changes: ["model: default → opus"], restartChecked: false });
  expect(w.appendedToStore).toEqual([
    {
      agentId: a.id,
      event: { type: "config_changed", by: "<@h4r5r6r7>", changes: ["model: default → opus"] },
    },
  ]);
  expect([w.notices, w.restarts]).toEqual([[], []]);
  expect(w.nextImage.size).toBe(0);
  expect(w.frames).toEqual([{ type: "config_changed", agent: testRef(a.id) }]);
});

test("nextImage is refreshed with the image the new config resolves to", async () => {
  const a = row();
  const w = world({ agents: [a] });
  w.load(a, false);
  await w.changes.configSaved(
    a,
    human,
    eff(doc({ runner: "this-machine-docker", image: "img:old" })),
    eff(doc({ runner: "this-machine-docker", image: "img:new" })),
  );
  expect(w.nextImage.get(a.id)).toBe("img:new");
});

test("configSaved never waits on the runtime's queue (a start in progress)", async () => {
  const a = row();
  const w = world();
  w.load(a, true, true);
  const out = await w.changes.configSaved(a, human, eff(doc()), eff(doc({ model: "opus" })));
  expect(out).toEqual({ changes: ["model: default → opus"], restartChecked: true });
});

test("a save asks for a wake only when the agent edited its own configuration", async () => {
  const a = row();
  const w = world({ agents: [a] });
  w.load(a, true);
  const save = (actor: Actor) =>
    w.changes.configSaved(a, actor, eff(doc()), eff(doc({ model: "opus" })));
  await save({ kind: "agent", id: a.id, ref: testRef(a.id), handle: a.handle });
  await save({ kind: "agent", id: "someone-else", ref: testRef("someone-else"), handle: "hr-bot" });
  await save({ kind: "human", ref: "k7x2m9qd", handle: "or" });
  await new Promise((r) => setImmediate(r));
  expect(w.restarts.map((r) => r.wake)).toEqual([true, undefined, undefined]);
});

test("secret safety: no env value, MCP URL or command reaches an event, a notice, a frame or a log", async () => {
  const a = row();
  const kid = "kid-1";
  const w = world({ agents: [a], children: { [a.id]: [kid] } });
  const rt = w.load(a, true);
  const before = doc({ env: { GH: "old" } });
  const after = doc(
    { secrets: { GH_TOKEN: "some-key" }, env: { GH: SECRET } },
    {
      settings: { hooks: { x: SECRET } },
      mcp: { mcpServers: { github: { command: `run-${SECRET}`, url: MCP_URL } } },
    },
  );
  // The fixture does carry the value, so the checks below can fail.
  expect(JSON.stringify(after)).toContain(SECRET);
  const out = await w.changes.configSaved(a, human, eff(before), eff(after));
  await new Promise((r) => setImmediate(r));
  const seen = JSON.stringify([out, rt.appended, w.appendedToStore, w.notices, w.frames, w.logged]);
  expect(seen).not.toContain(SECRET);
  expect(seen).not.toContain("mcp.example.com");
  // A secret's key name is config, not a value, but it stays out of every line too.
  expect(seen).not.toContain("some-key");
  expect(out.changes).toEqual([
    "MCP server github added",
    "added secret GH_TOKEN",
    "env GH changed",
    "settings key hooks changed",
  ]);
});

const startedWith = (d: ConfigDoc, skills: Record<string, string>): Effective =>
  ({
    doc: d,
    config: {},
    library: { skills },
    capabilities: ownCapabilities(),
  }) as never;
const GH = (c: string) => `github:${c.repeat(40)}`;

test("a library change rescans the profiles, then restarts only a running agent that uses the skill, against started.library", async () => {
  const d = doc({ skills: ["tdd"] });
  const user = row();
  const other = row();
  const idle = row();
  const w = world({ agents: [user, other, idle] });
  const rtUser = w.load(user, true);
  const rtOther = w.load(other, true);
  w.load(idle, false);
  w.started.set(user.id, startedWith(d, { tdd: GH("a") }));
  w.started.set(other.id, startedWith(doc({ skills: ["release"] }), { release: GH("d") }));
  w.fresh.set(user.id, eff(d, { tdd: GH("b") }));
  // The bystander's own skill changed too, but it isn't among the names this change is about.
  w.fresh.set(other.id, eff(doc({ skills: ["release"] }), { release: GH("c") }));
  await w.changes.libraryChanged({ skills: ["tdd"], by: "orlevi" });

  expect(w.scans()).toBe(1);
  expect(rtUser.appended).toEqual([
    { by: "orlevi", changes: ["skill tdd updated aaaaaaa → bbbbbbb"] },
  ]);
  expect(w.notices).toEqual([{ id: user.id, lines: ["skill tdd updated aaaaaaa → bbbbbbb"] }]);
  expect(w.restarts.map((r) => r.id)).toEqual([user.id]);
  expect(rtOther.appended).toEqual([]);
  expect(w.appendedToStore).toEqual([]);
});

test("a library change that resolves to what the process started with writes nothing and restarts nothing", async () => {
  const d = doc({ skills: ["tdd"] });
  const a = row();
  const w = world({ agents: [a] });
  const rt = w.load(a, true);
  w.started.set(a.id, startedWith(d, { tdd: GH("a") }));
  w.fresh.set(a.id, eff(d, { tdd: GH("a") }));
  await w.changes.libraryChanged({ skills: ["tdd"], by: "orlevi" });
  expect([rt.appended, w.notices, w.restarts]).toEqual([[], [], []]);
});

test("an agent with no running process still gets the event, from the Library captured before the change", async () => {
  const d = doc({ skills: ["tdd", "release"] });
  const idle = row();
  const unrelated = row();
  const w = world({ agents: [idle, unrelated] });
  const rt = w.load(idle, false);
  w.load(unrelated, false);
  w.fresh.set(idle.id, eff(d, { tdd: GH("b"), release: GH("r") }));
  w.fresh.set(unrelated.id, eff(doc({ skills: ["release"] }), { release: GH("r") }));
  const before = { skills: { tdd: GH("a") } };
  await w.changes.libraryChanged({ skills: ["tdd"], by: "orlevi", before });
  const line = "skill tdd updated aaaaaaa → bbbbbbb";
  expect(rt.appended).toEqual([{ by: "orlevi", changes: [line] }]);
  expect(w.notices).toEqual([{ id: idle.id, lines: [line] }]);
  // Nothing is running, so there is no restart check; the next start reads the new pin.
  expect(w.restarts).toEqual([]);
  expect(w.scans()).toBe(1);
});

test("without a captured before, an agent with no process has nothing to compare and gets no event", async () => {
  const a = row();
  const w = world({ agents: [a] });
  const rt = w.load(a, false);
  w.fresh.set(a.id, eff(doc({ skills: ["tdd"] }), { tdd: GH("b") }));
  await w.changes.libraryChanged({ skills: ["tdd"], by: "orlevi" });
  expect([rt.appended, w.notices, w.restarts, w.appendedToStore]).toEqual([[], [], [], []]);
});

test("captureLibrary asks the Library for exactly the given names", async () => {
  const w = world();
  w.refs.tdd = GH("e");
  expect(await w.changes.captureLibrary(["tdd", "x"])).toEqual({
    skills: { tdd: GH("e"), x: "host" },
  });
});

/** Capabilities with one kit layer `name` (the agent's own layer empty). */
const kitCaps = (name: string, kit: Partial<Omit<Layer, "source">>): Effective["capabilities"] =>
  resolveCapabilities([
    {
      source: name === "default" ? { kind: "default" } : { kind: "kit", name },
      env: {},
      secrets: {},
      git: {},
      mcpServers: {},
      skills: [],
      projects: [],
      ...kit,
    },
    {
      source: { kind: "own" },
      env: {},
      secrets: {},
      git: {},
      mcpServers: {},
      skills: [],
      projects: [],
    },
  ]);

describe("kitSaved (plan Task 6: kit edits restart carriers, one rule)", () => {
  const github = (secrets: Record<string, string>) =>
    eff(doc({ kits: ["github"] }), {}, null, kitCaps("github", { secrets }));

  test("adding secrets NEW to kit github: each live carrier (a spawned one too) gets one restart check and a notice naming NEW, never the key; others nothing", async () => {
    const running = row();
    const idle = row();
    const other = row();
    const kid = row({ kind: "ephemeral", reportsTo: running.id });
    const w = world({
      agents: [running, idle, other, kid],
      kits: {
        [running.id]: ["github"],
        [idle.id]: ["acme", "github"],
        [other.id]: ["acme"],
        [kid.id]: ["github"],
      },
    });
    w.load(running, true);
    w.load(idle, false);
    w.load(kid, true);
    for (const a of [running, idle, kid]) w.fresh.set(a.id, github({ GH_TOKEN: "gh" }));
    w.fresh.set(other.id, eff(doc({ kits: ["acme"] })));

    const out = await w.changes.kitSaved("github", human, async () => {
      for (const a of [running, idle, kid])
        w.fresh.set(a.id, github({ GH_TOKEN: "gh", NEW: "vault-key-zq" }));
      return "written";
    });
    await new Promise((r) => setImmediate(r));

    expect(out).toBe("written");
    expect(w.restarts.map((r) => r.id).sort()).toEqual([running.id, kid.id].sort());
    expect(w.notices.map((x) => x.id).sort()).toEqual([running.id, idle.id, kid.id].sort());
    for (const x of w.notices) expect(x.lines).toEqual(["added secret NEW"]);
    expect(JSON.stringify([w.notices, w.appendedToStore])).not.toContain("vault-key-zq");
    // Before and after are read under the kit's lock, lock-free (the index's peek), for the carriers only.
    const underLock = w.reads.filter((r) => r.held);
    expect(underLock.every((r) => r.peek)).toBe(true);
    expect(new Set(underLock.map((r) => r.id))).toEqual(new Set([running.id, idle.id, kid.id]));
  });

  test("editing default reaches every live agent, whatever its kits", async () => {
    const a = row();
    const b = row();
    const w = world({ agents: [a, b], kits: { [b.id]: ["acme"] } });
    for (const x of [a, b]) w.load(x, true);
    for (const x of [a, b]) w.fresh.set(x.id, eff(doc(), {}, null, kitCaps("default", {})));
    await w.changes.kitSaved("default", human, async () => {
      for (const x of [a, b])
        w.fresh.set(x.id, eff(doc(), {}, null, kitCaps("default", { env: { LANG: "C" } })));
    });
    await new Promise((r) => setImmediate(r));
    expect(w.restarts.map((r) => r.id).sort()).toEqual([a.id, b.id].sort());
    expect(w.notices.map((x) => x.lines)).toEqual([["env LANG added"], ["env LANG added"]]);
  });

  test("a display_name edit changes nothing effective: no restart, no event, no notice", async () => {
    const a = row();
    const w = world({ agents: [a], kits: { [a.id]: ["github"] } });
    const rt = w.load(a, true);
    w.fresh.set(a.id, github({ GH_TOKEN: "gh" }));
    await w.changes.kitSaved("github", human, async () => {
      w.fresh.set(a.id, github({ GH_TOKEN: "gh" }));
    });
    await new Promise((r) => setImmediate(r));
    expect([rt.appended, w.appendedToStore, w.notices, w.restarts, w.frames]).toEqual([
      [],
      [],
      [],
      [],
      [],
    ]);
  });

  test("a carrier that resolves on one side only gets the restart check alone (one that no longer resolves re-reads nothing, so the runtime leaves it running); a refused write applies nothing", async () => {
    const broke = row();
    const fixed = row();
    const w = world({
      agents: [broke, fixed],
      kits: { [broke.id]: ["github"], [fixed.id]: ["github"] },
    });
    w.load(broke, true);
    w.load(fixed, true);
    w.fresh.set(broke.id, github({ GH_TOKEN: "gh" }));
    await w.changes.kitSaved("github", human, async () => {
      w.fresh.delete(broke.id);
      w.fresh.set(fixed.id, github({ GH_TOKEN: "gh" }));
    });
    await new Promise((r) => setImmediate(r));
    expect(w.restarts.map((r) => r.id).sort()).toEqual([broke.id, fixed.id].sort());
    // The broken carrier's check re-reads no config: `requestRestart` with `current` undefined keeps its process.
    const brokeCheck = w.restarts.find((r) => r.id === broke.id);
    expect(brokeCheck && "current" in brokeCheck).toBe(true);
    expect(brokeCheck?.current).toBeUndefined();
    expect([w.notices, w.appendedToStore]).toEqual([[], []]);

    w.restarts.length = 0;
    await expect(
      w.changes.kitSaved("github", human, async () => {
        throw new Error("refused");
      }),
    ).rejects.toThrow("refused");
    await new Promise((r) => setImmediate(r));
    expect(w.restarts).toEqual([]);
  });

  test("an agent editing a kit it carries is woken by its restart", async () => {
    const a = row();
    const w = world({ agents: [a], kits: { [a.id]: ["github"] } });
    w.load(a, true);
    w.fresh.set(a.id, github({}));
    const self: Actor = { kind: "agent", id: a.id, ref: testRef(a.id), handle: a.handle };
    await w.changes.kitSaved("github", self, async () => {
      w.fresh.set(a.id, github({ NEW: "k" }));
    });
    await new Promise((r) => setImmediate(r));
    expect(w.restarts.map((r) => [r.id, r.wake])).toEqual([[a.id, true]]);
  });
});

describe("the Browser setting turned off (spec §4.6)", () => {
  const on = eff(doc({ browser: { enabled: true } }));
  const off = eff(doc({ browser: { enabled: false } }));

  test("with no process, it removes the browser now", async () => {
    const a = row();
    const w = world({ agents: [a] });
    w.load(a, false);
    await w.changes.configSaved(a, human, on, off);
    await new Promise((r) => setImmediate(r));
    expect(w.browserCalls).toEqual([[a.id, false]]);
    expect(w.restarts).toEqual([]);
  });

  test("with a process and deferRestart, neither: the caller's own restart removes it", async () => {
    const a = row();
    const w = world({ agents: [a] });
    w.load(a, true);
    const r = await w.changes.configSaved(a, human, on, off, { deferRestart: true });
    await new Promise((r) => setImmediate(r));
    expect(r.restartChecked).toBe(true);
    expect(w.browserCalls).toEqual([]);
    expect(w.restarts).toEqual([]);
  });

  test("with a process, the restart check does it, not browserChanged", async () => {
    const a = row();
    const w = world({ agents: [a] });
    w.load(a, true);
    await w.changes.configSaved(a, human, on, off);
    await new Promise((r) => setImmediate(r));
    expect(w.browserCalls).toEqual([]);
    expect(w.restarts.map((x) => x.id)).toEqual([a.id]);
  });

  test("a proxy change with no process sleeps the browser now (a person's hold makes it owed)", async () => {
    const a = row();
    const w = world({ agents: [a] });
    w.load(a, false);
    const proxied = eff(
      doc({ browser: { enabled: true, proxy: { server: "socks5://10.0.0.1:1080" } } }),
    );
    await w.changes.configSaved(a, human, on, proxied);
    await new Promise((r) => setImmediate(r));
    expect(w.browserCalls).toEqual([[a.id, true]]);
    expect(w.restarts).toEqual([]);
  });

  test("a change that is neither the setting off nor the proxy's, with no process, calls nothing", async () => {
    const a = row();
    const w = world({ agents: [a] });
    w.load(a, false);
    await w.changes.configSaved(
      a,
      human,
      on,
      eff(doc({ browser: { enabled: true }, model: "opus" })),
    );
    await new Promise((r) => setImmediate(r));
    expect(w.browserCalls).toEqual([]);
  });
});
