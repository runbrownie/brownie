import { schema } from "@brownie/db";
import {
  type Actor,
  CHIEF_SANDBOXED_ONLY,
  type ConfigureAgentBody,
  HOST_RUNNERS_OFF,
  needsRepair,
  REST_NOT_SAVED,
  RUNNER_FIXED,
} from "@brownie/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { CONFIG_STALE } from "../config-docs/documents.ts";
import { AclSync } from "../drive/acl-sync.ts";
import { ApiError } from "../errors.ts";
import { writeKitFiles } from "../kits/testing/kit-files.ts";
import { agentActor } from "../principals/agent-actor.ts";
import { agentRecords } from "../principals/principal-store.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { ProjectService } from "../projects/project-service.ts";
import { ProjectWrites } from "../projects/project-writes.ts";
import { seedTestUser } from "../test/principals.ts";
import { ConfigChanges, dbConfigChangeAgents } from "./config-changes.ts";
import { ConfigResolver } from "./config-resolver.ts";
import { ConfigService } from "./config-service.ts";
import { EventStore } from "./event-store.ts";
import {
  type AgentServiceHarness,
  makeAgentServiceHarness,
} from "./testing/agent-service-harness.ts";
import { insertAgent } from "./testing/rows.ts";

let h: AgentServiceHarness;
let cfg: ConfigService;
let projects: ProjectService;
let acl: AclSync;
const human: Actor = { kind: "human", ref: "k7x2m9qd", handle: "or" };
/** Whether the configured agent has a running process (what the file restart check needs). */
let running = false;

const rowOf = async (handle: string) => {
  const [r] = await agentRecords(h.db, SYSTEM, eq(schema.principals.handle, handle));
  if (!r) throw new Error(`no agent ${handle}`);
  return r;
};
const refOf = async (handle: string) => (await rowOf(handle)).ref;
const yamlOf = async (handle: string) => await h.doc(h.docAt(await refOf(handle), "agent.yaml"));
const versionOf = async (handle: string) =>
  (await cfg.getConfig(await refOf(handle), SYSTEM)).identity.version;
const yamlHash = async (handle: string) =>
  (await h.configs.read(await refOf(handle)))["agent.yaml"].hash;
/**
 * The fake runtime's `config_changed` appends still in flight: `ConfigChanges` hands a running agent's append to its
 * runtime and never awaits it, so reads drain these first (else a busy CI runner reads before the insert lands).
 */
const appends: Promise<unknown>[] = [];
const drainAppends = async () => {
  while (appends.length) await Promise.all(appends.splice(0));
};
const events = async (handle: string) => {
  await drainAppends();
  return h.sql<{ payload: { changes: string[] } }[]>`
    select payload from session_events where agent_id = ${(await rowOf(handle)).id}
    and type = 'config_changed' order by seq`;
};
const restartedIds = () => h.runtimes.requestRestart.mock.calls.map(([id]) => id);
const refusal = async (p: Promise<unknown>): Promise<ApiError> => {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(err instanceof ApiError)) throw new Error(`expected an ApiError, got ${String(err)}`);
  return err;
};
const configure = async (handle: string, body: ConfigureAgentBody, actor: Actor = human) =>
  cfg.configure(await refOf(handle), body, actor);
const create = (handle: string, reportsTo = "or") =>
  h.svc.create({ profile: "tpl", handle, reportsTo, credential: "work" }, human);

beforeAll(async () => {
  h = await makeAgentServiceHarness();
  await h.addCredential("work");
  await h.writeProfile("tpl", "description: tpl.\nharness: claude\nrunner: this-machine-docker\n");
  await h.profiles.scan();
  const resolver = new ConfigResolver({
    configs: h.configs,
    library: h.library,
    kits: h.kits,
    serverImage: "img:1",
    warmWindowMinutes: () => 60,
  });
  const eventStore = new EventStore(h.db);
  const runtimes = {
    get: async (id: string) =>
      running
        ? {
            hasProcess: () => true,
            live: () => ({ restartPending: false, restartChanges: [] }),
            appendConfigChanged: (by: string, changes: string[]) => {
              const p = eventStore.append(id, null, { type: "config_changed", by, changes });
              appends.push(p);
              return p;
            },
          }
        : undefined,
    startedOf: () => undefined,
    recordConfigNotice: async () => {},
    recordReportNotice: async () => {},
    requestRestart: h.runtimes.requestRestart,
    setNextImage: () => {},
    imageRef: () => "img:1",
  };
  const configChanges = new ConfigChanges({
    agents: dbConfigChangeAgents(h.db, resolver, h.configs),
    store: eventStore,
    runtimes: runtimes as never,
    bus: { publishAll: () => {}, publishToUser: () => {} },
    log: { error: () => {} },
    resolver,
    kits: h.kits,
    profiles: { scan: async () => {} },
  });
  acl = new AclSync({ db: h.db, drive: h.drive, log: { warn: () => {}, error: () => {} } });
  projects = new ProjectService({
    db: h.db,
    acl,
    drive: h.drive,
    notes: {
      added: async () => {},
      removed: async () => {},
      changed: async () => {},
      archived: async () => {},
      restored: async () => {},
    },
    deleting: () => undefined,
    writes: new ProjectWrites({}),
    log: { warn: () => {}, error: () => {} },
  });
  cfg = new ConfigService({
    projects,
    db: h.db,
    store: h.configs,
    resolver,
    lock: h.lock,
    kits: h.kits,
    runners: h.runners,
    runtimes: runtimes as never,
    configChanges,
    agents: h.svc,
    log: { error: () => {} },
    sysbox: async () => "unknown" as const,
    defaultImage: "img:1",
  });
  await create("dev");
  await create("boss");
  await create("rep", "boss");
  await create("taken");
  // A Chief of Staff of the enabled owner "or", and one whose owner "gone" is disabled.
  await create("cos");
  await create("cos-gone");
  await seedTestUser(h.db, "gone");
  await h.sql`update agents set chief_of_staff = true where id = (select id from principals where handle = 'cos')`;
  await h.sql`update agents set chief_of_staff = true, reports_to = (select id from principals where handle = 'gone') where id = (select id from principals where handle = 'cos-gone')`;
  await h.sql`update users set disabled_at = now() where id = (select id from principals where handle = 'gone')`;
});
afterAll(async () => {
  await drainAppends();
  acl.stop();
  await h.close();
});
beforeEach(async () => {
  await drainAppends();
  running = false;
  h.runtimes.requestRestart.mockClear();
  vi.restoreAllMocks();
});

