import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { chiefOfStaffId } from "../chief-of-staff/chief-of-staff-service.ts";
import { AclSync } from "../drive/acl-sync.ts";
import { agentFolder, EVERYONE } from "../drive/layout.ts";
import { createFakeDrive } from "../drive/testing/fake-drive.ts";
import { RunnerRegistry } from "../runners/registry.ts";
import { createFakeRunner, type FakeRunner } from "../runners/testing/fake-runner.ts";
import { thisMachineTestRunners } from "../runners/testing/this-machine.ts";
import type { SysboxPort } from "../runtime/docker/sysbox.ts";
import { seedTestUser, testRef } from "../test/principals.ts";
import type { Effective } from "./config-resolver.ts";
import { AgentStartError } from "./errors.ts";
import { EventBus } from "./event-bus.ts";
import { notices, parseConfigNotice } from "./notices.ts";
import { AgentRuntimes } from "./runtimes.ts";
import type { PrepareStart } from "./start.ts";
import { ev, FakeDriver } from "./testing/fake-driver.ts";
import { testHarnesses } from "./testing/harnesses.ts";
import { insertAgent } from "./testing/rows.ts";
import {
  dockerSpec,
  hostRun,
  noForward,
  noopTokens,
  okSpec,
  RuntimeHarness,
  replyAsAgent,
  silentLog,
  testEffective,
} from "./testing/runtime-harness.ts";

/** I2 §6.2, §7.3: what `AgentRuntimes` adds for the config flow (started, the notice, nextImage), over a test DB. */
const h = new RuntimeHarness();
beforeAll(() => h.setup());
afterAll(() => h.close());
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

let n = 0;
/** The agents whose agent.yaml names `runner: this-machine-docker` (the runner of record); every other is on Host. */
const dockerIds = new Set<string>();
/** The agents whose agent.yaml names `runner: gpu-box` (an SSH Docker runner's stand-in). */
const gpuIds = new Set<string>();
/** The agents whose runner of record is unknown at load (agent.yaml broken then). */
const unknownIds = new Set<string>();
const runnerOfId = (id: string) =>
  gpuIds.has(id) ? "gpu-box" : dockerIds.has(id) ? "this-machine-docker" : "this-machine-host";
/** The agents whose agent.yaml has `docker.enabled: true` (the Docker inside setting). */
const dockerOnIds = new Set<string>();
async function agent(o: { docker?: boolean; gpu?: boolean } = {}) {
  n += 1;
  const id = `rc${n}`;
  await insertAgent(h.t.sql, { id, handle: `rc-${n}` });
  if (o.docker || o.gpu) dockerIds.add(id);
  if (o.gpu) gpuIds.add(id);
  return id;
}

/** A Docker runner's image pull, recorded in `into` (the fakes leave `ensureImage` absent). */
const pullsInto = (runner: FakeRunner, into: string[]) =>
  Object.assign(runner.isolation, {
    ensureImage: async (ref: string) => {
      into.push(ref);
    },
  });

