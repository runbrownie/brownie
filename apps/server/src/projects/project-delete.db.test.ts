import { randomUUID } from "node:crypto";
import type { Actor, Project } from "@brownie/shared";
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
import { insertAgent } from "../agents/testing/rows.ts";
import { AclSync } from "../drive/acl-sync.ts";
import { type DriveClient, DriveError } from "../drive/client.ts";
import { EVERYONE, guardOf, projectFolder } from "../drive/layout.ts";
import { createFakeDrive } from "../drive/testing/fake-drive.ts";
import { subjectOf } from "../drive/tokens.ts";
import { createTestDb } from "../test/helpers.ts";
import { seedTestUser } from "../test/principals.ts";
import { ProjectDelete } from "./project-delete.ts";
import { ProjectService } from "./project-service.ts";
import { ProjectWrites } from "./project-writes.ts";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
/** The limit of a look and of a list, and of a call that changes something. */
const LOOK = 10 * SECOND;
const CHANGE = 2 * MINUTE;
const PLACE = "/shared/brownie";
const AWAY = "/shared/elsewhere";

let t: Awaited<ReturnType<typeof createTestDb>>;
let by: Actor;
let person: string;
/** `ids`: the projects it told a change of, so also those with a delete. */
const open: { acl: AclSync; deletes: ProjectDelete; ids: Set<string> }[] = [];
/** The limit of a wait for something that happens without a timer, by a clock that isn't faked. */
const REAL_LIMIT = 10 * SECOND;
/** How long a delete waits for changes from before it. */
const EARLIER = 5 * MINUTE;
/** The timers that deletes have set themselves and that haven't fired, with their time. A drive call's limit isn't one. */
const timers = new Map<unknown, number>();

beforeAll(async () => {
  t = await createTestDb();
  const or = await seedTestUser(t.db, "or");
  person = or.id;
  by = { kind: "human", ref: or.ref, handle: "or" };
});
beforeEach(async () => {
  await t.sql`delete from projects`;
  await t.sql`update team_settings set everyone_folder_id = null`;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  followTimers();
});
afterEach(async () => {
  for (const { acl, deletes } of open.splice(0)) {
    acl.stop();
    await deletes.stop();
  }
  vi.useRealTimers();
});
afterAll(() => t.close());

