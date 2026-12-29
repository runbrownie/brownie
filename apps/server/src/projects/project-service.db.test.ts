import { randomUUID } from "node:crypto";
import { schema } from "@brownie/db";
import type { Actor } from "@brownie/shared";
import { mentionOf } from "@brownie/shared/mentions";
import { drizzle } from "drizzle-orm/postgres-js";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from "vitest";
import { notices } from "../agents/notices.ts";
import { setAgentDocs } from "../agents/testing/config-agents.ts";
import { insertAgent } from "../agents/testing/rows.ts";
import { AclSync } from "../drive/acl-sync.ts";
import { type DriveClient, DriveError } from "../drive/client.ts";
import { guardOf, projectFolder } from "../drive/layout.ts";
import { createFakeDrive } from "../drive/testing/fake-drive.ts";
import { subjectOf } from "../drive/tokens.ts";
import { createTestDb } from "../test/helpers.ts";
import { seedTestUser, testRef } from "../test/principals.ts";
import { ProjectNotes } from "./project-notes.ts";
import { ProjectService } from "./project-service.ts";
import { ProjectWrites } from "./project-writes.ts";

const TIMEOUT = 10_000;
const MINUTE = 60_000;
const AWAY = "/shared/elsewhere";
const STARTED = new Date("2026-12-28T10:00:00.000Z");

let t: Awaited<ReturnType<typeof createTestDb>>;
let by: Actor;
const syncs: AclSync[] = [];

beforeAll(async () => {
  t = await createTestDb();
  const or = await seedTestUser(t.db, "or");
  by = { kind: "human", ref: or.ref, handle: "or" };
  await t.sql`insert into runners (name, connection, isolation)
    values ('box-host', 'this_machine', 'host'), ('box-docker', 'this_machine', 'docker')`;
});
beforeEach(async () => {
  // Each test has its own drive, so no other test's projects, and no Chief of Staff that is on every list.
  await t.sql`delete from projects`;
  await t.sql`update team_settings set everyone_folder_id = null`;
  await t.sql`update agents set chief_of_staff = false where chief_of_staff`;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  for (const s of syncs.splice(0)) s.stop();
  vi.useRealTimers();
});
afterAll(() => t.close());

/** What a note says, and the README, have their own tests. */
const notes = {
  added: async () => {},
  removed: async () => {},
  changed: async () => {},
  archived: async () => {},
  restored: async () => {},
};

function setup(
  o: {
    blockedChanged?: (id: string) => void;
    /** Notes of its own, in place of those that only record who was asked for. */
    notes?: (
      acl: AclSync,
    ) => Pick<ProjectNotes, "added" | "removed" | "changed" | "archived" | "restored">;
    /** The projects whose delete runs. */
    deleting?: Set<string>;
    writes?: Pick<ProjectWrites, "during">;
    /** Called at each `changed`. */
    onChanged?: (ids: string[]) => void;
  } = {},
) {
  const drive = createFakeDrive({ timeoutMs: TIMEOUT });
  const log = { warn: vi.fn(), error: vi.fn() };
  const acl = new AclSync({ db: t.db, drive, log, ...o });
  syncs.push(acl);
  /** The ids of each `changed`. */
  const changes: string[][] = [];
  /** The notes and actions asked for, in order. */
  const told: unknown[][] = [];
  const service = new ProjectService({
    db: t.db,
    acl,
    drive,
    notes: o.notes?.(acl) ?? {
      ...notes,
      added: async (_, project, ids) => void told.push(["added", project.name, ids]),
      removed: async (_, project, ids) => void told.push(["removed", project.name, ids]),
      archived: async (_, project, ids) => void told.push(["archived", project.name, ids]),
      restored: async (_, project, ids) => void told.push(["restored", project.name, ids]),
    },
    deleting: (id) => (o.deleting?.has(id) ? { startedAt: STARTED, by: by.ref } : undefined),
    writes: o.writes ?? new ProjectWrites({}),
    log,
    changed: (ids) => {
      changes.push(ids);
      o.onChanged?.(ids);
    },
    actions: {
      emit: async (_, a) => void told.push([a.verb, a.subject, a.agents]),
      refused: async () => {},
    },
  });
  /** The timers' next `ms`, then everything they put in the queue. */
  const pass = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
    await acl.attempt([]);
  };
  /** The agents on the list of a project's folder. */
  const has = (folder: string) => drive.acl(projectFolder(folder))?.map((e) => e.principal);
  return { drive, acl, service, changes, told, log, pass, has };
}
type Fake = ReturnType<typeof createFakeDrive>;

const subjects = (...ids: string[]) => [...ids].sort().map((id) => `user:${subjectOf(id, 0)}`);

let n = 0;
async function agent(handle = `a${++n}`, o: Partial<Parameters<typeof insertAgent>[1]> = {}) {
  const id = randomUUID();
  await t.sql`update principals set handle = handle || '-' || id where handle = ${handle}`;
  await insertAgent(t.sql, { id, handle, ...o });
  return id;
}
async function chief() {
  const owner = await seedTestUser(t.db, `h-${randomUUID()}`);
  const id = await agent(undefined, { reportsTo: owner.id });
  await t.sql`update agents set chief_of_staff = true where id = ${id}`;
  return id;
}
const assigned = async (project: string) =>
  (
    await t.sql`select agent_id from project_agents where project_id = ${project} order by agent_id`
  ).map((r) => r.agent_id as string);
const projectCount = async () => (await t.sql`select 1 from projects`).length;
const storedId = async (project: string) =>
  (await t.sql`select folder_id from projects where id = ${project}`)[0]?.folder_id;

const refused = () => new DriveError(500, "internal", "no");
type Call = "stat" | "list" | "find" | "setAcl" | "setAnchor" | "move";
/** Before each call of these methods that `is` accepts, `then` runs, and may throw what the drive answers. */
function before(
  drive: Fake,
  methods: Call[],
  is: (path: string) => boolean | Promise<boolean>,
  then: () => unknown,
) {
  for (const method of methods) {
    const real = drive[method] as (...args: unknown[]) => Promise<unknown>;
    drive[method] = (async (...args: unknown[]) => {
      if (await is(args[0] as string)) await then();
      return real(...args);
    }) as never;
  }
}

/** Waits for `p`, and gives each call that hangs meanwhile its timeout. */
async function timeouts<T>(drive: Fake, p: Promise<T>): Promise<T> {
  const methods: (keyof DriveClient)[] = ["stat", "list", "find", "setAcl", "setAnchor", "move"];
  const waiting = () => methods.reduce((sum, m) => sum + drive.waiting(m), 0);
  let over = false;
  const end = () => {
    over = true;
  };
  p.then(end, end);
  let seen = 0;
  while (!over) {
    await new Promise((r) => setImmediate(r));
    if (waiting() === seen) continue;
    seen = waiting();
    await vi.advanceTimersByTimeAsync(TIMEOUT);
  }
  return p;
}

/** Until the test ends, no agent can be taken off a project, or off this one, in the database. */
async function refuseDeletes(project?: string) {
  await t.sql`create function no_delete() returns trigger language plpgsql as
    $$ begin raise exception 'no delete'; end $$`;
  const only = project ? `when (old.project_id = '${project}')` : "";
  await t.sql.unsafe(`create trigger no_delete before delete on project_agents
    for each row ${only} execute function no_delete()`);
  onTestFinished(async () => {
    await t.sql`drop function no_delete cascade`;
  });
}

/** Until the test ends or the answer is called, no agent can be put on a project in the database. */
async function refuseInserts() {
  await t.sql`create function no_insert() returns trigger language plpgsql as
    $$ begin raise exception 'no insert'; end $$`;
  await t.sql`create trigger no_insert before insert on project_agents
    for each row execute function no_insert()`;
  const drop = async () => {
    await t.sql`drop function if exists no_insert cascade`;
  };
  onTestFinished(drop);
  return drop;
}

/** The project's folder is away, and something else is at its place. */
async function block(drive: Fake, folder: string) {
  await drive.move(projectFolder(folder), AWAY);
  await drive.write(`${projectFolder(folder)}/other.md`, Buffer.from("other"));
}

