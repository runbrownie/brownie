import { randomUUID } from "node:crypto";
import { schema } from "@brownie/db";
import { HOST_RUNNERS_OFF, RUNNER_NOT_CONNECTED } from "@brownie/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, test } from "vitest";
import { validateConfigWrite } from "../agents/config-validate.ts";
import { insertAgent } from "../agents/testing/rows.ts";
import { Vault } from "../crypto/vault.ts";
import { FakeDockerClient } from "../runtime/docker/testing/fake-docker.ts";
import { createTestDb } from "../test/helpers.ts";
import { ThisMachineConnection } from "./connection/this-machine.ts";
import { NO_DOCKER_ENGINE, UNKNOWN_RUNNER } from "./registry.ts";
import { bootRunners } from "./runners-service.ts";
import { FakeIsolation } from "./testing/fake-runner.ts";
import type { WorkloadSpec } from "./types.ts";

let db: Awaited<ReturnType<typeof createTestDb>>;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(() => db.close());

/** No SSH row is booted here: its parts are never used. */
const ssh = {
  serverSid6: "abc123",
  tunnel: {
    agent: () => ({ kind: "unix" as const, path: "/nonexistent/agent.sock" }),
    drive: () => ({ kind: "unix" as const, path: "/nonexistent/drive.sock" }),
  },
  docker: () => new FakeIsolation("docker"),
  host: () => new FakeIsolation("host"),
};

const boot = (o: { dockerDown?: boolean; allowHostRunners: boolean | (() => boolean) }) => {
  const docker = new FakeDockerClient();
  if (o.dockerDown) docker.down = new Error("connect ENOENT /var/run/docker.sock");
  return bootRunners({
    db: db.db,
    connection: new ThisMachineConnection({ docker, agentPort: () => 0 }),
    isolations: { host: new FakeIsolation("host"), docker: new FakeIsolation("docker") },
    allowHostRunners:
      typeof o.allowHostRunners === "function" ? o.allowHostRunners : () => !!o.allowHostRunners,
    vault: new Vault("t".repeat(40)),
    ssh,
  });
};

test.each([
  {
    when: "Docker answers and the Host gate is on",
    o: { allowHostRunners: true },
    docker: { state: "ready" },
    host: { state: "ready" },
  },
  {
    when: "Docker is absent and the Host gate is off",
    o: { dockerDown: true, allowHostRunners: false },
    docker: { state: "unavailable", reason: NO_DOCKER_ENGINE },
    host: { state: "unavailable", reason: HOST_RUNNERS_OFF },
  },
])(
  "boot lists both this-machine runners, each with its reason when unavailable: $when",
  async ({ o, docker, host }) => {
    const registry = await boot(o);
    expect(registry.all().map((r) => [r.name, r.isolation.kind])).toEqual([
      ["this-machine-docker", "docker"],
      ["this-machine-host", "host"],
    ]);
    expect(registry.status("this-machine-docker")).toEqual(docker);
    expect(registry.status("this-machine-host")).toEqual(host);
  },
);

test("a second boot keeps each this-machine row and its id", async () => {
  const first = await boot({ allowHostRunners: true });
  const ids = first.all().map((r) => r.id);
  const again = await boot({ allowHostRunners: true });
  expect(again.all().map((r) => r.id)).toEqual(ids);
  expect(await db.db.select().from(schema.runners)).toHaveLength(2);
  expect(again.byId(ids[0] as string)?.name).toBe("this-machine-docker");
});

test("a Docker Engine that comes up after boot is found by the next recheck", async () => {
  const docker = new FakeDockerClient();
  docker.down = new Error("connect ENOENT /var/run/docker.sock");
  const registry = await bootRunners({
    db: db.db,
    connection: new ThisMachineConnection({ docker, agentPort: () => 0 }),
    isolations: { host: new FakeIsolation("host"), docker: new FakeIsolation("docker") },
    allowHostRunners: () => true,
    vault: new Vault("t".repeat(40)),
    ssh,
  });
  const changes: string[] = [];
  registry.onChange(() => changes.push(registry.status("this-machine-docker").state));
  docker.down = undefined;
  expect(await registry.recheck("this-machine-docker")).toEqual({ state: "ready" });
  expect(changes).toEqual(["ready"]);
});

