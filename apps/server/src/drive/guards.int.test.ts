import { randomUUID } from "node:crypto";
import { describe, expect, test } from "vitest";
import { testRef } from "../test/principals.ts";
import { httpDriveClient } from "./client.ts";
import { driveIssuer } from "./issuer.ts";
import { agentFolder } from "./layout.ts";
import { DriveTokens } from "./tokens.ts";

/**
 * Against a real mindmount (as `client.int.test.ts`): a workload token for a subject no ACL names reaches neither a
 * credentials file under `/accounts` nor another owner's agent folder; both read as missing (404, undefined), never
 * as content. Run with BROWNIE_DRIVE_TESTS=1 BROWNIE_DRIVE_URL=http://127.0.0.1:<port> BROWNIE_SECRET_KEY=<test secret>.
 */
const url = process.env.BROWNIE_DRIVE_URL;
const secret = process.env.BROWNIE_SECRET_KEY;
const enabled = process.env.BROWNIE_DRIVE_TESTS === "1" && !!url && !!secret;

describe.skipIf(!enabled)("a subject no ACL names, against mindmount", () => {
  test("can't read an account's credentials or another owner's agent folder", async () => {
    const tokens = new DriveTokens(driveIssuer(secret as string));
    const admin = httpDriveClient({ url: url as string, token: () => tokens.admin() });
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
        await expect.poll(() => stranger.read(p), { timeout: 5000 }).toBeUndefined();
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