describe("creating a project", () => {
  test("it gets its folder, whose id is stored, with its agents and every Chief of Staff on the list", async () => {
    const { drive, service, changes, has } = setup();
    const [a, c] = [await agent(), await chief()];

    const { project, notAdded } = await service.create(by, {
      name: " Brownie ",
      description: " The product. ",
      agentIds: [a, a],
    });

    expect(notAdded).toEqual([]);
    expect(project).toEqual({
      id: expect.any(String),
      name: "Brownie",
      folder: "brownie",
      description: "The product.",
      agents: [{ ref: testRef(a), sessions: 0, spawned: 0, host: false }],
      hostAccess: false,
      blocked: false,
      createdBy: by.ref,
      createdAt: expect.any(String),
      archived: null,
      deletion: null,
    });
    expect(has("brownie")).toEqual(subjects(a, c));
    expect(await storedId(project.id)).toBe((await drive.stat("/shared/brownie"))?.id);
    expect(changes).toEqual([[project.id]]);
  });

  test.each([
    ["archived", false],
    ["being deleted", true],
  ])("its README isn't written once the project is %s", async (_, deleting) => {
    const { drive, service, log } = setup({
      writes: {
        during: async (id, fn) => {
          await t.sql`update projects set archived_at = now(),
            delete_started_at = case when ${deleting} then now() end where id = ${id}`;
          return fn();
        },
      },
    });

    const { project } = await service.create(by, { name: "Brownie" });

    expect(await drive.stat("/shared/brownie/README.md")).toBeUndefined();
    const failed = [
      expect.objectContaining({ project: project.id }),
      "Writing a new project's README failed",
    ];
    expect(log.warn.mock.calls).toEqual(deleting ? [failed] : []);
  });

  test("a second name with the same folder gets a suffix", async () => {
    const { service } = setup();
    await service.create(by, { name: "Brownie" });
    expect(await service.previewFolder("Brownie!")).toBe("brownie-2");
    expect((await service.create(by, { name: "Brownie!" })).project.folder).toBe("brownie-2");
  });

  test("a folder on the drive that holds a file counts as taken, and an empty one is used", async () => {
    const { drive, service } = setup();
    await drive.write("/shared/brownie/a.md", Buffer.from("a"));
    const { id } = await drive.setAcl("/shared/brownie-2", []);

    expect(await service.previewFolder("Brownie")).toBe("brownie-2");
    const { project } = await service.create(by, { name: "Brownie" });
    expect(project.folder).toBe("brownie-2");
    expect(await storedId(project.id)).toBe(id);
  });

  test("two with one name at once: one project, and the other is told it exists", async () => {
    const { drive, service } = setup();
    const both = await Promise.allSettled([
      service.create(by, { name: "Brownie" }),
      service.create(by, { name: "BROWNIE" }),
    ]);
    expect(both[0].status).toBe("fulfilled");
    expect(both[1]).toMatchObject({
      reason: {
        code: "project_name_taken",
        message: "There's already a project called Brownie.",
      },
    });
    expect(await projectCount()).toBe(1);
    expect(await drive.stat("/shared/brownie-2")).toBeUndefined();
  });

  const place = "/shared/brownie";
  test.each<[string, Call, string]>([
    ["looking at the place", "stat", place],
    ["making the folder", "setAcl", place],
    ["closing its guard", "setAcl", guardOf(place)],
    ["turning history on", "setAnchor", place],
  ])(
    "the drive refuses or hangs at %s: no project, no other folder, and the next create uses this one",
    async (_, method, path) => {
      for (const how of ["refuses", "hangs"]) {
        const { drive, service, changes } = setup();
        let down = true;
        let release = () => {};
        before(
          drive,
          [method],
          (p) => down && p === path,
          () => {
            down = false;
            if (how === "refuses") throw refused();
            release = drive.holdAll();
          },
        );
        await expect(
          timeouts(drive, service.create(by, { name: "Brownie" })),
        ).rejects.toMatchObject({
          status: 503,
          code: "project_drive_failed",
          message: "Couldn't create the project. Try again.",
        });
        release();
        expect(await projectCount()).toBe(0);
        expect(changes).toEqual([]);
        expect(await drive.stat("/shared/brownie-2")).toBeUndefined();

        const again = await timeouts(drive, service.create(by, { name: "Brownie" }));
        expect(again.project.folder).toBe("brownie");
        await t.sql`delete from projects`;
      }
    },
  );

  test.each(["refuses", "hangs"])(
    "the drive %s after the save: the project exists with every agent in notAdded, and the retry writes its list",
    async (how) => {
      const { drive, service, changes, pass, has } = setup();
      const [a, b, c] = [await agent(), await agent(), await chief()];
      let down = true;
      let release: (() => void) | undefined;
      before(
        drive,
        ["stat", "setAcl"],
        async () => down && (await projectCount()) > 0,
        () => {
          if (how === "refuses") throw refused();
          release ??= drive.holdAll();
        },
      );

      const { project, notAdded } = await timeouts(
        drive,
        service.create(by, { name: "Brownie", agentIds: [b, a] }),
      );
      expect(notAdded).toEqual([testRef(b), testRef(a)]);
      expect(project).toMatchObject({ name: "Brownie", agents: [] });
      expect(await assigned(project.id)).toEqual([]);
      expect(changes).toEqual([[project.id]]);
      expect(has("brownie")).toEqual([]);

      down = false;
      release?.();
      await pass(MINUTE);
      expect(has("brownie")).toEqual(subjects(c));
    },
  );

  test("the drive refuses only the first job after the save: no agent is added, and the list is put right", async () => {
    const { drive, service, has } = setup();
    const [a, c] = [await agent(), await chief()];
    // One job tries three times.
    let left = 3;
    const { setAcl } = drive;
    drive.setAcl = async (path, entries) => {
      if (entries.length > 0 && left-- > 0) throw refused();
      return setAcl(path, entries);
    };
    const { project, notAdded } = await service.create(by, { name: "Brownie", agentIds: [a] });
    expect(notAdded).toEqual([testRef(a)]);
    expect(await assigned(project.id)).toEqual([]);
    expect(has("brownie")).toEqual(subjects(c));
  });

  test("the drive refuses only the agents: the project stays, without any of them", async () => {
    const { drive, service, changes, has } = setup();
    const [a, b, c] = [await agent(), await agent(), await chief()];
    const { setAcl } = drive;
    drive.setAcl = async (path, entries) => {
      if (entries.length > 1) throw refused();
      return setAcl(path, entries);
    };
    const { project, notAdded } = await service.create(by, { name: "Brownie", agentIds: [a, b] });
    expect(notAdded).toEqual([testRef(a), testRef(b)]);
    expect(project.agents).toEqual([]);
    expect(await assigned(project.id)).toEqual([]);
    expect(has("brownie")).toEqual(subjects(c));
    expect(changes).toEqual([[project.id]]);
  });
});

test("creating: agents that couldn't be added, nor taken off again, are on the project and not in notAdded", async () => {
  const { drive, service } = setup();
  const a = await agent();
  const { setAcl } = drive;
  drive.setAcl = async (path, entries) => {
    if (entries.length > 0) throw refused();
    return setAcl(path, entries);
  };
  await refuseDeletes();
  const { project, notAdded } = await service.create(by, { name: "Brownie", agentIds: [a] });
  expect(await assigned(project.id)).toEqual([a]);
  expect(project.agents.map((x) => x.ref)).toEqual([testRef(a)]);
  expect(notAdded).toEqual([]);
});