test("a stale identity version is a 409 with the stale copy, and the files are unchanged on disk", async () => {
  const before = await yamlOf("dev");
  const err = await refusal(
    configure("dev", {
      identity: { displayName: "Other", version: "stale" },
      files: {
        "agent.yaml": { content: `${before}model: opus\n`, baseHash: await yamlHash("dev") },
      },
    }),
  );
  expect(err).toMatchObject({ status: 409, code: "config_stale", message: CONFIG_STALE });
  expect(await yamlOf("dev")).toBe(before);
  expect((await rowOf("dev")).displayName).toBe("dev");
});

test("a turn ending mid-edit doesn't make the identity stale (activity, status and updated_at move)", async () => {
  const version = await versionOf("dev");
  const credId = (await h.sql<{ id: string }[]>`select id from credentials where name = 'work'`)[0]
    ?.id;
  const updated = async () =>
    (
      await h.sql<
        { at: string }[]
      >`select updated_at::text as at from agents where id = ${(await rowOf("dev")).id}`
    )[0]?.at;
  const was = await updated();
  await h.sql`update agents set last_activity_at = now() + interval '1 minute', status = 'idle',
    updated_at = now() + interval '1 minute',
    started_credential_id = ${credId ?? null} where id = ${(await rowOf("dev")).id}`;
  expect(await updated()).not.toBe(was);
  const r = await configure("dev", { identity: { displayName: "Dev One", version } });
  expect(r.saved).toEqual({ projects: false, identity: true, files: false });
  expect((await rowOf("dev")).displayName).toBe("Dev One");
});

test("a handle another principal holds is a handle_taken field error, and nothing is written", async () => {
  const before = await yamlOf("dev");
  const err = await refusal(
    configure("dev", {
      identity: { handle: "taken", version: await versionOf("dev") },
      files: {
        "agent.yaml": { content: `${before}model: opus\n`, baseHash: await yamlHash("dev") },
      },
    }),
  );
  // handle_taken keeps its 409 (FIELD_STATUS), as create and the rename always answered it.
  expect(err).toMatchObject({
    status: 409,
    code: "handle_taken",
    extra: { fields: { handle: "Handle taken." } },
  });
  expect(await yamlOf("dev")).toBe(before);
  expect((await h.sql`select 1 from principals where handle = 'taken'`).length).toBe(1);
});

test("a manager in the agent's own subtree is refused with the cycle copy, and nothing is written", async () => {
  const err = await refusal(
    configure("boss", { identity: { reportsTo: "rep", version: await versionOf("boss") } }),
  );
  expect(err).toMatchObject({
    status: 400,
    extra: { fields: { reportsTo: "Can't report to its own report." } },
  });
  expect((await rowOf("boss")).reportsTo).toBe("u-or");
});

test("a valid identity and agent.yaml change save both and restart the agent", async () => {
  const before = await yamlOf("dev");
  const r = await configure("dev", {
    identity: { description: "Builds things.", version: await versionOf("dev") },
    files: { "agent.yaml": { content: `${before}model: opus\n`, baseHash: await yamlHash("dev") } },
  });
  expect(r.saved).toEqual({ projects: false, identity: true, files: true });
  expect(r.failed).toBeUndefined();
  expect(r.restart.self).toBe(true);
  expect(r.files?.["agent.yaml"].content).toContain("model: opus");
  expect(r.agent.description).toBe("Builds things.");
  expect(await yamlOf("dev")).toContain("model: opus");
  expect(restartedIds()).toContain((await rowOf("dev")).id);
});

test("a colour alone saves without any restart", async () => {
  const r = await configure("dev", { identity: { color: 3, version: await versionOf("dev") } });
  expect(r.saved).toEqual({ projects: false, identity: true, files: false });
  expect(r.restart).toEqual({ self: false, reports: 0 });
  expect(h.runtimes.requestRestart).not.toHaveBeenCalled();
  expect((await rowOf("dev")).color).toBe(3);
});

test("a handle alone restarts the agent and its live direct report", async () => {
  const r = await configure("boss", {
    identity: { handle: "chief", version: await versionOf("boss") },
  });
  expect(r.restart).toEqual({ self: true, reports: 1 });
  expect(r.agent.handle).toBe("chief");
  expect(restartedIds()).toEqual(
    expect.arrayContaining([(await rowOf("chief")).id, (await rowOf("rep")).id]),
  );
  await configure("chief", { identity: { handle: "boss", version: await versionOf("chief") } });
});

test("a spawned agent can't be configured", async () => {
  await insertAgent(h.sql, {
    id: "kid-id",
    handle: "kid-abcd",
    kind: "ephemeral",
    reportsTo: (await rowOf("taken")).id,
  });
  const err = await refusal(
    configure("kid-abcd", { identity: { displayName: "x", version: "any" } }),
  );
  expect(err).toMatchObject({ status: 409, code: "ephemeral_agent" });
});

test("an archived agent can't be configured: 409 agent_archived, nothing written", async () => {
  await insertAgent(h.sql, {
    id: "old-id",
    handle: "old-one",
    archived: true,
    reportsTo: (await rowOf("taken")).id,
  });
  const err = await refusal(
    configure("old-one", { identity: { displayName: "x", version: "any" } }),
  );
  expect(err).toMatchObject({
    status: 409,
    code: "agent_archived",
    message: "Unarchive @old-one to change it.",
  });
  expect((await rowOf("old-one")).displayName).not.toBe("x");
});

