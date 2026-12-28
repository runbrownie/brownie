import { randomUUID } from "node:crypto";
import { schema } from "@brownie/db";
import { afterEach, expect, test, vi } from "vitest";
import { setAgentDocs } from "../agents/testing/config-agents.ts";
import { makeTestApp } from "../test/helpers.ts";
import { testRef } from "../test/principals.ts";
import { type AclEntry, type DriveClient, DriveError } from "./client.ts";
import { ACCOUNTS, accountFolder, LIBRARY, libraryFolder } from "./layout.ts";

let t: Awaited<ReturnType<typeof makeTestApp>>;
afterEach(async () => {
  vi.restoreAllMocks();
  await t.close();
});

/** A skill nobody has any more, and what is still on its list. */
const skill = libraryFolder("s", "old");
const STALE: AclEntry[] = [{ principal: "user:somebody.g0", write: false }];

test.each([
  ["the skills", LIBRARY, "the accounts"],
  ["the accounts", `${ACCOUNTS}/chatgpt`, "the skills"],
])(
  "after a config change, %s failing doesn't keep back the other's lists, and is tried again",
  async (_, unreadable) => {
    t = await makeTestApp();
    const { drive } = t;
    const a = await t.seedAgent({ handle: "dev", harness: "codex" });
    const account = `acct-${randomUUID()}`;
    await t.db.insert(schema.credentials).values({
      id: randomUUID(),
      name: "work",
      harness: "codex",
      kind: "chatgpt",
      valueEnc: null,
      accountKey: account,
    });
    await setAgentDocs(t.db, testRef(a.id), {
      "agent.yaml": "harness: codex\nrunner: this-machine-docker\ncredential: work\n",
    });
    await drive.setAcl(skill, STALE);
    const written = () => ({
      skills: drive.acl(skill)?.length === 0,
      accounts: (drive.acl(accountFolder(account)) ?? []).some((e) =>
        e.principal.startsWith(`user:${a.id}.`),
      ),
    });
    expect(written()).toEqual({ skills: false, accounts: false });

    let refuse = true;
    const list = drive.list as DriveClient["list"];
    vi.spyOn(drive, "list").mockImplementation(async (at) => {
      if (refuse && at === unreadable) throw new DriveError(500, "internal", "no");
      return list(at);
    });
    await t.app.configChanges.libraryChanged({ skills: ["old"], by: "@brownie" });
    expect(written()).toEqual({
      skills: unreadable !== LIBRARY,
      accounts: unreadable === LIBRARY,
    });

    refuse = false;
    await vi.waitFor(() => expect(written()).toEqual({ skills: true, accounts: true }), {
      timeout: 10_000,
    });
  },
  30_000,
);
