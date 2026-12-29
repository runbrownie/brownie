import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { describe, expect, test } from "vitest";
import type { Effective } from "../agents/config-resolver.ts";
import { copyProfileTrees } from "../agents/profile-copy.ts";
import { createAgyAdapter } from "../harnesses/antigravity/adapter.ts";
import { syncAgyTokenLink } from "../harnesses/antigravity/credential.ts";
import { AgyAccounts } from "../harnesses/antigravity/sign-in/accounts.ts";
import { agyStatusCheck } from "../harnesses/antigravity/sign-in/status.ts";
import { createCodexAdapter } from "../harnesses/codex/adapter.ts";
import { ChatgptAccounts } from "../harnesses/codex/sign-in/accounts.ts";
import { prepareCodexWorkspace } from "../harnesses/codex/workspace.ts";
import { createHarnessRegistry } from "../harnesses/registry.ts";
import { UploadStore, uploadPath, uploadsFolder } from "../uploads/store.ts";
import { AccountLostError } from "../workspace/errors.ts";
import type { components } from "./api-types.ts";
import { DRIVE_OUTSIDE_FOLDER, DriveError, httpDriveClient } from "./client.ts";
import { DriveFs } from "./drive-fs.ts";
import { driveIssuer } from "./issuer.ts";
import {
  AGY_TOKEN_ACCOUNT_FILE,
  AGY_TOKEN_FILE,
  accountFile,
  accountFolder,
  agentFolder,
  agyAccountFolder,
  agyAccountTokenFile,
  avatarFile,
  profileFolder,
} from "./layout.ts";
import { DrivePrepare, type PrepareInput } from "./prepare.ts";
import { driveContract } from "./testing/drive-contract.ts";
import { DriveTokens, subjectOf } from "./tokens.ts";

/**
 * Against a real mindmount (compose service `mindmount-server`) that trusts the public key `pnpm drive-issuer-key`
 * prints for BROWNIE_SECRET_KEY as issuer "brownie". Run with BROWNIE_DRIVE_TESTS=1
 * BROWNIE_DRIVE_URL=http://127.0.0.1:<port> BROWNIE_SECRET_KEY=<test secret>.
 */
const url = process.env.BROWNIE_DRIVE_URL;
const secret = process.env.BROWNIE_SECRET_KEY;
const enabled = process.env.BROWNIE_DRIVE_TESTS === "1" && !!url && !!secret;

