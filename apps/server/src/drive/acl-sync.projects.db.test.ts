import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { agentYamlSchema } from "@brownie/shared";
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
import { testConfigStore } from "../agents/testing/config-agents.ts";
import { insertAgent } from "../agents/testing/rows.ts";
import { inspectDrive, LibraryIndex } from "../library/library-index.ts";
import { createTestDb } from "../test/helpers.ts";
import { testRef } from "../test/principals.ts";
import type { AccountCarrier } from "./account-carriers.ts";
import {
  AclSync,
  FolderBlockedError,
  orgChangeJobs,
  STOP_WAIT_MS,
  type SyncJob,
} from "./acl-sync.ts";
import { type AclEntry, type DriveClient, DriveError, httpDriveClient } from "./client.ts";
import {
  ADMIN_ONLY_ROOTS,
  AGENTS,
  accountFolder,
  agentFolder,
  agyAccountFolder,
  agyHomeFolder,
  claudeConfigFolder,
  codexHomeFolder,
  EVERYONE,
  guardOf,
  libraryFolder,
  SHARED,
} from "./layout.ts";
import { answeredReads, skillCarriers } from "./skill-carriers.ts";
import { createFakeDrive } from "./testing/fake-drive.ts";
import { subjectOf } from "./tokens.ts";

const TIMEOUT = 10_000;
const MINUTE = 60_000;

let t: Awaited<ReturnType<typeof createTestDb>>;
const syncs: AclSync[] = [];
/** Every path that a list was written at in a test, and those of the lists with somebody on them. */
const listed: string[] = [];
const filled: string[] = [];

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
  listed.splice(0);
  // Outside /shared, a project's and Everyone's folders only ever get an empty list.
  const elsewhere = filled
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
    if (entries.length > 0) filled.push(at);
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
const storedId = async (project: string) =>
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
  method: "stat" | "list" | "move",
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
/** Runs `then` once, right before the next call of `method` on `path`. */
function before(
  drive: Fake,
  method: "setAcl" | "move" | "stat" | "list",
  path: string,
  then: () => Promise<unknown>,
) {
  const real = drive[method] as (...args: unknown[]) => Promise<unknown>;
  let done = false;
  drive[method] = (async (...args: unknown[]) => {
    if (!done && args[0] === path) {
      done = true;
      await then();
    }
    return real(...args);
  }) as never;
}
const text = async (drive: Fake, path: string) => (await drive.read(path))?.body.toString();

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

  test("every root has its empty list before the first list with agents", async () => {
    const { drive, acl } = setup();
    await project(await agent());
    const { setAcl } = drive;
    const closed: string[] = [];
    let first: string[] | undefined;
    drive.setAcl = async (at, entries) => {
      if (entries.length > 0) first ??= [...closed];
      const out = await setAcl(at, entries);
      if (entries.length === 0) closed.push(at);
      return out;
    };
    await acl.syncAll();
    expect(first).toEqual(expect.arrayContaining([...ADMIN_ONLY_ROOTS]));
  });

  test.each(["/", AGENTS, SHARED, EVERYONE])("a failure on %s stops it", async (path) => {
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
    const land = drive.hold("setAcl", path);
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

  /** 4,000 agents' own skill folders, read by the real carriers, and one skill nobody has any more. */
  function manyAgents() {
    const drive = createFakeDrive({ timeoutMs: TIMEOUT });
    const reads = answeredReads(drive);
    const refs = Array.from({ length: 4000 }, (_, i) => `ref${i}`);
    const configs = testConfigStore(t.db, "/unused", undefined, reads.drive);
    const carriers = skillCarriers({
      configs: {
        all: async () => refs.map((ref) => ({ ref, yaml: agentYaml })),
        bundledSkills: (ref) => configs.bundledSkills(ref),
      },
      kits: { peekLayer: async () => ({ skills: [] }) as never },
      library: { resolveSkill: async () => ({ ok: false, reason: "not_added" }) },
    });
    const log = { warn: vi.fn(), error: vi.fn() };
    const acl = new AclSync({
      db: t.db,
      drive,
      log,
      skillCarriers: () => reads.read(carriers),
    });
    syncs.push(acl);
    return { drive, acl, log, refs };
  }
  const skillDir = libraryFolder("s", "old");
  const agentYaml = agentYamlSchema.parse({ harness: "claude", runner: "this-machine-host" });

  test("a read of 4,000 agents may take longer than one drive call, and succeeds", async () => {
    const { drive, acl, log, refs } = manyAgents();
    await drive.setAcl(skillDir, [rw(randomUUID())]);
    const { list } = drive;
    let reads = 0;
    drive.list = async (at) => {
      if (at.startsWith("/agents/")) reads++;
      await new Promise((r) => setTimeout(r, 5));
      return list(at);
    };
    let took = 0;
    let over = false;
    const synced = acl.attempt([{ kind: "skills" }]).finally(() => {
      over = true;
    });
    while (!over) {
      await vi.advanceTimersByTimeAsync(100);
      took += 100;
      await new Promise((r) => setImmediate(r));
    }
    await synced;
    expect(took).toBeGreaterThan(TIMEOUT);
    expect(reads).toBe(refs.length);
    expect(log.error).not.toHaveBeenCalled();
    expect(drive.acl(skillDir)).toEqual([]);
  }, 60_000);

  test("one call of that read that hangs fails it after its own limit, and no list is written", async () => {
    const { drive, acl, log, refs } = manyAgents();
    const before = [rw(randomUUID())];
    await drive.setAcl(skillDir, before);
    // The store takes a folder it can't list for one without skills.
    const release = drive.hold("list", `${agentFolder(refs[2000] as string)}/skills`);
    let over = false;
    const synced = acl.attempt([{ kind: "skills" }]).finally(() => {
      over = true;
    });
    await vi.waitFor(() => expect(drive.waiting("list")).toBe(1), { timeout: 10_000 });
    await vi.advanceTimersByTimeAsync(TIMEOUT - 200);
    await new Promise((r) => setImmediate(r));
    expect(over).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    await synced;
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error.mock.calls[0]?.[0]).toMatchObject({ err: { code: "timeout" } });
    expect(drive.acl(skillDir)).toEqual(before);
    release();
    // The next try reads afresh.
    await acl.attempt([{ kind: "skills" }]);
    expect(drive.acl(skillDir)).toEqual([]);
  }, 60_000);

  test.each<[string, (res: ServerResponse) => void, string]>([
    ["stalls", () => {}, "timeout"],
    ["is cut off", (res) => res.destroy(), "connection_lost"],
  ])(
    "a SKILL.md whose body %s after the headers fails that read, and no list is written",
    async (_, breakOff, code) => {
      const md = "---\nname: old\n---\n";
      let broken = true;
      const server = createServer((req, res) => {
        if (req.url?.startsWith("/v1/stat")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ path: `${skillDir}/SKILL.md`, name: "SKILL.md", kind: "file" }));
          return;
        }
        res.writeHead(200, { "content-length": String(md.length) });
        if (broken) res.write(md.slice(0, 5), () => breakOff(res));
        else res.end(md);
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      onTestFinished(() => {
        server.close();
        server.closeAllConnections();
      });
      const reads = answeredReads(
        httpDriveClient({
          url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
          token: async () => "t",
          timeoutMs: 500,
        }),
      );
      const a = await agent();
      const carriers = skillCarriers({
        configs: {
          all: async () => [{ ref: testRef(a), yaml: { ...agentYaml, skills: ["old"] } }],
          bundledSkills: async () => [],
        },
        kits: { peekLayer: async () => ({ skills: [] }) as never },
        library: {
          resolveSkill: async (name) => {
            const f = await inspectDrive(reads.drive, skillDir);
            return f.state === "ok"
              ? { ok: true, name, dir: f.dir, ref: "folder" }
              : { ok: false, reason: f.state };
          },
        },
      });
      const { drive, acl, log, pass } = setup({ skillCarriers: () => reads.read(carriers) });
      const before = [rw(a)];
      await drive.setAcl(skillDir, before);
      await acl.attempt([{ kind: "skills" }]);
      expect(drive.acl(skillDir)).toEqual(before);
      expect(log.error).toHaveBeenCalledTimes(1);
      expect(log.error.mock.calls[0]?.[0]).toMatchObject({ err: { code } });
      // The retry reads afresh.
      broken = false;
      await pass(1000);
      expect(drive.acl(skillDir)).toEqual([{ ...rw(a), write: false }]);
    },
  );

  /** An agent with a host skill that holds a 3 MB file the drive doesn't have yet: its upload may take 13 s. */
  async function bigSkill() {
    const claude = mkdtempSync(path.join(tmpdir(), "bwn-upload-"));
    onTestFinished(() => rmSync(claude, { recursive: true, force: true }));
    const local = path.join(claude, "skills", "big");
    mkdirSync(local, { recursive: true });
    writeFileSync(path.join(local, "SKILL.md"), "---\nname: big\n---\n");
    writeFileSync(path.join(local, "model.bin"), Buffer.alloc(3 * 1024 * 1024));
    const drive = createFakeDrive({ timeoutMs: TIMEOUT });
    const reads = answeredReads(drive);
    const a = await agent();
    const carriers = skillCarriers({
      configs: {
        all: async () => [{ ref: testRef(a), yaml: { ...agentYaml, skills: ["big"] } }],
        bundledSkills: async () => [],
      },
      kits: { peekLayer: async () => ({ skills: [] }) as never },
      library: new LibraryIndex({
        db: t.db,
        readModel: { agents: async () => [] },
        store: { sources: async () => [], agents: async () => [] },
        hostClaudeDir: claude,
        drive: reads.drive,
        profiles: () => {
          throw new Error("not read here");
        },
      }),
    });
    const { acl, log, pass } = setup({ drive, skillCarriers: () => reads.read(carriers) });
    const folder = libraryFolder("host", "big");
    const file = `${folder}/model.bin`;
    const release = drive.hold("write", file);
    let over = false;
    const synced = acl.attempt([{ kind: "skills" }]).finally(() => {
      over = true;
    });
    await vi.waitFor(() => expect(drive.waiting("write")).toBe(1), { timeout: 10_000 });
    /** Whether the job is over once `ms` more have passed. */
    const overAfter = async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms);
      await new Promise((r) => setImmediate(r));
      return over;
    };
    const list = [{ ...rw(a), write: false }];
    return { drive, log, pass, folder, file, release, synced, overAfter, list };
  }

  test("a skill's file may take longer than 10 s to upload, by its size", async () => {
    const s = await bigSkill();
    expect(await s.overAfter(12_500)).toBe(false);
    s.release();
    await s.synced;
    expect(s.log.error).not.toHaveBeenCalled();
    expect(s.drive.files().has(s.file)).toBe(true);
    expect(s.drive.acl(s.folder)).toEqual(s.list);
  });

  test("an upload that hangs fails at its limit, is named in the log, and is tried again", async () => {
    const s = await bigSkill();
    expect(await s.overAfter(12_800)).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    await s.synced;
    expect(s.drive.acl(s.folder)).toBeUndefined();
    expect(s.log.error).toHaveBeenCalledTimes(1);
    expect(s.log.error.mock.calls[0]?.[0]).toMatchObject({
      err: {
        code: "timeout",
        message: `Uploading the skill file ${s.file} (3.0 MB) failed: The drive didn't answer in time.`,
      },
    });
    await s.pass(1000);
    expect(s.drive.files().has(s.file)).toBe(true);
    expect(s.drive.acl(s.folder)).toEqual(s.list);
  });
});

