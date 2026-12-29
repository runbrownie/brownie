import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { insertAgent } from "../agents/testing/rows.ts";
import { createTestDb } from "../test/helpers.ts";
import { testRef } from "../test/principals.ts";
import { AclSync } from "./acl-sync.ts";
import type { components } from "./api-types.ts";
import { type DriveClient, httpDriveClient } from "./client.ts";
import { driveIssuer } from "./issuer.ts";
import {
  AGY_TOKEN_FILE,
  agentFolder,
  agyAccountFolder,
  agyAccountTokenFile,
  agyHomeFolder,
  claudeConfigFolder,
  codexHomeFolder,
  EVERYONE,
} from "./layout.ts";
import { driveInFolder } from "./testing/drive-in-folder.ts";
import { DriveTokens, subjectOf } from "./tokens.ts";

/**
 * The lists against a real mindmount that trusts BROWNIE_SECRET_KEY's issuer key (as `client.int.test.ts`). Run with
 * BROWNIE_DRIVE_TESTS=1 BROWNIE_DRIVE_URL=http://127.0.0.1:<port> BROWNIE_SECRET_KEY=<test secret> and a pinned
 * DATABASE_URL.
 */
const url = process.env.BROWNIE_DRIVE_URL;
const secret = process.env.BROWNIE_SECRET_KEY;
const enabled = process.env.BROWNIE_DRIVE_TESTS === "1" && !!url && !!secret;

