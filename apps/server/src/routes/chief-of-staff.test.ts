import { randomUUID } from "node:crypto";
import { schema } from "@brownie/db";
import { createFakeCodex } from "@brownie/harness/testing";
import { refOf } from "@brownie/shared";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test, vi } from "vitest";
import { parse } from "yaml";
import { agentDoc, docAt } from "../agents/testing/config-agents.ts";
import { chiefHandle, chiefOfStaffId } from "../chief-of-staff/chief-of-staff-service.ts";
import { welcomeText } from "../chief-of-staff/welcome.ts";
import { HOST_RUNNERS_OFF } from "../config.ts";
import { NO_DOCKER_ENGINE } from "../runners/registry.ts";
import { FakeDockerClient } from "../runtime/docker/testing/fake-docker.ts";
import { makeTestApp } from "../test/helpers.ts";

type T = Awaited<ReturnType<typeof makeTestApp>>;
let t: T | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

/** An app with a Docker that answers (or not) and one credential named "work". */
async function setup(o: { docker?: boolean; allowLocal?: boolean; defaultRunner?: string } = {}) {
  const docker = new FakeDockerClient();
  if (o.docker === false) docker.down = new Error("Cannot connect to the Docker daemon");
  t = await makeTestApp({
    docker,
    env: { BROWNIE_ALLOW_HOST_RUNNERS: String(o.allowLocal ?? true) },
  });
  if (o.defaultRunner) useDefaultRunner(t, o.defaultRunner);
  const credId = randomUUID();
  await t.db.insert(schema.credentials).values({
    id: credId,
    name: "work",
    harness: "claude",
    kind: "oauth_token",
    valueEnc: t.app.vault.seal("tok", `credentials:${credId}`),
  });
  return t;
}

/** The team's default runner, as the settings read it live: the Chief of Staff starts on it. */
function useDefaultRunner(app: T, name: string) {
  const settings = app.app.teamSettings;
  const read = settings.get.bind(settings);
  vi.spyOn(settings, "get").mockImplementation(() => ({ ...read(), defaultRunner: name }));
}

const start = (app: T, cookie: string, body: Record<string, unknown> = {}) =>
  app.app.inject({
    method: "POST",
    url: "/api/me/chief-of-staff",
    headers: { cookie },
    payload: { displayName: "Chief of Staff", credential: "work", ...body },
  });

const chiefRows = (app: T) =>
  app.db.select().from(schema.agents).where(eq(schema.agents.chiefOfStaff, true));

