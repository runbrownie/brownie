import { createHash } from "node:crypto";
import { type Db, schema } from "@brownie/db";
import { and, eq } from "drizzle-orm";
import { AgentStartError } from "../../../agents/errors.ts";
import { type DockerClient, isSubnetOverlap } from "../../../runtime/docker/client.ts";

/** Each workload's network takes this many addresses (runners spec §9.4): the agent, its browser and the relay fit. */
export const AGENT_SUBNET_PREFIX = 28;
const BLOCK = 2 ** (32 - AGENT_SUBNET_PREFIX);

/** A start that finds every /28 of the runner's `BROWNIE_AGENT_SUBNETS` taken fails with this. */
export const AGENT_SUBNETS_FULL =
  "This runner has no free network left for another agent. Stop an agent on it, or ask whoever runs the server to widen BROWNIE_AGENT_SUBNETS.";

const toInt = (ip: string) => ip.split(".").reduce((n, o) => n * 256 + Number(o), 0);
const toIp = (n: number) => [24, 16, 8, 0].map((s) => Math.floor(n / 2 ** s) % 256).join(".");

/** The pool's first address and its number of /28s. The pool is validated by the config (`isAgentSubnetPool`). */
function blocksOf(pool: string): { start: number; count: number } {
  const [ip, bits] = pool.split("/");
  return { start: toInt(ip ?? ""), count: 2 ** (AGENT_SUBNET_PREFIX - Number(bits)) };
}

/** The lowest /28 of the pool that `taken` doesn't hold; undefined when there is none. */
function firstFree(pool: string, taken: ReadonlySet<string>): string | undefined {
  const { start, count } = blocksOf(pool);
  // Only taken blocks are skipped, so this looks at most `taken.size + 1` of them.
  for (let i = 0; i < count; i++) {
    const cidr = `${toIp(start + i * BLOCK)}/${AGENT_SUBNET_PREFIX}`;
    if (!taken.has(cidr)) return cidr;
  }
  return undefined;
}

/**
 * The owner's /28 on this runner (runners spec §9.4): the one it holds, else the pool's lowest free one, recorded in
 * `workload_subnets`. `avoid` lists subnets Docker refused as overlapping something else on the runner: an owner holding
 * one gives it up and takes the next free one. Two owners never hold the same /28 (the table's unique key; a
 * concurrent allocation that lost the race takes the next). Throws `AGENT_SUBNETS_FULL` when the pool is used up.
 */
export async function allocateSubnet(
  db: Db,
  runnerId: string,
  ownerId: string,
  pool: string,
  o: { avoid?: readonly string[] } = {},
): Promise<string> {
  const t = schema.workloadSubnets;
  const avoid = new Set(o.avoid ?? []);
  for (;;) {
    const rows = await db
      .select({ ownerId: t.ownerId, cidr: t.cidr })
      .from(t)
      .where(eq(t.runnerId, runnerId));
    const mine = rows.find((r) => r.ownerId === ownerId);
    if (mine && !avoid.has(mine.cidr)) return mine.cidr;
    if (mine)
      await db
        .delete(t)
        .where(and(eq(t.runnerId, runnerId), eq(t.ownerId, ownerId), eq(t.cidr, mine.cidr)));
    const taken = new Set([...avoid, ...rows.filter((r) => r !== mine).map((r) => r.cidr)]);
    const cidr = firstFree(pool, taken);
    if (!cidr) throw new AgentStartError(AGENT_SUBNETS_FULL);
    const inserted = await db
      .insert(t)
      .values({ runnerId, ownerId, cidr })
      .onConflictDoNothing()
      .returning({ cidr: t.cidr });
    if (inserted.length) return cidr;
    // Another allocation took this /28 (or this owner's row) meanwhile: read again.
  }
}

/** The owner's /28 on this runner is free again (its workload stopped or was removed, and its network with it). */
export async function freeSubnet(db: Db, runnerId: string, ownerId: string): Promise<void> {
  const t = schema.workloadSubnets;
  await db.delete(t).where(and(eq(t.runnerId, runnerId), eq(t.ownerId, ownerId)));
}

/** Where a Docker runner's workloads take their subnets from: the database's ledger in production. */
export interface WorkloadSubnets {
  allocate(ownerId: string, avoid: readonly string[]): Promise<string>;
  free(ownerId: string): Promise<void>;
}

/** The runner's subnets in `workload_subnets`. `runnerId` is read when first needed (the row is made at boot). */
export function dbWorkloadSubnets(d: {
  db: Db;
  runnerId: () => Promise<string>;
  pool: string;
}): WorkloadSubnets {
  return {
    allocate: async (ownerId, avoid) =>
      allocateSubnet(d.db, await d.runnerId(), ownerId, d.pool, { avoid }),
    free: async (ownerId) => freeSubnet(d.db, await d.runnerId(), ownerId),
  };
}

/**
 * The Linux bridge's name for a workload's network: `brn` and 10 hex characters of sha256(`<sid6>-<ref>`), 13
 * characters (an interface name is at most 15). The operator's firewall rules match `brn+` (runners spec §9.4).
 */
export function bridgeName(sid6: string, ref: string): string {
  return `brn${createHash("sha256").update(`${sid6}-${ref}`).digest("hex").slice(0, 10)}`;
}

/**
 * The workload's own bridge network on `cidr`, with traffic between its members on (the agent, its browser and the
 * relay). An existing network of that name is left as it is. Throws Docker's error on an overlap (`isSubnetOverlap`).
 */
export async function ensureAgentNetwork(
  docker: DockerClient,
  i: { sid6: string; ref: string; cidr: string; name: string; labels: Record<string, string> },
): Promise<void> {
  await docker.networkCreate(i.name, {
    labels: i.labels,
    subnet: i.cidr,
    options: {
      "com.docker.network.bridge.name": bridgeName(i.sid6, i.ref),
      "com.docker.network.bridge.enable_icc": "true",
    },
  });
}

/**
 * The owner's network with its /28 (runners spec §9.4): allocated, then created; a /28 Docker reports as overlapping
 * something else on the runner is skipped for the next free one, until the pool runs out. Returns the subnet.
 */
export async function ensureWorkloadNetwork(
  docker: DockerClient,
  subnets: WorkloadSubnets,
  i: { ownerId: string; sid6: string; ref: string; name: string; labels: Record<string, string> },
): Promise<string> {
  const avoid: string[] = [];
  for (;;) {
    const cidr = await subnets.allocate(i.ownerId, avoid);
    try {
      await ensureAgentNetwork(docker, { ...i, cidr });
      return cidr;
    } catch (err) {
      if (!isSubnetOverlap(err)) throw err;
      avoid.push(cidr);
    }
  }
}

/** The workload's network is removed (a missing one is fine), then its /28 is freed. */
export async function removeWorkloadNetwork(
  docker: DockerClient,
  subnets: WorkloadSubnets,
  i: { ownerId: string; name: string },
): Promise<void> {
  await docker.networkRemove(i.name);
  await subnets.free(i.ownerId);
}

/** A /28's bridge gateway: its first host address, which Docker gives the bridge when the network names no gateway. */
export function gatewayOf(cidr: string): string {
  return toIp(toInt(cidr.split("/")[0] ?? "") + 1);
}