test("a name with no runner is unavailable with the unknown-runner reason", async () => {
  const registry = await boot({ allowHostRunners: true });
  expect(registry.get("gpu-box")).toBeUndefined();
  expect(registry.status("gpu-box")).toEqual({
    state: "unavailable",
    reason: UNKNOWN_RUNNER("gpu-box"),
  });
});

test("the first ensure writes workload_runner_id, on Host and Docker alike", async () => {
  const registry = await boot({ allowHostRunners: true });
  const docker = registry.get("this-machine-docker");
  const host = registry.get("this-machine-host");
  if (!docker || !host) throw new Error("no this-machine runners");
  const ensureOn = async (runner: typeof docker, id: string) =>
    runner.isolation.ensure(
      { ownerId: id, ownerRef: `ref-${id.slice(0, 6)}`, agentId: id } as WorkloadSpec,
      new AbortController().signal,
    );
  const recorded = async (id: string) =>
    (
      await db.db
        .select({ on: schema.agents.workloadRunnerId })
        .from(schema.agents)
        .where(eq(schema.agents.id, id))
    )[0]?.on;

  const a = randomUUID();
  const b = randomUUID();
  await insertAgent(db.sql, { id: a, handle: `a-${a.slice(0, 8)}` });
  await insertAgent(db.sql, { id: b, handle: `b-${b.slice(0, 8)}` });
  expect(await recorded(a)).toBeNull();
  await ensureOn(docker, a);
  await ensureOn(host, b);
  expect(await recorded(a)).toBe(docker.id);
  expect(await recorded(b)).toBe(host.id);
  // The isolation behind the runner is the one ensured, and reads through as itself.
  expect(docker.isolation.kind).toBe("docker");
  expect(
    (docker.isolation as unknown as FakeIsolation).ensureCalls.map((w) => w.ownerId),
  ).toContain(a);
});

test("an existing SSH Host runner is unavailable while Host runners are off, and a switch to it is refused", async () => {
  // Added while the gate was on; never connected (no host key trusted), so nothing reaches out.
  const id = randomUUID();
  await db.db.insert(schema.runners).values({
    id,
    name: "gpu-box",
    connection: "ssh",
    isolation: "host",
    sshHost: "127.0.0.1",
    sshPort: 1,
    sshUser: "ubuntu",
  });
  let hostOn = false;
  const registry = await boot({ allowHostRunners: () => hostOn });
  try {
    // What a start reads (start.ts refuses an unavailable runner with its reason) and what a switch reads.
    expect(registry.status("gpu-box")).toEqual({ state: "unavailable", reason: HOST_RUNNERS_OFF });
    const doc = (runner: string) => ({
      yaml: { harness: "claude", runner },
      settings: {},
      mcp: { mcpServers: {} },
    });
    const switchTo = () =>
      validateConfigWrite({
        target: "agent",
        persistent: false,
        before: doc("this-machine-docker"),
        after: doc("gpu-box"),
        actor: { kind: "human", ref: "k7x2m9qd", handle: "or" },
        handle: "dev",
        refs: { credentials: new Map(), profiles: new Set(), secrets: new Set(), kits: new Set() },
        localKits: new Set(),
        runners: registry,
      }).map((i) => [i.path, i.message]);
    expect(switchTo()).toContainEqual(["runner", HOST_RUNNERS_OFF]);

    // The gate is read live: turned on, the runner is back to its own state.
    hostOn = true;
    expect(registry.status("gpu-box")).toEqual({
      state: "unavailable",
      reason: RUNNER_NOT_CONNECTED,
    });
    expect(switchTo()).not.toContainEqual(["runner", HOST_RUNNERS_OFF]);
  } finally {
    await registry.close();
    await db.db.delete(schema.runners).where(eq(schema.runners.id, id));
  }
});