describe("create", () => {
  test("creates one Chief of Staff reporting to the signed-in human, with the id derived from their user id", async () => {
    const app = await setup();
    const or = await app.signUpUser({ handle: "or" });
    const ana = await app.signUpUser({ handle: "ana" });
    const res = await start(app, or.cookie);
    expect(res.statusCode).toBe(201);
    const { agent } = res.json();
    expect(agent).toMatchObject({
      handle: "or-chief-of-staff",
      displayName: "Chief of Staff",
      chiefOfStaff: true,
      kind: "persistent",
      runner: { name: "this-machine-docker", label: "This machine (Docker)" },
      reportsTo: { kind: "human", handle: "or", ref: or.user.ref },
    });
    // The face is known before creation, and it is the same for the same human.
    expect(agent.ref).toBe(refOf(chiefOfStaffId(or.user.id)));
    const [row] = await chiefRows(app);
    expect(row).toMatchObject({ id: chiefOfStaffId(or.user.id), reportsTo: or.user.id });
    // Its config is built in: the runner chosen at create, no kits, no profile.
    const yaml = parse(await agentDoc(docAt(app.db, agent.ref, "agent.yaml")));
    expect(yaml).toMatchObject({ credential: "work", runner: "this-machine-docker", kits: [] });
    // Onboarding is done for the owner who started it, and for nobody else.
    const onboarding = async (id: string) =>
      (await app.db.select().from(schema.users).where(eq(schema.users.id, id)))[0]?.onboarding;
    expect(await onboarding(or.user.id)).toBe("done");
    expect(await onboarding(ana.user.id)).toBe("pending");
    // The other human gets their own, never the first one's.
    const other = (await start(app, ana.cookie)).json().agent;
    expect(other).toMatchObject({ handle: "ana-chief-of-staff", reportsTo: { handle: "ana" } });
    expect(other.ref).not.toBe(agent.ref);
  });

  test("a second create is 409 chief_of_staff_exists", async () => {
    const app = await setup();
    const { cookie } = await app.signUpUser({ handle: "or" });
    expect((await start(app, cookie)).statusCode).toBe(201);
    const again = await start(app, cookie, { displayName: "Another name" });
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe("chief_of_staff_exists");
    expect(await chiefRows(app)).toHaveLength(1);
  });

  test("two creates at once leave exactly one Chief of Staff; the other is 409 chief_of_staff_exists", async () => {
    const app = await setup();
    const { cookie } = await app.signUpUser({ handle: "or" });
    // Two tabs press Start together, with different names so the handle can't be what refuses the second.
    const [a, b] = await Promise.all([
      start(app, cookie, { displayName: "Alpha" }),
      start(app, cookie, { displayName: "Beta" }),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([201, 409]);
    const loser = a.statusCode === 409 ? a : b;
    expect(loser.json().error.code).toBe("chief_of_staff_exists");
    expect(await chiefRows(app)).toHaveLength(1);
    const principals = await app.db.select().from(schema.principals);
    expect(principals.filter((p) => p.handle.startsWith("or-"))).toHaveLength(1);
  });

  test("a principal already holding the derived id (another process won the race) is 409 chief_of_staff_exists, not a 500", async () => {
    const app = await setup();
    const { cookie, user } = await app.signUpUser({ handle: "or" });
    const id = chiefOfStaffId(user.id);
    // What a second process's uncommitted-then-committed create leaves visible to this one's insert.
    await app.db
      .insert(schema.principals)
      .values({ id, kind: "agent", handle: "someone-else", ref: refOf(id) });
    const res = await start(app, cookie);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("chief_of_staff_exists");
  });

  test("a failed create leaves no Chief of Staff and onboarding pending", async () => {
    const app = await setup();
    const { cookie, user } = await app.signUpUser({ handle: "or" });
    const res = await start(app, cookie, { credential: "no-such-credential" });
    expect(res.statusCode).toBe(400);
    expect(await chiefRows(app)).toHaveLength(0);
    const [u] = await app.db.select().from(schema.users).where(eq(schema.users.id, user.id));
    expect(u?.onboarding).toBe("pending");
    // The same human can try again.
    expect((await start(app, cookie)).statusCode).toBe(201);
  });

  test("a rejected credential is 422 credential_rejected: nothing created, onboarding stays pending", async () => {
    const app = await setup();
    const { cookie, user } = await app.signUpUser({ handle: "or" });
    await app.db
      .update(schema.credentials)
      .set({ rejectedAt: new Date(), lastError: "invalid x-api-key" })
      .where(eq(schema.credentials.name, "work"));
    const res = await start(app, cookie);
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toMatchObject({
      code: "credential_rejected",
      message: "That AI account was rejected. Choose another account.",
    });
    expect(await chiefRows(app)).toHaveLength(0);
    const principals = await app.db.select().from(schema.principals);
    expect(principals.filter((p) => p.handle.startsWith("or-"))).toHaveLength(0);
    const [u] = await app.db.select().from(schema.users).where(eq(schema.users.id, user.id));
    expect(u?.onboarding).toBe("pending");
  });

  test("a signed-out create is 401", async () => {
    const app = await setup();
    const res = await app.app.inject({
      method: "POST",
      url: "/api/me/chief-of-staff",
      payload: { displayName: "Chief of Staff", credential: "work" },
    });
    expect(res.statusCode).toBe(401);
    expect(await chiefRows(app)).toHaveLength(0);
  });
});

describe("a credential and harness that disagree", () => {
  const nothingCreated = async (app: T, user: { id: string }) => {
    expect(await chiefRows(app)).toHaveLength(0);
    const [u] = await app.db.select().from(schema.users).where(eq(schema.users.id, user.id));
    expect(u?.onboarding).toBe("pending");
  };
  const addCredential = async (app: T, name: string, harness: "claude" | "codex") => {
    const id = randomUUID();
    await app.db.insert(schema.credentials).values({
      id,
      name,
      harness,
      kind: harness === "codex" ? "api_key" : "oauth_token",
      valueEnc: app.app.vault.seal("tok", `credentials:${id}`),
    });
  };

  test("a Claude credential with harness codex (both installed) is 400 config_invalid with the plain sentence, nothing created", async () => {
    const codex = createFakeCodex({ scenario: { onTurn: [] } });
    try {
      await mismatch(codex.bin);
    } finally {
      codex.cleanup();
    }
  });

  const mismatch = async (codexBin: string) => {
    // The default runner, This machine (Docker), is ready on a Docker that answers.
    t = await makeTestApp({ docker: new FakeDockerClient(), env: { BROWNIE_CODEX_BIN: codexBin } });
    await addCredential(t, "work", "claude");
    const { cookie, user } = await t.signUpUser({ handle: "or" });
    const res = await start(t, cookie, { harness: "codex" });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("config_invalid");
    expect(JSON.stringify(res.json().error)).toContain(
      "work is a Claude Code credential; @or-chief-of-staff runs on Codex.",
    );
    await nothingCreated(t, user);
  };

  test("a Codex credential with no harness, Codex not installed, is the plain harness_not_installed refusal, nothing created", async () => {
    const app = await setup();
    await addCredential(app, "codex-work", "codex");
    const { cookie, user } = await app.signUpUser({ handle: "or" });
    const res = await start(app, cookie, { credential: "codex-work" });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("harness_not_installed");
    expect(res.json().error.message).toBe("Codex isn't installed on this server.");
    await nothingCreated(app, user);
  });
});

describe("the runner", () => {
  test("the team's default runner not ready is 409 with its reason and nothing created", async () => {
    const app = await setup({ docker: false });
    const { cookie } = await app.signUpUser({ handle: "or" });
    const res = await start(app, cookie);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("docker_unavailable");
    expect(res.json().error.message).toBe(NO_DOCKER_ENGINE);
    expect(await chiefRows(app)).toHaveLength(0);
  });

  test("a team default runner that isn't sandboxed needs the risk acknowledgement, then creates on it", async () => {
    const app = await setup({ docker: false, defaultRunner: "this-machine-host" });
    const { cookie } = await app.signUpUser({ handle: "or" });
    const refused = await start(app, cookie);
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error.fields).toHaveProperty("acknowledgedRisk");
    expect(await chiefRows(app)).toHaveLength(0);
    const ok = await start(app, cookie, { acknowledgedRisk: "accepted" });
    expect(ok.statusCode).toBe(201);
    expect(ok.json().agent.runner.name).toBe("this-machine-host");
  });

  test("a team default Host runner that is turned off is 409 with its reason and nothing created", async () => {
    const app = await setup({ allowLocal: false, defaultRunner: "this-machine-host" });
    const { cookie } = await app.signUpUser({ handle: "or" });
    const res = await start(app, cookie, { acknowledgedRisk: "accepted" });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.message).toBe(HOST_RUNNERS_OFF);
    expect(await chiefRows(app)).toHaveLength(0);
  });

  test("a Codex credential on a Host runner needs Codex's own risk id: 'accepted' is refused with nothing created, 'codex-local' creates", async () => {
    const codex = createFakeCodex({ scenario: { onTurn: [] } });
    try {
      t = await makeTestApp({
        env: { BROWNIE_ALLOW_HOST_RUNNERS: "true", BROWNIE_CODEX_BIN: codex.bin },
      });
      useDefaultRunner(t, "this-machine-host");
      const credId = randomUUID();
      await t.db.insert(schema.credentials).values({
        id: credId,
        name: "work",
        harness: "codex",
        kind: "api_key",
        valueEnc: t.app.vault.seal("tok", `credentials:${credId}`),
      });
      const { cookie } = await t.signUpUser({ handle: "or" });
      const refused = await start(t, cookie, { acknowledgedRisk: "accepted" });
      // The agents' own rule (localRiskIssue) refuses it: the Chief of Staff's non-empty check isn't enough here.
      expect(refused.statusCode).toBe(400);
      expect(refused.json().error).toMatchObject({
        code: "config_invalid",
        issues: [
          {
            file: "agent.yaml",
            path: "runner",
            message: "Running Codex on a Host runner needs your explicit acknowledgement.",
          },
        ],
      });
      expect(await chiefRows(t)).toHaveLength(0);
      const ok = await start(t, cookie, { acknowledgedRisk: "codex-local" });
      expect(ok.statusCode).toBe(201);
      expect(ok.json().agent.runner.name).toBe("this-machine-host");
      expect(ok.json().agent.harness).toBe("codex");
    } finally {
      codex.cleanup();
    }
  });

  test("a sandboxed default runner creates without any acknowledgement, even with Host runners on", async () => {
    const app = await setup({ docker: true, allowLocal: true });
    const { cookie } = await app.signUpUser({ handle: "or" });
    const ok = await start(app, cookie);
    expect(ok.statusCode).toBe(201);
    expect(ok.json().agent.runner.name).toBe("this-machine-docker");
  });
});

