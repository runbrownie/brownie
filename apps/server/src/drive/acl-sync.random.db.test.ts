import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { insertAgent } from "../agents/testing/rows.ts";
import { createTestDb } from "../test/helpers.ts";
import { testRef } from "../test/principals.ts";
import { AclSync, type SyncJob, syncAfterOrgChange } from "./acl-sync.ts";
import { type AclEntry, type DriveClient, DriveError } from "./client.ts";
import { ADMIN_ONLY_ROOTS, agentFolder, EVERYONE, SHARED } from "./layout.ts";
import { createFakeDrive } from "./testing/fake-drive.ts";
import { subjectOf } from "./tokens.ts";

// Random sequences of changes, the same ones at every run: each seed fixes every choice, the ids included.
const ids = vi.hoisted(() => ({ fixed: false, next: 0 }));
vi.mock("node:crypto", async (original) => {
  const real = await original<typeof import("node:crypto")>();
  const randomUUID = () =>
    ids.fixed
      ? (`00000000-0000-4000-8000-${String(++ids.next).padStart(12, "0")}` as const)
      : real.randomUUID();
  return { ...real, default: { ...real, randomUUID }, randomUUID };
});

const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
const STEPS = 30;
const MINUTE = 60_000;
/** The removals that worked, in all seeds. */
let removals = 0;

let t: Awaited<ReturnType<typeof createTestDb>>;
beforeAll(async () => {
  t = await createTestDb();
});
beforeEach(() => {
  ids.fixed = true;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  ids.fixed = false;
  vi.useRealTimers();
});
afterAll(() => t.close());

/** mulberry32. */
function random(seed: number) {
  let a = seed;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 2 ** 32;
  };
  return {
    chance: (p: number) => next() < p,
    below: (n: number) => Math.floor(next() * n),
    pick: <T>(list: readonly T[]) => list[Math.floor(next() * list.length)] as T,
  };
}

type Project = { id: string; place: string };

const CALLS = ["stat", "list", "find", "setAcl", "setAnchor", "move", "removeFolder"] as const;
const CHANGING: readonly string[] = ["setAcl", "setAnchor", "move", "removeFolder"];