describe("the lists of an archived agent", () => {
  /** An agent on its own folder's list, a project's and Everyone's. */
  async function archiving(reportsTo?: string) {
    const s = setup();
    const a = await agent({ reportsTo });
    const p = await project(a);
    await s.acl.syncAll();
    const paths = [agentFolder(testRef(a)), p.path, EVERYONE];
    const on = () =>
      paths.map((at) => (s.drive.acl(at) ?? []).some((e) => e.principal.startsWith(`user:${a}.`)));
    const jobs = orgChangeJobs(a, { reports: true, shared: true });
    /** The archive's commit, then its lists; the answer says how the stop went. */
    const archive = async (acl = s.acl) => {
      await t.sql`update agents set archived_at = now() where id = ${a}`;
      let stopped = (_: boolean) => {};
      acl.attemptOnceStopped(
        a,
        jobs,
        new Promise<boolean>((resolve) => {
          stopped = resolve;
        }),
      );
      return async (ok: boolean) => {
        stopped(ok);
        await vi.advanceTimersByTimeAsync(0);
        await acl.attempt([]);
      };
    };
    const unarchive = async () => {
      await t.sql`update agents set archived_at = null where id = ${a}`;
      await s.acl.attempt(jobs);
    };
    return { ...s, on, archive, unarchive };
  }
  const ALL = [true, true, true];
  const NONE = [false, false, false];

  test("are all written once it has stopped, and only once", async () => {
    const { on, archive, pass, drive } = await archiving();
    const stopped = await archive();
    await pass(STOP_WAIT_MS - 1000);
    expect(on()).toEqual(ALL);
    await stopped(true);
    expect(on()).toEqual(NONE);
    const setAcl = vi.spyOn(drive, "setAcl");
    await pass(STOP_WAIT_MS);
    expect(setAcl).not.toHaveBeenCalled();
  });

  test.each([undefined, false])(
    "are written after 15 s when it isn't known to have stopped (%s)",
    async (answer) => {
      const { on, archive, pass } = await archiving();
      const stopped = await archive();
      if (answer !== undefined) await stopped(answer);
      await pass(STOP_WAIT_MS - 1);
      expect(on()).toEqual(ALL);
      await pass(1);
      expect(on()).toEqual(NONE);
    },
  );

  test("its own folder's stays as it is when another agent is spawned beside it meanwhile", async () => {
    const manager = await agent();
    const { on, archive, pass, drive, acl } = await archiving(manager);
    const stopped = await archive();
    const spawned = await agent({ reportsTo: manager });
    // What a spawn writes.
    await acl.attempt(orgChangeJobs(spawned, { shared: true }));
    expect(drive.acl(EVERYONE)).toContainEqual(rw(spawned));
    expect(on()[0]).toBe(true);
    await pass(STOP_WAIT_MS - 1);
    expect(on()[0]).toBe(true);
    await stopped(true);
    expect(on()).toEqual(NONE);
  });

  test("keep it when it is unarchived meanwhile, and a second archive waits for its own stop", async () => {
    const { on, archive, unarchive, pass } = await archiving();
    const first = await archive();
    await pass(5000);
    await unarchive();
    expect(on()).toEqual(ALL);
    await pass(5000);
    const second = await archive();
    // The first one's 15 s are over, and its stop ends: neither counts for the second.
    await pass(6000);
    await first(true);
    expect(on()).toEqual(ALL);
    await second(true);
    expect(on()).toEqual(NONE);
  });

  test("keep an agent that stays unarchived after the 15 s", async () => {
    const { on, archive, unarchive, pass } = await archiving();
    await archive();
    await unarchive();
    await pass(STOP_WAIT_MS);
    expect(on()).toEqual(ALL);
  });

  test("are left to the next start when the server stops first", async () => {
    const { on, archive, restart, drive } = await archiving();
    const stopped = await archive();
    const setAcl = vi.spyOn(drive, "setAcl");
    const next = restart();
    expect(vi.getTimerCount()).toBe(0);
    await stopped(true);
    const late = await archive();
    expect(vi.getTimerCount()).toBe(0);
    await late(true);
    expect(setAcl).not.toHaveBeenCalled();
    expect(on()).toEqual(ALL);
    await next.syncAll();
    expect(on()).toEqual(NONE);
  });

  test("are tried again when one is refused after the stop", async () => {
    const { on, archive, pass, drive } = await archiving();
    let refuse = true;
    failing(drive, EVERYONE, () => (refuse ? refused() : undefined));
    const stopped = await archive();
    await stopped(true);
    expect(on()).toEqual([false, false, true]);
    refuse = false;
    await pass(1000);
    expect(on()).toEqual(NONE);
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

      const land = drive.hold("setAcl", path);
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
    const land = drive.hold("setAcl", p.path);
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
    drive.hold("setAcl", p.path);
    await timeouts(drive, acl.attempt([job(p)]));
    await pass(1000);
    drive.hold("setAcl", p.path);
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
    drive.hold("setAcl", p.path);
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

  test("whoever waits for the folder is told as soon as the signal aborts, also while the queue is held up", async () => {
    const { drive, acl, pass } = setup();
    const p = await project();
    await acl.attempt([job(p)]);
    const release = drive.hold("setAcl", p.path);
    const held = acl.attempt([job(p)]);
    const wait = () => {
      const stop = new AbortController();
      const waiting = acl.whenSettled(p.id, { signal: stop.signal });
      stop.abort(new Error("enough"));
      return waiting;
    };
    await expect(wait()).rejects.toThrow("enough");
    await timeouts(drive, held);
    await pass(1000);
    await expect(wait()).rejects.toThrow("enough");
    // It waits for the second write, and the abort ends that too.
    const stop = new AbortController();
    const waiting = expect(acl.whenSettled(p.id, { signal: stop.signal })).rejects.toThrow(
      "enough",
    );
    for (let i = 0; i < 20; i++) await t.sql`select 1`;
    stop.abort(new Error("enough"));
    await waiting;
    release();
  });

  test("while adding an agent, and lands after the add was undone and repaired, leaves the agent off the list", async () => {
    const { drive, acl, pass } = setup();
    const [a, b] = [await agent(), await agent()];
    const p = await project(a);
    await acl.attempt([job(p)]);

    const land = drive.hold("setAcl", p.path);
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
    const land = drive.hold("setAcl", old.path);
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
    await expect(acl.exclusive((lists) => lists.create("left"))).rejects.toMatchObject({
      status: 409,
      code: "taken",
    });
    expect(drive.acl("/shared/left")).toBeUndefined();
  });

  test("create that can't turn history on leaves its empty folder, and the next one uses it", async () => {
    const { drive, acl } = setup();
    const setAnchor = drive.setAnchor;
    drive.setAnchor = async () => {
      throw refused();
    };
    const create = () => acl.exclusive((lists) => lists.create("new"));
    await expect(create()).rejects.toMatchObject({ code: "internal" });
    const left = await drive.stat("/shared/new");
    expect(left?.kind).toBe("dir");
    expect(drive.acl("/shared/new")).toEqual([]);
    drive.setAnchor = setAnchor;
    expect(await create()).toEqual({ folderId: left?.id });
    expect(drive.anchor("/shared/new")).toBe("on");
  });

  test("a project whose save fails after its list was written leaves an empty folder with nobody on it", async () => {
    const { drive, acl } = setup();
    const p = await project(await agent());
    await expect(
      acl.exclusive(async (lists) => {
        const { folderId } = await lists.create(p.folder);
        await t.sql`update projects set folder_id = ${folderId} where id = ${p.id}`;
        await lists.write(p.id);
        expect(drive.acl(p.path)).toHaveLength(1);
        await t.sql`delete from projects where id = ${p.id}`;
        throw new Error("the save failed");
      }),
    ).rejects.toThrow("the save failed");
    expect(drive.acl(p.path)).toEqual([]);
    const id = (await drive.stat(p.path))?.id;
    expect(await acl.exclusive((lists) => lists.create(p.folder))).toEqual({ folderId: id });
  });

  test("create uses an empty folder of nobody's, and empties its list", async () => {
    const { drive, acl } = setup();
    const { id } = await drive.setAcl("/shared/new", [rw(await agent())]);
    expect(await acl.exclusive((lists) => lists.create("new"))).toEqual({ folderId: id });
    expect(drive.acl("/shared/new")).toEqual([]);
    expect(drive.anchor("/shared/new")).toBe("on");
  });

  test.each<[string, (drive: Fake, q: Project) => Promise<unknown>]>([
    ["a folder with a file", (d) => d.write("/shared/new/x", Buffer.from("x"))],
    ["a folder with a hidden file", (d) => d.write("/shared/new/.x", Buffer.from("x"))],
    ["a folder with an empty folder", (d) => d.setAnchor("/shared/new/sub", "off")],
    ["another project's empty folder", (d, q) => d.move(q.path, "/shared/new")],
    [
      "the empty folder of a project whose delete has started",
      async (d, q) => {
        await d.move(q.path, "/shared/new");
        await t.sql`update projects set archived_at = now(), delete_started_at = now() where id = ${q.id}`;
      },
    ],
    ["Everyone's empty folder", (d) => d.move(EVERYONE, "/shared/new")],
    ["a file", (d) => d.write("/shared/new", Buffer.from("x"))],
    ["a link", (d) => d.link("/shared/new", "/agents/x")],
  ])("create answers taken for %s, and no list is touched", async (_, put) => {
    const { drive, acl } = setup();
    const a = await agent();
    const q = await project(a);
    await acl.attempt([{ kind: "shared" }]);
    await drive.setAcl("/agents/x", [rw(a)]);
    await put(drive, q);
    if ((await drive.stat("/shared/new"))?.kind === "dir")
      await drive.setAcl("/shared/new", [rw(a)]);
    const [before, there] = [drive.acls(), await drive.stat("/shared/new")];
    await expect(acl.exclusive((lists) => lists.create("new"))).rejects.toMatchObject({
      status: 409,
      code: "taken",
    });
    expect(drive.acls()).toEqual(before);
    expect(await drive.stat("/shared/new")).toEqual(there);
  });

  test("create looks inside again once nobody is on the list", async () => {
    const { drive, acl } = setup();
    await drive.setAcl("/shared/new", [rw(await agent())]);
    before(drive, "setAcl", "/shared/new", () => drive.write("/shared/new/x", Buffer.from("x")));
    await expect(acl.exclusive((lists) => lists.create("new"))).rejects.toMatchObject({
      code: "taken",
    });
    expect(drive.acl("/shared/new")).toEqual([]);
    expect(await text(drive, "/shared/new/x")).toBe("x");
  });

  test("create whose list reaches another project's folder answers taken, and that one gets its own list back at once", async () => {
    const { drive, acl } = setup();
    const b = await agent();
    const q = await project(b);
    await acl.attempt([job(q)]);
    before(drive, "setAcl", "/shared/new", () => drive.link("/shared/new", q.path));
    await expect(acl.exclusive((lists) => lists.create("new"))).rejects.toMatchObject({
      code: "taken",
    });
    await acl.attempt([]);
    expect(drive.acl(q.path)).toEqual([rw(b)]);
  });
});

describe("the guard of a shared folder", () => {
  const CHANGES = ["setAcl", "setAnchor", "move"] as const;
  /**
   * Checks after every change that no shared folder has agents on its list and no closed guard. Change number `at` goes
   * wrong: the drive refuses it, or carries it out without an answer, or Brownie stops (`stop`) right after it.
   * `open`: the shared folders that had agents after a change while `/shared` had no empty list of its own.
   */
  function watched(
    drive: Fake,
    at: number,
    how: "refused" | "no answer" | "stops",
    stop: () => void,
  ) {
    let count = 0;
    let filled = 0;
    const open: string[] = [];
    const check = () => {
      if (drive.acl(SHARED)?.length !== 0)
        for (const [path, list] of drive.acls())
          if (path.startsWith(`${SHARED}/`) && list.length > 0) open.push(path);
      for (const [path, list] of drive.acls()) {
        if (!/^\/shared\/[^/]+$/.test(path) || list.length === 0) continue;
        filled++;
        expect(drive.acl(guardOf(path)), `the guard of ${path} at change ${count}`).toEqual([]);
      }
    };
    for (const method of CHANGES) {
      const real = drive[method] as (...args: unknown[]) => Promise<unknown>;
      drive[method] = (async (...args: unknown[]) => {
        const wrong = ++count === at;
        if (wrong && how === "refused") throw refused();
        const out = await real(...args);
        check();
        if (wrong) {
          if (how === "stops") stop();
          throw new DriveError(504, "timeout", "x");
        }
        return out;
      }) as never;
    }
    return { count: () => count, filled: () => filled, open };
  }

  /** Only a boot writes the list of `/shared`. */
  const BOOTS_FIRST = "is made at the first boot, as Everyone's,";
  /** Brings a project's folder about, from what `before` made. */
  const ways: Record<string, (s: ReturnType<typeof setup>, p: Project) => Promise<unknown>> = {
    "is created": async ({ acl }, p) =>
      acl.exclusive(async (lists) => {
        const { folderId } = await lists.create(p.folder);
        await t.sql`update projects set folder_id = ${folderId} where id = ${p.id}`;
        await lists.write(p.id);
      }),
    [BOOTS_FIRST]: ({ acl }) => acl.syncAll(),
    "is made again": async ({ acl }, p) => acl.attempt([job(p)]),
    "is put back": async ({ acl }, p) => acl.attempt([job(p)]),
  };
  const before: Record<string, (s: ReturnType<typeof setup>, p: Project) => Promise<unknown>> = {
    "is made again": async ({ drive, acl }, p) => {
      await acl.attempt([job(p)]);
      await drive.removeFolder(p.path);
    },
    // A person took its guard away too.
    "is put back": async ({ drive, acl }, p) => {
      await acl.attempt([job(p)]);
      await drive.setAcl(p.path, []);
      await drive.removeFolder(guardOf(p.path));
      await drive.move(p.path, "/else/where");
    },
  };
  test.each(Object.keys(ways))(
    "a folder that %s has it before any agent, whatever goes wrong at any step, and after a restart",
    async (what) => {
      // Boot writes no other test's agent.
      await t.sql`update agents set archived_at = now(), workspace_deleted_at = now()`;
      const a = await agent();
      let steps = 1;
      for (const how of ["refused", "no answer", "stops"] as const)
        for (let at = 0; at <= steps; at++) {
          await t.sql`delete from projects`;
          await t.sql`update team_settings set everyone_folder_id = null`;
          const s = setup();
          const p = await project(a);
          await before[what]?.(s, p);
          const w = watched(s.drive, at, how, () => s.acl.stop());
          await ways[what]?.(s, p).catch(() => {});
          if (at === 0) steps = w.count();
          const next = s.restart();
          await next.syncAll();
          expect(s.drive.acl(p.path), `${how} at ${at}`).toEqual([rw(a)]);
          expect(s.drive.anchor(p.path)).toBe("on");
          expect(w.filled()).toBeGreaterThan(0);
          if (what === BOOTS_FIRST) expect(w.open, `${how} at ${at}`).toEqual([]);
          next.stop();
        }
      expect(steps).toBeGreaterThan(3);
    },
  );

  test.each(["a project", "Everyone"])(
    "the drive refuses it for %s: the list isn't written, the job fails, and the retry writes both",
    async (which) => {
      const { drive, acl, pass } = setup();
      const [a, b] = [await agent(), await agent()];
      const p = await project(a);
      await acl.attempt([{ kind: "shared" }]);
      const path = which === "Everyone" ? EVERYONE : p.path;
      const old = drive.acl(path);
      await assign(p.id, b);
      await t.sql`update agents set drive_generation = 1 where id = ${a}`;
      let down = true;
      failing(drive, guardOf(path), () => (down ? refused() : undefined));
      if (which === "Everyone")
        await expect(acl.syncAll()).rejects.toMatchObject({ code: "internal" });
      else
        await expect(
          acl.exclusive((lists) => lists.write(p.id, { without: [a] })),
        ).rejects.toMatchObject({ code: "internal" });
      expect(drive.acl(path)).toEqual(old);
      down = false;
      await pass(1000);
      await acl.attempt([{ kind: "shared" }]);
      expect(drive.acl(path)).toContainEqual(rw(a, 1));
    },
  );

  const linkAt = async (drive: Fake, guard: string) => {
    await drive.removeFolder(guard);
    await drive.setAcl("/agents/x", []);
    await drive.link(guard, "/agents/x");
  };
  const CLOSE_EVERYONE =
    "refused to close /shared/everyone/.brownie, a folder Brownie keeps there. Check that Brownie has admin access to the drive";
  const LINK_EVERYONE = "/shared/everyone/.brownie is a link, and Brownie needs a folder there.";
  test.each([
    [
      "refused",
      "a start",
      `Brownie can't start: the drive ${CLOSE_EVERYONE}, then start it again.`,
    ],
    ["refused", "a later sync", `The drive ${CLOSE_EVERYONE}. Brownie keeps trying.`],
    [
      "a link",
      "a start",
      `Brownie can't start: ${LINK_EVERYONE} Remove the link, then start Brownie again.`,
    ],
    ["a link", "a later sync", `${LINK_EVERYONE} Remove the link. Brownie keeps trying.`],
    ["no answer", "a start", "Writing the drive's lists failed"],
  ])("Everyone's is %s at %s: the log says so", async (how, when, message) => {
    const { drive, acl, log } = setup();
    await agent();
    await acl.attempt([{ kind: "shared" }]);
    const err = how === "no answer" ? new DriveError(504, "timeout", "x") : refused();
    if (how === "a link") await linkAt(drive, guardOf(EVERYONE));
    else failing(drive, guardOf(EVERYONE), () => err);
    const start = await acl.syncAll().catch((e) => e);
    expect(start).toBeInstanceOf(Error);
    if (how !== "a link") expect(start).toBe(err);
    if (when === "a later sync") {
      log.error.mockClear();
      await acl.attempt([{ kind: "shared" }]);
    }
    expect(log.error.mock.calls).toEqual([
      [{ err: how === "a link" ? expect.any(Error) : err, job: { kind: "everyone" } }, message],
    ]);
  });

  test.each(["refused", "a link", "no answer"])(
    "a project's is %s at a start: the log says so, and that Brownie keeps trying",
    async (how) => {
      const { drive, acl, log } = setup();
      const p = await project(await agent());
      await acl.attempt([job(p)]);
      const guard = guardOf(p.path);
      const err = how === "no answer" ? new DriveError(504, "timeout", "x") : refused();
      if (how === "a link") await linkAt(drive, guard);
      else failing(drive, guard, () => err);
      await acl.syncAll();
      expect(log.error.mock.calls).toEqual([
        [
          {
            err: how === "a link" ? expect.any(Error) : err,
            job: { kind: "folder", folder: p.folder },
          },
          {
            refused: `The drive refused to close ${guard}, a folder Brownie keeps there. Check that Brownie has admin access to the drive. Brownie keeps trying.`,
            "a link": `${guard} is a link, and Brownie needs a folder there. Remove the link. Brownie keeps trying.`,
            "no answer": "Writing the drive's lists failed",
          }[how],
        ],
      ]);
    },
  );

  test("an archived project's list is emptied without it", async () => {
    const { drive, acl } = setup();
    const p = await project(await agent());
    await acl.attempt([job(p)]);
    failing(drive, guardOf(p.path), refused);
    await acl.exclusive((lists) => lists.write(p.id, { empty: true }));
    expect(drive.acl(p.path)).toEqual([]);
  });

  test("a link in its place: nothing is written on what it links to, and the list isn't written", async () => {
    const { drive, acl, log } = setup();
    const [a, b] = [await agent(), await agent()];
    const p = await project(a);
    await acl.attempt([job(p)]);
    await drive.removeFolder(guardOf(p.path));
    await drive.setAcl("/agents/x", [rw(b)]);
    await drive.link(guardOf(p.path), "/agents/x");
    await assign(p.id, b);
    await acl.attempt([job(p)]);
    expect(drive.acl("/agents/x")).toEqual([rw(b)]);
    expect(drive.acl(p.path)).toEqual([rw(a)]);
    expect(log.error).toHaveBeenCalled();
  });

  test("a folder that holds only it is empty: a new project and a gone one use it", async () => {
    const { drive, acl } = setup();
    const a = await agent();
    const { folderId } = await acl.exclusive((lists) => lists.create("new"));
    expect(await drive.list("/shared/new")).toMatchObject([{ name: ".brownie", kind: "dir" }]);
    expect(await acl.exclusive((lists) => lists.create("new"))).toEqual({ folderId });

    const p = await project(a);
    await acl.attempt([job(p)]);
    await drive.removeFolder(p.path);
    const { id } = await drive.setAcl(p.path, []);
    await drive.setAcl(guardOf(p.path), []);
    await acl.attempt([job(p)]);
    expect(await storedId(p.id)).toBe(id);
    expect(drive.acl(p.path)).toEqual([rw(a)]);
  });

  test.each<[string, (drive: Fake) => Promise<unknown>]>([
    ["with a file in it", (d) => d.write("/shared/new/.brownie/x", Buffer.from("x"))],
    ["with a folder in it", (d) => d.setAcl("/shared/new/.brownie/x", [])],
    ["that is a file", (d) => d.write("/shared/new/.brownie", Buffer.from("x"))],
    ["beside a folder of a name like it", (d) => d.setAcl("/shared/new/.brownie2", [])],
    ["of a folder below", (d) => d.setAcl("/shared/new/sub/.brownie", [])],
  ])("a folder with one %s isn't empty", async (_, put) => {
    const { drive, acl } = setup();
    await put(drive);
    const lists = drive.acls();
    await expect(acl.exclusive((l) => l.create("new"))).rejects.toMatchObject({ code: "taken" });
    expect(drive.acls()).toEqual(lists);
  });

  test("a folder that is put back has history on, also when that failed at first", async () => {
    const { drive, acl, pass } = setup();
    const p = await project(await agent());
    await acl.attempt([job(p)]);
    for (const down of [false, true]) {
      await drive.move(p.path, "/else/where");
      await drive.setAnchor("/else/where", "off");
      const setAnchor = drive.setAnchor;
      if (down)
        drive.setAnchor = async () => {
          throw refused();
        };
      await acl.attempt([job(p)]);
      expect(drive.anchor(p.path)).toBe(down ? "off" : "on");
      drive.setAnchor = setAnchor;
      await pass(1000);
      expect(drive.anchor(p.path)).toBe("on");
    }
  });
});

describe("the guard of a ChatGPT account's folder", () => {
  /** Two accounts, each with its agents, as the job reads them at every run. */
  async function accounts() {
    const [a, b, c] = [await agent(), await agent(), await agent()];
    const on: Record<string, string[]> = { one: [a, b], two: [a] };
    /** The Google accounts, none at first. */
    const google: Record<string, string[]> = {};
    const carriers = (accounts: Record<string, string[]>) => async () =>
      Object.entries(accounts).map(([accountKey, ids]) => ({
        accountKey,
        credential: accountKey,
        agents: ids.map((id) => ({ id, ref: testRef(id), handle: "a" })),
      }));
    const s = setup({ accountCarriers: carriers(on), googleCarriers: carriers(google) });
    return { ...s, on, google, a, b, c, one: accountFolder("one"), two: accountFolder("two") };
  }
  const write: SyncJob[] = [{ kind: "accounts" }];

  test("is closed before the first list with agents on it, and a Google account gets its list without one", async () => {
    const { drive, acl, google, a, one, two } = await accounts();
    google.g = [a];
    const { setAcl } = drive;
    drive.setAcl = async (at, entries) => {
      if (entries.some((e) => e.write)) expect(drive.acl(guardOf(at)), at).toEqual([]);
      return setAcl(at, entries);
    };
    await acl.syncAccounts();
    expect([drive.acl(one)?.length, drive.acl(two)?.length]).toEqual([2, 1]);
    expect([...drive.acls()].filter(([at]) => at.startsWith("/accounts/antigravity"))).toEqual([
      [agyAccountFolder("g"), [{ ...rw(a), write: false }]],
    ]);
  });

  test("an account that is refused skips no other, of either kind, and each refused one is in the log", async () => {
    const { drive, acl, log, pass, google, a, one, two } = await accounts();
    Object.assign(google, { g1: [a], g2: [a] });
    const [g1, g2] = [agyAccountFolder("g1"), agyAccountFolder("g2")];
    let down = true;
    const [first, second] = [refused(), refused()];
    failing(drive, one, () => (down ? first : undefined));
    failing(drive, g1, () => (down ? second : undefined));
    await expect(acl.syncAccounts()).rejects.toBe(first);
    expect(drive.acl(two)).toEqual([rw(a)]);
    expect(drive.acl(g2)).toEqual([{ ...rw(a), write: false }]);
    expect([drive.acl(one), drive.acl(g1)]).toEqual([undefined, undefined]);
    expect(log.error.mock.calls.map(([o]) => (o as { err: unknown }).err)).toEqual([second, first]);
    down = false;
    await pass(1000);
    expect(drive.acl(one)).toHaveLength(2);
    expect(drive.acl(g1)).toEqual([{ ...rw(a), write: false }]);
  });

  test.each(["refused", "a link"])(
    "is %s: that account's list isn't written, the others' are, the log says what to do, and it is tried again",
    async (how) => {
      const { drive, acl, log, pass, on, a, b, c, one, two } = await accounts();
      await acl.syncAccounts();
      const before = drive.acl(one);
      const guard = guardOf(one);
      let down = true;
      if (how === "refused") failing(drive, guard, () => (down ? refused() : undefined));
      else {
        await drive.removeFolder(guard);
        await drive.setAcl("/agents/x", [rw(b)]);
        await drive.link(guard, "/agents/x");
      }
      on.one = [a, c];
      on.two = [c];
      await expect(acl.syncAccounts()).rejects.toThrow();
      expect(drive.acl(one)).toEqual(before);
      expect(drive.acl(two)).toEqual([rw(c)]);
      expect(log.error.mock.calls).toEqual([
        [
          { err: expect.any(Error), job: { kind: "accounts" } },
          how === "refused"
            ? `The drive refused to close ${guard}, a folder Brownie keeps there. Check that Brownie has admin access to the drive. Brownie keeps trying.`
            : `${guard} is a link, and Brownie needs a folder there. Remove the link. Brownie keeps trying.`,
        ],
      ]);

      down = false;
      if (how === "a link") {
        expect(drive.acl("/agents/x")).toEqual([rw(b)]);
        await drive.unlink(guard);
      }
      await pass(1000);
      expect(drive.acl(guard)).toEqual([]);
      expect(drive.acl(one)).toHaveLength(2);
      expect(drive.acl(one)).toEqual(expect.arrayContaining([rw(a), rw(c)]));
    },
  );

  test("each account that is refused is in the log", async () => {
    const { drive, acl, log, one, two } = await accounts();
    for (const at of [one, two]) failing(drive, guardOf(at), refused);
    await acl.attempt(write);
    const said = log.error.mock.calls.map(([, msg]) => msg);
    expect(said).toHaveLength(2);
    for (const at of [one, two]) expect(said).toContainEqual(expect.stringContaining(guardOf(at)));
    expect([drive.acl(one), drive.acl(two)]).toEqual([undefined, undefined]);
  });

  test("one is refused and a later one gets no answer: both are in the log, and the job fails with the second", async () => {
    const { drive, acl, log, one, two } = await accounts();
    const [first, second] = [refused(), new DriveError(504, "timeout", "x")];
    failing(drive, guardOf(one), () => first);
    failing(drive, guardOf(two), () => second);
    await expect(acl.syncAccounts()).rejects.toBe(second);
    expect(log.error.mock.calls).toEqual([
      [{ err: first }, expect.stringContaining(guardOf(one))],
      [{ err: second, job: { kind: "accounts" } }, "Writing the drive's lists failed"],
    ]);
  });
});

describe("a shared folder among an agent's files", () => {
  const places: [string, (ref: string) => string][] = [
    ["as its Claude config folder", (ref) => claudeConfigFolder(ref)],
    ["as its Codex home", (ref) => codexHomeFolder(ref)],
    ["as `rules`", (ref) => `${codexHomeFolder(ref)}/rules`],
    ["deeper in `rules`", (ref) => `${codexHomeFolder(ref)}/rules/a/b`],
    ["as its Antigravity home", (ref) => agyHomeFolder(ref)],
    ["as `config` in it", (ref) => `${agyHomeFolder(ref)}/config`],
  ];
  test.each(
    places.flatMap(([what, of]) => ["a project", "Everyone"].map((w) => [what, w, of] as const)),
  )(
    "%s (%s): no file in it gets a list, its history stays, and it is put back at once",
    async (_, which, of) => {
      const { drive, acl, log } = setup();
      const manager = await agent();
      const a = await agent({ reportsTo: manager });
      const p = await project(a);
      await acl.attempt([{ kind: "shared" }]);
      const path = which === "Everyone" ? EVERYONE : p.path;
      for (const f of [
        "CLAUDE.md",
        "config.toml",
        "x.rules",
        "rules/y.rules",
        "AGENTS.md",
        "hooks.json",
      ])
        await drive.write(`${path}/${f}`, Buffer.from("x"));
      const at = of(testRef(a));
      await drive
        .write(`${codexHomeFolder(testRef(a))}/AGENTS.md`, Buffer.from("x"))
        .catch(() => {});
      if ((await drive.stat(at))?.kind === "dir") await drive.removeFolder(at);
      await drive.move(path, at);
      await unassign(p.id, a);
      await t.sql`update agents set archived_at = now() where id = ${a}`;

      const anchors: string[] = [];
      const setAnchor = drive.setAnchor;
      drive.setAnchor = async (to, history) => {
        if (history === "off") anchors.push(to);
        return setAnchor(to, history);
      };
      await acl.attempt([{ kind: "agent", agentId: a }]);
      const inIt = [...drive.acls()].filter(([x]) => x.startsWith(`${at}/`) && x !== guardOf(at));
      expect(inIt).toEqual([]);
      expect(anchors).not.toContain(at);
      expect(log.error).toHaveBeenCalledWith(
        expect.objectContaining({ path: at }),
        "A shared folder is among an agent's files",
      );

      // No timer has run.
      await acl.attempt([]);
      expect(await text(drive, `${path}/CLAUDE.md`)).toBe("x");
      const lists = [...drive.acls()].filter(([x]) => x.startsWith(`${path}/`));
      expect(lists).toEqual([[guardOf(path), []]]);
      expect(drive.anchor(path)).toBe("on");
      expect(drive.acl(path)).not.toContainEqual(rw(a));
    },
  );

  test("in the place of its own folder: the agent and its manager are off its list at once", async () => {
    const { drive, acl } = setup();
    const a = await agent({ reportsTo: await agent() });
    const b = await agent();
    const p = await project(b);
    await acl.attempt([job(p)]);
    await drive.move(p.path, agentFolder(testRef(a)));
    await acl.attempt([{ kind: "agent", agentId: a }]);
    await acl.attempt([]);
    expect(await drive.stat(agentFolder(testRef(a)))).toBeUndefined();
    expect(drive.acl(p.path)).toEqual([rw(b)]);
  });

  test("a link in the place of a config folder: nothing is written on what it links to", async () => {
    const { drive, acl, log, warnings } = setup();
    const a = await agent();
    const p = await project(await agent());
    await acl.attempt([job(p)]);
    await drive.write(`${p.path}/CLAUDE.md`, Buffer.from("x"));
    await drive.link(claudeConfigFolder(testRef(a)), p.path);
    await acl.attempt([{ kind: "agent", agentId: a }]);
    expect(drive.acl(`${p.path}/CLAUDE.md`)).toBeUndefined();
    expect(drive.anchor(p.path)).toBe("on");
    expect(warnings()).toContainEqual(expect.objectContaining({ code: "outside_folder" }));
    expect(log.error).not.toHaveBeenCalled();
  });
});

describe("a generated file's list that was written in a shared folder", () => {
  /** An agent with `files` in its Codex `rules`, and a shared folder with the same files in `sub`. */
  async function rules(o: { files?: string[]; everyone?: boolean } = {}) {
    const s = setup();
    const { drive, acl } = s;
    const files = o.files ?? ["a.rules"];
    const a = await agent({ reportsTo: await agent() });
    const p = await project(a);
    await acl.attempt([{ kind: "shared" }]);
    const path = o.everyone ? EVERYONE : p.path;
    const sub = `${path}/sub`;
    const at = `${codexHomeFolder(testRef(a))}/rules`;
    for (const f of files) {
      await drive.write(`${sub}/${f}`, Buffer.from("theirs"));
      await drive.write(`${at}/${f}`, Buffer.from("own"));
    }
    before(drive, "setAcl", `${at}/${files[0]}`, async () => {
      await drive.removeFolder(at);
      await drive.link(at, sub);
    });
    /** The lists in the shared folder but its guard's. */
    const inside = () =>
      [...drive.acls().keys()].filter((x) => x.startsWith(`${path}/`) && x !== guardOf(path));
    const sync = () => acl.attempt([{ kind: "agent", agentId: a }]);
    return { ...s, a, p, path, sub, at, inside, sync };
  }
  /** The next call of the method fails. */
  const failOnce = (drive: Fake, method: "find" | "removeAcl", error: Error) => {
    const real = drive[method];
    drive[method] = (async () => {
      drive[method] = real as never;
      throw error;
    }) as never;
  };
  const silent = () => new DriveError(504, "timeout", "x");

  test.each([
    ["a project's", false],
    ["Everyone's", true],
  ])(
    "in %s: it is removed and logged, the file there stays, and the shared lists are written again",
    async (_, everyone) => {
      const { drive, acl, log, path, sub, inside, sync } = await rules({ everyone });
      listed.splice(0);
      await sync();
      expect(inside()).toEqual([]);
      expect(await text(drive, `${sub}/a.rules`)).toBe("theirs");
      expect(log.error).toHaveBeenCalledWith(
        expect.objectContaining({ path: `${sub}/a.rules` }),
        "A generated file's list was written in a shared folder: removed it",
      );
      await acl.attempt([]);
      expect(listed).toContain(path);
    },
  );

  test("while that folder is among the agent's files: it is removed, and the folder is put back", async () => {
    const { drive, acl } = setup();
    const a = await agent();
    const p = await project(a);
    await acl.attempt([job(p)]);
    await drive.write(`${p.path}/a.rules`, Buffer.from("theirs"));
    const at = `${codexHomeFolder(testRef(a))}/rules`;
    await drive.write(`${at}/a.rules`, Buffer.from("own"));
    before(drive, "setAcl", `${at}/a.rules`, async () => {
      await drive.removeFolder(at);
      await drive.move(p.path, at);
    });
    const within = vi.spyOn(drive, "within");
    await acl.attempt([{ kind: "agent", agentId: a }]);
    // The agent's lists, and the removal.
    expect(within.mock.calls).toEqual([[[agentFolder(testRef(a))]], [[agentFolder(testRef(a))]]]);
    await acl.attempt([]);
    expect(await text(drive, `${p.path}/a.rules`)).toBe("theirs");
    expect([...drive.acls().keys()].filter((x) => x.startsWith(p.path))).toEqual(
      expect.arrayContaining([p.path, guardOf(p.path)]),
    );
    expect(drive.acl(`${p.path}/a.rules`)).toBeUndefined();
  });

  test.each<[string, "find" | "removeAcl", () => Error]>([
    ["the lookup gets no answer", "find", silent],
    ["the lookup is refused", "find", refused],
    ["the removal gets no answer", "removeAcl", silent],
    ["the removal is refused", "removeAcl", refused],
  ])("%s: the retry removes the list", async (_, method, error) => {
    const { drive, inside, sub, sync, pass } = await rules();
    failOnce(drive, method, error());
    await sync();
    expect(inside()).toEqual([`${sub}/a.rules`]);
    await pass(1000);
    expect(inside()).toEqual([]);
  });

  test("the removal is refused and the agent's folder is deleted meanwhile: the retry still removes the list", async () => {
    const { drive, a, inside, sync, pass } = await rules();
    failOnce(drive, "removeAcl", refused());
    await sync();
    await t.sql`update agents set workspace_deleted_at = now() where id = ${a}`;
    expect(inside()).toHaveLength(1);
    await pass(1000);
    expect(inside()).toEqual([]);
  });

  test("one removal is refused: the other lists are removed at once", async () => {
    const { drive, inside, sub, sync } = await rules({ files: ["a.rules", "b.rules"] });
    failOnce(drive, "removeAcl", refused());
    await sync();
    expect(inside()).toEqual([`${sub}/a.rules`]);
  });

  test("the next file's list is refused: the one that was written is removed at once", async () => {
    const { drive, at, inside, sync } = await rules({ files: ["a.rules", "b.rules"] });
    failing(drive, `${at}/b.rules`, refused);
    await sync();
    expect(inside()).toEqual([]);
  });

  test("the file moves on before its list is removed: it is removed at the new path", async () => {
    const { drive, inside, path, sub, sync } = await rules();
    const { removeAcl } = drive;
    drive.removeAcl = async (at) => {
      drive.removeAcl = removeAcl;
      await drive.move(`${sub}/a.rules`, `${path}/moved.rules`);
      return removeAcl(at);
    };
    await sync();
    expect(await text(drive, `${path}/moved.rules`)).toBe("theirs");
    expect(inside()).toEqual([]);
  });

  test("another file is at the path when its list would be removed: that one keeps its list, and the file loses its own", async () => {
    const { drive, inside, path, sub, sync } = await rules();
    const own = [rw(randomUUID())];
    before(drive, "stat", `${sub}/a.rules`, async () => {
      await drive.move(`${sub}/a.rules`, `${path}/moved.rules`);
      await drive.write(`${sub}/a.rules`, Buffer.from("another"));
      await drive.setAcl(`${sub}/a.rules`, own);
      filled.splice(0);
    });
    await sync();
    expect(inside()).toEqual([`${sub}/a.rules`]);
    expect(drive.acl(`${sub}/a.rules`)).toEqual(own);
  });

  test("a link to the file is at the path when its list would be removed: it is removed where the file is", async () => {
    const { drive, inside, path, sub, sync } = await rules();
    before(drive, "stat", `${sub}/a.rules`, async () => {
      await drive.move(`${sub}/a.rules`, `${path}/moved.rules`);
      await drive.link(`${sub}/a.rules`, `${path}/moved.rules`);
    });
    const removed: string[] = [];
    const { removeAcl } = drive;
    drive.removeAcl = async (at) => {
      removed.push(at);
      return removeAcl(at);
    };
    await sync();
    expect(removed).toEqual([`${path}/moved.rules`]);
    expect(inside()).toEqual([]);
  });

  test("the drive says there is no list at the path, and the file is there: it is tried once more", async () => {
    const { drive, inside, sync } = await rules();
    const { removeAcl } = drive;
    drive.removeAcl = async () => {
      drive.removeAcl = removeAcl;
      return false;
    };
    await sync();
    expect(inside()).toEqual([]);
  });

  test("the drive keeps saying there is no list at the path: that is the end of it", async () => {
    const { drive, sync, log } = await rules();
    let tries = 0;
    drive.removeAcl = async () => {
      tries++;
      return false;
    };
    await sync();
    expect(tries).toBe(2);
    expect(log.error).not.toHaveBeenCalled();
  });

  test.each<[string, () => Error, boolean]>([
    ["gets no answer: the agent's lists are written now and again a minute later", silent, true],
    ["is refused: they are written once", refused, false],
  ])("a start's removal %s", async (_, error, again) => {
    const { drive, acl, inside, a, sub, pass } = await rules();
    const { id } = await drive.setAcl(`${sub}/a.rules`, []);
    const home = agentFolder(testRef(a));
    failOnce(drive, "removeAcl", error());
    listed.splice(0);
    await expect(acl.listReachedShared(a, id)).rejects.toThrow();
    await acl.attempt([]);
    expect(listed.filter((x) => x === home)).toHaveLength(1);
    expect(inside()).toEqual([]);
    await pass(MINUTE);
    expect(listed.filter((x) => x === home)).toHaveLength(again ? 2 : 1);
  });

  test.each<[string, (folder: string) => string]>([
    ["a folder in /shared that no project has yet", (folder) => folder],
    ["the guard of one", guardOf],
  ])("on %s: it keeps its id and gets an empty list", async (_, to) => {
    const { drive, acl } = setup();
    const a = await agent();
    const at = to(`${SHARED}/new`);
    const { id } = await drive.setAcl(at, []);
    const file = `${codexHomeFolder(testRef(a))}/config.toml`;
    await drive.write(file, Buffer.from("own"));
    before(drive, "setAcl", file, async () => {
      await drive.remove(file);
      await drive.link(file, at);
    });
    await acl.attempt([{ kind: "agent", agentId: a }]);
    expect(drive.acl(at)).toEqual([]);
    expect((await drive.stat(at))?.id).toBe(id);
  });

  test.each<[string, (path: string) => string]>([
    ["the folder itself", (path) => path],
    ["its guard", guardOf],
    ["the folder that holds them all", () => SHARED],
  ])(
    "on %s: the folder and its guard keep their ids and get their own lists back",
    async (_, to) => {
      const { drive, acl } = setup();
      const a = await agent();
      const p = await project(a);
      await drive.setAcl(SHARED, []);
      await acl.attempt([job(p)]);
      const ids = async () =>
        Promise.all([SHARED, p.path, guardOf(p.path)].map(async (x) => (await drive.stat(x))?.id));
      const was = await ids();
      const file = `${codexHomeFolder(testRef(a))}/config.toml`;
      await drive.write(file, Buffer.from("own"));
      before(drive, "setAcl", file, async () => {
        await drive.remove(file);
        await drive.link(file, to(p.path));
      });
      await acl.attempt([{ kind: "agent", agentId: a }]);
      await acl.attempt([]);
      expect(await ids()).toEqual(was);
      expect(drive.acl(SHARED)).toEqual([]);
      expect(drive.acl(p.path)).toEqual([rw(a)]);
      expect(drive.acl(guardOf(p.path))).toEqual([]);
    },
  );
});

describe("a folder that isn't at its place", () => {
  type Which = "a project" | "Everyone";
  const both = ["a project", "Everyone"] as const;
  const AWAY = "/else/where";

  /** A project and Everyone, each with its folder made, holding `plan.md`, and an agent that must get a new entry. */
  async function placed(which: Which, o: Parameters<typeof setup>[0] = {}) {
    const s = setup(o);
    const a = await agent();
    const p = await project(a);
    await s.acl.attempt([{ kind: "shared" }]);
    expect(s.warnings()).toEqual([]);
    const path = which === "Everyone" ? EVERYONE : p.path;
    await s.drive.write(`${path}/plan.md`, Buffer.from("plan"));
    const stored = async () =>
      which === "Everyone"
        ? (await t.sql`select everyone_folder_id as id from team_settings`)[0]?.id
        : storedId(p.id);
    await t.sql`update agents set drive_generation = 1 where id = ${a}`;
    const right = (at: string) => {
      expect(s.drive.acl(at)).toContainEqual(rw(a, 1));
      expect(s.drive.acl(at)).not.toContainEqual(rw(a, 0));
    };
    return {
      ...s,
      a,
      p,
      path,
      who: which === "Everyone" ? { id: "everyone", name: "Everyone" } : { id: p.id, name: "P" },
      stored,
      run: () => s.acl.attempt([which === "Everyone" ? { kind: "shared" } : job(p)]),
      right,
      /** It is at its place with its id, its files and its list. */
      whole: async (id: string) => {
        expect((await s.drive.stat(path))?.id).toBe(id);
        expect(await stored()).toBe(id);
        expect(await text(s.drive, `${path}/plan.md`)).toBe("plan");
        right(path);
      },
    };
  }
  /** Two projects with an agent each, and both folders made. */
  async function two() {
    const s = setup();
    const [a, b] = [await agent(), await agent()];
    const [p, q] = [await project(a), await project(b)];
    await t.sql`update projects set name = 'Q' where id = ${q.id}`;
    await s.acl.attempt([{ kind: "shared" }]);
    return { ...s, a, b, p, q };
  }
  /** A project and another one, or Everyone, whose folders `swap` puts at each other's place. */
  async function swappable(which: Which) {
    const s = await two();
    const theirs = which === "Everyone" ? EVERYONE : s.q.path;
    const move = s.drive.move;
    const swap = async () => {
      await move(s.p.path, AWAY);
      await move(theirs, s.p.path);
      await move(AWAY, theirs);
    };
    return { ...s, theirs, swap };
  }
  const errors = (log: { error: { mock: { calls: unknown[][] } } }) =>
    log.error.mock.calls.map(([o, msg]) => ({ ...(o as object), msg }) as Record<string, unknown>);
  const CLOSED =
    "Brownie emptied the folder's list on purpose. Its agents get access again by themselves once the folder is at its place.";
  const blockedLines = (log: Parameters<typeof errors>[0]) =>
    errors(log).filter((e) => "expectedPath" in e);

  test.each(both)("%s: it is put back with the right list, and logged", async (which) => {
    const { drive, path, who, stored, run, whole, warnings, log } = await placed(which);
    const id = await stored();
    await drive.move(path, AWAY);
    await run();
    await whole(id);
    expect(await drive.stat(AWAY)).toBeUndefined();
    expect(warnings()).toEqual([{ project: who, from: AWAY, to: path }]);
    expect(log.error).not.toHaveBeenCalled();
  });

  test.each(both)(
    "%s: gone, it is made again with the right list, history and its new id, and logged",
    async (which) => {
      const { drive, path, who, stored, run, right, warnings } = await placed(which);
      const id = await stored();
      await drive.removeFolder(path);
      await run();
      right(path);
      expect(drive.anchor(path)).toBe("on");
      expect(await stored()).not.toBe(id);
      expect(await stored()).toBe((await drive.stat(path))?.id);
      expect(warnings()).toEqual([{ project: who, folder: path }]);
    },
  );

  test.each(both)(
    "%s: gone, an empty folder of nobody's at its place is used, once nobody is on its list",
    async (which) => {
      const { drive, path, stored, run, right } = await placed(which);
      await drive.removeFolder(path);
      const stranger = await agent({ archivedAt: new Date() });
      const { id } = await drive.setAcl(path, [rw(stranger)]);
      const seen: unknown[] = [];
      const { setAcl, list } = drive;
      drive.list = async (at) => {
        if (at === path) seen.push(drive.acl(at));
        return list(at);
      };
      // Nobody gets in before its id is stored.
      drive.setAcl = async (at, entries) => {
        if (at === path && entries.length > 0) expect(await stored()).toBe(id);
        return setAcl(at, entries);
      };
      await run();
      expect(seen).toEqual([[]]);
      expect(await stored()).toBe(id);
      expect(drive.anchor(path)).toBe("on");
      right(path);
      expect(drive.acl(path)).not.toContainEqual(rw(stranger));
    },
  );

  test.each(both)(
    "%s: ten requests to put it back run one job, and a later one runs again",
    async (which) => {
      const { drive, acl, path, who, stored, whole } = await placed(which);
      const id = await stored();
      for (let round = 0; round < 2; round++) {
        await drive.move(path, AWAY);
        listed.splice(0);
        for (let i = 0; i < 10; i++) acl.putBack(who.id);
        await acl.attempt([]);
        await whole(id);
        expect(listed.filter((at) => at === path)).toHaveLength(1);
      }
    },
  );

  describe("something else is at its place", () => {
    test.each(
      both.flatMap((which) =>
        ["a file", "a hidden file", "a file in a folder"].flatMap((what) =>
          [false, true].map((gone) => [which, what, gone] as const),
        ),
      ),
    )(
      "%s, a folder that holds %s (gone: %s): its list is emptied, so is its own, everything stays, and the retry works once it is away",
      async (which, what, gone) => {
        const { drive, a, path, stored, run, right, pass } = await placed(which);
        const id = await stored();
        if (gone) await drive.removeFolder(path);
        else await drive.move(path, AWAY);
        const other = (await drive.setAcl(path, [rw(a)])).id;
        const file = { "a file": "x", "a hidden file": ".x", "a file in a folder": "sub/x" }[what];
        await drive.write(`${path}/${file}`, Buffer.from("x"));
        const seen: unknown[] = [];
        const list = drive.list;
        drive.list = async (at) => {
          if (at === path) seen.push(drive.acl(at));
          return list(at);
        };

        await run();
        for (const s of [1, 2, 4]) await pass(s * 1000);

        expect((await drive.stat(path))?.id).toBe(other);
        expect(drive.acl(path)).toEqual([]);
        expect(await text(drive, `${path}/${file}`)).toBe("x");
        expect(seen).toEqual(seen.map(() => []));
        expect(await stored()).toBe(id);
        if (!gone) {
          expect(drive.acl(AWAY)).toEqual([]);
          expect(await text(drive, `${AWAY}/plan.md`)).toBe("plan");
        }

        await drive.move(path, "/else/other");
        await pass(MINUTE);
        right(path);
        expect((await drive.stat(path))?.id).toBe(await stored());
        if (!gone) expect(await stored()).toBe(id);
        expect(drive.acl("/else/other")).toEqual([]);
      },
    );

    test.each([false, true])(
      "a file (gone: %s): its list is emptied, and it stays",
      async (gone) => {
        const { drive, a, path, run } = await placed("a project");
        if (gone) await drive.removeFolder(path);
        else await drive.move(path, AWAY);
        await drive.write(path, Buffer.from("x"));
        await drive.setAcl(path, [rw(a)]);
        await run();
        expect(await text(drive, path)).toBe("x");
        expect(drive.acl(path)).toEqual([]);
      },
    );

    test.each([false, true])(
      "a link (gone: %s): no list is written on it or on what it links to, and the folder's own is emptied",
      async (gone) => {
        const { drive, a, path, run } = await placed("a project");
        await drive.setAcl("/agents/x", [rw(a)]);
        if (gone) await drive.removeFolder(path);
        else await drive.move(path, AWAY);
        await drive.link(path, "/agents/x");
        const lists = drive.acls();
        listed.splice(0);
        await run();
        expect(listed).toEqual(gone ? [] : [AWAY]);
        expect(drive.acls()).toEqual(gone ? lists : lists.set(AWAY, []));
        expect((await drive.stat(path))?.linkTarget).toBe("/agents/x");
      },
    );

    test.each(both)(
      "the folder of %s: its list is emptied, its own job puts it back with the right list, and then this one is right too",
      async (which) => {
        const { drive, acl, a, p, q, pass } = await two();
        const theirs = which === "Everyone" ? EVERYONE : q.path;
        const [list, id, own] = [
          drive.acl(theirs),
          (await drive.stat(theirs))?.id,
          await storedId(p.id),
        ];
        await drive.move(p.path, AWAY);
        await drive.move(theirs, p.path);
        await acl.attempt([job(p)]);
        expect((await drive.stat(p.path))?.id).toBe(id);
        expect(drive.acl(p.path)).toEqual([]);
        await pass(1000);
        expect((await drive.stat(theirs))?.id).toBe(id);
        expect(drive.acl(theirs)).toEqual(list);
        expect((await drive.stat(p.path))?.id).toBe(own);
        expect(drive.acl(p.path)).toEqual([rw(a)]);
      },
    );

    test("another project's folder at a gone one's place: it goes back, and the gone one is made again", async () => {
      const { drive, acl, a, b, p, q, pass } = await two();
      const theirs = await storedId(q.id);
      await drive.removeFolder(p.path);
      await drive.move(q.path, p.path);
      await acl.attempt([job(p)]);
      await pass(1000);
      expect((await drive.stat(q.path))?.id).toBe(theirs);
      expect(drive.acl(q.path)).toEqual([rw(b)]);
      expect((await drive.stat(p.path))?.id).toBe(await storedId(p.id));
      expect(await storedId(p.id)).not.toBe(theirs);
      expect(drive.acl(p.path)).toEqual([rw(a)]);
    });

    test("the folder of another project gets its list back too when the call that empties it gets no answer", async () => {
      const { drive, acl, b, p, q, pass } = await two();
      await drive.move(p.path, AWAY);
      await drive.move(q.path, p.path);
      const setAcl = drive.setAcl;
      drive.setAcl = async (at, entries) => {
        await setAcl(at, entries);
        throw new DriveError(504, "timeout", "x");
      };
      await acl.attempt([job(p)]);
      drive.setAcl = setAcl;
      expect(drive.acl(p.path)).toEqual([]);
      await drive.move(p.path, q.path);
      await pass(1000);
      expect(drive.acl(q.path)).toEqual([rw(b)]);
    });

    test.each(both)(
      "a project and %s at each other's place both stay with nobody on their lists, also at boot, until one is away",
      async (which) => {
        const { drive, acl, a, p, theirs, swap, pass, restart } = await swappable(which);
        const lists = [drive.acl(p.path), drive.acl(theirs)];
        const ids = [(await drive.stat(p.path))?.id, (await drive.stat(theirs))?.id];
        await swap();
        await acl.attempt([{ kind: "shared" }]);
        expect([drive.acl(theirs), drive.acl(p.path)]).toEqual([[], []]);
        const next = restart();
        await next.syncAll();
        for (const s of [1, 2, 4]) await pass(s * 1000);
        expect([(await drive.stat(theirs))?.id, (await drive.stat(p.path))?.id]).toEqual(ids);
        expect([drive.acl(theirs), drive.acl(p.path)]).toEqual([[], []]);
        await expect(
          next.exclusive((lists) => lists.write(p.id, { without: [a] })),
        ).rejects.toMatchObject({ place: p.path, stillHasAccess: false });

        await drive.move(p.path, AWAY);
        await next.attempt([{ kind: "shared" }]);
        await next.attempt([{ kind: "shared" }]);
        expect([(await drive.stat(p.path))?.id, (await drive.stat(theirs))?.id]).toEqual(ids);
        expect([drive.acl(p.path), drive.acl(theirs)]).toEqual(lists);
      },
    );

    test.each(both)(
      "a project and %s at each other's place: once a person puts both back, both get their own lists",
      async (which) => {
        const { drive, acl, p, theirs, swap, pass } = await swappable(which);
        const lists = [drive.acl(p.path), drive.acl(theirs)];
        await swap();
        await acl.attempt([{ kind: "shared" }]);
        expect([drive.acl(p.path), drive.acl(theirs)]).toEqual([[], []]);
        await swap();
        await pass(1000);
        expect([drive.acl(p.path), drive.acl(theirs)]).toEqual(lists);
      },
    );

    test.each<[string, (drive: Fake, p: Project, q: Project) => Promise<unknown>]>([
      ["is elsewhere", (drive, p) => drive.move(p.path, AWAY)],
      ["is gone", (drive, p) => drive.removeFolder(p.path)],
      [
        "is at another project's place",
        async (drive, p, q) => {
          await drive.move(q.path, "/else/q");
          await drive.move(p.path, q.path);
        },
      ],
      [
        "is at Everyone's place",
        async (drive, p) => {
          await drive.move(EVERYONE, "/else/everyone");
          await drive.move(p.path, EVERYONE);
        },
      ],
    ])(
      "a removal fails with its own error when the folder %s, also with nobody on its list",
      async (_, leave) => {
        const { drive, acl, a, p, q } = await two();
        const { path } = p;
        const id = await storedId(p.id);
        await leave(drive, p, q);
        await drive.write(`${path}/other.md`, Buffer.from("other"));
        const removal = acl.exclusive(async (lists) => {
          await lists.write(p.id, { without: [a] });
          await unassign(p.id, a);
        });
        const err = await removal.catch((e) => e);
        expect(err).toBeInstanceOf(FolderBlockedError);
        expect(err).toMatchObject({ place: path, stillHasAccess: false });
        expect(await t.sql`select 1 from project_agents where agent_id = ${a}`).toHaveLength(1);
        const at = (await drive.find([id])).get(id)?.path;
        expect(at && drive.acl(at)).toEqual(at && []);
      },
    );

    describe("and its own list can't be emptied", () => {
      /** The project's folder is at `AWAY`, and something else is at its place. */
      async function stuck() {
        const s = await two();
        await s.drive.move(s.p.path, AWAY);
        await s.drive.write(`${s.p.path}/other.md`, Buffer.from("other"));
        const removal = () =>
          s.acl
            .exclusive((lists) => lists.write(s.p.id, { without: [s.a] }))
            .catch((e: unknown) => e);
        return { ...s, removal };
      }

      test("the drive refuses it: the error says that the agent still has access, and the retry empties it", async () => {
        const { drive, a, p, log, pass, removal } = await stuck();
        let broken = true;
        failing(drive, AWAY, () => (broken ? refused() : undefined));
        expect(await removal()).toMatchObject({ place: p.path, stillHasAccess: true });
        expect(drive.acl(AWAY)).toEqual([rw(a)]);
        expect(errors(log)).toContainEqual(
          expect.objectContaining({ err: expect.objectContaining({ code: "internal" }) }),
        );
        expect(blockedLines(log).map((l) => l.msg)).toEqual([expect.not.stringContaining(CLOSED)]);
        broken = false;
        await pass(1000);
        expect(drive.acl(AWAY)).toEqual([]);
        expect(blockedLines(log).at(-1)?.msg).toContain(CLOSED);
        expect(await removal()).toMatchObject({ place: p.path, stillHasAccess: false });
      });

      test("the drive doesn't answer: the job ends at once", async () => {
        const { drive, p, removal } = await stuck();
        const tries = failing(drive, AWAY, () => new DriveError(504, "timeout", "x"));
        const done = removal();
        expect(await done).toMatchObject({ code: "timeout" });
        expect(tries.count).toBe(1);
        expect(drive.acl(p.path)).toEqual([]);
      });

      test("a link is at its path by then: nothing is written, also not on what it links to", async () => {
        const { drive, a, b, p, q, removal } = await stuck();
        before(drive, "stat", AWAY, async () => {
          await drive.move(AWAY, "/else/again");
          await drive.link(AWAY, q.path);
        });
        listed.splice(0);
        expect(await removal()).toMatchObject({ place: p.path, stillHasAccess: true });
        expect(listed).not.toContain(AWAY);
        expect(listed).not.toContain(q.path);
        expect(drive.acl(q.path)).toEqual([rw(b)]);
        // The repair looked it up again.
        expect(drive.acl("/else/again")).toEqual([]);
        expect(a).not.toBe(b);
      });

      test("another folder is at its path by then: its list isn't touched", async () => {
        const { drive, a, p, removal } = await stuck();
        before(drive, "stat", AWAY, async () => {
          await drive.move(AWAY, "/else/again");
          await drive.setAcl("/agents/other", [rw(a)]);
          await drive.move("/agents/other", AWAY);
        });
        expect(await removal()).toMatchObject({ place: p.path, stillHasAccess: true });
        expect(drive.acl(AWAY)).toEqual([rw(a)]);
      });

      test.each<[string, (drive: Fake, q: Project) => Promise<unknown>]>([
        ["another project's folder", (drive, q) => drive.move(q.path, AWAY)],
        ["a link to another project's folder", (drive, q) => drive.link(AWAY, q.path)],
      ])(
        "%s is at its path right before the write: that is logged, and every project gets its own list at once",
        async (_, arrive) => {
          const { drive, acl, b, p, q, log } = await stuck();
          const id = await storedId(q.id);
          const move = drive.move;
          before(drive, "setAcl", AWAY, async () => {
            await move(AWAY, "/else/again");
            await arrive(drive, q);
          });
          await acl.attempt([job(p)]);
          expect(errors(log)).toContainEqual(expect.objectContaining({ place: AWAY, id }));
          // No timer has run.
          await acl.attempt([]);
          expect((await drive.stat(q.path))?.id).toBe(id);
          expect(drive.acl(q.path)).toEqual([rw(b)]);
          expect(drive.acl("/else/again")).toEqual([]);
        },
      );

      test("it lands late, on another project's folder that is back at its own place: that one gets its list back", async () => {
        const { drive, acl, a, b, p, q, pass } = await two();
        // P is at Q's place, and what is at P's keeps it there.
        await drive.move(q.path, "/else/q");
        await drive.move(p.path, q.path);
        await drive.write(`${p.path}/other.md`, Buffer.from("other"));
        const setAcl = drive.setAcl;
        let land: (() => Promise<unknown>) | undefined;
        drive.setAcl = async (at, entries) => {
          if (land || at !== q.path) return setAcl(at, entries);
          land = () => setAcl(at, entries);
          throw new DriveError(504, "timeout", "x");
        };
        await acl.attempt([job(p)]);
        await drive.move(q.path, AWAY);
        await drive.move("/else/q", q.path);
        await pass(1000);
        expect(drive.acl(q.path)).toEqual([rw(b)]);
        await land?.();
        expect(drive.acl(q.path)).toEqual([]);
        await pass(MINUTE);
        expect(drive.acl(q.path)).toEqual([rw(b)]);
        expect(drive.acl(AWAY)).toEqual([]);
        expect(a).not.toBe(b);
      });
    });

    test.each(both)(
      "it got the list of %s, at that one's place, and then went elsewhere: nobody stays on it, and it gets its own back once its place is free",
      async (which) => {
        const { drive, acl, a, b, p, theirs, pass } = await swappable(which);
        const id = await storedId(p.id);
        const move = drive.move;
        before(drive, "setAcl", theirs, async () => {
          await move(theirs, "/else/theirs");
          await move(p.path, theirs);
        });
        const setAcl = drive.setAcl;
        let gone = false;
        drive.setAcl = async (at, entries) => {
          const out = await setAcl(at, entries);
          if (at === theirs && out.id === id && !gone) {
            gone = true;
            expect(drive.acl(theirs)).toContainEqual(rw(b));
            await move(theirs, AWAY);
            await drive.write(`${p.path}/other.md`, Buffer.from("other"));
          }
          return out;
        };
        await acl.attempt([{ kind: "shared" }]);
        await acl.attempt([]);
        expect(gone).toBe(true);
        expect(drive.acl(AWAY)).toEqual([]);
        await drive.removeFolder(p.path);
        await pass(1000);
        expect((await drive.stat(p.path))?.id).toBe(id);
        expect(drive.acl(p.path)).toEqual([rw(a)]);
      },
    );
  });

  describe("the log of a blocked folder", () => {
    const STUCK = "Agents can't be removed from this project until this is sorted out.";

    test("says what is there and where the folder is, once for each run of the server", async () => {
      const { drive, acl, log, p, path, stored, run, pass, restart } = await placed("a project");
      const id = await stored();
      await drive.move(path, AWAY);
      await drive.write(`${path}/other.md`, Buffer.from("other"));
      await run();
      await run();
      for (const s of [1, 2, 4]) await pass(s * 1000);
      await expect(acl.exclusive((lists) => lists.write(p.id))).rejects.toThrow();
      const line = {
        project: { id: p.id, name: "P" },
        expectedPath: path,
        there: { kind: "dir", id: (await drive.stat(path))?.id },
        folder: { id, path: AWAY },
        msg: expect.stringContaining(`${STUCK} ${CLOSED}`),
      };
      // Not even as a failed job.
      expect(errors(log)).toEqual([line]);

      await restart().syncAll();
      expect(errors(log)).toEqual([line, line]);
      await pass(1000);
      expect(errors(log)).toHaveLength(2);
    });

    test("says that the folder is gone, and is a new line when that changes", async () => {
      const { drive, log, path, stored, run } = await placed("a project");
      const id = await stored();
      await drive.move(path, AWAY);
      await drive.write(`${path}/other.md`, Buffer.from("other"));
      await run();
      await drive.removeFolder(AWAY);
      await run();
      await run();
      expect(blockedLines(log).map((l) => l.folder)).toEqual([
        { id, path: AWAY },
        { id, path: "gone" },
      ]);
      expect(blockedLines(log)[1]?.msg).not.toContain(CLOSED);
    });

    test("names both projects when they are at each other's place, and again after a restart", async () => {
      const { drive, acl, log, p, q, restart } = await two();
      const [pId, qId] = [await storedId(p.id), await storedId(q.id)];
      await drive.move(p.path, AWAY);
      await drive.move(q.path, p.path);
      await drive.move(AWAY, q.path);
      await acl.attempt([{ kind: "shared" }]);
      await acl.attempt([{ kind: "shared" }]);
      const [P, Q] = [
        { id: p.id, name: "P" },
        { id: q.id, name: "Q" },
      ];
      const lines = [
        {
          project: P,
          expectedPath: p.path,
          there: { kind: "dir", id: qId, owner: Q },
          folder: { id: pId, path: q.path },
          msg: expect.stringContaining(STUCK),
        },
        {
          project: Q,
          expectedPath: q.path,
          there: { kind: "dir", id: pId, owner: P },
          folder: { id: qId, path: p.path },
          msg: expect.stringContaining(STUCK),
        },
      ];
      expect(errors(log)).toEqual(lines);
      await restart().syncAll();
      expect(errors(log)).toEqual([...lines, ...lines]);
    });

    test("names Everyone, as the one that is blocked and as the one that is there", async () => {
      const { drive, acl, log, p } = await two();
      const id = (await drive.stat(EVERYONE))?.id;
      const everyone = { id: "everyone", name: "Everyone" };
      await drive.move(p.path, AWAY);
      await drive.move(EVERYONE, p.path);
      await drive.write(`${EVERYONE}/x`, Buffer.from("x"));
      await acl.attempt([{ kind: "shared" }]);
      expect(blockedLines(log)).toMatchObject([
        { project: everyone, expectedPath: EVERYONE, folder: { id, path: p.path } },
        { project: { id: p.id }, there: { id, owner: everyone } },
      ]);
    });
  });

  describe("whether a folder is blocked", () => {
    /** `placed`, with every call of `blockedChanged`: the id, and what `blocked` answers for it by then. */
    async function watched(which: Which) {
      const changes: [string, boolean][] = [];
      let current: AclSync | undefined;
      const s = await placed(which, {
        blockedChanged: (id) => changes.push([id, (current as AclSync).blocked(id)]),
      });
      current = s.acl;
      const { id } = s.who;
      return {
        ...s,
        id,
        changes,
        /** Something else is at its place. */
        block: async () => {
          await s.drive.move(s.path, AWAY);
          await s.drive.write(`${s.path}/other.md`, Buffer.from("other"));
        },
        unblock: () => s.drive.removeFolder(s.path),
        restart: () => {
          current = s.restart();
          return current;
        },
      };
    }

    test.each(both)(
      "%s: it is from the first failure until its list is written, and each change is told once",
      async (which) => {
        const { acl, id, p, changes, block, unblock, run, pass, whole, stored } =
          await watched(which);
        const folderId = await stored();
        expect(acl.blocked(id)).toBe(false);
        await block();
        await run();
        for (let i = 0; i < 10; i++) await pass(MINUTE);
        expect(acl.blocked(id)).toBe(true);
        expect(acl.blocked(which === "Everyone" ? p.id : "everyone")).toBe(false);
        expect(changes).toEqual([[id, true]]);

        await unblock();
        await pass(MINUTE);
        await whole(folderId);
        expect(acl.blocked(id)).toBe(false);
        for (let i = 0; i < 3; i++) await pass(MINUTE);
        expect(changes).toEqual([
          [id, true],
          [id, false],
        ]);
      },
    );

    test.each(both)("%s: boot finds it again", async (which) => {
      const { id, changes, block, run, restart } = await watched(which);
      await block();
      await run();
      const next = restart();
      expect(next.blocked(id)).toBe(false);
      await next.syncAll();
      expect(next.blocked(id)).toBe(true);
      expect(changes).toEqual([
        [id, true],
        [id, true],
      ]);
    });

    test("a write inside `exclusive` finds it, and one that works there ends it", async () => {
      const { acl, a, id, changes, block, unblock } = await watched("a project");
      const removal = () => acl.exclusive((lists) => lists.write(id, { without: [a] }));
      await block();
      await expect(removal()).rejects.toBeInstanceOf(FolderBlockedError);
      expect(acl.blocked(id)).toBe(true);
      await unblock();
      await removal();
      expect(acl.blocked(id)).toBe(false);
      expect(changes).toEqual([
        [id, true],
        [id, false],
      ]);
    });

    test.each([
      ["is refused", refused],
      ["times out", () => new DriveError(504, "timeout", "x")],
      ["loses the connection", () => new DriveError(502, "connection_lost", "x")],
    ])("a list that %s doesn't change it, either way", async (_, error) => {
      const { drive, acl, id, path, changes, block, unblock, run, pass } =
        await watched("a project");
      let down = true;
      failing(drive, path, () => (down ? error() : undefined));
      await run();
      expect(acl.blocked(id)).toBe(false);
      // Also while something else is at its place, as long as the job can't tell that it closed it.
      await block();
      await pass(MINUTE);
      expect(acl.blocked(id)).toBe(false);
      down = false;
      await pass(MINUTE);
      expect(acl.blocked(id)).toBe(true);

      await unblock();
      down = true;
      await pass(MINUTE);
      expect(acl.blocked(id)).toBe(true);
      down = false;
      await pass(MINUTE);
      expect(acl.blocked(id)).toBe(false);
      expect(changes).toHaveLength(2);
    });

    test("nobody waits for the folder to settle while it is, or once it is", async () => {
      const { acl, id, block, unblock, run } = await watched("a project");
      await acl.syncAll();
      const waiting = expect(acl.whenSettled(id)).rejects.toBeInstanceOf(FolderBlockedError);
      for (let i = 0; i < 20; i++) await t.sql`select 1`;
      await block();
      await run();
      await waiting;
      await expect(acl.whenSettled(id)).rejects.toBeInstanceOf(FolderBlockedError);

      await unblock();
      await run();
      const settled = vi.fn();
      const again = acl.whenSettled(id).then(settled);
      for (let i = 0; i < 20; i++) await t.sql`select 1`;
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(MINUTE);
      await again;
    });

    test("a project that a failed `exclusive` takes away again isn't", async () => {
      const { drive, acl, id, changes, block } = await watched("a project");
      await block();
      await expect(
        acl.exclusive(async (lists) => {
          await lists.write(id).catch(async (err) => {
            await t.sql`delete from projects where id = ${id}`;
            throw err;
          });
        }),
      ).rejects.toBeInstanceOf(FolderBlockedError);
      expect(acl.blocked(id)).toBe(false);
      expect(changes).toEqual([
        [id, true],
        [id, false],
      ]);
      expect(await drive.stat(AWAY)).toBeDefined();
    });

    test("a project that is gone isn't, though the drive doesn't answer for a new one with its folder", async () => {
      const { drive, acl, id, p, changes, block, run } = await watched("a project");
      await block();
      await run();
      await t.sql`delete from projects where id = ${id}`;
      const next = randomUUID();
      await t.sql`insert into projects (id, name, name_key, folder) values (${next}, 'N', ${next}, ${p.folder})`;
      drive.stat = async () => {
        throw new DriveError(504, "timeout", "x");
      };
      await acl.attempt([{ kind: "project", projectId: next }]);
      expect(acl.blocked(id)).toBe(false);
      expect(acl.blocked(next)).toBe(false);
      expect(changes).toEqual([
        [id, true],
        [id, false],
      ]);
    });

    test("a listener that throws changes neither the error nor the list", async () => {
      const s = await placed("a project", {
        blockedChanged: () => {
          throw new Error("listener");
        },
      });
      const id = await s.stored();
      await s.drive.move(s.path, AWAY);
      await s.drive.write(`${s.path}/other.md`, Buffer.from("other"));
      const write = () => s.acl.exclusive((lists) => lists.write(s.p.id));
      await expect(write()).rejects.toBeInstanceOf(FolderBlockedError);
      await s.drive.removeFolder(s.path);
      await write();
      await s.whole(id);
    });
  });

  test.each(both)(
    "%s: the drive refuses to move it back: three tries in a job, then its list is emptied where it is, and both are logged",
    async (which) => {
      const { drive, p, path, who, run, whole, stored, log, pass } = await placed(which);
      const id = await stored();
      await drive.move(path, AWAY);
      const move = drive.move;
      let left = 5;
      drive.move = async (from, to) => {
        if (left-- > 0) throw refused();
        return move(from, to);
      };
      listed.splice(0);
      await run();
      expect(left).toBe(2);
      expect(listed.filter((at) => which === "a project" || !at.startsWith(p.path))).toEqual([
        AWAY,
      ]);
      expect(drive.acl(AWAY)).toEqual([]);
      const lines = [
        {
          project: who,
          expectedPath: path,
          folder: { id, path: AWAY },
          msg: expect.stringContaining(CLOSED),
        },
        { msg: "Writing the drive's lists failed" },
      ];
      expect(errors(log)).toMatchObject(lines);
      await pass(1000);
      await whole(id);
      expect(errors(log)).toHaveLength(2);
    },
  );

  test.each([true, false])(
    "the move back gets no answer (carried out: %s): the job ends, and the retry finishes it",
    async (lands) => {
      const { drive, path, run, whole, stored, pass } = await placed("a project");
      const id = await stored();
      await drive.move(path, AWAY);
      const happened = unanswered(drive, "move", () => true, lands);
      await run();
      expect(happened()).toBe(true);
      await pass(1000);
      await whole(id);
    },
  );

  test("something else arrives when it is moved back: that is closed and stays, and the folder isn't logged as put back", async () => {
    const { drive, a, path, run, whole, stored, pass, warnings } = await placed("a project");
    const id = await stored();
    await drive.move(path, AWAY);
    const move = drive.move;
    before(drive, "move", AWAY, async () => {
      await move(AWAY, "/else/again");
      await drive.setAcl("/agents/other", [rw(a)]);
      await drive.write("/agents/other/x", Buffer.from("x"));
      await move("/agents/other", AWAY);
    });
    await run();
    expect(await text(drive, `${path}/x`)).toBe("x");
    expect(drive.acl(path)).toEqual([]);
    expect(warnings()).toEqual([]);
    await drive.removeFolder(path);
    await pass(1000);
    await whole(id);
  });

  test("a removal that fails stays failed: the retry writes the list with the agent", async () => {
    const { drive, acl, pass } = setup();
    const [a, b] = [await agent(), await agent()];
    const p = await project(a, b);
    await acl.attempt([job(p)]);
    await drive.move(p.path, AWAY);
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
    expect(await drive.stat(AWAY)).toBeUndefined();
  });

  test.each([
    ["is refused", refused],
    ["times out", () => new DriveError(504, "timeout", "x")],
    ["loses the connection", () => new DriveError(502, "connection_lost", "x")],
  ])(
    "a folder whose lookup %s isn't taken for gone: nothing is made or written",
    async (_, error) => {
      const { drive, path, run, stored } = await placed("a project");
      const id = await stored();
      await drive.move(path, AWAY);
      await drive.write(`${path}/other.md`, Buffer.from("other"));
      drive.find = async () => {
        throw error();
      };
      listed.splice(0);
      await run();
      expect(listed).toEqual([]);
      expect(await stored()).toBe(id);
      expect(await text(drive, `${path}/other.md`)).toBe("other");
    },
  );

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

  describe("right before its list is written", () => {
    test("a link to another project's folder appears: the write doesn't count, and both get their own list", async () => {
      const { drive, acl, a, b, p, q, log } = await two();
      await assign(p.id, b);
      const swap = async () => {
        await drive.move(p.path, AWAY);
        await drive.link(p.path, q.path);
      };
      before(drive, "setAcl", p.path, swap);
      await expect(
        acl.exclusive(async (lists) => {
          await lists.write(p.id, { without: [b] });
          await unassign(p.id, b);
        }),
      ).rejects.toThrow("another folder");
      expect(await t.sql`select 1 from project_agents where project_id = ${p.id}`).toHaveLength(2);
      expect(log.error).toHaveBeenCalledWith(
        expect.objectContaining({ place: p.path, id: await storedId(q.id) }),
        expect.any(String),
      );
      // At once: no timer has run.
      await acl.attempt([]);
      expect(drive.acl(q.path)).toEqual([rw(b)]);
      expect(drive.acl(AWAY)).toEqual([]);
      await drive.unlink(p.path);
      await acl.attempt([job(p)]);
      expect(drive.acl(p.path)).toEqual([a, b].sort().map((id) => rw(id)));
      expect(drive.acl(q.path)).toEqual([rw(b)]);
    });

    test.each(both)("the folder of %s is there: both end with their own list", async (which) => {
      const { drive, acl, a, p, q, pass } = await two();
      const theirs = which === "Everyone" ? EVERYONE : q.path;
      const list = drive.acl(theirs);
      const move = drive.move;
      before(drive, "setAcl", p.path, async () => {
        await move(p.path, AWAY);
        await move(theirs, p.path);
      });
      await acl.attempt([job(p)]);
      await acl.attempt([]);
      expect(drive.acl(theirs)).toEqual(list);
      await pass(1000);
      expect(drive.acl(p.path)).toEqual([rw(a)]);
      expect(drive.acl(theirs)).toEqual(list);
      expect(await drive.stat(AWAY)).toBeUndefined();
    });

    test.each(both)(
      "it and the folder of %s change places: at once nobody is on either list",
      async (which) => {
        const { drive, acl, p, theirs, swap } = await swappable(which);
        before(drive, "setAcl", p.path, swap);
        await acl.attempt([job(p)]);
        // No timer has run.
        await acl.attempt([]);
        expect([drive.acl(p.path), drive.acl(theirs)]).toEqual([[], []]);
      },
    );

    test.each(both)(
      "it and the folder of %s change places, and Brownie stops right after the write: at the next start nobody is on either list",
      async (which) => {
        const { drive, acl, a, p, theirs, swap, restart } = await swappable(which);
        before(drive, "setAcl", p.path, swap);
        const written = acl.attempt([job(p)]);
        const setAcl = drive.setAcl;
        let next: AclSync | undefined;
        drive.setAcl = async (at, entries) => {
          const out = await setAcl(at, entries);
          next ??= restart();
          return out;
        };
        await written;
        await acl.attempt([]);
        expect(drive.acl(p.path)).toEqual([rw(a)]);
        await next?.syncAll();
        expect([drive.acl(p.path), drive.acl(theirs)]).toEqual([[], []]);
      },
    );

    test("it is there no more: the folder that got the list is closed at once, and so is its own", async () => {
      const { drive, acl, p, path } = await placed("a project");
      before(drive, "setAcl", path, () => drive.move(path, AWAY));
      await expect(acl.exclusive((lists) => lists.write(p.id))).rejects.toThrow("another folder");
      await acl.attempt([]);
      expect(drive.acl(path)).toEqual([]);
      expect(drive.acl(AWAY)).toEqual([]);
    });

    test("a link comes to a gone project's place: what it links to isn't stored", async () => {
      const { drive, acl, b, p, q, pass } = await two();
      await drive.removeFolder(p.path);
      before(drive, "setAcl", p.path, () => drive.link(p.path, q.path));
      await acl.attempt([job(p)]);
      await acl.attempt([]);
      expect(await storedId(p.id)).not.toBe(await storedId(q.id));
      expect(drive.acl(q.path)).toEqual([rw(b)]);
      await drive.unlink(p.path);
      await pass(1000);
      expect((await drive.stat(p.path))?.id).toBe(await storedId(p.id));
    });

    test("another project's empty folder comes to a gone project's place: its id isn't stored, and both end with their own list", async () => {
      const { drive, acl, a, b, p, q, log, pass } = await two();
      const theirs = await storedId(q.id);
      await drive.removeFolder(p.path);
      before(drive, "setAcl", p.path, () => drive.move(q.path, p.path));
      await acl.attempt([job(p)]);
      expect(errors(log)).toContainEqual(expect.objectContaining({ place: p.path, id: theirs }));
      await acl.attempt([]);
      await pass(1000);
      expect((await drive.stat(q.path))?.id).toBe(theirs);
      expect(drive.acl(q.path)).toEqual([rw(b)]);
      expect(await storedId(p.id)).toBe((await drive.stat(p.path))?.id);
      expect(drive.acl(p.path)).toEqual([rw(a)]);
    });
  });

  describe("a write without an answer lands late", () => {
    test.each(both.flatMap((which) => [false, true].map((again) => [which, again] as const)))(
      "on the folder of %s, at each other's place with its own (a restart in between: %s): its list is emptied again",
      async (which, again) => {
        const { drive, acl, a, p, theirs, swap, pass, restart } = await swappable(which);
        const land = drive.hold("setAcl", p.path);
        await timeouts(drive, acl.attempt([job(p)]));
        await swap();
        const now = again ? restart() : acl;
        if (again) await now.syncAll();
        else await now.attempt([{ kind: "shared" }]);
        expect([drive.acl(p.path), drive.acl(theirs)]).toEqual([[], []]);
        land();
        await vi.waitFor(() => expect(drive.acl(p.path)).toEqual([rw(a)]));
        await pass(MINUTE);
        await now.attempt([]);
        expect([drive.acl(p.path), drive.acl(theirs)]).toEqual([[], []]);
      },
    );

    test("on another project's folder, which is back at its own place by the second write: it gets its own list again", async () => {
      const { drive, acl, a, b, p, q, pass } = await two();
      const land = drive.hold("setAcl", p.path);
      await timeouts(drive, acl.attempt([job(p)]));
      await pass(1000);
      await drive.move(p.path, AWAY);
      await drive.move(q.path, p.path);
      land();
      await vi.waitFor(() => expect(drive.acl(p.path)).toEqual([rw(a)]));
      await drive.move(p.path, q.path);
      await drive.move(AWAY, p.path);
      await pass(MINUTE);
      await pass(1000);
      expect(drive.acl(q.path)).toEqual([rw(b)]);
      expect(drive.acl(p.path)).toEqual([rw(a)]);
    });

    test.each(both)(
      "through a link at its place, on the folder of %s: that one gets its own list again within a minute",
      async (which) => {
        const { drive, acl, a, p, theirs, pass } = await swappable(which);
        const list = drive.acl(theirs);
        const land = drive.hold("setAcl", p.path);
        await timeouts(drive, acl.attempt([job(p)]));
        await drive.move(p.path, AWAY);
        await drive.link(p.path, theirs);
        // Long after the link was first seen.
        for (let i = 0; i < 5; i++) await pass(MINUTE);
        land();
        await vi.waitFor(() => expect(drive.acl(theirs)).toEqual([rw(a)]));
        await pass(MINUTE);
        expect(drive.acl(theirs)).toEqual(list);
        expect((await drive.stat(p.path))?.kind).toBe("link");

        acl.stop();
        listed.splice(0);
        await pass(MINUTE);
        expect(listed).toEqual([]);
      },
    );

    test.each([false, true])(
      "through a link that something else has replaced since (another write without an answer in between: %s): the other project gets its own list again within a minute",
      async (again) => {
        const { drive, acl, a, b, p, q, pass } = await two();
        const land = drive.hold("setAcl", p.path);
        await timeouts(drive, acl.attempt([job(p)]));
        await drive.move(p.path, AWAY);
        await drive.link(p.path, q.path);
        for (let i = 0; i < 5; i++) await pass(MINUTE);
        land();
        await vi.waitFor(() => expect(drive.acl(q.path)).toEqual([rw(a)]));
        await drive.unlink(p.path);
        if (again) {
          await drive.move(AWAY, p.path);
          drive.hold("setAcl", p.path);
          await timeouts(drive, acl.attempt([job(p)]));
          expect(drive.acl(q.path)).toEqual([rw(a)]);
          await drive.move(p.path, AWAY);
        }
        await drive.write(`${p.path}/other.md`, Buffer.from("other"));
        await pass(MINUTE);
        expect(drive.acl(q.path)).toEqual([rw(b)]);
      },
    );

    test("while a link is at its place, every list is written at its retries, which come no more often for it", async () => {
      const { drive, acl, p, q, pass } = await two();
      const land = drive.hold("setAcl", p.path);
      await timeouts(drive, acl.attempt([job(p)]));
      land();
      await drive.move(p.path, AWAY);
      await drive.link(p.path, q.path);
      const writes = () => listed.splice(0).filter((at) => at === q.path).length;
      writes();
      const seen: number[] = [];
      for (const s of [1, 1, 1, 2, 2, 4, 4]) {
        await pass(s * 1000);
        seen.push(writes());
      }
      // After 1, 2, 4 and 8 s: at 1, 3, 7 and 15.
      expect(seen).toEqual([1, 0, 1, 0, 1, 0, 1]);
    });

    test("a link at the place of a project whose list is settled: no list but its own is written", async () => {
      const { drive, acl, p, q, pass } = await two();
      await drive.move(p.path, AWAY);
      await drive.link(p.path, q.path);
      await acl.attempt([job(p)]);
      listed.splice(0);
      for (let i = 0; i < 5; i++) await pass(MINUTE);
      expect(listed.filter((at) => at !== AWAY)).toEqual([]);
    });

    test("on a folder of nobody's: that is closed, and a removal fails until the project's own is at its place", async () => {
      const { drive, acl, a, p, path, stored, whole, pass } = await placed("a project");
      const id = await stored();
      const land = drive.hold("setAcl", path);
      await timeouts(drive, acl.attempt([job(p)]));
      await drive.move(path, AWAY);
      land();
      await vi.waitFor(() => expect(drive.acl(path)).toContainEqual(rw(a, 1)));
      await expect(
        acl.exclusive((lists) => lists.write(p.id, { without: [a] })),
      ).rejects.toMatchObject({ place: path, stillHasAccess: false });
      expect(drive.acl(path)).toEqual([]);
      expect(drive.acl(AWAY)).toEqual([]);
      await drive.removeFolder(path);
      await pass(1000);
      await whole(id);
    });

    test("for a project that is gone: nobody stays on the list of what is there", async () => {
      const { drive, acl, a, p, pass } = await placed("a project");
      const land = drive.hold("setAcl", p.path);
      await timeouts(drive, acl.attempt([job(p)]));
      await t.sql`delete from projects where id = ${p.id}`;
      await drive.removeFolder(p.path);
      await pass(1000);
      land();
      await vi.waitFor(() => expect(drive.acl(p.path)).toContainEqual(rw(a, 1)));
      await pass(MINUTE);
      expect(drive.acl(p.path)).toEqual([]);
    });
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
      "something else is there",
      async (d) => {
        await d.write(`${EVERYONE}/other.md`, Buffer.from("other"));
        return () => {};
      },
    ],
    ["something else arrives when it is moved back", async (d) => swapped(d)],
    ["it leaves again before its list is written", async (d) => leaving(d)],
  ])(
    "%s: Brownie starts, nobody is on Everyone's list, every other list is written, and the retry puts it back with the current list",
    async (_, break_) => {
      const { drive, a, id, lists, next, log, pass } = await away();
      const repair = await break_(drive);

      await next.syncAll();

      const [own, inProject, inSkill, inAccount] = lists();
      expect([own, inProject, inAccount]).toEqual([[rw(a, 1)], [rw(a, 1)], [rw(a, 1)]]);
      expect(inSkill).toEqual([{ ...rw(a, 1), write: false }]);
      expect(log.error).toHaveBeenCalled();
      const now = (await drive.find([id as string])).get(id as string)?.path as string;
      expect(now).toMatch(/^\/else\//);
      expect(drive.acl(now)).toEqual([]);

      const created = await agent();
      repair();
      await next.attempt([]);
      if ((await drive.stat(EVERYONE))?.id !== id) await drive.removeFolder(EVERYONE);
      await pass(MINUTE);
      await next.attempt([]);
      expect((await drive.stat(EVERYONE))?.id).toBe(id);
      expect(drive.acl(EVERYONE)).toEqual(expect.arrayContaining([rw(a, 1), rw(created)]));
      expect(drive.acl(EVERYONE)).not.toContainEqual(rw(a, 0));
      expect(await drive.stat(now)).toBeUndefined();
    },
  );

  test("it is gone, and a folder that holds something is at its place: Brownie starts, and the retry makes it", async () => {
    const { drive, a, next, lists, pass } = await away();
    await drive.removeFolder(AWAY);
    await drive.write(`${EVERYONE}/other.md`, Buffer.from("other"));
    await next.syncAll();
    expect(lists()[1]).toEqual([rw(a, 1)]);
    expect(drive.acl(EVERYONE)).toEqual([]);
    await drive.removeFolder(EVERYONE);
    await pass(1000);
    await next.attempt([]);
    expect(drive.acl(EVERYONE)).toContainEqual(rw(a, 1));
  });

  test("the drive refuses to move it back and to empty its list: Brownie starts, that is logged, and the retry empties it", async () => {
    const { drive, a, lists, next, log, pass } = await away();
    noMove(drive, (_, to) => to === EVERYONE);
    let broken = true;
    failing(drive, AWAY, () => (broken ? refused() : undefined));
    await next.syncAll();
    expect(lists()[1]).toEqual([rw(a, 1)]);
    expect(drive.acl(AWAY)).toContainEqual(rw(a, 0));
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ project: { id: "everyone", name: "Everyone" }, path: AWAY }),
      expect.any(String),
    );
    broken = false;
    await pass(1000);
    await next.attempt([]);
    expect(drive.acl(AWAY)).toEqual([]);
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
      "emptying its list where it is times out",
      "timeout",
      async (d) => {
        noMove(d, (_, to) => to === EVERYONE);
        failing(d, AWAY, timeout);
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

describe("the token for an agent's folder", () => {
  const folderOf = (a: string) => agentFolder(testRef(a));

  test("only the work in an agent's folder uses it", async () => {
    const { drive, acl } = setup({
      accountCarriers: async () => [],
      googleCarriers: async () => [],
    });
    const a = await agent();
    await project(a);
    await drive.write(`${claudeConfigFolder(testRef(a))}/CLAUDE.md`, Buffer.from("x"));
    const within = vi.spyOn(drive, "within");
    await acl.attempt([{ kind: "shared" }, { kind: "skills" }, { kind: "accounts" }]);
    expect(within).not.toHaveBeenCalled();
    await acl.attempt([{ kind: "agent", agentId: a }]);
    expect(within.mock.calls).toEqual([[[folderOf(a)]]]);
  });

  test("a refusal is logged and skipped: it isn't tried again, and the other jobs go on", async () => {
    const { drive, acl, log, warnings, pass } = setup();
    const [a, b] = [await agent(), await agent()];
    const p = await project(a);
    await drive.write("/elsewhere/f", Buffer.from("x"));
    await drive.link(folderOf(a), "/elsewhere");
    listed.splice(0);
    await acl.attempt([{ kind: "agent", agentId: a }, { kind: "agent", agentId: b }, job(p)]);
    expect(warnings()).toEqual([
      expect.objectContaining({ agent: a, path: folderOf(a), code: "outside_folder" }),
    ]);
    expect(log.error).not.toHaveBeenCalled();
    expect(drive.acl(folderOf(b))).toEqual([rw(b)]);
    expect(drive.acl(p.path)).toEqual([rw(a)]);
    await pass(MINUTE);
    await pass(MINUTE);
    expect(warnings()).toHaveLength(1);
    expect(listed).not.toContain(folderOf(a));
    expect(listed).not.toContain("/elsewhere");
  });

  test("a call there that gets no answer is tried again until it works", async () => {
    const { drive, acl, warnings, pass } = setup();
    const a = await agent();
    const config = claudeConfigFolder(testRef(a));
    await drive.write(`${config}/CLAUDE.md`, Buffer.from("x"));
    const release = drive.hold("setAcl", `${config}/CLAUDE.md`);
    await timeouts(drive, acl.attempt([{ kind: "agent", agentId: a }]));
    expect(drive.acl(`${config}/CLAUDE.md`)).toBeUndefined();
    expect(warnings()).toEqual([]);
    await pass(1000);
    expect(drive.acl(`${config}/CLAUDE.md`)).toEqual([{ ...rw(a), write: false }]);
    release();
  });

  test.each([
    ["to a shared folder", ""],
    ["to a folder in a shared folder", "/deep"],
  ])(
    "nothing is set on a config folder that is a link %s inside the agent's folder",
    async (_, below) => {
      const { drive, acl } = setup();
      const a = await agent();
      const p = await project(a);
      await acl.syncAll();
      await drive.write(`${p.path}/CLAUDE.md`, Buffer.from("x"));
      await drive.write(`${p.path}/deep/CLAUDE.md`, Buffer.from("x"));
      const inside = `${folderOf(a)}/mine`;
      await drive.move(p.path, inside);
      await drive.link(claudeConfigFolder(testRef(a)), `${inside}${below}`);

      await acl.attempt([{ kind: "agent", agentId: a }]);
      await acl.attempt([]);

      // The folder is put back at its place, with the history and the files' lists it had.
      expect(drive.anchor(p.path)).toBe("on");
      expect(drive.anchor(`${p.path}/deep`)).toBeUndefined();
      for (const file of [`${p.path}/CLAUDE.md`, `${p.path}/deep/CLAUDE.md`])
        expect(drive.acl(file), file).toBeUndefined();
      expect(drive.acl(p.path)).toEqual([rw(a)]);
    },
  );
});

describe("onAccountsSynced", () => {
  const ACCOUNT = "/accounts/chatgpt/acct";
  const withHook = () => {
    const onAccountsSynced = vi.fn();
    const carriers = [{ accountKey: "acct", agents: [] }] as unknown as AccountCarrier[];
    return {
      onAccountsSynced,
      ...setup({ accountCarriers: async () => carriers, onAccountsSynced }),
    };
  };

  test("it is called once the lists are written, whatever ran the job", async () => {
    const { drive, acl, onAccountsSynced } = withHook();
    const seen: unknown[] = [];
    onAccountsSynced.mockImplementation(() => void seen.push(drive.acl(ACCOUNT)));
    await acl.syncAll();
    await acl.syncAccounts();
    await acl.attempt([{ kind: "accounts" }]);
    expect(seen).toEqual([[], [], []]);
  });

  test("it is called after a refused list too, and again by the retry", async () => {
    const { drive, acl, onAccountsSynced, pass } = withHook();
    let error: Error | undefined = refused();
    failing(drive, ACCOUNT, () => error);
    await expect(acl.syncAccounts()).rejects.toMatchObject({ code: "internal" });
    expect(onAccountsSynced).toHaveBeenCalledTimes(1);
    error = undefined;
    await pass(1000);
    expect(onAccountsSynced).toHaveBeenCalledTimes(2);
  });

  test("it isn't called when the drive doesn't answer: the retry calls it", async () => {
    const { drive, acl, onAccountsSynced, pass } = withHook();
    let error: Error | undefined = new DriveError(504, "timeout", "x");
    failing(drive, ACCOUNT, () => error);
    await acl.attempt([{ kind: "accounts" }]);
    expect(onAccountsSynced).not.toHaveBeenCalled();
    error = undefined;
    await pass(1000);
    expect(onAccountsSynced).toHaveBeenCalledTimes(1);
  });
});

test("a read's drive writes a file as executable", async () => {
  const drive = createFakeDrive();
  const { drive: reading } = answeredReads(drive);
  await reading.write("/library/s/run.sh", Buffer.from("x"), { executable: true });
  await reading.copy("/library/s/run.sh", "/library/s/copy.sh", { executable: true });
  for (const name of ["run.sh", "copy.sh"])
    expect((await drive.stat(`/library/s/${name}`))?.executable, name).toBe(true);
});

test("a read's drive gives a client for given folders", async () => {
  const drive = createFakeDrive();
  const { drive: reading } = answeredReads(drive);
  const own = reading.within(["/agents/a"]);
  await own.write("/agents/a/f", Buffer.from("x"));
  expect(await text(drive, "/agents/a/f")).toBe("x");
  await expect(own.write("/agents/b/f", Buffer.from("x"))).rejects.toMatchObject({
    code: "outside_folder",
  });
});

describe("files in a shared folder", () => {
  /** As a restore does it, not through this writer: `filled` is for the lists that the writer writes. */
  async function giveOwnList(drive: Fake, file: string) {
    await drive.setAcl(file, [rw("someone")]);
    filled.splice(filled.lastIndexOf(file), 1);
  }

  /** A project with a file that has a list of its own, as a restore can leave it. */
  async function withOwnList(drive: Fake, acl: AclSync) {
    const p = await project(await agent());
    await acl.attempt([job(p)]);
    const file = `${p.path}/sub/f.md`;
    await drive.write(file, Buffer.from("f"));
    await giveOwnList(drive, file);
    return { p, file };
  }

  test.each([
    ["a project", false],
    ["an archived project", true],
  ])("of %s lose a list of their own at boot, and the folders keep theirs", async (_, archived) => {
    const { drive, acl, restart } = setup();
    const { p, file } = await withOwnList(drive, acl);
    if (archived) await t.sql`update projects set archived_at = now() where id = ${p.id}`;
    await restart().syncAll();
    expect(drive.acl(file)).toBeUndefined();
    expect(drive.acl(p.path)).toHaveLength(archived ? 0 : 1);
    expect(drive.acl(guardOf(p.path))).toEqual([]);
    expect(await text(drive, file)).toBe("f");
  });

  test("lose it with the folder's next list", async () => {
    const { drive, acl } = setup();
    const p = await project(await agent());
    await acl.attempt([job(p)]);
    const file = `${p.path}/f.md`;
    await drive.write(file, Buffer.from("f"));
    await giveOwnList(drive, file);
    await acl.attempt([job(p)]);
    expect(drive.acl(file)).toBeUndefined();
  });

  /** The drive refuses to remove `file`'s list until the answer is called. */
  function keepsItsList(drive: Fake, file: string) {
    const real = drive.removeAcl;
    let refuse = true;
    drive.removeAcl = async (path) => {
      if (refuse && path === file) throw refused();
      return real(path);
    };
    return () => {
      refuse = false;
    };
  }

  test("that lost it are not tried again by every later run", async () => {
    const { drive, acl } = setup();
    const { p } = await withOwnList(drive, acl);
    await acl.attempt([job(p)]);
    // The removal has a row of its own, so one more run looks at the file.
    await acl.attempt([job(p)]);
    const removeAcl = vi.spyOn(drive, "removeAcl");
    await acl.attempt([job(p)]);
    expect(removeAcl).not.toHaveBeenCalled();
  });

  test("lose it when the log shows their row after a later one was read", async () => {
    const { drive, acl } = setup();
    const { p, file } = await withOwnList(drive, acl);
    await drive.setAcl(guardOf(p.path), []);
    const id = (await drive.stat(file))?.id;
    const real = drive.changes;
    drive.changes = async (path, o) => {
      const page = await real(path, o);
      return { ...page, changes: page.changes.filter((c) => c.fileId !== id) };
    };
    await acl.attempt([job(p)]);
    expect(drive.acl(file)).toBeDefined();
    drive.changes = real;
    await acl.attempt([job(p)]);
    expect(drive.acl(file)).toBeUndefined();
  });

  test("that can't lose it leaves the project settled", async () => {
    const { drive, acl, restart } = setup();
    const { p, file } = await withOwnList(drive, acl);
    keepsItsList(drive, file);
    const next = restart();
    await next.syncAll();
    await vi.advanceTimersByTimeAsync(MINUTE);
    let settled = false;
    void next.whenSettled(p.id).then(() => {
      settled = true;
    });
    // The minute queued a second write of every list boot wrote, one for each agent that earlier
    // tests left among them. That can take longer than `waitFor` allows, so it is awaited first.
    await next.attempt([]);
    await vi.waitFor(() => expect(settled).toBe(true));
    expect(drive.acl(file)).toBeDefined();
  });

  test("are still found after a failed try and many later changes of lists", async () => {
    const { drive, acl } = setup();
    const { p, file } = await withOwnList(drive, acl);
    const allow = keepsItsList(drive, file);
    for (let i = 0; i < 1100; i++) await drive.setAcl(guardOf(p.path), []);
    await acl.attempt([job(p)]);
    allow();
    await acl.attempt([job(p)]);
    expect(drive.acl(file)).toBeUndefined();
  });

  test("lose it also once they are in another shared folder", async () => {
    const { drive, acl } = setup();
    const [from, to] = [await project(await agent()), await project(await agent())];
    await acl.attempt([job(from), job(to)]);
    await drive.write(`${from.path}/f.md`, Buffer.from("f"));
    await giveOwnList(drive, `${from.path}/f.md`);
    await drive.move(`${from.path}/f.md`, `${to.path}/f.md`);
    await acl.attempt([job(from)]);
    expect(drive.acl(`${to.path}/f.md`)).toBeUndefined();
  });

  test("that can't lose it don't stop boot or the folder's list, and are tried again", async () => {
    const { drive, acl, restart } = setup();
    const { p, file } = await withOwnList(drive, acl);
    const allow = keepsItsList(drive, file);
    const next = restart();
    await next.syncAll();
    expect(drive.acl(p.path)).toHaveLength(1);
    expect(next.blocked(p.id)).toBe(false);
    expect(drive.acl(file)).toBeDefined();
    allow();
    await vi.advanceTimersByTimeAsync(MINUTE);
    await next.attempt([]);
    expect(drive.acl(file)).toBeUndefined();
  });
});