/** A world: runtimes over a fake driver; every start's `extra` is recorded, and each agent starts with its own config. */
function world(
  o: {
    /** The image each Docker agent's config resolves to at load; a throw is a config invalid at load. */
    imageAtLoad?: (agentId: string) => string;
    /** The host's Sysbox port, as the runtimes get it (T-11 ruling §3). */
    sysbox?: SysboxPort;
    /** This machine's Docker runner has no `ensureImage` (it can't pull). */
    noPull?: true;
    /** The drive's lists, as the app wires them. */
    acl?: AclSync;
  } = {},
) {
  const driver = new FakeDriver();
  const effectives = new Map<string, Effective>();
  const pulled: string[] = [];
  const gpuPulled: string[] = [];
  const thisMachine = thisMachineTestRunners();
  const gpu = createFakeRunner({ isolation: "docker", name: "gpu-box" });
  if (!o.noPull) pullsInto(thisMachine.fakes.docker, pulled);
  pullsInto(gpu, gpuPulled);
  const runners = Object.assign(
    RunnerRegistry.fixed([...thisMachine.all().map((runner) => ({ runner })), { runner: gpu }]),
    { fakes: thisMachine.fakes },
  );
  const prepareStart: PrepareStart = async (a) => {
    if (dockerIds.has(a.id)) {
      let image = "img:default";
      try {
        if (o.imageAtLoad) image = o.imageAtLoad(a.id);
      } catch {
        throw new AgentStartError(
          `The configuration of @${a.handle} is invalid. Fix it in Configure.`,
          "config",
        );
      }
      const effective = testEffective({ runner: runnerOfId(a.id), image });
      effectives.set(a.id, effective);
      const runner = gpuIds.has(a.id) ? gpu : runners.fakes.docker;
      return { ...dockerSpec(a, image), runner, effective };
    }
    const spec = { ...hostRun(a), ...okSpec(a, { model: `model-of-${a.id}` }) };
    effectives.set(a.id, spec.effective);
    return spec;
  };
  const runtimes = new AgentRuntimes({
    store: h.store,
    bus: new EventBus(),
    harnesses: testHarnesses(driver),
    prepareStart,
    tokens: noopTokens,
    log: silentLog,
    forward: noForward,
    runners,
    configs: {
      runnerOf: async (ref) => {
        for (const id of unknownIds) if (testRef(id) === ref) return undefined;
        for (const id of [...gpuIds, ...dockerIds]) if (testRef(id) === ref) return runnerOfId(id);
        return "this-machine-host";
      },
      dockerOf: async (ref) => ({
        enabled: [...dockerOnIds].some((id) => testRef(id) === ref),
      }),
    },
    ...(o.sysbox ? { sysbox: o.sysbox } : {}),
    ...(o.acl ? { acl: o.acl } : {}),
    images: {
      resolver: {
        effective: async (a) => {
          if (!o.imageAtLoad) return testEffective({ runner: runnerOfId(a.id) });
          try {
            return testEffective({ runner: runnerOfId(a.id), image: o.imageAtLoad(a.id) });
          } catch {
            throw new AgentStartError(
              `The configuration of @${a.handle} is invalid. Fix it in Configure.`,
              "config",
            );
          }
        },
      },
    },
  });
  closers.push(() => runtimes.stopAll());
  const send = async (agentId: string, body: string) => {
    const row = await h.store.createMessage({
      from: { userId: "u1" },
      toAgentId: agentId,
      recipientIds: [agentId],
      body,
      urgent: false,
    });
    return runtimes.deliver(row, "human");
  };
  return { driver, runtimes, effectives, pulled, gpuPulled, send };
}

const configRows = (agentId: string) =>
  h.t.sql<{ body: string; state: string }[]>`
    select body, state from messages
    where to_id = ${agentId} and kind = 'system' and notice = 'config_changed'`;

test.each([
  ["a Host agent with the setting on", "this-machine-host", true, undefined, "ignored"],
  ["a Host agent with the setting off", "this-machine-host", false, undefined, "off"],
  ["a Docker agent with the setting off", "this-machine-docker", false, "present", "off"],
  ["a Docker agent, setting on, Sysbox present", "this-machine-docker", true, "present", "on"],
  ["a Docker agent, setting on, Sysbox absent", "this-machine-docker", true, "absent", "no_sysbox"],
  ["a Docker agent, setting on, Sysbox unknown", "this-machine-docker", true, "unknown", "unknown"],
  [
    "a Docker agent, setting on, no Sysbox reading yet",
    "this-machine-docker",
    true,
    undefined,
    null,
  ],
] as const)(
  "an unloaded summary reads Docker inside for %s as %s, from the setting and the peeked reading",
  async (_name, runner, on, reading, state) => {
    const w = world({
      sysbox: {
        peek: () => reading,
        peekedAt: () => undefined,
        refresh: async () => reading ?? "unknown",
      },
    });
    const id = await agent({ docker: runner === "this-machine-docker" });
    if (on) dockerOnIds.add(id);
    const summary = await w.runtimes.liveFields(id, {
      ref: testRef(id),
      status: "hibernated",
      runner,
    });

    expect(summary.dockerInside).toBe(state);
    expect(await w.runtimes.get(id)).toBeUndefined();
  },
);

