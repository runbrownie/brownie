import { randomUUID } from "node:crypto";
import { schema } from "@brownie/db";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { accountFile, codexHomeFolder } from "../drive/layout.ts";
import { makeTestApp, TEST_ORIGIN } from "../test/helpers.ts";

/** An account file whose access token is nowhere near due, so no Codex runs. */
const authBytes = (account: string) =>
  Buffer.from(
    JSON.stringify({
      tokens: {
        id_token: "id",
        access_token: `h.${Buffer.from(JSON.stringify({ exp: 4_102_444_800 })).toString("base64url")}.s`,
        refresh_token: "rt-1",
        account_id: account,
      },
      last_refresh: new Date().toISOString(),
    }),
  );

let t: Awaited<ReturnType<typeof makeTestApp>>;
beforeEach(async () => {
  t = await makeTestApp({ chatgptRefresh: true });
});
afterEach(() => t.close());

/** Two agents on one ChatGPT account, the second one's `auth.json` linked to a file that isn't the account's. */
async function twoOnOneAccount() {
  const { user, cookie } = await t.signUpUser();
  const account = `acct-${randomUUID().slice(0, 8)}`;
  await t.db.insert(schema.credentials).values({
    id: randomUUID(),
    name: "chat",
    harness: "codex",
    kind: "chatgpt",
    valueEnc: null,
    accountKey: account,
  });
  await t.drive.write(accountFile(account), authBytes(account));
  for (const handle of ["one", "two"])
    await t.seedAgent({ handle, harness: "codex", yaml: { credential: "chat" } });
  const home = codexHomeFolder(t.seededRef("two"));
  await t.drive.write(`${home}/config.toml`, Buffer.from(""));
  await t.drive.write("/elsewhere/x/auth.json", Buffer.from("elsewhere"));
  await t.drive.link(`${home}/auth.json`, "/elsewhere/x/auth.json");
  const linked = () =>
    vi.waitFor(async () =>
      expect((await t.drive.stat(`${home}/auth.json`))?.linkTarget).toBe(accountFile(account)),
    );
  return { account, userId: user.id, cookie, linked };
}

test("archiving an agent checks the account's links at once, without waiting for the sweep", async () => {
  const { cookie, linked } = await twoOnOneAccount();

  const res = await t.app.inject({
    method: "POST",
    url: `/api/agents/${t.seededRef("one")}/archive`,
    headers: { cookie, origin: TEST_ORIGIN },
    payload: {},
  });
  expect(res.statusCode).toBe(200);

  await linked();
});

test("signing in again removes a link that doesn't lead to the account's own file, without waiting for the sweep", async () => {
  const { account, userId, linked } = await twoOnOneAccount();

  await t.app.credentials.fromChatgptSignIn({
    userId,
    replace: "chat",
    accountId: account,
    bytes: authBytes(account),
  });

  await linked();
});
