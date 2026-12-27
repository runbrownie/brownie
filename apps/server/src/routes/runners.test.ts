import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { HOST_RUNNERS_OFF, RUNNER_NOT_CONNECTED } from "@brownie/shared";
import ssh2 from "ssh2";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { VaultError } from "../crypto/vault.ts";
import { SSH_NEEDS_LINUX } from "../runners/checks.ts";
import { CANT_REACH, HOST_KEY_CHANGED } from "../runners/connection/ssh.ts";
import { DockerIsolation } from "../runners/isolation/docker.ts";
import { SshHostIsolation } from "../runners/isolation/ssh-host.ts";
import { ed25519KeyPair } from "../runners/key-pair.ts";
import { NO_DOCKER_ENGINE } from "../runners/registry.ts";
import {
  HOST_KEY_ALREADY_TRUSTED,
  HOST_KEY_MISMATCH,
  HOST_KEY_UNCHANGED,
  INVALID_SERVER_ADDRESS,
  NO_HOST_KEY_TRUSTED,
  RUNNER_NAME_RESERVED,
  RUNNER_NAME_TAKEN,
} from "../runners/runners-service.ts";
import { createFakeRunner } from "../runners/testing/fake-runner.ts";
import {
  type FakeSshServer,
  makeHostKey,
  opensshFingerprint,
  startFakeSshServer,
} from "../runners/testing/fake-ssh-server.ts";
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
        title: "mindmount 0.0.2-rc.1 isn't installed.",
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

// Adding an SSH runner (runners spec §13.1): the SSH host is an in-process ssh2 server with a test host key.

/** Clearly fake host keys, made for this file's run only: never written to disk, never committed. */
const hostKeyA = makeHostKey("ed25519");
const hostKeyB = makeHostKey("ecdsa");
const servers: FakeSshServer[] = [];
let sshHome: string;
beforeAll(() => {
  sshHome = mkdtempSync(path.join(tmpdir(), "runners-ssh-home-"));
});
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
});
afterAll(() => rmSync(sshHome, { recursive: true, force: true }));

/** An SSH host whose user authorizes nothing until `authorize` (the key is generated by the add). */
async function sshHost(o: { hostKey?: string; moreHostKeys?: string[]; port?: number } = {}) {
  const s = await startFakeSshServer({
    hostKey: o.hostKey ?? hostKeyA,
    ...(o.moreHostKeys ? { moreHostKeys: o.moreHostKeys } : {}),
    user: "ubuntu",
    // Authorizes nothing the runner holds until `authorize` with its public key.
    authorizedKey: ed25519KeyPair().public,
    home: sshHome,
    ...(o.port ? { port: o.port } : {}),
  });
  servers.push(s);
  return s;
}

const fingerprintOf = (privateKey: string) => {
  const [type, sha256] = opensshFingerprint(privateKey).split(" ");
  return { type, sha256 };
};

async function addRunner(cookie: string, body: Record<string, unknown>) {
  return t.app.inject({ method: "POST", url: "/api/runners", headers: { cookie }, payload: body });
}

/** Adds a runner for the host, authorizes its key there, and trusts the host's key: a connected runner. */
async function connectedRunner(
  cookie: string,
  name: string,
  s: FakeSshServer,
  isolation: "docker" | "host" = "docker",
) {
  const added = await addRunner(cookie, {
    host: "127.0.0.1",
    port: s.port,
    user: "ubuntu",
    name,
    isolation,
    ...(isolation === "host" ? { acknowledgedRisk: true } : {}),
  });
  expect(added.statusCode).toBe(201);
  s.authorize(added.json().publicKey);
  const offered = await t.app.inject({
    method: "POST",
    url: `/api/runners/${name}/host-key`,
    headers: { cookie },
  });
  const trust = await t.app.inject({
    method: "POST",
    url: `/api/runners/${name}/trust`,
    headers: { cookie },
    payload: { sha256: offered.json().sha256 },
  });
  expect(trust.json()).toEqual({ state: "ready" });
  return added.json() as { name: string; publicKey: string };
}

const detailOf = async (cookie: string, name: string) =>
  (await t.app.inject({ method: "GET", url: `/api/runners/${name}`, headers: { cookie } })).json();

/** The runner's detail once its check (started by the connect) has rows and has ended. */
async function checkedDetail(cookie: string, name: string) {
  return vi.waitFor(
    async () => {
      const d = await detailOf(cookie, name);
      expect(d.checks.length).toBeGreaterThan(0);
      expect(d.checking).toBe(false);
      return d;
    },
    { timeout: 10_000 },
  );
}