test("an unloaded agent gets the notice through the store, merged, and is never loaded for it", async () => {
  const w = world();
  const id = await agent();
  await w.runtimes.recordConfigNotice(id, ["model: sonnet → opus"]);
  await w.runtimes.recordConfigNotice(id, ["added skill release"]);
  await w.runtimes.recordConfigNotice(id, []); // nothing to record
  expect(await w.runtimes.get(id)).toBeUndefined();
  const rows = await configRows(id);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.state).toBe("pending");
  expect(parseConfigNotice(rows[0]?.body ?? "")).toEqual([
    "added skill release",
    "model: sonnet → opus",
  ]);
  // A later load queues it; the next start delivers it ahead of the message.
  await w.send(id, "hi");
  expect(w.driver.last.sent[0]?.map((m) => m.body)).toEqual([rows[0]?.body, "hi"]);
});

test("a loaded agent gets the notice through its runtime, merged in its queue", async () => {
  const w = world();
  const id = await agent();
  const rt = await w.runtimes.load(id);
  await w.runtimes.recordConfigNotice(id, ["model: sonnet → opus"]);
  await w.runtimes.recordConfigNotice(id, ["added skill release"]);
  expect(rt?.queueItems().map((i) => i.body)).toEqual([
    notices.configChanged(["added skill release", "model: sonnet → opus"]),
  ]);
  expect(await configRows(id)).toHaveLength(1);
});

test("a loaded agent's flips that cancel out leave its queue and the store without the notice", async () => {
  const w = world();
  const id = await agent();
  const rt = await w.runtimes.load(id);
  await w.runtimes.recordConfigNotice(id, ["docker inside: off → on"]);
  await w.runtimes.recordConfigNotice(id, ["docker inside: on → off"]);
  expect(rt?.queueItems()).toEqual([]);
  expect(await configRows(id)).toEqual([]);
  // The next start sends only the message.
  await w.send(id, "hi");
  expect(w.driver.last.sent[0]?.map((m) => m.body)).toEqual(["hi"]);
});

test("a runtime whose load began during the store write adopts the row", async () => {
  const w = world();
  const id = await agent();
  // The write lands after the runtime's init read its queue: the init sees nothing, the adoption queues the row.
  const real = h.store.createNotice.bind(h.store);
  const spy = vi.spyOn(h.store, "createNotice").mockImplementationOnce(async (...args) => {
    await w.runtimes.load(id);
    return real(...args);
  });
  try {
    await w.runtimes.recordConfigNotice(id, ["model: sonnet → opus"]);
  } finally {
    spy.mockRestore();
  }
  const rt = await w.runtimes.get(id);
  expect(rt?.queueItems().map((i) => i.kind)).toEqual(["notice"]);
});

test("restartChanges: the runtime's while pending; empty for an agent with no runtime", async () => {
  const w = world();
  const id = await agent();
  expect(
    (await w.runtimes.liveFields(id, { ref: id, status: "hibernated" })).restartChanges,
  ).toEqual([]);
  await w.send(id, "hi");
  const rt = await w.runtimes.get(id);
  // The agent answers the human (no end-of-loop reminder is owed), ends its turn, and starts another.
  w.driver.last.emit(ev.session("sess-1"), ev.turn());
  await rt?.settled();
  await replyAsAgent(h.store, id);
  w.driver.last.emit(ev.usage(), ev.end(), ev.turn());
  await rt?.settled();
  await w.runtimes.requestRestart(id, { changes: ["model: sonnet → opus"] });
  expect((await w.runtimes.liveFields(id, { ref: id, status: "running" })).restartChanges).toEqual([
    "model: sonnet → opus",
  ]);
  w.driver.last.emit(ev.usage(), ev.end());
  await rt?.settled();
  expect(
    (await w.runtimes.liveFields(id, { ref: id, status: "hibernated" })).restartChanges,
  ).toEqual([]);
});