/** Keeps `timers`, over the fake ones. */
function followTimers() {
  timers.clear();
  const { setTimeout: set, clearTimeout: clear } = globalThis;
  globalThis.setTimeout = ((fn: () => void, ms: number) => {
    // Whose it is: the line of who called this.
    const own = new Error().stack?.split("\n")[2]?.includes("/project-delete.ts");
    const timer = set(() => {
      timers.delete(timer);
      fn();
    }, ms);
    if (own) timers.set(timer, ms);
    return timer;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((timer: NodeJS.Timeout) => {
    timers.delete(timer);
    clear(timer);
  }) as typeof clearTimeout;
}

type Fake = ReturnType<typeof createFakeDrive>;
const LOOKS = ["stat", "list", "find", "glob", "lastChangeId"] as const;
const CHANGES = ["purge", "removeFolder", "remove", "move", "unlink"] as const;
type Method = (typeof LOOKS)[number] | (typeof CHANGES)[number] | "setAcl" | "setAnchor";

const refused = () => new DriveError(500, "internal", "no");
/** A clear no, unlike a 500: the drive didn't do it. */
const forbidden = () => new DriveError(403, "forbidden", "no");
const silent = () => new DriveError(504, "timeout", "x");

/** Before each call of the method that `is` accepts, `then` runs, and may throw what the drive answers. */
function before(
  drive: Fake,
  method: Method,
  is: (path: string) => boolean,
  then: () => unknown,
): void {
  const real = drive[method] as (...args: unknown[]) => Promise<unknown>;
  drive[method] = (async (...args: unknown[]) => {
    if (is(args[0] as string)) await then();
    return real(...args);
  }) as never;
}

/** What the server is made of, on this drive. */
function start(drive: Fake) {
  /** The changes that deletes made: the method, who they were made as, the folders of the token, and the path. */
  const calls: [string, string, readonly string[], string][] = [];
  const acting = {
    as: (id: string) => {
      const client = drive.as(id);
      return {
        ...client,
        within(folders: readonly string[]) {
          const own = client.within(folders) as unknown as Record<
            string,
            (...args: unknown[]) => Promise<unknown>
          >;
          return Object.fromEntries(
            Object.entries(own).map(([method, call]) => [
              method,
              (...args: unknown[]) => {
                calls.push([method, id, folders, args[0] as string]);
                return call(...args);
              },
            ]),
          ) as unknown as DriveClient;
        },
      };
    },
  };
  const log = { warn: vi.fn(), error: vi.fn() };
  const acl = new AclSync({ db: t.db, drive, log: { warn() {}, error() {} } });
  const writes = new ProjectWrites({});
  /** The ids of each `changed`. */
  const changes: string[][] = [];
  const ids = new Set<string>();
  const changed = (changedIds: string[]) => {
    changes.push(changedIds);
    for (const id of changedIds) ids.add(id);
  };
  const nothing = async () => {};
  const service: ProjectService = new ProjectService({
    db: t.db,
    acl,
    drive,
    notes: {
      added: nothing,
      removed: nothing,
      changed: nothing,
      archived: nothing,
      restored: nothing,
    },
    writes,
    deleting: (id) => deletes.running(id),
    log,
    changed,
  });
  // They have tests of their own (forms/delete-request.db.test.ts).
  const requests = {
    startApproving: nothing,
    clearApproving: nothing,
    settleDeleted: async () => nothing,
    withdrawRestored: nothing,
  };
  const deletes = new ProjectDelete({
    db: t.db,
    acl,
    writes,
    projects: service,
    requests,
    drive: acting,
    looker: drive,
    log,
    changed,
  });
  open.push({ acl, deletes, ids });
  return { drive, acl, writes, service, deletes, requests, log, calls, changes };
}
type Server = ReturnType<typeof start>;
const setup = (o: { limit?: number } = {}) => start(createFakeDrive({ timeoutMs: LOOK, ...o }));

/** An archived project with a file, whose drive calls and events so far are forgotten. */
async function archived(s: Server, o: { name?: string; agentIds?: string[] } = {}) {
  const { project } = await s.service.create(by, {
    name: o.name ?? "Brownie",
    agentIds: o.agentIds ?? [],
  });
  await s.drive.write(`${projectFolder(project.folder)}/a.md`, Buffer.from("a"));
  const out = await s.service.archive(by, project.id);
  s.changes.splice(0);
  return out;
}

/** Time in which something that must not happen could. For what must happen, wait for that itself. */
async function idle() {
  for (let i = 0; i < 25; i++) await t.sql`select 1`;
}
/** Until this is so, without any fake time passing. */
async function until(is: () => boolean | Promise<boolean>) {
  const end = performance.now() + REAL_LIMIT;
  while (!(await is()) && performance.now() < end) await new Promise((r) => setImmediate(r));
  expect(await is()).toBe(true);
}
/**
 * Until every delete has ended or has set the timer of its next step. The time a test lets pass next counts from there.
 * One that waits for earlier changes, or for a call that is held, isn't there yet.
 */
const rest = () =>
  until(
    () =>
      !open.some(({ deletes, ids }) => [...ids].some((id) => deletes.running(id))) ||
      [...timers.values()].some((ms) => ms !== EARLIER),
  );
/** The timers' next `ms`, then all that they started. */
async function pass(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  await idle();
  await rest();
}
/** The timers' next `ms`, in which the delete goes on waiting for earlier changes. */
async function passWaiting(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  await idle();
  expect([...timers.values()]).toEqual([EARLIER]);
}
/** Until the delete of this project has ended, with every wait between its tries. */
async function ended(s: Server, id: string) {
  await rest();
  for (let i = 0; i < 20 && s.deletes.running(id); i++) await pass(SECOND);
  expect(s.deletes.running(id)).toBeUndefined();
}
/** Until the lists that a timer started to write are written. */
const listsWritten = (s: Server) => s.acl.exclusive(async () => {});

const row = async (id: string) =>
  (
    await t.sql`select archived_at is not null as archived, delete_started_at is not null as marked
      from projects where id = ${id}`
  )[0];
const MARKED = { archived: true, marked: true };
const UNMARKED = { archived: true, marked: false };
const filesUnder = (drive: Fake, path: string) =>
  [...drive.files().keys()].filter((p) => p.startsWith(`${path}/`));
const passes = (s: Server) => s.calls.filter(([method]) => method === "removeFolder").length;

let n = 0;
async function agent() {
  const id = randomUUID();
  await insertAgent(t.sql, { id, handle: `a${++n}` });
  return id;
}

describe("starting a delete", () => {
  test("answers the project as running, tells that it changed, and marks it", async () => {
    const s = setup();
    const project = await archived(s);
    s.drive.hold("purge");

    const answer = await s.deletes.start(by, project.id, "Brownie");

    expect(answer).toEqual({
      ...project,
      deletion: { state: "running", startedAt: expect.any(String), by: by.ref },
    });
    expect(s.changes).toEqual([[project.id]]);
    expect(await row(project.id)).toEqual(MARKED);
  });

  test("a project that is gone, live or named otherwise is refused, and nothing is marked", async () => {
    const s = setup();
    const { service, deletes, calls, changes } = s;
    const { project: live } = await service.create(by, { name: "Live" });
    const project = await archived(s);

    for (const id of [randomUUID(), "x"])
      await expect(deletes.start(by, id, "Brownie")).rejects.toMatchObject({
        status: 404,
        code: "project_not_found",
        message: "Project not found.",
      });
    await expect(deletes.start(by, live.id, "Live")).rejects.toMatchObject({
      status: 409,
      code: "project_not_archived",
      message: "Live isn't archived. Archive it first.",
    });
    for (const typed of ["brownie", "Brown", "", "Live"])
      await expect(deletes.start(by, project.id, typed)).rejects.toMatchObject({
        status: 422,
        code: "project_name_mismatch",
        message: "Type the project's name exactly as shown.",
      });

    await idle();
    expect(await row(live.id)).toEqual({ archived: false, marked: false });
    expect(await row(project.id)).toEqual(UNMARKED);
    expect(calls).toEqual([]);
    expect(changes).toEqual([]);
    expect(deletes.running(project.id)).toBeUndefined();
  });

  test.each([
    ["other white space", "Café  plan", "  Café \u00a0plan "],
    ["another Unicode form", "Café plan", "Cafe\u0301 plan"],
  ])("the name typed with %s counts", async (_, name, typed) => {
    const s = setup();
    const { id } = await archived(s, { name });
    await s.deletes.start(by, id, typed);
    await ended(s, id);
    expect(await row(id)).toBeUndefined();
  });

  test("a second one while it runs is refused, and one of two at once runs", async () => {
    const s = setup();
    const { id } = await archived(s);
    const release = s.drive.hold("purge");

    const both = await Promise.allSettled([
      s.deletes.start(by, id, "Brownie"),
      s.deletes.start(by, id, "Brownie"),
    ]);

    expect(both.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    expect(both[1]).toMatchObject({
      reason: {
        status: 409,
        code: "project_deleting",
        message: "Brownie is already being deleted.",
      },
    });
    release();
    await ended(s, id);
    expect(s.calls.map(([method]) => method)).toEqual(["purge", "removeFolder", "purge"]);
    expect(s.changes).toEqual([[id], [id]]);
  });

  test("the drive isn't as expected: refused as blocked, and nothing is marked", async () => {
    const s = setup();
    const { drive, deletes } = s;
    const { id } = await archived(s);
    await drive.move(PLACE, AWAY);
    await drive.write(`${PLACE}/other.md`, Buffer.from("other"));

    await expect(deletes.start(by, id, "Brownie")).rejects.toMatchObject({
      status: 409,
      code: "project_blocked",
      message:
        "Couldn't delete Brownie. The folder shared/brownie needs repair on the drive. The server log says what's wrong.",
    });

    expect(await row(id)).toEqual(UNMARKED);
    expect(s.calls).toEqual([]);
    expect(filesUnder(drive, PLACE)).toHaveLength(1);
    expect(filesUnder(drive, AWAY)).toEqual([`${AWAY}/README.md`, `${AWAY}/a.md`]);
  });

  test.each<[string, Method, () => Error, boolean]>([
    ["refuses its list", "setAcl", refused, false],
    ["doesn't answer for its list", "setAcl", silent, false],
    ["refuses to count its files", "glob", refused, false],
    ["doesn't answer a second try", "stat", silent, true],
  ])("the drive %s: 503, and it is marked only if it was", async (_, method, error, marked) => {
    const s = setup();
    const { id } = await archived(s);
    if (marked) await t.sql`update projects set delete_started_at = now() where id = ${id}`;
    let down = true;
    before(
      s.drive,
      method,
      (p) => down && p === PLACE,
      () => {
        throw error();
      },
    );

    await expect(s.deletes.start(by, id, "Brownie")).rejects.toMatchObject({
      status: 503,
      code: "project_drive_failed",
      message: "Couldn't delete Brownie. Try again.",
    });

    expect(await row(id)).toEqual(marked ? MARKED : UNMARKED);
    expect(s.deletes.running(id)).toBeUndefined();
    expect(s.calls).toEqual([]);
    down = false;
    if (!marked) expect(await s.service.restore(by, id)).toMatchObject({ archived: null });
  });
});

describe("a delete", () => {
  test("purges, removes the folder and purges again, as the person, and then removes the row", async () => {
    const s = setup();
    const { drive, service, deletes, calls, changes, log } = s;
    const { id } = await archived(s, { agentIds: [await agent()] });
    const { project: other } = await service.create(by, { name: "Other" });
    for (const folder of [PLACE, projectFolder(other.folder)])
      for (const body of ["1", "2"]) await drive.write(`${folder}/b.md`, Buffer.from(body));
    await drive.write(`${PLACE}/c.md`, Buffer.from("c"));
    await drive.remove(`${PLACE}/c.md`);
    // One of each file, and the one that the delete of `c.md` added.
    expect(drive.pastVersions(PLACE)).toBe(3);
    changes.splice(0);
    /** The open transactions at each call to the drive. */
    const transactions: number[] = [];
    for (const method of [...LOOKS, ...CHANGES, "setAcl"] as const)
      before(
        drive,
        method,
        () => true,
        async () => {
          const [r] = await t.sql`select count(*)::int as n from pg_stat_activity
            where datname = current_database() and pid <> pg_backend_pid() and state like 'idle in transaction%'`;
          transactions.push(r?.n);
        },
      );
    /** Whether the row was there at each change on the drive. */
    const there: boolean[] = [];
    for (const method of CHANGES)
      before(
        drive,
        method,
        () => true,
        async () => there.push((await row(id)) !== undefined),
      );

    await deletes.start(by, id, "Brownie");
    await ended(s, id);

    expect(calls).toEqual([
      ["purge", person, [PLACE], PLACE],
      ["removeFolder", person, [PLACE], PLACE],
      ["purge", person, [PLACE], PLACE],
    ]);
    expect(there).toEqual([true, true, true]);
    expect(transactions.length).toBeGreaterThan(5);
    expect(new Set(transactions)).toEqual(new Set([0]));
    expect(await row(id)).toBeUndefined();
    expect(await t.sql`select 1 from project_agents where project_id = ${id}`).toHaveLength(0);
    expect(await drive.stat(PLACE)).toBeUndefined();
    expect(drive.pastVersions(PLACE)).toBe(0);
    expect(filesUnder(drive, projectFolder(other.folder))).toHaveLength(2);
    expect(drive.pastVersions(projectFolder(other.folder))).toBe(1);
    expect(changes).toEqual([[id], [id]]);
    expect(log.error).not.toHaveBeenCalled();
  });

  test("afterwards its name and its folder are free, and the new project has none of the old files", async () => {
    const s = setup();
    const { id } = await archived(s);
    await s.deletes.start(by, id, "Brownie");
    await ended(s, id);

    const a = await agent();
    const { project } = await s.service.create(by, { name: "Brownie", agentIds: [a] });

    expect(project.folder).toBe("brownie");
    expect(filesUnder(s.drive, PLACE)).toEqual([`${PLACE}/README.md`]);
    expect(s.drive.acl(PLACE)).toEqual([{ principal: `user:${subjectOf(a, 0)}`, write: true }]);
    expect(s.acl.blocked(id)).toBe(false);
  });

  test("a project with nothing on the drive any more is deleted too", async () => {
    const s = setup();
    const { id } = await archived(s);
    await t.sql`update projects set delete_started_at = now() where id = ${id}`;
    await s.drive.removeFolder(PLACE);
    await s.deletes.start(by, id, "Brownie");
    await ended(s, id);
    expect(await row(id)).toBeUndefined();
  });

  test("the project's folder is at its place before anything is deleted", async () => {
    const s = setup();
    const { id } = await archived(s);
    await t.sql`update projects set delete_started_at = now() where id = ${id}`;
    await s.drive.move(PLACE, AWAY);
    await s.deletes.start(by, id, "Brownie");
    await ended(s, id);
    expect(s.calls[0]).toEqual(["move", person, [PLACE, AWAY], AWAY]);
    expect(await row(id)).toBeUndefined();
    expect(await s.drive.stat(AWAY)).toBeUndefined();
    expect(await s.drive.stat(PLACE)).toBeUndefined();
  });

  /** A delete that is marked and not finished. */
  async function halfway(s: Server) {
    const project = await archived(s);
    await t.sql`update projects set delete_started_at = now() where id = ${project.id}`;
    await s.drive.move(PLACE, AWAY);
    return project;
  }
  test.each<[string, (s: Server) => Promise<unknown>]>([
    ["a folder", (s) => s.drive.write(`${PLACE}/other.md`, Buffer.from("other"))],
    ["a file", (s) => s.drive.write(PLACE, Buffer.from("other"))],
    [
      "a link to another project's folder",
      async (s) => {
        await s.service.create(by, { name: "Other" });
        await s.drive.link(PLACE, "/shared/other");
      },
    ],
    [
      "another project's folder",
      async (s) => {
        await s.service.create(by, { name: "Other" });
        await s.drive.move("/shared/other", PLACE);
      },
    ],
    [
      "another project's folder, and its own is gone",
      async (s) => {
        await s.service.create(by, { name: "Other" });
        await s.drive.removeFolder(AWAY);
        await s.drive.move("/shared/other", PLACE);
      },
    ],
    [
      "Everyone's folder, and its own is gone",
      async (s) => {
        await s.acl.attempt([{ kind: "shared" }]);
        await s.drive.write(`${EVERYONE}/e.md`, Buffer.from("e"));
        await s.drive.removeFolder(AWAY);
        await s.drive.move(EVERYONE, PLACE);
      },
    ],
    [
      "its own folder, with another project's inside",
      async (s) => {
        await s.service.create(by, { name: "Other" });
        await s.drive.move(AWAY, PLACE);
        await s.drive.move("/shared/other", `${PLACE}/other`);
      },
    ],
  ])("%s that isn't the project's stays, and the delete stops at once", async (_, put) => {
    const s = setup();
    const { id } = await halfway(s);
    await put(s);
    const files = s.drive.files();

    await s.deletes.start(by, id, "Brownie");
    await rest();

    expect(s.deletes.running(id)).toBeUndefined();
    expect(s.calls).toEqual([]);
    expect(s.drive.files()).toEqual(files);
    expect(await s.service.get(id)).toMatchObject({ deletion: { state: "stopped" } });
    expect(s.log.error.mock.calls).toEqual([
      [
        expect.objectContaining({
          project: id,
          step: "deleting its folder",
          expectedPath: PLACE,
          there: expect.objectContaining({ path: expect.stringContaining(PLACE) }),
        }),
        "Deleting a project failed",
      ],
    ]);
  });

  test("only the project's own folder is removed after the first purge", async () => {
    const s = setup();
    await s.service.create(by, { name: "Other" });
    const { id } = await archived(s);
    let swapped = false;
    before(
      s.drive,
      "purge",
      () => !swapped,
      async () => {
        swapped = true;
        await s.drive.move(PLACE, AWAY);
        await s.drive.move("/shared/other", PLACE);
      },
    );
    await s.deletes.start(by, id, "Brownie");
    await ended(s, id);
    expect(passes(s)).toBe(0);
    expect(filesUnder(s.drive, PLACE)).toEqual([`${PLACE}/README.md`]);
    expect(await row(id)).toEqual(MARKED);
  });

  // The place is the project's until its row is gone, so a folder there that no project has is deleted with it.
  test("a folder of nobody's at its place is deleted once its own is gone", async () => {
    const s = setup();
    const { id } = await halfway(s);
    await s.drive.removeFolder(AWAY);
    await s.drive.write(`${PLACE}/late.md`, Buffer.from("late"));
    await s.deletes.start(by, id, "Brownie");
    await ended(s, id);
    expect(await row(id)).toBeUndefined();
    expect(filesUnder(s.drive, PLACE)).toEqual([]);
  });

  test("a folder of nobody's is logged once, before anything of it is purged", async () => {
    const s = setup();
    const { id } = await halfway(s);
    await s.drive.removeFolder(AWAY);
    const { id: folderId } = await s.drive.setAcl(PLACE, []);
    /** How many warnings there were at each purge. */
    const warnings: number[] = [];
    before(
      s.drive,
      "purge",
      () => true,
      () => warnings.push(s.log.warn.mock.calls.length),
    );
    // A second pass finds the same folder.
    let tries = 0;
    before(
      s.drive,
      "removeFolder",
      () => ++tries === 1,
      () => {
        throw forbidden();
      },
    );
    await s.deletes.start(by, id, "Brownie");
    await ended(s, id);

    expect(await row(id)).toBeUndefined();
    expect(tries).toBe(2);
    expect(warnings).toEqual([1, 1, 1]);
    expect(s.log.warn).toHaveBeenCalledExactlyOnceWith(
      { project: id, folderId, path: PLACE },
      "Deleting a folder of no project, which is at a deleted project's place",
    );
  });

  test("its folder that goes between the two looks is no reason to stop: the pass is tried again", async () => {
    const s = setup();
    const { id } = await archived(s);
    let purged = false;
    before(
      s.drive,
      "purge",
      () => true,
      () => {
        purged = true;
      },
    );
    let gone = false;
    before(
      s.drive,
      "stat",
      (p) => purged && !gone && p === PLACE,
      async () => {
        gone = true;
        await s.drive.removeFolder(PLACE);
      },
    );
    await s.deletes.start(by, id, "Brownie");
    await ended(s, id);
    expect(gone).toBe(true);
    expect(s.log.error).not.toHaveBeenCalled();
    expect(await row(id)).toBeUndefined();
  });
});

describe("a delete that fails", () => {
  /** `down` until the answer is called. */
  const failing = (drive: Fake, method: Method, nth: number) => {
    let down = true;
    let count = 0;
    before(
      drive,
      method,
      () => down && ++count >= nth,
      () => {
        throw refused();
      },
    );
    return () => {
      down = false;
    };
  };
  const refuseDeletes = async () => {
    await t.sql`create function no_delete() returns trigger language plpgsql as
      $$ begin raise exception 'no delete'; end $$`;
    await t.sql`create trigger no_delete before delete on projects
      for each row execute function no_delete()`;
    const drop = async () => {
      await t.sql`drop function if exists no_delete cascade`;
    };
    onTestFinished(drop);
    return drop;
  };

  test.each<[string, string, (s: Server) => Promise<() => unknown>]>([
    ["looking for the folder", "deleting its folder", async (s) => failing(s.drive, "find", 1)],
    ["the first purge", "deleting its folder", async (s) => failing(s.drive, "purge", 1)],
    [
      "removing the folder",
      "deleting its folder",
      async (s) => failing(s.drive, "removeFolder", 1),
    ],
    ["the second purge", "deleting its folder", async (s) => failing(s.drive, "purge", 2)],
    ["removing the row", "removing the project", refuseDeletes],
  ])("at %s stops, can't be restored, and a second one ends well", async (_, step, fail) => {
    const s = setup();
    const { id } = await archived(s);
    const repair = await fail(s);

    await s.deletes.start(by, id, "Brownie");
    await ended(s, id);

    expect(await s.service.get(id)).toMatchObject({ deletion: { state: "stopped" } });
    expect(s.changes).toEqual([[id], [id]]);
    expect(s.log.error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ project: id, step }),
      "Deleting a project failed",
    );
    await expect(s.service.restore(by, id)).rejects.toMatchObject({
      code: "project_partly_deleted",
    });

    await repair();
    await s.deletes.start(by, id, "Brownie");
    await rest();
    // For a change that was answered with a 500, which may still land.
    await pass(MINUTE);
    await ended(s, id);
    expect(await row(id)).toBeUndefined();
    expect(filesUnder(s.drive, PLACE)).toEqual([]);
  });

  test("tries again after 1, 2, 4 and 8 seconds, and then no more", async () => {
    const s = setup();
    const { id } = await archived(s);
    failing(s.drive, "removeFolder", 1);
    await s.deletes.start(by, id, "Brownie");
    await rest();
    for (const [i, wait] of [1, 2, 4, 8].entries()) {
      await pass(wait * SECOND - 1);
      expect(passes(s)).toBe(i + 1);
      await pass(1);
      expect(passes(s)).toBe(i + 2);
    }
    expect(s.deletes.running(id)).toBeUndefined();
    await pass(10 * MINUTE);
    expect(passes(s)).toBe(5);
  });
});

describe("a stopped delete whose request can't be opened again at first", () => {
  const down = () => new Error("The database is down.");
  /** An archived project whose delete, approved with a request, stops at once. */
  async function stopping(s: Server) {
    const { id } = await archived(s);
    await s.deletes.start(by, id, "Brownie", { requestId: "r" });
    await s.drive.move(PLACE, AWAY);
    await s.drive.write(`${PLACE}/other.md`, Buffer.from("other"));
    return id;
  }

  test("reads as running, and is refused a second time, until a later try works", async () => {
    const s = setup();
    const release = s.drive.hold("find");
    const clear = vi
      .spyOn(s.requests, "clearApproving")
      .mockRejectedValueOnce(down())
      .mockRejectedValueOnce(down());
    const id = await stopping(s);
    release();
    await until(() => clear.mock.calls.length === 1);
    await rest();

    await pass(SECOND);
    expect(clear).toHaveBeenCalledTimes(2);
    expect(await s.service.get(id)).toMatchObject({ deletion: { state: "running" } });
    await expect(s.deletes.start(by, id, "Brownie")).rejects.toMatchObject({
      code: "project_deleting",
    });

    await pass(2 * SECOND);
    expect(clear).toHaveBeenCalledTimes(3);
    expect(await s.service.get(id)).toMatchObject({ deletion: { state: "stopped" } });
    expect(s.changes).toEqual([[id], [id]]);
  });

  test("the app's close ends the tries", async () => {
    const s = setup();
    const release = s.drive.hold("find");
    const clear = vi.spyOn(s.requests, "clearApproving").mockRejectedValue(down());
    const id = await stopping(s);
    release();
    await until(() => clear.mock.calls.length === 1);
    await rest();
    expect(s.deletes.running(id)).toBeDefined();

    await s.deletes.stop();

    expect(s.deletes.running(id)).toBeUndefined();
    await pass(MINUTE);
    expect(clear).toHaveBeenCalledTimes(1);
  });

  test("one from a project's page has no request to open, so it stops at once", async () => {
    const s = setup();
    const clear = vi.spyOn(s.requests, "clearApproving").mockRejectedValue(down());
    const release = s.drive.hold("find");
    const { id } = await archived(s);
    await s.deletes.start(by, id, "Brownie");
    await s.drive.move(PLACE, AWAY);
    await s.drive.write(`${PLACE}/other.md`, Buffer.from("other"));
    release();
    await until(() => !s.deletes.running(id));
    expect(clear).not.toHaveBeenCalled();
  });

  test("after a start that failed the tries don't hold the queue, and no other start comes between", async () => {
    const s = setup();
    const { id } = await archived(s);
    vi.spyOn(s.requests, "startApproving").mockRejectedValueOnce(down());
    const clear = vi
      .spyOn(s.requests, "clearApproving")
      .mockRejectedValueOnce(down())
      .mockRejectedValueOnce(down());

    await expect(s.deletes.start(by, id, "Brownie", { requestId: "r" })).rejects.toThrow("down");

    // No timer has fired, and the queue is free.
    await s.acl.exclusive(async () => {});
    expect(clear).toHaveBeenCalledTimes(1);
    await expect(s.deletes.start(by, id, "Brownie")).rejects.toMatchObject({
      code: "project_deleting",
    });
    // It was never marked, so no delete is shown.
    expect(await s.service.get(id)).toMatchObject({ deletion: null });

    await pass(SECOND);
    await pass(2 * SECOND);
    expect(clear).toHaveBeenCalledTimes(3);
    expect(s.deletes.running(id)).toBeUndefined();
    expect(s.changes).toEqual([[id], [id]]);
    await s.deletes.start(by, id, "Brownie");
    await ended(s, id);
    expect(await row(id)).toBeUndefined();
  });
});

describe("a call that gets no clear answer", () => {
  /** A delete whose first `removeFolder` fails with this, after its second and good pass. */
  async function failedOnce(error: () => Error) {
    const s = setup();
    const { id } = await archived(s);
    let failed = false;
    before(
      s.drive,
      "removeFolder",
      () => !failed,
      () => {
        failed = true;
        throw error();
      },
    );
    await s.deletes.start(by, id, "Brownie");
    await rest();
    await pass(SECOND);
    expect(passes(s)).toBe(2);
    expect(await s.drive.stat(PLACE)).toBeUndefined();
    return { s, id };
  }

  test.each<[string, () => Error]>([
    ["a 500", refused],
    ["a 502", () => new DriveError(502, "drive_error", "The drive answered 502.")],
    ["a 503", () => new DriveError(503, "drive_error", "The drive answered 503.")],
    ["a 504", () => new DriveError(504, "drive_error", "The drive answered 504.")],
    ["an error that isn't the drive's", () => new Error("x")],
  ])("but %s: the row is there until a pass a minute after the good one", async (_, error) => {
    const { s, id } = await failedOnce(error);
    await pass(MINUTE - 1);
    expect(await row(id)).toEqual(MARKED);
    expect(passes(s)).toBe(2);
    await pass(1);
    expect(passes(s)).toBe(3);
    expect(await row(id)).toBeUndefined();
  });

  test("a refusal is a clear one: no minute", async () => {
    const { id } = await failedOnce(forbidden);
    expect(await row(id)).toBeUndefined();
  });

  test.each([
    ["the last purge", false],
    ["the last purge after a split one", true],
  ])("%s, landing 30 s later, leaves a new project's history alone", async (_, split) => {
    const s = setup({ limit: 5 });
    const { id } = await archived(s);
    for (let i = 0; split && i < 10; i++) {
      vi.setSystemTime(Date.now() + 2 * SECOND);
      await s.drive.write(`${PLACE}/f${i}`, Buffer.from("x"));
    }
    // The last one has no change to stop at. After a split, it is the one that follows those with a change.
    const real = s.drive.purge;
    let cut = false;
    let landed = false;
    let held = false;
    s.drive.purge = async (path, o) => {
      if (!held && !(await s.drive.stat(PLACE))) {
        if (o?.before) cut = true;
        else if (cut === split) {
          held = true;
          const land = s.drive.hold("purge");
          setTimeout(
            () => {
              landed = true;
              land();
            },
            CHANGE + 30 * SECOND,
          );
        }
      }
      return real(path, o);
    };

    await s.deletes.start(by, id, "Brownie");
    await until(() => s.drive.waiting("purge") === 1);
    await pass(CHANGE);
    for (let i = 0; i < 20 && s.deletes.running(id); i++) await pass(5 * SECOND);
    expect(await row(id)).toBeUndefined();

    const { project } = await s.service.create(by, { name: "Brownie" });
    expect(projectFolder(project.folder)).toBe(PLACE);
    const file = `${PLACE}/a.md`;
    await s.drive.write(file, Buffer.from("new 1"));
    const then = new Date();
    await pass(SECOND);
    await s.drive.write(file, Buffer.from("new 2"));
    await pass(10 * MINUTE);

    expect(landed).toBe(true);
    await until(() => s.drive.waiting("purge") === 0);
    expect(s.drive.pastVersions(file)).toBe(1);
    await s.drive.restore(file, then);
    expect(s.drive.files().get(file)?.toString()).toBe("new 1");
  });

  test("but lands 30 s later: the row is there until a pass a minute after the first good one", async () => {
    const s = setup();
    const { id } = await archived(s);
    const land = s.drive.hold("removeFolder", PLACE);
    await s.deletes.start(by, id, "Brownie");
    await until(() => s.drive.waiting("removeFolder") === 1);
    await pass(CHANGE);
    await pass(SECOND);
    // This one worked.
    expect(passes(s)).toBe(2);
    expect(await s.drive.stat(PLACE)).toBeUndefined();
    expect(await row(id)).toEqual(MARKED);

    await pass(30 * SECOND);
    // Something that lands with it, for the last pass to find.
    await s.drive.write(`${PLACE}/late.md`, Buffer.from("late"));
    land();
    await until(() => s.drive.waiting("removeFolder") === 0);
    await pass(30 * SECOND - 1);
    expect(await row(id)).toEqual(MARKED);
    expect(passes(s)).toBe(2);
    await pass(1);
    expect(passes(s)).toBe(3);
    expect(await row(id)).toBeUndefined();
    expect(s.deletes.running(id)).toBeUndefined();
  });

  test("in the last pass starts the minute over", async () => {
    const s = setup();
    const { id } = await archived(s);
    s.drive.hold("removeFolder", PLACE);
    await s.deletes.start(by, id, "Brownie");
    await until(() => s.drive.waiting("removeFolder") === 1);
    await pass(CHANGE);
    await pass(SECOND);
    s.drive.hold("removeFolder", PLACE);
    await vi.advanceTimersByTimeAsync(MINUTE);
    await until(() => s.drive.waiting("removeFolder") === 2);
    await pass(CHANGE);
    await pass(SECOND);
    expect(passes(s)).toBe(4);
    await pass(MINUTE - 1);
    expect(await row(id)).toEqual(MARKED);
    await pass(1);
    expect(await row(id)).toBeUndefined();
  });

  test("in a delete that stops makes the next one wait that minute too", async () => {
    const s = setup();
    const { id } = await archived(s);
    let down = true;
    s.drive.hold("removeFolder", PLACE);
    await s.deletes.start(by, id, "Brownie");
    await until(() => s.drive.waiting("removeFolder") === 1);
    before(
      s.drive,
      "purge",
      () => down,
      () => {
        throw forbidden();
      },
    );
    await pass(CHANGE);
    await ended(s, id);
    expect(await row(id)).toEqual(MARKED);

    down = false;
    await s.deletes.start(by, id, "Brownie");
    await rest();
    expect(await s.drive.stat(PLACE)).toBeUndefined();
    await pass(MINUTE - 1);
    expect(await row(id)).toEqual(MARKED);
    await pass(1);
    expect(await row(id)).toBeUndefined();
  });
});

describe("what a delete waits for", () => {
  test("a running upload holds it, and its file is gone afterwards", async () => {
    const s = setup();
    const { id } = await archived(s);
    let arrive = () => {};
    const body = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    const upload = s.writes.during(id, async () => {
      await body;
      await s.drive.write(`${PLACE}/big.bin`, Buffer.from("big"));
    });
    await s.deletes.start(by, id, "Brownie");
    await passWaiting(4 * MINUTE);
    expect(s.calls).toEqual([]);
    expect(await row(id)).toEqual(MARKED);

    arrive();
    await upload;
    await ended(s, id);
    expect(await row(id)).toBeUndefined();
    expect(filesUnder(s.drive, PLACE)).toEqual([]);
  });

  test("an upload that lands between the folder's removal and the last look is gone afterwards", async () => {
    const s = setup();
    const { id } = await archived(s);
    let purges = 0;
    before(
      s.drive,
      "purge",
      () => ++purges === 2,
      () => s.drive.write(`${PLACE}/late.md`, Buffer.from("late")),
    );
    await s.deletes.start(by, id, "Brownie");
    await ended(s, id);
    expect(passes(s)).toBe(2);
    expect(await row(id)).toBeUndefined();
    expect(filesUnder(s.drive, PLACE)).toEqual([]);
  });

  /** A write of the project's list got no answer, so it may still land. */
  async function unsettle(s: Server, id: string) {
    s.drive.hold("setAcl", PLACE);
    const write = s.acl.attempt([{ kind: "project", projectId: id }]);
    await until(() => s.drive.waiting("setAcl") === 1);
    await vi.advanceTimersByTimeAsync(LOOK);
    await write;
  }

  test("an unsettled list holds it until the list is settled", async () => {
    const s = setup();
    const { id } = await archived(s);
    await unsettle(s, id);
    await s.deletes.start(by, id, "Brownie");
    await passWaiting(MINUTE - 1);
    expect(s.calls).toEqual([]);
    await pass(1);
    await ended(s, id);
    expect(await row(id)).toBeUndefined();
  });

  test.each<[string, (s: Server, id: string) => Promise<unknown>]>([
    [
      "a list that never settles",
      async (s, id) => {
        await unsettle(s, id);
        let marked = false;
        before(
          s.drive,
          "setAcl",
          (p) => marked && p === PLACE,
          () => {
            throw silent();
          },
        );
        before(
          s.drive,
          "glob",
          () => true,
          () => {
            marked = true;
          },
        );
      },
    ],
    [
      "an upload that never ends",
      async (s, id) => void s.writes.during(id, () => new Promise(() => {})),
    ],
  ])("it stops after 5 minutes of %s, with everything still there", async (_, hold) => {
    const s = setup();
    const { id } = await archived(s);
    await hold(s, id);
    await s.deletes.start(by, id, "Brownie");
    await passWaiting(EARLIER - 1);
    expect(s.deletes.running(id)).toBeDefined();
    await pass(1);

    expect(await s.service.get(id)).toMatchObject({ deletion: { state: "stopped" } });
    expect(s.calls).toEqual([]);
    expect(filesUnder(s.drive, PLACE)).not.toEqual([]);
    expect(s.log.error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ project: id, step: "waiting for earlier changes" }),
      "Deleting a project failed",
    );
  });
});

