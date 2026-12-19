import { beforeEach, expect, test } from "vitest";
import type { DriveClient } from "../../../drive/client.ts";
import { createFakeDrive } from "../../../drive/testing/fake-drive.ts";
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
