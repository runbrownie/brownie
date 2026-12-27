import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { FakeDriver } from "../agents/testing/fake-driver.ts";
import { insertAgent } from "../agents/testing/rows.ts";
import { createAgyAdapter } from "../harnesses/antigravity/adapter.ts";
import { createClaudeAdapter } from "../harnesses/claude/index.ts";
import { createCodexAdapter } from "../harnesses/codex/adapter.ts";
import { createHarnessRegistry } from "../harnesses/registry.ts";
import { createTestDb } from "../test/helpers.ts";
import { seedTestUser, testRef } from "../test/principals.ts";
import { AclSync, orgChangeJobs } from "./acl-sync.ts";
import type { AclEntry } from "./client.ts";
import {
  accountFolder,
  agentFolder,
  agyAccountFolder,
  agyHomeFolder,
  claudeConfigFolder,
  EVERYONE,
  projectFolder,
} from "./layout.ts";
import { DrivePrepare } from "./prepare.ts";
import { createFakeDrive } from "./testing/fake-drive.ts";
import { input } from "./testing/prepare-input.ts";
import { subjectOf } from "./tokens.ts";

let t: Awaited<ReturnType<typeof createTestDb>>;
const syncs: AclSync[] = [];

beforeAll(async () => {
  t = await createTestDb();
});
beforeEach(async () => {
  // Each test has its own drive, so no other test's projects, agents or folder ids.
  await t.sql`delete from projects`;
  await t.sql`update team_settings set everyone_folder_id = null`;
  await t.sql`update agents set archived_at = now(), workspace_deleted_at = now(), chief_of_staff = false`;
});
afterEach(() => {
  for (const s of syncs.splice(0)) s.stop();
  vi.useRealTimers();
});
afterAll(() => t.close());

const TIMEOUT = 10_000;
const MINUTE = 60_000;
/** The timers' next `ms`, then everything they put in the queue. */
const pass = async (acl: AclSync, ms: number) => {
  await vi.advanceTimersByTimeAsync(ms);
  await acl.attempt([]);
};

type Kind = "persistent" | "ephemeral" | "session";

async function agent(kind: Kind, reportsTo?: string): Promise<string> {
  const id = randomUUID();
  await insertAgent(t.sql, { id, handle: `a-${id}`, kind, ...(reportsTo ? { reportsTo } : {}) });
  return id;
}

/** A person's Chief of Staff with everything it can have below it. */
async function chiefOfStaff() {
  const owner = (await seedTestUser(t.db, `h-${randomUUID()}`)).id;
  const chief = await agent("persistent", owner);
  await t.sql`update agents set chief_of_staff = true where id = ${chief}`;
  const spawned = await agent("ephemeral", chief);
  const deeper = await agent("ephemeral", spawned);
  const bySession = await agent("ephemeral", await agent("session", chief));
  const ended = await agent("ephemeral", chief);
  const belowEnded = await agent("ephemeral", ended);
  await t.sql`update agents set terminated_at = now() where id = ${ended}`;
  const report = await agent("persistent", chief);
  const reportSpawned = await agent("ephemeral", report);
  return {
    owner,
    chief,
    /** The Chief of Staff and what it spawned: they lose the drive with their owner. */
    its: [chief, spawned, deeper, bySession, belowEnded],
    /** A persistent agent that it created, and what that one spawned. */
    report,
    reportSpawned,
  };
}

const SKILL = "/library/source/skill";
const ACCOUNT = accountFolder("account");
const GOOGLE = agyAccountFolder("google");
const PROJECT = projectFolder("p");

/**
 * Two people's Chiefs of Staff on one drive, with a project, a skill and an account of each kind that every agent has.
 * `timeoutMs`: the drive's limit for a call. `onAccountsSynced`: as `AclSync` takes it.
 */
