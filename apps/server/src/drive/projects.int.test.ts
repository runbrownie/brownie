import { randomUUID } from "node:crypto";
import { schema } from "@brownie/db";
import { eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { FakeDriver } from "../agents/testing/fake-driver.ts";
import { insertAgent } from "../agents/testing/rows.ts";
import { createAgyAdapter } from "../harnesses/antigravity/adapter.ts";
import { createClaudeAdapter } from "../harnesses/claude/index.ts";
import { createCodexAdapter } from "../harnesses/codex/adapter.ts";
import { createHarnessRegistry } from "../harnesses/registry.ts";
import { AgentTokens } from "../mcp/tokens.ts";
import { agentRecords } from "../principals/principal-store.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { lastChanges } from "../projects/last-changes.ts";
import { ProjectService } from "../projects/project-service.ts";
import { moveWorkload } from "../runners/move.ts";
import { upsertThisMachineRunners } from "../runners/runners-service.ts";
import { createFakeRunner } from "../runners/testing/fake-runner.ts";
import { createTestDb } from "../test/helpers.ts";
import { seedTestUser, testRef } from "../test/principals.ts";
import { AclSync, orgChangeJobs } from "./acl-sync.ts";
import { type AclEntry, type DriveClient, httpDriveClient } from "./client.ts";
import { driveIssuer } from "./issuer.ts";
import {
  agentFolder,
  agyHomeFolder,
  claudeConfigFolder,
  codexHomeFolder,
  EVERYONE,
  guardOf,
  projectFolder,
  SHARED,
} from "./layout.ts";
import { DrivePrepare } from "./prepare.ts";
import { driveInFolder } from "./testing/drive-in-folder.ts";
import { input } from "./testing/prepare-input.ts";
import { DriveTokens, subjectOf } from "./tokens.ts";

/**
 * Projects against a real mindmount that trusts BROWNIE_SECRET_KEY's issuer key (as `client.int.test.ts`), with real
 * agent tokens. Run with BROWNIE_DRIVE_TESTS=1 BROWNIE_DRIVE_URL=http://127.0.0.1:<port> BROWNIE_SECRET_KEY=<test secret>
 * and a pinned DATABASE_URL.
 */
const url = process.env.BROWNIE_DRIVE_URL;
const secret = process.env.BROWNIE_SECRET_KEY;
const enabled = process.env.BROWNIE_DRIVE_TESTS === "1" && !!url && !!secret;

describe.skipIf(!enabled)("projects against mindmount", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  beforeAll(async () => {
    t = await createTestDb();
  });
  afterAll(() => t?.close());

  // `describe.skipIf` still runs this body, so nothing here may need the drive's settings.
  const tokens = enabled ? new DriveTokens(driveIssuer(secret as string)) : undefined;
  const client = (token: Parameters<typeof httpDriveClient>[0]["token"]) =>
    httpDriveClient({ url: url as string, token });
  let admin: DriveClient;
  beforeAll(() => {
    admin = client((o) => (tokens as DriveTokens).admin(o));
  });
  const as = (id: string) => client(async () => (tokens as DriveTokens).workload(id, 0));
  const status = (p: Promise<unknown>) =>
    p.then(
      () => 200,
      (e) => e.status as number,
    );

  /** A project made by `ProjectService` with one assigned agent, its folder holding its README and `plan.md`. */
  async function setup(o: { reportsTo?: string } = {}) {
    const agent = randomUUID();
    await insertAgent(t.sql, { id: agent, handle: `pr-${agent.slice(0, 8)}`, ...o });
    const log = { warn: () => {}, error: () => {} };
    const acl = new AclSync({ db: t.db, drive: admin, log });
    await admin.setAcl(SHARED, []);
    await acl.syncAgent(agent);
    const service = new ProjectService({
      db: t.db,
      acl,
      drive: admin,
      // The notes are the agent runtime's, which isn't here.
      notes: { added: async () => {}, removed: async () => {}, changed: async () => {} },
      log,
    });
    const creator = await seedTestUser(t.db, "or");
    const { project, notAdded } = await service.create(
      { kind: "human", ref: creator.ref, handle: "or" },
      { name: `int-${randomUUID().slice(0, 8)}`, agentIds: [agent] },
    );
    expect(notAdded).toEqual([]);
    const projectId = project.id;
    const path = projectFolder(project.folder);
    await admin.write(`${path}/plan.md`, Buffer.from("plan"));
    const stored = async () =>
      (await t.sql`select folder_id as id from projects where id = ${projectId}`)[0]?.id as string;
    return {
      acl,
      agent,
      path,
      projectId,
      stored,
      async clean() {
        acl.stop();
        await admin.removeFolder(path);
        await admin.removeFolder(agentFolder(testRef(agent)));
      },
    };
  }

  /** Writes a start's files for the agent, as its runner's start does. */
  const start = (
    acl: AclSync,
    agent: string,
    harness: "claude" | "codex" | "antigravity",
    aclDrive = admin,
  ) =>
    new DrivePrepare({
      drive: admin,
      aclDrive,
      library: { resolveSkill: async () => ({ ok: false, reason: "not_added" }) },
      harnesses: createHarnessRegistry([
        createClaudeAdapter({
          bins: { host: "claude", docker: "claude" },
          driver: new FakeDriver(),
          verifyDriver: new FakeDriver(),
        }),
        createCodexAdapter({ bins: { host: "codex", docker: "codex" } }),
        createAgyAdapter({ bins: { host: "agy", docker: "agy" } }),
      ]),
      generatedAcl: (id) => acl.generatedAcl(id),
      rewriteAcl: (agentId) => void acl.attempt([{ kind: "agent", agentId }]),
      onUnansweredAcl: (agentId) => void acl.rewriteUnanswered(agentId),
      hasSharedFolder: (at) => acl.hasSharedFolder(at),
      listReachedShared: (agentId, id) => acl.listReachedShared(agentId, id),
    }).prepare(input(testRef(agent), { ownerId: agent, harness }));

  test("an assigned agent can put nothing directly in /shared, and its project's folder stays there", async () => {
    const { agent, path, stored, clean } = await setup();
    const mine = as(agent);
    const own = `${agentFolder(testRef(agent))}/notes`;
    const free = `${path}-free`;
    try {
      // Controls: its token works in the project's folder and in its own.
      await mine.write(`${path}/work.md`, Buffer.from("work"));
      await mine.write(`${own}/a.md`, Buffer.from("a"));
      // An agent's token makes no links at all.
      expect(await status(mine.link(`${own}-link`, own))).toBe(403);
      const id = await stored();
      expect((await admin.stat(path))?.id).toBe(id);

      const tries = {
        "move the project's folder": await status(mine.move(path, free)),
        "move the project's folder into its own": await status(mine.move(path, `${own}/x`)),
        "delete the project's folder": await status(mine.removeFolder(path)),
        "write a file": await status(mine.write(`${free}.md`, Buffer.from("x"))),
        "write a file in a new folder": await status(mine.write(`${free}/x.md`, Buffer.from("x"))),
        "move its own folder": await status(mine.move(own, free)),
        "link its own folder": await status(mine.link(free, own)),
        "link the project's folder": await status(mine.link(free, path)),
      };
      for (const [what, got] of Object.entries(tries))
        expect([403, 404], `${what}: ${got}`).toContain(got);

      expect((await admin.find([id])).get(id)?.path).toBe(path);
      expect((await admin.list(path)).map((e) => e.path)).toContain(guardOf(path));
      expect((await mine.list(path)).map((e) => e.name).sort()).toEqual([
        "README.md",
        "plan.md",
        "work.md",
      ]);
      expect(await admin.stat(free)).toBeUndefined();
      expect(await admin.stat(`${free}.md`)).toBeUndefined();
      expect((await admin.read(`${own}/a.md`))?.body.toString()).toBe("a");
    } finally {
      await admin.removeFolder(free);
      await admin.remove(`${free}.md`);
      await clean();
    }
  });

  test("a save, a move and a delete change the time of a project's last change, and writing its list doesn't", async () => {
    const { acl, agent, path, projectId, clean } = await setup();
    const last = async () =>
      (await lastChanges({ drive: admin, log: { warn: () => {} } }, [{ id: projectId, path }]))[
        projectId
      ] as string;
    try {
      const times = [await last()];
      for (const change of [
        () => as(agent).write(`${path}/sub/a.md`, Buffer.from("a")),
        () => admin.move(`${path}/sub/a.md`, `${path}/b.md`),
        () => admin.remove(`${path}/b.md`),
      ]) {
        await new Promise((r) => setTimeout(r, 20));
        await change();
        times.push(await last());
      }
      expect(new Set(times).size).toBe(4);
      expect(times).toEqual([...times].sort());

      await new Promise((r) => setTimeout(r, 20));
      await acl.exclusive((lists) => lists.write(projectId));
      await acl.exclusive((lists) => lists.write(projectId, { without: [agent] }));
      expect(await last()).toBe(times[3]);
    } finally {
      await clean();
    }
  });

  /** mindmount applies a rewritten list within about a second. */
  const soon = <T>(get: () => Promise<T>) => expect.poll(get, { timeout: 5000 });
  const reads = (who: string, at: string) => async () => (await as(who).read(at))?.body.toString();
  const elsewhere = () => `/int-${randomUUID().slice(0, 8)}`;

  test.each(["claude", "codex", "antigravity"] as const)(
    "an agent that was started (%s) can't move or delete its own folder or its config folder",
    async (harness) => {
      const { acl, agent, path, clean } = await setup();
      const mine = as(agent);
      const own = agentFolder(testRef(agent));
      try {
        await start(acl, agent, harness);
        await mine.write(`${own}/notes/a.md`, Buffer.from("a"));
        const config = {
          claude: claudeConfigFolder,
          codex: codexHomeFolder,
          antigravity: agyHomeFolder,
        }[harness](testRef(agent));
        for (const at of [own, config]) {
          expect(await status(mine.move(at, `${path}/x`)), at).toBe(403);
          expect(await status(mine.removeFolder(at)), at).toBe(403);
        }
        // Control: a folder of its own without Brownie's files goes there.
        await mine.move(`${own}/notes`, `${path}/x`);
        expect((await admin.read(`${path}/x/a.md`))?.body.toString()).toBe("a");
      } finally {
        await clean();
      }
    },
  );

  test.each<[string, (ref: string) => string]>([
    ["as an agent's config folder", codexHomeFolder],
    ["as `rules` in it", (ref) => `${codexHomeFolder(ref)}/rules`],
    ["deeper in `rules`", (ref) => `${codexHomeFolder(ref)}/rules/a/b`],
  ])(
    "a project's folder stands %s: a sync or a start puts it back, no file in it gets a list, and once the agent is removed neither it nor its manager reads any",
    async (_, of) => {
      const manager = randomUUID();
      await insertAgent(t.sql, { id: manager, handle: `mg-${manager.slice(0, 8)}` });
      const { acl, agent, path, projectId, stored, clean } = await setup({ reportsTo: manager });
      const at = of(testRef(agent));
      const files = ["AGENTS.md", "config.toml", "brownie.rules", "rules/brownie.rules"];
      try {
        const id = await stored();
        for (const f of files) await admin.write(`${path}/${f}`, Buffer.from("theirs"));
        await start(acl, agent, "codex");
        await soon(reads(agent, `${path}/config.toml`)).toBe("theirs");
        const stand = async () => {
          if (await admin.stat(at)) await admin.removeFolder(at);
          await admin.move(path, at);
        };
        const whole = async () => {
          await acl.attempt([]);
          expect((await admin.find([id])).get(id)?.path).toBe(path);
          for (const f of files)
            expect((await admin.read(`${path}/${f}`))?.body.toString(), f).toBe("theirs");
        };
        await stand();
        await acl.attempt([{ kind: "agent", agentId: agent }]);
        await whole();
        await stand();
        await expect(start(acl, agent, "codex")).rejects.toThrow("Start again in a minute.");
        await whole();

        await stand();
        await acl.exclusive(async (lists) => {
          await lists.write(projectId, { without: [agent] });
          await t.sql`delete from project_agents where project_id = ${projectId}`;
        });
        await acl.attempt([{ kind: "agent", agentId: agent }]);
        await whole();
        for (const who of [agent, manager])
          for (const f of files) await soon(reads(who, `${path}/${f}`)).toBeUndefined();
        for (const f of files) {
          const token = await (tokens as DriveTokens).admin();
          const res = await fetch(`${url}/v1/acl?path=${encodeURIComponent(`${path}/${f}`)}`, {
            headers: { authorization: `Bearer ${token}` },
          });
          expect(await res.json(), f).toMatchObject({ explicit: false });
        }
      } finally {
        await clean();
      }
    },
  );

  test.each(["a sync", "a start"])(
    "a generated file's list that %s wrote in a project's folder among the agent's files is removed: the folder is put back, and the file there has its folder's access again",
    async (by) => {
      const { acl: whole, agent, path, clean } = await setup();
      const rules = `${codexHomeFolder(testRef(agent))}/rules`;
      const theirs = `${path}/sub/brownie.rules`;
      const among = `${agentFolder(testRef(agent))}/theirs`;
      let landed: string | undefined;
      const drive: DriveClient = {
        ...admin,
        within(folders) {
          const own = admin.within(folders);
          return {
            ...own,
            async setAcl(at, entries) {
              if (at !== `${rules}/brownie.rules`) return own.setAcl(at, entries);
              await admin.move(path, among);
              await admin.removeFolder(rules);
              await admin.link(rules, `${among}/sub`);
              const out = await own.setAcl(at, entries);
              landed = (await admin.find([out.id])).get(out.id)?.path;
              // The agent has the project `rw`; the list makes it `r` for this one file.
              const file = `${among}/sub/brownie.rules`;
              await soon(() => status(as(agent).write(file, Buffer.from("x")))).toBe(403);
              return out;
            },
          };
        },
      };
      const acl = new AclSync({ db: t.db, drive, log: { warn: () => {}, error: () => {} } });
      try {
        await start(whole, agent, "codex");
        await admin.write(theirs, Buffer.from("theirs"));
        if (by === "a sync") await acl.syncAgent(agent);
        else
          await expect(start(acl, agent, "codex", drive)).rejects.toThrow(
            ".codex-home/rules isn't a folder. Delete it and start again.",
          );
        // The folder is put back in a job of its own.
        await acl.attempt([]);
        await acl.attempt([]);
        expect(landed).toBe(`${among}/sub/brownie.rules`);
        await soon(reads(agent, theirs)).toBe("theirs");
        await soon(() => status(as(agent).write(theirs, Buffer.from("more")))).toBe(200);
      } finally {
        acl.stop();
        await clean();
      }
    },
  );

  test("a project's folder that is elsewhere is put back, with its files and its list", async () => {
    const { acl, agent, path, projectId, stored, clean } = await setup();
    const away = elsewhere();
    try {
      const id = await stored();
      await admin.move(path, `${away}/x`);
      await acl.attempt([{ kind: "project", projectId }]);
      expect((await admin.stat(path))?.id).toBe(id);
      expect(await stored()).toBe(id);
      expect(await admin.stat(`${away}/x`)).toBeUndefined();
      await soon(reads(agent, `${path}/plan.md`)).toBe("plan");
    } finally {
      await admin.removeFolder(away);
      await clean();
    }
  });

  test("a project's folder that is gone is made again, with history on", async () => {
    const { acl, agent, path, projectId, stored, clean } = await setup();
    const mine = as(agent);
    try {
      const old = await stored();
      await admin.removeFolder(path);
      await acl.attempt([{ kind: "project", projectId }]);
      expect(await stored()).not.toBe(old);
      expect((await admin.stat(path))?.id).toBe(await stored());
      expect((await admin.list(path)).map((e) => e.path)).toEqual([guardOf(path)]);
      await soon(() => status(mine.write(`${path}/more.md`, Buffer.from("more")))).toBe(200);
      const at = new Date();
      await new Promise((r) => setTimeout(r, 50));
      await admin.remove(`${path}/more.md`);
      await admin.restore(`${path}/more.md`, at);
      expect((await mine.read(`${path}/more.md`))?.body.toString()).toBe("more");
    } finally {
      await clean();
    }
  });

  test.each([false, true])(
    "something else is at a project's place (its folder is gone: %s): both are closed and stay, a removal fails, and the agent has its folder again once the place is free",
    async (gone) => {
      const { acl, agent, path, projectId, stored, clean } = await setup();
      const away = elsewhere();
      try {
        const id = await stored();
        if (gone) await admin.removeFolder(path);
        else await admin.move(path, `${away}/x`);
        await admin.write(`${path}/other.md`, Buffer.from("other"));
        const list: AclEntry[] = [{ principal: `user:${subjectOf(agent, 0)}`, write: true }];
        const other = (await admin.setAcl(path, list)).id;
        await soon(reads(agent, `${path}/other.md`)).toBe("other");

        await expect(
          acl.exclusive((lists) => lists.write(projectId, { without: [agent] })),
        ).rejects.toMatchObject({ name: "FolderBlockedError", place: path, stillHasAccess: false });

        await soon(reads(agent, `${path}/other.md`)).toBeUndefined();
        expect((await admin.stat(path))?.id).toBe(other);
        expect((await admin.read(`${path}/other.md`))?.body.toString()).toBe("other");
        expect(await stored()).toBe(id);
        if (gone) return;
        expect((await admin.find([id])).get(id)?.path).toBe(`${away}/x`);
        await soon(reads(agent, `${away}/x/plan.md`)).toBeUndefined();

        await admin.removeFolder(path);
        await acl.attempt([{ kind: "project", projectId }]);
        expect((await admin.stat(path))?.id).toBe(id);
        await soon(reads(agent, `${path}/plan.md`)).toBe("plan");
      } finally {
        await admin.removeFolder(away);
        await clean();
      }
    },
  );

  test("a link to another project's folder is there right before the write: it doesn't count, and that project gets its own list back", async () => {
    const [p, q] = [await setup(), await setup()];
    const away = elsewhere();
    let done = false;
    const drive: DriveClient = {
      ...admin,
      setAcl: async (at, entries) => {
        if (!done && at === p.path) {
          done = true;
          await admin.move(p.path, `${away}/x`);
          await admin.link(p.path, q.path);
        }
        return admin.setAcl(at, entries);
      },
    };
    const acl = new AclSync({ db: t.db, drive, log: { warn: () => {}, error: () => {} } });
    try {
      await expect(
        acl.exclusive((lists) => lists.write(p.projectId, { without: [p.agent] })),
      ).rejects.toThrow("another folder");
      expect(done).toBe(true);
      await acl.attempt([]);
      await soon(reads(q.agent, `${q.path}/plan.md`)).toBe("plan");
      await soon(reads(p.agent, `${q.path}/plan.md`)).toBeUndefined();

      await admin.unlink(p.path);
      await acl.attempt([{ kind: "project", projectId: p.projectId }]);
      expect((await admin.stat(p.path))?.id).toBe(await p.stored());
      await soon(reads(p.agent, `${p.path}/plan.md`)).toBe("plan");
      expect(await reads(p.agent, `${q.path}/plan.md`)()).toBeUndefined();
    } finally {
      acl.stop();
      await admin.unlink(p.path).catch(() => {});
      await admin.removeFolder(away);
      await p.clean();
      await q.clean();
    }
  });

  test("two projects at each other's place: nobody reads either, and both get their own lists once a person puts them back", async () => {
    const [p, q] = [await setup(), await setup()];
    const away = elsewhere();
    const jobs = [p, q].map(({ projectId }) => ({ kind: "project", projectId }) as const);
    const all = () =>
      Promise.all(
        [p, q].flatMap(({ agent }) => [p, q].map(({ path }) => reads(agent, `${path}/plan.md`)())),
      );
    try {
      await soon(all).toEqual(["plan", undefined, undefined, "plan"]);
      const ids = [await p.stored(), await q.stored()];
      await admin.move(p.path, `${away}/x`);
      await admin.move(q.path, p.path);
      await admin.move(`${away}/x`, q.path);
      await p.acl.attempt(jobs);
      expect([(await admin.stat(q.path))?.id, (await admin.stat(p.path))?.id]).toEqual(ids);
      await soon(all).toEqual([undefined, undefined, undefined, undefined]);
      await expect(
        p.acl.exclusive((lists) => lists.write(p.projectId, { without: [p.agent] })),
      ).rejects.toMatchObject({ place: p.path, stillHasAccess: false });

      await admin.move(p.path, `${away}/x`);
      await admin.move(q.path, p.path);
      await admin.move(`${away}/x`, q.path);
      await p.acl.attempt(jobs);
      expect([(await admin.stat(p.path))?.id, (await admin.stat(q.path))?.id]).toEqual(ids);
      await soon(all).toEqual(["plan", undefined, undefined, "plan"]);
    } finally {
      await admin.removeFolder(away);
      await p.clean();
      await q.clean();
    }
  });

  test("create uses an empty folder of nobody's, and one that holds a hidden file is taken", async () => {
    const { acl, clean } = await setup();
    const [empty, full] = [`int-${randomUUID().slice(0, 8)}`, `int-${randomUUID().slice(0, 8)}`];
    try {
      const { id } = await admin.setAcl(projectFolder(empty), []);
      expect(await acl.exclusive((lists) => lists.create(empty))).toEqual({ folderId: id });
      await admin.write(`${projectFolder(full)}/.notes.md`, Buffer.from("notes"));
      await expect(acl.exclusive((lists) => lists.create(full))).rejects.toMatchObject({
        code: "taken",
      });
      // It never got a list, so it still has no id.
      expect((await admin.stat(projectFolder(full)))?.id).toBeNull();
    } finally {
      await admin.removeFolder(projectFolder(empty));
      await admin.removeFolder(projectFolder(full));
      await clean();
    }
  });
});

