import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { insertAgent } from "../agents/testing/rows.ts";
import { ChatgptAccounts } from "../harnesses/codex/sign-in/accounts.ts";
import { createTestDb } from "../test/helpers.ts";
import { testRef } from "../test/principals.ts";
import { AclSync } from "./acl-sync.ts";
import { httpDriveClient } from "./client.ts";
import { driveIssuer } from "./issuer.ts";
import { ACCOUNTS, accountFile, accountFolder, agentFolder, guardOf } from "./layout.ts";
import { driveInFolder } from "./testing/drive-in-folder.ts";
import { DriveTokens, subjectOf } from "./tokens.ts";

/**
 * Against a real mindmount (as `client.int.test.ts`): a workload token for a subject no ACL names reaches neither a
 * credentials file under `/accounts` nor another owner's agent folder; both read as missing (404, undefined), never
 * as content. Run with BROWNIE_DRIVE_TESTS=1 BROWNIE_DRIVE_URL=http://127.0.0.1:<port> BROWNIE_SECRET_KEY=<test secret>.
 */
const url = process.env.BROWNIE_DRIVE_URL;
const secret = process.env.BROWNIE_SECRET_KEY;
const enabled = process.env.BROWNIE_DRIVE_TESTS === "1" && !!url && !!secret;

/** What the drive answers for a folder with a closed guard in it. */
const GUARDED = { status: 403, message: "part of the subtree is not writable" };

describe.skipIf(!enabled)("a subject no ACL names, against mindmount", () => {
  test("can't read an account's credentials or another owner's agent folder", async () => {
    const tokens = new DriveTokens(driveIssuer(secret as string));
    const admin = httpDriveClient({ url: url as string, token: (o) => tokens.admin(o) });
    const stranger = httpDriveClient({
      url: url as string,
      token: async () => tokens.workload(randomUUID(), 0),
    });
    const owner = randomUUID();
    const account = `/accounts/chatgpt/guard-${randomUUID().slice(0, 8)}`;
    const folder = agentFolder(testRef(owner));
    const auth = `${account}/auth.json`;
    const notes = `${folder}/notes.md`;
    await admin.setAcl(account, [{ principal: `user:${owner}.g0`, write: true }]);
    await admin.setAcl(folder, [{ principal: `user:${owner}.g0`, write: true }]);
    try {
      await admin.write(auth, Buffer.from("fake-credentials"));
      await admin.write(notes, Buffer.from("private"));
      const holder = httpDriveClient({
        url: url as string,
        token: async () => tokens.workload(owner, 0),
      });
      // Control: a subject the ACL names does read both.
      expect((await holder.read(auth))?.body.toString()).toBe("fake-credentials");
      expect((await holder.read(notes))?.body.toString()).toBe("private");

      for (const p of [auth, notes]) {
        expect(await stranger.read(p)).toBeUndefined();
        expect(await stranger.stat(p)).toBeUndefined();
      }
      expect(await stranger.list(account)).toEqual([]);
      expect(await stranger.list(folder)).toEqual([]);
    } finally {
      await admin.removeFolder(account);
      await admin.removeFolder(folder);
    }
  });
});

