import { schema } from "@brownie/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { ev, FakeDriver } from "../agents/testing/fake-driver.ts";
import { CONFIG_STALE } from "../config-docs/documents.ts";
import { avatarFile } from "../drive/layout.ts";
import { agentRecords } from "../principals/principal-store.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { FakeDockerClient } from "../runtime/docker/testing/fake-docker.ts";
import { makeTestApp, runtimeOf } from "../test/helpers.ts";
import { UNKNOWN_REF } from "../test/principals.ts";

/** Spec §8.3, §13.3a: `GET /api/agents/:ref/config`, `PUT …/configure` and the avatar. Needs Postgres. */

let t: Awaited<ReturnType<typeof makeTestApp>>;
let cookie: string;
const driver = new FakeDriver();
beforeAll(async () => {
  const docker = new FakeDockerClient();
  docker.runtimes = ["runc", "sysbox-runc"];
  t = await makeTestApp({ harnesses: { claude: { driver } }, docker });
  await t.seedAgent();
  cookie = (await t.signUpUser({ handle: "or" })).cookie;
});
afterAll(() => t.close());

type Files = Record<string, { content: string | null; hash: string | null }>;
const call = (method: "GET" | "POST" | "PUT", url: string, payload?: Record<string, unknown>) =>
  t.app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });
const url = async (handle = "dev") => `/api/agents/${await t.refOf(handle)}/config`;
const get = async (handle = "dev") => call("GET", await url(handle));
const files = async (handle = "dev"): Promise<Files> => (await get(handle)).json().files;
/** Configure with files only. */
const put = async (changes: Record<string, unknown>, handle = "dev") =>
  call("PUT", `/api/agents/${await t.refOf(handle)}/configure`, { files: changes });
/** A change to one file from what is on disk now. */
const edit = async (file: string, content: string, handle = "dev") => {
  const base = (await files(handle))[file]?.hash ?? null;
  return { [file]: { content, baseHash: base } };
};
const yamlOf = async (more: Record<string, unknown> = {}) => {
  const y = JSON.parse((await files())["agent.yaml"]?.content ?? "{}");
  return JSON.stringify({
    harness: y.harness,
    runner: y.runner,
    credential: y.credential,
    ...more,
  });
};

const SECRET = "sk-ant-SECRET0123456789";
const KEY = "sk-ant-PASTEDKEY0123456789";

describe("GET", () => {
  test("the files with their hashes, no issues, and the resolved run settings with their sources", async () => {
    const r = await get();
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body.files["agent.yaml"]).toEqual({
      content: expect.stringContaining('"runner":"this-machine-host"'),
      hash: expect.any(String),
    });
    expect(body.files["persona.md"]).toEqual({
      content: "# Test agent\n",
      hash: expect.any(String),
    });
    expect(body.files["mcp.json"]).toEqual({ content: null, hash: null });
    expect(body.issues).toEqual([]);
    expect(body.effective.values).toMatchObject({ runner: { name: "this-machine-host" } });
    expect(body.effective.sources).toEqual(expect.any(Object));
    expect(body.status).toBeNull();
  });

  test("carries the host's Sysbox support, read from the daemon", async () => {
    expect((await get()).json().host).toEqual({
      sysbox: "present",
      defaultImage: expect.stringMatching(/^ghcr\.io\/runbrownie\/brownie\/base:/),
    });
  });

  test("an unknown agent is 404", async () => {
    expect((await call("GET", `/api/agents/${UNKNOWN_REF}/config`)).statusCode).toBe(404);
  });
});

