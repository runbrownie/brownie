import { schema } from "@brownie/db";
import type { Actor } from "@brownie/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { agentRecords } from "../principals/principal-store.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { ConfigChanges, dbConfigChangeAgents } from "./config-changes.ts";
import { ConfigResolver } from "./config-resolver.ts";
import { ConfigService } from "./config-service.ts";
import { EventBus } from "./event-bus.ts";
import { EventStore } from "./event-store.ts";
import { AgentRuntimes } from "./runtimes.ts";
import {
  type AgentServiceHarness,
  makeAgentServiceHarness,
} from "./testing/agent-service-harness.ts";
import { ev, FakeDriver } from "./testing/fake-driver.ts";
import { testHarnesses } from "./testing/harnesses.ts";
import {
  hostRun,
  noForward,
  noopTokens,
  okSpec,
  replyAsAgent,
  silentLog,
} from "./testing/runtime-harness.ts";

/**
 * A configure save against real runtimes (a fake driver): the restart a save asks for, as the runtime holds it. The
 * identity half (`AgentService`) and the file half (`ConfigChanges`) both reach the same `AgentRuntimes`.
 */
let h: AgentServiceHarness;
let cfg: ConfigService;
let runtimes: AgentRuntimes;
let driver: FakeDriver;
let credentialId = "";
/** The browser manager's hooks as the runtimes call them (browser spec §4.6). */
const browserCalls: unknown[][] = [];
const browser = {
  reevaluate: async (id: string) => void browserCalls.push(["reevaluate", id]),
  remove: async (id: string, why: string) => void browserCalls.push(["remove", id, why]),
  sleep: async (id: string, why: string) => {
    browserCalls.push(["sleep", id, why]);
    return true;
  },
  cut: (id: string) => void browserCalls.push(["cut", id]),
  restore: (id: string) => void browserCalls.push(["restore", id]),
  settingOn: async (id: string) => void browserCalls.push(["settingOn", id]),
};
const human: Actor = { kind: "human", ref: "k7x2m9qd", handle: "or" };

const rowOf = async (handle: string) => {
  const [r] = await agentRecords(h.db, SYSTEM, eq(schema.principals.handle, handle));
  if (!r) throw new Error(`no agent ${handle}`);
  return r;
};

beforeAll(async () => {
  h = await makeAgentServiceHarness();
  credentialId = await h.addCredential("work");
  await h.writeProfile("tpl", "description: tpl.\nharness: claude\nrunner: this-machine-docker\n");
  await h.profiles.scan();
  const resolver = new ConfigResolver({
    configs: h.configs,
    library: h.library,
    kits: h.kits,
    serverImage: "img:1",
    warmWindowMinutes: () => 60,
  });
  const agents = dbConfigChangeAgents(h.db, resolver, h.configs);
  const store = new EventStore(h.db);
  driver = new FakeDriver();
  runtimes = new AgentRuntimes({
    store,
    bus: new EventBus(),
    harnesses: testHarnesses(driver),
    // Each start runs on the agent's real effective config: `started` is what a later save is compared against.
    prepareStart: async (a) => {
      const effective = await agents.currentEffective(a.id);
      if (!effective) throw new Error(`no effective config for ${a.handle}`);
      return { ...hostRun(a), ...okSpec(a), credentialId, effective };
    },
    tokens: noopTokens,
    log: silentLog,
    forward: noForward,
    configs: { runnerOf: async () => "this-machine-host" },
    browser,
  });
  // The identity half's runtime port, through the same runtimes.
  h.runtimes.get.mockImplementation(((id: string) => runtimes.get(id)) as never);
  h.runtimes.refresh.mockImplementation((id: string) => runtimes.refresh(id));
  h.runtimes.requestRestart.mockImplementation((id: string, o?: unknown) =>
    runtimes.requestRestart(id, o as never),
  );
  const configChanges = new ConfigChanges({
    agents,
    store,
    runtimes,
    bus: { publishAll: () => {}, publishToUser: () => {} },
    log: { error: () => {} },
    resolver,
    kits: h.kits,
    profiles: { scan: async () => {} },
  });
  cfg = new ConfigService({
    db: h.db,
    store: h.configs,
    resolver,
    lock: h.lock,
    kits: h.kits,
    runners: h.runners,
    runtimes,
    configChanges,
    agents: h.svc,
    projects: { changeForAgent: async () => [] },
    log: { error: () => {} },
    sysbox: async () => "unknown" as const,
    defaultImage: "img:1",
  });
  await h.svc.create({ profile: "tpl", handle: "ada", reportsTo: "or", credential: "work" }, human);
});
afterAll(async () => {
  await runtimes.stopAll();
  await h.close();
});

