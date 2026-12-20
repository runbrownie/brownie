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
  testImageLabels,
  testServerId,
} from "../runtime/docker/testing/fake-docker.ts";
import { WorkspaceHosts } from "../runtime/workspace-host.ts";
import { createTestDb } from "../test/helpers.ts";
import { principalSql, testRef } from "../test/principals.ts";
import { ContainerManager } from "./isolation/docker/agent-container.ts";
import {
  LABEL_SERVER,
  LABEL_WORKLOAD_OF,
  workloadNames,
} from "./isolation/docker/container-spec.ts";
import { dbWorkloadSubnets } from "./isolation/docker/networks.ts";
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
      connection,
      containers,
      hosts: new WorkspaceHosts(),
      refOf: async (id) => (await principalById(t.db, id))?.ref,
      subnets: dbWorkloadSubnets({
        db: t.db,
        runnerId: async () => runnerIds["this-machine-docker"] as string,
        pool: "10.213.0.0/16",
      }),
      transport: { commOf: () => "claude", binOf: () => "claude" },
      log,
      drive: {
        tokens: { workload: () => "token" },
        generationOf: async () => 0,
        mountImage: MOUNT_IMAGE,
      },
      relay: {
        image: "relay:test",
        driveSocket: "/nonexistent/drive.sock",
        drivePort: 7070,
        agentSocket: "/nonexistent/agent.sock",
        agentPort: () => 3001,
        serverUid: 1000,
        serverGid: 1000,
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
  expect(b.share).toBe(`/var/lib/brownie-share/abc123/${testRef(volumesOnly)}`);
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
    [LABEL_WORKLOAD_OF]: gone,
    [LABEL_BROWSER_OF]: gone,
  });
  expect(await runner.isolation.list()).toEqual([]);
  expect(await run()).toMatchObject({ listed: true, removed: 0 });
  expect(docker.containers.has(theirs.mount)).toBe(true);
  expect(docker.volumes.has(theirs.home)).toBe(true);
  expect(docker.volumes.has("brownie-abc123-browser-x")).toBe(true);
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
