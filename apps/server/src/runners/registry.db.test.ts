import { schema } from "@brownie/db";
import { afterAll, beforeAll, expect, test } from "vitest";
import { HOST_RUNNERS_OFF } from "../config.ts";
import { FakeDockerClient } from "../runtime/docker/testing/fake-docker.ts";
import { createTestDb } from "../test/helpers.ts";
import { ThisMachineConnection } from "./connection/this-machine.ts";
import { NO_DOCKER_ENGINE, UNKNOWN_RUNNER } from "./registry.ts";
import { bootRunners } from "./runners-service.ts";
import { FakeIsolation } from "./testing/fake-runner.ts";

let db: Awaited<ReturnType<typeof createTestDb>>;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(() => db.close());

const boot = (o: { dockerDown?: boolean; allowHostRunners: boolean }) => {
  const docker = new FakeDockerClient();
  if (o.dockerDown) docker.down = new Error("connect ENOENT /var/run/docker.sock");
  return bootRunners({
    db: db.db,
    connection: new ThisMachineConnection({ docker, agentPort: 0 }),
    isolations: { host: new FakeIsolation("host"), docker: new FakeIsolation("docker") },
    allowHostRunners: () => o.allowHostRunners,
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
    connection: new ThisMachineConnection({ docker, agentPort: 0 }),
    isolations: { host: new FakeIsolation("host"), docker: new FakeIsolation("docker") },
    allowHostRunners: () => true,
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