async function world(o: { timeoutMs?: number; onAccountsSynced?: () => void } = {}) {
  const mine = await chiefOfStaff();
  const other = await chiefOfStaff();
  const everyone = [mine, other].flatMap((c) => [...c.its, c.report, c.reportSpawned]);
  const [project] = await t.sql`insert into projects (name, name_key, folder)
    values ('P', 'p', 'p') returning id`;
  // A Chief of Staff has every project anyway; an assignment of its own must not bring it back.
  for (const a of [mine.report, other.report, mine.chief])
    await t.sql`insert into project_agents (project_id, agent_id) values (${project?.id}, ${a})`;
  const drive = createFakeDrive(o);
  const generated = `${claudeConfigFolder(testRef(mine.chief))}/CLAUDE.md`;
  await drive.write(generated, Buffer.from("x"));
  const carriers = (accountKey: string) => async () => [
    {
      accountKey,
      credential: accountKey,
      agents: everyone.map((id) => ({ id, ref: testRef(id), handle: id })),
    },
  ];
  const start = async () => {
    const acl = new AclSync({
      db: t.db,
      drive,
      log: { warn: () => {}, error: () => {} },
      skillCarriers: async () => [{ folder: SKILL, refs: everyone.map(testRef) }],
      accountCarriers: carriers("account"),
      googleCarriers: carriers("google"),
      ...(o.onAccountsSynced ? { onAccountsSynced: o.onAccountsSynced } : {}),
    });
    syncs.push(acl);
    await acl.syncAll();
    return acl;
  };
  const acl = await start();
  /** Every list that names the agent, by its path. */
  const listsOf = (id: string) =>
    [...drive.acls()]
      .filter(([, list]) => list.some((e) => e.principal.startsWith(`user:${id}.`)))
      .map(([at]) => at)
      .sort();
  const own = (id: string) => agentFolder(testRef(id));
  /** What an agent that has everything is on: its own folder, and the five that all have. */
  const all = (id: string, ...more: string[]) =>
    [own(id), EVERYONE, PROJECT, SKILL, ACCOUNT, GOOGLE, ...more].sort();
  /** The owner's state changes and its lists are written, as `ownerDisabledChanged` queues them. */
  const setDisabled = async (disabled: boolean) => {
    await t.sql`update users set disabled_at = ${disabled ? new Date().toISOString() : null} where id = ${mine.owner}`;
    await acl.attempt(orgChangeJobs(mine.chief, { reports: true, shared: true }));
  };
  return { mine, other, drive, acl, generated, start, listsOf, own, all, setDisabled };
}

const rw = (id: string): AclEntry => ({ principal: `user:${subjectOf(id, 0)}`, write: true });

test("a disabled person's Chief of Staff and what it spawned are on no list", async () => {
  const { mine, generated, listsOf, own, all, setDisabled, drive } = await world();
  // Before: each has everything, and the Chief of Staff reads the folders below it.
  for (const id of mine.its) expect(listsOf(id)).toEqual(expect.arrayContaining(all(id)));
  expect(listsOf(mine.chief)).toEqual(
    expect.arrayContaining([generated, own(mine.report), own(mine.reportSpawned)]),
  );

  await setDisabled(true);

  for (const id of mine.its) expect(listsOf(id)).toEqual([]);
  for (const id of mine.its) expect(drive.acl(own(id))).toEqual([]);
});

test("a persistent agent that it created keeps its lists", async () => {
  const { mine, listsOf, own, all, setDisabled, drive } = await world();

  await setDisabled(true);

  // What it spawned is in a folder it reads.
  expect(listsOf(mine.report)).toEqual(all(mine.report, own(mine.reportSpawned)));
  expect(listsOf(mine.reportSpawned)).toEqual(all(mine.reportSpawned));
  expect(drive.acl(own(mine.report))).toEqual([rw(mine.report)]);
});

test("another person's Chief of Staff keeps its lists", async () => {
  const { other, listsOf, setDisabled } = await world();
  const ids = [...other.its, other.report, other.reportSpawned];
  const before = ids.map(listsOf);

  await setDisabled(true);

  expect(ids.map(listsOf)).toEqual(before);
});

