import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { NO_DOCKER_ENGINE } from "../runners/registry.ts";
import { createFakeRunner } from "../runners/testing/fake-runner.ts";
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

async function addSshRunner(name: string) {
  await t.sql`insert into runners (name, connection, isolation, ssh_host, ssh_user) values (${name}, 'ssh', 'docker', ${`${name}.lan`}, 'ubuntu')`;
}
const yamlOf = (runner: string) =>
  `display_name: X\ndescription: x\nharness: claude\nrunner: ${runner}\n`;

test("the runner list says how each runner is reached", async () => {
  const { cookie } = await t.signUpUser({ handle: "lister" });
  await addSshRunner("list-box");
  // An SSH runner has no live runner on this server yet (Stack 2): the registry lists a fake one for its row.
  const ssh = createFakeRunner({ isolation: "docker", name: "list-box" });
  const { all, get, status } = t.app.runners;
  const spies = [
    vi.spyOn(t.app.runners, "all").mockImplementation(() => [...all.call(t.app.runners), ssh]),
    vi
      .spyOn(t.app.runners, "get")
      .mockImplementation((n) => (n === "list-box" ? ssh : get.call(t.app.runners, n))),
    vi
      .spyOn(t.app.runners, "status")
      .mockImplementation((n) =>
        n === "list-box" ? { state: "ready" } : status.call(t.app.runners, n),
      ),
  ];
  const res = await t.app.inject({ method: "GET", url: "/api/runners", headers: { cookie } });
  const rows = res.json().runners as {
    name: string;
    kind: string;
    isolation: string;
    host?: string;
    user?: string;
  }[];
  const pick = (n: string) => rows.find((r) => r.name === n);
  expect(pick("this-machine-host")).toMatchObject({ kind: "this_machine", isolation: "host" });
  expect(pick("this-machine-docker")).toMatchObject({ kind: "this_machine", isolation: "docker" });
  expect(pick("this-machine-host")).not.toHaveProperty("host");
  expect(pick("this-machine-host")).not.toHaveProperty("user");
  expect(pick("list-box")).toMatchObject({
    kind: "ssh",
    isolation: "docker",
    host: "list-box.lan",
    user: "ubuntu",
  });
  await t.sql`delete from runners where name = 'list-box'`;
  for (const spy of spies) spy.mockRestore();
});

test("deleting a runner named by an agent, a profile or a kit is refused with each listed", async () => {
  const { cookie } = await t.signUpUser({ handle: "deleter" });
  await addSshRunner("gpu-box");
  const agent = await t.seedAgent({ handle: "on-gpu" });
  await t.sql`update config_documents set content = ${yamlOf("gpu-box")} where owner_kind = 'agent' and owner_id = ${agent.id} and name = 'agent.yaml'`;
  await t.sql`insert into config_documents (owner_kind, owner_id, name, content, hash) values
    ('profile', 'gpu-profile', 'profile.yaml', ${yamlOf("gpu-box")}, 'h'),
    ('kit', 'gpu-kit', 'kit.yaml', ${yamlOf("gpu-box")}, 'h')`;

  const res = await t.app.inject({
    method: "DELETE",
    url: "/api/runners/gpu-box",
    headers: { cookie },
  });

  expect(res.statusCode).toBe(409);
  const body = res.json().error;
  expect(body.agents).toEqual([
    { ref: t.seededRef("on-gpu"), handle: "on-gpu", displayName: expect.any(String) },
  ]);
  expect(body.profiles).toEqual(["gpu-profile"]);
  expect(body.kits).toEqual(["gpu-kit"]);
  const rows = await t.sql`select 1 from runners where name = 'gpu-box'`;
  expect(rows).toHaveLength(1);

  // Nothing names it any more: the delete goes through and the row is gone.
  await t.sql`delete from config_documents where owner_kind in ('profile', 'kit')`;
  await t.sql`update config_documents set content = ${yamlOf("this-machine-host")} where owner_kind = 'agent' and owner_id = ${agent.id} and name = 'agent.yaml'`;
  const ok = await t.app.inject({
    method: "DELETE",
    url: "/api/runners/gpu-box",
    headers: { cookie },
  });
  expect(ok.statusCode).toBe(204);
  expect(await t.sql`select 1 from runners where name = 'gpu-box'`).toHaveLength(0);
});

test("this-machine runners can't be deleted", async () => {
  const { cookie } = await t.signUpUser({ handle: "deleter-2" });
  for (const name of ["this-machine-docker", "this-machine-host"]) {
    const res = await t.app.inject({
      method: "DELETE",
      url: `/api/runners/${name}`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("this_machine_runner");
    expect(res.json().error.message).toBe("This machine's runners are built in, so they can't be deleted.");
  }
  expect(await t.sql`select 1 from runners where connection = 'this_machine'`).toHaveLength(2);
});

test("the default runner can only name an existing runner", async () => {
  const { cookie } = await t.signUpUser({ handle: "settings-user" });
  const patch = (defaultRunner: string) =>
    t.app.inject({
      method: "PATCH",
      url: "/api/settings/team",
      headers: { cookie },
      payload: { defaultRunner },
    });

  const bad = await patch("nowhere");
  expect(bad.statusCode).toBe(400);
  expect(bad.json().error.code).toBe("invalid_settings");
  expect(bad.json().error.fields.defaultRunner).toBeTruthy();

  const ok = await patch("this-machine-host");
  expect(ok.statusCode).toBe(200);
  expect(ok.json().defaultRunner).toBe("this-machine-host");
  const list = await t.app.inject({ method: "GET", url: "/api/runners", headers: { cookie } });
  expect(list.json().defaultRunner).toBe("this-machine-host");
});

test("a check run keeps rows in the spec's order", async () => {
  const { cookie } = await t.signUpUser({ handle: "checker" });
  const host = t.app.runners.get("this-machine-host");
  if (!host) throw new Error("no host runner");
  const row = (id: string, status: "ok" | "warning" | "failed" = "ok") => ({
    id,
    status,
    title: id,
  });
  vi.spyOn(host.isolation, "check").mockResolvedValue([
    row("server_address"),
    row("glibc", "failed"),
    row("connection"),
    row("bwn", "warning"),
    row("linux"),
  ]);
  const url = "/api/runners/this-machine-host";

  const run = await t.app.inject({ method: "POST", url: `${url}/check`, headers: { cookie } });
  expect(run.statusCode).toBe(202);
  await vi.waitFor(async () => {
    expect((await t.app.inject({ method: "GET", url, headers: { cookie } })).json().checking).toBe(
      false,
    );
  });

  const detail = (await t.app.inject({ method: "GET", url, headers: { cookie } })).json();
  expect(detail.checks.map((c: { id: string }) => c.id)).toEqual([
    "connection",
    "linux",
    "bwn",
    "glibc",
    "server_address",
  ]);
  expect(detail.lastCheckedAt).toEqual(expect.any(String));
  const list = (
    await t.app.inject({ method: "GET", url: "/api/runners", headers: { cookie } })
  ).json();
  const hostRow = list.runners.find((r: { name: string }) => r.name === "this-machine-host");
  expect(hostRow.warnings).toBe(1);
  expect(hostRow.lastCheckedAt).toBe(detail.lastCheckedAt);
});