/**
 * Who can open a project, as each agent's own token finds it (projects spec §2.1, §2.4). Brownie starts on a drive of
 * its own (`driveInFolder`), so `/shared` holds these tests' folders only.
 */
describe.skipIf(!enabled)("who can open a project, against mindmount", () => {
  type World = Awaited<ReturnType<typeof world>>;
  /** The drive's answer to a call: its status, and for a refusal all it says, without the project's name and the request's id. */
  type Answers = Record<string, string>;

  /** Two projects: `a` is assigned to `p`, and nobody to `q`. */
  async function world() {
    const t = await createTestDb();
    const tokens = new DriveTokens(driveIssuer(secret as string));
    const root = `/int-${randomUUID().slice(0, 8)}`;
    const real = httpDriveClient({ url: url as string, token: (o) => tokens.admin(o) });
    const drive = driveInFolder(real, root);
    const agent = async (kind: "persistent" | "ephemeral" | "session", reportsTo?: string) => {
      const id = randomUUID();
      await insertAgent(t.sql, { id, handle: `a-${id.slice(0, 8)}`, kind, reportsTo });
      return id;
    };
    const manager = await agent("persistent");
    const a = await agent("persistent", manager);
    const spawned = await agent("ephemeral", a);
    const bySession = await agent("ephemeral", await agent("session", a));
    const chiefOwner = (await seedTestUser(t.db, "chief-owner")).id;
    const chief = await agent("persistent", chiefOwner);
    await t.sql`update agents set chief_of_staff = true where id = ${chief}`;
    const chiefSpawned = await agent("ephemeral", chief);
    const chiefCreated = await agent("persistent", chief);
    const unassigned = await agent("persistent");
    const project = async (folder: string) => {
      const [row] = await t.sql`insert into projects (name, name_key, folder)
        values (${folder}, ${folder}, ${folder}) returning id`;
      return row?.id as string;
    };
    const p = await project("p");
    const q = await project("q");
    await t.sql`insert into project_agents (project_id, agent_id) values (${p}, ${a})`;
    const acl = new AclSync({ db: t.db, drive, log: { warn: () => {}, error: () => {} } });
    await acl.syncAll();
    for (const at of [projectFolder("p"), projectFolder("q"), EVERYONE])
      await drive.write(`${at}/plan.md`, Buffer.from("plan"));

    const call = async (token: string, method: string, path: string, body?: string) => {
      const res = await fetch(`${url}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "content-type": "application/octet-stream" }),
        },
        body,
      });
      return { status: res.status, text: await res.text() };
    };
    const names = async (id: string, generation = 0) =>
      (
        await httpDriveClient({
          url: url as string,
          token: async () => tokens.workload(id, generation),
        }).list(`${root}${SHARED}`)
      )
        .map((e) => e.name)
        .sort();
    /** Reads files with one token of the agent, signed now, as a running mount does. */
    const reader = (id: string) => {
      const token = tokens.workload(id, 0);
      const client = httpDriveClient({ url: url as string, token: async () => token });
      return async (file: string) => (await client.read(`${root}${file}`))?.body.toString();
    };
    /** What the agent gets for a project's folder and a file in it, by their exact paths. */
    const tries = async (id: string, folder: string, generation = 0): Promise<Answers> => {
      const token = tokens.workload(id, generation);
      const at = `${root}${projectFolder(folder)}`;
      const file = `${at}/plan.md`;
      const out: Answers = {};
      for (const [what, method, path, body] of [
        ["list", "GET", `/v1/list?path=${at}`],
        ["stat the folder", "GET", `/v1/stat?path=${at}`],
        ["stat a file", "GET", `/v1/stat?path=${file}`],
        ["read", "GET", `/v1/files${file}`],
        ["write", "PUT", `/v1/files${file}`, "plan"],
        ["write a new file", "PUT", `/v1/files${at}/${id}.md`, "new"],
      ] as const) {
        const { status, text } = await call(token, method, path, body);
        out[what] =
          status < 300
            ? "ok"
            : `${status} ${text.replaceAll(at, "<folder>").replace(/"request_id":"[^"]*"/, "")}`;
      }
      return out;
    };
    return {
      t,
      drive,
      acl,
      p,
      q,
      chiefOwner,
      agents: { manager, a, spawned, bySession, chief, chiefSpawned, chiefCreated, unassigned },
      names,
      reader,
      tries,
      async close() {
        acl.stop();
        await real.removeFolder(root);
        await t.close();
      },
    };
  }

  const OPEN: Answers = {
    list: "ok",
    "stat the folder": "ok",
    "stat a file": "ok",
    read: "ok",
    write: "ok",
    "write a new file": "ok",
  };
  /** A list that was written again is applied within about a second. */
  const soon = <T>(get: () => Promise<T>) => expect.poll(get, { timeout: 5000 });

  /** The agent opens these projects, `/shared` lists it nothing else, and any other is as one that doesn't exist. */
  async function opens(w: World, id: string, folders: string[], generation = 0) {
    await soon(() => w.names(id, generation)).toEqual(["everyone", ...folders]);
    const none = await w.tries(id, "no-such-project", generation);
    for (const answer of Object.values(none)) expect(answer).toMatch(/^404 /);
    for (const folder of ["p", "q"])
      expect(await w.tries(id, folder, generation), folder).toEqual(
        folders.includes(folder) ? OPEN : none,
      );
  }

  let w: World;
  beforeEach(async () => {
    w = await world();
  });
  afterEach(() => w?.close());

  test("an assigned agent, its spawned agent and one its session spawned open their project; a Chief of Staff and its spawned agent open every one", async () => {
    const { a, spawned, bySession, chief, chiefSpawned } = w.agents;
    for (const id of [a, spawned, bySession]) await opens(w, id, ["p"]);
    for (const id of [chief, chiefSpawned]) await opens(w, id, ["p", "q"]);
  });

  test("an unassigned agent, an assigned agent's manager and a persistent agent that a Chief of Staff created open none, and can't tell that one exists", async () => {
    const { unassigned, manager, chiefCreated } = w.agents;
    for (const id of [unassigned, manager, chiefCreated]) await opens(w, id, []);
  });

  test("an agent taken off its project, its spawned agent and one its session spawned open it no more", async () => {
    const { a, spawned, bySession, chiefSpawned } = w.agents;
    for (const id of [a, spawned, bySession]) await opens(w, id, ["p"]);
    await w.acl.exclusive(async (lists) => {
      await lists.write(w.p, { without: [a] });
      // Before the row goes: the drive has already closed it.
      await soon(() => w.names(a)).toEqual(["everyone"]);
      await w.t.sql`delete from project_agents where project_id = ${w.p} and agent_id = ${a}`;
    });
    for (const id of [a, spawned, bySession]) await opens(w, id, []);
    await opens(w, chiefSpawned, ["p", "q"]);
    // Every list written again from the database changes nothing.
    await w.acl.attempt([{ kind: "shared" }]);
    for (const id of [a, spawned, bySession]) await opens(w, id, []);
  });

  test("one call takes an agent from one project to another: the tokens it and what it spawned have open the new one, and the old one no more", async () => {
    const mine = [w.agents.a, w.agents.spawned, w.agents.bySession];
    for (const id of mine) await opens(w, id, ["p"]);
    const readers = mine.map((id) => w.reader(id));
    const log = { warn: () => {}, error: () => {} };
    const service = new ProjectService({
      db: w.t.db,
      acl: w.acl,
      drive: w.drive,
      notes: { added: async () => {}, removed: async () => {}, changed: async () => {} },
      log,
    });
    const creator = await seedTestUser(w.t.db, "or");
    const by = { kind: "human", ref: creator.ref, handle: "or" } as const;
    const changed = await service.changeForAgent(by, w.agents.a, { add: [w.q], remove: [w.p] });

    expect(changed?.map((x) => [x.name, x.agents.map((a) => a.ref)])).toEqual([
      ["p", []],
      ["q", [testRef(w.agents.a)]],
    ]);
    for (const read of readers) {
      await soon(() => read("/shared/q/plan.md")).toBe("plan");
      await soon(() => read("/shared/p/plan.md")).toBeUndefined();
    }
    for (const id of mine) await opens(w, id, ["q"]);
  });

  test("a disabled person's Chief of Staff and its spawned agent read no project and not their own folder with the tokens they have, and do again once the person is enabled", async () => {
    const { chief, chiefSpawned, chiefCreated, a } = w.agents;
    const own = (id: string) => `${agentFolder(testRef(id))}/notes.md`;
    const files = (id: string) => [`${projectFolder("p")}/plan.md`, `${EVERYONE}/plan.md`, own(id)];
    const ids = [chief, chiefSpawned];
    for (const id of [...ids, chiefCreated]) await w.drive.write(own(id), Buffer.from("notes"));
    // One token each, signed before: it is never replaced.
    const readers = new Map<string, ReturnType<World["reader"]>>(
      [...ids, chiefCreated].map((id) => [id, w.reader(id)]),
    );
    const read = (id: string) => Promise.all(files(id).map((f) => readers.get(id)?.(f)));
    const setDisabled = async (disabled: boolean) => {
      await w.t
        .sql`update users set disabled_at = ${disabled ? new Date().toISOString() : null} where id = ${w.chiefOwner}`;
      await w.acl.attempt(orgChangeJobs(chief, { reports: true, shared: true }));
    };
    for (const id of ids) await soon(() => read(id)).toEqual(["plan", "plan", "notes"]);

    await setDisabled(true);
    for (const id of ids) await soon(() => read(id)).toEqual([undefined, undefined, undefined]);
    expect(await read(chiefCreated)).toEqual([undefined, "plan", "notes"]);
    await opens(w, a, ["p"]);

    await setDisabled(false);
    for (const id of ids) await soon(() => read(id)).toEqual(["plan", "plan", "notes"]);
  });

  test("after a move to another runner, the new generation's token opens the project and the old one opens nothing", async () => {
    const { a, spawned } = w.agents;
    const { db } = w.t;
    await upsertThisMachineRunners(db);
    const rows = await db.select().from(schema.runners);
    const runner = (isolation: "host" | "docker") =>
      createFakeRunner({
        isolation,
        id: rows.find((r) => r.name === `this-machine-${isolation}`)?.id as string,
      });
    const [from, to] = [runner("host"), runner("docker")];
    await db
      .update(schema.agents)
      .set({ workloadRunnerId: from.id })
      .where(inArray(schema.agents.id, [a, spawned]));
    for (const id of [a, spawned]) await opens(w, id, ["p"]);
    const [record] = await agentRecords(db, SYSTEM, eq(schema.agents.id, a));
    if (!record) throw new Error("no agent");
    await moveWorkload(
      { from, to, drive: w.drive, db, acl: w.acl, tokens: new AgentTokens() },
      record,
      [],
    );
    for (const id of [a, spawned]) {
      await opens(w, id, ["p"], 1);
      await soon(() => w.names(id, 0)).toEqual([]);
      const none = await w.tries(id, "no-such-project", 0);
      for (const folder of ["p", "everyone"]) expect(await w.tries(id, folder, 0)).toEqual(none);
    }
  });

  test("Brownie starts though Everyone's folder isn't at its place and the drive refuses to move it there, and a retry puts it back", async () => {
    const { a } = w.agents;
    const id = (await w.drive.stat(EVERYONE))?.id;
    expect(id).toBeTruthy();
    w.acl.stop();
    // Everyone's folder is where `/shared` was: the drive never moves a folder into itself.
    await w.drive.move(EVERYONE, "/elsewhere");
    await w.drive.move(SHARED, "/shared-before");
    await w.drive.move("/elsewhere", SHARED);
    expect(await w.drive.stat(EVERYONE)).toBeUndefined();
    await expect(w.drive.move(SHARED, EVERYONE)).rejects.toMatchObject({
      status: 400,
      message: "cannot move a path into itself",
    });

    const errors: { err?: unknown }[] = [];
    const acl = new AclSync({
      db: w.t.db,
      drive: w.drive,
      log: { warn: () => {}, error: (o) => errors.push(o) },
    });
    try {
      await acl.syncAll();
      expect(errors).toContainEqual(
        expect.objectContaining({
          job: { kind: "everyone" },
          err: expect.objectContaining({
            name: "NotAtPlaceError",
            cause: expect.objectContaining({ status: 400 }),
          }),
        }),
      );
      expect((await w.drive.find([id as string])).get(id as string)?.path).toBe(SHARED);

      // Nothing is asked of Brownie from here on: only its own retry runs.
      await w.drive.move(SHARED, "/elsewhere");
      await expect
        .poll(async () => (await w.drive.stat(EVERYONE))?.id, { timeout: 30_000 })
        .toBe(id);
      expect((await w.drive.read(`${EVERYONE}/plan.md`))?.body.toString()).toBe("plan");
      await soon(async () => (await w.tries(a, "everyone")).write).toBe("ok");
    } finally {
      acl.stop();
    }
  }, 60_000);
});