describe("chiefHandle", () => {
  test.each([
    ["or", "Chief of Staff", [], "or-chief-of-staff"],
    ["or", "幕僚长", [], "or-chief-of-staff"],
    ["or", "Max!", [], "or-max"],
    ["or", "Chief of Staff", ["or-chief-of-staff"], "or-chief-of-staff-2"],
    ["or", "Chief of Staff", ["or-chief-of-staff", "or-chief-of-staff-2"], "or-chief-of-staff-3"],
    [
      "or",
      "A very long display name that goes on and on",
      ["or-a-very-long-display-name-that-goes-on"],
      "or-a-very-long-display-name-that-goes-2",
    ],
  ])("%s + %j with %j taken is %s", async (owner, name, taken, want) => {
    const got = await chiefHandle(owner, name, async (h) => taken.includes(h));
    expect(got).toBe(want);
    expect(got.length).toBeLessThanOrEqual(40);
  });
});

describe("the welcome", () => {
  const welcomeTo = async (app: T, userId: string) =>
    (await app.db.select().from(schema.messages).where(eq(schema.messages.toId, userId)))[0];
  /** The starter rows the owner's chat with their Chief of Staff offers now (spec §8). */
  const startersOf = async (app: T, owner: { cookie: string; user: { id: string } }) => {
    const r = await app.app.inject({
      method: "GET",
      url: `/api/agents/${refOf(chiefOfStaffId(owner.user.id))}/chat`,
      headers: { cookie: owner.cookie },
    });
    expect(r.statusCode).toBe(200);
    return (r.json() as { starters?: string }).starters;
  };

  test("the first human's welcome is the first-human text, from the Chief of Staff, already delivered", async () => {
    const app = await setup();
    const or = await app.signUpUser({ handle: "or" });
    const { agent } = (await start(app, or.cookie)).json();
    const row = await welcomeTo(app, or.user.id);
    expect(row).toMatchObject({
      kind: "message",
      fromId: chiefOfStaffId(or.user.id),
      toId: or.user.id,
      recipientIds: [or.user.id],
      state: "delivered",
    });
    expect(row?.body).toBe(welcomeText({ otherAgents: [] }));
    expect(agent.chiefOfStaff).toBe(true);
    // An agent made after the welcome doesn't put the invited rows under a first-human welcome.
    await app.seedAgent({ handle: "later" });
    expect(await startersOf(app, or)).toBe("first");
  });

  test("the welcome counts agents visible to the owner, excluding other people's Chiefs of Staff", async () => {
    const app = await setup();
    const ana = await app.signUpUser({ handle: "ana" });
    const or = await app.signUpUser({ handle: "or" });
    await start(app, ana.cookie); // another person's Chief of Staff: never counted
    const cto = await app.seedAgent({ handle: "cto" });
    const dev = await app.seedAgent({ handle: "dev" });
    const qa = await app.seedAgent({ handle: "qa" });
    const gone = await app.seedAgent({ handle: "gone" });
    await app.db
      .update(schema.agents)
      .set({ archivedAt: new Date() })
      .where(eq(schema.agents.id, gone.id)); // archived: not here
    expect((await start(app, or.cookie)).statusCode).toBe(201);
    const row = await welcomeTo(app, or.user.id);
    expect(row?.body).toBe(
      welcomeText({
        otherAgents: [
          { handle: "cto", ref: cto.ref },
          { handle: "dev", ref: dev.ref },
          { handle: "qa", ref: qa.ref },
        ],
      }),
    );
    expect(row?.body).toContain("There are 3 agents here already");
    expect(row?.body).not.toContain("ana-chief-of-staff");
    // The starter rows agree with the welcome: the agents it counted are why they are the invited ones.
    expect(await startersOf(app, or)).toBe("invited");
  });

  test("a live temporary agent is not counted or named by the welcome or the starters", async () => {
    const app = await setup();
    const or = await app.signUpUser({ handle: "or" });
    const lead = await app.seedAgent({ handle: "lead" });
    const kid = await app.seedAgent({ handle: "lead-kid", reportsTo: lead.id });
    await app.db
      .update(schema.agents)
      .set({ kind: "ephemeral" })
      .where(eq(schema.agents.id, kid.id));
    expect((await start(app, or.cookie)).statusCode).toBe(201);
    const row = await welcomeTo(app, or.user.id);
    expect(row?.body).toBe(welcomeText({ otherAgents: [{ handle: "lead", ref: lead.ref }] }));
    expect(row?.body).not.toContain(kid.ref);
    // With the lead archived, the temporary agent alone doesn't make the starters the invited ones.
    await app.db
      .update(schema.agents)
      .set({ archivedAt: new Date() })
      .where(eq(schema.agents.id, lead.id));
    const ana = await app.signUpUser({ handle: "ana" });
    expect((await start(app, ana.cookie)).statusCode).toBe(201);
    expect((await welcomeTo(app, ana.user.id))?.body).toBe(welcomeText({ otherAgents: [] }));
    expect(await startersOf(app, ana)).toBe("first");
  });

  test("a failed create writes no welcome", async () => {
    const app = await setup();
    const or = await app.signUpUser({ handle: "or" });
    expect((await start(app, or.cookie, { credential: "no-such-credential" })).statusCode).toBe(
      400,
    );
    expect(await welcomeTo(app, or.user.id)).toBeUndefined();
  });
});