describe("what is refused", () => {
  test.each([
    ["  ", "project_name_empty", "Give the project a name."],
    ["!?", "project_name_letters", "Use letters or numbers in the name."],
    ["a".repeat(41), "project_name_long", "Use 40 characters or fewer."],
    [
      "Brow\u200bnie",
      "project_name_invisible",
      "The name has a character that can't be seen. Remove it.",
    ],
    ["R<D", "project_name_unlistable", "The name can't contain < or >."],
    ["EVERYONE", "project_name_everyone", "Everyone is the folder every agent already shares."],
  ])("the name %j, on create, preview and rename", async (name, code, message) => {
    const { drive, service } = setup();
    const { project } = await service.create(by, { name: "Website" });
    const error = { status: 422, code, message };
    await expect(service.create(by, { name })).rejects.toMatchObject(error);
    await expect(service.previewFolder(name)).rejects.toMatchObject(error);
    await expect(service.update(by, project.id, { name })).rejects.toMatchObject(error);
    expect((await service.get(project.id)).name).toBe("Website");
    expect(await projectCount()).toBe(1);
    expect((await drive.list("/shared")).map((e) => e.name)).toEqual(["website"]);
  });

  test("any run of white space in a name is one space, however it is typed", async () => {
    const { service } = setup();
    const { project } = await service.create(by, { name: "\u3000Alpha\u00a0\tBravo " });
    expect([project.name, project.folder]).toEqual(["Alpha Bravo", "alpha-bravo"]);
    const taken = { code: "project_name_taken" };
    await expect(service.create(by, { name: "Alpha  Bravo" })).rejects.toMatchObject(taken);
    await expect(service.previewFolder("Alpha\u3000Bravo")).rejects.toMatchObject(taken);
    const renamed = await service.update(by, project.id, { name: "Charlie\u3000\u3000Delta" });
    expect(renamed.name).toBe("Charlie Delta");
    expect(await service.byName("charlie\u3000delta")).toEqual(renamed);
  });

  test.each([
    [false, "There's already a project called Brownie."],
    [true, "There's already an archived project called Brownie."],
  ])("a name another project has (archived: %s)", async (archived, message) => {
    const { service } = setup();
    const first = (await service.create(by, { name: "Brownie" })).project;
    const other = (await service.create(by, { name: "Website" })).project;
    if (archived) await t.sql`update projects set archived_at = now() where id = ${first.id}`;
    const error = {
      status: 409,
      code: "project_name_taken",
      message,
      extra: { id: first.id, archived },
    };
    await expect(service.create(by, { name: "ＢROWNIE" })).rejects.toMatchObject(error);
    await expect(service.previewFolder("brownie")).rejects.toMatchObject(error);
    await expect(service.update(by, other.id, { name: "brownie" })).rejects.toMatchObject(error);
  });

  test("a description over 300 characters, on create and update", async () => {
    const { service } = setup();
    // Each is one character, as the database counts them.
    const longest = "😀".repeat(300);
    const { project } = await service.create(by, { name: "Brownie", description: longest });
    expect(project.description).toBe(longest);
    const error = {
      status: 422,
      code: "project_description_long",
      message: "Use 300 characters or fewer.",
    };
    const description = "a".repeat(301);
    await expect(service.create(by, { name: "Website", description })).rejects.toMatchObject(error);
    await expect(service.update(by, project.id, { description })).rejects.toMatchObject(error);
    expect(await projectCount()).toBe(1);
  });

  test("a mention in a description is saved without its label, before it is measured", async () => {
    const { service } = setup();
    const labelled = `${"a".repeat(288)} <@${by.ref}|or>`;
    const saved = `${"a".repeat(288)} <@${by.ref}>`;
    const { project } = await service.create(by, { name: "Brownie", description: labelled });
    expect(project.description).toBe(saved);
    await service.update(by, project.id, { description: "" });
    const again = await service.update(by, project.id, { description: labelled });
    expect(again.description).toBe(saved);
  });

  test.each([
    ["white space", " \u3000\n"],
    ["invisible characters", "\u200b\u2060 \ufeff\u00ad"],
    ["joiners and variation selectors", "\u200d\ufe0f"],
    ["empty Braille cells", "\u2800 \u2800"],
  ])("a description of only %s is saved as none, on create and update", async (_, description) => {
    const { service } = setup();
    const { project } = await service.create(by, { name: "Brownie", description });
    expect(project.description).toBe("");
    await service.update(by, project.id, { description: "Text" });
    expect((await service.update(by, project.id, { description })).description).toBe("");
  });

  test.each<[string, () => Promise<string>, object]>([
    [
      "a spawned agent",
      async () => agent(undefined, { kind: "ephemeral", reportsTo: await agent() }),
      {
        status: 422,
        code: "project_agent_kind",
        message: "Only persistent agents can be assigned.",
      },
    ],
    [
      "a session",
      async () => agent(undefined, { kind: "session", reportsTo: await agent() }),
      {
        status: 422,
        code: "project_agent_kind",
        message: "Only persistent agents can be assigned.",
      },
    ],
    [
      "a Chief of Staff",
      chief,
      {
        status: 422,
        code: "project_agent_kind",
        message: "Chiefs of Staff can open every project.",
      },
    ],
    [
      "an archived agent",
      () => agent("dev", { archived: true }),
      {
        status: 409,
        code: "agent_archived",
        message: "@dev is archived. Restore it first.",
      },
    ],
    ["an agent that doesn't exist", async () => randomUUID(), { status: 404 }],
  ])(
    "%s, though the others are fine: create makes nothing, add adds nobody",
    async (_, make, error) => {
      const { drive, service, changes } = setup();
      const [a, wrong] = [await agent(), await make()];
      await expect(
        service.create(by, { name: "Brownie", agentIds: [a, wrong] }),
      ).rejects.toMatchObject(error);
      expect(await projectCount()).toBe(0);
      expect(await drive.stat("/shared/brownie")).toBeUndefined();

      const { project } = await service.create(by, { name: "Brownie" });
      await expect(service.addAgents(by, project.id, [a, wrong])).rejects.toMatchObject(error);
      expect(await assigned(project.id)).toEqual([]);
      expect(changes).toHaveLength(1);
    },
  );

  test("a project that doesn't exist for every read and change, and an archived one for every change but restoring it", async () => {
    const { service } = setup();
    const a = await agent();
    const { project } = await service.create(by, { name: "Brownie", agentIds: [a] });
    await t.sql`update projects set archived_at = now()`;
    const error = { status: 404, code: "project_not_found" };
    for (const id of [randomUUID(), "nonsense"]) {
      await expect(service.get(id)).rejects.toMatchObject(error);
      await expect(service.archive(by, id)).rejects.toMatchObject(error);
      await expect(service.restore(by, id)).rejects.toMatchObject(error);
    }
    for (const id of [randomUUID(), "nonsense", project.id]) {
      await expect(service.update(by, id, { name: "X" })).rejects.toMatchObject(error);
      await expect(service.addAgents(by, id, [a])).rejects.toMatchObject(error);
      await expect(service.removeAgent(by, id, a)).rejects.toMatchObject(error);
    }
    await expect(service.byName("Brownie")).rejects.toMatchObject({
      ...error,
      message: "No project named Brownie.",
    });
    expect((await service.list()).projects).toEqual([]);
    expect(await assigned(project.id)).toEqual([a]);
  });
});

describe("adding and removing agents", () => {
  test("the list and the rows follow, and what is there already changes nothing", async () => {
    const { drive, service, changes, has } = setup();
    const [a, b] = [await agent(), await agent()];
    const spawned = await agent(undefined, { kind: "ephemeral", reportsTo: a });
    const { project } = await service.create(by, { name: "Brownie" });
    changes.splice(0);

    const added = await service.addAgents(by, project.id, [a, b]);
    expect(added.agents.map((x) => x.ref).sort()).toEqual([testRef(a), testRef(b)].sort());
    expect(has("brownie")).toEqual(subjects(a, b, spawned));
    expect(changes).toEqual([[project.id]]);

    const removed = await service.removeAgent(by, project.id, a);
    expect(removed.agents.map((x) => x.ref)).toEqual([testRef(b)]);
    expect(has("brownie")).toEqual(subjects(b));
    expect(await assigned(project.id)).toEqual([b]);
    expect(changes).toHaveLength(2);

    // Neither needs the drive.
    before(
      drive,
      ["stat", "setAcl"],
      () => true,
      () => {
        throw refused();
      },
    );
    expect(await service.addAgents(by, project.id, [b])).toEqual(removed);
    expect(await service.removeAgent(by, project.id, a)).toEqual(removed);
    expect(changes).toHaveLength(2);
  });

  test.each(["refuses", "hangs"])(
    "the drive %s: the change fails and the rows stay as they were, and so does the list",
    async (how) => {
      const { drive, service, changes, pass, has } = setup();
      const [a, dev, penny] = [await agent("rose"), await agent("dev"), await agent("penny")];
      const { project } = await service.create(by, { name: "Brownie", agentIds: [a] });
      changes.splice(0);
      let down = false;
      let release: (() => void) | undefined;
      before(
        drive,
        ["setAcl"],
        () => down,
        () => {
          if (how === "refuses") throw refused();
          release ??= drive.holdAll();
        },
      );
      const failed = async (change: Promise<unknown>, message: string) => {
        await expect(timeouts(drive, change)).rejects.toMatchObject({
          status: 503,
          code: "project_drive_failed",
          message,
        });
        expect(await assigned(project.id)).toEqual([a]);
        down = false;
        release?.();
        release = undefined;
        // The late write lands, and the list is written after it.
        for (let i = 0; i < 3; i++) await pass(MINUTE);
        expect(has("brownie")).toEqual(subjects(a));
      };

      down = true;
      // The agent that has it already isn't named.
      await failed(
        service.addAgents(by, project.id, [a, dev, penny]),
        "Couldn't add @dev and @penny. Try again.",
      );
      down = true;
      await failed(service.removeAgent(by, project.id, a), "Couldn't remove @rose. Try again.");
      expect(changes).toEqual([]);
    },
  );

  test("the save fails after the drive took the agent off: it is on the list again, and the error is the save's", async () => {
    const { drive, service, changes, has } = setup();
    const a = await agent();
    const { project } = await service.create(by, { name: "Brownie", agentIds: [a] });
    const lists: number[] = [];
    const { setAcl } = drive;
    drive.setAcl = (path, entries) => {
      if (path === "/shared/brownie") lists.push(entries.length);
      return setAcl(path, entries);
    };
    await refuseDeletes();

    const error = await service.removeAgent(by, project.id, a).catch((err) => err);
    expect(error).not.toHaveProperty("status");
    expect(String(error.cause)).toContain("no delete");
    expect(lists).toEqual([0, 1]);
    expect(has("brownie")).toEqual(subjects(a));
    expect(await assigned(project.id)).toEqual([a]);
    expect(changes).toHaveLength(1);
  });

  test("a change asked for with the id in capitals is announced by the stored id", async () => {
    const { service, changes } = setup();
    const a = await agent();
    const { project } = await service.create(by, { name: "Brownie" });
    changes.splice(0);
    await service.addAgents(by, project.id.toUpperCase(), [a]);
    await service.removeAgent(by, project.id.toUpperCase(), a);
    expect(changes).toEqual([[project.id], [project.id]]);
  });

  test("adding fails and can't be undone: the agent stays, the change is announced, and the error is the undo's", async () => {
    const { drive, service, changes } = setup();
    const a = await agent();
    const { project } = await service.create(by, { name: "Brownie" });
    changes.splice(0);
    before(
      drive,
      ["setAcl"],
      () => true,
      () => {
        throw refused();
      },
    );
    await refuseDeletes();

    const error = await service.addAgents(by, project.id.toUpperCase(), [a]).catch((err) => err);
    expect(String(error.cause)).toContain("no delete");
    expect(await assigned(project.id)).toEqual([a]);
    expect(changes).toEqual([[project.id]]);
  });

  const repair =
    "The folder shared/brownie needs repair on the drive. The server log says what's wrong.";
  test.each([
    [false, `Couldn't remove @dev. ${repair}`],
    [true, `Couldn't remove @dev, so it may still have access. ${repair}`],
  ])("the folder is blocked (somebody may still have access: %s)", async (open, removal) => {
    const { drive, service, has } = setup();
    const [dev, penny] = [await agent("dev"), await agent("penny")];
    const { project } = await service.create(by, { name: "Brownie", agentIds: [dev] });
    await block(drive, "brownie");
    if (open)
      before(
        drive,
        ["setAcl"],
        (p) => p === AWAY,
        () => {
          throw refused();
        },
      );
    const error = {
      status: 409,
      code: "project_blocked",
      extra: { folder: "brownie", stillHasAccess: open },
    };

    await expect(service.addAgents(by, project.id, [penny])).rejects.toMatchObject({
      ...error,
      message: `Couldn't add @penny. ${repair}`,
    });
    await expect(service.removeAgent(by, project.id, dev)).rejects.toMatchObject({
      ...error,
      message: removal,
    });
    expect(await assigned(project.id)).toEqual([dev]);
    expect(has("brownie")).toEqual([]);
    expect((await service.get(project.id)).blocked).toBe(true);
    expect((await service.list()).projects[0]?.blocked).toBe(true);
    expect(await service.ofAgent(dev)).toEqual([
      { id: project.id, name: "Brownie", folder: "brownie", description: "", blocked: true },
    ]);
  });

  test("a project that becomes blocked while an agent is added is told once the agent is off it again", async () => {
    /** Who was assigned when it was told. */
    const seen: Promise<string[]>[] = [];
    const { drive, service } = setup({ blockedChanged: (id) => seen.push(assigned(id)) });
    const [dev, penny] = [await agent("dev"), await agent("penny")];
    const { project } = await service.create(by, { name: "Brownie", agentIds: [dev] });
    await block(drive, "brownie");
    await expect(service.addAgents(by, project.id, [penny])).rejects.toMatchObject({
      code: "project_blocked",
    });
    expect(await Promise.all(seen)).toEqual([[dev]]);
  });

  test("a project known to be blocked refuses a new agent before saving it, and takes it once the folder is repaired", async () => {
    const { drive, acl, service, has } = setup();
    const [dev, penny] = [await agent("dev"), await agent("penny")];
    const { project } = await service.create(by, { name: "Brownie", agentIds: [dev] });
    await block(drive, "brownie");
    await acl.attempt([{ kind: "project", projectId: project.id }]);
    expect(acl.blocked(project.id)).toBe(true);
    const drop = await refuseInserts();

    await expect(service.addAgents(by, project.id, [dev, penny])).rejects.toMatchObject({
      status: 409,
      code: "project_blocked",
      message: `Couldn't add @penny. ${repair}`,
      extra: { folder: "brownie", stillHasAccess: false },
    });
    // One that is on it already changes nothing, so nothing is refused.
    expect((await service.addAgents(by, project.id, [dev])).blocked).toBe(true);

    await drop();
    await drive.remove("/shared/brownie/other.md");
    await drive.removeFolder("/shared/brownie");
    // At once, without waiting for the retry.
    expect((await service.addAgents(by, project.id, [penny])).blocked).toBe(false);
    expect(has("brownie")).toEqual(subjects(dev, penny));
  });

  test("a drive that stops answering while a blocked folder is being closed: try again", async () => {
    const { drive, service } = setup();
    const dev = await agent("dev");
    const { project } = await service.create(by, { name: "Brownie", agentIds: [dev] });
    await block(drive, "brownie");
    before(
      drive,
      ["setAcl"],
      (p) => p === AWAY,
      () => {
        throw new DriveError(504, "timeout", "x");
      },
    );
    await expect(service.removeAgent(by, project.id, dev)).rejects.toMatchObject({
      status: 503,
      code: "project_drive_failed",
      message: "Couldn't remove @dev. Try again.",
    });
  });

  test.each<[string, (drive: Fake) => Promise<void>]>([
    [
      "refuses to move the folder back",
      async (drive) => {
        await drive.move("/shared/brownie", AWAY);
        before(
          drive,
          ["move"],
          () => true,
          () => {
            throw refused();
          },
        );
      },
    ],
    [
      "has a link in place of the guard",
      async (drive) => {
        await drive.removeFolder(guardOf("/shared/brownie"));
        await drive.setAcl("/elsewhere", []);
        await drive.link(guardOf("/shared/brownie"), "/elsewhere");
      },
    ],
  ])("a drive that %s is a drive failure too", async (_, broken) => {
    const { drive, service } = setup();
    const [dev, penny] = [await agent("dev"), await agent("penny")];
    const { project } = await service.create(by, { name: "Brownie", agentIds: [dev, penny] });
    await broken(drive);
    await expect(service.removeAgent(by, project.id, dev)).rejects.toMatchObject({
      status: 503,
      code: "project_drive_failed",
    });
    expect(await assigned(project.id)).toEqual([dev, penny].sort());
  });
});

