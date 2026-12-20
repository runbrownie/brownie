import { schema } from "@brownie/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { AgentStartError } from "../../../agents/errors.ts";
import {
  FakeDockerClient,
  testImageLabels,
  testServerId,
} from "../../../runtime/docker/testing/fake-docker.ts";
import { WorkspaceHosts } from "../../../runtime/workspace-host.ts";
import { createTestDb } from "../../../test/helpers.ts";
import { FakeConnection } from "../../testing/fake-runner.ts";
import type { WorkloadSpec } from "../../types.ts";
import { DockerIsolation } from "../docker.ts";
import { ContainerManager } from "./agent-container.ts";
import { workloadNames } from "./container-spec.ts";
import {
  AGENT_SUBNETS_FULL,
  allocateSubnet,
  bridgeName,
  dbWorkloadSubnets,
  ensureWorkloadNetwork,
} from "./networks.ts";

// Runners spec §9.4: each Docker workload has its own network on a /28 of BROWNIE_AGENT_SUBNETS, recorded in Postgres.

const POOL = "10.213.0.0/16";
const IMAGE = "brownie-base:test";
const log = { debug() {}, info() {}, warn() {}, error() {} };
const SID6 = "abc123";

let t: Awaited<ReturnType<typeof createTestDb>>;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t.close());

let docker: FakeDockerClient;
let runnerId: string;
let n = 0;
beforeEach(async () => {
  docker = new FakeDockerClient();
  docker.images.set(IMAGE, { id: "sha256:img", labels: {} });
  // A runner of its own per test: its subnets start empty.
  const [row] = await t.db
    .insert(schema.runners)
    .values({ name: `networks-test-${++n}`, connection: "this_machine", isolation: "docker" })
    .returning({ id: schema.runners.id });
  runnerId = row?.id as string;
});

const held = async () =>
  (
    await t.db
      .select({ ownerId: schema.workloadSubnets.ownerId, cidr: schema.workloadSubnets.cidr })
      .from(schema.workloadSubnets)
      .where(eq(schema.workloadSubnets.runnerId, runnerId))
  ).sort((a, b) => a.ownerId.localeCompare(b.ownerId));

function isolation(pool = POOL) {
  return new DockerIsolation({
    connection: new FakeConnection({ docker }),
    containers: new ContainerManager({
      docker,
      log,
      serverId: testServerId,
      imageLabels: testImageLabels,
    }),
    hosts: new WorkspaceHosts(),
    refOf: async (id) => id.replace("owner-", "ref"),
    subnets: dbWorkloadSubnets({ db: t.db, runnerId: async () => runnerId, pool }),
    transport: { commOf: () => "claude", binOf: () => "claude" },
    log,
  });
}

const spec = (i: number): WorkloadSpec => ({
  ownerId: `owner-${i}`,
  ownerRef: `ref${i}`,
  agentId: `owner-${i}`,
  image: IMAGE,
  dockerInside: "off",
  env: {},
  driveToken: "",
});

const networkOf = (ref: string) => workloadNames({ sid6: SID6, ref }).network;
const containerOf = (ref: string) =>
  docker.containers.get(workloadNames({ sid6: SID6, ref }).container);

test("each agent gets its own /28 and two agents never share one", async () => {
  const iso = isolation();
  await iso.ensure(spec(1), new AbortController().signal);
  await iso.ensure(spec(2), new AbortController().signal);
  // Each container is on its own network, and each network on its own /28.
  expect(containerOf("ref1")?.opts.HostConfig?.NetworkMode).toBe(networkOf("ref1"));
  expect(containerOf("ref2")?.opts.HostConfig?.NetworkMode).toBe(networkOf("ref2"));
  expect(docker.networks.get(networkOf("ref1"))?.subnet).toBe("10.213.0.0/28");
  expect(docker.networks.get(networkOf("ref2"))?.subnet).toBe("10.213.0.16/28");
  expect(docker.networks.get(networkOf("ref1"))?.labels).toEqual({
    "io.brownie.server": "abc12300-0000-4000-8000-000000000001",
    "io.brownie.workload-of": "owner-1",
  });
  // A second start keeps the owner's /28.
  await iso.ensure(spec(1), new AbortController().signal);
  expect(await held()).toEqual([
    { ownerId: "owner-1", cidr: "10.213.0.0/28" },
    { ownerId: "owner-2", cidr: "10.213.0.16/28" },
  ]);
  // Allocations at once never take the same /28.
  const many = await Promise.all(
    [3, 4, 5, 6, 7, 8].map((i) => allocateSubnet(t.db, runnerId, `owner-${i}`, POOL)),
  );
  expect(new Set([...many, "10.213.0.0/28", "10.213.0.16/28"]).size).toBe(8);
});