describe("the locks over REST", () => {
  test("its owner can't archive it, re-manage it or put anyone under it; a rename works", async () => {
    const app = await setup();
    const { cookie, user } = await app.signUpUser({ handle: "or" });
    const ana = await app.signUpUser({ handle: "ana" });
    const { agent } = (await start(app, cookie)).json();
    const as = (
      method: "POST" | "PUT",
      url: string,
      payload: Record<string, unknown>,
      c = cookie,
    ) => app.app.inject({ method, url, headers: { cookie: c }, payload });

    const archive = await as("POST", `/api/agents/${agent.ref}/archive`, {});
    expect(archive.statusCode).toBe(409);
    expect(archive.json().error.message).toBe("A Chief of Staff can't be archived.");

    const version = async () =>
      (
        await app.app.inject({
          method: "GET",
          url: `/api/agents/${agent.ref}/config`,
          headers: { cookie },
        })
      ).json().identity.version as string;
    const move = await as("PUT", `/api/agents/${agent.ref}/configure`, {
      identity: { reportsTo: ana.user.ref, version: await version() },
    });
    expect(move.statusCode).toBe(400);
    expect(move.json().error.message).toBe("A Chief of Staff always reports to its owner.");

    const handle = await as("PUT", `/api/agents/${agent.ref}/configure`, {
      identity: { handle: "renamed-chief", reportsTo: user.ref, version: await version() },
    });
    expect(handle.statusCode).toBe(400);
    expect(handle.json().error.message).toBe("A Chief of Staff's handle is built in.");

    const under = await as("POST", "/api/agents", {
      handle: "under-chief",
      harness: "claude",
      credential: "work",
      runner: "this-machine-docker",
      reportsTo: agent.ref,
    });
    expect(under.statusCode).toBe(400);
    expect(under.json().error.message).toBe("A Chief of Staff manages no agents.");

    const rename = await as("PUT", `/api/agents/${agent.ref}/configure`, {
      identity: { displayName: "Max", reportsTo: user.ref, version: await version() },
    });
    expect(rename.statusCode).toBe(200);

    const [row] = await chiefRows(app);
    expect(row).toMatchObject({ displayName: "Max", archivedAt: null, reportsTo: user.id });
    const names = await app.db.select().from(schema.agents);
    expect(names).toHaveLength(1);
  });
});