test("an identity write that fails after the files are written: files saved, identity not, and the restart and event cover the files", async () => {
  running = true;
  vi.spyOn(h.svc, "writePlan").mockRejectedValueOnce(new Error("db down"));
  const before = await yamlOf("boss");
  const eventsBefore = (await events("boss")).length;
  const r = await configure("boss", {
    identity: { displayName: "Chief", version: await versionOf("boss") },
    files: {
      "agent.yaml": { content: `${before}effort: high\n`, baseHash: await yamlHash("boss") },
    },
  });
  expect(r.saved).toEqual({ projects: false, files: true, identity: false });
  expect(r.failed).toBe("identity");
  expect(r.message).toBe("Configuration saved; identity not saved. Try again.");
  expect(r.identity).toBeUndefined();
  expect(await yamlOf("boss")).toContain("effort: high");
  expect((await rowOf("boss")).displayName).toBe("boss");
  // The file change's own restart check only: no identity restart, no report restarts.
  expect(r.restart).toEqual({ self: true, reports: 0 });
  const calls = h.runtimes.requestRestart.mock.calls as unknown as [
    string,
    { current?: unknown }?,
  ][];
  expect(calls.map(([id]) => id)).toEqual([(await rowOf("boss")).id]);
  expect(calls[0]?.[1]?.current).toBeTypeOf("function");
  const added = (await events("boss")).slice(eventsBefore);
  expect(added).toHaveLength(1);
  expect(added[0]?.payload.changes.join("\n")).toMatch(/effort/i);
});

let rowIdOf: Record<string, string> = {};
test("a files+identity save asks the agent's restart from both halves, file check first, and each live report once", async () => {
  running = true;
  rowIdOf = { boss: (await rowOf("boss")).id, rep: (await rowOf("rep")).id };
  const before = await yamlOf("boss");
  const r = await configure("boss", {
    identity: { displayName: "Chief2", version: await versionOf("boss") },
    files: {
      "agent.yaml": { content: `${before}model: opus\n`, baseHash: await yamlHash("boss") },
    },
  });
  expect(r.saved).toEqual({ projects: false, identity: true, files: true });
  // Both join one pending restart in the runtime (config-service.restart.db.test.ts): the file check first, carried by
  // the identity's after-step once both writes committed (an idle agent's restart begins on the first request), then
  // the identity's own (no `current`). No second file check follows.
  const calls = h.runtimes.requestRestart.mock.calls as unknown as [
    string,
    { current?: unknown }?,
  ][];
  const boss = calls.filter(([id]) => id === rowIdOf.boss);
  expect(boss.map(([, o]) => typeof o?.current)).toEqual(["function", "undefined"]);
  expect(calls.filter(([id]) => id === rowIdOf.rep)).toHaveLength(1);
});

test("a files+colour save still restarts the agent once, through the file's check", async () => {
  running = true;
  const before = await yamlOf("dev");
  await configure("dev", {
    identity: { color: 5, version: await versionOf("dev") },
    files: {
      "agent.yaml": { content: `${before}effort: high\n`, baseHash: await yamlHash("dev") },
    },
  });
  expect(restartedIds()).toEqual([(await rowOf("dev")).id]);
});

test("the after-save step failing once both writes committed: logged, and the save still answers 200 with both saved", async () => {
  running = true;
  const real = h.svc.planUpdate.bind(h.svc);
  vi.spyOn(h.svc, "planUpdate").mockImplementationOnce(async (...args) => {
    const plan = await real(...args);
    return {
      ...plan,
      after: async () => {
        throw new Error("bus down");
      },
    };
  });
  const before = await yamlOf("taken");
  const r = await configure("taken", {
    identity: { description: "Still saved.", version: await versionOf("taken") },
    files: {
      "agent.yaml": { content: `${before}effort: low\n`, baseHash: await yamlHash("taken") },
    },
  });
  expect(r.saved).toEqual({ projects: false, identity: true, files: true });
  expect(r.failed).toBeUndefined();
  expect(r.agent.description).toBe("Still saved.");
  expect(await yamlOf("taken")).toContain("effort: low");
  // The file's restart check still runs.
  expect(restartedIds()).toEqual([(await rowOf("taken")).id]);
});

test("an identity write that fails with a field error still says the spec copy", async () => {
  vi.spyOn(h.svc, "writePlan").mockRejectedValueOnce(
    new ApiError(409, "handle_taken", "That handle is taken."),
  );
  const before = await yamlOf("rep");
  const r = await configure("rep", {
    identity: { displayName: "Zed", version: await versionOf("rep") },
    files: { "agent.yaml": { content: `${before}model: opus\n`, baseHash: await yamlHash("rep") } },
  });
  expect(r.failed).toBe("identity");
  expect(r.message).toBe("Configuration saved; identity not saved. Try again.");
  expect(r.identity).toBeUndefined();
});

test("a saved identity comes back with its new values and version, and a second configure at that version succeeds", async () => {
  const r = await configure("dev", {
    identity: { description: "First.", version: await versionOf("dev") },
  });
  expect(r.saved.identity).toBe(true);
  expect(r.identity?.values.description).toBe("First.");
  expect(r.identity?.version).toBe(await versionOf("dev"));
  const again = await configure("dev", {
    identity: { description: "Second.", version: r.identity?.version ?? "" },
  });
  expect(again.saved.identity).toBe(true);
  expect(again.identity?.values.description).toBe("Second.");
});

test("a files-only configure carries no identity", async () => {
  const before = await yamlOf("taken");
  const r = await configure("taken", {
    files: {
      "agent.yaml": { content: `${before}model: opus\n`, baseHash: await yamlHash("taken") },
    },
  });
  expect(r.saved).toEqual({ projects: false, identity: false, files: true });
  expect(r.identity).toBeUndefined();
});

// The rules only a human may pass, read per call: a regular agent is refused, a Chief of Staff of an enabled owner
// passes like its human, and one whose owner is disabled is refused like a regular agent.
const actors = [
  ["regular agent refused", "dev", false],
  ["Chief of Staff allowed", "cos", true],
  ["Chief of Staff of a disabled owner refused", "cos-gone", false],
] as const;
const actorOf = async (handle: string) => agentActor(h.db, (await rowOf(handle)).id);
const targetFor = async (who: string, rule: string) => {
  const handle = `t-${rule}-${who}`;
  await create(handle);
  return handle;
};

