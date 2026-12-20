import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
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
afterEach(() => {
  vi.restoreAllMocks();
});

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
/** Points the agent's agent.yaml at `runner`. */
const nameRunner = (agentId: string, runner: string) =>
  t.sql`update config_documents set content = ${yamlOf(runner)} where owner_kind = 'agent' and owner_id = ${agentId} and name = 'agent.yaml'`;
const clearTeamDefault = async () => {
  const { user } = await t.signUpUser();
  await t.app.teamSettings.update({ defaultRunner: undefined }, user.id, {
    kind: "human",
    ref: user.ref,
    handle: user.handle,
  });
};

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
  let res: Awaited<ReturnType<typeof t.app.inject>>;
  try {
    res = await t.app.inject({ method: "GET", url: "/api/runners", headers: { cookie } });
  } finally {
    await t.sql`delete from runners where name = 'list-box'`;
    for (const spy of spies) spy.mockRestore();
  }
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
    expect(res.json().error.message).toBe(
      "This machine's runners are built in, so they can't be deleted.",
    );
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

  try {
    const ok = await patch("this-machine-host");
    expect(ok.statusCode).toBe(200);
    expect(ok.json().defaultRunner).toBe("this-machine-host");
    const list = await t.app.inject({ method: "GET", url: "/api/runners", headers: { cookie } });
    expect(list.json().defaultRunner).toBe("this-machine-host");
  } finally {
    await clearTeamDefault();
  }
});