test("enabling puts them back", async () => {
  const { mine, drive, setDisabled, listsOf } = await world();
  const before = drive.acls();
  await setDisabled(true);
  expect(listsOf(mine.chief)).toEqual([]);

  await setDisabled(false);

  expect(drive.acls()).toEqual(before);
});

test("the accounts' links are checked after a disable and after an enable, once both kinds' lists are written", async () => {
  const onAccountsSynced = vi.fn();
  const { mine, drive, setDisabled } = await world({ onAccountsSynced });
  const seen: boolean[][] = [];
  onAccountsSynced.mockImplementation(() => {
    const on = (at: string, write: boolean) =>
      (drive.acl(at) ?? []).some(
        (e) => e.principal === rw(mine.chief).principal && e.write === write,
      );
    seen.push([on(ACCOUNT, true), on(GOOGLE, false)]);
  });

  await setDisabled(true);
  expect(seen).toEqual([[false, false]]);
  await setDisabled(false);
  expect(seen).toEqual([
    [false, false],
    [true, true],
  ]);
});

test("a start after a disable whose lists were never written gives no access", async () => {
  const { mine, start, listsOf, all } = await world();
  await t.sql`update users set disabled_at = now() where id = ${mine.owner}`;
  expect(listsOf(mine.chief)).toEqual(expect.arrayContaining(all(mine.chief)));

  await start();

  for (const id of mine.its) expect(listsOf(id)).toEqual([]);
  expect(listsOf(mine.report)).toEqual(expect.arrayContaining(all(mine.report)));
});

test("the generated files of its Antigravity homes go too, its own and a session's, and come back", async () => {
  const { mine, drive, listsOf, setDisabled } = await world();
  const ref = testRef(mine.chief);
  const homes = [
    agyHomeFolder(ref),
    agyHomeFolder(ref, testRef(await agent("session", mine.chief))),
  ];
  const generated = homes.flatMap((home) =>
    ["AGENTS.md", "antigravity-cli/settings.json", "config/hooks.json"].map((f) => `${home}/${f}`),
  );
  const own = homes.flatMap((home) =>
    ["config/mcp_config.json", "config/agents/a.md", "antigravity-cli/brain/config/hooks.json"].map(
      (f) => `${home}/${f}`,
    ),
  );
  for (const f of [...generated, ...own]) await drive.write(f, Buffer.from("x"));
  const list = vi.spyOn(drive, "list");
  await setDisabled(false);
  expect(listsOf(mine.chief)).toEqual(expect.arrayContaining(generated));

  await setDisabled(true);

  expect(listsOf(mine.chief)).toEqual([]);
  for (const f of generated) expect(drive.acl(f), f).toEqual([]);

  await setDisabled(false);

  for (const f of generated) expect(drive.acl(f), f).toEqual([{ ...rw(mine.chief), write: false }]);
  for (const f of own) expect(drive.acl(f), f).toBeUndefined();
  // Its transcripts and plugins aren't walked: only these two folders are.
  const walked = new Set(
    list.mock.calls.map(([at]) => at).filter((at) => at.includes("/.agy-home")),
  );
  expect([...walked].sort()).toEqual(
    homes.flatMap((home) => [home, `${home}/antigravity-cli`, `${home}/config`]).sort(),
  );
});