test("an overlap reported by Docker takes the next free /28", async () => {
  // Something else on the runner already routes the pool's first /28.
  docker.foreignSubnets = ["10.213.0.0/24"];
  const subnets = dbWorkloadSubnets({ db: t.db, runnerId: async () => runnerId, pool: POOL });
  const cidr = await ensureWorkloadNetwork(docker, subnets, {
    ownerId: "owner-1",
    sid6: SID6,
    ref: "ref1",
    name: networkOf("ref1"),
    labels: {},
  });
  expect(cidr).toBe("10.213.1.0/28");
  expect(docker.networks.get(networkOf("ref1"))?.subnet).toBe("10.213.1.0/28");
  expect(await held()).toEqual([{ ownerId: "owner-1", cidr: "10.213.1.0/28" }]);
  expect(docker.calls.filter((c) => c.op === "networkCreate")).toHaveLength(17);
});

test("the bridge name is at most 15 characters and starts with brn", async () => {
  const name = bridgeName(SID6, "p3dh8vcn");
  expect(name).toMatch(/^brn[0-9a-f]{10}$/);
  expect(name.length).toBeLessThanOrEqual(15);
  expect(bridgeName(SID6, "p3dh8vcn")).toBe(name);
  expect(bridgeName(SID6, "q4ej9wdo")).not.toBe(name);
  expect(bridgeName("def456", "p3dh8vcn")).not.toBe(name);
  // The network is made with it, and its members reach each other (the relay and the browser).
  await isolation().ensure(spec(1), new AbortController().signal);
  expect(docker.networks.get(networkOf("ref1"))?.options).toEqual({
    "com.docker.network.bridge.name": bridgeName(SID6, "ref1"),
    "com.docker.network.bridge.enable_icc": "true",
  });
});

test("removing a workload frees its subnet", async () => {
  const iso = isolation();
  await iso.ensure(spec(1), new AbortController().signal);
  expect(await held()).toEqual([{ ownerId: "owner-1", cidr: "10.213.0.0/28" }]);
  expect(await iso.remove({ ownerId: "owner-1", ownerRef: "ref1" })).toEqual({
    container: "removed",
  });
  expect(docker.networks.has(networkOf("ref1"))).toBe(false);
  expect(await held()).toEqual([]);
  // The next agent takes it.
  await iso.ensure(spec(2), new AbortController().signal);
  expect(await held()).toEqual([{ ownerId: "owner-2", cidr: "10.213.0.0/28" }]);
});

test("an exhausted pool fails the start with a plain message", async () => {
  const iso = isolation("10.213.0.0/28");
  await iso.ensure(spec(1), new AbortController().signal);
  const err = await iso.ensure(spec(2), new AbortController().signal).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(AgentStartError);
  expect((err as AgentStartError).message).toBe(AGENT_SUBNETS_FULL);
  expect(AGENT_SUBNETS_FULL).toBe(
    "This runner has no free network left for another agent. Stop an agent on it, or ask whoever runs the server to widen BROWNIE_AGENT_SUBNETS.",
  );
  // Nothing of the second workload's network or container was made.
  expect(containerOf("ref2")).toBeUndefined();
  expect(docker.networks.has(networkOf("ref2"))).toBe(false);
  expect(await held()).toEqual([{ ownerId: "owner-1", cidr: "10.213.0.0/28" }]);
});
