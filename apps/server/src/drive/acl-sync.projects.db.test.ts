import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { insertAgent } from "../agents/testing/rows.ts";
import { createTestDb } from "../test/helpers.ts";
import { testRef } from "../test/principals.ts";
import { AclSync, orgChangeJobs, type SyncJob } from "./acl-sync.ts";
import { type AclEntry, type DriveClient, DriveError } from "./client.ts";
import {
  ADMIN_ONLY_ROOTS,
  accountFolder,
  agentFolder,
  EVERYONE,
  libraryFolder,
  SHARED,
} from "./layout.ts";
import { createFakeDrive } from "./testing/fake-drive.ts";
import { subjectOf } from "./tokens.ts";

const TIMEOUT = 10_000;
const MINUTE = 60_000;

let t: Awaited<ReturnType<typeof createTestDb>>;
const syncs: AclSync[] = [];
/** Every path that a list was written at, in any test. */
const listed: string[] = [];

beforeAll(async () => {
  t = await createTestDb();
});
beforeEach(async () => {
  // Each test has its own drive, so no other test's projects or folder ids.
  await t.sql`delete from projects`;
  await t.sql`update team_settings set everyone_folder_id = null`;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  for (const s of syncs.splice(0)) s.stop();
  vi.useRealTimers();
  // A project's and Everyone's lists are only ever written directly in /shared.
  const elsewhere = listed
    .splice(0)
    .filter(
      (at) =>
        !ADMIN_ONLY_ROOTS.some((root) => root === at) &&
        !/^\/shared\/[^/]+$/.test(at) &&
        !/^\/(agents|library|accounts)\//.test(at),
    );
  expect(elsewhere).toEqual([]);
});
afterAll(() => t.close());

function setup(o: Partial<ConstructorParameters<typeof AclSync>[0]> = {}) {
  const drive = createFakeDrive({ timeoutMs: TIMEOUT });
  const { setAcl } = drive;
  drive.setAcl = (at, entries) => {
    listed.push(at);
    return setAcl(at, entries);
  };
  const log = { warn: vi.fn(), error: vi.fn() };
  const acl = new AclSync({ db: t.db, drive, log, ...o });
  syncs.push(acl);
  const warnings = () => log.warn.mock.calls.map(([o]) => o as Record<string, unknown>);
  /** The timers' next `ms`, then everything they put in the queue. */
  const pass = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
    await acl.attempt([]);
  };
  /** The app stops and starts again on the same drive. */
  const restart = () => {
    acl.stop();
    const next = new AclSync({ db: t.db, drive, log, ...o });
    syncs.push(next);
    return next;
  };
  return { drive, acl, log, warnings, pass, restart };
}
type Fake = ReturnType<typeof createFakeDrive>;

async function agent(o: Partial<Parameters<typeof insertAgent>[1]> = {}): Promise<string> {
  const id = randomUUID();
  await insertAgent(t.sql, { id, handle: `a-${id}`, ...o });
  return id;
}

type Project = { id: string; folder: string; path: string };
let n = 0;
/** A project row, its folders in the order they were made. */
async function project(...assigned: string[]): Promise<Project> {
  const id = randomUUID();
  const folder = `p${String(++n).padStart(4, "0")}`;
  await t.sql`insert into projects (id, name, name_key, folder) values (${id}, 'P', ${id}, ${folder})`;
  for (const a of assigned) await assign(id, a);
  return { id, folder, path: `${SHARED}/${folder}` };
}
const assign = (project: string, a: string) =>
  t.sql`insert into project_agents (project_id, agent_id) values (${project}, ${a})`;
const unassign = (project: string, a: string) =>
  t.sql`delete from project_agents where project_id = ${project} and agent_id = ${a}`;
const folderId = async (project: string) =>
  (await t.sql`select folder_id from projects where id = ${project}`)[0]?.folder_id;

const rw = (id: string, generation = 0): AclEntry => ({
  principal: `user:${subjectOf(id, generation)}`,
  write: true,
});
const job = (p: Project): SyncJob => ({ kind: "project", projectId: p.id });

/** Every `setAcl` on `path` fails while `error` answers one; the answer counts the tries. */
function failing(drive: Fake, path: string, error: () => Error | undefined) {
  const setAcl = drive.setAcl;
  const tries = { count: 0 };
  drive.setAcl = async (p, entries) => {
    if (p === path) {
      tries.count++;
      const e = error();
      if (e) throw e;
    }
    return setAcl(p, entries);
  };
  return tries;
}
const refused = () => new DriveError(500, "internal", "no");

/** Every later call of the method hangs. */
const hang = (drive: Fake, method: keyof DriveClient) =>
  Array.from({ length: 200 }, () => drive.hold(method));
const waitingIn = (drive: Fake) => drive.waiting("setAcl") + drive.waiting("find");
/**
 * Lets the queue go on until `p` ends; each call that hangs is given its timeout. Answers how many there were. `before`:
 * how many calls had theirs already.
 */
async function timeouts(
  drive: Fake,
  p: Promise<unknown>,
  before = waitingIn(drive),
): Promise<number> {
  const waiting = () => waitingIn(drive);
  let over = false;
  const end = () => {
    over = true;
  };
  p.then(end, end);
  let seen = before;
  let count = 0;
  while (!over) {
    await new Promise((r) => setImmediate(r));
    if (waiting() === seen) continue;
    seen = waiting();
    count++;
    await vi.advanceTimersByTimeAsync(TIMEOUT);
  }
  return count;
}

/**
 * The next call of `method` whose paths `is` accepts gets no answer. With `lands` the drive carries it out all the same.
 * The answer tells whether there was one.
 */
function unanswered(
  drive: Fake,
  method: "stat" | "list" | "move" | "removeFolder",
  is: (...paths: string[]) => boolean,
  lands: boolean,
): () => boolean {
  const real = drive[method] as (...paths: string[]) => Promise<unknown>;
  let done = false;
  drive[method] = (async (...paths: string[]) => {
    if (done || !is(...paths)) return real(...paths);
    done = true;
    if (lands) await real(...paths);
    throw new DriveError(504, "timeout", "x");
  }) as never;
  return () => done;
}
/** Where a folder is while it is being removed. */
const aside = (path: string) => path.startsWith(`${SHARED}/.`);
const hidden = async (drive: Fake) =>
  (await drive.list(SHARED)).map((e) => e.path).filter((at) => aside(at));

describe("the lists", () => {
  test("boot gives /shared nobody, Everyone every live agent, a project its subjects, and an archived one nobody", async () => {
    const { drive, acl } = setup();
    const a = await agent();
    const spawned = await agent({ kind: "ephemeral", reportsTo: a });
    const ended = await agent({ kind: "ephemeral", reportsTo: a, terminatedAt: new Date() });
    const other = await agent();
    const p = await project(a);
    const archived = await project(a);
    await t.sql`update projects set archived_at = now() where id = ${archived.id}`;

    await acl.syncAll();

    expect(drive.acl(SHARED)).toEqual([]);
    const live = await t.sql`select id, drive_generation as g from agents
      where archived_at is null and terminated_at is null and kind <> 'session' order by id`;
    expect(drive.acl(EVERYONE)).toEqual(live.map((x) => rw(x.id, x.g)));
    expect(live.map((x) => x.id)).toEqual(expect.arrayContaining([a, spawned, other]));
    expect(live.map((x) => x.id)).not.toContain(ended);
    expect(drive.acl(p.path)).toEqual([a, spawned].sort().map((id) => rw(id)));
    expect(drive.acl(archived.path)).toEqual([]);
    for (const f of [EVERYONE, p.path, archived.path]) expect(drive.anchor(f), f).toBe("on");
  });

  test("a project job writes only its own project", async () => {
    const { drive, acl } = setup();
    const a = await agent();
    const [p, other] = [await project(a), await project(a)];
    await acl.attempt([job(p)]);
    expect(drive.acl(p.path)).toEqual([rw(a)]);
    expect(await drive.stat(other.path)).toBeUndefined();
    expect(await drive.stat(EVERYONE)).toBeUndefined();
  });
});

describe("boot", () => {
  test.each([
    ["is refused", refused],
    ["loses the connection", () => new DriveError(502, "connection_lost", "x")],
    ["times out", () => new DriveError(504, "timeout", "x")],
  ])(
    "one project whose write %s doesn't stop it, and every project gets its list",
    async (_, error) => {
      const { drive, acl, pass } = setup();
      const a = await agent();
      const all = [await project(a), await project(a), await project(a)];
      let down = true;
      failing(drive, all[1]?.path as string, () => (down ? error() : undefined));

      await acl.syncAll();
      expect(drive.acl(all[0]?.path as string)).toEqual([rw(a)]);
      expect(drive.acl(agentFolder(testRef(a)))).toBeDefined();

      // The one that fails doesn't keep the others from their turn.
      await pass(1000);
      await pass(2000);
      expect(drive.acl(all[2]?.path as string)).toEqual([rw(a)]);
      down = false;
      await pass(MINUTE);
      expect(drive.acl(all[1]?.path as string)).toEqual([rw(a)]);
    },
  );

  test.each([SHARED, EVERYONE])("a failure on %s stops it", async (path) => {
    const { drive, acl } = setup();
    failing(drive, path, refused);
    await expect(acl.syncAll()).rejects.toMatchObject({ code: "internal" });
  });
});

describe("a restart while a write without an answer may still land", () => {
  const skill = libraryFolder("s", "tdd");
  const account = accountFolder("acct");
  test.each<[string, (a: string, p: Project) => { job: SyncJob; path: string }]>([
    ["a project", (_a, p) => ({ job: job(p), path: p.path })],
    ["Everyone", () => ({ job: { kind: "shared" }, path: EVERYONE })],
    ["an agent", (a) => ({ job: { kind: "agent", agentId: a }, path: agentFolder(testRef(a)) })],
    ["a skill", () => ({ job: { kind: "skills" }, path: skill })],
    ["an account", () => ({ job: { kind: "accounts" }, path: account })],
  ])("%s: it lands after boot's list, which is written again after 60 s", async (_, of) => {
    const a = await agent();
    const { drive, acl, pass, restart } = setup({
      skillCarriers: async () => [{ folder: skill, refs: [testRef(a)] }],
      accountCarriers: async () => [
        { accountKey: "acct", credential: "c", agents: [{ id: a, ref: testRef(a), handle: "a" }] },
      ],
    });
    const p = await project(a);
    const { job: write, path } = of(a, p);
    await acl.attempt([write]);
    const mine = () =>
      (drive.acl(path) ?? []).map((e) => e.principal).filter((x) => x.startsWith(`user:${a}.`));
    const land = drive.hold("setAcl");
    await timeouts(drive, acl.attempt([write]));
    await t.sql`update agents set drive_generation = 1 where id = ${a}`;

    const next = restart();
    await next.syncAll();
    expect(mine()).toEqual([`user:${subjectOf(a, 1)}`]);
    land();
    await vi.waitFor(() => expect(mine()).toEqual([`user:${subjectOf(a, 0)}`]));
    await pass(MINUTE);
    await next.attempt([]);
    expect(mine()).toEqual([`user:${subjectOf(a, 1)}`]);
  });

  test("a project's folder is settled a minute after boot, also when its delete has started", async () => {
    const { drive, acl, pass } = setup();
    const [p, deleting] = [await project(), await project()];
    await t.sql`update projects set archived_at = now(), delete_started_at = now() where id = ${deleting.id}`;
    await acl.syncAll();
    const settled = vi.fn();
    for (const x of [p, deleting]) void acl.whenSettled(x.id).then(() => settled(x.id));
    await pass(MINUTE - 1000);
    // Time for the reads of one that wouldn't wait.
    for (let i = 0; i < 20; i++) await t.sql`select 1`;
    expect(settled).not.toHaveBeenCalled();
    await pass(1000);
    await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(2));
    expect(await drive.stat(deleting.path)).toBeUndefined();
  });

  test("the second write doesn't make boot fail, and a drive that hangs by then holds a removal up for two timeouts at most", async () => {
    const { drive, acl } = setup();
    const a = await agent();
    const all: Project[] = [];
    for (let i = 0; i < 10; i++) all.push(await project(a));
    await acl.syncAll();
    hang(drive, "setAcl");
    hang(drive, "find");
    await vi.advanceTimersByTimeAsync(MINUTE);
    const removal = acl.exclusive((lists) => lists.write(all[0]?.id as string, { without: [a] }));
    // The first second write may hang by now.
    expect(await timeouts(drive, removal, 0)).toBeLessThanOrEqual(2);
    await expect(removal).rejects.toMatchObject({ code: "timeout" });
  });

  test("nothing is written again after stop", async () => {
    const { drive, acl, pass } = setup();
    await project(await agent());
    await acl.syncAll();
    const writes = (["setAcl", "setAnchor", "move", "removeFolder"] as const).map((method) =>
      vi.spyOn(drive, method),
    );
    acl.stop();
    await pass(10 * MINUTE);
    for (const write of writes) expect(write).not.toHaveBeenCalled();
  });
});