describe("PUT configure, files", () => {
  test("there is no PUT …/config", async () => {
    const r = await call("PUT", await url(), { changes: {} });
    expect(r.statusCode).toBe(404);
  });

  test("saves several files at once and returns the files; the next GET shows them", async () => {
    const changes = {
      ...(await edit("agent.yaml", await yamlOf({ model: "opus" }))),
      ...(await edit("persona.md", "# Dev\nShip it.\n")),
    };
    const r = await put(changes);
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body.saved).toEqual({ projects: false, identity: false, files: true });
    expect(body.identity).toBeUndefined();
    expect(body.files["persona.md"]).toEqual({
      content: "# Dev\nShip it.\n",
      hash: expect.any(String),
    });
    // An effective change asks for a restart when idle.
    expect(body.restart).toEqual({ self: true, reports: 0 });
    expect(await files()).toEqual(body.files);
    expect((await get()).json().effective.values.model).toBe("opus");
  });

  test("a running agent: a restart is asked for, and the answer doesn't wait for it", async () => {
    await call("POST", "/api/messages", { to: [t.seededRef("dev")], body: "hi", urgent: false });
    driver.last.emit(ev.session(), ev.turn(), ev.text("ok"), ev.usage(), ev.end());
    const rt = await runtimeOf(t.app, "dev");
    await rt?.settled();
    const r = await put(await edit("agent.yaml", await yamlOf({ effort: "high" })));
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ restart: { self: true } });
  });

  test("a stale base hash is 409 config_stale with the exact copy, and writes nothing", async () => {
    const stale = await edit("persona.md", "# A\n");
    expect((await put(stale)).statusCode).toBe(200);
    const r = await put({
      "persona.md": { content: "# B\n", baseHash: stale["persona.md"]?.baseHash },
    });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toMatchObject({ code: "config_stale", message: CONFIG_STALE });
    expect((await files())["persona.md"]?.content).toBe("# A\n");
  });

  test("a file read as absent and since created is stale too", async () => {
    const created = await edit("mcp.json", '{"mcpServers":{}}');
    expect(created["mcp.json"]?.baseHash).toBeNull();
    expect((await put(created)).statusCode).toBe(200);
    const r = await put({ "mcp.json": { content: "{}", baseHash: null } });
    expect(r.statusCode).toBe(409);
    expect(r.json().error.code).toBe("config_stale");
  });

  test("two saves from the same hash: one wins, one is 409", async () => {
    const base = (await files())["persona.md"]?.hash;
    const [a, b] = await Promise.all([
      put({ "persona.md": { content: "# one\n", baseHash: base } }),
      put({ "persona.md": { content: "# two\n", baseHash: base } }),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
    const winner = a.statusCode === 200 ? a : b;
    expect((await files())["persona.md"]).toEqual(winner.json().files["persona.md"]);
  });

  test("an invalid config is 400 config_invalid with issues, echoes no value, and writes nothing (all or none)", async () => {
    const before = await files();
    const r = await put({
      ...(await edit("agent.yaml", await yamlOf({ [KEY]: 1, model: `${SECRET}!` }))),
      ...(await edit("persona.md", "# never written\n")),
    });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.code).toBe("config_invalid");
    const issues: { message: string; path?: string }[] = r.json().error.issues;
    expect(issues.length).toBeGreaterThan(0);
    // No value is echoed anywhere; an unknown key is only the issue's path (token shapes redacted), never its message.
    expect(r.body).not.toContain(SECRET);
    expect(issues.find((i) => i.path === "[redacted]")).toMatchObject({
      message: "Unknown field.",
    });
    expect(r.body).not.toContain(KEY);
    expect(await files()).toEqual(before);
  });

  test.each([
    ["env", { env: { "sk-proj-AbCdEf123": "x" } }],
    ["secrets", { secrets: { "sk-proj-AbCdEf123": "GH" } }],
  ])("a token as a name in %s: 400 whose body never carries it", async (map, y) => {
    const r = await put(await edit("agent.yaml", await yamlOf(y)));
    expect(r.statusCode).toBe(400);
    const issues: { message: string; path?: string }[] = r.json().error.issues;
    expect(issues.map((i) => i.path)).toEqual([map]);
    expect(r.body).not.toContain("AbCdEf123");
  });

  test("a credential that doesn't exist is 400 config_invalid", async () => {
    const r = await put(await edit("agent.yaml", await yamlOf({ credential: "ghost" })));
    expect(r.statusCode).toBe(400);
    expect(r.json().error.code).toBe("config_invalid");
  });

  test("a human can change the runner (Task 27)", async () => {
    const r = await put(await edit("agent.yaml", await yamlOf({ runner: "this-machine-docker" })));
    expect(r.statusCode).toBe(200);
    expect((await get()).json().effective.values.runner.name).toBe("this-machine-docker");
    // Put it back: the other tests share this agent.
    const back = await put(await edit("agent.yaml", await yamlOf({ runner: "this-machine-host" })));
    expect(back.statusCode).toBe(200);
  });

  test("the old changes body and an unknown file are 400", async () => {
    const configureUrl = `/api/agents/${await t.refOf("dev")}/configure`;
    expect((await call("PUT", configureUrl, { changes: {} })).statusCode).toBe(400);
    expect((await put({ "secrets.env": { content: "", baseHash: null } })).statusCode).toBe(400);
  });

  test("a spawned agent can't be configured", async () => {
    await t.seedAgent({ handle: "kid" });
    const [lead] = await agentRecords(t.db, SYSTEM, eq(schema.principals.handle, "dev"));
    // A spawned agent always reports to its spawner (agents_manager).
    await t.db
      .update(schema.agents)
      .set({ kind: "ephemeral", reportsTo: lead?.id })
      .where(eq(schema.agents.id, sql`(select id from principals where handle = ${"kid"})`));
    const r = await put(await edit("persona.md", "# kid\n", "kid"), "kid");
    expect(r.statusCode).toBe(409);
    expect(r.json().error.code).toBe("ephemeral_agent");
  });

  test("an archived agent can't be configured: 409 agent_archived", async () => {
    await t.seedAgent({ handle: "gone" });
    const body = await edit("persona.md", "# gone\n", "gone");
    await t.db
      .update(schema.agents)
      .set({ archivedAt: new Date() })
      .where(eq(schema.agents.id, sql`(select id from principals where handle = ${"gone"})`));
    const r = await put(body, "gone");
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toMatchObject({
      code: "agent_archived",
      message: "Unarchive @gone to change it.",
    });
  });
});

