import { randomUUID } from "node:crypto";
import { schema } from "@brownie/db";
import { HARNESSES, refOf } from "@brownie/shared";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test, vi } from "vitest";
import { chiefOfStaffId } from "../chief-of-staff/chief-of-staff-service.ts";
import { FakeDockerClient } from "../runtime/docker/testing/fake-docker.ts";
import { makeTestApp } from "../test/helpers.ts";

type T = Awaited<ReturnType<typeof makeTestApp>>;
let t: T | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

const SECRET = "sk-ant-oat01-ONBOARDING-SECRET";

/** An app with a Docker that answers (or not) and one credential named "work". */
async function setup(o: { docker?: boolean; allowLocal?: boolean; fake?: FakeDockerClient } = {}) {
  const docker = o.fake ?? new FakeDockerClient();
  if (o.docker === false) docker.down = new Error("Cannot connect to the Docker daemon");
  t = await makeTestApp({
    docker,
    env: { BROWNIE_ALLOW_HOST_RUNNERS: String(o.allowLocal ?? true) },
  });
  const credId = randomUUID();
  await t.db.insert(schema.credentials).values({
    id: credId,
    name: "work",
    harness: "claude",
    kind: "oauth_token",
    valueEnc: t.app.vault.seal(SECRET, `credentials:${credId}`),
  });
  return t;
}

const get = (app: T, cookie: string, url: string) =>
  app.app.inject({ method: "GET", url, headers: { cookie } });
const me = async (app: T, cookie: string) => (await get(app, cookie, "/api/me")).json();
const onboarding = (app: T, cookie: string, query = "credential=work") =>
  get(app, cookie, `/api/onboarding?${query}`);
const skip = (app: T, cookie: string) =>
  app.app.inject({ method: "POST", url: "/api/onboarding/skip", headers: { cookie } });
const start = (app: T, cookie: string, displayName = "Chief of Staff") =>
  app.app.inject({
    method: "POST",
    url: "/api/me/chief-of-staff",
    headers: { cookie },
    payload: { displayName, credential: "work" },
  });