const keyRow = async (name: string) =>
  (
    await t.sql<{ id: string; ssh_key_enc: Buffer | null; ssh_host_key: string | null }[]>`
      select id, ssh_key_enc, ssh_host_key from runners where name = ${name}`
  )[0];

const removeRunnerRow = (name: string) =>
  t.sql`delete from runners where name = ${name}`.then(() => t.app.runners.reload());

test.each([
  ["POST", "/api/runners"],
  ["POST", "/api/runners/this-machine-docker/host-key"],
  ["POST", "/api/runners/this-machine-docker/trust"],
  ["POST", "/api/runners/this-machine-docker/repin"],
  ["POST", "/api/runners/this-machine-docker/rekey"],
  ["POST", "/api/runners/this-machine-docker/connect"],
] as const)("%s %s needs a signed-in user", async (method, url) => {
  const res = await t.app.inject({
    method,
    url,
    payload: { host: "gpu-box.lan", user: "ubuntu", sha256: "SHA256:x", acknowledged: true },
  });
  expect(res.statusCode).toBe(401);
  expect(await t.sql`select 1 from runners where name = 'gpu-box'`).toHaveLength(0);
});

test("adding a runner returns its public key and never the private one", async () => {
  const { cookie } = await t.signUpUser();
  const res = await addRunner(cookie, { host: "key-box.lan", user: "ubuntu" });

  expect(res.statusCode).toBe(201);
  expect(Object.keys(res.json()).sort()).toEqual(["name", "publicKey"]);
  const { name, publicKey } = res.json() as { name: string; publicKey: string };
  expect(name).toBe("key-box");
  expect(publicKey).toMatch(/^ssh-ed25519 [A-Za-z0-9+/=]+ brownie-key-box$/);
  // The vault holds the private half of exactly that public key.
  const row = await keyRow(name);
  if (!row?.ssh_key_enc) throw new Error("no sealed key");
  const priv = ssh2.utils.parseKey(t.app.vault.open(row.ssh_key_enc, row.id));
  if (priv instanceof Error) throw priv;
  expect(priv.isPrivateKey()).toBe(true);
  expect(`${priv.type} ${priv.getPublicSSH().toString("base64")}`).toBe(
    publicKey.split(" ").slice(0, 2).join(" "),
  );
  // Nothing any route answers carries the private key or its sealed blob.
  const privateText = t.app.vault.open(row.ssh_key_enc, row.id);
  const secrets = [
    ...privateText
      .split("\n")
      .filter((l) => l && !l.startsWith("-----"))
      .slice(1),
    row.ssh_key_enc.toString("base64"),
    row.ssh_key_enc.toString("hex"),
  ];
  const bodies = [
    res.body,
    (await t.app.inject({ method: "GET", url: `/api/runners/${name}`, headers: { cookie } })).body,
    (await t.app.inject({ method: "GET", url: "/api/runners", headers: { cookie } })).body,
  ];
  for (const body of bodies) for (const s of secrets) expect(body).not.toContain(s);
  expect((await detailOf(cookie, name)).connection).toMatchObject({
    kind: "ssh",
    host: "key-box.lan",
    port: 22,
    user: "ubuntu",
    isolation: "docker",
    publicKey,
    serverAddress: { mode: "tunnel" },
  });
  await removeRunnerRow(name);
});

test("a runner's sealed key opens only under its own row id", async () => {
  const { cookie } = await t.signUpUser();
  const { name } = (await addRunner(cookie, { host: "aad-box.lan", user: "ubuntu" })).json();
  const row = await keyRow(name);
  if (!row?.ssh_key_enc) throw new Error("no sealed key");
  // The same blob copied to another runner's row can't be opened there.
  const blob = row.ssh_key_enc;
  expect(() => t.app.vault.open(blob, "00000000-0000-4000-8000-000000000000")).toThrow(VaultError);
  expect(t.app.vault.open(blob, row.id)).toContain("PRIVATE KEY");
  await removeRunnerRow(name);
});

const hostBox = { host: "host-box.lan", user: "ubuntu", isolation: "host" } as const;