test("refOf reads nextImage: set at load, refreshed by setNextImage, undefined for a config invalid at load", async () => {
  let broken = "";
  const w = world({
    imageAtLoad: (id) => {
      if (id === broken) throw new Error("invalid");
      return `img:${id}`;
    },
  });
  const good = await agent({ docker: true });
  broken = await agent({ docker: true });
  const local = await agent();
  // Never loaded: nothing to keep.
  w.runtimes.setNextImage(good, "img:ignored", "this-machine-docker");
  const rtGood = await w.runtimes.load(good);
  const rtBroken = await w.runtimes.load(broken);
  const rtLocal = await w.runtimes.load(local);
  expect(rtGood?.nextImage).toBe(`img:${good}`);
  expect(rtBroken?.nextImage).toBeUndefined();
  expect(rtLocal?.nextImage).toBeUndefined();
  // The Supervisor checks and pulls nextImage before the grant.
  await w.send(good, "hi");
  await vi.waitFor(() => expect(w.driver.starts).toHaveLength(1));
  expect(w.pulled).toEqual([`img:${good}`]);
  // A config change refreshes it for the next start.
  w.runtimes.setNextImage(good, "img:next", "this-machine-docker");
  expect(rtGood?.nextImage).toBe("img:next");
  expect(w.runtimes.imageRef({ runner: "this-machine-docker", image: "img:x" })).toBe("img:x");
  expect(w.runtimes.imageRef({ runner: "this-machine-host", image: "img:x" })).toBeUndefined();
  // Invalid at load: no image to check, so nothing is pulled and the start itself fails closed.
  await w.send(broken, "hi").catch(() => {});
  await rtBroken?.settled();
  expect(w.pulled).toEqual([`img:${good}`]);
});

test("refOf follows a runner that was unknown at load once a Docker config sets nextImage", async () => {
  const w = world();
  const id = await agent({ docker: true });
  unknownIds.add(id);
  const rt = await w.runtimes.load(id);
  expect(rt?.capabilities()).toBeUndefined();
  expect(rt?.nextImage).toBeUndefined();
  w.runtimes.setNextImage(id, "img:fixed", "this-machine-docker");
  // The Supervisor's check-and-pull must see it, or ensureContainer fails with ImageMissingError on every wake.
  await w.send(id, "hi");
  await vi.waitFor(() => expect(w.pulled).toEqual(["img:fixed"]));
});

test("an agent's image is pulled on its own runner, not on this machine's Docker", async () => {
  const w = world({ imageAtLoad: () => "img:gpu" });
  const id = await agent({ gpu: true });
  const rt = await w.runtimes.load(id);
  await w.send(id, "hi");
  await vi.waitFor(() => expect(w.driver.starts).toHaveLength(1));
  expect(w.gpuPulled).toEqual(["img:gpu"]);
  expect(w.pulled).toEqual([]);
  // A config change that moves it to this machine pulls there for the next start.
  w.runtimes.setNextImage(id, "img:here", "this-machine-docker");
  expect([rt?.nextImage, rt?.nextImageRunner]).toEqual(["img:here", "this-machine-docker"]);
});

test("a runner with no image pull lets the start go ahead without one", async () => {
  const w = world({ noPull: true });
  const id = await agent({ docker: true });
  await w.runtimes.load(id);
  await w.send(id, "hi");
  await vi.waitFor(() => expect(w.driver.starts).toHaveLength(1));
  expect(w.pulled).toEqual([]);
});

