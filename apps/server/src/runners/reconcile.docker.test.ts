import { randomUUID } from "node:crypto";
import { schema } from "@brownie/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { insertAgent } from "../agents/testing/rows.ts";
import { LABEL_BROWSER_OF } from "../browser/spec.ts";
import { principalById } from "../principals/principal-store.ts";
import type { ContainerCreateOptions } from "../runtime/docker/client.ts";
import {
  FakeDockerClient,
  TEST_SERVER_ID,
  testAgentLabels,
  testImageLabels,
  testServerId,
} from "../runtime/docker/testing/fake-docker.ts";
import { WorkspaceHosts } from "../runtime/workspace-host.ts";
import { createTestDb } from "../test/helpers.ts";
import { principalSql, testRef } from "../test/principals.ts";
import { ContainerManager } from "./isolation/docker/agent-container.ts";
import {
  LABEL_RUNNER,
  LABEL_SERVER,
  LABEL_WORKLOAD_OF,
  workloadNames,
} from "./isolation/docker/container-spec.ts";
import { dbWorkloadSubnets, ensureWorkloadNetwork } from "./isolation/docker/networks.ts";
import { DockerIsolation } from "./isolation/docker.ts";
import { reconcileRunner } from "./reconcile.ts";
import { upsertThisMachineRunners } from "./runners-service.ts";
import { FakeConnection } from "./testing/fake-runner.ts";
import type { Runner } from "./types.ts";

// Runners spec §6.5 with the real Docker isolation over the fake daemon: a removal that stopped half-way (the agent
// container gone, its sidecar, volumes or share folder left) is listed and removed again by the next reconcile.

let t: Awaited<ReturnType<typeof createTestDb>>;
let runnerIds: Record<string, string>;
beforeAll(async () => {
  t = await createTestDb();
  await t.sql.unsafe(principalSql("u1", "human", "or"));
  await t.sql`insert into users (id, name, email) values ('u1', 'Or', 'or@x.io')`;
  await upsertThisMachineRunners(t.db);
  runnerIds = Object.fromEntries(
    (await t.db.select().from(schema.runners)).map((r) => [r.name, r.id]),
  );
});
afterAll(() => t.close());

const log = { debug() {}, info() {}, warn() {}, error() {} };
const MOUNT_IMAGE = "mindmount:test";
const OTHER_SERVER = "def45600-0000-4000-8000-000000000002";

let docker: FakeDockerClient;
let runner: Runner;
const subnets = () =>
  dbWorkloadSubnets({
    db: t.db,
    runnerId: async () => runnerIds["this-machine-docker"] as string,
    pool: "10.213.0.0/16",
  });
beforeEach(() => {
  docker = new FakeDockerClient();
  docker.images.set(MOUNT_IMAGE, { id: "sha256:mm", labels: {} });
  const connection = new FakeConnection({ docker });
  const containers = new ContainerManager({
    docker,
    log,
    serverId: testServerId,
    imageLabels: testImageLabels,
  });
  runner = {
    id: runnerIds["this-machine-docker"] as string,
    name: "This machine (Docker)",
    connection,
    isolation: new DockerIsolation({
      runnerId: async () => runnerIds["this-machine-docker"] as string,
      connection,
      containers,
      hosts: new WorkspaceHosts(),
      refOf: async (id) => (await principalById(t.db, id))?.ref,
      subnets: subnets(),
      transport: { commOf: () => "claude", binOf: () => "claude" },
      log,
      drive: {
        tokens: { workload: () => "token" },
        generationOf: async () => 0,
        mountImage: MOUNT_IMAGE,
      },
      relay: {
        image: "relay:test",
        drivePort: 7070,
        agentPort: () => 3001,
        ends: () => ({
          driveSocket: "/nonexistent/drive.sock",
          agentSocket: "/nonexistent/agent.sock",
          serverUid: 1000,
          serverGid: 1000,
        }),
      },
    }),
  };
});

const run = () => reconcileRunner({ runner, db: t.db, serverId: TEST_SERVER_ID, log });