test("a check run keeps rows in the spec's order", async () => {
  const { cookie } = await t.signUpUser({ handle: "checker" });
  const host = t.app.runners.get("this-machine-host");
  if (!host) throw new Error("no host runner");
  const row = (id: string, status: "ok" | "warning" | "failed" = "ok") => ({
    id,
    name: id,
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

test("the list, the page and a start read status and counts from the same last check", async () => {
  const { cookie } = await t.signUpUser({ handle: "counter" });
  const host = t.app.runners.get("this-machine-host");
  if (!host) throw new Error("no host runner");
  const url = "/api/runners/this-machine-host";
  const checkWith = async (
    rows: { id: string; name: string; status: "ok" | "warning" | "failed"; title: string }[],
  ) => {
    vi.spyOn(host.isolation, "check").mockResolvedValue(rows);
    await t.app.inject({ method: "POST", url: `${url}/check`, headers: { cookie } });
    await vi.waitFor(async () => {
      expect(
        (await t.app.inject({ method: "GET", url, headers: { cookie } })).json().checking,
      ).toBe(false);
    });
  };
  const read = async () => {
    const detail = (await t.app.inject({ method: "GET", url, headers: { cookie } })).json();
    const list = (
      await t.app.inject({ method: "GET", url: "/api/runners", headers: { cookie } })
    ).json();
    const item = list.runners.find((r: { name: string }) => r.name === "this-machine-host");
    const pick = (r: Record<string, unknown>) => ({
      status: r.status,
      reason: r.reason,
      failed: r.failed,
      warnings: r.warnings,
    });
    return { page: pick(detail), list: pick(item), rows: detail.checks.length };
  };

  try {
    await checkWith([
      { id: "harness", name: "Codex", status: "warning", title: "Codex isn't installed for or." },
      {
        id: "mindmount",
        name: "mindmount",
        status: "failed",
        title: "mindmount 0.0.1-rc.1 isn't installed.",
      },
      { id: "fusermount", name: "FUSE mounts", status: "failed", title: "FUSE line." },
    ]);
    const failing = {
      status: "unavailable",
      reason: "FUSE line.",
      failed: 2,
      warnings: 1,
    };
    expect(await read()).toEqual({ page: failing, list: failing, rows: 3 });
    expect(t.app.runners.status("this-machine-host")).toEqual({
      state: "unavailable",
      reason: "FUSE line.",
    });
  } finally {
    await checkWith([
      { id: "harness", name: "Codex", status: "warning", title: "Codex isn't installed for or." },
    ]);
  }
  const ready = { status: "ready", reason: undefined, failed: 0, warnings: 1 };
  expect(await read()).toEqual({ page: ready, list: ready, rows: 1 });
});

test.each([
  ["GET", "/api/runners/nowhere"],
  ["POST", "/api/runners/nowhere/check"],
  ["DELETE", "/api/runners/nowhere"],
] as const)("%s %s of an unknown runner is a 404", async (method, url) => {
  const { cookie } = await t.signUpUser();
  const res = await t.app.inject({ method, url, headers: { cookie } });
  expect(res.statusCode).toBe(404);
  expect(res.json().error.code).toBe("not_found");
});

test("a runner's agents are paged five at a time, by handle", async () => {
  const { cookie } = await t.signUpUser();
  await addSshRunner("paged-box");
  const handles = ["pg-f", "pg-e", "pg-d", "pg-c", "pg-b", "pg-a"];
  for (const handle of handles) await nameRunner((await t.seedAgent({ handle })).id, "paged-box");
  const page = async (offset: number) =>
    (
      await t.app.inject({
        method: "GET",
        url: `/api/runners/paged-box?agentsOffset=${offset}`,
        headers: { cookie },
      })
    ).json().agents as { total: number; offset: number; items: { handle: string }[] };

  const first = await page(0);
  expect(first.total).toBe(6);
  expect(first.items.map((a) => a.handle)).toEqual(["pg-a", "pg-b", "pg-c", "pg-d", "pg-e"]);
  const second = await page(5);
  expect(second).toMatchObject({ total: 6, offset: 5 });
  expect(second.items.map((a) => a.handle)).toEqual(["pg-f"]);
});

test("another person's Chief of Staff on a runner shows only as its owner's label, on the page and in the refusal", async () => {
  const owner = await t.signUpUser({ name: "Zelda Quill" });
  const other = await t.signUpUser();
  await addSshRunner("cos-box");
  const chief = await t.seedAgent({ handle: "zq-chief-of-staff", reportsTo: owner.user.id });
  await t.sql`update agents set chief_of_staff = true, display_name = 'Zeldas Private Aide' where id = ${chief.id}`;
  await nameRunner(chief.id, "cos-box");
  const url = "/api/runners/cos-box";

  const seen = await t.app.inject({ method: "GET", url, headers: { cookie: other.cookie } });
  expect(seen.statusCode).toBe(200);
  expect(seen.json().agents).toEqual({ total: 0, offset: 0, items: [] });
  expect(seen.json().chiefsOfStaff).toEqual(["Zelda's Chief of Staff"]);
  expect(seen.body).not.toContain("zq-chief-of-staff");
  expect(seen.body).not.toContain("Zeldas Private Aide");
  expect(seen.body).not.toContain(chief.ref);

  const refused = await t.app.inject({ method: "DELETE", url, headers: { cookie: other.cookie } });
  expect(refused.statusCode).toBe(409);
  expect(refused.json().error).toMatchObject({
    code: "runner_in_use",
    agents: [],
    chiefsOfStaff: ["Zelda's Chief of Staff"],
  });
  expect(refused.body).not.toContain("zq-chief-of-staff");
  expect(refused.body).not.toContain("Zeldas Private Aide");
  expect(refused.body).not.toContain(chief.ref);

  // Its owner sees it by name.
  const mine = await t.app.inject({ method: "GET", url, headers: { cookie: owner.cookie } });
  expect(mine.json().agents.items).toEqual([
    { ref: chief.ref, handle: "zq-chief-of-staff", displayName: "Zeldas Private Aide" },
  ]);
  expect(mine.json()).not.toHaveProperty("chiefsOfStaff");
});

test("deleting a runner a not-yet-moved agent's workload still sits on is refused with the agent listed", async () => {
  const { cookie } = await t.signUpUser();
  const name = `resident-${Math.random().toString(36).slice(2, 8)}`;
  await addSshRunner(name);
  const handle = `res-${name.slice(-6)}`;
  const agent = await t.seedAgent({ handle });
  await t.sql`update agents set workload_runner_id = (select id from runners where name = ${name}) where id = ${agent.id}`;
  // Its agent.yaml names another runner, but the move hasn't happened yet.
  await nameRunner(agent.id, "this-machine-host");

  const res = await t.app.inject({
    method: "DELETE",
    url: `/api/runners/${name}`,
    headers: { cookie },
  });

  expect(res.statusCode).toBe(409);
  expect(res.json().error.code).toBe("runner_in_use");
  expect(res.json().error.agents).toEqual([
    { ref: agent.ref, handle, displayName: expect.any(String) },
  ]);
  expect(await t.sql`select 1 from runners where name = ${name}`).toHaveLength(1);
});

/** An SSH runner `name` whose workload a terminated agent (its agent.yaml still naming it) is recorded on. */
async function terminatedOn(name: string) {
  await addSshRunner(name);
  const handle = `term-${name.slice(-6)}`;
  const agent = await t.seedAgent({ handle });
  await nameRunner(agent.id, name);
  await t.sql`update agents set kind = 'ephemeral', terminated_at = now(),
    workload_runner_id = (select id from runners where name = ${name}) where id = ${agent.id}`;
  return agent;
}

/** `name` as a live runner of this server in `state`, with the fake isolation that records its removals. */
function liveRunner(name: string, state: "ready" | "unreachable") {
  const runner = createFakeRunner({ isolation: "docker", name });
  const { get, status } = t.app.runners;
  vi.spyOn(t.app.runners, "get").mockImplementation((n) =>
    n === name ? runner : get.call(t.app.runners, n),
  );
  vi.spyOn(t.app.runners, "status").mockImplementation((n) =>
    n === name
      ? state === "ready"
        ? { state }
        : { state, reason: "connect ECONNREFUSED" }
      : status.call(t.app.runners, n),
  );
  return runner;
}

test("a terminated agent doesn't block deleting its runner and isn't listed in the 409", async () => {
  const { cookie } = await t.signUpUser();
  const name = `term-box-${Math.random().toString(36).slice(2, 8)}`;
  await terminatedOn(name);
  await t.sql`insert into config_documents (owner_kind, owner_id, name, content, hash) values
    ('kit', ${`${name}-kit`}, 'kit.yaml', ${yamlOf(name)}, 'h')`;
  const url = `/api/runners/${name}`;

  const refused = await t.app.inject({ method: "DELETE", url, headers: { cookie } });
  expect(refused.statusCode).toBe(409);
  expect(refused.json().error).toMatchObject({ agents: [], profiles: [], kits: [`${name}-kit`] });

  await t.sql`delete from config_documents where owner_kind = 'kit' and owner_id = ${`${name}-kit`}`;
  const ok = await t.app.inject({ method: "DELETE", url, headers: { cookie } });
  expect(ok.statusCode).toBe(204);
  expect(await t.sql`select 1 from runners where name = ${name}`).toHaveLength(0);
});

test("deleting a runner with a terminated agent's removal pending removes it first when reachable, else clears the reference", async () => {
  const { cookie } = await t.signUpUser();
  const recorded = async (id: string) =>
    (
      await t.sql<
        { id: string | null }[]
      >`select workload_runner_id as id from agents where id = ${id}`
    )[0]?.id;

  // Reachable: the leftover workload is removed first, then the runner goes.
  const reachable = `reach-${Math.random().toString(36).slice(2, 8)}`;
  const a = await terminatedOn(reachable);
  const runner = liveRunner(reachable, "ready");
  const removed = await t.app.inject({
    method: "DELETE",
    url: `/api/runners/${reachable}`,
    headers: { cookie },
  });
  expect(removed.statusCode).toBe(204);
  expect(runner.isolation.removeCalls.map((c) => c.ownerId)).toEqual([a.id]);
  expect(await recorded(a.id)).toBeNull();
  expect(await t.sql`select 1 from runners where name = ${reachable}`).toHaveLength(0);
  vi.restoreAllMocks();

  // Unreachable: nothing is removed; the reference is cleared and the leftovers stay on that machine.
  const away = `away-${Math.random().toString(36).slice(2, 8)}`;
  const b = await terminatedOn(away);
  const gone = liveRunner(away, "unreachable");
  const cleared = await t.app.inject({
    method: "DELETE",
    url: `/api/runners/${away}`,
    headers: { cookie },
  });
  expect(cleared.statusCode).toBe(204);
  expect(gone.isolation.removeCalls).toEqual([]);
  expect(await recorded(b.id)).toBeNull();
  expect(await t.sql`select 1 from runners where name = ${away}`).toHaveLength(0);
});

test("deleting the team's default runner puts new agents back on This machine (Docker)", async () => {
  const { cookie, user } = await t.signUpUser();
  await addSshRunner("default-box");
  await t.app.teamSettings.update({ defaultRunner: "default-box" }, user.id, {
    kind: "human",
    ref: user.ref,
    handle: user.handle,
  });
  try {
    const res = await t.app.inject({
      method: "DELETE",
      url: "/api/runners/default-box",
      headers: { cookie },
    });
    expect(res.statusCode).toBe(204);
    const settings = await t.app.inject({
      method: "GET",
      url: "/api/settings/team",
      headers: { cookie },
    });
    expect(settings.json()).not.toHaveProperty("defaultRunner");
    const list = await t.app.inject({ method: "GET", url: "/api/runners", headers: { cookie } });
    expect(list.json().defaultRunner).toBe("this-machine-docker");
  } finally {
    await clearTeamDefault();
  }
});
