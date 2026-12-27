import { randomUUID } from "node:crypto";
import { schema } from "@brownie/db";
import { afterEach, beforeEach, expect, test } from "vitest";
import { makeTestApp } from "../test/helpers.ts";
import { agyAccountFolder, agyAccountTokenFile } from "./layout.ts";
import { subjectOf } from "./tokens.ts";

let t: Awaited<ReturnType<typeof makeTestApp>>;
beforeEach(async () => {
  t = await makeTestApp();
});
afterEach(() => t.close());

/** An agent on a Google sign-in its manager added, and the account's folder. */
async function agentOnGoogle() {
  const { user } = await t.signUpUser();
  const accountKey = randomUUID().replaceAll("-", "").slice(0, 16);
  await t.db.insert(schema.credentials).values({
    id: randomUUID(),
    name: "goog",
    harness: "antigravity",
    kind: "google",
    valueEnc: null,
    accountKey,
    createdBy: user.id,
  });
  await t.drive.write(agyAccountTokenFile(accountKey), Buffer.from("synthetic-token"));
  const agent = await t.seedAgent({
    harness: "antigravity",
    credentialKind: "api_key",
    yaml: { credential: "goog" },
  });
  const folder = agyAccountFolder(accountKey);
  const readOnly = [{ principal: `user:${subjectOf(agent.id, 0)}`, write: false }];
  return { userId: user.id, accountKey, folder, readOnly };
}

test("after a start of the server, an agent on a Google account can read its folder", async () => {
  const { folder, readOnly } = await agentOnGoogle();
  await t.app.close();

  await t.reopen();

  expect(t.drive.acl(folder)).toEqual(readOnly);
});

test("after a Google sign in again, the agents on the account can read its folder", async () => {
  const { userId, accountKey, folder, readOnly } = await agentOnGoogle();

  await t.app.credentials.fromGoogleSignIn({
    userId,
    accountKey,
    email: "synthetic@example.com",
    bytes: Buffer.from("synthetic-token-two"),
    replace: "goog",
  });

  expect(t.drive.acl(folder)).toEqual(readOnly);
});