test("an SSH Host runner can't be added while Host runners are off, even acknowledged", async () => {
  const off = await makeTestApp({ env: { BROWNIE_ALLOW_HOST_RUNNERS: "false" } });
  try {
    const { cookie } = await off.signUpUser();
    const res = await off.app.inject({
      method: "POST",
      url: "/api/runners",
      headers: { cookie },
      payload: { ...hostBox, acknowledgedRisk: true },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatchObject({ code: "host_runners_off", message: HOST_RUNNERS_OFF });
    expect(await off.sql`select 1 from runners where name = 'host-box'`).toHaveLength(0);
  } finally {
    await off.close();
  }
});

test("adding an SSH Host runner without the acknowledgement is refused", async () => {
  const { cookie } = await t.signUpUser();
  for (const ack of [{}, { acknowledgedRisk: false }]) {
    const res = await addRunner(cookie, { ...hostBox, ...ack });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatchObject({
      code: "risk_not_acknowledged",
      message: "Confirm you understand the risk first.",
    });
    expect(await t.sql`select 1 from runners where name = 'host-box'`).toHaveLength(0);
  }
  // Acknowledged, the same Host runner is added.
  const on = await addRunner(cookie, { ...hostBox, acknowledgedRisk: true });
  expect(on.statusCode).toBe(201);
  expect((await detailOf(cookie, "host-box")).connection.isolation).toBe("host");
  await removeRunnerRow("host-box");
});

test("a runner's name is derived from the host, and a taken or reserved name is refused", async () => {
  const { cookie } = await t.signUpUser();
  expect((await addRunner(cookie, { host: "Name-Box.lan", user: "ubuntu" })).json().name).toBe(
    "name-box",
  );
  expect((await addRunner(cookie, { host: "10.0.0.5", user: "ubuntu" })).json().name).toBe(
    "10-0-0-5",
  );
  const taken = await addRunner(cookie, { host: "name-box.example.com", user: "root", port: 2222 });
  expect(taken.statusCode).toBe(409);
  expect(taken.json().error).toMatchObject({
    code: "runner_exists",
    message: RUNNER_NAME_TAKEN("name-box"),
  });
  const reserved = await addRunner(cookie, {
    host: "gpu.lan",
    user: "ubuntu",
    name: "this-machine-gpu",
  });
  expect(reserved.statusCode).toBe(400);
  expect(reserved.json().error.message).toBe(RUNNER_NAME_RESERVED);
  expect(await t.sql`select 1 from runners where name = 'this-machine-gpu'`).toHaveLength(0);
  // The first one is untouched by the refused add.
  expect((await detailOf(cookie, "name-box")).connection).toMatchObject({
    host: "Name-Box.lan",
    user: "ubuntu",
    port: 22,
  });
  await removeRunnerRow("name-box");
  await removeRunnerRow("10-0-0-5");
});

test("a runner's isolation can't be changed after add", async () => {
  const { cookie } = await t.signUpUser();
  await addRunner(cookie, { host: "fixed-box.lan", user: "ubuntu", isolation: "docker" });
  const before = await t.sql`select * from runners where name = 'fixed-box'`;
  const change = { isolation: "host", name: "renamed-box" };

  // No route takes a runner's isolation or name: every way to send one is a 404 (no such route) or a refused add.
  for (const method of ["PATCH", "PUT", "POST"] as const) {
    const res = await t.app.inject({
      method,
      url: "/api/runners/fixed-box",
      headers: { cookie },
      payload: change,
    });
    expect(res.statusCode, method).toBe(404);
  }
  const again = await addRunner(cookie, {
    host: "fixed-box.lan",
    user: "ubuntu",
    isolation: "host",
    acknowledgedRisk: true,
  });
  expect(again.statusCode).toBe(409);

  expect(await t.sql`select * from runners where name = 'fixed-box'`).toEqual(before);
  expect(await t.sql`select 1 from runners where name = 'renamed-box'`).toHaveLength(0);
  expect((await detailOf(cookie, "fixed-box")).connection.isolation).toBe("docker");
  await removeRunnerRow("fixed-box");
});

test.each([
  ["10.0.0.2:8080", "http://10.0.0.2:8080"],
  ["https://Brownie.example.com/", "https://brownie.example.com"],
  ["http://brownie.lan:3000/base/", "http://brownie.lan:3000/base"],
])("a typed server address %s is kept as %s", async (typed, url) => {
  const { cookie } = await t.signUpUser();
  const res = await addRunner(cookie, {
    host: "addr-box.lan",
    user: "ubuntu",
    serverAddress: typed,
  });
  expect(res.statusCode).toBe(201);
  expect((await detailOf(cookie, "addr-box")).connection.serverAddress).toEqual({
    mode: "typed",
    url,
  });
  await removeRunnerRow("addr-box");
});

test.each([
  "brownie.lan",
  "ftp://brownie.lan",
  "http://user:pw@brownie.lan",
  "brownie.lan:0",
  "brownie.lan:70000",
  "http://brownie.lan/?q=1",
])("a server address %s is refused", async (typed) => {
  const { cookie } = await t.signUpUser();
  const res = await addRunner(cookie, {
    host: "bad-addr.lan",
    user: "ubuntu",
    serverAddress: typed,
  });
  expect(res.statusCode).toBe(400);
  expect(res.json().error).toMatchObject({
    code: "invalid_server_address",
    message: INVALID_SERVER_ADDRESS,
  });
  expect(await t.sql`select 1 from runners where name = 'bad-addr'`).toHaveLength(0);
});

test.each([
  { host: "-oProxyCommand=x", user: "ubuntu" },
  { host: "gpu box", user: "ubuntu" },
  { host: "gpu.lan", user: "ubuntu; rm" },
  { host: "gpu.lan", user: "ubuntu", port: 0 },
  { host: "gpu.lan", user: "ubuntu", port: 65536 },
])("an add with a bad host, user or port is refused: %o", async (body) => {
  const { cookie } = await t.signUpUser();
  expect((await addRunner(cookie, body)).statusCode).toBe(400);
  expect(await t.sql`select 1 from runners where name = 'gpu'`).toHaveLength(0);
});

test("trust pins exactly the fingerprint the person saw", async () => {
  const { cookie } = await t.signUpUser();
  const s = await sshHost();
  const { name, publicKey } = (
    await addRunner(cookie, { host: "127.0.0.1", port: s.port, user: "ubuntu", name: "pin-box" })
  ).json();
  s.authorize(publicKey);
  const url = `/api/runners/${name}`;

  const offered = await t.app.inject({
    method: "POST",
    url: `${url}/host-key`,
    headers: { cookie },
  });
  expect(offered.statusCode).toBe(200);
  expect(offered.json()).toEqual(fingerprintOf(hostKeyA));

  const wrong = await t.app.inject({
    method: "POST",
    url: `${url}/trust`,
    headers: { cookie },
    payload: { sha256: fingerprintOf(hostKeyB).sha256 },
  });
  expect(wrong.statusCode).toBe(409);
  expect(wrong.json().error).toMatchObject({
    code: "host_key_mismatch",
    message: HOST_KEY_MISMATCH("pin-box"),
  });
  expect((await keyRow(name))?.ssh_host_key).toBeNull();

  const right = await t.app.inject({
    method: "POST",
    url: `${url}/trust`,
    headers: { cookie },
    payload: { sha256: offered.json().sha256 },
  });
  expect(right.statusCode).toBe(200);
  expect(right.json()).toEqual({ state: "ready" });
  expect((await keyRow(name))?.ssh_host_key).toBe(opensshFingerprint(hostKeyA));
  // Once pinned, a changed key goes through the re-pin and its acknowledgement, never through trust again.
  const again = await t.app.inject({
    method: "POST",
    url: `${url}/trust`,
    headers: { cookie },
    payload: { sha256: offered.json().sha256 },
  });
  expect(again.statusCode).toBe(409);
  expect(again.json().error.message).toBe(HOST_KEY_ALREADY_TRUSTED("pin-box"));

  // The connect ran the checks: connected, and a Linux machine (the Docker rows after them are checks.test.ts's).
  const detail = await checkedDetail(cookie, name);
  expect(
    detail.checks
      .slice(0, 2)
      .map((c: { id: string; name: string; status: string }) => [c.id, c.name, c.status]),
  ).toEqual([
    ["connection", "Connection", "ok"],
    ["linux", "Linux", "ok"],
  ]);
  expect(detail.connection.hostKey).toBe(opensshFingerprint(hostKeyA));
  expect(detail.connection).not.toHaveProperty("hostKeyChange");
  await removeRunnerRow(name);
});

test("a host that can't be reached says so when its key is fetched", async () => {
  const { cookie } = await t.signUpUser();
  const s = await sshHost();
  const port = s.port;
  await s.stopListening();
  await addRunner(cookie, { host: "127.0.0.1", port, user: "ubuntu", name: "gone-box" });

  const res = await t.app.inject({
    method: "POST",
    url: "/api/runners/gone-box/host-key",
    headers: { cookie },
  });
  expect(res.statusCode).toBe(502);
  expect(res.json().error.message).toBe(CANT_REACH("127.0.0.1", port));
  await removeRunnerRow("gone-box");
});

test("a changed host key shows the pinned and offered fingerprints, and repin needs the checkbox", async () => {
  const { cookie } = await t.signUpUser();
  const first = await sshHost();
  const port = first.port;
  const { name, publicKey } = await connectedRunner(cookie, "rekey-box", first);
  await first.close();
  servers.splice(servers.indexOf(first), 1);
  // The host comes back on the same address with another host key.
  const second = await sshHost({ hostKey: hostKeyB, port });
  second.authorize(publicKey);
  const url = `/api/runners/${name}`;

  const blocked = await vi.waitFor(
    async () => {
      const d = await detailOf(cookie, name);
      expect(d.connection.hostKeyChange).toBeDefined();
      return d;
    },
    { timeout: 10_000 },
  );
  expect(blocked.connection.hostKeyChange).toEqual({
    pinned: opensshFingerprint(hostKeyA),
    offered: opensshFingerprint(hostKeyB),
  });
  expect(blocked.status).toBe("unreachable");
  expect(blocked.reason).toBe(HOST_KEY_CHANGED("rekey-box"));
  expect(blocked.reason).not.toContain("127.0.0.1");

  const offered = fingerprintOf(hostKeyB).sha256;
  const repin = (payload: Record<string, unknown>) =>
    t.app.inject({ method: "POST", url: `${url}/repin`, headers: { cookie }, payload });
  expect((await repin({ sha256: offered })).statusCode).toBe(400);
  expect((await repin({ sha256: offered, acknowledged: false })).statusCode).toBe(400);
  const wrong = await repin({ sha256: fingerprintOf(hostKeyA).sha256, acknowledged: true });
  expect(wrong.statusCode).toBe(409);
  expect(wrong.json().error.code).toBe("host_key_mismatch");
  const viaTrust = await t.app.inject({
    method: "POST",
    url: `${url}/trust`,
    headers: { cookie },
    payload: { sha256: offered },
  });
  expect(viaTrust.statusCode).toBe(409);
  expect((await keyRow(name))?.ssh_host_key).toBe(opensshFingerprint(hostKeyA));

  const ok = await repin({ sha256: offered, acknowledged: true });
  expect(ok.statusCode).toBe(200);
  expect(ok.json()).toEqual({ state: "ready" });
  expect((await keyRow(name))?.ssh_host_key).toBe(opensshFingerprint(hostKeyB));
  expect((await detailOf(cookie, name)).connection).not.toHaveProperty("hostKeyChange");
  // An unchanged key has nothing to re-pin.
  const unchanged = await repin({ sha256: offered, acknowledged: true });
  expect(unchanged.statusCode).toBe(409);
  expect(unchanged.json().error.message).toBe(HOST_KEY_UNCHANGED(name));
  await removeRunnerRow(name);
});

test("removing a runner closes its connection and destroys its key", async () => {
  const { cookie } = await t.signUpUser();
  const s = await sshHost();
  const { name } = await connectedRunner(cookie, "doomed-box", s);
  const live = t.app.runners.get(name)?.connection;
  if (!live) throw new Error("no live runner");
  expect((await live.run(["/bin/echo", "hi"])).stdout).toBe("hi\n");

  const res = await t.app.inject({
    method: "DELETE",
    url: `/api/runners/${name}`,
    headers: { cookie },
  });

  expect(res.statusCode).toBe(204);
  expect(await t.sql`select 1 from runners where name = ${name}`).toHaveLength(0);
  expect(t.app.runners.get(name)).toBeUndefined();
  await expect(live.run(["/bin/echo", "hi"])).rejects.toThrow();
});

const post = (cookie: string, url: string, payload?: object) =>
  t.app.inject({ method: "POST", url, headers: { cookie }, ...(payload ? { payload } : {}) });

const listed = async (cookie: string, name: string) =>
  (await t.app.inject({ method: "GET", url: "/api/runners", headers: { cookie } }))
    .json()
    .runners.find((r: { name: string }) => r.name === name);

test("adding a runner keeps every other runner's connection and the processes on it", async () => {
  const { cookie } = await t.signUpUser();
  const s = await sshHost();
  await connectedRunner(cookie, "kept-box", s);
  const live = t.app.runners.get("kept-box")?.connection;
  if (!live) throw new Error("no live runner");
  const proc = live.spawn(["/bin/cat"], { env: {}, cwd: "/" });
  await vi.waitFor(() => expect(s.scripts.some((x) => x.includes("setsid"))).toBe(true));
  const connects = s.connections;

  expect((await addRunner(cookie, { host: "other-box.lan", user: "ubuntu" })).statusCode).toBe(201);

  // The same connection, still open: the process on it runs on, and nothing reconnected.
  expect(t.app.runners.get("kept-box")?.connection).toBe(live);
  expect((await live.run(["/bin/echo", "hi"])).stdout).toBe("hi\n");
  await proc.write("still here");
  expect((await proc.stdout[Symbol.asyncIterator]().next()).value).toBe("still here");
  expect(s.connections).toBe(connects);
  proc.endInput();
  expect((await proc.exit).code).toBe(0);
  await removeRunnerRow("other-box");
  await removeRunnerRow("kept-box");
});

test("a host with several keys shows the pinned key's type, so an unchanged pin has nothing to re-pin", async () => {
  const { cookie } = await t.signUpUser();
  // The host offers Ed25519 and ECDSA; the runner trusted its ECDSA key.
  const s = await sshHost({ moreHostKeys: [hostKeyB] });
  await addRunner(cookie, { host: "127.0.0.1", port: s.port, user: "ubuntu", name: "multi-box" });
  await t.sql`update runners set ssh_host_key = ${opensshFingerprint(hostKeyB)} where name = 'multi-box'`;
  await t.app.runners.reload();

  const offered = await post(cookie, "/api/runners/multi-box/host-key");
  expect(offered.json()).toEqual(fingerprintOf(hostKeyB));
  const repin = await post(cookie, "/api/runners/multi-box/repin", {
    sha256: fingerprintOf(hostKeyB).sha256,
    acknowledged: true,
  });
  expect(repin.statusCode).toBe(409);
  expect(repin.json().error.code).toBe("host_key_unchanged");
  expect((await keyRow("multi-box"))?.ssh_host_key).toBe(opensshFingerprint(hostKeyB));
  await removeRunnerRow("multi-box");
});

test("rekey replaces the sealed key, destroys the old one and keeps the runner, its agents and the pinned host key", async () => {
  const { cookie } = await t.signUpUser();
  const s = await sshHost();
  const before = await connectedRunner(cookie, "rekey-box", s);
  const old = await keyRow("rekey-box");
  if (!old?.ssh_key_enc) throw new Error("no sealed key");
  const oldBlob = Buffer.from(old.ssh_key_enc);
  const oldPrivate = t.app.vault.open(oldBlob, old.id);
  const agent = await t.seedAgent({ handle: "on-rekey" });
  await t.sql`update config_documents set content = ${yamlOf("rekey-box")} where owner_kind = 'agent' and owner_id = ${agent.id} and name = 'agent.yaml'`;

  const res = await post(cookie, "/api/runners/rekey-box/rekey");

  expect(res.statusCode).toBe(200);
  const { publicKey } = res.json();
  expect(Object.keys(res.json())).toEqual(["publicKey"]);
  expect(publicKey).toMatch(/^ssh-ed25519 [A-Za-z0-9+/=]+ brownie-rekey-box$/);
  expect(publicKey).not.toBe(before.publicKey);
  const row = await keyRow("rekey-box");
  if (!row?.ssh_key_enc) throw new Error("no sealed key");
  // Same row, same pin; the old blob is gone and the new one opens only under the row id, as the new public key.
  expect(row.id).toBe(old.id);
  expect(row.ssh_host_key).toBe(old.ssh_host_key);
  expect(row.ssh_key_enc.equals(oldBlob)).toBe(false);
  const fresh = t.app.vault.open(row.ssh_key_enc, row.id);
  expect(fresh).not.toBe(oldPrivate);
  expect(() =>
    t.app.vault.open(row.ssh_key_enc as Buffer, "00000000-0000-4000-8000-000000000000"),
  ).toThrow(VaultError);
  const parsed = ssh2.utils.parseKey(fresh);
  if (parsed instanceof Error) throw parsed;
  expect(`${parsed.type} ${parsed.getPublicSSH().toString("base64")}`).toBe(
    publicKey.split(" ").slice(0, 2).join(" "),
  );
  expect((await detailOf(cookie, "rekey-box")).connection.publicKey).toBe(publicKey);
  // The agent still names the runner, which is still there.
  expect(
    await t.sql`select 1 from config_documents where owner_id = ${agent.id} and content like '%rekey-box%'`,
  ).toHaveLength(1);
  expect(await t.sql`select 1 from runners where name = 'rekey-box'`).toHaveLength(1);
  // The response and the runner's pages never carry a private key.
  for (const line of fresh
    .split("\n")
    .filter((l) => l && !l.startsWith("-----"))
    .slice(1))
    expect(res.body).not.toContain(line);

  // The new key is the one the host must authorize; connecting with it then works with no fingerprint step.
  s.authorize(publicKey);
  expect(
    ((await post(cookie, "/api/runners/rekey-box/connect")).json() as { state: string }).state,
  ).toBe("ready");
  await removeRunnerRow("rekey-box");
});

test("rekey drops the live connection and the runner reads Not connected", async () => {
  const { cookie } = await t.signUpUser();
  const s = await sshHost();
  await connectedRunner(cookie, "drop-box", s);
  const live = t.app.runners.get("drop-box")?.connection;
  if (!live) throw new Error("no live runner");
  const proc = live.spawn(["/bin/sleep", "60"], { env: {}, cwd: "/" });
  expect((await live.run(["/bin/echo", "hi"])).stdout).toBe("hi\n");
  await checkedDetail(cookie, "drop-box");

  expect((await post(cookie, "/api/runners/drop-box/rekey")).statusCode).toBe(200);

  // Every process on the old connection ended and it can run nothing more.
  expect((await proc.exit).code).not.toBe(0);
  await expect(live.run(["/bin/echo", "hi"])).rejects.toThrow();
  expect(await listed(cookie, "drop-box")).toMatchObject({
    status: "unavailable",
    reason: RUNNER_NOT_CONNECTED,
  });
  expect((await detailOf(cookie, "drop-box")).checks).toEqual([]);
  // The host isn't contacted again until Connect: the old key isn't tried with the new row.
  const seen = s.connections;
  await t.app.runners.reload();
  expect(s.connections).toBe(seen);
  await removeRunnerRow("drop-box");
});

test("connect with a pinned host key connects without a fingerprint step and a runner with no pin is refused", async () => {
  const { cookie } = await t.signUpUser();
  const s = await sshHost();
  const added = await addRunner(cookie, {
    host: "127.0.0.1",
    port: s.port,
    user: "ubuntu",
    name: "pin-box",
  });
  s.authorize(added.json().publicKey);

  // Never trusted: nothing to connect with, and the host was not contacted.
  const refused = await post(cookie, "/api/runners/pin-box/connect");
  expect(refused.statusCode).toBe(409);
  expect(refused.json().error).toMatchObject({
    code: "no_host_key",
    message: NO_HOST_KEY_TRUSTED("pin-box"),
  });
  expect(s.connections).toBe(0);

  const offered = (await post(cookie, "/api/runners/pin-box/host-key")).json();
  await post(cookie, "/api/runners/pin-box/trust", { sha256: offered.sha256 });
  const { publicKey } = (await post(cookie, "/api/runners/pin-box/rekey")).json();
  s.authorize(publicKey);

  const res = await post(cookie, "/api/runners/pin-box/connect");

  expect(res.statusCode).toBe(200);
  expect(res.json()).toEqual({ state: "ready" });
  expect((await listed(cookie, "pin-box")).reason).not.toBe(RUNNER_NOT_CONNECTED);
  // A pinned runner whose host refuses the key reports why, as trust does.
  s.authorize(ed25519KeyPair().public);
  await post(cookie, "/api/runners/pin-box/rekey");
  const refusedKey = await post(cookie, "/api/runners/pin-box/connect");
  expect(refusedKey.json()).toEqual({
    state: "unreachable",
    reason: expect.stringContaining("refused the key"),
  });
  await removeRunnerRow("pin-box");
});

test("rekey of a this-machine runner is 400 and of an unknown runner 404", async () => {
  const { cookie } = await t.signUpUser();

  expect((await post(cookie, "/api/runners/this-machine-docker/rekey")).statusCode).toBe(400);
  expect((await post(cookie, "/api/runners/no-such-box/rekey")).statusCode).toBe(404);
  expect((await post(cookie, "/api/runners/this-machine-docker/connect")).statusCode).toBe(400);
  expect((await post(cookie, "/api/runners/no-such-box/connect")).statusCode).toBe(404);
});

test("a runner whose sealed key can't be opened shows the unreadable-key reason", async () => {
  const { cookie } = await t.signUpUser();
  const s = await sshHost();
  await connectedRunner(cookie, "broken-box", s);
  const row = await keyRow("broken-box");
  // A key sealed under another row's id: the vault refuses it here.
  const foreign = t.app.vault.seal("not a key", "00000000-0000-4000-8000-000000000000");
  await t.sql`update runners set ssh_key_enc = ${foreign} where name = 'broken-box'`;
  await t.app.runners.reload();

  const state = t.app.runners.get("broken-box")?.connection.state;

  expect(row).toBeDefined();
  expect(state).toEqual({
    state: "unreachable",
    reason: "Brownie can't read broken-box's SSH key. Open the runner to make a new one.",
  });
  await removeRunnerRow("broken-box");
});

test("a machine whose uname -s isn't Linux fails the linux row, and the runner can't be used", async () => {
  const { cookie } = await t.signUpUser();
  const s = await sshHost();
  const shell = s.exec;
  s.exec = (command, channel, script) => {
    if (!script.includes("uname")) return shell(command, channel, script);
    channel.write("Darwin\n");
    channel.exit(0);
    channel.end();
  };
  const { name } = await connectedRunner(cookie, "mac-box", s);

  const detail = await checkedDetail(cookie, name);

  expect(detail.checks.find((c: { id: string }) => c.id === "linux")).toMatchObject({
    status: "failed",
    title: SSH_NEEDS_LINUX,
  });
  expect(detail).toMatchObject({ status: "unreachable", reason: SSH_NEEDS_LINUX });
  expect(t.app.runners.status(name)).toEqual({ state: "unreachable", reason: SSH_NEEDS_LINUX });
  await removeRunnerRow(name);
});

test("a connected SSH Docker runner is offered in the runner field and no runner reads the S1 reason", async () => {
  const { cookie } = await t.signUpUser();
  // Its rows all pass: the fake host has no Docker to check (the rows are checks.test.ts's).
  vi.spyOn(DockerIsolation.prototype, "check").mockImplementation(async () =>
    ["connection", "linux", "docker", "ssh_forwarding", "fuse", "server_address"].map((id) => ({
      id,
      name: id,
      status: "ok" as const,
      title: id,
    })),
  );
  const s = await sshHost();
  await addRunner(cookie, { host: "127.0.0.1", port: s.port, user: "ubuntu", name: "new-box" });
  const s2 = await sshHost();
  await connectedRunner(cookie, "linux-box", s2);
  await checkedDetail(cookie, "linux-box");

  const list = (
    await t.app.inject({ method: "GET", url: "/api/runners", headers: { cookie } })
  ).json();
  const item = (n: string) => list.runners.find((r: { name: string }) => r.name === n);
  // One never connected reads "Not connected"; a connected one whose checks pass can run agents.
  expect(item("new-box")).toMatchObject({ status: "unavailable", reason: RUNNER_NOT_CONNECTED });
  expect(item("linux-box")).toMatchObject({ status: "ready" });
  expect(item("linux-box")).not.toHaveProperty("reason");
  expect(t.app.runners.status("linux-box")).toEqual({ state: "ready" });
  await removeRunnerRow("new-box");
  await removeRunnerRow("linux-box");
});

test("no runner reads a held reason: a connected SSH Host runner is offered in the runner field", async () => {
  const { cookie } = await t.signUpUser();
  // Its rows all pass (the rows themselves are ssh-host.test.ts's).
  vi.spyOn(SshHostIsolation.prototype, "check").mockImplementation(async () =>
    ["connection", "linux", "fusermount", "mindmount", "node", "glibc", "server_address"].map(
      (id) => ({ id, name: id, status: "ok" as const, title: id }),
    ),
  );
  const s = await sshHost();
  await connectedRunner(cookie, "host-gpu", s, "host");
  await checkedDetail(cookie, "host-gpu");

  const list = (
    await t.app.inject({ method: "GET", url: "/api/runners", headers: { cookie } })
  ).json();
  const item = list.runners.find((r: { name: string }) => r.name === "host-gpu");
  expect(item).toMatchObject({
    status: "ready",
    capabilities: { sandboxed: false, home: "owned" },
  });
  expect(item).not.toHaveProperty("reason");
  expect(t.app.runners.status("host-gpu")).toEqual({ state: "ready" });
  await removeRunnerRow("host-gpu");
});

test.each(["host-key", "trust", "repin"])(
  "POST /api/runners/this-machine-docker/%s is refused",
  async (action) => {
    const { cookie } = await t.signUpUser();
    const res = await t.app.inject({
      method: "POST",
      url: `/api/runners/this-machine-docker/${action}`,
      headers: { cookie },
      payload: { sha256: "SHA256:x", acknowledged: true },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("this_machine_runner");
  },
);

test.each(["host", "docker"])("Brownie restarts with a saved SSH %s runner", async (isolation) => {
  const own = await makeTestApp();
  try {
    await own.sql`insert into runners (name, connection, isolation, ssh_host, ssh_user)
      values ('saved-box', 'ssh', ${isolation}, 'saved-box.lan', 'ubuntu')`;
    await own.app.close();

    const restarted = await own.reopen();

    expect(restarted.app.runners.get("saved-box")?.isolation.kind).toBe(isolation);
  } finally {
    await own.close();
  }
});
