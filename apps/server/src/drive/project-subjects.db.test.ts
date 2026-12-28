import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { insertAgent } from "../agents/testing/rows.ts";
import { createTestDb } from "../test/helpers.ts";
import { seedTestUser } from "../test/principals.ts";
import { projectSubjects, projectsOfAgent, subjectsByProject } from "./project-subjects.ts";

let t: Awaited<ReturnType<typeof createTestDb>>;

beforeAll(async () => {
  t = await createTestDb();
});
// A Chief of Staff gets every project, so one test's Chief would show up in the next.
afterEach(async () => {
  await t.sql`update agents set chief_of_staff = false where chief_of_staff`;
});
afterAll(() => t.close());

type Kind = "persistent" | "ephemeral" | "session";

/** An agent row under `reportsTo` (the test's human when omitted); returns its id. */
async function agent(kind: Kind = "persistent", reportsTo?: string): Promise<string> {
  const id = randomUUID();
  await insertAgent(t.sql, { id, handle: `a-${id}`, kind, ...(reportsTo ? { reportsTo } : {}) });
  return id;
}

/** A Chief of Staff of `owner`, its own new human when omitted (one per owner). */
async function chief(owner?: string): Promise<string> {
  const id = await agent("persistent", owner ?? (await seedTestUser(t.db, `h-${randomUUID()}`)).id);
  await t.sql`update agents set chief_of_staff = true where id = ${id}`;
  return id;
}

async function project(...assigned: string[]): Promise<string> {
  const id = randomUUID();
  await t.sql`insert into projects (id, name, name_key, folder) values (${id}, 'P', ${id}, ${id})`;
  for (const a of assigned)
    await t.sql`insert into project_agents (project_id, agent_id) values (${id}, ${a})`;
  return id;
}

const archive = (id: string) => t.sql`update agents set archived_at = now() where id = ${id}`;
const terminate = (id: string) => t.sql`update agents set terminated_at = now() where id = ${id}`;

const ids = async (projectId: string, o?: { without?: string[] }) =>
  (await projectSubjects(t.db, projectId, o)).map((s) => s.id);

test("an assigned agent and everything it spawned, at any depth and through a session, get the folder; sessions get no entry", async () => {
  const a = await agent();
  const spawned = await agent("ephemeral", a);
  const deeper = await agent("ephemeral", spawned);
  const session = await agent("session", a);
  const bySession = await agent("ephemeral", session);

  expect(await ids(await project(a))).toEqual([a, spawned, deeper, bySession].sort());
});

test("the assigned agent's manager, its persistent report and an unassigned agent don't get the folder, nor does what they spawned", async () => {
  const manager = await agent();
  const a = await agent("persistent", manager);
  const report = await agent("persistent", a);
  const other = await agent();
  for (const x of [manager, report, other]) await agent("ephemeral", x);

  expect(await ids(await project(a))).toEqual([a]);
});

test("an agent assigned to another project doesn't get this one", async () => {
  const a = await agent();
  const b = await agent();
  await project(b);

  expect(await ids(await project(a))).toEqual([a]);
});

test("an assignment of a spawned agent gives it, and what it spawned, nothing", async () => {
  const spawned = await agent("ephemeral", await agent());
  await agent("ephemeral", spawned);

  expect(await ids(await project(spawned))).toEqual([]);
});

test("a project with nobody assigned and no Chief of Staff has no subjects", async () => {
  await agent();

  expect(await ids(await project())).toEqual([]);
});

test("every Chief of Staff and what it spawned get every project; a persistent agent that reports to one doesn't", async () => {
  const c1 = await chief();
  const c2 = await chief();
  const spawned = await agent("ephemeral", c1);
  const bySession = await agent("ephemeral", await agent("session", c1));
  const report = await agent("persistent", c1);
  await agent("ephemeral", report);

  expect(await ids(await project())).toEqual([c1, c2, spawned, bySession].sort());
});