// Spec §3.3 (CTO ruling): a Chief of Staff acting for its owner changes another agent's runner as a human can, through
// the human's checks; a plain agent never changes a runner (RUNNER_FIXED).
let runtimeTargets = 0;
const runtimeWriters = [
  ["its manager (a human)", async () => human, true],
  ["another human", async () => stranger(), true],
  ["a Chief of Staff acting for that human", async () => actorOf("cos"), true],
  ["a Chief of Staff of a disabled owner", async () => actorOf("cos-gone"), false],
  ["a regular agent", async () => actorOf("dev"), false],
] as const;
test.each(
  runtimeWriters.flatMap(([n, actor, allowed]) => [
    ["docker to local", n, actor, allowed, "docker", "local"] as const,
    ["local to docker", n, actor, allowed, "local", "docker"] as const,
  ]),
)("runner %s on a regular agent by %s", async (_d, _n, actorFor, allowed, from, to) => {
  const target = `t-runtime-${++runtimeTargets}`;
  await create(target);
  const file = h.docAt(await refOf(target), "agent.yaml");
  await h.setDoc(
    file,
    (await h.doc(file)).replace(
      "runner: this-machine-docker",
      `runner: ${from === "local" ? "this-machine-host" : "this-machine-docker"}`,
    ),
  );
  const before = await yamlOf(target);
  const call = configure(
    target,
    {
      files: {
        "agent.yaml": {
          content: before.replace(
            `runner: ${from === "local" ? "this-machine-host" : "this-machine-docker"}`,
            `runner: ${to === "local" ? "this-machine-host" : "this-machine-docker"}`,
          ),
          baseHash: await yamlHash(target),
        },
      },
    },
    await actorFor(),
  );
  if (allowed) {
    await call;
    expect(await yamlOf(target)).toContain(
      `runner: ${to === "local" ? "this-machine-host" : "this-machine-docker"}`,
    );
  } else {
    const err = await refusal(call);
    expect(err).toMatchObject({ status: 400, code: "config_invalid" });
    expect(JSON.stringify(err.extra)).toContain(RUNNER_FIXED);
    expect(await yamlOf(target)).toBe(before);
  }
});

test("a Chief of Staff's switch to Host is refused while Host runners are off, as a human's is", async () => {
  for (const [who, actorFor] of [
    ["human", async () => human],
    ["cos", async () => actorOf("cos")],
  ] as const) {
    const target = `t-runtime-${++runtimeTargets}`;
    await create(target);
    const before = await yamlOf(target);
    h.defaults.allowLocal = false;
    try {
      const err = await refusal(
        configure(
          target,
          {
            files: {
              "agent.yaml": {
                content: before.replace("runner: this-machine-docker", "runner: this-machine-host"),
                baseHash: await yamlHash(target),
              },
            },
          },
          await actorFor(),
        ),
      );
      expect(err, who).toMatchObject({ status: 400, code: "config_invalid" });
      expect(JSON.stringify(err.extra), who).toContain(HOST_RUNNERS_OFF);
      expect(await yamlOf(target), who).toBe(before);
    } finally {
      h.defaults.allowLocal = true;
    }
  }
});

test("a Chief of Staff repairing an agent.yaml that doesn't parse sets its runner as a human would", async () => {
  const target = `t-runtime-${++runtimeTargets}`;
  await create(target);
  const good = await yamlOf(target);
  const file = h.docAt(await refOf(target), "agent.yaml");
  await h.setDoc(file, "runtime: [docker\n");
  const repair = async (content: string) =>
    configure(
      target,
      { files: { "agent.yaml": { content, baseHash: await yamlHash(target) } } },
      await actorOf("cos"),
    );
  // Local off: the human's gate, nothing written.
  h.defaults.allowLocal = false;
  try {
    const err = await refusal(
      repair(good.replace("runner: this-machine-docker", "runner: this-machine-host")),
    );
    expect(err).toMatchObject({ status: 400, code: "config_invalid" });
    expect(JSON.stringify(err.extra)).toContain(HOST_RUNNERS_OFF);
    expect(await h.doc(file)).toBe("runtime: [docker\n");
  } finally {
    h.defaults.allowLocal = true;
  }
  await repair(good.replace("runner: this-machine-docker", "runner: this-machine-host"));
  expect(await yamlOf(target)).toContain("runner: this-machine-host");
});

test.each(actors)("remove a deny rule: %s", async (_n, who, allowed) => {
  const target = await targetFor(who, "deny");
  const file = h.docAt(await refOf(target), "settings.json");
  await h.setDoc(file, JSON.stringify({ permissions: { deny: ["Bash(rm:*)"] } }));
  const hash = (await h.configs.read(await refOf(target)))["settings.json"].hash;
  const call = configure(
    target,
    { files: { "settings.json": { content: "{}", baseHash: hash } } },
    await actorOf(who),
  );
  if (allowed) {
    await call;
    expect(await h.doc(file)).toBe("{}");
  } else {
    expect(await refusal(call)).toMatchObject({ status: 400, code: "config_invalid" });
    expect(await h.doc(file)).toContain("Bash(rm:*)");
  }
});

test.each(actors)("repair a file that doesn't parse: %s", async (_n, who, allowed) => {
  const target = await targetFor(who, "broken");
  const file = h.docAt(await refOf(target), "mcp.json");
  await h.setDoc(file, "{ broken");
  const hash = (await h.configs.read(await refOf(target)))["mcp.json"].hash;
  const call = configure(
    target,
    { files: { "mcp.json": { content: '{ "mcpServers": {} }\n', baseHash: hash } } },
    await actorOf(who),
  );
  if (allowed) {
    await call;
    expect(await h.doc(file)).toContain("mcpServers");
  } else {
    expect(await refusal(call)).toMatchObject({ status: 409, code: "config_needs_human" });
    expect(await h.doc(file)).toBe("{ broken");
  }
});