describe("archiving and restoring a project", () => {
  const place = "/shared/brownie";
  const repair =
    "The folder shared/brownie needs repair on the drive. The server log says what's wrong.";
  /** What archiving and restoring change, with the microseconds. */
  const archivedRow = async (project: string) =>
    (
      await t.sql`select archived_at::text as at, archived_by as by, delete_started_at::text as deleting
        from projects where id = ${project}`
    )[0];
  const LIVE = { at: null, by: null, deleting: null };

  /** Until the test ends, no project can be archived, or none restored, in the database. */
  async function refuseSaves(what: "archive" | "restore") {
    await t.sql`create function no_save() returns trigger language plpgsql as
      $$ begin raise exception 'no save'; end $$`;
    const becomes = what === "archive" ? "is not null" : "is null";
    await t.sql.unsafe(`create trigger no_save before update on projects for each row
      when (new.archived_at ${becomes} and new.archived_at is distinct from old.archived_at)
      execute function no_save()`);
    onTestFinished(async () => {
      await t.sql`drop function no_save cascade`;
    });
  }

  /** Brownie with these agents, and what was told about making it forgotten. */
  async function made(s: ReturnType<typeof setup>, agentIds: string[]) {
    const { project } = await s.service.create(by, { name: "Brownie", agentIds });
    s.changes.splice(0);
    s.told.splice(0);
    return project;
  }

  test("nobody is on the list before the row changes, and restoring gives the same subjects access again", async () => {
    const s = setup();
    const { drive, service, changes, told, has } = s;
    const [a, c1, c2] = [await agent(), await chief(), await chief()];
    const spawned = await agent(undefined, { kind: "ephemeral", reportsTo: a });
    const session = await agent(undefined, { kind: "session", reportsTo: a });
    const bySession = await agent(undefined, { kind: "ephemeral", reportsTo: session });
    const project = await made(s, [a]);
    const all = subjects(a, spawned, bySession, c1, c2);
    expect(has("brownie")).toEqual(all);
    /** Each write of the list, with whether the project was archived by then. */
    const writes: [number, boolean][] = [];
    const { setAcl } = drive;
    drive.setAcl = async (path, entries) => {
      if (path === place)
        writes.push([entries.length, (await archivedRow(project.id))?.at !== null]);
      return setAcl(path, entries);
    };

    const archived = await service.archive(by, project.id.toUpperCase());
    expect(archived).toEqual({
      ...project,
      archived: { at: expect.any(String), by: by.ref },
    });
    expect(has("brownie")).toEqual([]);
    expect(await assigned(project.id)).toEqual([a]);
    expect(writes).toEqual([[0, false]]);

    expect(await service.restore(by, project.id.toUpperCase())).toEqual(project);
    expect(has("brownie")).toEqual(all);
    expect(writes).toEqual([
      [0, false],
      [5, false],
    ]);
    expect(changes).toEqual([[project.id], [project.id]]);
    expect(told).toEqual([
      ["archived", "Brownie", [a]],
      ["project_archived", "Brownie", undefined],
      ["restored", "Brownie", [a]],
      ["project_restored", "Brownie", undefined],
    ]);
  });

  test("restoring follows the agents as they are now: not one archived meanwhile, but one unarchived meanwhile", async () => {
    const s = setup();
    const { service, told, has } = s;
    const [goes, comes] = [await agent(), await agent()];
    const project = await made(s, [goes, comes]);
    await t.sql`update agents set archived_at = now() where id = ${comes}`;
    await service.archive(by, project.id);
    await t.sql`update agents set archived_at = now() where id = ${goes}`;
    await t.sql`update agents set archived_at = null where id = ${comes}`;

    // Those that would have access again.
    const agentsOf = async () => (await service.get(project.id)).agents.map((x) => x.ref);
    expect(await agentsOf()).toEqual([testRef(comes)]);
    await service.restore(by, project.id);
    expect(has("brownie")).toEqual(subjects(comes));
    expect(await agentsOf()).toEqual([testRef(comes)]);
    expect(told).toEqual([
      ["archived", "Brownie", [goes]],
      ["project_archived", "Brownie", undefined],
      ["restored", "Brownie", [comes]],
      ["project_restored", "Brownie", undefined],
    ]);
  });

  test.each([
    ["archive", "refuses"],
    ["archive", "hangs"],
    ["restore", "refuses"],
    ["restore", "hangs"],
  ] as const)(
    "%s while the drive %s: it fails, and the row and the list stay as they were",
    async (what, how) => {
      const s = setup();
      const { drive, service, changes, told, pass, has } = s;
      const a = await agent();
      const project = await made(s, [a]);
      if (what === "restore") {
        await service.archive(by, project.id);
        changes.splice(0);
        told.splice(0);
      }
      const row = await archivedRow(project.id);
      const list = has("brownie");
      let down = true;
      let release: (() => void) | undefined;
      before(
        drive,
        ["setAcl"],
        () => down,
        () => {
          if (how === "refuses") throw refused();
          release ??= drive.holdAll();
        },
      );

      await expect(timeouts(drive, service[what](by, project.id))).rejects.toMatchObject({
        status: 503,
        code: "project_drive_failed",
        message: `Couldn't ${what} Brownie. Try again.`,
      });

      expect(await archivedRow(project.id)).toEqual(row);
      down = false;
      release?.();
      // The late write lands, and the list is written after it.
      for (let i = 0; i < 3; i++) await pass(MINUTE);
      expect(has("brownie")).toEqual(list);
      // A restore saves the row before its list is written.
      expect(changes).toEqual(what === "restore" ? [[project.id]] : []);
      expect(told).toEqual([]);
    },
  );

  test("the save of an archive fails after the drive emptied the list: its agents are on it again", async () => {
    const s = setup();
    const { service, changes, told, has } = s;
    const a = await agent();
    const project = await made(s, [a]);
    await refuseSaves("archive");

    const error = await service.archive(by, project.id).catch((err) => err);

    expect(String(error.cause)).toContain("no save");
    expect(await archivedRow(project.id)).toEqual(LIVE);
    expect(has("brownie")).toEqual(subjects(a));
    expect([changes, told]).toEqual([[], []]);
  });

  test("the save of a restore fails: the project stays archived, with nobody on its list", async () => {
    const s = setup();
    const { service, changes, told, has } = s;
    const project = await made(s, [await agent()]);
    await service.archive(by, project.id);
    const row = await archivedRow(project.id);
    await refuseSaves("restore");

    const error = await service.restore(by, project.id).catch((err) => err);

    expect(String(error.cause)).toContain("no save");
    expect(await archivedRow(project.id)).toEqual(row);
    expect(has("brownie")).toEqual([]);
    expect([changes, told]).toEqual([
      [[project.id]],
      [
        ["archived", "Brownie", expect.anything()],
        ["project_archived", "Brownie", undefined],
      ],
    ]);
  });

  test("the list write of a restore fails: the change is told once, after the project is archived again", async () => {
    /** The row as read when each `changed` was told. */
    const seen: ReturnType<typeof archivedRow>[] = [];
    const s = setup({ onChanged: ([told]) => void seen.push(archivedRow(told ?? "")) });
    const { drive, service, changes, told } = s;
    const { id } = await made(s, [await agent()]);
    await service.archive(by, id);
    const row = await archivedRow(id);
    changes.splice(0);
    told.splice(0);
    seen.splice(0);
    before(
      drive,
      ["setAcl"],
      () => true,
      () => {
        throw refused();
      },
    );

    await expect(service.restore(by, id.toUpperCase())).rejects.toMatchObject({
      code: "project_drive_failed",
    });

    expect(changes).toEqual([[id]]);
    expect(await Promise.all(seen)).toEqual([row]);
    expect(told).toEqual([]);
  });

  test("restoring fails and can't be undone: the project is live, the change is announced, and the list follows the row", async () => {
    const s = setup();
    const { drive, service, changes, told, pass, has } = s;
    const a = await agent();
    const project = await made(s, [a]);
    await service.archive(by, project.id);
    changes.splice(0);
    told.splice(0);
    let down = true;
    before(
      drive,
      ["setAcl"],
      () => down,
      () => {
        throw refused();
      },
    );
    await refuseSaves("archive");

    const error = await service.restore(by, project.id.toUpperCase()).catch((err) => err);

    expect(String(error.cause)).toContain("no save");
    expect(await archivedRow(project.id)).toEqual(LIVE);
    expect(changes).toEqual([[project.id]]);
    expect(told).toEqual([]);
    down = false;
    await pass(MINUTE);
    expect(has("brownie")).toEqual(subjects(a));
  });

  test.each([
    [
      "with an agent that may still have access",
      true,
      true,
      ", so its agents may still have access",
    ],
    ["with an agent, closed", true, false, ""],
    ["without agents", false, true, ""],
  ])("archiving a blocked project, %s", async (_, withAgent, open, may) => {
    const s = setup();
    const { drive, service, told } = s;
    // On its list without being one of its agents.
    await chief();
    const project = await made(s, withAgent ? [await agent()] : []);
    await block(drive, "brownie");
    if (open)
      before(
        drive,
        ["setAcl"],
        (p) => p === AWAY,
        () => {
          throw refused();
        },
      );

    await expect(service.archive(by, project.id)).rejects.toMatchObject({
      status: 409,
      code: "project_blocked",
      message: `Couldn't archive Brownie${may}. ${repair}`,
      extra: { folder: "brownie", stillHasAccess: open },
    });
    expect(await archivedRow(project.id)).toEqual(LIVE);
    expect(told).toEqual([]);
  });

  test.each([true, false])(
    "restoring a blocked project (known to be blocked: %s) is refused until its folder is repaired",
    async (known) => {
      const s = setup();
      const { drive, acl, service, changes, told, has } = s;
      const a = await agent();
      const project = await made(s, [a]);
      await service.archive(by, project.id);
      changes.splice(0);
      told.splice(0);
      const row = await archivedRow(project.id);
      await block(drive, "brownie");
      if (known) await acl.attempt([{ kind: "project", projectId: project.id }]);
      expect(acl.blocked(project.id)).toBe(known);
      /** Whether the project was archived at each call that looked at its place. */
      const seen: boolean[] = [];
      const { stat } = drive;
      drive.stat = async (path) => {
        if (path === place) seen.push((await archivedRow(project.id))?.at !== null);
        return stat(path);
      };

      await expect(service.restore(by, project.id)).rejects.toMatchObject({
        status: 409,
        code: "project_blocked",
        message: `Couldn't restore Brownie. ${repair}`,
        extra: { folder: "brownie", stillHasAccess: false },
      });
      // A block that is known is refused before anything is saved.
      if (known) expect(seen).not.toContain(false);
      expect(await archivedRow(project.id)).toEqual(row);
      expect(has("brownie")).toEqual([]);
      expect(changes).toEqual(known ? [] : [[project.id]]);
      expect(told).toEqual([]);

      await drive.remove(`${place}/other.md`);
      await drive.removeFolder(place);
      expect(await service.restore(by, project.id)).toMatchObject({
        archived: null,
        blocked: false,
      });
      expect(has("brownie")).toEqual(subjects(a));
    },
  );

  test.each([
    [
      "stopped",
      "project_partly_deleted",
      "Brownie was partly deleted, so it can't be restored. Delete it again to finish.",
    ],
    ["running", "project_deleting", "Brownie is already being deleted."],
  ])("a project whose delete is %s can't be restored", async (state, code, message) => {
    const deleting = new Set<string>();
    const s = setup({ deleting });
    const { service, changes, told, has } = s;
    const project = await made(s, [await agent()]);
    await service.archive(by, project.id);
    await t.sql`update projects set delete_started_at = now() where id = ${project.id}`;
    if (state === "running") deleting.add(project.id);
    const row = await archivedRow(project.id);
    changes.splice(0);
    told.splice(0);

    await expect(service.restore(by, project.id)).rejects.toMatchObject({
      status: 409,
      code,
      message,
    });

    expect(await archivedRow(project.id)).toEqual(row);
    expect(has("brownie")).toEqual([]);
    expect([changes, told]).toEqual([[], []]);
  });

  test("the files of a project whose delete runs can't be asked for", async () => {
    const deleting = new Set<string>();
    const s = setup({ deleting });
    const project = await made(s, []);
    await s.service.archive(by, project.id);
    await t.sql`update projects set delete_started_at = now() where id = ${project.id}`;
    deleting.add(project.id);
    await expect(s.service.folder(project.id)).rejects.toMatchObject({
      status: 409,
      code: "project_deleting",
      message: "Brownie is already being deleted.",
    });
  });

  test("a second archive or restore, at once or later, is a success that changes and tells nothing", async () => {
    const s = setup();
    const { service, changes, told } = s;
    const a = await agent();
    const project = await made(s, [a]);
    const other: Actor = {
      kind: "human",
      ref: (await seedTestUser(t.db, `h-${randomUUID()}`)).ref,
      handle: "kim",
    };

    const [first, second] = await Promise.all([
      service.archive(by, project.id),
      service.archive(other, project.id),
    ]);
    expect(first.archived?.by).toBe(by.ref);
    expect(second).toEqual(first);
    expect(await service.archive(other, project.id)).toEqual(first);
    expect(changes).toEqual([[project.id]]);
    expect(told).toEqual([
      ["archived", "Brownie", [a]],
      ["project_archived", "Brownie", undefined],
    ]);

    const both = await Promise.all([
      service.restore(by, project.id),
      service.restore(other, project.id),
    ]);
    expect(both).toEqual([project, project]);
    expect(changes).toHaveLength(2);
    // One note and one action each.
    expect(told).toHaveLength(4);
  });

  test("archiving and removing an agent at once: whichever is first, nobody is on the list", async () => {
    const s = setup();
    const { service, has } = s;
    const [a, b] = [await agent(), await agent()];
    const project = await made(s, [a, b]);

    const [removal] = await Promise.allSettled([
      service.removeAgent(by, project.id, a),
      service.archive(by, project.id),
    ]);
    expect(removal.status).toBe("fulfilled");
    expect(has("brownie")).toEqual([]);
    await service.restore(by, project.id);
    expect(has("brownie")).toEqual(subjects(b));

    const [, late] = await Promise.allSettled([
      service.archive(by, project.id),
      service.removeAgent(by, project.id, b),
    ]);
    expect(late).toMatchObject({ reason: { code: "project_not_found" } });
    expect(has("brownie")).toEqual([]);
    expect(await assigned(project.id)).toEqual([b]);
  });

  test("each read has the projects it is for: live, archived, being deleted and partly deleted", async () => {
    const deleting = new Set<string>();
    const { service } = setup({ deleting });
    const a = await agent();
    const make = async (name: string) =>
      (await service.create(by, { name, agentIds: [a] })).project.id;
    const [live, first, partly, running] = [
      await make("Live"),
      await make("Archived"),
      await make("Partly"),
      await make("Running"),
    ];
    // Not in the order of their names, nor of their making.
    for (const id of [partly, running, first]) await service.archive(by, id);
    await t.sql`update projects set delete_started_at = now() where id in (${partly}, ${running})`;
    deleting.add(running);

    const list = await service.list();
    expect(list.projects.map((p) => p.id)).toEqual([live]);
    expect(list.archived.map((p) => [p.id, p.deletion])).toEqual([
      [first, null],
      [running, { state: "running", startedAt: STARTED.toISOString(), by: by.ref }],
      [partly, { state: "stopped" }],
    ]);
    for (const p of [...list.projects, ...list.archived])
      expect(await service.get(p.id)).toEqual(p);

    expect((await service.byName("live")).id).toBe(live);
    expect((await service.ofAgent(a)).map((p) => p.id)).toEqual([live]);
    expect((await service.folders()).map((p) => p.id)).toEqual([live]);
    for (const p of list.archived) {
      await expect(service.byName(p.name)).rejects.toMatchObject({
        status: 404,
        message: `No project named ${p.name}.`,
      });
      expect(await service.archivedByName(` ${p.name.toUpperCase()} `)).toEqual(p);
    }
    await expect(service.archivedByName("live")).rejects.toMatchObject({
      status: 409,
      code: "project_not_archived",
      message: "Live isn't archived. Archive it first.",
    });
    await expect(service.archivedByName("Nothing")).rejects.toMatchObject({
      status: 404,
      code: "project_not_found",
      message: "No project named Nothing.",
    });
  });
});