describe("the flag on /api/me", () => {
  test("a new user's /api/me says pending and chiefOfStaff null", async () => {
    const app = await setup();
    const { cookie } = await app.signUpUser({ handle: "or" });
    expect(await me(app, cookie)).toMatchObject({ onboarding: "pending", chiefOfStaff: null });
  });

  test("create sets done, and /api/me names the new Chief of Staff for its owner only", async () => {
    const app = await setup();
    const or = await app.signUpUser({ handle: "or" });
    const ana = await app.signUpUser({ handle: "ana" });
    const { agent } = (await start(app, or.cookie, "Jarvis")).json();
    expect(await me(app, or.cookie)).toMatchObject({
      onboarding: "done",
      chiefOfStaff: { ref: agent.ref, displayName: "Jarvis" },
    });
    expect(await me(app, ana.cookie)).toMatchObject({ onboarding: "pending", chiefOfStaff: null });
  });

  test("PATCH /api/me answers with the flag and the Chief of Staff too", async () => {
    const app = await setup();
    const { cookie } = await app.signUpUser({ handle: "or" });
    const res = await app.app.inject({
      method: "PATCH",
      url: "/api/me",
      headers: { cookie },
      payload: { name: "Or L" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ name: "Or L", onboarding: "pending", chiefOfStaff: null });
  });
});

describe("skip", () => {
  test("skip sets skipped for the caller only, and again is the same", async () => {
    const app = await setup();
    const or = await app.signUpUser({ handle: "or" });
    const ana = await app.signUpUser({ handle: "ana" });
    expect((await skip(app, or.cookie)).statusCode).toBe(204);
    expect((await me(app, or.cookie)).onboarding).toBe("skipped");
    expect((await skip(app, or.cookie)).statusCode).toBe(204);
    expect((await me(app, or.cookie)).onboarding).toBe("skipped");
    expect((await me(app, ana.cookie)).onboarding).toBe("pending");
  });

  test("a skipped user can still start, and skipping after that keeps done", async () => {
    const app = await setup();
    const { cookie } = await app.signUpUser({ handle: "or" });
    await skip(app, cookie);
    expect((await start(app, cookie)).statusCode).toBe(201);
    expect((await me(app, cookie)).onboarding).toBe("done");
    expect((await skip(app, cookie)).statusCode).toBe(204);
    expect((await me(app, cookie)).onboarding).toBe("done");
  });

  test("a skip landing while a create holds the lock leaves the create's done", async () => {
    const docker = new FakeDockerClient();
    const app = await setup({ fake: docker });
    const { cookie } = await app.signUpUser({ handle: "or" });
    // The create's runtime check runs inside its lock, before any write: hold it there.
    const info = docker.info.bind(docker);
    let entered!: () => void;
    const inLock = new Promise<void>((r) => {
      entered = r;
    });
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    docker.info = async () => {
      docker.info = info;
      entered();
      await gate;
      return info();
    };
    const creating = start(app, cookie);
    await inLock;
    expect((await skip(app, cookie)).statusCode).toBe(204);
    expect((await me(app, cookie)).onboarding).toBe("skipped");
    release();
    expect((await creating).statusCode).toBe(201);
    expect((await me(app, cookie)).onboarding).toBe("done");
    expect((await skip(app, cookie)).statusCode).toBe(204);
    expect((await me(app, cookie)).onboarding).toBe("done");
  });
});

describe("GET /api/onboarding", () => {
  test("the face ref equals the created agent's ref", async () => {
    const app = await setup();
    const { cookie, user } = await app.signUpUser({ handle: "or" });
    const res = await onboarding(app, cookie);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({
      chief: { ref: refOf(chiefOfStaffId(user.id)) },
      defaultName: "Chief of Staff",
      handle: "or-chief-of-staff",
    });
    const { agent } = (await start(app, cookie)).json();
    expect(agent.ref).toBe(body.chief.ref);
    expect(agent.handle).toBe(body.handle);
  });

  test("each human sees their own face, never another's", async () => {
    const app = await setup();
    const or = await app.signUpUser({ handle: "or" });
    const ana = await app.signUpUser({ handle: "ana" });
    const a = (await onboarding(app, or.cookie)).json();
    const b = (await onboarding(app, ana.cookie)).json();
    expect(a.chief.ref).toBe(refOf(chiefOfStaffId(or.user.id)));
    expect(b.chief.ref).toBe(refOf(chiefOfStaffId(ana.user.id)));
    expect(b.handle).toBe("ana-chief-of-staff");
  });

  test("?name=幕僚长 resolves to <handle>-chief-of-staff, and a taken handle shows its suffix", async () => {
    const app = await setup();
    const { cookie } = await app.signUpUser({ handle: "or" });
    const named = (q: string) => onboarding(app, cookie, `credential=work&name=${q}`);
    expect((await named(encodeURIComponent("幕僚长"))).json().handle).toBe("or-chief-of-staff");
    expect((await named("Jarvis")).json().handle).toBe("or-jarvis");
    await app.seedAgent({ handle: "or-jarvis" });
    const taken = (await named("Jarvis")).json().handle;
    expect(taken).toBe("or-jarvis-2");
    // The preview is the handle created.
    const { agent } = (await start(app, cookie, "Jarvis")).json();
    expect(agent.handle).toBe(taken);
  });

  test("options: the credential's harness, its models (none picked: the harness decides) and its efforts, the runtime", async () => {
    const app = await setup();
    const { cookie } = await app.signUpUser({ handle: "or" });
    const { options } = (await onboarding(app, cookie)).json();
    // The same list Configure suggests, so step 2 and Configure never disagree.
    const { models } = (await get(app, cookie, "/api/harnesses/claude/models")).json() as {
      models: { id: string; default?: boolean }[];
    };
    expect(models.length).toBeGreaterThan(0);
    expect(options).toEqual({
      harnesses: ["claude"],
      models,
      efforts: [...HARNESSES.claude.efforts],
      runner: expect.objectContaining({ name: "this-machine-docker", status: "ready" }),
    });
  });

  test("a create that names no model or effort stores none: the agent runs on the harness's defaults", async () => {
    const app = await setup();
    const { cookie } = await app.signUpUser({ handle: "or" });
    const made = await start(app, cookie);
    expect(made.statusCode).toBe(201);
    const ref = made.json().agent.ref as string;
    expect(made.json().agent).toMatchObject({ model: null, effort: null });
    // As stored, not only as answered.
    const listed = (await get(app, cookie, "/api/agents?ended=exclude")).json() as {
      agents: { ref: string; model: string | null; effort: string | null }[];
    };
    expect(listed.agents.find((a) => a.ref === ref)).toMatchObject({ model: null, effort: null });
  });

  test("the runner is the team's default when it is a Host runner that is on", async () => {
    const app = await setup({ docker: false });
    const settings = app.app.teamSettings;
    const read = settings.get.bind(settings);
    vi.spyOn(settings, "get").mockImplementation(() => ({
      ...read(),
      defaultRunner: "this-machine-host",
    }));
    const { cookie } = await app.signUpUser({ handle: "or" });
    expect((await onboarding(app, cookie)).json().options.runner).toMatchObject({
      name: "this-machine-host",
      label: "This machine (Host)",
      status: "ready",
      capabilities: { sandboxed: false },
    });
  });

  test("with the default runner not ready the preview is 200 with the runner unavailable, and create is still 409 with nothing created", async () => {
    const app = await setup({ docker: false });
    const { cookie } = await app.signUpUser({ handle: "or" });
    const res = await onboarding(app, cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json().options.runner).toMatchObject({
      name: "this-machine-docker",
      status: "unavailable",
      reason: "This machine has no Docker Engine.",
    });
    const made = await start(app, cookie);
    expect(made.statusCode).toBe(409);
    expect(made.json().error.code).toBe("docker_unavailable");
    expect(
      await app.db.select().from(schema.agents).where(eq(schema.agents.chiefOfStaff, true)),
    ).toHaveLength(0);
    expect((await me(app, cookie)).onboarding).toBe("pending");
  });

  test("a name over the display-name limit is 400 in the preview as in create", async () => {
    const app = await setup();
    const { cookie } = await app.signUpUser({ handle: "or" });
    const long = "x".repeat(81);
    expect((await onboarding(app, cookie, `credential=work&name=${long}`)).statusCode).toBe(400);
    expect((await start(app, cookie, long)).statusCode).toBe(400);
    expect(
      (await onboarding(app, cookie, `credential=work&name=${"x".repeat(80)}`)).statusCode,
    ).toBe(200);
  });

  test("a credential whose harness isn't installed gives no harnesses, models or efforts", async () => {
    const app = await setup();
    const { cookie } = await app.signUpUser({ handle: "or" });
    const id = randomUUID();
    await app.db.insert(schema.credentials).values({
      id,
      name: "codex-work",
      harness: "codex",
      kind: "api_key",
      valueEnc: app.app.vault.seal("k", `credentials:${id}`),
    });
    const { options } = (await onboarding(app, cookie, "credential=codex-work")).json();
    expect(options).toMatchObject({
      harnesses: [],
      models: [],
      efforts: [],
    });
  });

  test("never returns anything of the credential's value", async () => {
    const app = await setup();
    const { cookie } = await app.signUpUser({ handle: "or" });
    const res = await onboarding(app, cookie);
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(SECRET);
    expect(res.body).not.toMatch(/value|token|secret/i);
  });

  test("an unknown credential is 404 and names no other credential", async () => {
    const app = await setup();
    const { cookie } = await app.signUpUser({ handle: "or" });
    const res = await onboarding(app, cookie, "credential=nope");
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe("credential_not_found");
    expect(res.body).not.toContain("work");
  });

  test("a query without a credential is 400", async () => {
    const app = await setup();
    const { cookie } = await app.signUpUser({ handle: "or" });
    expect((await get(app, cookie, "/api/onboarding")).statusCode).toBe(400);
  });
});

test("signed out, every onboarding route is 401 and changes nothing", async () => {
  const app = await setup();
  const { cookie } = await app.signUpUser({ handle: "or" });
  for (const [method, url] of [
    ["GET", "/api/onboarding?credential=work"],
    ["POST", "/api/onboarding/skip"],
  ] as const)
    expect((await app.app.inject({ method, url })).statusCode).toBe(401);
  expect((await me(app, cookie)).onboarding).toBe("pending");
});

test("an agent's token can't read the onboarding preview", async () => {
  const app = await setup();
  await app.signUpUser({ handle: "or" });
  const agent = await app.seedAgent({ handle: "dev" });
  const { token } = app.app.agentTokens.mint(agent.id);
  const res = await app.app.inject({
    method: "GET",
    url: "/api/onboarding?credential=work",
    headers: { authorization: `Bearer ${token}` },
  });
  expect(res.statusCode).toBe(401);
  expect(res.body).not.toContain("chief");
});

test("an agent's token can't skip anyone's onboarding", async () => {
  const app = await setup();
  const { cookie } = await app.signUpUser({ handle: "or" });
  const agent = await app.seedAgent({ handle: "dev" });
  const { token } = app.app.agentTokens.mint(agent.id);
  const res = await app.app.inject({
    method: "POST",
    url: "/api/onboarding/skip",
    headers: { authorization: `Bearer ${token}` },
  });
  expect(res.statusCode).toBe(401);
  expect((await me(app, cookie)).onboarding).toBe("pending");
});