describe("over the drive's limit for one call", () => {
  /** One every two seconds. */
  const write = async (drive: Fake, path: string, body = "x") => {
    vi.setSystemTime(Date.now() + 2 * SECOND);
    await drive.write(path, Buffer.from(body));
  };

  test.each<[string, (drive: Fake) => Promise<void>]>([
    [
      "250 files in one folder",
      async (drive) => {
        for (let i = 0; i < 250; i++) await write(drive, `${PLACE}/f${i}`);
      },
    ],
    [
      "250 files in nested folders",
      async (drive) => {
        for (let i = 0; i < 250; i++) await write(drive, `${PLACE}/d${i % 3}/e${i % 2}/f${i}`);
      },
    ],
    [
      "250 earlier versions",
      async (drive) => {
        for (let i = 0; i <= 250; i++) {
          // Saves a minute apart are versions of their own.
          vi.setSystemTime(Date.now() + MINUTE);
          await write(drive, `${PLACE}/a.md`, String(i));
        }
        expect(drive.pastVersions(PLACE)).toBeGreaterThanOrEqual(250);
      },
    ],
  ])("%s are deleted, and nothing outside the folder", async (_, fill) => {
    const s = setup({ limit: 100 });
    const { project: other } = await s.service.create(by, { name: "Other" });
    const place = projectFolder(other.folder);
    for (const body of ["1", "2"]) await write(s.drive, `${place}/o.md`, body);
    const { id } = await archived(s);
    await fill(s.drive);
    await s.drive.link(`${PLACE}/link`, place);

    await s.deletes.start(by, id, "Brownie");
    await rest();

    // Without a second try.
    expect(s.deletes.running(id)).toBeUndefined();
    expect(await row(id)).toBeUndefined();
    expect(await s.drive.stat(PLACE)).toBeUndefined();
    expect(s.drive.pastVersions(PLACE)).toBe(0);
    expect(s.calls.every(([, , , path]) => path === PLACE || path.startsWith(`${PLACE}/`))).toBe(
      true,
    );
    expect(filesUnder(s.drive, place)).toHaveLength(2);
    expect(s.drive.pastVersions(place)).toBe(1);
  });

  test.each([
    ["before the next folder in it", "removeFolder", "d0"],
    ["before the files in it", "removeFolder", "d2"],
    ["before the folder itself", "remove", "f9"],
  ] as const)("another project's files stay when met %s", async (_, method, last) => {
    const s = setup({ limit: 12 });
    const { project: other } = await s.service.create(by, { name: "Other" });
    const place = projectFolder(other.folder);
    // Names that the project's folder has too.
    for (const name of ["d1/x.md", "f0"]) await write(s.drive, `${place}/${name}`);
    const { id } = await archived(s);
    for (let i = 0; i < 3; i++) await write(s.drive, `${PLACE}/d${i}/x.md`);
    for (let i = 0; i < 10; i++) await write(s.drive, `${PLACE}/f${i}`);
    const names = filesUnder(s.drive, place).map((p) => p.slice(place.length));
    let swapped = false;
    before(
      s.drive,
      method,
      (p) => !swapped && p === `${PLACE}/${last}`,
      async () => {
        swapped = true;
        await s.drive.move(PLACE, AWAY);
        await s.drive.move(place, PLACE);
      },
    );

    await s.deletes.start(by, id, "Brownie");
    await ended(s, id);

    expect(swapped).toBe(true);
    expect(filesUnder(s.drive, PLACE).map((p) => p.slice(PLACE.length))).toEqual(names);
    expect(await row(id)).toEqual(MARKED);
    expect(s.log.error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ project: id, expectedPath: PLACE }),
      "Deleting a project failed",
    );
  });

  test.each([
    ["24 files that are deleted", 24, 1],
    ["24 versions of one file that are made", 1, 24],
  ])("%s at the same moment are deleted too", async (_, files, times) => {
    const s = setup({ limit: 10 });
    const { id } = await archived(s);
    // Each pass by another actor, so that each save is a version of its own.
    for (let i = 0; i < times; i++)
      for (let f = 0; f < files; f++)
        await s.drive.as(`p${i % 2}`).write(`${PLACE}/f${f}`, Buffer.from(`${i}`));

    await s.deletes.start(by, id, "Brownie");
    await rest();

    expect(s.log.error).not.toHaveBeenCalled();
    // Without a second try.
    expect(s.deletes.running(id)).toBeUndefined();
    expect(await row(id)).toBeUndefined();
    expect(await s.drive.stat(PLACE)).toBeUndefined();
    expect(s.drive.pastVersions(PLACE)).toBe(0);
  });

  test("the oldest versions go first", async () => {
    const s = setup({ limit: 10 });
    const { id } = await archived(s);
    // Each by another actor, so that each save is a version of its own.
    for (let i = 0; i < 24; i++)
      await s.drive.as(`p${i % 2}`).write(`${PLACE}/a.md`, Buffer.from(String(i)));
    const cuts: number[] = [];
    const real = s.drive.purge;
    s.drive.purge = async (path, o) => {
      await real(path, o);
      if (o?.before !== undefined) cuts.push(o.before);
    };

    await s.deletes.start(by, id, "Brownie");
    await rest();

    expect(await row(id)).toBeUndefined();
    expect(cuts.length).toBeGreaterThan(1);
    expect(cuts).toEqual([...cuts].sort((a, b) => a - b));
  });

  test("a drive that finds even one change too large is a failure, not an endless split", async () => {
    const s = setup();
    const { id } = await archived(s);
    s.drive.purge = async () => {
      throw new DriveError(413, "too_large", "x");
    };
    await s.deletes.start(by, id, "Brownie");
    await ended(s, id);
    expect(await s.service.get(id)).toMatchObject({ deletion: { state: "stopped" } });
    expect(s.log.error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        err: new Error("The drive refused to remove the versions of a single change."),
      }),
      "Deleting a project failed",
    );
  });
});

