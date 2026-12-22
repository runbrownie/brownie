import { randomUUID } from "node:crypto";
import { schema } from "@brownie/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, test } from "vitest";
import { insertAgent } from "../agents/testing/rows.ts";
import { createTestDb } from "../test/helpers.ts";
import { principalSql } from "../test/principals.ts";
import { reconcileRunner } from "./reconcile.ts";
import { upsertThisMachineRunners } from "./runners-service.ts";
import { createFakeRunner, type FakeRunner } from "./testing/fake-runner.ts";
import type { WorkloadSpec } from "./types.ts";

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
const SERVER = "11111111-2222-4333-8444-555555555555";

/** A Docker runner whose id is the this-machine-docker row's, so an agent can name it. */
const dockerRunner = (): FakeRunner =>
  createFakeRunner({ isolation: "docker", id: runnerIds["this-machine-docker"] as string });

/** An agent row; `on` is the runner its workload is recorded on, and a live workload of it is put on `runner`. */
async function agentWith(
  runner: FakeRunner,
  o: { on?: string | null; terminated?: boolean; running?: boolean } = {},
): Promise<string> {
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
  await runner.isolation.ensure(
    { ownerId: id, ownerRef: `ref-${id}`, agentId: id } as WorkloadSpec,
    new AbortController().signal,
  );
  const entry = runner.isolation.workloads.get(id);
  if (entry) entry.running = o.running ?? true;
  return id;
}

const run = (runner: FakeRunner) => reconcileRunner({ runner, db: t.db, serverId: SERVER, log });

test("a failed listing removes nothing", async () => {
  const runner = dockerRunner();
  await agentWith(runner, { terminated: true });
  await agentWith(runner, { on: runnerIds["this-machine-host"] as string });
  runner.isolation.list = async () => {
    throw new Error("connect ECONNREFUSED");
  };
  expect(await run(runner)).toMatchObject({ stopped: 0, removed: 0, listed: false });
  expect(runner.isolation.removeCalls).toEqual([]);
  expect(runner.isolation.stopCalls).toEqual([]);
});

test("a workload whose agent moved to another runner is removed", async () => {
  const runner = dockerRunner();
  const moved = await agentWith(runner, { on: runnerIds["this-machine-host"] as string });
  const result = await run(runner);
  expect(result).toMatchObject({ removed: 1 });
  expect(runner.isolation.removeCalls.map((c) => c.ownerId)).toEqual([moved]);
  expect(runner.isolation.workloads.has(moved)).toBe(false);
});

test("a terminated agent's workload is removed, running or stopped", async () => {
  const runner = dockerRunner();
  const a = await agentWith(runner, { terminated: true });
  const b = await agentWith(runner, { terminated: true, running: false });
  expect(await run(runner)).toMatchObject({ removed: 2, stopped: 0 });
  expect(runner.isolation.workloads.has(a) || runner.isolation.workloads.has(b)).toBe(false);
});

test("a workload of this runner's agent is stopped, never removed", async () => {
  const runner = dockerRunner();
  const mine = await agentWith(runner);
  const result = await run(runner);
  expect(result).toMatchObject({ stopped: 1, removed: 0, stoppedOwners: [mine] });
  expect(runner.isolation.removeCalls).toEqual([]);
  expect(runner.isolation.workloads.get(mine)?.running).toBe(false);
});

test("a workload of an agent with no runner recorded yet is stopped, never removed", async () => {
  const runner = dockerRunner();
  const unrecorded = await agentWith(runner, { on: null });
  expect(await run(runner)).toMatchObject({ stopped: 1, removed: 0 });
  expect(runner.isolation.workloads.has(unrecorded)).toBe(true);
});

test("another server's workloads are never listed: a workload of an agent this database doesn't know is left alone", async () => {
  const runner = dockerRunner();
  await runner.isolation.ensure(
    { ownerId: randomUUID(), ownerRef: "foreign", agentId: "x" } as WorkloadSpec,
    new AbortController().signal,
  );
  expect(await run(runner)).toMatchObject({ stopped: 0, removed: 0 });
  expect(runner.isolation.stopCalls).toEqual([]);
  expect(runner.isolation.removeCalls).toEqual([]);
});

test("a removal that fails is reported for its agent and the rest go on", async () => {
  const runner = dockerRunner();
  const bad = await agentWith(runner, { terminated: true });
  const good = await agentWith(runner, { terminated: true });
  runner.isolation.onRemove = async (owner) => {
    if (owner.ownerId === bad) throw new Error("device busy");
    runner.isolation.workloads.delete(owner.ownerId);
    return { container: "removed" };
  };
  const result = await run(runner);
  expect(result).toMatchObject({ removed: 1, removalFailed: [bad] });
  expect(runner.isolation.workloads.has(good)).toBe(false);
});

test("a forced remove that removes nothing (Host has nothing stronger than its reap) isn't counted", async () => {
  const runner = createFakeRunner({
    isolation: "host",
    id: runnerIds["this-machine-host"] as string,
  });
  await agentWith(runner, { terminated: true });
  expect(await run(runner)).toMatchObject({ removed: 0, removalFailed: [] });
  expect(runner.isolation.removeCalls).toHaveLength(1);
});

test("a reconnected runner's reconcile clears the runner of the terminated agents it removed or doesn't hold", async () => {
  const runner = dockerRunner();
  const recordedOn = async (id: string) =>
    (
      await t.db
        .select({ on: schema.agents.workloadRunnerId })
        .from(schema.agents)
        .where(eq(schema.agents.id, id))
    )[0]?.on;
  const removed = await agentWith(runner, { terminated: true });
  const failed = await agentWith(runner, { terminated: true });
  const gone = await agentWith(runner, { terminated: true });
  runner.isolation.workloads.delete(gone); // its removal finished while the runner was away
  const live = await agentWith(runner);
  runner.isolation.onRemove = async (owner) => {
    if (owner.ownerId === failed) throw new Error("device busy");
    runner.isolation.workloads.delete(owner.ownerId);
    return { container: "removed" };
  };

  await run(runner);

  expect(await recordedOn(removed)).toBeNull();
  expect(await recordedOn(gone)).toBeNull();
  expect(await recordedOn(failed)).toBe(runner.id);
  expect(await recordedOn(live)).toBe(runner.id);
});

test("a runner that couldn't be listed keeps its terminated agents' runner", async () => {
  const runner = dockerRunner();
  const a = await agentWith(runner, { terminated: true });
  runner.isolation.list = async () => {
    throw new Error("connect ECONNREFUSED");
  };
  await run(runner);
  const [row] = await t.db
    .select({ on: schema.agents.workloadRunnerId })
    .from(schema.agents)
    .where(eq(schema.agents.id, a));
  expect(row?.on).toBe(runner.id);
});