describe.skipIf(!enabled)("the lists against mindmount", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  beforeAll(async () => {
    t = await createTestDb();
  });
  afterAll(() => t?.close());

  const tokens = new DriveTokens(driveIssuer(secret as string));
  const get = async <T>(route: string, path: string) => {
    const res = await fetch(`${url}${route}?${new URLSearchParams({ path })}`, {
      headers: { authorization: `Bearer ${await tokens.admin()}` },
    });
    if (!res.ok) throw new Error(`${route} ${path}: ${res.status}`);
    return (await res.json()) as T;
  };
  /** Who the path's own list names, undefined when it has none, and its own history setting. */
  const settings = async (path: string) => {
    const acl = await get<components["schemas"]["AclResponse"]>("/v1/acl", path);
    const { anchors } = await get<components["schemas"]["AnchorsResponse"]>("/v1/anchors", path);
    return {
      list: acl.explicit ? acl.entries.map((e) => e.principal_id).sort() : undefined,
      history: anchors.find((a) => a.path === path)?.history ?? undefined,
    };
  };
  const none = { list: undefined, history: undefined };

  const after = (
    drive: DriveClient,
    method: "stat" | "list",
    path: string,
    then: () => Promise<void>,
  ) => {
    let done = false;
    const own = drive[method] as (p: string) => Promise<unknown>;
    (drive as unknown as Record<string, unknown>)[method] = async (p: string) => {
      const found = await own(p);
      if (p === path && !done) {
        done = true;
        await then();
      }
      return found;
    };
  };

  test("an agent on a Google account reads its token through its link and can't write it; another agent doesn't find it", async () => {
    const admin = httpDriveClient({ url: url as string, token: (o) => tokens.admin(o) });
    const as = (id: string) =>
      httpDriveClient({ url: url as string, token: async () => tokens.workload(id, 0) });
    const [on, off] = [randomUUID(), randomUUID()];
    await insertAgent(t.sql, { id: on, handle: `on-${on.slice(0, 8)}` });
    await insertAgent(t.sql, { id: off, handle: `off-${off.slice(0, 8)}` });
    const key = randomUUID().replaceAll("-", "").slice(0, 16);
    const file = agyAccountTokenFile(key);
    const folder = agentFolder(testRef(on));
    const link = `${agyHomeFolder(testRef(on))}/${AGY_TOKEN_FILE}`;
    const acl = new AclSync({
      db: t.db,
      drive: admin,
      googleCarriers: async () => [
        { accountKey: key, credential: "g", agents: [{ id: on, ref: testRef(on), handle: "on" }] },
      ],
    });
    try {
      await admin.write(file, Buffer.from("synthetic-token"));
      await acl.syncAgent(on);
      await admin.link(link, file);
      await acl.syncAccounts();

      expect((await as(on).read(link))?.body.toString()).toBe("synthetic-token");
      for (const p of [link, file])
        await expect(as(on).write(p, Buffer.from("changed"))).rejects.toMatchObject({
          status: 403,
        });
      expect((await admin.read(file))?.body.toString()).toBe("synthetic-token");
      expect(await as(off).read(file)).toBeUndefined();
      expect(await as(off).stat(file)).toBeUndefined();
    } finally {
      await admin.removeFolder(folder);
      await admin.removeFolder(agyAccountFolder(key));
    }
  });

  test("only the server can create or change what is directly in / and /agents", async () => {
    // A tenant of its own: the int files run at the same time, and this changes the lists of `/` and `/agents`.
    const own = new DriveTokens(
      driveIssuer(secret as string, `int-roots-${randomUUID().slice(0, 8)}`),
    );
    const admin = httpDriveClient({ url: url as string, token: (o) => own.admin(o) });
    const acl = new AclSync({ db: t.db, drive: admin });
    const id = randomUUID();
    await insertAgent(t.sql, { id, handle: `roots-${id.slice(0, 8)}` });
    const agent = httpDriveClient({
      url: url as string,
      token: async () => own.workload(id, 0),
    });
    const folder = agentFolder(testRef(id));
    const name = `int-roots-${id.slice(0, 8)}`;
    const x = Buffer.from("x");
    try {
      // Other lists first, so the boot sync has to write them.
      const before = [{ principal: "tenant:*" as `group:${string}`, write: true }];
      for (const p of ["/", "/agents"]) await admin.setAcl(p, before);
      await admin.write(`/agents/${name}`, x);
      await acl.syncAll();

      // A path the agent may not see reads as missing, so the state is what counts.
      const refused = { status: expect.toBeOneOf([403, 404]) };
      for (const p of [`/${name}-new`, `/agents/${name}-new`]) {
        await expect(agent.write(p, x)).rejects.toMatchObject(refused);
        expect(await admin.stat(p), p).toBeUndefined();
      }
      await expect(agent.write(`/agents/${name}`, Buffer.from("y"))).rejects.toMatchObject(refused);
      await agent.remove(`/agents/${name}`).catch(() => {});
      expect((await admin.read(`/agents/${name}`))?.body.toString()).toBe("x");
      // Its own folder stays in its place.
      await expect(agent.move(folder, `${EVERYONE}/${name}`)).rejects.toMatchObject({
        status: 403,
      });
      await expect(agent.removeFolder(folder)).rejects.toMatchObject({ status: 403 });
      expect((await admin.stat(folder))?.kind).toBe("dir");

      await agent.write(`${folder}/notes.md`, x);
      expect((await agent.read(`${folder}/notes.md`))?.body.toString()).toBe("x");
    } finally {
      acl.stop();
      // Everyone's folder is this tenant's: the next boot in this file makes its own.
      await t.sql`update team_settings set everyone_folder_id = null`;
      await admin.remove(`/agents/${name}`);
      await admin.removeFolder(folder);
    }
  });

  test("an agent's folder that doesn't exist yet gets its first list", async () => {
    const drive = httpDriveClient({ url: url as string, token: (o) => tokens.admin(o) });
    const id = randomUUID();
    await insertAgent(t.sql, { id, handle: `blank-${id.slice(0, 8)}` });
    const folder = agentFolder(testRef(id));
    const warnings: object[] = [];
    try {
      expect(await drive.stat(folder)).toBeUndefined();

      await new AclSync({
        db: t.db,
        drive,
        log: { warn: (o) => void warnings.push(o), error() {} },
      }).syncAgent(id);

      expect(warnings).toEqual([]);
      expect((await drive.stat(folder))?.kind).toBe("dir");
      expect((await settings(folder)).list).toEqual([subjectOf(id, 0)]);
    } finally {
      await drive.removeFolder(folder);
    }
  });

  test("after a change of manager, a config folder that is a link gets the new lists only inside the agent's folder", async () => {
    const drive = httpDriveClient({ url: url as string, token: (o) => tokens.admin(o) });
    const key = randomUUID().slice(0, 8);
    const [former, next, id] = [randomUUID(), randomUUID(), randomUUID()];
    await insertAgent(t.sql, { id: former, handle: `former-${key}` });
    await insertAgent(t.sql, { id: next, handle: `next-${key}` });
    await insertAgent(t.sql, { id, handle: `moved-${key}`, reportsTo: former });
    const ref = testRef(id);
    const [folder, elsewhere] = [agentFolder(ref), `/int-lists-${key}`];
    const [claude, codex] = [claudeConfigFolder(ref), codexHomeFolder(ref)];
    const files = [`${folder}/mine/config.toml`, `${folder}/mine/rules/default.rules`];
    const warnings: object[] = [];
    const acl = new AclSync({
      db: t.db,
      drive,
      log: { warn: (o) => void warnings.push(o), error() {} },
    });
    const both = (manager: string) => [subjectOf(id, 0), subjectOf(manager, 0)].sort();
    try {
      for (const p of [...files, `${elsewhere}/CLAUDE.md`]) await drive.write(p, Buffer.from("x"));
      await drive.link(codex, `${folder}/mine`);
      await drive.link(claude, elsewhere);
      await acl.syncAgent(id);
      for (const p of files) expect((await settings(p)).list, p).toEqual(both(former));

      await t.sql`update agents set reports_to = ${next} where id = ${id}`;
      warnings.length = 0;
      await acl.syncAgent(id);

      for (const p of files) expect((await settings(p)).list, p).toEqual(both(next));
      for (const p of [elsewhere, `${elsewhere}/CLAUDE.md`])
        expect(await settings(p), p).toEqual(none);
      expect(warnings).toEqual([
        expect.objectContaining({ agent: id, path: claude, code: "outside_folder" }),
      ]);
    } finally {
      for (const p of [claude, codex])
        if ((await drive.stat(p))?.kind === "link") await drive.unlink(p);
      for (const p of [folder, elsewhere]) await drive.removeFolder(p);
    }
  });

  test("the boot sync sets lists with a token for each agent's folder, and goes on after a refusal", async () => {
    const key = randomUUID().slice(0, 8);
    // A boot writes in `/shared` too, which the other tests on this drive use: it gets a folder as its whole drive.
    const root = `/int-boot-${key}`;
    const real = httpDriveClient({ url: url as string, token: (o) => tokens.admin(o) });
    const drive = driveInFolder(real, root);
    const settingsAt = (p: string) => settings(`${root}${p}`);
    const elsewhere = `/int-lists-${key}`;
    const make = async (name: string) => {
      const id = randomUUID();
      await insertAgent(t.sql, { id, handle: `${name}-${key}` });
      const ref = testRef(id);
      return {
        id,
        folder: agentFolder(ref),
        claude: claudeConfigFolder(ref),
        codex: codexHomeFolder(ref),
      };
    };
    const [linked, inside, file, toFile, one, two, folder, plain] = [
      await make("linked"),
      await make("inside"),
      await make("file"),
      await make("to-file"),
      await make("one"),
      await make("two"),
      await make("folder"),
      await make("plain"),
    ];
    const warnings: object[] = [];
    let acl: AclSync | undefined;
    const lead = async (a: { claude: string }) => {
      await drive.removeFolder(a.claude);
      await drive.link(a.claude, elsewhere);
    };
    try {
      for (const p of [elsewhere, `${elsewhere}/.claude-config`, `${elsewhere}/rules`])
        await drive.write(`${p}/CLAUDE.md`, Buffer.from("x"));
      await drive.link(linked.claude, elsewhere);
      await drive.write(`${inside.folder}/mine/CLAUDE.md`, Buffer.from("x"));
      await drive.link(inside.claude, `${inside.folder}/mine`);
      await drive.write(file.claude, Buffer.from("x"));
      await drive.write(`${toFile.folder}/note`, Buffer.from("x"));
      await drive.link(toFile.claude, `${toFile.folder}/note`);
      await drive.link(folder.folder, elsewhere);
      for (const a of [one, two, plain])
        await drive.write(`${a.claude}/CLAUDE.md`, Buffer.from("x"));
      for (const a of [linked, toFile, one, two, plain])
        await drive.write(`${a.codex}/rules/default.rules`, Buffer.from("x"));
      after(drive, "stat", one.claude, () => lead(one));
      after(drive, "list", two.claude, () => lead(two));

      const log = { warn: (o: object) => void warnings.push(o), error() {} };
      acl = new AclSync({ db: t.db, drive, log });
      await acl.syncAll();

      for (const p of ["", "/CLAUDE.md", "/.claude-config", "/.claude-config/CLAUDE.md", "/rules"])
        expect(await settingsAt(`${elsewhere}${p}`), p).toEqual(none);
      expect((await settingsAt(`${inside.folder}/mine`)).history).toBe("off");
      expect((await settingsAt(`${inside.folder}/mine/CLAUDE.md`)).list).toEqual([
        subjectOf(inside.id, 0),
      ]);
      expect(await settingsAt(`${toFile.folder}/note`)).toEqual(none);
      const refused = (a: { id: string; folder: string }, path: string) => ({
        agent: a.id,
        path,
        code: "outside_folder",
        err: expect.objectContaining({ code: "outside_folder", folders: [`${root}${a.folder}`] }),
      });
      expect(warnings).toHaveLength(5);
      expect(warnings).toEqual(
        expect.arrayContaining([
          refused(linked, linked.claude),
          refused(one, one.claude),
          refused(two, `${two.claude}/CLAUDE.md`),
          refused(folder, folder.folder),
          {
            agent: toFile.id,
            path: toFile.claude,
            code: "invalid_request",
            err: expect.objectContaining({ status: 400 }),
          },
        ]),
      );
      // Every other folder has its settings.
      for (const a of [linked, inside, file, toFile, one, two, plain])
        expect((await settingsAt(a.folder)).list).toEqual([subjectOf(a.id, 0)]);
      for (const a of [linked, toFile, one, two, plain]) {
        expect((await settingsAt(a.codex)).history).toBe("off");
        expect((await settingsAt(`${a.codex}/rules/default.rules`)).list).toEqual([
          subjectOf(a.id, 0),
        ]);
      }
      expect((await settingsAt(plain.claude)).history).toBe("off");
      expect((await settingsAt(`${plain.claude}/CLAUDE.md`)).list).toEqual([
        subjectOf(plain.id, 0),
      ]);
    } finally {
      acl?.stop();
      await real.removeFolder(root);
    }
  });
});