describe("the app stops and starts", () => {
  /** A delete whose folder is being removed. */
  async function removing(s: Server): Promise<Project> {
    const project = await archived(s, { agentIds: [await agent()] });
    s.drive.hold("removeFolder", PLACE);
    await s.deletes.start(by, project.id, "Brownie");
    await until(() => s.drive.waiting("removeFolder") === 1);
    return project;
  }
  const restart = async (s: Server) => {
    s.acl.stop();
    await s.deletes.stop();
    return start(s.drive);
  };

  test("stopping ends a pass without waiting for the drive, and starts no other delete", async () => {
    const s = setup();
    const { id } = await removing(s);
    const second = await archived(s, { name: "Second" });

    await s.deletes.stop();

    expect(s.deletes.running(id)).toBeUndefined();
    await expect(s.deletes.start(by, second.id, "Second")).rejects.toThrow("stopping");
    expect(await row(second.id)).toEqual(UNMARKED);
    const calls = s.calls.length;
    await pass(5 * MINUTE);
    expect(s.calls).toHaveLength(calls);
    const next = await restart(s);
    expect(await next.service.get(id)).toMatchObject({ deletion: { state: "stopped" } });
  });

  test("while a look hangs, stopping doesn't wait for that either", async () => {
    const s = setup();
    const { id } = await archived(s);
    s.drive.hold("find");
    await s.deletes.start(by, id, "Brownie");
    await until(() => s.drive.waiting("find") === 1);
    await s.deletes.stop();
    expect(s.deletes.running(id)).toBeUndefined();
  });

  test.each([
    ["counts the files", "glob", false],
    ["looks for the folder of a second try", "stat", true],
  ] as const)(
    "a start that %s when the app stops marks and runs nothing",
    async (_, method, marked) => {
      const s = setup();
      const { id } = await archived(s);
      if (marked) await t.sql`update projects set delete_started_at = now() where id = ${id}`;
      const release = s.drive.hold(method, PLACE);
      const starting = expect(s.deletes.start(by, id, "Brownie")).rejects.toThrow("stopping");
      await until(() => s.drive.waiting(method) === 1);

      await s.deletes.stop();
      release();
      await starting;

      expect(await row(id)).toEqual(marked ? MARKED : UNMARKED);
      expect(s.deletes.running(id)).toBeUndefined();
      expect(s.changes).toEqual([]);
    },
  );

  test("stopping while the row's removal waits its turn: the row stays, and reads stopped", async () => {
    const s = setup();
    const { id } = await archived(s);
    let release = () => {};
    let other: Promise<void> | undefined;
    // From the last look on, something else has the queue.
    let purges = 0;
    before(
      s.drive,
      "purge",
      () => ++purges === 2,
      () => {
        other = s.acl.exclusive(
          () =>
            new Promise<void>((resolve) => {
              release = resolve;
            }),
        );
      },
    );
    const exclusive = vi.spyOn(s.acl, "exclusive");
    await s.deletes.start(by, id, "Brownie");
    // The start, what has the queue, and the row's removal.
    await until(() => exclusive.mock.calls.length === 3);

    const stopped = s.deletes.stop();
    s.acl.stop();
    release();
    await other;
    await stopped;

    expect(await row(id)).toEqual(MARKED);
    expect(s.deletes.running(id)).toBeUndefined();
    expect(await start(s.drive).service.get(id)).toMatchObject({ deletion: { state: "stopped" } });
  });

  test("stopping while the row is being removed waits until it is gone", async () => {
    const s = setup();
    const { id } = await archived(s);
    let release = () => {};
    let locked: Promise<unknown> | undefined;
    let purges = 0;
    before(
      s.drive,
      "purge",
      () => ++purges === 2,
      () =>
        new Promise<void>((resolve) => {
          locked = t.sql.begin(async (tx) => {
            await tx`select 1 from projects where id = ${id} for update`;
            const over = new Promise<void>((free) => {
              release = free;
            });
            resolve();
            await over;
          });
        }),
    );
    await s.deletes.start(by, id, "Brownie");
    const waits = async () =>
      (
        await t.sql`select 1 from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'`
      ).length === 1;
    await until(waits);

    const stopped = s.deletes.stop();
    s.acl.stop();
    release();
    await stopped;

    expect(await row(id)).toBeUndefined();
    expect(s.deletes.running(id)).toBeUndefined();
    await locked;
  });

  test("boot leaves a project that was being deleted stopped, with nobody on its list", async () => {
    const s = setup();
    const { id } = await removing(s);
    await s.drive.setAcl(PLACE, [{ principal: "user:somebody", write: true }]);

    const next = await restart(s);
    await next.acl.syncAll();

    expect(await next.service.get(id)).toMatchObject({ deletion: { state: "stopped" } });
    expect(s.drive.acl(PLACE)).toEqual([]);
    await pass(2 * MINUTE);
    await listsWritten(next);
    expect(next.calls).toEqual([]);
  });

  test("boot doesn't make its folder again", async () => {
    const s = setup();
    const { id } = await archived(s);
    await t.sql`update projects set delete_started_at = now() where id = ${id}`;
    await s.drive.removeFolder(PLACE);
    const next = await restart(s);
    await next.acl.syncAll();
    await pass(2 * MINUTE);
    await listsWritten(next);
    expect(await s.drive.stat(PLACE)).toBeUndefined();
  });

  test.each([
    ["finished", true],
    ["started for the first time", false],
  ])(
    "right after boot a delete is %s only once a write from before can't land any more",
    async (_, marked) => {
      const s = setup();
      const { id } = await archived(s);
      if (marked) await t.sql`update projects set delete_started_at = now() where id = ${id}`;
      const next = await restart(s);
      await next.acl.syncAll();

      await next.deletes.start(by, id, "Brownie");
      await passWaiting(MINUTE - SECOND);
      expect(next.calls).toEqual([]);
      await s.drive.write(`${PLACE}/late.md`, Buffer.from("late"));
      await pass(SECOND);
      await ended(next, id);

      expect(await row(id)).toBeUndefined();
      expect(filesUnder(s.drive, PLACE)).toEqual([]);
    },
  );
});

