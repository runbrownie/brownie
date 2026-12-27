import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { insertAgent } from "../agents/testing/rows.ts";
import { createTestDb } from "../test/helpers.ts";
import { testRef } from "../test/principals.ts";
import { AclSync } from "./acl-sync.ts";
import { type AclEntry, type DriveClient, httpDriveClient } from "./client.ts";
import { driveIssuer } from "./issuer.ts";
import { agentFolder, projectFolder, SHARED } from "./layout.ts";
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
  const client = (token: () => Promise<string>) => httpDriveClient({ url: url as string, token });
  let admin: DriveClient;
  beforeAll(() => {
    admin = client(async () => (tokens as DriveTokens).admin());
  });
  const as = (id: string) => client(async () => (tokens as DriveTokens).workload(id, 0));
  const status = (p: Promise<unknown>) =>
    p.then(
      () => 200,
      (e) => e.status as number,
    );

  /** A project with one assigned agent, its folder made and holding `plan.md`. */
  async function setup() {
    const folder = `int-${randomUUID().slice(0, 8)}`;
    const agent = randomUUID();
    await insertAgent(t.sql, { id: agent, handle: `pr-${agent.slice(0, 8)}` });
    const [row] = await t.sql`insert into projects (name, name_key, folder)
      values ('P', ${folder}, ${folder}) returning id`;
    const projectId = row?.id as string;
    await t.sql`insert into project_agents (project_id, agent_id) values (${projectId}, ${agent})`;
    const log = { warn: () => {}, error: () => {} };
    const acl = new AclSync({ db: t.db, drive: admin, log });
    await admin.setAcl(SHARED, []);
    await acl.syncAgent(agent);
    await acl.attempt([{ kind: "project", projectId }]);
    const path = projectFolder(folder);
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

  test("an assigned agent can put nothing directly in /shared", async () => {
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
        "write a file": await status(mine.write(`${free}.md`, Buffer.from("x"))),
        "write a file in a new folder": await status(mine.write(`${free}/x.md`, Buffer.from("x"))),
        "move its own folder": await status(mine.move(own, free)),
        "link its own folder": await status(mine.link(free, own)),
        "link the project's folder": await status(mine.link(free, path)),
      };
      for (const [what, got] of Object.entries(tries))
        expect([403, 404], `${what}: ${got}`).toContain(got);

      expect((await admin.find([id])).get(id)?.path).toBe(path);
      expect(await admin.stat(free)).toBeUndefined();
      expect(await admin.stat(`${free}.md`)).toBeUndefined();
      expect((await admin.read(`${own}/a.md`))?.body.toString()).toBe("a");
    } finally {
      await admin.removeFolder(free);
      await admin.remove(`${free}.md`);
      await clean();
    }
  });

  /** rc.1 applies a rewritten list within about a second. */
  const soon = <T>(get: () => Promise<T>) => expect.poll(get, { timeout: 5000 });
  const reads = (who: string, at: string) => async () => (await as(who).read(at))?.body.toString();
  const elsewhere = () => `/int-${randomUUID().slice(0, 8)}`;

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
      expect(await admin.list(path)).toEqual([]);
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