describe("changing an agent's projects in one step", () => {
  /** Rose is on every project and `dev`, which has a spawned agent, on Old and Older. Nothing is told yet. */
  async function world() {
    const s = setup();
    const [dev, rose] = [await agent("dev"), await agent("rose")];
    const spawned = await agent(undefined, { kind: "ephemeral", reportsTo: dev });
    const make = async (name: string, ...agentIds: string[]) =>
      (await s.service.create(by, { name, agentIds })).project.id;
    const ids = {
      old: await make("Old", dev, rose),
      older: await make("Older", dev, rose),
      beta: await make("Beta", rose),
      gamma: await make("Gamma", rose),
    };
    // Unlike what an insert gives now, and finer than a JavaScript date.
    await t.sql`update project_agents set added_by = 'someone', added_at = '2026-01-02T03:04:05.123456Z'
      where agent_id = ${dev}`;
    s.changes.splice(0);
    s.told.splice(0);
    /** Dev's rows, whole. */
    const rows = async () =>
      (
        await t.sql`select project_id, added_by, added_at::text as at from project_agents
          where agent_id = ${dev} order by project_id`
      ).map((r) => ({ ...r }));
    /** The projects dev has a row in. */
    const mine = async () => {
      const on = new Set((await rows()).map((r) => r.project_id));
      return Object.entries(ids).flatMap(([folder, id]) => (on.has(id) ? [folder] : []));
    };
    /** The folders whose lists have dev and its spawned agent. Rose is on each, and nobody else on any. */
    const listed = () =>
      Object.keys(ids).filter((folder) => {
        const on = s.has(folder);
        const withDev = on?.length !== 1;
        expect(on, folder).toEqual(withDev ? subjects(dev, spawned, rose) : subjects(rose));
        return withDev;
      });
    return { ...s, dev, rose, spawned, ids, rows, mine, listed };
  }

  test("two added and one removed: the rows and the lists follow, and each is told once, the removal first", async () => {
    const { service, changes, told, dev, ids, mine, listed } = await world();
    const projects = await service.changeForAgent(by, dev, {
      add: [ids.gamma, ids.beta],
      remove: [ids.old],
    });

    expect(await mine()).toEqual(["older", "beta", "gamma"]);
    expect(listed()).toEqual(["older", "beta", "gamma"]);
    expect(projects?.map((p) => [p.name, p.agents.some((a) => a.ref === testRef(dev))])).toEqual([
      ["Beta", true],
      ["Gamma", true],
      ["Old", false],
    ]);
    expect(changes.map((c) => [...c].sort())).toEqual([[ids.old, ids.beta, ids.gamma].sort()]);
    expect(told).toEqual([
      ["removed", "Old", [dev]],
      ["added", "Gamma", [dev]],
      ["added", "Beta", [dev]],
      ["project_agents_removed", "Old", [testRef(dev)]],
      ["project_agents_added", "Gamma", [testRef(dev)]],
      ["project_agents_added", "Beta", [testRef(dev)]],
    ]);
  });

  test("a removed project's list is written before any row changes, and an added one's after", async () => {
    const { drive, service, dev, ids, mine } = await world();
    const seen: [string, string[]][] = [];
    const { setAcl } = drive;
    drive.setAcl = async (path, entries) => {
      if (!path.endsWith(guardOf(""))) seen.push([path, await mine()]);
      return setAcl(path, entries);
    };
    await service.changeForAgent(by, dev, { add: [ids.beta], remove: [ids.old] });
    expect(seen).toEqual([
      ["/shared/old", ["old", "older"]],
      ["/shared/beta", ["older", "beta"]],
    ]);
  });

  test.each([
    ["the first removal's list", "old"],
    ["the second removal's list", "older"],
    ["the first add's list", "beta"],
    ["the second add's list", "gamma"],
    ["the transaction", undefined],
  ])("%s fails: rows and lists are as before, with no note and no action", async (name, folder) => {
    const { drive, service, changes, told, pass, dev, ids, rows, listed } = await world();
    const rowsBefore = await rows();
    // The rows as a page reads them when it is told.
    let atChange: ReturnType<typeof rows> | undefined;
    changes.push = (...told) => {
      atChange = rows();
      return Array.prototype.push.apply(changes, told);
    };
    let down = true;
    if (folder)
      before(
        drive,
        ["setAcl"],
        (p) => down && p === projectFolder(folder),
        () => {
          throw refused();
        },
      );
    else await refuseInserts();

    const error = await service
      .changeForAgent(by, dev, { add: [ids.beta, ids.gamma], remove: [ids.old, ids.older] })
      .catch((err) => err);
    if (folder)
      expect(error).toMatchObject({
        status: 503,
        code: "project_drive_failed",
        message: "Couldn't save. Try again.",
      });
    else expect(String(error.cause)).toContain("no insert");
    expect(await rows()).toEqual(rowsBefore);
    down = false;
    await pass(MINUTE);
    expect(listed()).toEqual(["old", "older"]);
    // Once the save is in, a page may have read it, so an undone change is announced.
    const all = [ids.old, ids.older, ids.beta, ids.gamma].sort();
    expect(changes.map((c) => [...c].sort())).toEqual(name.includes("add's") ? [all] : []);
    if (name.includes("add's")) expect(await atChange).toEqual(rowsBefore);
    expect(told).toEqual([]);
  });

  test("the drive hangs at an add: the rows are as before, and the late write doesn't stay", async () => {
    const { drive, service, pass, dev, ids, rows, listed } = await world();
    const rowsBefore = await rows();
    let release: (() => void) | undefined;
    before(
      drive,
      ["setAcl"],
      (p) => !release && p === "/shared/beta",
      () => {
        release = drive.holdAll();
      },
    );
    await expect(
      timeouts(drive, service.changeForAgent(by, dev, { add: [ids.beta], remove: [ids.old] })),
    ).rejects.toMatchObject({ code: "project_drive_failed" });
    expect(await rows()).toEqual(rowsBefore);
    release?.();
    for (let i = 0; i < 3; i++) await pass(MINUTE);
    expect(listed()).toEqual(["old", "older"]);
  });

  test("the undo fails too: the change is announced, and the lists match the rows as they are", async () => {
    const { drive, service, changes, told, log, pass, dev, ids, mine, listed } = await world();
    let down = true;
    before(
      drive,
      ["setAcl"],
      (p) => down && p === "/shared/gamma",
      () => {
        throw refused();
      },
    );
    await refuseDeletes(ids.beta);

    const error = await service
      .changeForAgent(by, dev, { add: [ids.beta, ids.gamma], remove: [ids.old] })
      .catch((err) => err);
    expect(String(error.cause)).toContain("no delete");
    expect(log.error).toHaveBeenCalledWith(
      {
        err: error,
        cause: expect.objectContaining({ code: "project_drive_failed" }),
        projects: expect.any(Array),
      },
      "An agent's projects stay changed, though it failed",
    );
    expect(changes.map((c) => [...c].sort())).toEqual([[ids.old, ids.beta, ids.gamma].sort()]);
    expect(told).toEqual([]);
    expect(await mine()).toEqual(["older", "beta", "gamma"]);
    down = false;
    await pass(MINUTE);
    expect(listed()).toEqual(["older", "beta", "gamma"]);
  });

  const blockedError = (stillHasAccess: boolean) => ({
    status: 409,
    code: "project_blocked",
    message:
      "Couldn't save. The folder shared/beta needs repair on the drive. The server log says what's wrong.",
    extra: { folder: "beta", stillHasAccess },
  });

  test("an add of a blocked project is refused before any row changes, and goes through once its folder is repaired", async () => {
    const { drive, acl, service, changes, dev, ids, rows, mine, listed } = await world();
    const rowsBefore = await rows();
    await block(drive, "beta");
    await acl.attempt([{ kind: "project", projectId: ids.beta }]);
    expect(acl.blocked(ids.beta)).toBe(true);
    // A save would fail with an error of its own.
    const drop = await refuseInserts();
    const change = { add: [ids.gamma, ids.beta], remove: [ids.old] };
    await expect(service.changeForAgent(by, dev, change)).rejects.toMatchObject(
      blockedError(false),
    );
    expect(await rows()).toEqual(rowsBefore);
    expect(changes).toEqual([]);

    await drop();
    await drive.remove("/shared/beta/other.md");
    await drive.removeFolder("/shared/beta");
    const projects = await service.changeForAgent(by, dev, change);
    expect(projects?.map((p) => p.blocked)).toEqual([false, false, false]);
    expect(await mine()).toEqual(["older", "beta", "gamma"]);
    expect(listed()).toEqual(["older", "beta", "gamma"]);
  });

  test.each([false, true])(
    "a removal from a blocked project is refused (somebody may still have access: %s)",
    async (open) => {
      const { drive, service, changes, told, dev, ids, mine } = await world();
      await service.addAgents(by, ids.beta, [dev]);
      changes.splice(0);
      told.splice(0);
      await block(drive, "beta");
      if (open)
        before(
          drive,
          ["setAcl"],
          (p) => p === AWAY,
          () => {
            throw refused();
          },
        );
      await expect(
        service.changeForAgent(by, dev, { add: [ids.gamma], remove: [ids.beta] }),
      ).rejects.toMatchObject(blockedError(open));
      expect(await mine()).toEqual(["old", "older", "beta"]);
      expect([changes, told]).toEqual([[], []]);
    },
  );

  test("an add that is there already and a removal that isn't there: nothing is written or told", async () => {
    const { drive, service, changes, told, dev, ids, rows } = await world();
    const rowsBefore = await rows();
    before(
      drive,
      ["stat", "setAcl"],
      () => true,
      () => {
        throw refused();
      },
    );
    expect(await service.changeForAgent(by, dev, { add: [ids.old], remove: [ids.beta] })).toEqual(
      [],
    );
    expect(await rows()).toEqual(rowsBefore);
    expect([changes, told]).toEqual([[], []]);
  });

  test("an id given twice, once in capitals, is one project, announced by its stored id", async () => {
    const { service, changes, dev, ids, mine } = await world();
    await service.changeForAgent(by, dev, {
      add: [ids.beta.toUpperCase(), ids.beta],
      remove: [ids.old, ids.old.toUpperCase()],
    });
    expect(await mine()).toEqual(["older", "beta"]);
    expect(changes.map((c) => [...c].sort())).toEqual([[ids.old, ids.beta].sort()]);
  });

  test.each(["add", "remove"] as const)(
    "an id of no live project in `%s` is not found, and nothing changes",
    async (list) => {
      const { service, changes, told, dev, ids, rows, listed } = await world();
      const { project } = await service.create(by, { name: "Archived", agentIds: [dev] });
      await t.sql`update projects set archived_at = now() where id = ${project.id}`;
      const rowsBefore = await rows();
      changes.splice(0);
      told.splice(0);
      for (const id of [randomUUID(), "nonsense", project.id]) {
        const change = { add: [ids.beta], remove: [ids.old] };
        change[list].push(id);
        await expect(service.changeForAgent(by, dev, change), id).rejects.toMatchObject({
          status: 404,
          code: "project_not_found",
          message: "Project not found.",
        });
      }
      expect(await rows()).toEqual(rowsBefore);
      expect(listed()).toEqual(["old", "older"]);
      expect([changes, told]).toEqual([[], []]);
    },
  );

  test("its notes are all asked for at once, so a later change's note comes after them", async () => {
    const written: string[] = [];
    let hold: Promise<void> | undefined;
    let real: ProjectNotes | undefined;
    const { service } = setup({
      notes: (acl) => {
        real = new ProjectNotes({
          db: t.db,
          acl,
          store: {
            createNotice: async (i) => {
              await hold;
              written.push(i.body);
              return { id: randomUUID() } as never;
            },
          },
          adopt: async () => {},
          place: async () => ({ driveRoot: "/drive", host: false }),
          log: { warn: vi.fn() },
        });
        return real;
      },
    });
    const dev = await agent("dev");
    const old = (await service.create(by, { name: "Old", agentIds: [dev] })).project.id;
    const beta = (await service.create(by, { name: "Beta" })).project.id;
    await real?.idle();
    written.splice(0);
    let release = () => {};
    hold = new Promise<void>((r) => {
      release = r;
    });
    const removals = vi.spyOn(real as ProjectNotes, "removed");

    const change = service.changeForAgent(by, dev, { add: [beta], remove: [old] });
    await vi.waitFor(() => expect(removals).toHaveBeenCalledTimes(1));
    const removal = service.removeAgent(by, beta, dev);
    await vi.waitFor(() => expect(removals).toHaveBeenCalledTimes(2));
    release();
    await Promise.all([change, removal]);

    expect(written).toEqual([
      expect.stringContaining("Old"),
      expect.stringContaining("Beta"),
      expect.stringContaining("Beta"),
    ]);
    const [, added, removed] = written;
    expect(added).toBe(
      notices.projectAdded({
        folder: "/drive/shared/beta",
        name: "Beta",
        by: mentionOf(by.ref),
        description: "",
      }),
    );
    expect(removed).toBe(
      notices.projectRemoved({
        folder: "/drive/shared/beta",
        host: false,
        name: "Beta",
        by: mentionOf(by.ref),
      }),
    );
  });

  test("a project that somebody else added the agent to since the page was read stays", async () => {
    const { service, dev, ids, mine, listed } = await world();
    await service.addAgents(by, ids.gamma, [dev]);
    await service.changeForAgent(by, dev, { add: [ids.beta], remove: [ids.old] });
    expect(await mine()).toEqual(["older", "beta", "gamma"]);
    expect(listed()).toEqual(["older", "beta", "gamma"]);
  });

  test("the projects can't be read afterwards: the change is made and told, and the answer has none", async () => {
    const { acl, service, changes, told, dev, ids, mine } = await world();
    vi.spyOn(acl, "blocked").mockImplementation(() => {
      if (changes.length > 0) throw new Error("no read");
      return false;
    });
    expect(
      await service.changeForAgent(by, dev, { add: [ids.beta], remove: [ids.old] }),
    ).toBeUndefined();
    expect(await mine()).toEqual(["older", "beta"]);
    expect(told).toHaveLength(4);
  });
});

