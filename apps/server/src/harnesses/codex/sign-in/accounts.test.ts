import { beforeEach, expect, test } from "vitest";
import { type DriveClient, DriveError } from "../../../drive/client.ts";
import {
  accountFile,
  accountFolder,
  agyAccountFolder,
  agyAccountTokenFile,
} from "../../../drive/layout.ts";
import { createFakeDrive } from "../../../drive/testing/fake-drive.ts";
import { AgyAccounts } from "../../antigravity/sign-in/accounts.ts";
import { ChatgptAccounts } from "./accounts.ts";

let drive: ReturnType<typeof createFakeDrive>;
let accounts: ChatgptAccounts;
beforeEach(() => {
  drive = createFakeDrive();
  accounts = new ChatgptAccounts({ drive });
});

const FILE = "/accounts/chatgpt/acct-1/auth.json";

test("a sign-in is saved to the account's file on the drive, and a later one rewrites it in place", async () => {
  await accounts.save("acct-1", Buffer.from('{"v":1}'));
  await drive.link("/agents/a/.codex-home/auth.json", FILE);
  await accounts.save("acct-1", Buffer.from('{"v":22}'));
  expect((await drive.read(FILE))?.body.toString()).toBe('{"v":22}');
  // Written in place: the agents' links to it stay.
  expect((await drive.stat("/agents/a/.codex-home/auth.json"))?.linkTarget).toBe(FILE);
});

test("account ids that could leave the folder are refused and write nothing", async () => {
  for (const bad of ["..", ".", "a/b", "", "x".repeat(129)])
    await expect(accounts.save(bad, Buffer.from("{}"))).rejects.toThrow();
  expect([...drive.files().keys()]).toEqual([]);
});

test("remove deletes the account's folder and is quiet when it is gone", async () => {
  await accounts.save("acct-1", Buffer.from("{}"));
  await accounts.remove("acct-1");
  expect(await drive.stat("/accounts/chatgpt/acct-1")).toBeUndefined();
  await accounts.remove("acct-1");
});

test("a store failure's message carries neither the account id nor the path", async () => {
  const failing = new ChatgptAccounts({
    drive: {
      ...drive,
      write: async () => {
        throw new Error("403 /accounts/chatgpt/acct-secret/auth.json");
      },
    } as DriveClient,
  });
  const err = await failing.save("acct-secret", Buffer.from("{}")).catch((e: Error) => e);
  expect(err).toBeInstanceOf(Error);
  expect((err as Error).message).toBe("Could not store the ChatGPT sign-in.");
});

test("a sign-in over an existing account file is a PUT with If-Match, never a delete and create", async () => {
  await accounts.save("acct-1", Buffer.from('{"v":1}'));
  const before = await drive.stat(FILE);
  const calls: { op: string; path: string; ifMatch?: string; ifNoneMatch?: string }[] = [];
  const watched = new ChatgptAccounts({
    drive: {
      ...drive,
      write: async (p, body, o) => {
        calls.push({ op: "write", path: p, ...o });
        return drive.write(p, body, o);
      },
      remove: async (p) => {
        calls.push({ op: "remove", path: p });
        return drive.remove(p);
      },
      removeFolder: async (p) => {
        calls.push({ op: "removeFolder", path: p });
        return drive.removeFolder(p);
      },
    } as DriveClient,
  });
  await watched.save("acct-1", Buffer.from('{"v":2}'));
  expect(calls).toEqual([{ op: "write", path: FILE, ifMatch: before?.etag }]);
  // A first sign-in creates the file, never over one written meanwhile.
  calls.length = 0;
  await watched.save("acct-2", Buffer.from('{"v":1}'));
  expect(calls).toEqual([
    { op: "write", path: "/accounts/chatgpt/acct-2/auth.json", ifNoneMatch: "*" },
  ]);
});

test("a sign-in that meets a write in between writes again over the newer file", async () => {
  await accounts.save("acct-1", Buffer.from('{"v":1}'));
  let first = true;
  const racing = new ChatgptAccounts({
    drive: {
      ...drive,
      write: async (p, body, o) => {
        // The server's refresh writes between the sign-in's stat and its write.
        if (first) {
          first = false;
          await drive.write(p, Buffer.from('{"v":"refreshed"}'));
        }
        return drive.write(p, body, o);
      },
    } as DriveClient,
  });
  await racing.save("acct-1", Buffer.from('{"v":"signed-in"}'));
  expect((await drive.read(FILE))?.body.toString()).toBe('{"v":"signed-in"}');
});

test.each([
  {
    kind: "chatgpt",
    Accounts: ChatgptAccounts,
    key: "acct-1",
    folderOf: accountFolder,
    fileOf: accountFile,
    message: "Could not store the ChatGPT sign-in.",
  },
  {
    kind: "google",
    Accounts: AgyAccounts,
    key: "0123456789abcdef",
    folderOf: agyAccountFolder,
    fileOf: agyAccountTokenFile,
    message: "Could not store the Google sign-in.",
  },
])("a $kind sign-in is saved with a token for the account's folder", async (c) => {
  const { key } = c;
  const [folder, file] = [c.folderOf(key), c.fileOf(key)];
  const warned: unknown[] = [];
  const on: DriveClient = {
    ...drive,
    within: (f) => {
      expect(f).toEqual([folder]);
      return drive.within(f);
    },
    write: async () => {
      throw new Error("not with this client");
    },
  };
  const log = { warn: (o: object, msg: string) => void warned.push([o, msg]) };
  const store = new c.Accounts({ drive: on, log });
  await store.save(key, Buffer.from("one"));
  await store.save(key, Buffer.from("two"));
  expect((await drive.read(file))?.body.toString()).toBe("two");
  expect(warned).toEqual([]);

  // A refusal is the sign-in's general error, and changes nothing.
  await drive.write("/elsewhere/x/f", Buffer.from("x"));
  await drive.link(folder, "/elsewhere/x");
  await expect(store.save(key, Buffer.from("three"))).rejects.toThrow(c.message);
  expect((await drive.read(file))?.body.toString()).toBe("two");
  expect((await drive.list("/elsewhere/x")).map((e) => e.name)).toEqual(["f"]);
  expect(warned).toEqual([
    [{ err: expect.any(DriveError), account: key }, `${c.kind}.account_refused`],
  ]);
});