/** An agent row; `on` is its runner of record (this Docker runner by default, null for none yet). */
async function agent(o: { terminated?: boolean; on?: string | null } = {}): Promise<string> {
  const id = randomUUID();
  await insertAgent(t.sql, {
    id,
    handle: `a-${id.slice(0, 8)}`,
    ...(o.terminated ? { terminatedAt: new Date() } : {}),
  });
  if (o.on !== null)
    await t.db
      .update(schema.agents)
      .set({ workloadRunnerId: o.on ?? runner.id })
      .where(eq(schema.agents.id, id));
  return id;
}

const namesOf = (id: string, sid6 = "abc123") => workloadNames({ sid6, ref: testRef(id) });

/** What a removal that stopped after the agent container left behind: the sidecar and the home and downloads. */
function leftovers(id: string, o: { server?: string; sidecar?: boolean; running?: boolean } = {}) {
  const server = o.server ?? TEST_SERVER_ID;
  const names = namesOf(id, server.slice(0, 6));
  const labels = { [LABEL_SERVER]: server, [LABEL_WORKLOAD_OF]: id };
  docker.volumes.set(names.home, labels);
  docker.volumes.set(names.downloads, labels);
  if (o.sidecar !== false)
    docker.containers.set(names.mount, {
      id: `sidecar-${id}`,
      name: names.mount,
      running: o.running ?? true,
      labels,
      opts: {},
    });
  return names;
}

/** The refs the share cleanup helper ran for. */
const cleanedShares = () =>
  docker.calls
    .filter((c) => c.op === "runToExit")
    .map((c) => (c.args[0] as ContainerCreateOptions).Cmd?.[0]);

test("a terminated agent's sidecar, volumes and share folder left by a removal are removed", async () => {
  const withSidecar = await agent({ terminated: true });
  const volumesOnly = await agent({ terminated: true });
  const a = leftovers(withSidecar, { running: false });
  const b = leftovers(volumesOnly, { sidecar: false });
  const listed = await runner.isolation.list();
  expect(listed.map((w) => w.ownerId).sort()).toEqual([withSidecar, volumesOnly].sort());
  expect(listed.every((w) => w.listedId === undefined && !w.running)).toBe(true);

  expect(await run()).toMatchObject({ listed: true, removed: 2, removalFailed: [] });
  expect(docker.containers.has(a.mount)).toBe(false);
  expect(docker.volumes.size).toBe(0);
  // The share folder has no label: the volumes anchor it, so the cleanup runs for both.
  expect(cleanedShares().sort()).toEqual([testRef(withSidecar), testRef(volumesOnly)].sort());
  expect(b.share).toBe(`/var/lib/docker/brownie-share/abc123/${testRef(volumesOnly)}`);
  expect(await runner.isolation.list()).toEqual([]);
});

test("a moved-away owner's leftovers on its old runner are removed", async () => {
  const moved = await agent({ on: runnerIds["this-machine-host"] as string });
  const names = leftovers(moved, { running: false });
  expect(await run()).toMatchObject({ removed: 1 });
  expect(docker.containers.has(names.mount)).toBe(false);
  expect(docker.volumes.has(names.home)).toBe(false);
  expect(cleanedShares()).toEqual([testRef(moved)]);
});

test("a live agent's stopped sidecar and volumes on its own runner, or on no runner yet, are never touched", async () => {
  const mine = await agent();
  const unrecorded = await agent({ on: null });
  const a = leftovers(mine, { running: false });
  const b = leftovers(unrecorded, { running: false });
  expect(await run()).toMatchObject({ listed: true, removed: 0, stopped: 0 });
  expect(docker.ops()).not.toContain("remove");
  expect(docker.ops()).not.toContain("stop");
  expect(docker.ops()).not.toContain("volumeRemove");
  expect(docker.ops()).not.toContain("runToExit");
  for (const n of [a, b]) {
    expect(docker.containers.has(n.mount)).toBe(true);
    expect(docker.volumes.has(n.home)).toBe(true);
  }
});

test("a listing that fails part-way removes nothing", async () => {
  const gone = await agent({ terminated: true });
  const names = leftovers(gone);
  docker.listVolumesByLabel = async () => {
    throw new Error("connect ECONNREFUSED");
  };
  expect(await run()).toMatchObject({ listed: false, removed: 0 });
  expect(docker.containers.has(names.mount)).toBe(true);
  expect(docker.ops()).not.toContain("remove");
  expect(docker.ops()).not.toContain("volumeRemove");
});