async function run(seed: number) {
  const r = random(seed);
  ids.next = seed * 1_000_000;
  // Earlier seeds leave no project and no agent that any list is about.
  await t.sql`delete from project_agents`;
  await t.sql`delete from projects`;
  await t.sql`update team_settings set everyone_folder_id = null`;
  await t.sql`update agents set archived_at = now(), workspace_deleted_at = now()`;

  const agents: string[] = [];
  const addAgent = async () => {
    const id = `10000000-0000-4000-8000-${String(seed * 1000 + agents.length).padStart(12, "0")}`;
    await insertAgent(t.sql, { id, handle: `r-${seed}-${agents.length}` });
    agents.push(id);
    return id;
  };
  for (let i = 0; i < 4; i++) await addAgent();
  const projects: Project[] = [];
  for (let i = 0; i < 3; i++) {
    const id = `20000000-0000-4000-8000-${String(seed * 1000 + i).padStart(12, "0")}`;
    const folder = `s${seed}p${i}`;
    await t.sql`insert into projects (id, name, name_key, folder) values (${id}, 'P', ${id}, ${folder})`;
    for (const a of agents)
      if (r.chance(0.6))
        await t.sql`insert into project_agents (project_id, agent_id) values (${id}, ${a})`;
    projects.push({ id, place: `${SHARED}/${folder}` });
  }
  const places = [EVERYONE, ...projects.map((p) => p.place)];

  const drive = createFakeDrive();
  const raw = { ...drive };
  /** Every path that a list was written at. */
  const listed = new Set<string>();
  /** By path, the ids of the folders that a list with somebody on it reached there. */
  const reached = new Map<string, Set<string>>();
  /** Calls that got no answer and that the drive has yet to carry out. */
  const late: (() => Promise<unknown>)[] = [];
  const uploaded: string[] = [];
  let troubled = false;
  /** Every list write gets no answer, and is carried out later. */
  let unanswered = false;

  const land = async (all = false) => {
    while (late.length > 0 && (all || r.chance(0.5)))
      await late.splice(r.below(late.length), 1)[0]?.();
  };
  /** The ids of the projects' folders and Everyone's. */
  const sharedIds = async () => {
    const rows = await t.sql`select folder_id as id from projects
      union select everyone_folder_id from team_settings`;
    return rows.flatMap((x) => (x.id ? [x.id as string] : [])).sort();
  };
  /** Moves one of the shared folders elsewhere, or puts a file at one of their places. */
  const disturb = async () => {
    if (r.chance(0.3)) {
      const content = `file ${uploaded.length} of seed ${seed}`;
      const place = r.pick(places);
      const at = r.chance(0.8) ? `${place}/f${uploaded.length}` : place;
      if (at === place && (await raw.stat(place))) return;
      // A file at the place takes nothing below it.
      if (at !== place && (await raw.stat(place))?.kind === "file") return;
      await raw.write(at, Buffer.from(content));
      uploaded.push(content);
      return;
    }
    const known = await sharedIds();
    if (known.length === 0) return;
    const id = r.pick(known);
    const from = (await raw.find([id])).get(id)?.path;
    const n = ids.next++;
    const to = r.pick([
      r.pick(places),
      `${SHARED}/moved${n}`,
      `${SHARED}/.moved${n}`,
      `/else/moved${n}`,
    ]);
    if (from && from !== to && !(await raw.stat(to))) await raw.move(from, to);
  };

  for (const method of CALLS) {
    const real = raw[method] as (...a: unknown[]) => Promise<unknown>;
    drive[method] = (async (...args: unknown[]) => {
      const call = async () => {
        if (method !== "setAcl") return real(...args);
        const [at, entries] = args as [string, AclEntry[]];
        listed.add(at);
        const out = await raw.setAcl(at, entries);
        if (entries.length > 0) reached.set(at, (reached.get(at) ?? new Set()).add(out.id));
        return out;
      };
      if (unanswered && method === "setAcl") {
        late.push(() => call().catch(() => {}));
        throw new DriveError(504, "timeout", "x");
      }
      if (!troubled) return call();
      await land();
      if (r.chance(0.12)) await disturb();
      const fate = r.below(100);
      if (fate < 4) throw new DriveError(500, "internal", "no");
      if (fate < 8) {
        // No answer: the drive carries it out now, later or never.
        if (CHANGING.includes(method)) {
          if (r.chance(0.3)) await call().catch(() => {});
          else if (r.chance(0.7)) late.push(() => call().catch(() => {}));
        }
        throw new DriveError(504, "timeout", "x");
      }
      return call();
    }) as never;
  }

  const log = { warn: () => {}, error: () => {} };
  const start = () => new AclSync({ db: t.db, drive: drive as DriveClient, log });
  let acl = start();
  /** The timers' next `ms`, then everything they put in the queue. A late call lands within that minute. */
  const pass = async (ms: number) => {
    await land(true);
    await vi.advanceTimersByTimeAsync(ms);
    await acl.attempt([]);
  };
  const projectJob = (p: Project): SyncJob => ({ kind: "project", projectId: p.id });

  /** After a removal that worked, the agent is on no list of the project's: not its folder's, nor one that reached another. */
  const remove = async (p: Project, a: string) => {
    // A write from before the removal may put the agent back for a minute.
    await land(true);
    const worked = await acl
      .exclusive(async (lists) => {
        await lists.write(p.id, { without: [a] });
        await t.sql`delete from project_agents where project_id = ${p.id} and agent_id = ${a}`;
      })
      .then(
        () => true,
        () => false,
      );
    if (!worked) return;
    removals++;
    const [row] = await t.sql`select folder_id as id from projects where id = ${p.id}`;
    const others = new Set((await sharedIds()).filter((id) => id !== row?.id));
    const mine = [...(reached.get(p.place) ?? []), row?.id as string].filter((x) => !others.has(x));
    const on = [...(await raw.find(mine)).values()].filter((e) =>
      drive.acl(e.path)?.some((x) => x.principal.startsWith(`user:${a}.`)),
    );
    expect(
      on.map((e) => e.path),
      `seed ${seed}: still on a list after a removal`,
    ).toEqual([]);
  };

  await acl.syncAll();
  troubled = true;
  for (let step = 0; step < STEPS; step++) {
    const p = r.pick(projects);
    const a = r.pick(agents);
    switch (r.below(11)) {
      case 0:
        await t.sql`delete from project_agents where project_id = ${p.id} and agent_id = ${a}`;
        await acl.attempt([projectJob(p)]);
        break;
      case 1:
        await t.sql`insert into project_agents (project_id, agent_id) values (${p.id}, ${a})
          on conflict do nothing`;
        await acl.attempt([projectJob(p)]);
        break;
      case 2:
        await t.sql`update agents set archived_at = now() where id = ${a}`;
        await syncAfterOrgChange(acl, a, { team: true });
        break;
      case 3:
        await syncAfterOrgChange(acl, await addAgent(), { team: true });
        break;
      case 4:
        await t.sql`update projects set archived_at = case when archived_at is null then now() end
          where id = ${p.id}`;
        await acl.attempt([projectJob(p)]);
        break;
      case 5:
        acl.stop();
        acl = start();
        // A boot that the drive makes fail is run again by the next start.
        await acl.syncAll().catch(() => {});
        break;
      case 6:
        await pass(r.pick([1000, 5000, MINUTE]));
        break;
      case 7:
      case 8:
        await remove(p, a);
        break;
      default:
        await disturb();
        await acl.attempt([{ kind: "shared" }]);
    }
  }

  troubled = false;
  // Lists that got no answer, then an agent leaves, and those writes land after the newer ones.
  await land(true);
  await acl.attempt([{ kind: "shared" }]);
  unanswered = true;
  for (const job of [{ kind: "shared" } as const, ...projects.map(projectJob)])
    await acl.attempt([job]);
  unanswered = false;
  const [leaving] = await t.sql`select agent_id as id from project_agents p
    join agents a on a.id = p.agent_id where a.archived_at is null order by 1 limit 1`;
  if (leaving) await t.sql`update agents set archived_at = now() where id = ${leaving.id}`;
  await acl.attempt([{ kind: "shared" }]);
  // From here on only time passes.
  for (let i = 0; i < 8; i++) await pass(MINUTE);
  acl.stop();

  // A project's and Everyone's lists are only ever written directly in /shared.
  const own = new Set<string>([...ADMIN_ONLY_ROOTS, ...agents.map((a) => agentFolder(testRef(a)))]);
  expect(
    [...listed].filter((at) => !own.has(at) && !/^\/shared\/[^/]+$/.test(at)),
    `seed ${seed}: lists written outside /shared`,
  ).toEqual([]);

  // Every list is what the database says.
  const live = (
    await t.sql`select id, drive_generation as g from agents
      where archived_at is null and terminated_at is null`
  ).map((x) => ({ id: x.id as string, principal: `user:${subjectOf(x.id, x.g)}` }));
  const sorted = (list: AclEntry[] | undefined) =>
    list?.map((e) => e.principal).sort() ?? "no list";
  expect(sorted(drive.acl(EVERYONE)), `seed ${seed}: Everyone`).toEqual(
    live.map((x) => x.principal).sort(),
  );
  for (const p of projects) {
    const assigned = await t.sql`select a.agent_id as id from project_agents a
      join projects p on p.id = a.project_id where p.id = ${p.id} and p.archived_at is null`;
    expect(sorted(drive.acl(p.place)), `seed ${seed}: ${p.place}`).toEqual(
      live
        .filter((x) => assigned.some((y) => y.id === x.id))
        .map((x) => x.principal)
        .sort(),
    );
    const [row] = await t.sql`select folder_id from projects where id = ${p.id}`;
    expect((await raw.stat(p.place))?.id, `seed ${seed}: ${p.place}`).toBe(row?.folder_id);
  }
  // Nobody is on any other list: not on a folder of no project, wherever it is.
  const elsewhere = [...drive.acls()].filter(
    ([at, list]) => list.length > 0 && !places.includes(at) && !own.has(at),
  );
  expect(elsewhere, `seed ${seed}: other lists`).toEqual([]);

  const kept = new Set([...drive.files().values()].map(String));
  expect(
    uploaded.filter((c) => !kept.has(c)),
    `seed ${seed}: lost files`,
  ).toEqual([]);
}

test.each(SEEDS)("after random changes, seed %i: the lists are right and no file is lost", run);

test("the sequences have removals that worked", () => {
  expect(removals).toBeGreaterThan(0);
});
