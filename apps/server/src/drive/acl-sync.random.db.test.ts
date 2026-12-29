import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { insertAgent } from "../agents/testing/rows.ts";
import { createTestDb } from "../test/helpers.ts";
import { testRef } from "../test/principals.ts";
import { AclSync, orgChangeJobs, type SyncJob } from "./acl-sync.ts";
import { type AclEntry, type DriveClient, DriveError } from "./client.ts";
import { ADMIN_ONLY_ROOTS, agentFolder, EVERYONE, guardOf, SHARED } from "./layout.ts";
import { createFakeDrive } from "./testing/fake-drive.ts";
import { subjectOf } from "./tokens.ts";

// Random sequences of changes. Each seed fixes every choice, the ids included, but not when the database answers, so one
// seed can still give more than one sequence.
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
/** In all seeds: the removals that worked and that failed, and the folders that were still blocked at the end. */
let removals = 0;
let failed = 0;
let blocked = 0;
/** Of those, the ones with another project's or Everyone's folder at their place. */
let misplaced = 0;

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

/**
 * `harsh`: changes come far more often. `settled`: after every step the late writes land and time passes, and then no
 * project's folder has another project's agents. Without it, writes are still on their way from one step to the next.
 * After every list with agents on a shared folder, that folder's guard is closed.
 * `others`: folders that are nobody's leave the places too.
 */
