import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { insertAgent } from "../agents/testing/rows.ts";
import { createTestDb } from "../test/helpers.ts";
import { testRef } from "../test/principals.ts";
import { AclSync } from "./acl-sync.ts";
import { DriveError, httpDriveClient } from "./client.ts";
import { driveIssuer } from "./issuer.ts";
import { agentFolder, projectFolder, SHARED } from "./layout.ts";
import { DriveTokens } from "./tokens.ts";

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

  const tokens = enabled ? new DriveTokens(driveIssuer(secret as string)) : undefined;
  const client = (token: () => Promise<string>) => httpDriveClient({ url: url as string, token });
  const admin = client(async () => (tokens as DriveTokens).admin());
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

  // The repair keeps what it finds at a project's place, because only the server can put anything there.
  test("an assigned agent can put nothing directly in /shared", async () => {
    const { agent, path, stored, clean } = await setup();
    const mine = as(agent);
    const own = `${agentFolder(testRef(agent))}/notes`;
    const free = `${path}-free`;
    try {
      // Controls: its token works in the project's folder and in its own.
      await mine.write(`${path}/work.md`, Buffer.from("work"));
      await mine.write(`${own}/a.md`, Buffer.from("a"));
      const id = await stored();
      expect((await admin.stat(path))?.id).toBe(id);

      const tries = {
        "move the project's folder": await status(mine.move(path, free)),
        "write a file": await status(mine.write(`${free}.md`, Buffer.from("x"))),
        "write a file in a new folder": await status(mine.write(`${free}/x.md`, Buffer.from("x"))),
        "move its own folder": await status(mine.move(own, free)),
        "link its own folder": await status(mine.link(free, own)),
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

  test("discard removes the folder that create made, but not one that holds something, whose list it empties", async () => {
    const { acl, agent, clean } = await setup();
    const [empty, full] = [`int-${randomUUID().slice(0, 8)}`, `int-${randomUUID().slice(0, 8)}`];
    const note = `${projectFolder(full)}/.notes.md`;
    try {
      await acl.exclusive(async (lists) => {
        await lists.create(empty);
        await lists.discard(empty);
        const { folderId } = await lists.create(full);
        // Another project's row, so that its agent gets a list on it.
        const [row] = await t.sql`insert into projects (name, name_key, folder, folder_id)
          values ('Q', ${full}, ${full}, ${folderId}) returning id`;
        await t.sql`insert into project_agents (project_id, agent_id) values (${row?.id}, ${agent})`;
        await lists.write(row?.id);
        await expect
          .poll(() => status(as(agent).write(note, Buffer.from("notes"))), { timeout: 5000 })
          .toBe(200);
        await t.sql`delete from projects where id = ${row?.id}`;
        await lists.discard(full);
      });
      expect(await admin.stat(projectFolder(empty))).toBeUndefined();
      expect((await admin.read(note))?.body.toString()).toBe("notes");
      await expect.poll(() => as(agent).read(note), { timeout: 5000 }).toBeUndefined();
    } finally {
      await admin.removeFolder(projectFolder(full));
      await clean();
    }
  });

  test.each(["move", "stat", "list", "removeFolder"] as const)(
    "a discard whose %s gets no answer once the folder is taken aside is finished by the retry",
    async (method) => {
      const folder = `int-${randomUUID().slice(0, 8)}`;
      const asides: string[] = [];
      let silent = false;
      const real = admin[method] as (...paths: string[]) => Promise<unknown>;
      const drive = {
        ...admin,
        [method]: async (...paths: string[]) => {
          const out = await real(...paths);
          const aside = paths.find((p) => p.startsWith(`${SHARED}/.`));
          if (!aside || silent) return out;
          silent = true;
          asides.push(aside);
          throw new DriveError(504, "timeout", "x");
        },
      };
      const acl = new AclSync({ db: t.db, drive, log: { warn: () => {}, error: () => {} } });
      try {
        let id = "";
        await expect(
          acl.exclusive(async (lists) => {
            id = (await lists.create(folder)).folderId;
            await lists.discard(folder);
          }),
        ).rejects.toMatchObject({ code: "timeout" });
        await expect.poll(async () => (await admin.find([id])).size, { timeout: 5000 }).toBe(0);
        expect(await admin.stat(projectFolder(folder))).toBeUndefined();
        expect(await admin.stat(asides[0] as string)).toBeUndefined();
      } finally {
        acl.stop();
        await admin.removeFolder(projectFolder(folder));
        for (const at of asides) await admin.removeFolder(at);
      }
    },
  );

  test("a gone project's folder: the one a file was uploaded in is used, and its id is the one the drive answers", async () => {
    const { acl, agent, path, projectId, stored, clean } = await setup();
    const mine = as(agent);
    try {
      const old = await stored();
      expect((await admin.stat(path))?.id).toBe(old);
      await admin.removeFolder(path);
      await admin.write(`${path}/notes.md`, Buffer.from("notes"));
      expect((await admin.stat(path))?.id).toBeNull();
      expect(await mine.read(`${path}/notes.md`)).toBeUndefined();

      await acl.attempt([{ kind: "project", projectId }]);

      expect(await stored()).not.toBe(old);
      expect((await admin.stat(path))?.id).toBe(await stored());
      // rc.1 applies a rewritten list within about a second.
      await expect
        .poll(async () => (await mine.read(`${path}/notes.md`))?.body.toString(), { timeout: 5000 })
        .toBe("notes");
      await mine.write(`${path}/more.md`, Buffer.from("more"));
      // History is on: what is deleted from now on can be restored.
      const at = new Date();
      await new Promise((r) => setTimeout(r, 50));
      await admin.remove(`${path}/more.md`);
      await admin.restore(`${path}/more.md`, at);
      expect((await mine.read(`${path}/more.md`))?.body.toString()).toBe("more");
    } finally {
      await clean();
    }
  });
});