describe("retries", () => {
  test("a failed project is tried again after 1 s, then 2, 4 and so on up to 60 s, and never after stop", async () => {
    const { drive, acl, pass } = setup();
    const p = await project();
    const tries = failing(drive, p.path, refused);
    await acl.attempt([job(p)]);
    // Each run of the job tries three times.
    let expected = 3;
    for (const s of [1, 2, 4, 8, 16, 32, 60, 60]) {
      await pass(s * 1000 - 1);
      expect(tries.count, `before ${s} s`).toBe(expected);
      await pass(1);
      expect(tries.count, `after ${s} s`).toBe(expected + 3);
      expected += 3;
    }
    acl.stop();
    await pass(10 * MINUTE);
    expect(tries.count).toBe(expected);
  });

  test("every failed job shares one timer, which starts at 1 s again once anything works", async () => {
    const { drive, acl, pass } = setup();
    const [bad, good] = [await project(), await project()];
    await acl.attempt([job(bad), job(good)]);
    let goodFails = true;
    const badTries = failing(drive, bad.path, refused);
    const goodTries = failing(drive, good.path, () => (goodFails ? refused() : undefined));
    await acl.attempt([job(bad), job(good)]);
    await pass(1000);
    expect([badTries.count, goodTries.count]).toEqual([6, 6]);
    goodFails = false;
    await pass(2000);
    expect([badTries.count, goodTries.count]).toEqual([9, 7]);
    await pass(1000);
    expect([badTries.count, goodTries.count]).toEqual([12, 7]);
  });

  test("Everyone's failure doesn't keep the projects from their lists, and it is retried", async () => {
    const { drive, acl, pass } = setup();
    const a = await agent();
    const p = await project(a);
    let down = true;
    failing(drive, EVERYONE, () => (down ? refused() : undefined));
    await acl.attempt([{ kind: "shared" }]);
    expect(drive.acl(p.path)).toEqual([rw(a)]);
    down = false;
    await pass(1000);
    expect(drive.acl(EVERYONE)).toContainEqual(rw(a));
  });

  test("one agent's folder that fails doesn't keep the agents beside it from their lists", async () => {
    const { drive, acl, pass } = setup();
    const m = await agent();
    const reports = [await agent({ reportsTo: m }), await agent({ reportsTo: m })].sort();
    const [first, second] = reports.map((id) => agentFolder(testRef(id))) as [string, string];
    let down = true;
    failing(drive, first, () => (down ? refused() : undefined));
    await acl.attempt([{ kind: "reports", agentId: m }]);
    expect(drive.acl(second)).toBeDefined();
    down = false;
    await pass(1000);
    expect(drive.acl(first)).toEqual(expect.arrayContaining([rw(reports[0] as string)]));
  });

  test("an archived agent whose project write failed is off the list after the retry", async () => {
    const { drive, acl, pass } = setup();
    const [a, b] = [await agent(), await agent()];
    const p = await project(a, b);
    await acl.attempt([job(p)]);
    let down = true;
    failing(drive, p.path, () => (down ? refused() : undefined));
    await t.sql`update agents set archived_at = now() where id = ${a}`;
    await acl.attempt([{ kind: "shared" }]);
    expect(drive.acl(p.path)).toContainEqual(rw(a));
    down = false;
    await pass(1000);
    expect(drive.acl(p.path)).toEqual([rw(b)]);
  });

  test("with a hung drive and 20 projects to retry, a removal fails within two timeouts", async () => {
    const { drive, acl } = setup();
    const a = await agent();
    const all: Project[] = [];
    for (let i = 0; i < 20; i++) all.push(await project(a));
    await acl.syncAll();
    hang(drive, "setAcl");
    hang(drive, "find");
    // The jobs after the first that hangs aren't tried: one timeout, not 20.
    expect(await timeouts(drive, acl.attempt(all.map(job)))).toBe(1);

    await vi.advanceTimersByTimeAsync(1000);
    const removal = acl.exclusive((lists) => lists.write(all[0]?.id as string, { without: [a] }));
    expect(await timeouts(drive, removal)).toBeLessThanOrEqual(2);
    await expect(removal).rejects.toMatchObject({ code: "timeout" });
  });

  test.each<[string, SyncJob, "skillCarriers" | "accountCarriers"]>([
    ["has which skill", { kind: "skills" }, "skillCarriers"],
    ["is on which account", { kind: "accounts" }, "accountCarriers"],
  ])("a hung read of who %s holds the queue no longer than a drive call", async (_, hung, who) => {
    const carriers = vi.fn(() => new Promise<never>(() => {}));
    const { drive, acl, log } = setup({ [who]: carriers });
    const a = await agent();
    const p = await project(a);
    const read = acl.attempt([hung]);
    await vi.waitFor(() => expect(carriers).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(TIMEOUT);
    await read;
    expect(log.error).toHaveBeenCalledTimes(1);
    await acl.attempt([job(p)]);
    expect(drive.acl(p.path)).toEqual([rw(a)]);
  });
});

describe("a write that times out", () => {
  const skill = libraryFolder("s", "tdd");
  const account = accountFolder("acct");

  test.each<[string, (a: string, p: Project) => { job: SyncJob; path: string }]>([
    ["a project", (_a, p) => ({ job: job(p), path: p.path })],
    ["Everyone", () => ({ job: { kind: "shared" }, path: EVERYONE })],
    ["an agent", (a) => ({ job: { kind: "agent", agentId: a }, path: agentFolder(testRef(a)) })],
    ["a skill", () => ({ job: { kind: "skills" }, path: skill })],
    ["an account", () => ({ job: { kind: "accounts" }, path: account })],
  ])(
    "and lands after a newer list of %s doesn't win: the list is written again after 60 s",
    async (_, of) => {
      const a = await agent();
      const { drive, acl, pass } = setup({
        skillCarriers: async () => [{ folder: skill, refs: [testRef(a)] }],
        accountCarriers: async () => [
          {
            accountKey: "acct",
            credential: "c",
            agents: [{ id: a, ref: testRef(a), handle: "a" }],
          },
        ],
      });
      const p = await project(a);
      const { job: write, path } = of(a, p);
      await acl.attempt([write]);
      const mine = () =>
        (drive.acl(path) ?? []).map((e) => e.principal).filter((x) => x.startsWith(`user:${a}.`));
      expect(mine()).toEqual([`user:${subjectOf(a, 0)}`]);

      const land = drive.hold("setAcl");
      expect(await timeouts(drive, acl.attempt([write]))).toBe(1);
      await t.sql`update agents set drive_generation = 1 where id = ${a}`;
      await acl.attempt([write]);
      expect(mine()).toEqual([`user:${subjectOf(a, 1)}`]);
      land();
      await vi.waitFor(() => expect(mine()).toEqual([`user:${subjectOf(a, 0)}`]));

      await pass(MINUTE);
      expect(mine()).toEqual([`user:${subjectOf(a, 1)}`]);
    },
  );

  test("settles its folder only with the second write, 60 s after the first that works", async () => {
    const { drive, acl, pass } = setup();
    const a = await agent();
    const p = await project(a);
    await acl.attempt([job(p)]);
    await acl.whenSettled(p.id);

    const settled = vi.fn();
    const land = drive.hold("setAcl");
    await timeouts(drive, acl.attempt([job(p)]));
    const waiting = acl.whenSettled(p.id).then(settled);
    await pass(1000);
    // Later writes that work neither settle it nor put the second write off.
    await pass(MINUTE - 1000);
    await acl.attempt([job(p)]);
    expect(settled).not.toHaveBeenCalled();
    await pass(1000);
    await waiting;
    expect(settled).toHaveBeenCalled();
    land();
  });

  test("starts over when the second write times out too", async () => {
    const { drive, acl, pass } = setup();
    const p = await project();
    await acl.attempt([job(p)]);
    const settled = vi.fn();
    drive.hold("setAcl");
    await timeouts(drive, acl.attempt([job(p)]));
    await pass(1000);
    drive.hold("setAcl");
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(await timeouts(drive, acl.attempt([]))).toBe(1);
    void acl.whenSettled(p.id).then(settled);
    await pass(1000);
    await pass(MINUTE - 1);
    expect(settled).not.toHaveBeenCalled();
    await pass(1);
    await vi.waitFor(() => expect(settled).toHaveBeenCalled());
  });

  test("after stop nothing is written, and who waits for the folder is told", async () => {
    const { drive, acl, pass } = setup();
    const p = await project();
    await acl.attempt([job(p)]);
    drive.hold("setAcl");
    await timeouts(drive, acl.attempt([job(p)]));
    await pass(1000);
    const waiting = expect(acl.whenSettled(p.id)).rejects.toThrow("stopped");
    const tries = failing(drive, p.path, () => undefined);
    await acl.attempt([]);
    acl.stop();
    await waiting;
    await pass(10 * MINUTE);
    expect(tries.count).toBe(0);
  });

  test("while adding an agent, and lands after the add was undone and repaired, leaves the agent off the list", async () => {
    const { drive, acl, pass } = setup();
    const [a, b] = [await agent(), await agent()];
    const p = await project(a);
    await acl.attempt([job(p)]);

    const land = drive.hold("setAcl");
    const add = acl.exclusive(async (lists) => {
      await assign(p.id, b);
      try {
        await lists.write(p.id);
      } catch (err) {
        await unassign(p.id, b);
        throw err;
      }
    });
    await timeouts(drive, add);
    await expect(add).rejects.toMatchObject({ code: "timeout" });
    await acl.attempt([]);
    expect(drive.acl(p.path)).toEqual([rw(a)]);
    land();
    await vi.waitFor(() => expect(drive.acl(p.path)).toContainEqual(rw(b)));

    await pass(MINUTE);
    expect(drive.acl(p.path)).toEqual([rw(a)]);
  });

  test("of a project that is gone can't give its agents a new project's folder of the same name", async () => {
    const { drive, acl, pass } = setup();
    const [a, b] = [await agent(), await agent()];
    const old = await project(a);
    await acl.attempt([job(old)]);
    const land = drive.hold("setAcl");
    await timeouts(drive, acl.attempt([job(old)]));
    await t.sql`delete from projects where id = ${old.id}`;
    const id = randomUUID();
    await t.sql`insert into projects (id, name, name_key, folder) values (${id}, 'P', ${id}, ${old.folder})`;
    await assign(id, b);
    await acl.attempt([{ kind: "project", projectId: id }]);
    land();
    await vi.waitFor(() => expect(drive.acl(old.path)).toEqual([rw(a)]));

    await pass(MINUTE);
    expect(drive.acl(old.path)).toEqual([rw(b)]);
  });
});

describe("exclusive", () => {
  test("a sync queued while it takes an agent off and saves can't put the agent back", async () => {
    const { drive, acl } = setup();
    const [a, b] = [await agent(), await agent()];
    const p = await project(a, b);
    await acl.attempt([job(p)]);
    let queued: Promise<void> | undefined;
    await acl.exclusive(async (lists) => {
      await lists.write(p.id, { without: [a] });
      queued = acl.attempt([{ kind: "shared" }]);
      for (let i = 0; i < 20; i++) await t.sql`select 1`;
      expect(drive.acl(p.path)).toEqual([rw(b)]);
      await unassign(p.id, a);
    });
    await queued;
    expect(drive.acl(p.path)).toEqual([rw(b)]);
  });

  test("a callback that takes an agent off and then throws leaves the agent on the list", async () => {
    const { drive, acl } = setup();
    const [a, b] = [await agent(), await agent()];
    const p = await project(a, b);
    await acl.attempt([job(p)]);
    const both = drive.acl(p.path);

    await expect(
      acl.exclusive(async (lists) => {
        await lists.write(p.id, { without: [a] });
        expect(drive.acl(p.path)).toEqual([rw(b)]);
        throw new Error("the save failed");
      }),
    ).rejects.toThrow("the save failed");

    expect(both).toHaveLength(2);
    expect(drive.acl(p.path)).toEqual(both);
  });

  test("a repair that fails is retried, and a project whose row is gone is skipped", async () => {
    const { drive, acl, pass, log } = setup();
    const a = await agent();
    const [p, undone] = [await project(a), await project(a)];
    await acl.attempt([job(p)]);
    let down = false;
    failing(drive, p.path, () => (down ? refused() : undefined));
    await expect(
      acl.exclusive(async (lists) => {
        await lists.write(p.id, { empty: true });
        await lists.write(undone.id);
        await t.sql`delete from projects where id = ${undone.id}`;
        await drive.removeFolder(undone.path);
        down = true;
        throw new Error("the save failed");
      }),
    ).rejects.toThrow("the save failed");
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(await drive.stat(undone.path)).toBeUndefined();
    expect(drive.acl(p.path)).toEqual([]);
    down = false;
    await pass(1000);
    expect(drive.acl(p.path)).toEqual([rw(a)]);
  });

  test("a write the callback neither waits for nor reports is finished, and repaired, before the next job", async () => {
    const { drive, acl } = setup();
    const a = await agent();
    const p = await project(a);
    let left = 3;
    failing(drive, p.path, () => (left-- > 0 ? refused() : undefined));
    await acl.exclusive(async (lists) => {
      void lists.write(p.id);
    });
    expect(drive.acl(p.path)).toEqual([rw(a)]);
  });

  test("its lists refuse once it is over, and a project that isn't there is an error", async () => {
    const { acl } = setup();
    const p = await project();
    const late = await acl.exclusive(async (lists) => lists);
    expect(() => late.write(p.id)).toThrow("over");
    await expect(acl.exclusive((lists) => lists.write(randomUUID()))).rejects.toThrow("no project");
  });

  test("create makes an empty folder with history; a taken name is refused and left alone", async () => {
    const { drive, acl } = setup();
    const { folderId: id } = await acl.exclusive((lists) => lists.create("new"));
    expect(await drive.stat("/shared/new")).toMatchObject({ kind: "dir", id });
    expect(drive.acl("/shared/new")).toEqual([]);
    expect(drive.anchor("/shared/new")).toBe("on");
    await drive.write("/shared/left/f", Buffer.from("x"));
    for (const folder of ["new", "left"])
      await expect(acl.exclusive((lists) => lists.create(folder))).rejects.toMatchObject({
        status: 409,
        code: "taken",
      });
    expect(drive.acl("/shared/left")).toBeUndefined();
  });

  test("create that can't turn history on leaves no folder", async () => {
    const { drive, acl } = setup();
    drive.setAnchor = async () => {
      throw refused();
    };
    await expect(acl.exclusive((lists) => lists.create("new"))).rejects.toMatchObject({
      code: "internal",
    });
    expect(await drive.stat("/shared/new")).toBeUndefined();
  });

  test("discard removes the folder it made, and no other", async () => {
    const { drive, acl } = setup();
    const p = await project();
    await acl.attempt([job(p)]);
    await acl.exclusive(async (lists) => {
      await lists.create("new");
      await lists.discard("new");
    });
    expect(await drive.stat("/shared/new")).toBeUndefined();
    await expect(acl.exclusive((lists) => lists.discard(p.folder))).rejects.toThrow("didn't make");
    expect(await drive.stat(p.path)).toBeDefined();
  });
});

describe("a folder that create made and that has to go", () => {
  /** A new project in the folder, with an agent and a file. */
  async function newer(acl: AclSync, drive: Fake, folder: string) {
    const a = await agent();
    const id = randomUUID();
    await acl.exclusive(async (lists) => {
      const { folderId } = await lists.create(folder);
      await t.sql`insert into projects (id, name, name_key, folder, folder_id)
        values (${id}, 'P', ${id}, ${folder}, ${folderId})`;
      await assign(id, a);
      await lists.write(id);
    });
    await drive.write(`${SHARED}/${folder}/plan.md`, Buffer.from("plan"));
    return {
      whole: async () => {
        expect((await drive.read(`${SHARED}/${folder}/plan.md`))?.body.toString()).toBe("plan");
        expect(drive.acl(`${SHARED}/${folder}`)).toEqual([rw(a)]);
        expect((await drive.stat(`${SHARED}/${folder}`))?.id).toBe(await folderId(id));
      },
    };
  }
  /** Both ways that one goes: the callback discards it, or create can't turn its history on. */
  const ways: [string, (acl: AclSync, drive: Fake) => Promise<unknown>][] = [
    [
      "discard",
      (acl) =>
        acl.exclusive(async (lists) => {
          await lists.create("new");
          await lists.discard("new");
        }),
    ],
    [
      "create",
      (acl, drive) => {
        const setAnchor = drive.setAnchor;
        drive.setAnchor = async () => {
          drive.setAnchor = setAnchor;
          throw refused();
        };
        return acl.exclusive((lists) => lists.create("new"));
      },
    ],
  ];

  test.each(
    ways.flatMap(([way, go]) =>
      (["removeFolder", "move"] as const).map((method) => [way, method, go] as const),
    ),
  )("%s: a late %s never takes a newer project's folder", async (_, method, go) => {
    const { drive, acl, pass } = setup();
    const land = drive.hold(method);
    const gone = go(acl, drive);
    gone.catch(() => {});
    await vi.waitFor(() => expect(drive.waiting(method)).toBe(1));
    await vi.advanceTimersByTimeAsync(TIMEOUT);
    await expect(gone).rejects.toMatchObject({ code: "timeout" });
    // The retry finishes it, so its name is free again.
    await pass(1000);
    expect(await drive.stat("/shared/new")).toBeUndefined();
    expect(await hidden(drive)).toEqual([]);

    const { whole } = await newer(acl, drive, "new");
    land();
    await vi.waitFor(() => expect(drive.waiting(method)).toBe(0));
    await pass(MINUTE);
    await pass(1000);
    await whole();
    expect(await hidden(drive)).toEqual([]);
  });

  test("a late move that takes what was uploaded there since puts it back with the second write", async () => {
    const { drive, acl, pass } = setup();
    const land = drive.hold("move");
    const gone = acl.exclusive(async (lists) => {
      await lists.create("new");
      await lists.discard("new");
    });
    gone.catch(() => {});
    await vi.waitFor(() => expect(drive.waiting("move")).toBe(1));
    await vi.advanceTimersByTimeAsync(TIMEOUT);
    await expect(gone).rejects.toMatchObject({ code: "timeout" });
    await pass(1000);
    await drive.write("/shared/new/plan.md", Buffer.from("plan"));
    land();
    await vi.waitFor(() => expect(drive.waiting("move")).toBe(0));
    expect(await hidden(drive)).toHaveLength(1);
    await pass(MINUTE);
    expect((await drive.read("/shared/new/plan.md"))?.body.toString()).toBe("plan");
    expect(await hidden(drive)).toEqual([]);
  });

  test("discard of one that holds something by then keeps it, with nobody on its list", async () => {
    const { drive, acl, warnings } = setup();
    const p = await project(await agent());
    await acl.exclusive(async (lists) => {
      const { folderId } = await lists.create(p.folder);
      await t.sql`update projects set folder_id = ${folderId} where id = ${p.id}`;
      await lists.write(p.id);
      expect(drive.acl(p.path)).toHaveLength(1);
      await drive.write(`${p.path}/plan.md`, Buffer.from("plan"));
      await t.sql`delete from projects where id = ${p.id}`;
      await lists.discard(p.folder);
    });
    expect((await drive.read(`${p.path}/plan.md`))?.body.toString()).toBe("plan");
    expect(drive.acl(p.path)).toEqual([]);
    expect(warnings()).toHaveLength(1);
  });

  test("a discard that is refused fails, and its list is emptied by the retry", async () => {
    const { drive, acl, pass } = setup();
    const p = await project(await agent());
    let down = false;
    failing(drive, p.path, () => (down ? refused() : undefined));
    await expect(
      acl.exclusive(async (lists) => {
        const { folderId } = await lists.create(p.folder);
        await t.sql`update projects set folder_id = ${folderId} where id = ${p.id}`;
        await lists.write(p.id);
        await t.sql`delete from projects where id = ${p.id}`;
        down = true;
        await lists.discard(p.folder);
      }),
    ).rejects.toMatchObject({ code: "internal" });
    down = false;
    await pass(1000);
    expect(await drive.stat(p.path)).toBeUndefined();
  });
});

describe("a folder that isn't at its place", () => {
  /** A project and Everyone, each with its folder made and an agent that must lose it. */
  async function placed(which: "a project" | "Everyone") {
    const s = setup();
    const a = await agent();
    const p = await project(a);
    await s.acl.attempt([{ kind: "shared" }]);
    expect(s.warnings()).toEqual([]);
    const path = which === "Everyone" ? EVERYONE : p.path;
    await s.drive.write(`${path}/plan.md`, Buffer.from("plan"));
    const stored = async () =>
      which === "Everyone"
        ? (await t.sql`select everyone_folder_id as id from team_settings`)[0]?.id
        : folderId(p.id);
    await t.sql`update agents set drive_generation = 1 where id = ${a}`;
    return {
      ...s,
      path,
      name: which === "Everyone" ? "everyone" : p.id,
      stored,
      run: () => s.acl.attempt([which === "Everyone" ? { kind: "shared" } : job(p)]),
      right: (at: string) => {
        expect(s.drive.acl(at)).toContainEqual(rw(a, 1));
        expect(s.drive.acl(at)).not.toContainEqual(rw(a, 0));
      },
    };
  }

  test.each(["a project", "Everyone"] as const)(
    "%s: it is put back with the right list, and logged",
    async (which) => {
      const { drive, path, name, stored, run, right, warnings } = await placed(which);
      const id = await stored();
      await drive.move(path, "/else/where");

      await run();

      right(path);
      expect(await drive.stat("/else/where")).toBeUndefined();
      expect((await drive.read(`${path}/plan.md`))?.body.toString()).toBe("plan");
      expect(await stored()).toBe(id);
      expect(warnings()).toEqual([{ project: name, from: "/else/where", to: path }]);
    },
  );

  test.each(["a project", "Everyone"] as const)(
    "%s: with something else at its place, that is set aside with its files and logged once, and the folder is put back",
    async (which) => {
      const { drive, path, name, run, right, warnings, pass } = await placed(which);
      await drive.move(path, "/else/where");
      await drive.write(`${path}/other.md`, Buffer.from("other"));

      await run();
      right(path);
      for (const s of [1, 2, 4]) await pass(s * 1000);

      expect((await drive.read(`${path}/plan.md`))?.body.toString()).toBe("plan");
      expect(await drive.stat("/else/where")).toBeUndefined();
      const [at] = (await hidden(drive)) as [string];
      expect((await drive.read(`${at}/other.md`))?.body.toString()).toBe("other");
      expect(drive.acl(at)).toEqual([]);
      expect(warnings()).toEqual([
        { project: name, from: "/else/where", to: path },
        { project: name, folder: at, id: (await drive.stat(at))?.id },
      ]);
    },
  );

  test.each(["a project", "Everyone"] as const)(
    "%s: what was at its place and held the folder is set aside, and the folder is put back",
    async (which) => {
      const { drive, path, run, right } = await placed(which);
      await drive.move(path, "/else/where");
      await drive.write(`${path}/other.md`, Buffer.from("other"));
      await drive.move("/else/where", `${path}/sub`);
      await run();
      right(path);
      expect((await drive.read(`${path}/plan.md`))?.body.toString()).toBe("plan");
      const [at] = (await hidden(drive)) as [string];
      expect((await drive.read(`${at}/other.md`))?.body.toString()).toBe("other");
    },
  );

  test.each(["a project", "Everyone"] as const)(
    "a project and %s at each other's place both go back, with their own lists and files",
    async (which) => {
      const { drive, acl, pass } = setup();
      const [a, b] = [await agent(), await agent()];
      const [p, q] = [await project(a), await project(b)];
      await acl.attempt([{ kind: "shared" }]);
      const theirs = which === "Everyone" ? EVERYONE : q.path;
      const lists = [p.path, theirs].map((at) => drive.acl(at));
      const ids = [(await drive.stat(p.path))?.id, (await drive.stat(theirs))?.id];
      await drive.write(`${p.path}/p.md`, Buffer.from("p"));
      await drive.write(`${theirs}/q.md`, Buffer.from("q"));
      await drive.move(p.path, "/else/where");
      await drive.move(theirs, p.path);
      await drive.move("/else/where", theirs);

      await acl.attempt([job(p)]);
      expect(drive.acl(p.path)).toEqual(lists[0]);
      // Its own list goes with it until its own job puts it back.
      expect(drive.acl((await hidden(drive))[0] as string)).toEqual(lists[1]);
      await pass(1000);

      expect([(await drive.stat(p.path))?.id, (await drive.stat(theirs))?.id]).toEqual(ids);
      expect([p.path, theirs].map((at) => drive.acl(at))).toEqual(lists);
      expect(await drive.stat(`${p.path}/p.md`)).toBeDefined();
      expect(await drive.stat(`${theirs}/q.md`)).toBeDefined();
      expect(await hidden(drive)).toEqual([]);
    },
  );

  test("two projects at each other's place go back in one run for all, and at boot", async () => {
    const { drive, acl, restart } = setup();
    const [a, b] = [await agent(), await agent()];
    const [p, q] = [await project(a), await project(b)];
    await acl.attempt([{ kind: "shared" }]);
    const swap = async () => {
      await drive.move(p.path, "/else/where");
      await drive.move(q.path, p.path);
      await drive.move("/else/where", q.path);
    };
    for (const run of [() => acl.attempt([{ kind: "shared" }]), () => restart().syncAll()]) {
      await swap();
      await run();
      expect((await drive.stat(p.path))?.id).toBe(await folderId(p.id));
      expect((await drive.stat(q.path))?.id).toBe(await folderId(q.id));
      expect(drive.acl(p.path)).toEqual([rw(a)]);
      expect(drive.acl(q.path)).toEqual([rw(b)]);
      expect(await hidden(drive)).toEqual([]);
    }
  });

  test("something else arrives at its place: that is closed and set aside, and the folder is found again", async () => {
    const { drive, acl } = setup();
    const [a, b] = [await agent(), await agent()];
    const p = await project(a);
    await acl.attempt([job(p)]);
    await drive.move(p.path, "/else/where");
    const move = drive.move;
    let first = true;
    drive.move = async (from, to) => {
      if (first && from === "/else/where") {
        first = false;
        await move("/else/where", "/else/again");
        await drive.write("/else/where/other.md", Buffer.from("other"));
      }
      return move(from, to);
    };
    await acl.exclusive(async (lists) => {
      await assign(p.id, b);
      await lists.write(p.id);
    });
    expect((await drive.stat(p.path))?.id).toBe(await folderId(p.id));
    expect(drive.acl(p.path)).toEqual([a, b].sort().map((id) => rw(id)));
    const [at] = (await hidden(drive)) as [string];
    expect(drive.acl(at)).toEqual([]);
    expect(await drive.stat(`${at}/other.md`)).toBeDefined();
  });

  test("something else arrives at its place at every try: the job fails, and nothing that arrived keeps a list", async () => {
    const { drive, acl, pass } = setup();
    const a = await agent();
    const p = await project(a);
    await acl.attempt([job(p)]);
    await drive.move(p.path, "/else/0");
    const { move, setAcl } = drive;
    let n = 0;
    drive.move = async (from, to) => {
      if (n < 3 && from === `/else/${n}`) {
        await move(from, `/else/${++n}`);
        await setAcl("/agents/other", [rw(a)]);
        await drive.write("/agents/other/other.md", Buffer.from("other"));
        await move("/agents/other", from);
      }
      return move(from, to);
    };
    await expect(acl.exclusive((lists) => lists.write(p.id, { without: [a] }))).rejects.toThrow(
      "Something else",
    );
    expect(n).toBe(3);
    const at = await hidden(drive);
    expect(at).toHaveLength(3);
    expect(at.map((x) => drive.acl(x))).toEqual([[], [], []]);
    await pass(1000);
    expect((await drive.stat(p.path))?.id).toBe(await folderId(p.id));
  });

  test("a job tries three times to put the folder back, then fails, and nothing is written", async () => {
    const { drive, acl, pass, log } = setup();
    const a = await agent();
    const p = await project(a);
    await acl.attempt([job(p)]);
    await drive.move(p.path, "/else/where");
    await t.sql`update agents set drive_generation = 1 where id = ${a}`;
    const move = drive.move;
    let left = 5;
    drive.move = async (from, to) => {
      if (left-- > 0) throw refused();
      return move(from, to);
    };
    const setAcl = vi.spyOn(drive, "setAcl");
    await acl.attempt([job(p)]);
    expect(left).toBe(2);
    expect(setAcl).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledTimes(1);
    // The next run's third try works.
    await pass(1000);
    expect(drive.acl(p.path)).toEqual([rw(a, 1)]);
    expect(log.error).toHaveBeenCalledTimes(1);
  });

  test("a removal that fails stays failed: the retry writes the list with the agent", async () => {
    const { drive, acl, pass } = setup();
    const [a, b] = [await agent(), await agent()];
    const p = await project(a, b);
    await acl.attempt([job(p)]);
    await drive.move(p.path, "/else/where");
    const move = drive.move;
    drive.move = async () => {
      throw refused();
    };
    await expect(
      acl.exclusive(async (lists) => {
        await lists.write(p.id, { without: [a] });
        await unassign(p.id, a);
      }),
    ).rejects.toMatchObject({ cause: { code: "internal" } });
    drive.move = move;
    await pass(1000);
    expect(await t.sql`select 1 from project_agents where agent_id = ${a}`).toHaveLength(1);
    expect(drive.acl(p.path)).toEqual([a, b].sort().map((id) => rw(id)));
    expect(await drive.stat("/else/where")).toBeUndefined();
  });

  test.each(["a project", "Everyone"] as const)(
    "%s: when it is gone it is made again with the right list, history and its new id, and logged",
    async (which) => {
      const { drive, path, name, stored, run, right, warnings } = await placed(which);
      const id = await stored();
      await drive.removeFolder(path);

      await run();

      right(path);
      expect(drive.anchor(path)).toBe("on");
      expect(await stored()).not.toBe(id);
      expect(await stored()).toBe((await drive.stat(path))?.id);
      expect(warnings()).toEqual([{ project: name, folder: path }]);
    },
  );

  test("a removal with something else at the place succeeds, and the agent is on neither list", async () => {
    const { drive, acl } = setup();
    const [a, b] = [await agent(), await agent()];
    const p = await project(a, b);
    await acl.attempt([job(p)]);
    await drive.move(p.path, "/else/where");
    await drive.setAcl(p.path, [rw(a)]);
    await drive.write(`${p.path}/other.md`, Buffer.from("other"));
    await acl.exclusive(async (lists) => {
      await lists.write(p.id, { without: [a] });
      await unassign(p.id, a);
    });
    expect(drive.acl(p.path)).toEqual([rw(b)]);
    expect((await hidden(drive)).map((at) => drive.acl(at))).toEqual([[]]);
  });

  test("a gone project never takes over another project's folder that is in its place", async () => {
    const { drive, acl, pass } = setup();
    const [a, b] = [await agent(), await agent()];
    const [p, q] = [await project(a), await project(b)];
    await acl.attempt([job(p), job(q)]);
    await drive.removeFolder(p.path);
    await drive.move(q.path, p.path);

    const theirs = await folderId(q.id);
    await acl.attempt([job(p)]);
    expect(await folderId(p.id)).not.toBe(theirs);
    expect(drive.acl(p.path)).toEqual([rw(a)]);
    await pass(1000);
    expect((await drive.stat(q.path))?.id).toBe(theirs);
    expect(drive.acl(q.path)).toEqual([rw(b)]);
    expect(drive.acl(p.path)).toEqual([rw(a)]);
  });

  test("a removal whose first try doesn't reach the folder works at the next try", async () => {
    const { drive, acl } = setup();
    const [a, b] = [await agent(), await agent()];
    const p = await project(a, b);
    await acl.attempt([job(p)]);
    const find = drive.find;
    drive.find = async (ids) => {
      const found = await find(ids);
      drive.find = find;
      await drive.move(p.path, "/else/where");
      return found;
    };
    await acl.exclusive((lists) => lists.write(p.id, { without: [a] }));
    expect(drive.acl(p.path)).toEqual([rw(b)]);
    expect(await drive.stat("/else/where")).toBeUndefined();
  });

  test("a project whose delete has started is never made again", async () => {
    const { drive, acl } = setup();
    const p = await project(await agent());
    await acl.attempt([job(p)]);
    await t.sql`update projects set archived_at = now(), delete_started_at = now() where id = ${p.id}`;
    await drive.removeFolder(p.path);
    await acl.syncAll();
    await acl.attempt([job(p)]);
    expect(await drive.stat(p.path)).toBeUndefined();
  });
});

describe("Everyone's folder can't be put at its place", () => {
  const skill = libraryFolder("s", "tdd");
  const account = accountFolder("acct");
  const AWAY = "/else/where";

  /** Everyone's folder is at `AWAY`, and an agent's new generation is on no list yet. */
  async function away() {
    const a = await agent();
    const s = setup({
      skillCarriers: async () => [{ folder: skill, refs: [testRef(a)] }],
      accountCarriers: async () => [
        { accountKey: "acct", credential: "c", agents: [{ id: a, ref: testRef(a), handle: "a" }] },
      ],
    });
    const p = await project(a);
    await s.acl.syncAll();
    const id = (await s.drive.stat(EVERYONE))?.id;
    await s.drive.move(EVERYONE, AWAY);
    await t.sql`update agents set drive_generation = 1 where id = ${a}`;
    listed.splice(0);
    return {
      ...s,
      a,
      p,
      id,
      before: s.drive.acl(AWAY),
      /** The agent's entries in its own, the project's, the skill's and the account's lists. */
      lists: () =>
        [agentFolder(testRef(a)), p.path, skill, account].map((at) =>
          (s.drive.acl(at) ?? []).filter((e) => e.principal.startsWith(`user:${a}.`)),
        ),
      next: s.restart(),
    };
  }
  /** Every move that `is` accepts fails with `error`, until the answer is called. */
  function noMove(
    drive: Fake,
    is: (from: string, to: string) => boolean,
    error: () => Error = refused,
  ): () => void {
    const move = drive.move;
    drive.move = async (from, to) => {
      if (is(from, to)) throw error();
      return move(from, to);
    };
    return () => {
      drive.move = move;
    };
  }
  /** At every move back, something else is at the path it goes by. */
  function swapped(drive: Fake): () => void {
    const move = drive.move;
    let at = AWAY;
    let n = 0;
    drive.move = async (from, to) => {
      if (from === at && to === EVERYONE) {
        at = `/else/${++n}`;
        await move(from, at);
        await drive.write(`${from}/other.md`, Buffer.from("other"));
      }
      return move(from, to);
    };
    return () => {
      drive.move = move;
    };
  }

  /** Just before each write of its list, the folder goes elsewhere. */
  function leaving(drive: Fake): () => void {
    const setAcl = drive.setAcl;
    let n = 0;
    drive.setAcl = async (at, entries) => {
      if (at === EVERYONE && entries.length > 0) await drive.move(EVERYONE, `/else/${++n}`);
      return setAcl(at, entries);
    };
    return () => {
      drive.setAcl = setAcl;
    };
  }

  test.each<[string, (drive: Fake) => Promise<() => void>]>([
    ["the drive refuses to move it back", async (d) => noMove(d, (_, to) => to === EVERYONE)],
    [
      "the drive refuses to set aside what is there",
      async (d) => {
        await d.setAcl(EVERYONE, []);
        await d.write(`${EVERYONE}/other.md`, Buffer.from("other"));
        return noMove(d, (from) => from === EVERYONE);
      },
    ],
    ["something else arrives at every try", async (d) => swapped(d)],
    ["it leaves again before its list is written, at every try", async (d) => leaving(d)],
  ])(
    "%s: Brownie starts, every other list is written, and the retry puts it back with the current list",
    async (_, break_) => {
      const { drive, a, id, before, lists, next, log, pass } = await away();
      const repair = await break_(drive);

      await next.syncAll();

      const [own, inProject, inSkill, inAccount] = lists();
      expect([own, inProject, inAccount]).toEqual([[rw(a, 1)], [rw(a, 1)], [rw(a, 1)]]);
      expect(inSkill).toEqual([{ ...rw(a, 1), write: false }]);
      expect(log.error).toHaveBeenCalledTimes(1);
      expect(log.error.mock.calls[0]?.[0]).toMatchObject({ job: { kind: "everyone" } });
      const now = (await drive.find([id as string])).get(id as string)?.path as string;
      expect(now).toMatch(/^\/else\//);
      expect(drive.acl(now)).toEqual(before);
      expect(listed).not.toContain(now);

      const created = await agent();
      repair();
      await pass(1000);
      await next.attempt([]);
      expect((await drive.stat(EVERYONE))?.id).toBe(id);
      expect(drive.acl(EVERYONE)).toEqual(expect.arrayContaining([rw(a, 1), rw(created)]));
      expect(drive.acl(EVERYONE)).not.toContainEqual(rw(a, 0));
      expect(await drive.stat(now)).toBeUndefined();
    },
  );

  test("it is gone, and something else comes to its place at every try: Brownie starts, and the retry makes it", async () => {
    const { drive, a, next, lists, pass } = await away();
    await drive.removeFolder(AWAY);
    const setAcl = drive.setAcl;
    let n = 0;
    drive.setAcl = async (at, entries) => {
      const out = await setAcl(at, entries);
      if (at === EVERYONE && n < 3) {
        await drive.move(EVERYONE, `/else/${++n}`);
        await drive.write(`${EVERYONE}/other.md`, Buffer.from("other"));
      }
      return out;
    };
    await next.syncAll();
    expect(n).toBe(3);
    expect(lists()[1]).toEqual([rw(a, 1)]);
    expect(drive.acl(EVERYONE) ?? []).toEqual([]);
    await pass(1000);
    await next.attempt([]);
    expect(drive.acl(EVERYONE)).toContainEqual(rw(a, 1));
  });

  const lost = () => new DriveError(502, "connection_lost", "x");
  const timeout = () => new DriveError(504, "timeout", "x");
  test.each<[string, string, (drive: Fake) => Promise<unknown>]>([
    [
      "emptying the list of what is there is refused",
      "internal",
      async (d) => {
        await d.write(`${EVERYONE}/other.md`, Buffer.from("other"));
        failing(d, EVERYONE, refused);
      },
    ],
    ["its own list is refused", "internal", async (d) => failing(d, EVERYONE, refused)],
    ["its own list times out", "timeout", async (d) => failing(d, EVERYONE, timeout)],
    [
      "the lookup of what is there is refused",
      "internal",
      async (d) => {
        const stat = d.stat;
        d.stat = async (at) => {
          if (at === EVERYONE) throw refused();
          return stat(at);
        };
      },
    ],
    [
      "the lookup of the folder is refused",
      "internal",
      async (d) => {
        d.find = async () => {
          throw refused();
        };
      },
    ],
    [
      "the move back times out",
      "timeout",
      async (d) => noMove(d, (from) => from === AWAY, timeout),
    ],
    [
      "the move back loses the connection",
      "connection_lost",
      async (d) => noMove(d, (from) => from === AWAY, lost),
    ],
    [
      "setting aside what is there times out",
      "timeout",
      async (d) => {
        await d.write(`${EVERYONE}/other.md`, Buffer.from("other"));
        noMove(d, (from) => from === EVERYONE, timeout);
      },
    ],
  ])("boot still stops when %s", async (_, code, break_) => {
    const { drive, next } = await away();
    await break_(drive);
    await expect(next.syncAll()).rejects.toMatchObject({ code });
  });

  test("ending an agent and changing the org still write the projects', skills' and accounts' lists", async () => {
    const { drive, a, lists, next } = await away();
    noMove(drive, (_, to) => to === EVERYONE);
    await next.syncAll();

    await t.sql`update agents set drive_generation = 2 where id = ${a}`;
    await next.attempt(orgChangeJobs(a, { reports: true, shared: true }));
    const read = { ...rw(a, 2), write: false };
    expect(lists()).toEqual([[rw(a, 2)], [rw(a, 2)], [read], [rw(a, 2)]]);

    await t.sql`update agents set archived_at = now() where id = ${a}`;
    await next.attempt(orgChangeJobs(a, { reports: true, shared: true }));
    expect(lists()).toEqual([[], [], [], []]);
  });

  test("an org change's jobs: the agent, its reports and the shared folders when asked, the skills, the accounts", () => {
    const kinds = (o?: Parameters<typeof orgChangeJobs>[1]) =>
      orgChangeJobs("a", o).map((j) => j.kind);
    expect(kinds()).toEqual(["agent", "skills", "accounts"]);
    expect(kinds({ reports: true })).toEqual(["agent", "reports", "skills", "accounts"]);
    expect(kinds({ reports: true, shared: true })).toEqual([
      "agent",
      "reports",
      "shared",
      "skills",
      "accounts",
    ]);
  });

  test("an ended agent whose own list is refused still leaves the shared lists, and the retry writes its own", async () => {
    const { drive, acl, pass } = setup();
    const a = await agent();
    const p = await project(a);
    await acl.syncAll();
    const own = agentFolder(testRef(a));
    let broken = true;
    failing(drive, own, () => (broken ? refused() : undefined));
    await t.sql`update agents set archived_at = now() where id = ${a}`;
    await acl.attempt(orgChangeJobs(a, { reports: true, shared: true }));
    expect(drive.acl(own)).toEqual([rw(a)]);
    expect(drive.acl(p.path)).toEqual([]);
    expect(drive.acl(EVERYONE)).not.toContainEqual(rw(a));
    broken = false;
    await pass(1000);
    expect(drive.acl(own)).toEqual([]);
  });

  test("an org change on a drive that doesn't answer waits for one timeout, and the retry writes the rest", async () => {
    const { drive, next, a, p, lists, pass } = await away();
    await drive.move(AWAY, EVERYONE);
    drive.hold("setAcl");
    expect(await timeouts(drive, next.attempt(orgChangeJobs(a, { shared: true })))).toBe(1);
    expect(drive.acl(p.path)).toEqual([rw(a, 0)]);
    await pass(1000);
    await next.attempt([]);
    expect(
      lists()
        .flat()
        .map((e) => e.principal),
    ).toEqual(Array.from({ length: 4 }, () => rw(a, 1).principal));
  });
});

describe("a folder that belongs to no project", () => {
  type Which = "a project" | "Everyone";
  const both = ["a project", "Everyone"] as const;

  /** Agents `a` and `b` have the folder, which is made; `without` archives an agent and writes the list again. */
  async function shared(which: Which) {
    const s = setup();
    const [a, b] = [await agent(), await agent()];
    const p = await project(a, b);
    await s.acl.attempt([{ kind: "shared" }]);
    const path = which === "Everyone" ? EVERYONE : p.path;
    await s.drive.write(`${path}/plan.md`, Buffer.from("plan"));
    const write: SyncJob = which === "Everyone" ? { kind: "shared" } : job(p);
    const other = which === "Everyone" ? p.path : EVERYONE;
    return {
      ...s,
      a,
      b,
      p,
      path,
      /** What names the agent in its list, without the folder that the test doesn't write. */
      listing: (id: string) =>
        [...s.drive.acls()]
          .filter(([, l]) => l.some((e) => e.principal.startsWith(`user:${id}.`)))
          .map(([at]) => at)
          .filter((at) => at !== other),
      write,
      stored: async () =>
        which === "Everyone"
          ? (await t.sql`select everyone_folder_id as id from team_settings`)[0]?.id
          : folderId(p.id),
      archive: (id: string) => t.sql`update agents set archived_at = now() where id = ${id}`,
    };
  }
  /** Runs `then` once, right after the next answer of `method`. */
  function after(drive: Fake, method: "find" | "stat" | "move", then: () => Promise<unknown>) {
    const real = drive[method] as (...args: unknown[]) => Promise<unknown>;
    drive[method] = (async (...args: unknown[]) => {
      const out = await real(...args);
      drive[method] = real as never;
      await then();
      return out;
    }) as never;
  }
  const text = async (drive: Fake, path: string) => (await drive.read(path))?.body.toString();

  test.each(both)("%s: a list that reached another folder doesn't stay there", async (which) => {
    const { drive, acl, a, b, path, write, archive, listing, pass } = await shared(which);
    after(drive, "find", () => drive.move(path, "/else/where"));
    await acl.attempt([write]);
    expect(await text(drive, `${path}/plan.md`)).toBe("plan");
    expect(await hidden(drive)).toEqual([]);

    await archive(a);
    await acl.attempt([write]);
    await pass(1000);
    expect(listing(a)).toEqual([]);
    expect(drive.acl(path)).toContainEqual(rw(b));
    expect(await text(drive, `${path}/plan.md`)).toBe("plan");
    expect(await drive.stat("/else/where")).toBeUndefined();
  });

  test.each(both)(
    "%s: a list that reached another folder without an answer doesn't stay there",
    async (which) => {
      const { drive, acl, a, b, path, write, archive, listing, pass } = await shared(which);
      const land = drive.hold("setAcl");
      await timeouts(drive, acl.attempt([write]));
      await drive.move(path, "/else/where");
      land();
      await vi.waitFor(() => expect(drive.acl(path)).toContainEqual(rw(a)));

      await archive(a);
      await pass(1000);
      expect(listing(a)).toEqual([]);
      expect(drive.acl(path)).toContainEqual(rw(b));
      expect(await text(drive, `${path}/plan.md`)).toBe("plan");
      expect(await drive.stat("/else/where")).toBeUndefined();
    },
  );

  test("the list reached a folder of no project that is outside /shared by then: it is set aside and closed, with its files", async () => {
    const { drive, acl, a, p, path, pass } = await shared("a project");
    after(drive, "find", () => drive.move(path, "/else/where"));
    const setAcl = drive.setAcl;
    drive.setAcl = async (at, entries) => {
      const out = await setAcl(at, entries);
      if (at === path && entries.length > 0) {
        drive.setAcl = setAcl;
        await drive.write(`${path}/other.md`, Buffer.from("other"));
        await drive.move(path, "/else/again");
      }
      return out;
    };
    await acl.attempt([job(p)]);
    await pass(1000);
    expect(await drive.stat("/else/again")).toBeUndefined();
    const [at] = (await hidden(drive)) as [string];
    expect(drive.acl(at)).toEqual([]);
    expect(await text(drive, `${at}/other.md`)).toBe("other");
    expect(drive.acl(path)).toContainEqual(rw(a));
    expect(await text(drive, `${path}/plan.md`)).toBe("plan");
  });

  /**
   * The project's list reached a folder of nobody's, which is at /else/again by then. Just before Brownie sets that one
   * aside, for the first `times` times, `other` puts something else at its path.
   */
  async function swappedStray(
    other: (s: Awaited<ReturnType<typeof shared>>, at: string) => Promise<unknown>,
    times = 1,
  ) {
    const s = await shared("a project");
    const { drive, path } = s;
    const { setAcl, move } = drive;
    let stray = "";
    let n = 0;
    drive.setAcl = async (at, entries) => {
      const out = await setAcl(at, entries);
      if (at === path && entries.length > 0) {
        drive.setAcl = setAcl;
        stray = out.id;
        await drive.write(`${path}/stray.md`, Buffer.from("stray"));
        await move(path, "/else/again");
      }
      return out;
    };
    drive.move = async (from, to) => {
      if (n < times && stray && aside(to) && (await drive.stat(from))?.id === stray) {
        await move(from, `/else/next${++n}`);
        await other(s, from);
      }
      return move(from, to);
    };
    after(drive, "find", () => move(path, "/else/where"));
    return {
      ...s,
      swaps: () => n,
      listOfStray: async () => {
        const at = (await drive.find([stray])).get(stray)?.path as string;
        expect(await text(drive, `${at}/stray.md`)).toBe("stray");
        return drive.acl(at);
      },
    };
  }
  /** Somebody else's folder, with a list and a file. */
  const theirs = async (drive: Fake, at: string, who: string) => {
    const { id } = await drive.setAcl(at, [rw(who)]);
    listed.splice(listed.lastIndexOf(at), 1);
    await drive.write(`${at}/theirs.md`, Buffer.from("theirs"));
    return id;
  };

  test("something else is set aside instead of a folder of no project: it goes back with its list unchanged, and the right one is closed", async () => {
    const stranger = await agent();
    let id = "";
    const { drive, acl, a, p, path, swaps, listOfStray, log } = await swappedStray(
      async (s, at) => {
        id = await theirs(s.drive, at, stranger);
      },
    );
    await acl.attempt([job(p)]);

    expect(swaps()).toBe(1);
    expect((await drive.stat("/else/again"))?.id).toBe(id);
    expect(drive.acl("/else/again")).toEqual([rw(stranger)]);
    expect(await text(drive, "/else/again/theirs.md")).toBe("theirs");
    expect(await listOfStray()).toEqual([]);
    expect(drive.acl(path)).toContainEqual(rw(a));
    expect(await text(drive, `${path}/plan.md`)).toBe("plan");
    expect(log.error).not.toHaveBeenCalled();
  });

  test.each(["a folder without a list", "a file", "a link", "an empty folder"])(
    "%s is set aside instead of a folder of no project: it goes back as it was",
    async (what) => {
      let before: unknown;
      const { drive, acl, p, listOfStray } = await swappedStray(async ({ drive }, at) => {
        if (what === "a folder without a list") await drive.write(`${at}/x`, Buffer.from("x"));
        else if (what === "a file") await drive.write(at, Buffer.from("x"));
        else if (what === "a link") await drive.link(at, "/else");
        else await drive.setAnchor(at, "off");
        before = await drive.stat(at);
      });
      await acl.attempt([job(p)]);
      expect(await drive.stat("/else/again")).toEqual(before);
      expect(drive.acl("/else/again")).toBeUndefined();
      expect(drive.acl("/else")).toBeUndefined();
      expect(await listOfStray()).toEqual([]);
    },
  );

  test("something else is set aside instead at every try: each goes back, the job fails, and a removal closes the right one", async () => {
    const stranger = await agent();
    const { drive, acl, a, b, p, path, listing, listOfStray, log } = await swappedStray(
      ({ drive }, at) => theirs(drive, at, stranger),
      3,
    );
    await acl.attempt([job(p)]);
    expect(await listOfStray()).toContainEqual(rw(a));
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(await hidden(drive)).toEqual([]);

    await acl.exclusive(async (lists) => {
      await lists.write(p.id, { without: [a] });
      await unassign(p.id, a);
    });
    expect(await listOfStray()).toEqual([]);
    expect(listing(a)).toEqual([]);
    expect(drive.acl(path)).toEqual([rw(b)]);
    for (const at of ["/else/again", "/else/next1", "/else/next2"])
      expect(drive.acl(at), at).toEqual([rw(stranger)]);
  });

  test.each(["holds something", "holds nothing"])(
    "what was set aside instead can't go back and %s: its list is emptied, it is kept and logged, and the right one is closed",
    async (what) => {
      const stranger = await agent();
      let id = "";
      const { drive, acl, p, listOfStray, warnings, pass } = await swappedStray(async (s, at) => {
        id = await theirs(s.drive, at, stranger);
        if (what === "holds nothing") await s.drive.remove(`${at}/theirs.md`);
      });
      const move = drive.move;
      drive.move = async (from, to) => {
        if (to === "/else/again") throw refused();
        return move(from, to);
      };
      await acl.attempt([job(p)]);

      const at = (await drive.find([id])).get(id)?.path as string;
      expect(aside(at)).toBe(true);
      expect(drive.acl(at)).toEqual([]);
      expect(warnings()).toContainEqual(
        expect.objectContaining({ project: p.id, from: "/else/again", folder: at, id }),
      );
      expect(await listOfStray()).toEqual([]);
      await pass(MINUTE);
      expect((await drive.stat(at))?.id).toBe(id);
      if (what === "holds something") expect(await text(drive, `${at}/theirs.md`)).toBe("theirs");
    },
  );

  test.each([
    ["the move aside", true],
    ["the move aside", false],
    ["the look at what was moved", false],
    ["the move back", true],
    ["the move back", false],
  ])(
    "something else is set aside instead, and %s gets no answer (carried out: %s): it goes back with its list unchanged",
    async (what, lands) => {
      const stranger = await agent();
      let id = "";
      const { drive, acl, p, pass, listOfStray } = await swappedStray(async (s, at) => {
        id = await theirs(s.drive, at, stranger);
      });
      const swapped = () => id !== "";
      const happened =
        what === "the look at what was moved"
          ? unanswered(drive, "stat", (at) => swapped() && aside(at as string), lands)
          : what === "the move back"
            ? unanswered(drive, "move", (from) => aside(from as string), lands)
            : (() => {
                // The one that swaps is the move itself.
                const move = drive.move;
                let done = false;
                drive.move = async (from, to) => {
                  if (done || from !== "/else/again" || !aside(to)) return move(from, to);
                  done = true;
                  await move(from, to);
                  if (!lands) await move(to, from);
                  throw new DriveError(504, "timeout", "x");
                };
                return () => done;
              })();
      await acl.attempt([job(p)]);
      expect(happened()).toBe(true);
      for (const s of [1, 2, 4]) await pass(s * 1000);
      await pass(MINUTE);

      expect((await drive.stat("/else/again"))?.id).toBe(id);
      expect(drive.acl("/else/again")).toEqual([rw(stranger)]);
      expect(await listOfStray()).toEqual([]);
    },
  );

  test.each(["another project's folder", "Everyone's folder", "the project's own folder"])(
    "%s is set aside instead of a folder of no project: its own job puts it back with its list",
    async (what) => {
      const c = await agent();
      const q = await project(c);
      const at = () =>
        what === "Everyone's folder" ? EVERYONE : what === "another project's folder" ? q.path : "";
      const s = await swappedStray((s, to) => s.drive.move(at() || s.path, to));
      const where = at() || s.path;
      const [id, list] = [
        at() ? (await s.drive.stat(where))?.id : await folderId(s.p.id),
        at() ? s.drive.acl(where) : [s.a, s.b].sort().map((x) => rw(x)),
      ];
      await s.acl.attempt([job(s.p)]);
      expect(s.swaps()).toBe(1);
      for (const x of [1, 2, 4]) await s.pass(x * 1000);
      expect((await s.drive.stat(where))?.id).toBe(id);
      expect(s.drive.acl(where)).toEqual(list);
      expect(await s.listOfStray()).toEqual([]);
    },
  );

  test.each(
    ["is answered", "gets no answer", "gets no answer and lands later"].flatMap((how) =>
      [false, true].map((restarts) => [how, restarts] as const),
    ),
  )(
    "a gone project never uses something that holds files (the move to its place %s, a restart: %s)",
    async (how, restarts) => {
      const s = await shared("a project");
      const { drive, a, b, p, path } = s;
      let { acl } = s;
      const old = await folderId(p.id);
      await drive.move(path, "/else/where");
      const { move } = drive;
      let land = async () => {};
      let first = true;
      drive.move = async (from, to) => {
        if (aside(to)) throw refused();
        if (!first) return move(from, to);
        first = false;
        await move(from, "/else/again");
        await drive.write(`${from}/theirs.md`, Buffer.from("theirs"));
        if (how === "gets no answer and lands later") land = () => move(from, to);
        else await move(from, to);
        if (how !== "is answered") throw new DriveError(504, "timeout", "x");
      };
      await acl.attempt([job(p)]);
      expect(first).toBe(false);
      if (restarts) acl = s.restart();
      await drive.removeFolder("/else/again");
      after(drive, "stat", () => land());

      // It can't be set aside yet, so nothing is used.
      await acl.attempt([job(p)]);
      if (how !== "gets no answer and lands later") {
        expect(await folderId(p.id)).toBe(old);
        expect(drive.acl(path)).toEqual([]);
      }
      drive.move = move;
      for (const s of [1, 2, 4]) {
        await vi.advanceTimersByTimeAsync(s * 1000);
        await acl.attempt([]);
      }
      await vi.advanceTimersByTimeAsync(MINUTE);
      await acl.attempt([]);

      expect(await drive.stat(`${path}/theirs.md`)).toBeUndefined();
      expect(drive.acl(path)).toEqual([a, b].sort().map((x) => rw(x)));
      expect((await drive.stat(path))?.id).toBe(await folderId(p.id));
      const [at] = (await hidden(drive)) as [string];
      expect(await text(drive, `${at}/theirs.md`)).toBe("theirs");
      expect(drive.acl(at)).toEqual([]);
    },
  );

  test.each(["gets no answer", "is refused"])(
    "a list reached another folder, and the look at what got it %s: a removal still closes that folder",
    async (how) => {
      const { drive, acl, a, b, p, path, listing } = await shared("a project");
      after(drive, "find", () => drive.move(path, "/else/where"));
      const { setAcl, stat } = drive;
      let stray = "";
      drive.setAcl = async (at, entries) => {
        const out = await setAcl(at, entries);
        if (at === path && entries.length > 0) {
          drive.setAcl = setAcl;
          stray = out.id;
          await drive.move(path, "/else/again");
          drive.stat = async () => {
            drive.stat = stat;
            throw how === "is refused" ? refused() : new DriveError(504, "timeout", "x");
          };
        }
        return out;
      };
      await acl.attempt([job(p)]);
      expect(stray).not.toBe("");

      await acl.exclusive(async (lists) => {
        await lists.write(p.id, { without: [a] });
        await unassign(p.id, a);
      });
      expect(listing(a)).toEqual([]);
      expect(drive.acl(path)).toEqual([rw(b)]);
    },
  );

  test("a list reached what a link links to, and the look at the link gets no answer: that is never moved", async () => {
    const { drive, acl, a, p, path, pass } = await shared("a project");
    await drive.setAcl("/agents/x", [rw(a)]);
    after(drive, "find", async () => {
      await drive.move(path, "/else/where");
      await drive.link(path, "/agents/x");
    });
    const happened = unanswered(drive, "stat", (at) => at === path, false);
    await acl.attempt([job(p)]);
    expect(happened()).toBe(true);
    for (const s of [1, 2, 4]) await pass(s * 1000);
    expect(await drive.stat("/agents/x")).toBeDefined();
    expect(await text(drive, `${path}/plan.md`)).toBe("plan");
    expect(drive.acl(path)).toContainEqual(rw(a));
  });

  test("a write without an answer of a project that is gone leaves no list", async () => {
    const { drive, acl, a, p, pass } = await shared("a project");
    const land = drive.hold("setAcl");
    await timeouts(drive, acl.attempt([job(p)]));
    await t.sql`delete from projects where id = ${p.id}`;
    await drive.removeFolder(p.path);
    await pass(1000);
    land();
    await vi.waitFor(() => expect(drive.acl(p.path)).toContainEqual(rw(a)));
    await pass(MINUTE);
    expect(await drive.stat(p.path)).toBeUndefined();
  });

  test.each(["the move aside", "nothing"])(
    "one that holds something is closed before it is set aside, and still after a restart (without an answer: %s)",
    async (what) => {
      const { drive, acl, a, b, path, write, pass, restart, archive, listing } =
        await shared("a project");
      await drive.move(path, "/else/where");
      await drive.setAcl(path, [rw(a), rw(b)]);
      await drive.write(`${path}/other.md`, Buffer.from("other"));
      const move = drive.move;
      const closed: unknown[] = [];
      drive.move = async (from, to) => {
        if (aside(to)) closed.push(drive.acl(from));
        await move(from, to);
        if (aside(to) && what !== "nothing") throw new DriveError(504, "timeout", "x");
      };
      await acl.attempt([write]);
      expect(closed).toEqual([[]]);
      const [at] = (await hidden(drive)) as [string];
      expect(drive.acl(at)).toEqual([]);

      await archive(a);
      await restart().syncAll();
      await pass(MINUTE);
      expect(drive.acl(at)).toEqual([]);
      expect(await text(drive, `${at}/other.md`)).toBe("other");
      expect(await text(drive, `${path}/plan.md`)).toBe("plan");
      expect(drive.acl(path)).toEqual([rw(b)]);
      expect(listing(a)).toEqual([]);
    },
  );

  test("boot empties the list of what was set aside, and again a minute later, but not of a project's folder there", async () => {
    const { drive, acl, a, b, p, path, pass, restart } = await shared("a project");
    const [left, own] = [`${SHARED}/.left`, `${SHARED}/.own`];
    await drive.setAcl(left, [rw(a)]);
    await drive.write(`${left}/other.md`, Buffer.from("other"));
    await drive.move(path, own);
    // The project's own job can't put it back yet.
    const move = drive.move;
    drive.move = async () => {
      throw refused();
    };
    const next = restart();
    await next.syncAll();
    const right = [a, b].sort().map((x) => rw(x));
    expect(drive.acl(left)).toEqual([]);
    expect(drive.acl(own)).toEqual(right);
    drive.move = move;
    await drive.setAcl(left, [rw(a)]);
    await pass(MINUTE);
    await next.attempt([]);
    expect(drive.acl(left)).toEqual([]);
    expect(await text(drive, `${left}/other.md`)).toBe("other");
    expect((await drive.stat(path))?.id).toBe(await folderId(p.id));
    expect(drive.acl(path)).toEqual(right);
    acl.stop();
  });

  test("what was set aside and can't be closed doesn't stop the boot, and is retried", async () => {
    const { drive, acl, a, pass } = await shared("a project");
    const left = `${SHARED}/.left`;
    await drive.setAcl(left, [rw(a)]);
    let down = true;
    failing(drive, left, () => (down ? refused() : undefined));
    await acl.syncAll();
    expect(drive.acl(left)).toEqual([rw(a)]);
    down = false;
    await pass(1000);
    expect(drive.acl(left)).toEqual([]);
  });

  test("a late removal of one never takes the project's folder", async () => {
    const { drive, acl, path, write, pass } = await shared("a project");
    await drive.move(path, "/else/where");
    await drive.setAcl(path, []);
    const land = drive.hold("removeFolder");
    const run = acl.attempt([write]);
    await vi.waitFor(() => expect(drive.waiting("removeFolder")).toBe(1));
    await vi.advanceTimersByTimeAsync(TIMEOUT);
    await run;
    await pass(1000);
    expect(await text(drive, `${path}/plan.md`)).toBe("plan");
    land();
    await vi.waitFor(() => expect(drive.waiting("removeFolder")).toBe(0));
    expect(await text(drive, `${path}/plan.md`)).toBe("plan");
  });

  const steps: [string, "stat" | "list" | "move" | "removeFolder", (...p: string[]) => boolean][] =
    [
      ["taking it aside", "move", (_, to) => aside(to as string)],
      ["seeing what was taken", "stat", (at) => aside(at as string)],
      ["looking inside", "list", (at) => aside(at as string)],
      ["removing it", "removeFolder", (at) => aside(at as string)],
    ];
  test.each(
    steps.flatMap(([what, method, is]) =>
      [true, false].map((lands) => [what, lands ? "lands" : "is lost", method, is, lands] as const),
    ),
  )(
    "%s gets no answer and %s: the project's folder is put back and nothing is left",
    async (_, __, method, is, lands) => {
      const { drive, acl, a, b, path, write, pass } = await shared("a project");
      await drive.move(path, "/else/where");
      await drive.setAcl(path, [rw(a)]);
      const happened = unanswered(drive, method, is, lands);

      await acl.attempt([write]);
      expect(happened()).toBe(true);
      for (const s of [1, 2, 4]) await pass(s * 1000);

      expect(await text(drive, `${path}/plan.md`)).toBe("plan");
      expect(drive.acl(path)).toEqual([a, b].sort().map((x) => rw(x)));
      expect(await hidden(drive)).toEqual([]);
      await pass(MINUTE);
      expect(await text(drive, `${path}/plan.md`)).toBe("plan");
    },
  );

  test.each(
    [
      "a file was put in it",
      "another project's folder is there",
      "another project's empty folder is there",
    ].flatMap((what) => ["is answered", "lands", "is lost"].map((back) => [what, back] as const)),
  )("%s just before it is set aside, and that move %s: nothing is lost", async (what, back) => {
    const { drive, acl, a, b, path, write, pass } = await shared("a project");
    const c = await agent();
    const q = await project(c);
    await acl.attempt([job(q)]);
    const empty = what === "another project's empty folder is there";
    if (!empty) await drive.write(`${q.path}/theirs.md`, Buffer.from("theirs"));
    const theirs = await folderId(q.id);
    await drive.move(path, "/else/where");
    await drive.setAcl(path, [rw(a)]);
    const setAcl = drive.setAcl;
    drive.setAcl = async (at, entries) => {
      const out = await setAcl(at, entries);
      if (at !== path) return out;
      drive.setAcl = setAcl;
      if (what === "a file was put in it") await drive.write(`${path}/new.md`, Buffer.from("new"));
      else {
        await drive.removeFolder(path);
        await drive.move(q.path, path);
      }
      return out;
    };
    const happened =
      back === "is answered"
        ? () => true
        : unanswered(drive, "move", (_, to) => aside(to as string), back === "lands");

    await acl.attempt([write]);
    expect(happened()).toBe(true);
    for (const s of [1, 2, 4, 8]) await pass(s * 1000);

    const right = [a, b].sort().map((x) => rw(x));
    expect((await drive.stat(q.path))?.id).toBe(theirs);
    if (!empty) expect(await text(drive, `${q.path}/theirs.md`)).toBe("theirs");
    expect(drive.acl(q.path)).toEqual([rw(c)]);
    if (what === "a file was put in it") {
      const [at] = (await hidden(drive)) as [string];
      expect(await text(drive, `${at}/new.md`)).toBe("new");
      expect(drive.acl(at)).toEqual([]);
    } else expect(await hidden(drive)).toEqual([]);
    expect(await text(drive, `${path}/plan.md`)).toBe("plan");
    expect(drive.acl(path)).toEqual(right);
  });

  test("another project's folder got a write without an answer and is back at its own place by the second write: it gets its own list again", async () => {
    const { drive, acl, pass } = setup();
    const [a, b] = [await agent(), await agent()];
    const [p, q] = [await project(a), await project(b)];
    await acl.attempt([{ kind: "shared" }]);
    const land = drive.hold("setAcl");
    await timeouts(drive, acl.attempt([job(p)]));
    await pass(1000);
    await drive.move(p.path, "/else/where");
    await drive.move(q.path, p.path);
    land();
    await vi.waitFor(() => expect(drive.acl(p.path)).toEqual([rw(a)]));
    await drive.move(p.path, q.path);
    await drive.move("/else/where", p.path);

    await pass(MINUTE);
    await pass(1000);
    expect(drive.acl(q.path)).toEqual([rw(b)]);
    expect(drive.acl(p.path)).toEqual([rw(a)]);
  });

  test.each(both)(
    "%s's folder is there when another project's write lands: both get their own list again",
    async (which) => {
      const { drive, acl, pass } = setup();
      const [a, b] = [await agent(), await agent()];
      const [p, q] = [await project(a), await project(b)];
      await acl.attempt([{ kind: "shared" }]);
      const theirs = which === "Everyone" ? EVERYONE : q.path;
      const right = drive.acl(theirs);
      after(drive, "find", async () => {
        await drive.move(p.path, "/else/where");
        await drive.move(theirs, p.path);
      });

      await acl.attempt([job(p)]);
      expect(drive.acl(p.path)).toEqual([rw(a)]);
      for (const s of [1, 2, 4]) await pass(s * 1000);

      expect(drive.acl(theirs)).toEqual(right);
      expect(drive.acl(p.path)).toEqual([rw(a)]);
      expect(await drive.stat("/else/where")).toBeUndefined();
    },
  );

  test("another project's folder comes to a gone project's place: its id is never stored twice", async () => {
    const { drive, acl, pass } = setup();
    const [a, b] = [await agent(), await agent()];
    const [p, q] = [await project(a), await project(b)];
    await acl.attempt([job(p), job(q)]);
    const id = await folderId(q.id);
    await drive.removeFolder(p.path);
    after(drive, "stat", () => drive.move(q.path, p.path));

    await acl.attempt([job(p)]);
    expect(await folderId(p.id)).not.toBe(id);
    expect(drive.acl(p.path)).toEqual([rw(a)]);
    for (const s of [1, 2, 4]) await pass(s * 1000);

    expect(await folderId(q.id)).toBe(id);
    expect(drive.acl(q.path)).toEqual([rw(b)]);
    expect(drive.acl(p.path)).toEqual([rw(a)]);
    expect(await folderId(p.id)).toBe((await drive.stat(p.path))?.id);
  });

  test.each(both)(
    "%s: gone, and a file is uploaded at its path before the repair: that is set aside with the file, and the folder is made again",
    async (which) => {
      const { drive, acl, a, b, p, path, write, archive, listing, pass, stored, warnings, log } =
        await shared(which);
      const old = await stored();
      await drive.removeFolder(path);
      await drive.write(`${path}/notes.md`, Buffer.from("notes"));
      // Nobody made it as a folder, so it has no id yet.
      expect((await drive.stat(path))?.id).toBeNull();
      await archive(a);

      await acl.attempt([write]);

      const [at] = (await hidden(drive)) as [string];
      expect(await text(drive, `${at}/notes.md`)).toBe("notes");
      expect(drive.acl(at)).toEqual([]);
      expect(await drive.list(path)).toEqual([]);
      expect(drive.anchor(path)).toBe("on");
      expect(await stored()).not.toBe(old);
      expect(await stored()).toBe((await drive.stat(path))?.id);
      expect(listing(a)).toEqual([]);
      expect(drive.acl(path)).toContainEqual(rw(b));
      const project = which === "Everyone" ? "everyone" : p.id;
      const logged = [
        { project, folder: path },
        { project, folder: at, id: (await drive.stat(at))?.id },
      ];
      expect(warnings()).toEqual(logged);
      expect(log.error).not.toHaveBeenCalled();
      // It is the folder from now on.
      await acl.attempt([write]);
      for (const s of [1, 2, 4]) await pass(s * 1000);
      expect(drive.acl(path)).toContainEqual(rw(b));
      expect(warnings()).toEqual(logged);
    },
  );

  test.each(["a file", "a hidden file", "a file in a folder", "nothing"])(
    "a gone project's place has a folder with a list that holds %s: its list goes before anyone looks inside",
    async (what) => {
      const { drive, acl, a, b, p, path } = await shared("a project");
      const stranger = await agent();
      await drive.removeFolder(path);
      const { id } = await drive.setAcl(path, [rw(stranger)]);
      const file = { "a file": "/x", "a hidden file": "/.x", "a file in a folder": "/sub/x" }[what];
      if (file) await drive.write(`${path}${file}`, Buffer.from("x"));
      const right = [a, b].sort().map((x) => rw(x));
      const lists: AclEntry[][] = [];
      const seen: unknown[] = [];
      const { setAcl, list } = drive;
      drive.setAcl = async (at, entries) => {
        if (at === path) lists.push(entries);
        // Nobody gets in before its id is known to be nobody else's, and stored.
        if (entries.length > 0) expect(await folderId(p.id)).toBe((await drive.stat(path))?.id);
        return setAcl(at, entries);
      };
      drive.list = async (at) => {
        if (at === path) seen.push([drive.acl(at), (await folderId(p.id)) === id]);
        return list(at);
      };

      await acl.attempt([job(p)]);

      expect(seen[0]).toEqual([[], false]);
      expect(lists.slice(0, -1).every((l) => l.length === 0)).toBe(true);
      expect(drive.acl(path)).toEqual(right);
      expect((await folderId(p.id)) === id).toBe(!file);
      const kept = await hidden(drive);
      expect(kept).toHaveLength(file ? 1 : 0);
      if (file) {
        expect((await drive.stat(kept[0] as string))?.id).toBe(id);
        expect(await text(drive, `${kept[0]}${file}`)).toBe("x");
        expect(drive.acl(kept[0] as string)).toEqual([]);
      }
    },
  );

  test.each(["Everyone's folder", "another project's folder", "a file", "a link"])(
    "a gone project never uses %s that is at its place: it is set aside, and the folder is made again",
    async (what) => {
      const { drive, acl, a, b, p, path, pass } = await shared("a project");
      const q = await project(await agent());
      await acl.attempt([{ kind: "shared" }]);
      const theirs = what === "Everyone's folder" ? EVERYONE : q.path;
      const [right, id] = [drive.acl(theirs), (await drive.stat(theirs))?.id];
      const old = await folderId(p.id);
      await drive.removeFolder(path);
      if (what === "a file") await drive.write(path, Buffer.from("x"));
      else if (what === "a link") await drive.link(path, theirs);
      else await drive.move(theirs, path);

      await acl.attempt([job(p)]);
      for (const s of [1, 2, 4]) await pass(s * 1000);

      expect(await folderId(p.id)).not.toBe(old);
      expect((await drive.stat(path))?.id).toBe(await folderId(p.id));
      expect(drive.acl(path)).toEqual([a, b].sort().map((x) => rw(x)));
      expect((await drive.stat(theirs))?.id).toBe(id);
      expect(drive.acl(theirs)).toEqual(right);
      const kept = await hidden(drive);
      expect(kept).toHaveLength(what === "a file" || what === "a link" ? 1 : 0);
      if (what === "a file") {
        expect(await text(drive, kept[0] as string)).toBe("x");
        expect(drive.acl(kept[0] as string)).toEqual([]);
      }
      if (what === "a link") {
        expect((await drive.stat(kept[0] as string))?.linkTarget).toBe(theirs);
        expect(listed).not.toContain(kept[0]);
      }
    },
  );

  test.each([
    ["is refused", refused],
    ["times out", () => new DriveError(504, "timeout", "x")],
    ["loses the connection", () => new DriveError(502, "connection_lost", "x")],
  ])(
    "a folder whose lookup %s isn't taken for gone: nothing is made or written",
    async (_, error) => {
      const { drive, acl, p, path } = await shared("a project");
      const id = await folderId(p.id);
      await drive.move(path, "/else/where");
      await drive.write(`${path}/other.md`, Buffer.from("other"));
      drive.find = async () => {
        throw error();
      };
      listed.splice(0);
      await acl.attempt([job(p)]);
      expect(listed).toEqual([]);
      expect(await folderId(p.id)).toBe(id);
      expect(await text(drive, `${path}/other.md`)).toBe("other");
      expect(await hidden(drive)).toEqual([]);
    },
  );

  test("a link at the place of a folder that is elsewhere is set aside, and what it links to keeps its list", async () => {
    const { drive, acl, a, b, p, path } = await shared("a project");
    await drive.setAcl("/agents/x", [rw(a)]);
    await drive.move(path, "/else/where");
    await drive.link(path, "/agents/x");
    await acl.attempt([job(p)]);
    expect(drive.acl("/agents/x")).toEqual([rw(a)]);
    expect(drive.acl(path)).toEqual([a, b].sort().map((x) => rw(x)));
    expect(await hidden(drive)).toHaveLength(1);
  });

  test("a link comes to a gone project's place while its folder is made: what it links to isn't stored", async () => {
    const { drive, acl, a, b, p, path, pass } = await shared("a project");
    await drive.write("/else/f", Buffer.from("f"));
    await drive.removeFolder(path);
    after(drive, "stat", () => drive.link(path, "/else"));

    await acl.attempt([job(p)]);
    expect(await folderId(p.id)).not.toBe((await drive.stat("/else"))?.id);
    expect(drive.acl("/else")).toEqual([]);
    expect(await drive.stat("/else/f")).toBeDefined();
    expect((await drive.stat(path))?.id).toBe(await folderId(p.id));
    await pass(1000);
    expect(drive.acl(path)).toEqual([a, b].sort().map((x) => rw(x)));
  });

  test.each([
    ["a hidden file", "/.hidden"],
    ["a file in a folder", "/sub/deep.md"],
  ])(
    "one that holds only %s isn't removed, and its list goes before anyone looks inside",
    async (_, file) => {
      const { drive, acl, a, b, p, path, pass } = await shared("a project");
      await drive.move(path, "/else/where");
      await drive.setAcl(path, [rw(a)]);
      await drive.write(`${path}${file}`, Buffer.from("x"));
      const list = drive.list;
      const seen: unknown[] = [];
      drive.list = async (at) => {
        if (at === path || aside(at)) seen.push(drive.acl(at));
        return list(at);
      };

      await acl.attempt([job(p)]);
      await pass(1000);

      expect(seen.length).toBeGreaterThan(0);
      expect(seen).toEqual(seen.map(() => []));
      const [at] = (await hidden(drive)) as [string];
      expect(await text(drive, `${at}${file}`)).toBe("x");
      expect(drive.acl(path)).toEqual([a, b].sort().map((x) => rw(x)));
    },
  );

  test("a list reached another folder without an answer, then an agent is removed: it is on neither folder", async () => {
    const { drive, acl, a, b, p, path } = await shared("a project");
    const land = drive.hold("setAcl");
    await timeouts(drive, acl.attempt([job(p)]));
    await drive.move(path, "/else/where");
    land();
    await vi.waitFor(() => expect(drive.acl(path)).toContainEqual(rw(a)));
    // It holds something, so both folders stay.
    await drive.write(`${path}/other.md`, Buffer.from("other"));

    await acl.exclusive(async (lists) => {
      await lists.write(p.id, { without: [a] });
      await unassign(p.id, a);
    });

    expect(drive.acl(path)).toEqual([rw(b)]);
    expect((await hidden(drive)).map((at) => drive.acl(at))).toEqual([[]]);
  });

  test("a gone project takes an empty folder at its place", async () => {
    const { drive, acl, a, b, p, path } = await shared("a project");
    await drive.removeFolder(path);
    const { id } = await drive.setAcl(path, []);
    await acl.attempt([job(p)]);
    expect(await folderId(p.id)).toBe(id);
    expect(drive.anchor(path)).toBe("on");
    expect(drive.acl(path)).toEqual([a, b].sort().map((x) => rw(x)));
  });

  test("a folder that isn't at its place after all isn't logged as put back", async () => {
    const { drive, acl, a, p, path, pass, warnings } = await shared("a project");
    await drive.move(path, "/else/where");
    after(drive, "move", () => drive.move(path, "/else/again"));
    await acl.attempt([job(p)]);
    await pass(1000);
    expect(warnings().filter((w) => "to" in w)).toEqual([
      { project: p.id, from: "/else/again", to: path },
    ]);
    expect(drive.acl(path)).toContainEqual(rw(a));
  });
});