test("another server's labelled volumes and sidecars, and a browser profile, are left alone", async () => {
  const gone = await agent({ terminated: true });
  const theirs = leftovers(gone, { server: OTHER_SERVER });
  // The browser profile is the browser reconcile's (it deletes a terminated agent's), never the runner's.
  docker.volumes.set("brownie-abc123-browser-x", {
    [LABEL_SERVER]: TEST_SERVER_ID,
    [LABEL_RUNNER]: runner.id,
    [LABEL_WORKLOAD_OF]: gone,
    [LABEL_BROWSER_OF]: gone,
  });
  expect(await runner.isolation.list()).toEqual([]);
  expect(await run()).toMatchObject({ listed: true, removed: 0 });
  expect(docker.containers.has(theirs.mount)).toBe(true);
  expect(docker.volumes.has(theirs.home)).toBe(true);
  expect(docker.volumes.has("brownie-abc123-browser-x")).toBe(true);
});

test("a running browser carrying this server's label is never listed as a workload's sidecar", async () => {
  const gone = await agent({ terminated: true });
  const names = namesOf(gone);
  // Even with the owner's label on it (the manager never puts it there), a browser is the browser reconcile's.
  docker.containers.set(names.browser, {
    id: `browser-${gone}`,
    name: names.browser,
    running: true,
    labels: {
      [LABEL_SERVER]: TEST_SERVER_ID,
      [LABEL_RUNNER]: runner.id,
      [LABEL_WORKLOAD_OF]: gone,
      [LABEL_BROWSER_OF]: gone,
    },
    opts: {},
  });
  expect(await runner.isolation.list()).toEqual([]);
  expect(await run()).toMatchObject({ listed: true, stopped: 0, removed: 0 });
  expect(docker.containers.get(names.browser)?.running).toBe(true);
});

test("a leftover removal that fails is retried by the next reconcile", async () => {
  const gone = await agent({ terminated: true });
  const names = leftovers(gone);
  docker.helperRun = () => ({ code: 1 });
  expect(await run()).toMatchObject({ removed: 0, removalFailed: [gone] });
  // The volumes go last, so the failed cleanup leaves what the next listing finds.
  expect(docker.volumes.has(names.home)).toBe(true);

  docker.helperRun = undefined;
  expect(await run()).toMatchObject({ removed: 1, removalFailed: [] });
  expect(docker.volumes.size).toBe(0);
  expect(cleanedShares()).toEqual([testRef(gone), testRef(gone)]);
});

test("a leftover running sidecar of a removed owner is stopped and removed", async () => {
  const gone = await agent({ terminated: true });
  const live = await agent();
  const a = leftovers(gone);
  const b = leftovers(live);
  const listed = await runner.isolation.list();
  expect(listed.find((w) => w.ownerId === gone)).toMatchObject({ running: true });
  expect(listed.find((w) => w.ownerId === live)).toMatchObject({ running: true });

  // The terminated owner's pieces are removed (the sidecar stopped first); the live owner's sidecar is stopped only.
  expect(await run()).toMatchObject({ removed: 1, stopped: 1, stoppedOwners: [live] });
  expect(docker.containers.has(a.mount)).toBe(false);
  expect(docker.volumes.has(a.home)).toBe(false);
  expect(docker.containers.get(b.mount)?.running).toBe(false);
  expect(docker.volumes.has(b.home)).toBe(true);
  const stops = docker.calls.filter((c) => c.op === "stop").map((c) => c.args[0]);
  expect(stops.sort()).toEqual([`sidecar-${gone}`, `sidecar-${live}`].sort());
  expect((await runner.isolation.list()).find((w) => w.ownerId === live)?.running).toBe(false);
});

