import { afterAll, beforeAll, expect, test } from "vitest";
import { NO_DOCKER_ENGINE } from "../runners/registry.ts";
import { FakeDockerClient } from "../runtime/docker/testing/fake-docker.ts";
import { makeTestApp } from "../test/helpers.ts";

let t: Awaited<ReturnType<typeof makeTestApp>>;
beforeAll(async () => {
  const docker = new FakeDockerClient();
  docker.down = new Error("connect ENOENT /var/run/docker.sock");
  t = await makeTestApp({ docker });
});
afterAll(() => t.close());

test("the runner list needs a signed-in user", async () => {
  expect((await t.app.inject({ method: "GET", url: "/api/runners" })).statusCode).toBe(401);
});

test("the runner list shows both this-machine rows with status, reason and agent count", async () => {
  await t.seedAgent({ handle: "dev-a" });
  await t.seedAgent({ handle: "dev-b" });
  // A terminated agent names no runner any more.
  const gone = await t.seedAgent({ handle: "dev-gone" });
  await t.sql`update agents set kind = 'ephemeral', terminated_at = now() where id = ${gone.id}`;
  const { cookie } = await t.signUpUser({ handle: "viewer" });

  const res = await t.app.inject({ method: "GET", url: "/api/runners", headers: { cookie } });

  expect(res.statusCode).toBe(200);
  const { runners } = res.json() as {
    runners: { name: string; label: string; status: string; reason?: string; agents: number }[];
  };
  expect(
    runners.map(({ name, label, status, reason, agents }) => ({
      name,
      label,
      status,
      reason,
      agents,
    })),
  ).toEqual([
    {
      name: "this-machine-docker",
      label: "This machine (Docker)",
      status: "unavailable",
      reason: NO_DOCKER_ENGINE,
      agents: 0,
    },
    {
      name: "this-machine-host",
      label: "This machine (Host)",
      status: "ready",
      reason: undefined,
      agents: 2,
    },
  ]);
  expect(res.json().runners[1].capabilities).toMatchObject({ sandboxed: false, image: false });
  expect(res.json().defaultRunner).toBe("this-machine-docker");
});