test("an archived assigned agent and what it spawned don't get the folder, though its assignment stays", async () => {
  const a = await agent();
  await agent("ephemeral", a);
  await agent("ephemeral", await agent("session", a));
  const p = await project(a);
  await archive(a);

  expect(await ids(p)).toEqual([]);
  expect(await t.sql`select 1 from project_agents where agent_id = ${a}`).toHaveLength(1);
});

test("an archived Chief of Staff and what it spawned don't get the folder", async () => {
  const c = await chief();
  await agent("ephemeral", c);
  await archive(c);

  expect(await ids(await project())).toEqual([]);
});

test("a disabled person's Chief of Staff and what it spawned get no project, though it is assigned; another's does", async () => {
  const owner = await seedTestUser(t.db, `h-${randomUUID()}`);
  const c = await chief(owner.id);
  await agent("ephemeral", c);
  await agent("ephemeral", await agent("session", c));
  const other = await chief();
  const p = await project(c);
  await t.sql`update users set disabled_at = now() where id = ${owner.id}`;

  expect(await ids(p)).toEqual([other]);
});

test("an ended spawned agent gets no entry", async () => {
  const a = await agent();
  const terminated = await agent("ephemeral", a);
  const archived = await agent("ephemeral", a);
  const live = await agent("ephemeral", a);
  await terminate(terminated);
  await archive(archived);

  expect(await ids(await project(a))).toEqual([a, live].sort());
});

test("a live agent below an ended session or spawned agent still belongs to the assigned agent", async () => {
  const a = await agent();
  const session = await agent("session", a);
  const spawned = await agent("ephemeral", a);
  const belowSession = await agent("ephemeral", session);
  const belowSpawned = await agent("ephemeral", spawned);
  await archive(session);
  await terminate(spawned);

  expect(await ids(await project(a))).toEqual([a, belowSession, belowSpawned].sort());
});

test("`without` leaves out an agent and everything it spawned, and nobody else", async () => {
  const a = await agent();
  await agent("ephemeral", a);
  await agent("ephemeral", await agent("session", a));
  const b = await agent("persistent", a);
  const ofB = await agent("ephemeral", b);
  const c = await agent();
  const p = await project(a, b, c);

  expect(await ids(p, { without: [a] })).toEqual([b, ofB, c].sort());
  expect(await ids(p, { without: [a, c] })).toEqual([b, ofB].sort());
  expect(await ids(p, { without: [] })).toHaveLength(6);
});

test("`without` doesn't take a Chief of Staff's own access", async () => {
  const c = await chief();

  expect(await ids(await project(), { without: [c] })).toEqual([c]);
});

test("each subject has its agent's current generation", async () => {
  const a = await agent();
  const spawned = await agent("ephemeral", a);
  const p = await project(a);
  await t.sql`update agents set drive_generation = 3 where id = ${a}`;

  expect(await projectSubjects(t.db, p)).toEqual(
    [
      { id: a, generation: 3 },
      { id: spawned, generation: 0 },
    ].sort((x, y) => (x.id < y.id ? -1 : 1)),
  );
});