describe("a start that is writing its files while the person is disabled", () => {
  const harnesses = createHarnessRegistry([
    createClaudeAdapter({
      bins: { host: "claude", docker: "claude" },
      driver: new FakeDriver(),
      verifyDriver: new FakeDriver(),
    }),
    createCodexAdapter({ bins: { host: "codex", docker: "codex" } }),
    createAgyAdapter({ bins: { host: "agy", docker: "agy" } }),
  ]);
  /** The first file that a start writes; the instruction file is the last. */
  const first = {
    claude: "settings.json",
    codex: "config.toml",
    antigravity: "antigravity-cli/settings.json",
  };

  const preparing = (drive: ReturnType<typeof createFakeDrive>, acl: AclSync) =>
    new DrivePrepare({
      drive,
      aclDrive: drive,
      library: { resolveSkill: async () => ({ ok: false, reason: "not_added" }) },
      harnesses,
      generatedAcl: (id) => acl.generatedAcl(id),
      rewriteAcl: (agentId) => void acl.attempt([{ kind: "agent", agentId }]),
      onUnansweredAcl: (agentId) => void acl.rewriteUnanswered(agentId),
      hasSharedFolder: (at) => acl.hasSharedFolder(at),
      listReachedShared: (agentId, id) => acl.listReachedShared(agentId, id),
    });

  test.each(
    (["claude", "codex", "antigravity"] as const).flatMap((harness) =>
      ["its own", "a session's"].flatMap((whose) =>
        ["works", "fails"].map((end) => [harness, whose, end] as const),
      ),
    ),
  )("%s, %s, and then %s: no file keeps the old list", async (harness, whose, end) => {
    const { mine, drive, acl, listsOf, setDisabled } = await world();
    const ref = testRef(mine.chief);
    const session = whose === "its own" ? undefined : testRef(await agent("session", mine.chief));
    const adapter = harnesses.get(harness);
    const home = adapter.processDir(agentFolder(ref), session ?? ref, !session);
    const last = adapter.contextFile(home);
    if (end === "fails") {
      // A folder in the last file's place.
      await drive.remove(last);
      await drive.write(`${last}/x`, Buffer.from("x"));
    }
    const prepare = preparing(drive, acl);
    const release = drive.hold("setAcl", `${home}/${first[harness]}`);
    const start = prepare
      .prepare(input(ref, { ownerId: mine.chief, harness, ...(session ? { session } : {}) }))
      .then(
        () => "works",
        () => "fails",
      );
    await vi.waitFor(() => expect(drive.waiting("setAcl")).toBe(1));

    await setDisabled(true);
    expect(listsOf(mine.chief)).toEqual([]);
    release();

    expect(await start).toBe(end);
    await acl.attempt([]);
    expect(drive.acl(`${home}/${first[harness]}`)).toEqual([]);
    expect(listsOf(mine.chief)).toEqual([]);
  });

  test.each(
    ["its own", "a session's"].flatMap((whose) =>
      ["during the start", "after the start failed"].map((when) => [whose, when] as const),
    ),
  )(
    "%s, disabled %s, and a list write of the start lands late: the new list is back after a minute",
    async (whose, when) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { mine, drive, acl, listsOf, setDisabled } = await world({ timeoutMs: TIMEOUT });
      // The minute that boot gives every list is over: only the start's write is left to settle.
      for (let i = 0; i < 3; i++) await pass(acl, MINUTE);
      const ref = testRef(mine.chief);
      const session = whose === "its own" ? undefined : testRef(await agent("session", mine.chief));
      const home = claudeConfigFolder(ref, session);
      const file = `${home}/${first.claude}`;
      const land = drive.hold("setAcl", file);
      const start = preparing(drive, acl)
        .prepare(
          input(ref, { ownerId: mine.chief, harness: "claude", ...(session ? { session } : {}) }),
        )
        .catch((err: unknown) => err);
      await vi.waitFor(() => expect(drive.waiting("setAcl")).toBe(1));

      if (when === "during the start") await setDisabled(true);
      await vi.advanceTimersByTimeAsync(TIMEOUT);
      expect(await start).toMatchObject({ code: "timeout" });
      await acl.attempt([]);
      if (when === "after the start failed") await setDisabled(true);
      expect(drive.acl(file)).toEqual([]);

      land();
      await vi.waitFor(() => expect(listsOf(mine.chief)).toEqual([file]));
      await pass(acl, MINUTE);

      expect(drive.acl(file)).toEqual([]);
      expect(listsOf(mine.chief)).toEqual([]);
    },
  );
});