// A Chief of Staff's config is built in (spec §3.4): the lock holds for its owner and itself alike. To anyone else it
// is not found (vis §1), so nothing they write reaches the lock.
const BUILT_IN = (what: string) => `A Chief of Staff's ${what} is built in.`;
let strangers = 0;
const stranger = async (): Promise<Actor> => {
  const p = await seedTestUser(h.db, `stranger-${++strangers}`);
  return { kind: "human", ref: p.ref, handle: p.handle };
};
const chiefActors = [
  ["its owner", async (c: Chief) => c.owner],
  ["the Chief of Staff itself", async (c: Chief) => actorOf(c.handle)],
] as const;
let chiefN = 0;
type Chief = { handle: string; owner: Actor };
/** A fresh Chief of Staff, with its own owner, on Docker; `local` rewrites its runner on disk to Host, as a create on a Host default leaves it. */
const makeChief = async (local = false): Promise<Chief> => {
  const n = ++chiefN;
  const handle = `chief-${n}`;
  const p = await seedTestUser(h.db, `owner-${n}`);
  const owner: Actor = { kind: "human", ref: p.ref, handle: p.handle };
  await create(handle, p.handle);
  await h.sql`update agents set chief_of_staff = true where id = (select id from principals where handle = ${handle})`;
  if (local) {
    const file = h.docAt(await refOf(handle), "agent.yaml");
    await h.setDoc(
      file,
      (await h.doc(file)).replace("runner: this-machine-docker", "runner: this-machine-host"),
    );
  }
  return { handle, owner };
};
const writeYaml = async (chief: Chief, change: (yaml: string) => string, actor: Actor) =>
  configure(
    chief.handle,
    {
      files: {
        "agent.yaml": {
          content: change(await yamlOf(chief.handle)),
          baseHash: await yamlHash(chief.handle),
        },
      },
    },
    actor,
  );

test("an agent.yaml that doesn't parse is repaired by the Chief of Staff's owner, and by nobody else", async () => {
  const chief = await makeChief();
  const good = await yamlOf(chief.handle);
  const file = h.docAt(await refOf(chief.handle), "agent.yaml");
  const repair = async (actor: Actor) =>
    configure(
      chief.handle,
      { files: { "agent.yaml": { content: good, baseHash: await yamlHash(chief.handle) } } },
      actor,
    );
  await h.setDoc(file, "model: [broken\n");
  expect(await refusal(repair(await stranger()))).toMatchObject({
    status: 404,
    code: "agent_not_found",
  });
  expect(await refusal(repair(await actorOf(chief.handle)))).toMatchObject({
    status: 409,
    code: "built_in",
  });
  expect(await h.doc(file)).toBe("model: [broken\n");
  await repair(chief.owner);
  expect(await yamlOf(chief.handle)).toBe(good);
});

test("a broken mcp.json alone doesn't let the owner change a locked agent.yaml key, even while repairing it", async () => {
  const chief = await makeChief();
  const ref = await refOf(chief.handle);
  const mcp = h.docAt(ref, "mcp.json");
  await h.setDoc(mcp, "{ broken");
  const before = await yamlOf(chief.handle);
  const err = await refusal(
    configure(
      chief.handle,
      {
        files: {
          "agent.yaml": {
            content: `${before}permission_mode: bypass\n`,
            baseHash: await yamlHash(chief.handle),
          },
          "mcp.json": {
            content: '{"mcpServers":{}}\n',
            baseHash: (await h.configs.read(ref))["mcp.json"].hash,
          },
        },
      },
      chief.owner,
    ),
  );
  expect(err).toMatchObject({ status: 409, code: "built_in" });
  expect(await yamlOf(chief.handle)).toBe(before);
  expect(await h.doc(mcp)).toBe("{ broken");
});

describe.each(chiefActors)("a Chief of Staff's locked config, written by %s", (_n, actorFor) => {
  test.each([
    ["settings.json", "{}\n"],
    ["mcp.json", '{"mcpServers":{}}\n'],
    ["persona.md", "Be a different agent.\n"],
  ] as const)("%s is refused", async (file, content) => {
    const chief = await makeChief();
    const err = await refusal(
      configure(
        chief.handle,
        {
          files: {
            [file]: {
              content,
              baseHash: (await h.configs.read(await refOf(chief.handle)))[file].hash,
            },
          },
        },
        await actorFor(chief),
      ),
    );
    expect(err).toMatchObject({ status: 409, message: BUILT_IN(file) });
  });

  test("codex.toml is refused on a Codex Chief of Staff", async () => {
    const chief = await makeChief();
    const ref = await refOf(chief.handle);
    const file = h.docAt(ref, "agent.yaml");
    await h.setDoc(file, (await h.doc(file)).replace(/^harness: .*$/m, "harness: codex"));
    const err = await refusal(
      configure(
        chief.handle,
        {
          files: {
            "codex.toml": {
              content: 'web_search = "live"\n',
              baseHash: (await h.configs.read(ref))["codex.toml"].hash,
            },
          },
        },
        await actorFor(chief),
      ),
    );
    expect(err).toMatchObject({ status: 409, message: BUILT_IN("codex.toml") });
  });

  test("antigravity.json is refused on an Antigravity Chief of Staff", async () => {
    const chief = await makeChief();
    const ref = await refOf(chief.handle);
    const file = h.docAt(ref, "agent.yaml");
    await h.setDoc(file, (await h.doc(file)).replace(/^harness: .*$/m, "harness: antigravity"));
    const err = await refusal(
      configure(
        chief.handle,
        {
          files: {
            "antigravity.json": {
              content: '{ "deny": [] }\n',
              baseHash: (await h.configs.read(ref))["antigravity.json"].hash,
            },
          },
        },
        await actorFor(chief),
      ),
    );
    expect(err).toMatchObject({ status: 409, message: BUILT_IN("antigravity.json") });
  });

  test.each([
    "skills: [tdd]",
    "env: { A: b }",
    "browser: { enabled: true }",
    "permission_mode: bypass",
    "warm_window_minutes: 5",
  ])("%s in agent.yaml is refused, and nothing is written", async (line) => {
    const chief = await makeChief();
    const before = await yamlOf(chief.handle);
    const err = await refusal(writeYaml(chief, (y) => `${y}${line}\n`, await actorFor(chief)));
    expect(err).toMatchObject({ status: 409, message: BUILT_IN(line.split(":")[0] ?? "") });
    expect(await yamlOf(chief.handle)).toBe(before);
  });

  test("projects: [app] in agent.yaml is an unknown key: refused, and nothing is written", async () => {
    const chief = await makeChief();
    const before = await yamlOf(chief.handle);
    const err = await refusal(
      writeYaml(chief, (y) => `${y}projects: [app]\n`, await actorFor(chief)),
    );
    expect(err).toMatchObject({ status: 400, code: "config_invalid" });
    expect(await yamlOf(chief.handle)).toBe(before);
  });

  test.each([
    ["model", "model: opus"],
    ["effort", "model: opus\neffort: high"],
    ["credential", "credential: other"],
    ["kits", "kits: [ci]"],
  ])("%s is saved", async (key, lines) => {
    const chief = await makeChief();
    const strip = (y: string) =>
      y
        .split("\n")
        .filter((l) => !l.startsWith(`${key}:`))
        .join("\n");
    await h.addCredential("other").catch(() => {});
    await writeKitFiles(h.db, h.home, "ci", { "kit.yaml": "description: ci.\n" });
    await h.kits.scan();
    await writeYaml(chief, (y) => `${strip(y).trimEnd()}\n${lines}\n`, await actorFor(chief));
    expect(await yamlOf(chief.handle)).toContain(lines);
  });

  test("the Chief of Staff can't move from a sandboxed runner to a Host runner", async () => {
    const chief = await makeChief();
    const before = await yamlOf(chief.handle);
    const who = await actorFor(chief);
    const err = await refusal(
      writeYaml(
        chief,
        (y) => y.replace("runner: this-machine-docker", "runner: this-machine-host"),
        who,
      ),
    );
    // Its owner may move it, but only onto a sandboxed runner; the Chief of Staff itself never moves it.
    const message = who === chief.owner ? CHIEF_SANDBOXED_ONLY : BUILT_IN("runner");
    expect(err).toMatchObject({ status: 409, code: "built_in", message });
    expect(await yamlOf(chief.handle)).toBe(before);
  });
});

