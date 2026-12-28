import { randomUUID } from "node:crypto";
import type { CreatedProject, Project, Projects } from "@brownie/shared";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { DriveError } from "../drive/client.ts";
import { EVERYONE, projectFolder } from "../drive/layout.ts";
import { subjectOf } from "../drive/tokens.ts";
import { makeTestApp } from "../test/helpers.ts";

let t: Awaited<ReturnType<typeof makeTestApp>>;
let cookie: string;
let dev: { id: string; ref: string };
let qa: { id: string; ref: string };
/** The ids of each `projects_changed` since the test began. */
let events: string[][] = [];

beforeAll(async () => {
  t = await makeTestApp();
  cookie = (await t.signUpUser({ handle: "or" })).cookie;
  dev = await t.seedAgent({ handle: "dev" });
  qa = await t.seedAgent({ handle: "qa" });
  t.app.bus.subscribeAll((m) => {
    if (m.type === "projects_changed") events.push(m.ids);
  });
});
afterAll(() => t.close());
beforeEach(() => {
  events = [];
});
afterEach(() => vi.restoreAllMocks());

const call = (method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", tail: string, body?: object) =>
  t.app.inject({
    method,
    url: `/api/projects${tail}`,
    headers: { cookie },
    ...(body ? { payload: body } : {}),
  });

/** A project of its own, with the events of making it forgotten. */
async function make(name: string, agents: string[] = []): Promise<Project> {
  const res = await call("POST", "", { name, agents });
  expect(res.statusCode).toBe(201);
  events = [];
  return res.json<CreatedProject>().project;
}
const read = async (id: string) => (await call("GET", `/${id}`)).json<Project>();
const refsOf = (p: Project) => p.agents.map((a) => a.ref);

test.each([
  ["GET", "/api/projects"],
  ["GET", "/api/projects/folder?name=a"],
  ["GET", "/api/projects/x"],
  ["POST", "/api/projects"],
  ["PATCH", "/api/projects/x"],
  ["POST", "/api/projects/x/archive"],
  ["POST", "/api/projects/x/restore"],
  ["POST", "/api/projects/x/delete"],
  ["GET", "/api/projects/x/file-count"],
  ["PUT", "/api/projects/x/agents/y"],
  ["DELETE", "/api/projects/x/agents/y"],
] as const)("%s %s answers 401 without a session and to an agent's token", async (method, url) => {
  const none = await t.app.inject({ method, url });
  expect(none.statusCode).toBe(401);
  const { token } = t.app.agentTokens.mint(dev.id);
  const agent = await t.app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${token}` },
  });
  expect(agent.statusCode).toBe(401);
});

test("a new project's agent reads a note with the folder as its runner shows it, and finds the README", async () => {
  const solo = await t.seedAgent({ handle: "solo" });

  await make("Notes", [solo.ref]);

  const rows = await t.sql`select body from messages
    where to_id = ${solo.id} and notice = 'project_changed'`;
  expect(rows.map((r) => r.body)).toEqual([
    expect.stringMatching(
      / Its folder is \/\S+\/shared\/notes\/\. Put that project's files there\.$/,
    ),
  ]);
  const readme = await t.drive.read(`${projectFolder("notes")}/README.md`);
  expect(readme?.body.toString()).toMatch(/^# Notes\n/);
});

test("creating answers 201 with the project, and one event with its id", async () => {
  const res = await call("POST", "", {
    name: "Brownie",
    description: "The product.",
    agents: [dev.ref.toUpperCase()],
  });

  expect(res.statusCode).toBe(201);
  const { project, notAdded } = res.json<CreatedProject>();
  expect(notAdded).toEqual([]);
  expect(project).toMatchObject({ name: "Brownie", folder: "brownie", blocked: false });
  expect(refsOf(project)).toEqual([dev.ref]);
  expect(events).toEqual([[project.id]]);

  const listed = (await call("GET", "")).json<Projects>();
  expect(listed.projects).toContainEqual(project);
  expect(listed.everyone).toEqual({ blocked: false });
  expect(await read(project.id)).toEqual(project);
});

test("a create whose agents couldn't be added answers 201 and names them", async () => {
  const real = t.drive.setAcl.bind(t.drive);
  const subject = `user:${subjectOf(dev.id, 0)}`;
  vi.spyOn(t.drive, "setAcl").mockImplementation(async (path, entries) => {
    if (entries.some((e) => e.principal === subject)) throw new DriveError(500, "internal", "no");
    return real(path, entries);
  });

  const res = await call("POST", "", { name: "Unreachable", agents: [dev.ref] });

  expect(res.statusCode).toBe(201);
  const { project, notAdded } = res.json<CreatedProject>();
  expect(notAdded).toEqual([dev.ref]);
  expect(project.agents).toEqual([]);
  expect(events).toEqual([[project.id]]);
});

test("the folder a name would get is answered, and a name that is refused gets its error", async () => {
  await make("Atlas");
  const preview = await call("GET", `/folder?name=${encodeURIComponent("Atlas!")}`);
  expect(preview.statusCode).toBe(200);
  expect(preview.json()).toEqual({ folder: "atlas-2" });
  const taken = await call("GET", "/folder?name=atlas");
  expect(taken.statusCode).toBe(409);
  expect(taken.json().error).toMatchObject({
    code: "project_name_taken",
    message: "There's already a project called Atlas.",
  });
  expect(events).toEqual([]);
});

test("renaming and describing answer the project, with an event only when something changed", async () => {
  const { id } = await make("Borealis");

  const res = await call("PATCH", `/${id}`, { name: "Comet", description: "New." });
  expect(res.statusCode).toBe(200);
  expect(res.json()).toMatchObject({ id, name: "Comet", description: "New." });
  expect(events).toEqual([[id]]);

  events = [];
  expect((await call("PATCH", `/${id}`, { name: "Comet" })).statusCode).toBe(200);
  expect(events).toEqual([]);

  const empty = await call("PATCH", `/${id}`, {});
  expect(empty.statusCode).toBe(400);
  expect(empty.json().error.message).toBe("Give a new name or a new description.");
});

test("adding and removing an agent answer the project, with an event only when something changed", async () => {
  const { id } = await make("Delta");

  const added = await call("PUT", `/${id}/agents/${dev.ref}`);
  expect(added.statusCode).toBe(200);
  expect(refsOf(added.json<Project>())).toEqual([dev.ref]);
  expect(events).toEqual([[id]]);
  events = [];
  expect((await call("PUT", `/${id}/agents/${dev.ref}`)).statusCode).toBe(200);
  expect(events).toEqual([]);

  const removed = await call("DELETE", `/${id}/agents/${dev.ref}`);
  expect(removed.statusCode).toBe(200);
  expect(refsOf(removed.json<Project>())).toEqual([]);
  expect(events).toEqual([[id]]);
  events = [];
  expect((await call("DELETE", `/${id}/agents/${dev.ref}`)).statusCode).toBe(200);
  expect(events).toEqual([]);
});

test("archiving and restoring answer the project, with an event only when something changed", async () => {
  const project = await make("Iris", [dev.ref]);
  const { id } = project;
  const listed = async () => {
    const { projects, archived } = (await call("GET", "")).json<Projects>();
    return [projects, archived].map((group) => group.find((p) => p.id === id));
  };

  const res = await call("POST", `/${id}/archive`);
  expect(res.statusCode).toBe(200);
  const archived = res.json<Project>();
  const by = await t.refOf("or");
  // Its agent is on a Host runner, and can't open it now.
  expect(project).toMatchObject({ hostAccess: true, agents: [{ host: true }] });
  expect(archived).toEqual({
    ...project,
    hostAccess: false,
    archived: { at: expect.any(String), by },
  });
  expect(await read(id)).toEqual(archived);
  expect(await listed()).toEqual([undefined, archived]);
  expect(events).toEqual([[id]]);
  events = [];
  expect((await call("POST", `/${id}/archive`)).json()).toEqual(archived);
  expect(events).toEqual([]);

  const restored = await call("POST", `/${id}/restore`);
  expect(restored.statusCode).toBe(200);
  expect(restored.json()).toEqual(project);
  expect(await listed()).toEqual([project, undefined]);
  expect(events).toEqual([[id]]);
  events = [];
  expect((await call("POST", `/${id}/restore`)).json()).toEqual(project);
  expect(events).toEqual([]);
});

test("deleting answers 202 while it runs, and the last event comes once the project is gone", async () => {
  const project = await make("Doomed", [dev.ref]);
  const { id } = project;
  expect((await call("GET", `/${id}/file-count`)).statusCode).toBe(409);
  const archived = (await call("POST", `/${id}/archive`)).json<Project>();
  const count = await call("GET", `/${id}/file-count`);
  expect([count.statusCode, count.json()]).toEqual([200, { files: 1, more: false }]);
  events = [];
  const release = t.drive.hold("removeFolder", projectFolder("doomed"));

  const wrong = await call("POST", `/${id}/delete`, { name: "doomed" });
  expect([wrong.statusCode, wrong.json().error.code]).toEqual([422, "project_name_mismatch"]);
  const res = await call("POST", `/${id}/delete`, { name: "Doomed" });

  expect(res.statusCode).toBe(202);
  const by = await t.refOf("or");
  const running = {
    ...archived,
    deletion: { state: "running", startedAt: expect.any(String), by },
  };
  expect(res.json()).toEqual(running);
  expect(await read(id)).toEqual(running);
  expect(events).toEqual([[id]]);
  for (const refused of [
    await call("POST", `/${id}/delete`, { name: "Doomed" }),
    await call("GET", `/${id}/files`),
  ])
    expect([refused.statusCode, refused.json().error.code]).toEqual([409, "project_deleting"]);

  release();
  await vi.waitFor(() => expect(events).toEqual([[id], [id]]));
  expect((await call("GET", `/${id}`)).statusCode).toBe(404);
  expect(await t.drive.stat(projectFolder("doomed"))).toBeUndefined();
  expect((await make("Doomed")).folder).toBe("doomed");
});

test("an id that is no project's, or a ref that is no agent's, answers 404", async () => {
  const { id } = await make("Echo");
  for (const res of [
    await call("GET", `/${randomUUID()}`),
    await call("PATCH", "/nothing", { name: "Other" }),
    await call("PUT", `/${randomUUID()}/agents/${dev.ref}`),
    await call("POST", `/${randomUUID()}/archive`),
    await call("POST", `/${randomUUID()}/restore`),
    await call("POST", `/${randomUUID()}/delete`, { name: "Echo" }),
    await call("GET", `/${randomUUID()}/file-count`),
  ]) {
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe("project_not_found");
  }
  for (const res of [
    await call("PUT", `/${id}/agents/nobody`),
    await call("DELETE", `/${id}/agents/nobody`),
    await call("POST", "", { name: "Foxtrot", agents: ["nobody"] }),
  ]) {
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toEqual({ code: "agent_not_found", message: "No agent at this ref" });
  }
  expect(events).toEqual([]);
});

test("someone else's Chief of Staff answers like a ref that is no agent's", async () => {
  const { id } = await make("Golf");
  const kim = (await t.signUpUser({ handle: "kim", email: "kim@example.com" })).user;
  const chief = await t.seedAgent({ handle: "kims-chief", reportsTo: kim.id });
  await t.sql`update agents set chief_of_staff = true where id = ${chief.id}`;

  const res = await call("PUT", `/${id}/agents/${chief.ref}`);

  expect(res.statusCode).toBe(404);
  expect(res.json().error).toEqual({ code: "agent_not_found", message: "No agent at this ref" });
});

describe("a project's folder that needs repair", () => {
  test("an event goes out when it becomes blocked and when that ends, and reads say which", async () => {
    const { id, folder } = await make("Harbor", [dev.ref]);
    const place = projectFolder(folder);
    await t.drive.move(place, "/shared/harbor-elsewhere");
    await t.drive.write(`${place}/other.md`, Buffer.from("other"));

    const refused = await call("PUT", `/${id}/agents/${qa.ref}`);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.code).toBe("project_blocked");
    // Nothing changed, so this is the block's event.
    expect(events).toEqual([[id]]);
    expect((await read(id)).blocked).toBe(true);

    await t.drive.remove(`${place}/other.md`);
    await t.drive.removeFolder(place);
    events = [];
    expect((await call("PUT", `/${id}/agents/${qa.ref}`)).statusCode).toBe(200);
    // One for the end of the block and one for the agent that was added.
    expect(events).toEqual([[id], [id]]);
    expect((await read(id)).blocked).toBe(false);
  });

  test("Everyone's folder: an event goes out when it becomes blocked and when that ends, and the list says which", async () => {
    const everyone = async () => (await call("GET", "")).json<Projects>().everyone;
    await t.drive.move(EVERYONE, "/shared/everyone-elsewhere");
    await t.drive.write(`${EVERYONE}/other.md`, Buffer.from("other"));
    events = [];
    await t.app.acl.attempt([{ kind: "shared" }]);
    expect(events).toEqual([["everyone"]]);
    expect(await everyone()).toEqual({ blocked: true });

    await t.drive.removeFolder(EVERYONE);
    events = [];
    await t.app.acl.attempt([{ kind: "shared" }]);
    expect(events).toEqual([["everyone"]]);
    expect(await everyone()).toEqual({ blocked: false });
  });
});