test.each([
  ["Chief of Staff", "Chiefs of Staff can open every project."],
  ["spawned agent", "Only persistent agents can be assigned."],
])(
  "a %s has access without being assigned: removing it succeeds and changes nothing, and it can't be added",
  async (kind, message) => {
    const { service, changes, told, has } = setup();
    const [dev, boss] = [await agent("dev"), await chief()];
    const spawned = await agent(undefined, { kind: "ephemeral", reportsTo: dev });
    const { project } = await service.create(by, { name: "Brownie", agentIds: [dev] });
    changes.splice(0);
    told.splice(0);
    const id = kind === "Chief of Staff" ? boss : spawned;

    expect(await service.removeAgent(by, project.id, id)).toEqual(project);
    expect(await service.changeForAgent(by, id, { add: [], remove: [project.id] })).toEqual([]);
    const refusal = { status: 422, code: "project_agent_kind", message };
    await expect(service.addAgents(by, project.id, [id])).rejects.toMatchObject(refusal);
    await expect(
      service.changeForAgent(by, id, { add: [project.id], remove: [] }),
    ).rejects.toMatchObject(refusal);

    expect(has("brownie")).toEqual(subjects(dev, spawned, boss));
    expect((await service.ofAgent(id)).map((p) => p.id)).toEqual([project.id]);
    expect(await assigned(project.id)).toEqual([dev]);
    expect([changes, told]).toEqual([[], []]);
  },
);

