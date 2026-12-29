import { randomUUID } from "node:crypto";
import { schema } from "@brownie/db";
import type { Actor } from "@brownie/shared";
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
import { setAgentDocs } from "../agents/testing/config-agents.ts";
import { insertAgent } from "../agents/testing/rows.ts";
import { AclSync } from "../drive/acl-sync.ts";
import { type DriveClient, DriveError } from "../drive/client.ts";
import { guardOf, projectFolder } from "../drive/layout.ts";
import { createFakeDrive } from "../drive/testing/fake-drive.ts";
import { subjectOf } from "../drive/tokens.ts";
import { createTestDb } from "../test/helpers.ts";
import { seedTestUser, testRef } from "../test/principals.ts";
import { ProjectService } from "./project-service.ts";

const TIMEOUT = 10_000;
const MINUTE = 60_000;
const AWAY = "/shared/elsewhere";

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

/** Notes and the README have their own tests. */
const notes = { added: async () => {}, removed: async () => {}, changed: async () => {} };

function setup(o: { blockedChanged?: (id: string) => void } = {}) {
  const drive = createFakeDrive({ timeoutMs: TIMEOUT });
  const log = { warn: vi.fn(), error: vi.fn() };
  const acl = new AclSync({ db: t.db, drive, log, ...o });
  syncs.push(acl);
  /** The ids of each `changed`. */
  const changes: string[][] = [];
  const service = new ProjectService({
    db: t.db,
    acl,
    drive,
    notes,
    log,
    changed: (ids) => changes.push(ids),
  });
  /** The timers' next `ms`, then everything they put in the queue. */
  const pass = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
    await acl.attempt([]);
  };
  /** The agents on the list of a project's folder. */
  const has = (folder: string) => drive.acl(projectFolder(folder))?.map((e) => e.principal);
  return { drive, acl, service, changes, pass, has };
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

/** Until the test ends, no agent can be taken off a project in the database. */
async function refuseDeletes() {
  await t.sql`create function no_delete() returns trigger language plpgsql as
    $$ begin raise exception 'no delete'; end $$`;
  await t.sql`create trigger no_delete before delete on project_agents
    for each row execute function no_delete()`;
  onTestFinished(async () => {
    await t.sql`drop function no_delete cascade`;
  });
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
    });
    expect(has("brownie")).toEqual(subjects(a, c));
    expect(await storedId(project.id)).toBe((await drive.stat("/shared/brownie"))?.id);
    expect(changes).toEqual([[project.id]]);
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

  test("a project that doesn't exist, or is archived, for every read and change", async () => {
    const { service } = setup();
    const a = await agent();
    const { project } = await service.create(by, { name: "Brownie", agentIds: [a] });
    await t.sql`update projects set archived_at = now()`;
    const error = { status: 404, code: "project_not_found" };
    for (const id of [randomUUID(), "nonsense", project.id]) {
      await expect(service.get(id)).rejects.toMatchObject(error);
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
    await t.sql`create function no_insert() returns trigger language plpgsql as
      $$ begin raise exception 'no insert'; end $$`;
    await t.sql`create trigger no_insert before insert on project_agents
      for each row execute function no_insert()`;
    const drop = () => t.sql`drop function if exists no_insert cascade`;
    onTestFinished(async () => {
      await drop();
    });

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
    const counted = new ProjectService({ db, acl, drive, notes, log });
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