/** An agent container on its own network and /28, as a start leaves it; `running` false: stopped under us (a crash). */
async function onItsNetwork(id: string, running: boolean) {
  const names = namesOf(id);
  await ensureWorkloadNetwork(docker, subnets(), {
    ownerId: id,
    sid6: "abc123",
    ref: testRef(id),
    name: names.network,
    labels: {},
  });
  const c = await docker.create({
    name: names.container,
    Labels: testAgentLabels(id),
    HostConfig: { NetworkMode: names.network },
  });
  if (running) await docker.start(c);
  return names;
}

const heldBy = async (id: string) =>
  (await t.db.select().from(schema.workloadSubnets)).filter((r) => r.ownerId === id);

test("a workload stopped under us (a crash, a reboot) gives its network and /28 back; a live one keeps them", async () => {
  const crashed = await agent();
  const live = await agent();
  const a = await onItsNetwork(crashed, false);
  const b = await onItsNetwork(live, false);
  expect(await heldBy(crashed)).toHaveLength(1);

  const r = await reconcileRunner({
    runner,
    db: t.db,
    serverId: TEST_SERVER_ID,
    log,
    live: (id) => id === live,
  });
  expect(r).toMatchObject({ listed: true, stopped: 0, removed: 0 });
  expect(await heldBy(crashed)).toEqual([]);
  expect(docker.networks.has(a.network)).toBe(false);
  // The container is kept, off the removed network: its next start connects it to the network made again.
  expect(docker.containers.get(a.container)).toMatchObject({ running: false, networks: {} });
  expect(await heldBy(live)).toHaveLength(1);
  expect(docker.networks.has(b.network)).toBe(true);
  for (const id of [crashed, live])
    await t.db.delete(schema.workloadSubnets).where(eq(schema.workloadSubnets.ownerId, id));
});

test("a running leftover the reconcile stops gives its network and /28 back too", async () => {
  const id = await agent();
  const names = await onItsNetwork(id, true);
  expect(await run()).toMatchObject({ stopped: 1, stoppedOwners: [id] });
  expect(docker.containers.get(names.container)?.running).toBe(false);
  expect(docker.networks.has(names.network)).toBe(false);
  expect(await heldBy(id)).toEqual([]);
});

/** The owner's browser container on its network, mounting its home (as the browser manager makes it). */
async function browserOnItsNetwork(id: string, running: boolean) {
  const names = namesOf(id);
  const c = await docker.create({
    name: names.browser,
    Labels: { [LABEL_SERVER]: TEST_SERVER_ID, [LABEL_RUNNER]: runner.id, [LABEL_BROWSER_OF]: id },
    HostConfig: {
      NetworkMode: names.network,
      Mounts: [{ Type: "volume", Source: names.home, Target: "/home/agent", ReadOnly: true }],
    },
  });
  if (running) await docker.start(c);
  return c;
}

test("reconcile frees a network neither the agent nor its browser runs on", async () => {
  const idle = await agent();
  const browsing = await agent();
  const a = await onItsNetwork(idle, false);
  const aBrowser = await browserOnItsNetwork(idle, false);
  const b = await onItsNetwork(browsing, false);
  await browserOnItsNetwork(browsing, true);

  expect(await run()).toMatchObject({ listed: true, stopped: 0, removed: 0 });

  // Neither runs: the network and its /28 go, and both containers are kept off it for their next starts.
  expect(docker.networks.has(a.network)).toBe(false);
  expect(await heldBy(idle)).toEqual([]);
  expect(docker.containers.get(a.container)?.networks).toEqual({});
  expect(docker.containers.get(a.browser)?.id).toBe(aBrowser);
  expect(docker.containers.get(a.browser)?.networks).toEqual({});
  // A browser kept awake while its agent is stopped holds the network: nothing of it is taken away.
  expect(docker.networks.has(b.network)).toBe(true);
  expect(docker.calls.filter((c) => c.args.includes(b.network)).map((c) => c.op)).not.toContain(
    "networkDisconnect",
  );
  expect(docker.calls.filter((c) => c.args.includes(b.network)).map((c) => c.op)).not.toContain(
    "networkRemove",
  );
  expect(await heldBy(browsing)).toHaveLength(1);
  expect(docker.containers.get(b.browser)?.networks?.[b.network]).toBeDefined();
  await t.db.delete(schema.workloadSubnets).where(eq(schema.workloadSubnets.ownerId, browsing));
});