describe.skipIf(!enabled)("a ChatGPT account's folder, against mindmount", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  beforeAll(async () => {
    t = await createTestDb();
  });
  afterAll(() => t?.close());

  /** Two agents on one account, on a drive of their own below `root`; `mine` and `other` are their own clients. */
  async function account() {
    const tokens = new DriveTokens(driveIssuer(secret as string));
    const whole = httpDriveClient({ url: url as string, token: (o) => tokens.admin(o) });
    const root = `/int-account-${randomUUID().slice(0, 8)}`;
    const drive = driveInFolder(whole, root);
    const as = (id: string) =>
      driveInFolder(
        httpDriveClient({ url: url as string, token: async () => tokens.workload(id, 0) }),
        root,
      );
    const ids = [randomUUID(), randomUUID()] as [string, string];
    for (const id of ids) await insertAgent(t.sql, { id, handle: `a-${id}` });
    const [a, b] = ids;
    let on: string[] = ids;
    const list = ids.map((id) => ({
      principal: `user:${subjectOf(id, 0)}` as const,
      write: true,
    }));
    const acl = new AclSync({
      db: t.db,
      drive,
      accountCarriers: async () => [
        {
          accountKey: "acct",
          credential: "c",
          agents: on.map((id) => ({ id, ref: testRef(id), handle: "a" })),
        },
      ],
      log: { warn: () => {}, error: () => {} },
    });
    await drive.setAcl(ACCOUNTS, []);
    const own = agentFolder(testRef(a));
    await drive.setAcl(own, [{ principal: `user:${subjectOf(a, 0)}`, write: true }]);
    const accounts = new ChatgptAccounts({ drive, aclDrive: drive });
    // Not with `save`, which closes the guard: the tests start without one.
    await drive.write(file, Buffer.from("first"));
    /** A file moved over another, as a save that replaces the file does it. */
    const replace = async (from: string, to: string) => {
      const res = await fetch(`${url}/v1/move`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${await tokens.workload(a, 0)}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ from: `${root}${from}`, to: `${root}${to}`, overwrite: true }),
      });
      return res.status;
    };
    return {
      drive,
      acl,
      accounts,
      own,
      b,
      mine: as(a),
      other: as(b),
      replace,
      putOn: (list: string[]) => {
        on = list;
        return acl.syncAccounts();
      },
      list,
      /** Both agents on the list, before the folder has its guard. */
      openList: () => drive.setAcl(folder, list),
      async end() {
        acl.stop();
        await whole.removeFolder(root);
      },
    };
  }
  const folder = accountFolder("acct");
  const guard = guardOf(folder);
  const file = accountFile("acct");
  type Account = Awaited<ReturnType<typeof account>>;

  test.each<[string, (s: Account) => Promise<unknown>]>([
    ["nothing", async () => {}],
    ["a file", (s) => s.mine.write(guard, Buffer.from("x"))],
    [
      "a folder with contents",
      async (s) => {
        await s.mine.write(`${guard}/a.md`, Buffer.from("a"));
        await s.mine.write(`${guard}/deep/b.md`, Buffer.from("b"));
      },
    ],
  ])(
    "an agent on it can't move, rename or delete it, with %s at the guard's place before",
    async (_, before) => {
      const s = await account();
      try {
        await s.openList();
        await before(s);
        await s.acl.syncAccounts();
        const id = (await s.drive.stat(folder))?.id;
        const tries = {
          move: [GUARDED, () => s.mine.move(folder, `${s.own}/taken`)],
          // It may not write beside the folder either, which the drive says first.
          rename: [{ status: 404 }, () => s.mine.move(folder, `${folder}-2`)],
          delete: [GUARDED, () => s.mine.removeFolder(folder)],
        } as const;
        const allRefused = async () => {
          for (const [name, [refused, run]] of Object.entries(tries))
            await expect(run(), name).rejects.toMatchObject(refused);
        };
        await allRefused();
        // Nor can it take the guard away first.
        await expect(s.mine.move(guard, `${s.own}/guard`)).rejects.toMatchObject({ status: 404 });
        await expect(s.mine.write(guard, Buffer.from("y"))).rejects.toMatchObject({ status: 404 });
        await s.mine.remove(guard);
        await s.mine.removeFolder(guard);
        await s.mine.write(`${s.own}/over`, Buffer.from("y"));
        expect(await s.replace(`${s.own}/over`, guard)).toBe(404);
        await allRefused();
        expect((await s.drive.stat(folder))?.id).toBe(id);
        expect((await s.mine.list(folder)).map((e) => e.name)).toEqual(["auth.json"]);
      } finally {
        await s.end();
      }
    },
  );

  test("control: with the same list, a folder in an ordinary folder moves, and one with a guard stays", async () => {
    const s = await account();
    try {
      const open = `${s.own}/open`;
      const make = () => s.drive.setAcl(open, s.list);
      await make();
      await s.mine.move(open, `${s.own}/taken`);
      await s.mine.move(`${s.own}/taken`, open);
      await s.mine.removeFolder(open);
      expect(await s.drive.stat(open)).toBeUndefined();

      // The guard is the only difference.
      const { id } = await make();
      await s.drive.setAcl(guardOf(open), []);
      await expect(s.mine.move(open, `${s.own}/taken`)).rejects.toMatchObject(GUARDED);
      await expect(s.mine.removeFolder(open)).rejects.toMatchObject(GUARDED);
      expect((await s.drive.stat(open))?.id).toBe(id);
    } finally {
      await s.end();
    }
  });

  test("the sign-in can still be replaced, and only the agents on the account read it", async () => {
    const s = await account();
    try {
      await s.acl.syncAccounts();
      const read = async (as: Account["mine"]) => (await as.read(file))?.body.toString();
      await s.mine.write(`${folder}/auth.tmp`, Buffer.from("second"));
      expect(await s.replace(`${folder}/auth.tmp`, file)).toBe(200);
      expect(await read(s.other)).toBe("second");

      await expect(s.mine.move(folder, `${s.own}/taken`)).rejects.toMatchObject(GUARDED);
      await s.putOn([s.b]);
      await s.accounts.save("acct", Buffer.from("third"));
      expect(await read(s.other)).toBe("third");
      expect(await read(s.mine)).toBeUndefined();
      expect(await s.mine.list(`${s.own}/taken`)).toEqual([]);
    } finally {
      await s.end();
    }
  });

  test("a first sign-in closes the guard, before any list is written", async () => {
    const s = await account();
    try {
      await s.accounts.remove("acct");
      await s.accounts.save("acct", Buffer.from("again"));
      expect((await s.drive.stat(guard))?.kind).toBe("dir");
      await s.openList();
      expect((await s.mine.read(file))?.body.toString()).toBe("again");
      expect((await s.mine.list(folder)).map((e) => e.name)).toEqual(["auth.json"]);
      await expect(s.mine.move(folder, `${s.own}/taken`)).rejects.toMatchObject(GUARDED);
    } finally {
      await s.end();
    }
  });

  test("signing out removes the folder", async () => {
    const s = await account();
    try {
      await s.acl.syncAccounts();
      expect(await s.drive.stat(guard)).toBeDefined();
      await s.accounts.remove("acct");
      expect(await s.drive.stat(folder)).toBeUndefined();
    } finally {
      await s.end();
    }
  });
});