describe("counting an archived project's files", () => {
  test.each([
    [0, { files: 0, more: false }],
    [3, { files: 3, more: false }],
    [1000, { files: 1000, more: false }],
    [1001, { files: 1000, more: true }],
  ])("%i files, at any depth and without what Brownie keeps there", async (count, answer) => {
    const s = setup();
    const { id } = await archived(s);
    for (const path of filesUnder(s.drive, PLACE)) await s.drive.remove(path);
    // More than 1,000 are told apart only among the drive's answer, which this would take a place in.
    if (count < 1000) await s.drive.write(`${guardOf(PLACE)}/x`, Buffer.from("x"));
    for (let i = 0; i < count; i++)
      await s.drive.write(`${PLACE}/d${i % 7}/f${i}`, Buffer.from(""));
    expect(await s.deletes.countFiles(id)).toEqual(answer);
  });

  test("a live project's is refused, and a drive that doesn't answer is 503", async () => {
    const s = setup();
    const { project: live } = await s.service.create(by, { name: "Live" });
    await expect(s.deletes.countFiles(live.id)).rejects.toMatchObject({
      status: 409,
      code: "project_not_archived",
    });
    const { id } = await archived(s);
    s.drive.hold("glob");
    const count = expect(s.deletes.countFiles(id)).rejects.toMatchObject({
      status: 503,
      code: "project_drive_failed",
    });
    await until(() => s.drive.waiting("glob") === 1);
    await vi.advanceTimersByTimeAsync(LOOK);
    await count;
  });
});