describe("both directions", () => {
  /** One organisation with every kind of agent, and projects that some of them are assigned to. */
  async function organisation() {
    const manager = await agent();
    const assigned = await agent("persistent", manager);
    const unassigned = await agent();
    const session = await agent("session", assigned);
    const spawned = await agent("ephemeral", assigned);
    const deeper = await agent("ephemeral", spawned);
    const bySession = await agent("ephemeral", session);
    const ended = await agent("ephemeral", assigned);
    const belowEnded = await agent("ephemeral", ended);
    await terminate(ended);
    const archivedSession = await agent("session", assigned);
    const belowArchivedSession = await agent("ephemeral", archivedSession);
    await archive(archivedSession);
    const ofUnassigned = await agent("ephemeral", unassigned);

    const c = await chief();
    const chiefSession = await agent("session", c);
    const ofChief = await agent("ephemeral", c);
    const created = await agent("persistent", c);
    const ofCreated = await agent("ephemeral", created);

    const owner = await seedTestUser(t.db, `h-${randomUUID()}`);
    const off = await chief(owner.id);
    const offSession = await agent("session", off);
    const ofOff = await agent("ephemeral", offSession);
    const createdByOff = await agent("persistent", off);
    await t.sql`update users set disabled_at = now() where id = ${owner.id}`;

    const archived = await agent();
    const ofArchived = await agent("ephemeral", archived);
    await archive(archived);

    const one = await project(assigned, off, archived);
    const two = await project(assigned, created, createdByOff);
    const nobodys = await project();
    const closed = await project(assigned);
    await t.sql`update projects set archived_at = now() where id = ${closed}`;
    return {
      projects: { one, two, nobodys, closed },
      /** Each live agent and the projects it has. */
      has: new Map<string, string[]>([
        [manager, []],
        [unassigned, []],
        [ofUnassigned, []],
        ...[assigned, session, spawned, deeper, bySession, belowEnded, belowArchivedSession].map(
          (id): [string, string[]] => [id, [one, two]],
        ),
        ...[c, chiefSession, ofChief].map((id): [string, string[]] => [id, [one, two, nobodys]]),
        ...[created, ofCreated, createdByOff].map((id): [string, string[]] => [id, [two]]),
        ...[off, offSession, ofOff, ofArchived].map((id): [string, string[]] => [id, []]),
      ]),
      sessions: [session, chiefSession, offSession],
      ended: [ended, archivedSession, archived],
    };
  }

  test("both directions agree: an agent is on a project's list exactly when it has the project, and a session has its owner's", async () => {
    const org = await organisation();
    const all = Object.values(org.projects);
    const lists = await subjectsByProject(t.db, all);

    expect([...lists.keys()].sort()).toEqual([...all].sort());
    for (const [id, expected] of org.has) {
      const has = (await projectsOfAgent(t.db, id)).map((p) => p.id).filter((p) => all.includes(p));
      expect(has.sort(), id).toEqual([...expected].sort());
      const on = all.filter((p) => lists.get(p)?.some((s) => s.id === id));
      expect(on.sort(), id).toEqual(org.sessions.includes(id) ? [] : [...expected].sort());
    }
    for (const id of org.ended) {
      expect(await projectsOfAgent(t.db, id)).toEqual([]);
      for (const list of lists.values()) expect(list.map((s) => s.id)).not.toContain(id);
    }
  });

  test("both stop 32 levels below the assigned agent", async () => {
    const a = await agent();
    const p = await project(a);
    let last = a;
    for (let i = 0; i < 32; i++) last = await agent("ephemeral", last);
    const below = await agent("ephemeral", last);

    expect(await ids(p)).toContain(last);
    expect((await projectsOfAgent(t.db, last)).map((x) => x.id)).toEqual([p]);
    expect(await ids(p)).not.toContain(below);
    expect(await projectsOfAgent(t.db, below)).toEqual([]);
  });
});

test("an agent's projects come by name, whatever its letters' case, with their folder and description", async () => {
  const a = await agent();
  for (const name of ["beta", "Alpha", "Gamma"]) {
    const id = await project(a);
    await t.sql`update projects set name = ${name}, name_key = ${name.toLowerCase()},
      folder = ${`f-${name}`}, description = ${`About ${name}`} where id = ${id}`;
  }

  expect(await projectsOfAgent(t.db, a)).toEqual(
    ["Alpha", "beta", "Gamma"].map((name) => ({
      id: expect.any(String),
      name,
      folder: `f-${name}`,
      description: `About ${name}`,
    })),
  );
});

test("no projects asked for: no lists; one that doesn't exist has nobody, not even a Chief of Staff", async () => {
  await chief();
  const gone = randomUUID();

  expect(await subjectsByProject(t.db, [])).toEqual(new Map());
  expect(await subjectsByProject(t.db, [gone])).toEqual(new Map([[gone, []]]));
});