test.each([
  ["a locked file", (y: string) => `${y}permission_mode: bypass\n`, false],
  ["a free key", (y: string) => `${y.trimEnd()}\nmodel: opus\n`, false],
  [
    "local to docker",
    (y: string) => y.replace("runner: this-machine-host", "runner: this-machine-docker"),
    true,
  ],
] as const)(
  "another human writing %s to a Chief of Staff gets not found, and nothing is written",
  async (_n, change, local) => {
    const chief = await makeChief(local);
    const before = await yamlOf(chief.handle);
    expect(await refusal(writeYaml(chief, change, await stranger()))).toMatchObject({
      status: 404,
      code: "agent_not_found",
    });
    expect(await yamlOf(chief.handle)).toBe(before);
  },
);

test.each([
  ["settings.json", "{}\n"],
  ["mcp.json", '{"mcpServers":{}}\n'],
  ["persona.md", "Be a different agent.\n"],
  ["codex.toml", 'web_search = "live"\n'],
] as const)(
  "another human writing %s to a Chief of Staff gets not found, and the file is unchanged",
  async (file, content) => {
    const chief = await makeChief();
    const ref = await refOf(chief.handle);
    if (file === "codex.toml") {
      const y = h.docAt(ref, "agent.yaml");
      await h.setDoc(y, (await h.doc(y)).replace(/^harness: .*$/m, "harness: codex"));
    }
    const before = await h.configs.read(ref);
    const yamlBefore = await yamlOf(chief.handle);
    const err = await refusal(
      configure(
        chief.handle,
        { files: { [file]: { content, baseHash: before[file].hash } } },
        await stranger(),
      ),
    );
    expect(err).toMatchObject({ status: 404, code: "agent_not_found" });
    expect((await h.configs.read(ref))[file].hash).toBe(before[file].hash);
    expect(await yamlOf(chief.handle)).toBe(yamlBefore);
  },
);

test.each(chiefActors)("runner Host to Docker by %s", async (n, actorFor) => {
  const saved = n === "its owner";
  const chief = await makeChief(true);
  const who = await actorFor(chief);
  const call = writeYaml(
    chief,
    (y) => y.replace("runner: this-machine-host", "runner: this-machine-docker"),
    who,
  );
  if (saved) {
    await call;
    expect(await yamlOf(chief.handle)).toContain("runner: this-machine-docker");
  } else {
    expect(await refusal(call)).toMatchObject({ status: 409, message: BUILT_IN("runner") });
  }
});

// Only a form's answer (`grantingSecrets`) grants a Chief of Staff a secret; a save with the same file is refused.
test.each([
  ["the form path", true],
  ["a save (any other path)", false],
])("a secret grant to a Chief of Staff by %s", async (_n, form) => {
  const chief = await makeChief();
  await h.sql`insert into secrets (id, key, display_name, value_enc) values (gen_random_uuid()::text, 'gh', 'GitHub', ${Buffer.from("x")}) on conflict do nothing`;
  const ref = await refOf(chief.handle);
  const owner = chief.owner as Extract<Actor, { kind: "human" }>;
  const call = form
    ? cfg.grantingSecrets([ref], (grant) =>
        h.db.transaction((tx) =>
          grant(tx, ref, "GH_TOKEN", "gh", { formGrant: true, actor: owner }),
        ),
      )
    : cfg.save(
        ref,
        {
          "agent.yaml": {
            content: `${await yamlOf(chief.handle)}secrets: { GH_TOKEN: gh }\n`,
            baseHash: await yamlHash(chief.handle),
          },
        },
        owner,
      );
  if (form) {
    await call;
    expect(await yamlOf(chief.handle)).toContain("GH_TOKEN: gh");
  } else {
    expect(await refusal(call)).toMatchObject({ status: 409, message: BUILT_IN("secrets") });
    expect(await yamlOf(chief.handle)).not.toContain("GH_TOKEN");
  }
});