async function run(
  seed: number,
  o: { harsh?: boolean; settled?: boolean; others?: boolean; steps?: number } = {},
) {
  const { harsh = false, settled = false, others = false, steps = STEPS } = o;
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
  /** Every path that a list with somebody on it was written at. */
  const listed = new Set<string>();
  /** The shared folders that had agents and no closed guard. */
  const unguarded: string[] = [];
  /** The shared folders that had agents after a change while `/shared` had no empty list of its own. */
  const open = new Set<string>();
  /** By id, the folders of nobody's that a list with somebody on it reached. A project's own folder is never among them. */
  const strays = new Set<string>();
  /** Calls that got no answer and that the drive has yet to carry out. */
  const late: (() => Promise<unknown>)[] = [];
  let uploaded: string[] = [];
  /** By project, the agents that ever had it. */
  const had = new Map(projects.map((p) => [p.id, new Set<string>()]));
  /** Changes come between Brownie's calls, and calls fail. */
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
  /** Its files are gone with it. */
  const removeFolder = async (at: string) => {
    const contents = () => new Set([...drive.files().values()].map(String));
    const before = contents();
    await raw.removeFolder(at);
    const after = contents();
    uploaded = uploaded.filter((c) => after.has(c) || !before.has(c));
  };
  /** Two shared folders change places. */
  const swap = async () => {
    const one = r.pick(places);
    const other = r.pick(places.filter((at) => at !== one));
    for (const at of [one, other]) if ((await raw.stat(at))?.kind !== "dir") return;
    const between = `/else/moved${ids.next++}`;
    await raw.move(one, between);
    await raw.move(other, one);
    await raw.move(between, other);
  };
  /** Moves, swaps or removes shared folders, or puts a file or a link at one of their places. */
  const disturb = async () => {
    if (r.chance(harsh ? 0.15 : 0.3)) {
      const content = `file ${uploaded.length} of seed ${seed}`;
      const place = r.pick(places);
      const at = r.chance(0.8) ? `${place}/f${uploaded.length}` : place;
      if (at === place && (await raw.stat(place))) return;
      // A file or a link at the place takes nothing below it.
      if (at !== place && ((await raw.stat(place))?.kind ?? "dir") !== "dir") return;
      await raw.write(at, Buffer.from(content));
      uploaded.push(content);
      return;
    }
    if (r.chance(0.1)) {
      const place = r.pick(places);
      const target = r.pick(places);
      const there = await raw.stat(place);
      if (there?.kind === "link") await raw.unlink(place);
      else if (!there && place !== target && (await raw.stat(target))?.kind === "dir")
        await raw.link(place, target);
      return;
    }
    if (others && r.chance(0.25)) {
      const place = r.pick(places);
      const there = await raw.stat(place);
      if (there?.kind !== "dir" || (there.id !== null && (await sharedIds()).includes(there.id)))
        return;
      await raw.move(place, `/else/other${ids.next++}`);
      return;
    }
    if (r.chance(0.15)) return swap();
    const at = await raw.find(await sharedIds());
    if (at.size === 0) return;
    const id = r.pick([...at.keys()].sort());
    const from = at.get(id)?.path;
    if (from && r.chance(0.1)) {
      await removeFolder(from);
      return;
    }
    const n = ids.next++;
    const to = r.pick([r.pick(places), `${SHARED}/moved${n}`, `/else/moved${n}`]);
    if (from && from !== to && !(await raw.stat(to))) await raw.move(from, to);
  };

  for (const method of CALLS) {
    const real = raw[method] as (...a: unknown[]) => Promise<unknown>;
    drive[method] = (async (...args: unknown[]) => {
      const call = async () => {
        const out = await change();
        if (CHANGING.includes(method) && drive.acl(SHARED)?.length !== 0)
          for (const [path, list] of drive.acls())
            if (path.startsWith(`${SHARED}/`) && list.length > 0) open.add(path);
        return out;
      };
      const change = async () => {
        if (method !== "setAcl") return real(...args);
        const [at, entries] = args as [string, AclEntry[]];
        if (entries.length > 0) listed.add(at);
        const out = await raw.setAcl(at, entries);
        const shared = (await sharedIds()).includes(out.id);
        if (shared) strays.delete(out.id);
        else if (entries.length > 0) strays.add(out.id);
        const on = entries.length > 0 && shared;
        const to = on && (await raw.find([out.id])).get(out.id)?.path;
        if (to) unguarded.push(...(drive.acl(guardOf(to))?.length === 0 ? [] : [to]));
        return out;
      };
      if (unanswered && method === "setAcl") {
        late.push(() => call().catch(() => {}));
        throw new DriveError(504, "timeout", "x");
      }
      if (!troubled) return call();
      await land();
      if (r.chance(harsh ? 0.35 : 0.12)) await disturb();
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
  /** Whether the last start went on after its boot. */
  let booted = true;
  const restart = async () => {
    acl.stop();
    acl = start();
    booted = await acl.syncAll().then(
      () => true,
      () => false,
    );
  };
  /** The timers' next `ms`, then everything they put in the queue. A late call lands within that minute. */
  const pass = async (ms: number) => {
    await land(true);
    await vi.advanceTimersByTimeAsync(ms);
    await acl.attempt([]);
  };
  const projectJob = (p: Project): SyncJob => ({ kind: "project", projectId: p.id });

  /** After a removal that worked, the project's folder is at its place and the agent isn't on its list. */
  const remove = async (p: Project, a: string) => {
    // A write from before the removal may put the agent back for a minute.
    await land(true);
    let after: Record<string, unknown> | undefined;
    const worked = await acl
      .exclusive(async (lists) => {
        await lists.write(p.id, { without: [a] });
        const [row] = await t.sql`select folder_id as id from projects where id = ${p.id}`;
        const at = (await raw.find([row?.id])).get(row?.id)?.path;
        after = { on: at && drive.acl(at)?.some((x) => x.principal.startsWith(`user:${a}.`)) };
        await t.sql`delete from project_agents where project_id = ${p.id} and agent_id = ${a}`;
      })
      .then(
        () => true,
        () => false,
      );
    if (!worked) {
      failed++;
      return;
    }
    removals++;
    expect(after, `seed ${seed}: still on the list after a removal`).toEqual({ on: false });
  };
  const assigned = async (p: Project) => {
    const rows = await t.sql`select agent_id as id from project_agents where project_id = ${p.id}`;
    for (const x of rows) had.get(p.id)?.add(x.id);
  };
  /** Nobody is on a shared folder that isn't at its place. Only once a job has run since it left. */
  const closed = async () => {
    for (const [id, e] of await raw.find(await sharedIds())) {
      const [row] = await t.sql`select folder from projects where folder_id = ${id}`;
      if (e.path !== (row ? `${SHARED}/${row.folder}` : EVERYONE))
        expect(drive.acl(e.path) ?? [], `seed ${seed}: on the folder at ${e.path}`).toEqual([]);
    }
  };
  /** No agent is on the folder of a project that it never had, wherever that folder is. */
  const separate = async (when: string) => {
    for (const p of projects) {
      const [row] = await t.sql`select folder_id as id from projects where id = ${p.id}`;
      const at = (await raw.find([row?.id])).get(row?.id)?.path;
      const strangers = (at ? (drive.acl(at) ?? []) : []).filter(
        (e) => !had.get(p.id)?.has(e.principal.slice("user:".length).split(".")[0] as string),
      );
      expect(strangers, `seed ${seed}: on the folder of ${p.place} ${when}`).toEqual([]);
    }
  };

  for (const p of projects) await assigned(p);
  await acl.syncAll();
  troubled = true;
  for (let step = 0; step < steps; step++) {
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
        await assigned(p);
        await acl.attempt([projectJob(p)]);
        break;
      case 2:
        await t.sql`update agents set archived_at = now() where id = ${a}`;
        await acl.attempt(orgChangeJobs(a, { shared: true }));
        break;
      case 3:
        await acl.attempt(orgChangeJobs(await addAgent(), { shared: true }));
        break;
      case 4:
        await t.sql`update projects set archived_at = case when archived_at is null then now() end
          where id = ${p.id}`;
        await acl.attempt([projectJob(p)]);
        break;
      case 5:
        await restart();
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
    if (!settled) continue;
    troubled = false;
    if (!booted) await restart();
    for (let i = 0; i < 4; i++) await pass(MINUTE);
    await separate(`after step ${step}`);
    troubled = true;
  }

  troubled = false;
  // Lists that got no answer, then an agent leaves, and those writes land after the newer ones.
  await land(true);
  // Brownie doesn't run without a boot that worked.
  if (!booted) await restart();
  expect(booted, `seed ${seed}: the boot`).toBe(true);
  await acl.attempt([{ kind: "shared" }]);
  await acl.attempt([]);
  unanswered = true;
  for (const job of [{ kind: "shared" } as const, ...projects.map(projectJob)])
    await acl.attempt([job]);
  unanswered = false;
  const [leaving] = await t.sql`select agent_id as id from project_agents p
    join agents a on a.id = p.agent_id where a.archived_at is null order by 1 limit 1`;
  if (leaving) await t.sql`update agents set archived_at = now() where id = ${leaving.id}`;
  await acl.attempt([{ kind: "shared" }]);
  if (r.chance(0.5)) await swap();
  // From here on only time passes.
  for (let i = 0; i < 8; i++) await pass(MINUTE);
  await separate("at the end");
  await closed();
  // What the last job queued runs first, so nothing is written while a person is at it.
  for (let i = 0; i < 3; i++) await acl.attempt([]);
  // Then a person takes away what is at the place of each folder that is still blocked.
  for (const place of places) {
    const there = await raw.stat(place);
    const [row] =
      place === EVERYONE
        ? await t.sql`select everyone_folder_id as id from team_settings`
        : await t.sql`select folder_id as id from projects where folder = ${place.slice(SHARED.length + 1)}`;
    if (!there || there.id === row?.id) continue;
    blocked++;
    if (there.id !== null && (await sharedIds()).includes(there.id)) misplaced++;
    if (there.kind !== "link")
      expect(drive.acl(place), `seed ${seed}: what is at ${place}`).toEqual([]);
    if (there.kind === "link") await raw.unlink(place);
    else await raw.move(place, `/else/moved${ids.next++}`);
  }
  for (let i = 0; i < 3; i++) await pass(MINUTE);
  acl.stop();

  expect(unguarded, `seed ${seed}: no guard`).toEqual([]);
  expect([...open], `seed ${seed}: agents in /shared before its own list`).toEqual([]);
  // Outside /shared, a project's and Everyone's folders only ever get an empty list.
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
    const on = await t.sql`select a.agent_id as id from project_agents a
      join projects p on p.id = a.project_id where p.id = ${p.id} and p.archived_at is null`;
    expect(sorted(drive.acl(p.place)), `seed ${seed}: ${p.place}`).toEqual(
      live
        .filter((x) => on.some((y) => y.id === x.id))
        .map((x) => x.principal)
        .sort(),
    );
    const [row] = await t.sql`select folder_id from projects where id = ${p.id}`;
    expect((await raw.stat(p.place))?.id, `seed ${seed}: ${p.place}`).toBe(row?.folder_id);
  }
  // Nobody is on any other list, except on a stray folder's.
  const elsewhere: string[] = [];
  for (const [at, list] of drive.acls()) {
    if (list.length === 0 || places.includes(at) || own.has(at)) continue;
    const id = (await raw.stat(at))?.id;
    if (!id || !strays.has(id) || (await sharedIds()).includes(id)) elsewhere.push(at);
  }
  expect(elsewhere, `seed ${seed}: other lists`).toEqual([]);

  const kept = new Set([...drive.files().values()].map(String));
  expect(
    uploaded.filter((c) => !kept.has(c)),
    `seed ${seed}: lost files`,
  ).toEqual([]);
}

const KINDS = [
  ["random changes", 0, {}],
  ["far more random changes", 100, { harsh: true }],
  ["random changes, settled after each", 200, { settled: true }],
  ["far more random changes, settled after each", 300, { harsh: true, settled: true }],
] as const;
for (const [what, from, o] of KINDS)
  test.each(SEEDS)(`after ${what}, seed %i: the lists are right and no file is lost`, (seed) =>
    run(from + seed, o),
  );
// Up to the step where each once left another project's agent on a project's folder.
test.each([
  [30121, 14],
  [30145, 3],
])(
  "after far more random changes, folders of nobody's moved too, seed %i, %i steps: the same",
  (seed, steps) => run(seed, { harsh: true, settled: true, others: true, steps }),
);

test("the sequences have removals that worked and that failed, and folders that were blocked", () => {
  expect(removals).toBeGreaterThan(0);
  expect(failed).toBeGreaterThan(0);
  expect(blocked).toBeGreaterThan(0);
  expect(misplaced).toBeGreaterThan(0);
});