/** Started, its first turn done and a second one open: a restart stays pending until that turn ends. */
async function busy(handle: string) {
  const { id } = await rowOf(handle);
  const row = await new EventStore(h.db).createMessage({
    from: { userId: "u-or" },
    toAgentId: id,
    recipientIds: [id],
    body: "hi",
    urgent: false,
  });
  await runtimes.deliver(row, "human");
  const rt = await runtimes.get(id);
  // The agent answers the human (no end-of-loop reminder is owed), ends its turn, and starts another.
  driver.last.emit(ev.session("sess-1"), ev.turn());
  await rt?.settled();
  await replyAsAgent(new EventStore(h.db), id, undefined, "u-or");
  driver.last.emit(ev.usage(), ev.end(), ev.turn());
  await rt?.settled();
  if (!rt?.hasProcess()) throw new Error("no process");
  return rt;
}

test("a rename and a model change on a running agent: one pending restart, and its changes list the model change", async () => {
  const rt = await busy("ada");
  const { ref } = await rowOf("ada");
  const yaml = await h.doc(h.docAt(ref, "agent.yaml"));
  const spy = vi.spyOn(rt, "requestRestart");
  const r = await cfg.configure(
    ref,
    {
      identity: { handle: "adaline", version: (await cfg.getConfig(ref, SYSTEM)).identity.version },
      files: {
        "agent.yaml": {
          content: `${yaml}model: opus\n`,
          baseHash: (await h.configs.read(ref))["agent.yaml"].hash,
        },
      },
    },
    human,
  );
  expect(r.saved).toEqual({ projects: false, identity: true, files: true });
  expect(r.restart.self).toBe(true);
  await rt.settled();
  // Every request joined the one pending restart: the process is still the first and only one.
  expect(spy).toHaveBeenCalled();
  expect(driver.starts).toHaveLength(1);
  const live = rt.live();
  expect(live.restartPending).toBe(true);
  expect(live.restartChanges.join("\n")).toMatch(/model: .*opus/);
  // The open turn ends: exactly one restart (a hibernate that applies the changes), never a second.
  driver.last.emit(ev.usage(), ev.end());
  await rt.settled();
  expect(rt.live().restartPending).toBe(false);
  expect(driver.starts).toHaveLength(1);
});

test("a rename and a model change on an idle running agent: one restart, and its changes list the model change", async () => {
  await h.svc.create({ profile: "tpl", handle: "bea", reportsTo: "or", credential: "work" }, human);
  const { id, ref } = await rowOf("bea");
  const row = await new EventStore(h.db).createMessage({
    from: { userId: "u-or" },
    toAgentId: id,
    recipientIds: [id],
    body: "hi",
    urgent: false,
  });
  await runtimes.deliver(row, "human");
  const startsBefore = driver.starts.length;
  // Its first turn ends and nothing is open: the process stays up, idle.
  driver.last.emit(...ev.fullTurn("sess-b"));
  const rt = await runtimes.get(id);
  await rt?.settled();
  if (!rt?.hasProcess()) throw new Error("no process");
  const yaml = await h.doc(h.docAt(ref, "agent.yaml"));
  // What the pending restart said it applied, at every status it published.
  const seen: string[][] = [];
  const publish = vi.spyOn(rt, "live");
  const r = await cfg.configure(
    ref,
    {
      identity: { handle: "beatrix", version: (await cfg.getConfig(ref, SYSTEM)).identity.version },
      files: {
        "agent.yaml": {
          content: `${yaml}model: opus\n`,
          baseHash: (await h.configs.read(ref))["agent.yaml"].hash,
        },
      },
    },
    human,
  );
  expect(r.saved).toEqual({ projects: false, identity: true, files: true });
  expect(r.restart.self).toBe(true);
  for (const res of publish.mock.results)
    if (res.type === "return" && res.value.restartPending) seen.push(res.value.restartChanges);
  publish.mockRestore();
  // The restart began at once (idle): its "What changed" carried the model change while it was pending.
  expect(seen.some((c) => /model: .*opus/.test(c.join("\n")))).toBe(true);
  await rt.settled();
  expect(rt.live().restartPending).toBe(false);
  // Exactly one restart: the hibernate that applies the changes, never a second start.
  expect(driver.starts.length).toBe(startsBefore);
});