test("there is no PATCH of an agent (404); Configure's identity refuses runner, credential or projects (400)", async () => {
  const before = await files();
  const ref = await t.refOf("dev");
  const patch = await t.app.inject({
    method: "PATCH",
    url: `/api/agents/${ref}`,
    headers: { cookie },
    payload: { displayName: "X" },
  });
  expect(patch.statusCode).toBe(404);
  for (const extra of [
    { runner: "this-machine-docker" },
    { credential: "work" },
    { projects: ["app"] },
  ]) {
    const r = await t.app.inject({
      method: "PUT",
      url: `/api/agents/${ref}/configure`,
      headers: { cookie },
      payload: { identity: { ...extra, version: "v" } },
    });
    expect(r.statusCode, JSON.stringify(extra)).toBe(400);
  }
  expect(await files()).toEqual(before);
});

describe("GET /api/agents/:ref/avatar.svg", () => {
  const SVG = "<svg xmlns='http://www.w3.org/2000/svg'/>";
  const avatarUrl = async (handle = "dev") => `/api/agents/${await t.refOf(handle)}/avatar.svg`;

  test("serves the agent's config/avatar.svg locked down, with its version as the ETag", async () => {
    const file = avatarFile(await t.refOf("dev"));
    await t.drive.write(file, Buffer.from(SVG));
    try {
      const r = await call("GET", await avatarUrl());
      expect(r.statusCode).toBe(200);
      expect(r.headers["content-type"]).toMatch(/^image\/svg\+xml/);
      expect(r.headers["x-content-type-options"]).toBe("nosniff");
      expect(r.headers["content-security-policy"]).toBe(
        "default-src 'none'; style-src 'unsafe-inline'; sandbox; frame-ancestors 'none'",
      );
      expect(r.headers["cache-control"]).toBe("private, max-age=60");
      const version = (await call("GET", `/api/agents/${await t.refOf("dev")}`)).json().agent
        .avatarVersion;
      expect(r.headers.etag).toBe(`"${version}"`);
      expect(r.body).toBe(SVG);
    } finally {
      await t.drive.remove(file);
    }
  });

  test("no avatar is 404 avatar_not_found; an unknown agent is 404", async () => {
    const r = await call("GET", await avatarUrl());
    expect(r.statusCode).toBe(404);
    expect(r.json().error.code).toBe("avatar_not_found");
    expect((await call("GET", `/api/agents/${UNKNOWN_REF}/avatar.svg`)).statusCode).toBe(404);
  });

  test("needs a session", async () => {
    const r = await t.app.inject({ method: "GET", url: await avatarUrl() });
    expect(r.statusCode).toBe(401);
  });
});

describe("PUT configure", () => {
  const configureUrl = async () => `/api/agents/${await t.refOf("dev")}/configure`;
  const configure = async (payload: Record<string, unknown>) =>
    call("PUT", await configureUrl(), payload);

  test("GET carries the identity values and their version; one PUT saves identity and files", async () => {
    const { identity } = (await get()).json();
    expect(identity).toEqual({
      values: expect.objectContaining({ displayName: expect.any(String), handle: "dev" }),
      version: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    const r = await configure({
      identity: { displayName: "Dev Configured", version: identity.version },
      files: await edit("persona.md", "# Dev\nConfigured.\n"),
    });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({
      agent: { displayName: "Dev Configured" },
      saved: { projects: false, identity: true, files: true },
      restart: { self: true, reports: expect.any(Number) },
    });
    const next = (await get()).json().identity;
    expect(next.version).not.toBe(identity.version);
    expect(r.json().identity).toEqual(next);
  });

  test("a stale identity version is 409 config_stale with the stale copy", async () => {
    const r = await configure({ identity: { displayName: "Nope", version: "0".repeat(64) } });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toMatchObject({ code: "config_stale", message: CONFIG_STALE });
  });

  const projectId = async (name: string) =>
    (await call("POST", "/api/projects", { name })).json().project.id as string;

  test("projects alone: saved, answered as they are now, and nothing restarts", async () => {
    const id = await projectId("Brownie");
    const r = await configure({ projects: { add: [id], remove: [] } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({
      saved: { projects: true, identity: false, files: false },
      projects: [{ id, agents: [{ ref: await t.refOf("dev") }] }],
      restart: { self: false, reports: 0 },
    });
    expect(r.json().failed).toBeUndefined();
    const removed = await configure({ projects: { add: [], remove: [id] } });
    expect(removed.json().projects).toMatchObject([{ id, agents: [] }]);
  });

  test("empty lists and nothing else, an id in both, and 101 ids are 400", async () => {
    const id = await projectId("Mindmount");
    const many = Array.from({ length: 101 }, () => id);
    for (const projects of [
      { add: [], remove: [] },
      { add: [id], remove: [id] },
      { add: many, remove: [] },
    ])
      expect(
        (await configure({ projects })).statusCode,
        JSON.stringify(projects).slice(0, 80),
      ).toBe(400);
  });

  test("a body with neither part, or an unknown key, is 400", async () => {
    expect((await configure({})).statusCode).toBe(400);
    expect((await configure({ identity: { version: "x" }, extra: 1 })).statusCode).toBe(400);
  });
});