describe("projects in a save", () => {
  let or: Actor;
  let alpha: string;
  let beta: string;
  beforeAll(async () => {
    const [p] = await h.sql<{ ref: string }[]>`select ref from principals where handle = 'or'`;
    or = { kind: "human", ref: p?.ref ?? "", handle: "or" };
    alpha = (await projects.create(or, { name: "Alpha" })).project.id;
    beta = (await projects.create(or, { name: "Beta" })).project.id;
  });

  const assignedTo = async (handle: string) =>
    (
      await h.sql<{ name: string }[]>`
        select p.name from project_agents a join projects p on p.id = a.project_id
        where a.agent_id = ${(await rowOf(handle)).id} order by p.name`
    ).map((r) => r.name);
  const fresh = async () => {
    const handle = `p-${++runtimeTargets}`;
    await create(handle);
    return handle;
  };
  const yamlChange = async (handle: string, line = "model: opus") => ({
    "agent.yaml": {
      content: `${await yamlOf(handle)}${line}\n`,
      baseHash: await yamlHash(handle),
    },
  });
  const add = (...ids: string[]) => ({ add: ids, remove: [] });

  test("projects, files and identity in one save: all stored, and the lists are written before the first file", async () => {
    const target = await fresh();
    await configure(target, { projects: add(alpha) }, or);
    const order: string[] = [];
    const setAcl = h.drive.setAcl.bind(h.drive);
    vi.spyOn(h.drive, "setAcl").mockImplementation(async (path, entries) => {
      order.push(path);
      return setAcl(path, entries);
    });
    const write = h.configs.write.bind(h.configs);
    vi.spyOn(h.configs, "write").mockImplementation(async (...args) => {
      order.push("files");
      return write(...args);
    });
    const r = await configure(
      target,
      {
        projects: { add: [beta], remove: [alpha] },
        files: await yamlChange(target),
        identity: { description: "All three.", version: await versionOf(target) },
      },
      or,
    );
    expect(r.saved).toEqual({ projects: true, identity: true, files: true });
    expect(r.failed).toBeUndefined();
    expect(r.projects?.map((p) => p.name)).toEqual(["Alpha", "Beta"]);
    expect(await assignedTo(target)).toEqual(["Beta"]);
    expect(await yamlOf(target)).toContain("model: opus");
    expect((await rowOf(target)).description).toBe("All three.");
    expect(
      order.filter((p) => p === "/shared/alpha" || p === "/shared/beta" || p === "files"),
    ).toEqual(["/shared/alpha", "/shared/beta", "files"]);
  });

  test.each([
    [
      "a stale identity version",
      async () => ({ identity: { displayName: "x", version: "stale" } }),
    ],
    [
      "a taken handle",
      async (h: string) => ({ identity: { handle: "taken", version: await versionOf(h) } }),
    ],
    [
      "an invalid agent.yaml",
      async (h: string) => ({ files: await yamlChange(h, "nonsense: true") }),
    ],
    [
      "an old file hash",
      async (h: string) => ({
        files: { "agent.yaml": { content: await yamlOf(h), baseHash: "0".repeat(64) } },
      }),
    ],
  ])("%s refuses the save before the projects", async (_n, part) => {
    const target = await fresh();
    const change = vi.spyOn(projects, "changeForAgent");
    await refusal(configure(target, { projects: add(alpha), ...(await part(target)) }, or));
    expect(change).not.toHaveBeenCalled();
    expect(await assignedTo(target)).toEqual([]);
  });

  test("an archived, a spawned and a session's agent are refused before the projects", async () => {
    const parent = await rowOf("taken");
    await insertAgent(h.sql, {
      id: "p-old",
      handle: "p-old",
      archived: true,
      reportsTo: parent.id,
    });
    await insertAgent(h.sql, {
      id: "p-kid",
      handle: "p-kid",
      kind: "ephemeral",
      reportsTo: parent.id,
    });
    await insertAgent(h.sql, {
      id: "p-ses",
      handle: "p-ses",
      kind: "session",
      reportsTo: parent.id,
    });
    const change = vi.spyOn(projects, "changeForAgent");
    for (const [handle, code] of [
      ["p-old", "agent_archived"],
      ["p-kid", "ephemeral_agent"],
      ["p-ses", expect.any(String)],
    ] as const) {
      const err = await refusal(configure(handle, { projects: add(alpha) }, or));
      expect(err.code, handle).toEqual(code);
    }
    expect(change).not.toHaveBeenCalled();
  });

  test("the projects failing is the save's failure: files and identity are untouched", async () => {
    const target = await fresh();
    const blocked = new ApiError(409, "project_blocked", `Couldn't save. ${needsRepair("alpha")}`);
    vi.spyOn(projects, "changeForAgent").mockRejectedValueOnce(blocked);
    const before = await yamlOf(target);
    const err = await refusal(
      configure(
        target,
        {
          projects: add(alpha),
          files: await yamlChange(target),
          identity: { displayName: "No", version: await versionOf(target) },
        },
        or,
      ),
    );
    expect(err).toBe(blocked);
    expect(await yamlOf(target)).toBe(before);
    expect((await rowOf(target)).displayName).toBe(target);
  });

  test("the files failing after the projects: 200, the rest not saved", async () => {
    const target = await fresh();
    const before = await yamlOf(target);
    const files = await yamlChange(target);
    const identity = { displayName: "No", version: await versionOf(target) };
    vi.spyOn(h.configs, "write").mockRejectedValueOnce(new Error("db down"));
    const r = await configure(target, { projects: add(alpha), files, identity }, or);
    expect(r).toMatchObject({ failed: "rest", message: REST_NOT_SAVED });
    expect(r.saved).toEqual({ projects: true, identity: false, files: false });
    expect(r.projects?.map((p) => p.name)).toEqual(["Alpha"]);
    expect(r.restart).toEqual({ self: false, reports: 0 });
    expect(await assignedTo(target)).toEqual(["Alpha"]);
    expect(await yamlOf(target)).toBe(before);
    expect((await rowOf(target)).displayName).toBe(target);
  });

  test("identity failing with no files after the projects: the rest not saved", async () => {
    const target = await fresh();
    const identity = { displayName: "No", version: await versionOf(target) };
    vi.spyOn(h.svc, "writePlan").mockRejectedValueOnce(new Error("db down"));
    const r = await configure(target, { projects: add(alpha), identity }, or);
    expect(r).toMatchObject({ failed: "rest", message: REST_NOT_SAVED });
    expect(r.saved).toEqual({ projects: true, identity: false, files: false });
    expect(await assignedTo(target)).toEqual(["Alpha"]);
  });

  test("identity failing after the files still says so, with the projects saved", async () => {
    const target = await fresh();
    const identity = { displayName: "No", version: await versionOf(target) };
    vi.spyOn(h.svc, "writePlan").mockRejectedValueOnce(new Error("db down"));
    const r = await configure(
      target,
      { projects: add(alpha), files: await yamlChange(target), identity },
      or,
    );
    expect(r.failed).toBe("identity");
    expect(r.message).toBe("Configuration saved; identity not saved. Try again.");
    expect(r.saved).toEqual({ projects: true, identity: false, files: true });
  });

  test("the agent archived while the projects are saved: its files and row are untouched", async () => {
    const target = await fresh();
    const before = await yamlOf(target);
    const files = await yamlChange(target);
    const identity = { displayName: "No", version: await versionOf(target) };
    const real = projects.changeForAgent.bind(projects);
    vi.spyOn(projects, "changeForAgent").mockImplementationOnce(async (...args) => {
      const out = await real(...args);
      await h.sql`update agents set archived_at = now() where id = ${args[1]}`;
      return out;
    });
    const write = vi.spyOn(h.configs, "write");
    const writePlan = vi.spyOn(h.svc, "writePlan");
    const r = await configure(target, { projects: add(alpha), files, identity }, or);
    expect(r).toMatchObject({ failed: "rest", message: REST_NOT_SAVED });
    expect(r.saved).toEqual({ projects: true, identity: false, files: false });
    expect(write).not.toHaveBeenCalled();
    expect(writePlan).not.toHaveBeenCalled();
    expect(await yamlOf(target)).toBe(before);
    expect((await rowOf(target)).displayName).toBe(target);
  });

  test.each([
    [
      "now reports to the agent",
      async (manager: string, agentId: string) => {
        await h.sql`update agents set reports_to = ${agentId} where id = ${(await rowOf(manager)).id}`;
      },
    ],
    [
      "is archived",
      async (manager: string) => {
        await h.sql`update agents set archived_at = now() where id = ${(await rowOf(manager)).id}`;
      },
    ],
  ])(
    "a new manager that %s while the projects are saved: the rest not saved",
    async (_n, spoil) => {
      const target = await fresh();
      const manager = await fresh();
      const before = await yamlOf(target);
      const was = (await rowOf(target)).reportsTo;
      const files = await yamlChange(target);
      const identity = { reportsTo: manager, version: await versionOf(target) };
      const real = projects.changeForAgent.bind(projects);
      vi.spyOn(projects, "changeForAgent").mockImplementationOnce(async (...args) => {
        const out = await real(...args);
        await spoil(manager, args[1]);
        return out;
      });
      const r = await configure(target, { projects: add(alpha), files, identity }, or);
      expect(r).toMatchObject({ failed: "rest", message: REST_NOT_SAVED });
      expect(r.saved).toEqual({ projects: true, identity: false, files: false });
      expect(await assignedTo(target)).toEqual(["Alpha"]);
      expect(await yamlOf(target)).toBe(before);
      expect((await rowOf(target)).reportsTo).toBe(was);
    },
  );

  test("projects alone: no restart is requested, even for a running agent", async () => {
    running = true;
    const target = await fresh();
    const r = await configure(target, { projects: add(alpha) }, or);
    expect(r.saved).toEqual({ projects: true, identity: false, files: false });
    expect(r.restart).toEqual({ self: false, reports: 0 });
    expect(h.runtimes.requestRestart).not.toHaveBeenCalled();
  });

  test("projects alone, the agent archived during the wait: saved, and nothing failed", async () => {
    const target = await fresh();
    const real = projects.changeForAgent.bind(projects);
    vi.spyOn(projects, "changeForAgent").mockImplementationOnce(async (...args) => {
      const out = await real(...args);
      await h.sql`update agents set archived_at = now() where id = ${args[1]}`;
      return out;
    });
    const r = await configure(target, { projects: add(alpha) }, or);
    expect(r.failed).toBeUndefined();
    expect(r.message).toBeUndefined();
    expect(r.saved).toEqual({ projects: true, identity: false, files: false });
    expect(r.projects?.map((p) => p.name)).toEqual(["Alpha"]);
  });

  test("the changed projects unread: saved all the same, and none are answered", async () => {
    const target = await fresh();
    vi.spyOn(projects, "changeForAgent").mockResolvedValueOnce(undefined);
    const r = await configure(target, { projects: add(alpha) }, or);
    expect(r.saved.projects).toBe(true);
    expect(r.projects).toBeUndefined();
  });

  test("once the projects are saved, a failed read or restart check doesn't fail the answer", async () => {
    running = true;
    const target = await fresh();
    const identity = { color: 4, version: await versionOf(target) };
    const files = await yamlChange(target);
    const check = vi
      .spyOn(ConfigChanges.prototype, "checkRestart")
      .mockRejectedValueOnce(new Error("db down"));
    const real = h.svc.planUpdate.bind(h.svc);
    vi.spyOn(h.svc, "planUpdate").mockImplementation(async (...args) => {
      const plan = await real(...args);
      return {
        ...plan,
        after: async () => {
          throw new Error("bus down");
        },
      };
    });
    const summary = h.svc.summary.bind(h.svc);
    let reads = 0;
    vi.spyOn(h.svc, "summary").mockImplementation(async (...args) => {
      if (++reads > 1) throw new Error("db down");
      return summary(...args);
    });
    const writePlan = h.svc.writePlan.bind(h.svc);
    vi.spyOn(h.svc, "writePlan").mockImplementationOnce(async (plan) => {
      await writePlan(plan);
      // The read back of what was written.
      vi.spyOn(
        cfg as unknown as { identityOf: () => Promise<unknown> },
        "identityOf",
      ).mockRejectedValueOnce(new Error("db down"));
    });
    const r = await configure(target, { projects: add(alpha), files, identity }, or);
    expect(check).toHaveBeenCalled();
    expect(r.saved).toEqual({ projects: true, identity: true, files: true });
    expect(r.failed).toBeUndefined();
    expect(r.identity).toBeUndefined();
    expect(r.agent.handle).toBe(target);
  });
});