test("a human's credential change restarts the agent when idle with the change line", async () => {
  await h.addCredential("home");
  await h.svc.create({ profile: "tpl", handle: "cy", reportsTo: "or", credential: "work" }, human);
  const rt = await busy("cy");
  const { id, ref } = await rowOf("cy");
  const startsBefore = driver.starts.length;
  const proc = driver.last;
  const yaml = await h.doc(h.docAt(ref, "agent.yaml"));
  expect(yaml).toMatch(/credential: work/);
  await cfg.configure(
    ref,
    {
      files: {
        "agent.yaml": {
          content: yaml.replace("credential: work", "credential: home"),
          baseHash: (await h.configs.read(ref))["agent.yaml"].hash,
        },
      },
    },
    human,
  );
  await rt.settled();
  // A turn is open: the process isn't restarted until it ends.
  expect(rt.live().restartPending).toBe(true);
  expect(proc.stopped).toBe(false);
  expect(driver.starts.length).toBe(startsBefore);
  proc.emit(ev.end());
  await rt.settled();
  expect(rt.live().restartPending).toBe(false);
  expect(proc.stopped).toBe(true);
  // Woken again, it starts once more on the same session, and its notice names the credential change.
  const row = await new EventStore(h.db).createMessage({
    from: { userId: "u-or" },
    toAgentId: id,
    recipientIds: [id],
    body: "again",
    urgent: false,
  });
  await runtimes.deliver(row, "human");
  await rt.settled();
  expect(driver.starts.length).toBe(startsBefore + 1);
  expect(driver.last.opts.resumeSessionId).toBe("sess-1");
  const events = await new EventStore(h.db).after(id, 0, 1000);
  const lines = events.flatMap((e) => (e.event.type === "config_changed" ? [e.event.changes] : []));
  expect(lines).toEqual([["credential: work → home"]]);
});

test("an agent actor's credential change (an agent actor through the config service) is accepted and restarts the agent when idle", async () => {
  await h.addCredential("away");
  await h.svc.create({ profile: "tpl", handle: "dot", reportsTo: "or", credential: "work" }, human);
  await h.svc.create(
    { profile: "tpl", handle: "boss", reportsTo: "or", credential: "work" },
    human,
  );
  const rt = await busy("dot");
  const { id, ref } = await rowOf("dot");
  const boss = await rowOf("boss");
  const actor: Actor = { kind: "agent", id: boss.id, ref: boss.ref, handle: "boss" };
  const startsBefore = driver.starts.length;
  const proc = driver.last;
  const yaml = await h.doc(h.docAt(ref, "agent.yaml"));
  const r = await cfg.configure(
    ref,
    {
      files: {
        "agent.yaml": {
          content: yaml.replace("credential: work", "credential: away"),
          baseHash: (await h.configs.read(ref))["agent.yaml"].hash,
        },
      },
    },
    actor,
  );
  expect(r.saved).toEqual({ projects: false, identity: false, files: true });
  await rt.settled();
  // A turn is open: the process isn't restarted until it ends.
  expect(rt.live().restartPending).toBe(true);
  expect(proc.stopped).toBe(false);
  expect(driver.starts.length).toBe(startsBefore);
  expect(await h.doc(h.docAt(ref, "agent.yaml"))).toMatch(/credential: away/);
  proc.emit(ev.end());
  await rt.settled();
  expect(rt.live().restartPending).toBe(false);
  expect(proc.stopped).toBe(true);
  // Woken again, it starts once more on the same session, and its notice names the credential change.
  const row = await new EventStore(h.db).createMessage({
    from: { userId: "u-or" },
    toAgentId: id,
    recipientIds: [id],
    body: "again",
    urgent: false,
  });
  await runtimes.deliver(row, "human");
  await rt.settled();
  expect(driver.starts.length).toBe(startsBefore + 1);
  expect(driver.last.opts.resumeSessionId).toBe("sess-1");
  const events = await new EventStore(h.db).after(id, 0, 1000);
  const lines = events.flatMap((e) => (e.event.type === "config_changed" ? [e.event.changes] : []));
  expect(lines).toEqual([["credential: work → away"]]);
});