describe("changing the name or the description", () => {
  test("it works at once while the drive hangs, and the folder stays", async () => {
    const { drive, acl, service, changes } = setup();
    const { project } = await service.create(by, { name: "Brownie" });
    changes.splice(0);
    const release = drive.holdAll();
    const waiting = acl.attempt([{ kind: "project", projectId: project.id }]);

    const renamed = await service.update(by, project.id, { name: "Website", description: "New" });
    expect(renamed).toMatchObject({ name: "Website", description: "New", folder: "brownie" });
    expect(await service.byName(" WEBSITE ")).toEqual(renamed);
    expect(changes).toEqual([[project.id]]);

    release();
    await waiting;
  });

  test("its own name in other letters is a change; the same values aren't", async () => {
    const { service, changes } = setup();
    const { project } = await service.create(by, { name: "Brownie", description: "The product" });
    changes.splice(0);
    expect(await service.update(by, project.id, { name: "brownie" })).toMatchObject({
      name: "brownie",
      description: "The product",
      folder: "brownie",
    });
    await service.update(by, project.id, { name: " brownie", description: "The product " });
    expect(changes).toEqual([[project.id]]);
    expect((await service.update(by, project.id, { description: "" })).description).toBe("");
  });
});

describe("reading projects", () => {
  test("an agent brings its live sessions and spawned agents, at any depth, and an archived agent isn't listed", async () => {
    const { service } = setup();
    const [a, archived] = [await agent(), await agent()];
    const session = await agent(undefined, { kind: "session", reportsTo: a });
    await agent(undefined, { kind: "session", reportsTo: a, archived: true });
    const spawned = await agent(undefined, { kind: "ephemeral", reportsTo: session });
    await agent(undefined, { kind: "ephemeral", reportsTo: spawned });
    await agent(undefined, { kind: "ephemeral", reportsTo: a, terminatedAt: new Date() });
    // A persistent report needs its own assignment.
    await agent(undefined, {
      kind: "ephemeral",
      reportsTo: await agent(undefined, { reportsTo: a }),
    });
    const { project } = await service.create(by, { name: "Brownie", agentIds: [a, archived] });
    await t.sql`update agents set archived_at = now() where id = ${archived}`;

    expect((await service.get(project.id)).agents).toEqual([
      { ref: testRef(a), sessions: 1, spawned: 2, host: false },
    ]);
  });

  const nextOn = (id: string, runner: string) =>
    setAgentDocs(t.db, testRef(id), { "agent.yaml": `runner: ${runner}\n` });
  const nowOn = (id: string, runner: string) =>
    t.sql`update agents set workload_runner_id = (select id from runners where name = ${runner})
      where id = ${id}`;
  test.each<[string, string, string, boolean]>([
    ["starts next on Host", "box-host", "box-docker", true],
    ["is still on Host", "box-docker", "box-host", true],
    ["is on Docker", "box-docker", "box-docker", false],
  ])("an agent that %s", async (_, next, now, host) => {
    const { service } = setup();
    const [a, other] = [await agent(), await agent()];
    await nextOn(a, next);
    await nowOn(a, now);
    // An agent without access doesn't count.
    await nextOn(other, "box-host");
    const { project } = await service.create(by, { name: "Brownie", agentIds: [a] });
    expect(project).toMatchObject({ hostAccess: host, agents: [{ host }] });
  });

  test("only a Chief of Staff, or a spawned agent, on Host: the project says so, and names nobody", async () => {
    const { service } = setup();
    const a = await agent();
    const spawned = await agent(undefined, { kind: "ephemeral", reportsTo: a });
    const { project } = await service.create(by, { name: "Brownie", agentIds: [a] });
    const agents = [{ ref: testRef(a), sessions: 0, spawned: 1, host: false }];
    expect(project).toMatchObject({ hostAccess: false, agents });

    await nowOn(spawned, "box-host");
    expect(await service.get(project.id)).toMatchObject({ hostAccess: true, agents });
    await nowOn(spawned, "box-docker");
    await nextOn(await chief(), "box-host");
    expect(await service.get(project.id)).toMatchObject({ hostAccess: true, agents });
  });

  test("the list has every live project by name, whether Everyone is blocked, and as many queries for 20 as for 1", async () => {
    const { drive, acl, service } = setup();
    let queries = 0;
    const db = drizzle(t.sql, { schema, logger: { logQuery: () => queries++ } });
    const log = { warn: vi.fn(), error: vi.fn() };
    const counted = new ProjectService({
      db,
      acl,
      drive,
      notes,
      writes: new ProjectWrites({}),
      deleting: () => undefined,
      log,
    });
    const agentIds = [await agent(), await agent()];
    await chief();
    const count = async () => {
      queries = 0;
      const list = await counted.list();
      return { queries, list };
    };
    await service.create(by, { name: "P01", agentIds });
    const one = await count();
    for (let i = 20; i > 1; i--)
      await service.create(by, { name: `P${String(i).padStart(2, "0")}`, agentIds });
    const twenty = await count();
    expect(twenty.queries).toBe(one.queries);
    expect(twenty.queries).toBeGreaterThan(0);
    expect(twenty.list.projects.map((p) => p.name)).toEqual(
      Array.from({ length: 20 }, (_, i) => `P${String(i + 1).padStart(2, "0")}`),
    );
    for (const p of twenty.list.projects) expect(p.agents).toHaveLength(2);
    expect(twenty.list.everyone).toEqual({ blocked: false });

    await acl.attempt([{ kind: "shared" }]);
    await drive.move("/shared/everyone", AWAY);
    await drive.write("/shared/everyone/other.md", Buffer.from("other"));
    await acl.attempt([{ kind: "shared" }]);
    expect((await service.list()).everyone).toEqual({ blocked: true });
  });
});