test("a stale owner-disabled hook never overrides the owner's real state (enable and disable racing)", async () => {
  const w = world();
  const id = await agent();
  await h.t.sql`update agents set chief_of_staff = true where id = ${id}`;
  const [owner] = await h.t.sql<
    { reports_to: string }[]
  >`select reports_to from agents where id = ${id}`;
  const ownerId = owner?.reports_to ?? "";
  // The owner was disabled, then enabled; the disable's hook runs last and still says "disabled".
  await h.t.sql`update users set disabled_at = now() where id = ${ownerId}`;
  await h.t.sql`update users set disabled_at = null where id = ${ownerId}`;
  await w.runtimes.ownerDisabledChanged(ownerId, true);
  await w.send(id, "hi");
  expect(w.driver.starts).toHaveLength(1);
  await (await w.runtimes.get(id))?.stop();
  // Then disabled for real; the enable's hook runs last and still says "enabled".
  await h.t.sql`update users set disabled_at = now() where id = ${ownerId}`;
  await w.runtimes.ownerDisabledChanged(ownerId, false);
  await w.send(id, "again");
  expect(w.driver.starts).toHaveLength(1);
  await h.t.sql`update users set disabled_at = null where id = ${ownerId}`;
});

/** A person with a Chief of Staff on a drive whose lists are written, and the runtimes over both. */
async function ownerWithDrive() {
  const { id: owner } = await seedTestUser(h.t.db, `own-${randomUUID().slice(0, 8)}`);
  const chief = chiefOfStaffId(owner);
  await insertAgent(h.t.sql, { id: chief, handle: `c-${chief.slice(0, 8)}`, reportsTo: owner });
  await h.t.sql`update agents set chief_of_staff = true where id = ${chief}`;
  await h.t.sql`update team_settings set everyone_folder_id = null`;
  const drive = createFakeDrive();
  const acl = new AclSync({ db: h.t.db, drive, log: { warn: () => {}, error: () => {} } });
  closers.push(async () => acl.stop());
  await acl.syncAll();
  const { runtimes } = world({ acl });
  const setDisabled = async (disabled: boolean) => {
    await h.t
      .sql`update users set disabled_at = ${disabled ? new Date().toISOString() : null} where id = ${owner}`;
    await runtimes.ownerDisabledChanged(owner, disabled);
  };
  /** Whether the Chief of Staff is on Everyone's list and on its own folder's. */
  const access = () =>
    [EVERYONE, agentFolder(testRef(chief))].map((at) =>
      (drive.acl(at) ?? []).some((e) => e.principal.startsWith(`user:${chief}.`)),
    );
  expect(access()).toEqual([true, true]);
  return { chief, drive, acl, runtimes, setDisabled, access };
}

test("disabling answers while the drive hangs, and the lists are written once it answers", async () => {
  const { drive, acl, setDisabled, access } = await ownerWithDrive();
  const release = drive.holdAll();

  await setDisabled(true);

  await vi.waitFor(() => expect(drive.waiting("stat") + drive.waiting("setAcl")).toBe(1));
  expect(access()).toEqual([true, true]);
  release();
  await acl.attempt([]);
  expect(access()).toEqual([false, false]);
});

test("the lists are written while the Chief of Staff still stops", async () => {
  const { chief, runtimes, setDisabled, access } = await ownerWithDrive();
  const rt = await runtimes.load(chief);
  let stopped = () => {};
  const stop = vi.spyOn(rt as NonNullable<typeof rt>, "stop").mockReturnValue(
    new Promise<void>((resolve) => {
      stopped = resolve;
    }),
  );

  const disabling = setDisabled(true);

  try {
    await vi.waitFor(() => expect(access()).toEqual([false, false]));
  } finally {
    stopped();
    await disabling;
    stop.mockRestore();
  }
});

test("an enable right after a disable ends with access", async () => {
  const { drive, acl, setDisabled, access } = await ownerWithDrive();
  // The disable's first list is on its way, without the agent, when the owner is enabled.
  const release = drive.hold("setAcl");
  await setDisabled(true);
  await vi.waitFor(() => expect(drive.waiting("setAcl")).toBe(1));

  await setDisabled(false);
  release();
  await acl.attempt([]);

  expect(access()).toEqual([true, true]);
});

test("a disable takes the access away though its Chief of Staff can't be looked up", async () => {
  const { acl, setDisabled, access } = await ownerWithDrive();
  const lookup = vi.spyOn(h.store, "chiefIdsOf").mockRejectedValueOnce(new Error("no database"));

  await setDisabled(true).finally(() => lookup.mockRestore());
  await acl.attempt([]);

  expect(access()).toEqual([false, false]);
});