// ---------- Browser spec §4.6, §9: the setting turned off with no process removes the container at once ----------

/** Saves agent.yaml with `edit` applied, as a human. */
async function saveYaml(handle: string, edit: (yaml: string) => string) {
  const { ref } = await rowOf(handle);
  const yaml = await h.doc(h.docAt(ref, "agent.yaml"));
  await cfg.configure(
    ref,
    {
      files: {
        "agent.yaml": {
          content: edit(yaml),
          baseHash: (await h.configs.read(ref))["agent.yaml"].hash,
        },
      },
    },
    human,
  );
}

/** Waits for the scheduled hooks a save pushed (never awaited by `configure`). */
async function settledHooks(id: string) {
  await new Promise((r) => setTimeout(r, 20));
  await (await runtimes.get(id))?.settled();
  await new Promise((r) => setTimeout(r, 0));
}

test("turning the Browser setting off for an agent that never ran since boot removes its container at once", async () => {
  await h.svc.create({ profile: "tpl", handle: "eve", reportsTo: "or", credential: "work" }, human);
  const { id } = await rowOf("eve");
  await saveYaml("eve", (y) => `${y}browser:\n  enabled: true\n`);
  await settledHooks(id);
  expect(browserCalls.filter((c) => c[1] === id && c[0] === "remove")).toEqual([]);
  // No process, and the runtime never saw the setting on (unknown counts as on).
  expect((await runtimes.get(id))?.hasProcess() ?? false).toBe(false);

  await saveYaml("eve", (y) => y.replace("enabled: true", "enabled: false"));
  await settledHooks(id);
  expect(browserCalls).toContainEqual(["remove", id, "setting_off"]);
});

test("turning the Browser setting on again with no process clears the manager's off", async () => {
  await h.svc.create({ profile: "tpl", handle: "gus", reportsTo: "or", credential: "work" }, human);
  const { id } = await rowOf("gus");
  await saveYaml("gus", (y) => `${y}browser:\n  enabled: true\n`);
  await saveYaml("gus", (y) => y.replace("enabled: true", "enabled: false"));
  await settledHooks(id);
  expect(browserCalls.filter((c) => c[1] === id).map((c) => c[0])).toEqual(["settingOn", "remove"]);
  await saveYaml("gus", (y) => y.replace("enabled: false", "enabled: true"));
  await settledHooks(id);
  expect(browserCalls.filter((c) => c[1] === id).map((c) => c[0])).toEqual([
    "settingOn",
    "remove",
    "settingOn",
  ]);
  expect((await runtimes.get(id))?.statusFrame().browser).toBeUndefined(); // no state port here
});

test("a save that leaves the Browser setting off, or changes something else, removes nothing", async () => {
  await h.svc.create({ profile: "tpl", handle: "fay", reportsTo: "or", credential: "work" }, human);
  const { id } = await rowOf("fay");
  await saveYaml("fay", (y) => `${y}model: opus\n`);
  await saveYaml("fay", (y) => `${y}browser:\n  enabled: false\n`);
  await settledHooks(id);
  expect(browserCalls.filter((c) => c[1] === id && c[0] === "remove")).toEqual([]);
});
