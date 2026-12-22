import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { RunnerRegistry } from "../runners/registry.ts";
import { createFakeRunner } from "../runners/testing/fake-runner.ts";
import { createTestDb } from "../test/helpers.ts";
import { principalSql } from "../test/principals.ts";
import { AgentRuntime } from "./agent-runtime.ts";
import { EventBus } from "./event-bus.ts";
import { EventStore } from "./event-store.ts";
import { liveCredentialId } from "./live-credential.ts";
import { ev, FakeDriver } from "./testing/fake-driver.ts";
import { testHarnesses } from "./testing/harnesses.ts";
import { insertAgent } from "./testing/rows.ts";
import {
  hostRun,
  noForward,
  noopTokens,
  sendAs,
  testEffective,
} from "./testing/runtime-harness.ts";
import { RecordingSlots } from "./testing/slots.ts";

let t: Awaited<ReturnType<typeof createTestDb>>;
let store: EventStore;
let n = 0;
beforeAll(async () => {
  t = await createTestDb();
  store = new EventStore(t.db);
  await t.sql.unsafe(principalSql("u1", "human", "or"));
  await t.sql`insert into users (id, name, email) values ('u1', 'Or', 'or@x.io')`;
});
afterAll(() => t.close());

let driver: FakeDriver;
let rt: AgentRuntime;
let errors: string[] = [];
async function make(isolation: "host" | "docker" = "host") {
  n += 1;
  await insertAgent(t.sql, { id: `c${n}`, handle: `cron${n}` });
  driver = new FakeDriver();
  errors = [];
  const agent = await store.agentByIdSystem(`c${n}`);
  if (!agent) throw new Error("no agent");
  // The runner of record at load: its clock is what the status's zone reads.
  const runner = createFakeRunner({ isolation });
  rt = new AgentRuntime({
    runner: runner.name,
    runners: RunnerRegistry.fixed([{ runner }]),
    tokens: noopTokens,
    forward: noForward,
    agent,
    store,
    bus: new EventBus(),
    harnesses: testHarnesses(driver),
    prepareStart: async (a) => ({
      credentialId: liveCredentialId(a),
      credentialGeneration: 0,
      agentId: a.id,
      ref: a.id,
      cwd: "/w",
      env: {},
      bin: "claude",
      ...hostRun(a),
      harness: { id: "claude", permissionMode: "auto" },
      mounts: [],
      effective: testEffective(),
    }),
    log: {
      debug() {},
      info() {},
      warn() {},
      error: (_o: unknown, msg: string) => void errors.push(msg),
    },
    slots: new RecordingSlots(),
  });
  await rt.init();
}
beforeEach(() => make());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function started() {
  await sendAs(store, rt, { fromUserId: "u1", body: "go", urgent: false });
  driver.last.emit(ev.session(), ev.turn());
  await rt.settled();
}

test("the status lists live crons: a one-shot with nextFireAt, a recurring one with expiresAt, durable carried", async () => {
  await started();
  const before = Date.now();
  driver.last.emit(
    {
      ...ev.cron("r1", { recurring: true, humanSchedule: "every 5 minutes" }),
      durable: false,
    } as never,
    {
      ...ev.cron("o1", { recurring: false, humanSchedule: "at 14:30, once", inMs: 600_000 }),
      durable: true,
    } as never,
  );
  await rt.settled();
  const crons = rt.live().crons;
  const r1 = crons.find((c) => c.cronId === "r1");
  const o1 = crons.find((c) => c.cronId === "o1");
  expect(r1).toMatchObject({ recurring: true, durable: false, humanSchedule: "every 5 minutes" });
  expect(r1?.nextFireAt).toBeUndefined();
  expect(new Date(r1?.expiresAt as string).getTime()).toBeGreaterThanOrEqual(
    before + 7 * 86_400_000,
  );
  expect(o1).toMatchObject({ recurring: false, durable: true });
  expect(o1?.expiresAt).toBeUndefined();
  expect(new Date(o1?.nextFireAt as string).getTime()).toBeGreaterThan(before);
  expect(rt.statusFrame().crons).toHaveLength(2);
  expect(rt.background().crons).toBe(2);
});

test("a failed journal write when a cron expires is logged, not an unhandled rejection", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  await started();
  driver.last.emit(ev.cron("r1", { recurring: true, humanSchedule: "every 5 minutes" }));
  await rt.settled();
  vi.spyOn(store, "setRuntimeJournal").mockRejectedValue(new Error("db down"));
  await vi.advanceTimersByTimeAsync(7 * 86_400_000);
  await rt.settled().catch(() => {});
  expect(rt.live().crons).toEqual([]);
  expect(errors).toContain("expiring crons failed");
});

test("a deleted cron disappears at once; a one-shot disappears after its cron turn ends", async () => {
  await started();
  driver.last.emit(ev.cron("r1"), ev.cron("o1", { recurring: false, inMs: -1_000 }));
  await rt.settled();
  driver.last.emit({ type: "cron_deleted", cronId: "r1" });
  await rt.settled();
  expect(rt.live().crons.map((c) => c.cronId)).toEqual(["o1"]);
  // The one-shot's time has passed, but it stays until a cron turn ends.
  driver.last.emit(ev.end());
  await rt.settled();
  expect(rt.live().crons.map((c) => c.cronId)).toEqual(["o1"]);
  driver.last.emit(ev.turn(), ev.end({ originKind: "cron" }));
  await rt.settled();
  expect(rt.live().crons).toEqual([]);
});

test("cronZone follows the runner's clock: the server's zone on a Host runner, UTC on a Docker one", async () => {
  expect(rt.live().cronZone).toBe(new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
  await make("docker");
  expect(rt.live().cronZone).toBe("UTC");
});