describe("a new agent's projects", () => {
  async function made(service: ProjectService, ...names: string[]) {
    const to: { id: string; name: string }[] = [];
    for (const name of names) {
      const { id } = (await service.create(by, { name })).project;
      to.push({ id, name });
    }
    return to;
  }

  test("named answers each once and in order, and refuses the first id of no live project", async () => {
    const { service } = setup();
    const [a, b, old] = await made(service, "Alpha", "Beta", "Old");
    if (!a || !b || !old) throw new Error("not made");
    await t.sql`update projects set archived_at = now() where id = ${old.id}`;

    expect(await service.named([b.id, a.id, b.id.toUpperCase()])).toEqual([b, a]);
    expect(await service.named([])).toEqual([]);
    for (const id of [randomUUID(), "brownie", old.id])
      await expect(service.named([a.id, id])).rejects.toMatchObject({
        status: 404,
        code: "project_not_found",
      });
  });

  test("it is put on each project and on each list", async () => {
    const { service, has, told } = setup();
    const to = await made(service, "Alpha", "Beta");
    const a = await agent();
    told.splice(0);

    expect(await service.addNewAgent(by, a, to)).toEqual([]);
    for (const p of to) expect(await assigned(p.id)).toEqual([a]);
    expect([has("alpha"), has("beta")]).toEqual([subjects(a), subjects(a)]);
    expect(told.filter((x) => x[0] === "added")).toEqual([
      ["added", "Alpha", [a]],
      ["added", "Beta", [a]],
    ]);
  });

  test("a blocked project is skipped: the others have the agent, and the answer names it", async () => {
    const { drive, service, has, log } = setup();
    const to = await made(service, "Alpha", "Beta", "Gamma");
    const a = await agent();
    await block(drive, "beta");

    expect(await service.addNewAgent(by, a, to)).toEqual([to[1]]);
    expect([has("alpha"), has("gamma")]).toEqual([subjects(a), subjects(a)]);
    expect(await assigned(to[1]?.id ?? "")).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ project: to[1]?.id }),
      "Adding a new agent to a project failed",
    );
  });

  test("the drive stops answering at the first of five: one try, and all five aren't added", async () => {
    const { drive, service } = setup();
    const to = await made(service, "P1", "P2", "P3", "P4", "P5");
    const a = await agent();
    const tries = vi.spyOn(service, "addAgents");
    const release = drive.holdAll();

    expect(await timeouts(drive, service.addNewAgent(by, a, to))).toEqual(to);
    release();
    expect(tries).toHaveBeenCalledTimes(1);
    for (const p of to) expect(await assigned(p.id)).toEqual([]);
  });

  test("an add that fails and can't be undone leaves the agent on it, so it isn't named", async () => {
    const { drive, service } = setup();
    const to = await made(service, "Alpha", "Beta");
    const a = await agent();
    await refuseDeletes(to[0]?.id);
    before(
      drive,
      ["setAcl"],
      (p) => p === projectFolder("alpha"),
      () => {
        throw refused();
      },
    );

    // Not a drive failure to the caller: the undo's error is, so the next one is tried.
    expect(await service.addNewAgent(by, a, to)).toEqual([]);
    for (const p of to) expect(await assigned(p.id)).toEqual([a]);
  });

  test("a new agent with no row is on none, and all are named", async () => {
    const { service } = setup();
    const to = await made(service, "Alpha", "Beta");

    expect(await service.addCreatedAgent(by, async () => undefined, to)).toEqual(to);
    for (const p of to) expect(await assigned(p.id)).toEqual([]);
  });

  test("when what it is on can't be read at the end, every failed add is named", async () => {
    const { service, log } = setup();
    const to = await made(service, "Alpha", "Beta");
    const a = await agent();
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    vi.spyOn(service, "addAgents").mockImplementation(async () => {
      vi.spyOn(t.db, "select").mockImplementationOnce(() => {
        throw new Error("no read");
      });
      throw new Error("no add");
    });

    expect(await service.addNewAgent(by, a, to)).toEqual(to);
    expect(log.warn).toHaveBeenCalledWith(
      expect.anything(),
      "Reading a new agent's projects failed",
    );
  });

  test("an add that worked and then failed to answer isn't named", async () => {
    const { service, log } = setup();
    const to = await made(service, "Alpha");
    const a = await agent();
    const answer = vi.spyOn(service, "get").mockRejectedValueOnce(new Error("no answer"));

    expect(await service.addNewAgent(by, a, to)).toEqual([]);
    expect(answer).toHaveBeenCalledTimes(1);
    expect(await assigned(to[0]?.id ?? "")).toEqual([a]);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ project: to[0]?.id }),
      "Adding a new agent to a project failed",
    );
  });
});