describe.skipIf(!enabled)("httpDriveClient against mindmount", () => {
  const tokens = new DriveTokens(driveIssuer(secret as string));
  const make = () => httpDriveClient({ url: url as string, token: (o) => tokens.admin(o) });
  const get = async (route: string, path: string) => {
    const res = await fetch(`${url}${route}?${new URLSearchParams({ path })}`, {
      headers: { authorization: `Bearer ${await tokens.admin()}` },
    });
    if (!res.ok) throw new Error(`${route} ${path}: ${res.status}`);
    return res.json();
  };
  driveContract(make, {
    settingsOf: async (_, path) => {
      const acl = (await get("/v1/acl", path)) as components["schemas"]["AclResponse"];
      const { anchors } = (await get(
        "/v1/anchors",
        path,
      )) as components["schemas"]["AnchorsResponse"];
      return {
        list: acl.explicit
          ? acl.entries.map((e) => ({
              principal: `${e.principal_type as "user" | "group"}:${e.principal_id}` as const,
              write: e.can_write,
            }))
          : undefined,
        history: anchors.find((a) => a.path === path)?.history ?? undefined,
      };
    },
  });

  const folder = () => `/t-${randomUUID().slice(0, 8)}/p`;

  test("an agent's token reads a file, and nothing from an earlier time", async () => {
    const drive = make();
    const at = folder();
    const agent = randomUUID();
    await drive.setAnchor(at, "on");
    await drive.setAcl(at, [{ principal: `user:${subjectOf(agent, 0)}`, write: true }]);
    await drive.write(`${at}/a.md`, Buffer.from("a"));
    const id = (await drive.lastChangeId(at)) as number;
    const mine = httpDriveClient({
      url: url as string,
      token: async () => tokens.workload(agent, 0),
    });
    expect((await mine.read(`${at}/a.md`))?.body.toString()).toBe("a");
    await expect(mine.read(`${at}/a.md`, { at: id })).rejects.toMatchObject({ status: 403 });
    await expect(mine.versions(`${at}/a.md`)).rejects.toMatchObject({ status: 403 });
  });

  test("a restore into a folder that is gone makes it, and an agent of the folder above reads the file", async () => {
    const drive = make();
    const at = folder();
    const agent = randomUUID();
    await drive.setAnchor(at, "on");
    await drive.setAcl(at, [{ principal: `user:${subjectOf(agent, 0)}`, write: true }]);
    await drive.write(`${at}/sub/deep/a.md`, Buffer.from("a"));
    await drive.removeFolder(`${at}/sub`);
    const [gone] = (await drive.changes(at, { recursive: true, op: "delete" })).changes;
    await drive.restore(`${at}/sub/deep/a.md`, (gone?.id as number) - 1);
    const mine = httpDriveClient({
      url: url as string,
      token: async () => tokens.workload(agent, 0),
    });
    expect((await mine.read(`${at}/sub/deep/a.md`))?.body.toString()).toBe("a");
  });

  test("saves by one actor merge only within the same clock minute", async () => {
    const drive = make();
    const at = folder();
    await drive.setAnchor(at, "on");
    const file = `${at}/a.md`;
    const write = (body: string) => drive.write(file, Buffer.from(body));
    const untilNextMinute = () => 60_000 - (Date.now() % 60_000);
    // The first two saves just before a minute ends, so that they are seconds apart across it.
    const wait = untilNextMinute() - 2000;
    await new Promise((r) => setTimeout(r, wait < 0 ? wait + 60_000 : wait));
    await write("new file");
    await write("one");
    await new Promise((r) => setTimeout(r, untilNextMinute() + 500));
    await write("two");
    await write("three");
    expect((await drive.versions(file))?.map((v) => v.kind)).toEqual(["save", "save", "create"]);
  }, 90_000);

  test("find leaves out a deleted folder's id", async () => {
    const drive = make();
    const at = folder();
    const { id } = await drive.setAcl(at, []);
    expect((await drive.find([id])).get(id)?.path).toBe(at);
    await drive.removeFolder(at);
    expect((await drive.find([id])).size).toBe(0);
  });

  test("a purge of a deleted folder, and of a path that never was, answers without an error", async () => {
    const drive = make();
    const at = folder();
    await drive.setAnchor(at, "on");
    await drive.write(`${at}/a.md`, Buffer.from("a"));
    await new Promise((r) => setTimeout(r, 100));
    const then = new Date();
    await new Promise((r) => setTimeout(r, 100));
    await drive.removeFolder(at);
    await drive.purge(at);
    await drive.purge(at);
    await drive.purge(at, { before: await drive.lastChangeId(at) });
    await drive.purge(folder());
    await expect(drive.restore(`${at}/a.md`, then)).rejects.toMatchObject({ status: 404 });
  });

  test("a token for one folder deletes and purges that folder itself, and no other", async () => {
    const drive = make();
    const [at, other] = [folder(), folder()];
    for (const f of [at, other]) {
      await drive.setAnchor(f, "on");
      await drive.write(`${f}/a.md`, Buffer.from("a"));
    }
    const then = new Date();
    const limited = drive.within([at]);
    await expect(limited.removeFolder(other)).rejects.toMatchObject({ code: "outside_folder" });
    await expect(limited.purge(other)).rejects.toMatchObject({ code: "outside_folder" });
    await limited.removeFolder(at);
    await limited.purge(at);
    await expect(drive.restore(`${at}/a.md`, then)).rejects.toMatchObject({ status: 404 });
    expect((await drive.read(`${other}/a.md`))?.body.toString()).toBe("a");
    await drive.removeFolder(other);
  });

  test("a token the drive doesn't trust rejects with 401", async () => {
    const drive = httpDriveClient({ url: url as string, token: async () => "x.y.z" });
    await expect(drive.stat("/anything")).rejects.toMatchObject({ status: 401 });
  });

  const MB = 1024 * 1024;
  test.each<[string, () => Buffer | Readable]>([
    ["stream", () => Readable.from(Array.from({ length: 64 }, () => Buffer.alloc(MB / 8, 1)))],
    ["buffer", () => Buffer.alloc(8 * MB, 1)],
  ])(
    "a large %s outside the folder is refused as such, and nothing is written",
    async (_, body) => {
      const drive = make();
      const root = `/int-large-${randomUUID().slice(0, 8)}`;
      const elsewhere = `${root}/elsewhere`;
      try {
        await drive.write(`${elsewhere}/f`, Buffer.from("before"));
        await drive.link(`${root}/a/out`, elsewhere);
        const a = drive.within([`${root}/a`]);
        for (const name of ["f", "new"])
          await expect(a.write(`${root}/a/out/${name}`, body())).rejects.toMatchObject({
            status: 403,
            code: "outside_folder",
            message: DRIVE_OUTSIDE_FOLDER,
            folders: [`${root}/a`],
          });
        expect((await drive.list(elsewhere)).map((e) => e.name)).toEqual(["f"]);
        expect((await drive.read(`${elsewhere}/f`))?.body.toString()).toBe("before");
      } finally {
        await drive.removeFolder(root);
      }
    },
  );

  test("a start never writes through a link in the agent's folder", async () => {
    const drive = make();
    const root = `/int-start-${randomUUID().slice(0, 8)}`;
    const [theirs, skill, home] = [`${root}/theirs`, `${root}/review`, `${root}/dev/.codex-home`];
    const files = { "brownie.rules": "theirs", "notes.md": "notes" };
    try {
      for (const [name, body] of Object.entries(files))
        await drive.write(`${theirs}/${name}`, Buffer.from(body));
      await drive.write(`${skill}/SKILL.md`, Buffer.from("review"));
      for (const name of ["skills", "rules"]) await drive.link(`${home}/${name}`, theirs);

      const limited = drive.within([`${root}/dev`]);
      await prepareCodexWorkspace({
        drive: limited,
        agentFolder: `${root}/dev`,
        configFolder: home,
        driveRoot: "/home/agent/brownie",
        cwd: "/home/agent",
        writeGenerated: async (path, text) => {
          await limited.write(path, Buffer.from(text));
        },
        skills: [{ name: "review", dir: skill, own: false }],
        credential: { kind: "api_key" },
        log: { info() {} },
        handle: "dev",
        mcpUrl: "http://host/mcp",
        bwnPath: "/usr/local/bin/bwn",
        home: "/home/agent",
        effective: {
          doc: { settings: {}, mcp: {} },
          config: { harness: "codex" },
          capabilities: { mcpServers: [], env: [] },
        } as unknown as Effective,
      });

      expect((await drive.list(theirs)).map((e) => e.name).sort()).toEqual(Object.keys(files));
      for (const [name, body] of Object.entries(files))
        expect((await drive.read(`${theirs}/${name}`))?.body.toString()).toBe(body);
      for (const name of ["skills", "rules"])
        expect((await drive.stat(`${home}/${name}`))?.kind).toBe("dir");
      expect(await drive.stat(`${home}/skills/review`)).toMatchObject({
        kind: "link",
        linkTarget: skill,
      });
    } finally {
      await drive.removeFolder(root);
    }
  });

  test("a start's sign-in uses a token for the agent's folder and one for the account's", async () => {
    const drive = make();
    const key = `int-${randomUUID().slice(0, 8)}`;
    const [folder, account] = [`/int-sign-in-${key}`, agyAccountTokenFile(key)];
    try {
      await drive.write(account, Buffer.from("old"));
      await drive.write(`${folder}/${AGY_TOKEN_ACCOUNT_FILE}`, Buffer.from(key));
      await drive.write(`${folder}/${AGY_TOKEN_FILE}`, Buffer.from("new"));

      const synced = await syncAgyTokenLink(
        drive.within([folder]),
        drive.within([agyAccountFolder(key)]),
        folder,
        key,
        { info() {} },
      );

      expect(synced.link).toBe("restored");
      expect((await drive.read(account))?.body.toString()).toBe("new");
      expect(await drive.stat(`${folder}/${AGY_TOKEN_FILE}`)).toMatchObject({
        kind: "link",
        linkTarget: account,
      });
    } finally {
      await drive.removeFolder(folder);
      await drive.removeFolder(agyAccountFolder(key));
    }
  });

  test("a start whose skills folder leads elsewhere says so when the agent has a skill of its own", async () => {
    const drive = make();
    const ref = `int-${randomUUID().slice(0, 8)}`;
    const [folder, elsewhere] = [agentFolder(ref), `/int-skills-${ref}`];
    const warned: { err?: unknown }[] = [];
    try {
      await drive.write(`${elsewhere}/mine/SKILL.md`, Buffer.from("x"));
      await drive.link(`${folder}/skills`, elsewhere);
      const prepare = new DrivePrepare({
        drive,
        aclDrive: drive,
        library: { resolveSkill: async () => ({ ok: false, reason: "not_added" }) },
        harnesses: createHarnessRegistry([
          createCodexAdapter({ bins: { host: "codex", docker: "codex" } }),
        ]),
        generatedAcl: async () => [],
        rewriteAcl: () => {},
        onUnansweredAcl: () => {},
        hasSharedFolder: async () => false,
        listReachedShared: async () => false,
        log: { info() {}, warn: (o) => void warned.push(o) },
      });
      const dir = `${folder}/skills/mine`;
      const start = {
        ownerId: ref,
        ownerRef: ref,
        ref,
        owner: true,
        handle: "dev",
        cwd: "/home/agent",
        driveRoot: "/home/agent/brownie",
        bwnPath: "/usr/local/bin/bwn",
        home: "/home/agent",
        mcpUrl: "http://host/mcp",
        credential: { kind: "api_key" },
        effective: {
          doc: { settings: {}, mcp: {} },
          config: { harness: "codex", skills: [] },
          capabilities: {
            skills: [
              {
                key: "mine",
                value: { kind: "bundled", dir },
                source: { kind: "own" },
                overridden: [],
              },
            ],
            mcpServers: [],
            env: [],
          },
        },
      } as unknown as PrepareInput;
      await expect(prepare.prepare(start)).rejects.toThrow(
        `Couldn't start @dev. ${DRIVE_OUTSIDE_FOLDER}`,
      );
      // The log has the drive's own answer.
      const cause = { status: 403, code: "forbidden", message: expect.stringMatching(/./) };
      expect(warned).toEqual([{ agent: "dev", err: expect.any(DriveError) }]);
      expect(warned[0]?.err).toMatchObject({ code: "outside_folder", cause });
      expect((await drive.list(elsewhere)).map((e) => e.name)).toEqual(["mine"]);
    } finally {
      await drive.removeFolder(folder);
      await drive.removeFolder(elsewhere);
    }
  });

  test("a start refused in a Google account's folder is not a lost sign-in", async () => {
    const drive = make();
    const key = randomUUID().replaceAll("-", "").slice(0, 16);
    const [folder, elsewhere] = [agentFolder(key), `/int-start-${key}`];
    const [account, file] = [agyAccountFolder(key), agyAccountTokenFile(key)];
    const lost: string[] = [];
    const prepare = new DrivePrepare({
      drive,
      aclDrive: drive,
      library: { resolveSkill: async () => ({ ok: false, reason: "not_added" }) },
      harnesses: createHarnessRegistry([
        createAgyAdapter({ bins: { host: "agy", docker: "agy" } }),
      ]),
      generatedAcl: async () => [],
      rewriteAcl: () => {},
      onUnansweredAcl: () => {},
      hasSharedFolder: async () => false,
      listReachedShared: async () => false,
      onSignInLost: async (_kind, accountKey) => void lost.push(accountKey),
    });
    const start = () =>
      prepare.prepare({
        ownerId: key,
        ownerRef: key,
        ref: key,
        owner: true,
        handle: "dev",
        cwd: "/home/agent",
        driveRoot: "/home/agent/brownie",
        effective: {
          doc: { settings: {}, mcp: {} },
          config: { harness: "antigravity", skills: [] },
          capabilities: { skills: [], mcpServers: [], env: [] },
        },
        credential: { kind: "google", accountKey: key },
      } as unknown as PrepareInput);
    const refused = async () => {
      await expect(start()).rejects.toMatchObject({ code: "outside_folder", folders: [account] });
      expect(lost).toEqual([]);
    };
    const isLost = async () => {
      await expect(start()).rejects.toBeInstanceOf(AccountLostError);
      expect(lost.splice(0)).toEqual([key]);
    };
    try {
      await drive.write(`${elsewhere}/f`, Buffer.from("f"));
      for (const at of [account, `${account}/.gemini`]) {
        await drive.link(at, elsewhere);
        await refused();
        // The same when the token file there is a link.
        const there = `${elsewhere}${file.slice(at.length)}`;
        await drive.link(there, `${elsewhere}/f`);
        await refused();
        await drive.unlink(there);
        await drive.unlink(at);
      }
      // In the account's own folder: no token file, with and without its folder, and one that is a link.
      await isLost();
      await drive.write(`${file}-other`, Buffer.from("x"));
      await isLost();
      await drive.link(file, `${elsewhere}/f`);
      await isLost();
    } finally {
      for (const p of [`${account}/.gemini`, account])
        if ((await drive.stat(p))?.kind === "link") await drive.unlink(p);
      for (const p of [account, folder, elsewhere]) await drive.removeFolder(p);
    }
  });

  test("sessions and uploads use a token for the agent's folder", async () => {
    const drive = make();
    const ref = randomUUID().slice(0, 8);
    const folder = agentFolder(ref);
    const elsewhere = `/int-folder-${ref}`;
    const data = Buffer.from("x");
    const sha256 = createHash("sha256").update(data).digest("hex");
    const name = "20261120-00000000-0000-4000-8000-000000000001-a.txt";
    const store = new UploadStore(drive);
    const fs = new DriveFs(drive, folder);
    const refused = { code: "outside_folder" };
    const names = async () => (await drive.list(elsewhere)).map((e) => e.name).sort();
    try {
      await drive.write(`${elsewhere}/${name}`, data);
      await drive.write(`${elsewhere}/d/x`, data);
      await drive.link(uploadsFolder(ref), elsewhere);
      async function* one() {
        yield data;
      }
      await expect(store.write(ref, one(), { storedName: "b.txt" })).rejects.toMatchObject(refused);
      const path = uploadPath(ref, name);
      expect(await store.read(path, { bytes: 1, sha256 })).toBeUndefined();
      await expect(store.remove(path)).rejects.toMatchObject(refused);
      await expect(
        store.sweepFiles(ref, { known: new Set(), orphanBefore: new Date(Date.now() + 3_600_000) }),
      ).rejects.toMatchObject(refused);
      expect(await names()).toEqual([name, "d"].sort());

      const stat = drive.stat;
      for (const [path, act] of [
        ["cfg/d/x", () => fs.writeText("cfg/d/x", "new")],
        ["cfg", () => fs.move("a/x", "cfg/x")],
        ["cfg/d", () => fs.removeTree("cfg/d")],
      ] as const) {
        await fs.writeText("a/x", "a");
        await fs.writeText("cfg/d/x", "old");
        drive.stat = async (p) => {
          const found = await stat(p);
          if (p === `${folder}/${path}`) {
            drive.stat = stat;
            await drive.removeFolder(`${folder}/cfg`);
            await drive.link(`${folder}/cfg`, elsewhere);
          }
          return found;
        };
        await expect(act()).rejects.toMatchObject(refused);
        await drive.unlink(`${folder}/cfg`);
      }
      expect(await names()).toEqual([name, "d"].sort());
      expect((await drive.read(`${elsewhere}/d/x`))?.body).toEqual(data);
    } finally {
      for (const p of [uploadsFolder(ref), `${folder}/cfg`])
        if ((await drive.stat(p))?.kind === "link") await drive.unlink(p);
      for (const p of [folder, elsewhere]) await drive.removeFolder(p);
    }
  });

  test("copying a profile's trees uses a token for the profile's folder and the agent's", async () => {
    const drive = make();
    const key = randomUUID().slice(0, 8);
    const [profile, folder, elsewhere] = [profileFolder(key), agentFolder(key), `/int-copy-${key}`];
    const text = async (p: string) => (await drive.read(p))?.body.toString();
    try {
      await drive.write(`${profile}/files/docs/a.txt`, Buffer.from("a"));
      await drive.write(`${profile}/skills/review/SKILL.md`, Buffer.from("review"));
      await drive.write(`${profile}/avatar.svg`, Buffer.from("<svg/>"));
      await drive.write(`${elsewhere}/f`, Buffer.from("f"));
      // The agent's folder isn't there yet.
      await copyProfileTrees(drive, key, key);
      expect(await text(`${folder}/docs/a.txt`)).toBe("a");
      expect(await text(`${folder}/skills/review/SKILL.md`)).toBe("review");
      expect(await text(avatarFile(key))).toBe("<svg/>");

      await drive.removeFolder(`${folder}/skills`);
      await drive.link(`${folder}/skills`, elsewhere);
      await expect(copyProfileTrees(drive, key, key)).rejects.toMatchObject({
        code: "outside_folder",
      });
      expect((await drive.list(elsewhere)).map((e) => e.name)).toEqual(["f"]);
    } finally {
      const skills = `${folder}/skills`;
      if ((await drive.stat(skills))?.kind === "link") await drive.unlink(skills);
      for (const p of [profile, folder, elsewhere]) await drive.removeFolder(p);
      await drive.remove(avatarFile(key));
    }
  });

  test("an account's file uses a token for the account's folder", async () => {
    const drive = make();
    const key = randomUUID().replaceAll("-", "").slice(0, 16);
    const elsewhere = `/int-account-${key}`;
    const msgs: string[] = [];
    const push = (_: object, msg: string) => void msgs.push(msg);
    const log = { info: push, warn: push };
    const text = async (p: string) => (await drive.read(p))?.body.toString();
    const cases = [
      {
        store: new ChatgptAccounts({ drive, aclDrive: drive, log }),
        folder: accountFolder(key),
        file: accountFile(key),
      },
      {
        store: new AgyAccounts({ drive, log }),
        folder: agyAccountFolder(key),
        file: agyAccountTokenFile(key),
      },
    ];
    const check = (copy: string) =>
      agyStatusCheck({
        drive,
        run: () => async () => ({ code: 0, copy: Buffer.from(copy) }),
        log,
      })(key);
    try {
      for (const { store, folder, file } of cases) {
        // The first sign-in makes the folder.
        await store.save(key, Buffer.from("one"));
        await store.save(key, Buffer.from("two"));
        expect(await text(file)).toBe("two");
        if (folder === agyAccountFolder(key)) {
          expect((await check("three")).status).toBe("ok");
          expect(await text(file)).toBe("three");
        }
        msgs.length = 0;
        const there = `${elsewhere}${file.slice(folder.length)}`;
        await drive.removeFolder(folder);
        await drive.removeFolder(elsewhere);
        await drive.write(`${elsewhere}/f`, Buffer.from("f"));
        await drive.link(folder, elsewhere);
        // A file that isn't there is refused as well, never missing.
        await expect(drive.within([folder]).read(file)).rejects.toMatchObject({
          code: "outside_folder",
        });
        await drive.write(there, Buffer.from("elsewhere"));
        await drive.setAcl(elsewhere, [{ principal: "user:u1", write: true }]);
        const list = await get("/v1/acl", elsewhere);
        const entries = await drive.list(elsewhere);
        await expect(store.save(key, Buffer.from("four"))).rejects.toThrow("Could not store");
        expect(await text(there)).toBe("elsewhere");
        expect(await get("/v1/acl", elsewhere)).toEqual(list);
        expect(await drive.list(elsewhere)).toEqual(entries);
        expect(msgs).toHaveLength(1);
        if (folder === agyAccountFolder(key))
          expect(await check("five")).toEqual({ status: "refused" });
        expect(await text(there)).toBe("elsewhere");
      }
    } finally {
      for (const { folder } of cases)
        if ((await drive.stat(folder))?.kind === "link") await drive.unlink(folder);
        else await drive.removeFolder(folder);
      await drive.removeFolder(elsewhere);
    }
  });
});
