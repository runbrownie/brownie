import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { schema } from "@brownie/db";
import { GOOGLE_SIGN_IN_LOST } from "@brownie/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { ConfigReadModel } from "../agents/config-read-model.ts";
import { configRefs } from "../agents/config-service.ts";
import { validateConfigWrite } from "../agents/config-validate.ts";
import { EventStore } from "../agents/event-store.ts";
import { seedConfigAgent, testConfigStore } from "../agents/testing/config-agents.ts";
import { Vault } from "../crypto/vault.ts";
import { agyAccountFolder, agyAccountTokenFile } from "../drive/layout.ts";
import { createFakeDrive } from "../drive/testing/fake-drive.ts";
import { createAgyAdapter } from "../harnesses/antigravity/adapter.ts";
import { AgyAccounts } from "../harnesses/antigravity/sign-in/accounts.ts";
import { agyAccountKey } from "../harnesses/antigravity/sign-in/login.ts";
import type { AgyStatus } from "../harnesses/antigravity/sign-in/status.ts";
import { ChatgptAccounts } from "../harnesses/codex/sign-in/accounts.ts";
import { createHarnessRegistry } from "../harnesses/registry.ts";
import { testInbox } from "../inbox/testing.ts";
import { SYSTEM, type Viewer } from "../principals/viewer.ts";
import { thisMachineTestRunners } from "../runners/testing/this-machine.ts";
import { createTestDb } from "../test/helpers.ts";
import { A_HUMAN, seedTestUser } from "../test/principals.ts";
import { KeyedMutex } from "../workspace/lock.ts";
import { CredentialService, googleName } from "./credential-service.ts";
import { GOOGLE_CREDENTIAL_NOT_YOURS, googleOwnerIssue } from "./google-owner.ts";
import { SignInLost } from "./sign-in-lost.ts";

// Spec §8, Review Focus 3. Synthetic emails and token bytes only: no agy runs here (Verify's status check is a fake).
const EMAIL = "Person.Name@Example.com";
const KEY = agyAccountKey(EMAIL);
const NAME = "person-name-example-com";
const token = (s: string) => Buffer.from(`{"fake":"agy-token-${s}"}\n`);

let t: Awaited<ReturnType<typeof createTestDb>>;
let home: string;
const drive = createFakeDrive();
let status: AgyStatus = "ok";
/** What the check runs meanwhile (a sign-in again landing while it runs). */
let during: (() => Promise<void>) | undefined;
const checked: string[] = [];
const harnesses = createHarnessRegistry([
  createAgyAdapter({
    bins: { host: "/nonexistent/agy", docker: "/usr/local/bin/agy" },
    statusCheck: async (key) => {
      checked.push(key);
      const etag = (await drive.stat(agyAccountTokenFile(key)))?.etag;
      await during?.();
      return { status, ...(etag !== undefined ? { etag } : {}) };
    },
  }),
]);
let svc: CredentialService;
const restarts: string[] = [];
/** What the server does once a Google sign-in is saved (writing the accounts' lists). */
let signedIn: () => Promise<void> = async () => {};
/** What Verify told `SignInLost` (spec §16 M6): a lost Google sign-in raises its per-kind notice. */
const raised: [string, string][] = [];

beforeAll(async () => {
  t = await createTestDb();
  await seedTestUser(t.db, "or");
  home = mkdtempSync(path.join(tmpdir(), "credentials-google-"));
  const readModel = new ConfigReadModel({
    db: t.db,
    configs: testConfigStore(t.db, home, new KeyedMutex()),
  });
  svc = new CredentialService({
    db: t.db,
    vault: new Vault("t".repeat(40)),
    accounts: new ChatgptAccounts({ drive, aclDrive: drive }),
    agyAccounts: new AgyAccounts({ drive }),
    harnesses,
    readModel,
    runtimes: {
      credentialReplaced: () => {},
      requestRestart: async (id: string) => void restarts.push(id),
    } as never,
    inbox: testInbox(t.db, new EventStore(t.db), {
      publishAll: () => {},
      publishToUser: () => {},
    }),
    now: () => new Date(),
    onGoogleSignedIn: () => signedIn(),
    signInLost: {
      raise: async (kind, accountKey, found) => {
        raised.push([kind, accountKey]);
        await lost.raise(kind, accountKey, found);
      },
    },
  });
  const lost = new SignInLost({
    db: t.db,
    drive,
    inbox: testInbox(t.db, new EventStore(t.db), { publishAll: () => {}, publishToUser: () => {} }),
    carriers: async () => [],
    now: () => new Date(),
    refresh: () => undefined,
    log: { info: () => {} },
  });
});
afterAll(() => t.close());
beforeEach(() => {
  status = "ok";
  during = undefined;
  checked.length = 0;
  signedIn = async () => {};
});

async function rowOf(name: string) {
  const [row] = await t.db
    .select()
    .from(schema.credentials)
    .where(eq(schema.credentials.name, name));
  if (!row) throw new Error(`no credential ${name}`);
  return row;
}
const fileOf = async (key: string) => (await drive.read(agyAccountTokenFile(key)))?.body;

test("a google sign-in stores the row (no value) and the token file under the account folder", async () => {
  const r = await svc.fromGoogleSignIn({
    userId: "u-or",
    accountKey: KEY,
    email: EMAIL,
    bytes: token("one"),
  });
  expect(r).toMatchObject({
    outcome: "added",
    credential: { name: NAME, harness: "antigravity", kind: "google", rejected: false },
  });
  expect(await rowOf(NAME)).toMatchObject({
    harness: "antigravity",
    kind: "google",
    accountKey: KEY,
    valueEnc: null,
    createdBy: "u-or",
  });
  expect(agyAccountTokenFile(KEY)).toBe(
    `/accounts/antigravity/${KEY}/.gemini/antigravity-cli/antigravity-oauth-token-unified`,
  );
  expect((await fileOf(KEY))?.equals(token("one"))).toBe(true);
});

test("the name defaults to the email; the email is in no other column", async () => {
  expect(googleName(EMAIL)).toBe(NAME);
  expect(googleName("9@x.io")).toBe("x-io");
  expect(googleName(`${"a".repeat(60)}@example.com`)).toHaveLength(37);
  const row = await rowOf(NAME);
  const { name: _name, ...rest } = row;
  const text = JSON.stringify(rest).toLowerCase();
  expect(text).not.toContain("person.name");
  expect(text).not.toContain("example.com");
  expect(text).not.toContain("person-name");
});

test("adding the same account again → duplicate with the first name; file unchanged", async () => {
  const before = await drive.stat(agyAccountTokenFile(KEY));
  const r = await svc.fromGoogleSignIn({
    userId: "u-or",
    accountKey: KEY,
    email: EMAIL.toLowerCase(),
    bytes: token("two"),
  });
  expect(r).toEqual({ duplicate: NAME });
  expect((await fileOf(KEY))?.equals(token("one"))).toBe(true);
  expect((await drive.stat(agyAccountTokenFile(KEY)))?.etag).toBe(before?.etag);
  const rows = await t.db
    .select()
    .from(schema.credentials)
    .where(eq(schema.credentials.accountKey, KEY));
  expect(rows).toHaveLength(1);
});

test("sign in again replaces the file, keeps the row and clears lost", async () => {
  const agent = await seedConfigAgent(t.db, home, {
    handle: "gem",
    yaml: `harness: antigravity\nrunner: this-machine-host\ncredential: ${NAME}\n`,
  });
  const before = await rowOf(NAME);
  await t.db
    .update(schema.credentials)
    .set({ rejectedAt: new Date(), lastError: GOOGLE_SIGN_IN_LOST })
    .where(eq(schema.credentials.name, NAME));
  restarts.length = 0;
  const r = await svc.fromGoogleSignIn({
    userId: "u-or",
    accountKey: KEY,
    email: EMAIL,
    bytes: token("three"),
    replace: NAME,
  });
  expect(r).toMatchObject({ outcome: "updated", credential: { name: NAME, rejected: false } });
  const after = await rowOf(NAME);
  expect(after.id).toBe(before.id);
  expect(after).toMatchObject({ rejectedAt: null, lastError: null, accountKey: KEY });
  expect((await fileOf(KEY))?.equals(token("three"))).toBe(true);
  expect(restarts).toEqual([agent.id]);
});

test.each(["a first sign-in", "a sign in again"])(
  "%s is followed by writing the accounts' lists, outside the account's lock",
  async (which) => {
    const email = `lists-${randomUUID().slice(0, 8)}@example.com`;
    const accountKey = agyAccountKey(email);
    const signIn = (replace?: string) =>
      svc.fromGoogleSignIn({
        userId: "u-or",
        accountKey,
        email,
        bytes: token("lists"),
        ...(replace ? { replace } : {}),
      });
    const name = googleName(email);
    if (which === "a sign in again") await signIn();
    const seen: { saved: boolean; stored: boolean; lockFree: unknown }[] = [];
    signedIn = async () => {
      const [lock] =
        await t.sql`select pg_try_advisory_xact_lock(hashtext(${`google:${accountKey}`})) as free`;
      // The lists are read from the credential's row, so it has to be there by now.
      const rows = await t.db
        .select()
        .from(schema.credentials)
        .where(eq(schema.credentials.accountKey, accountKey));
      seen.push({
        saved: (await fileOf(accountKey)) !== undefined,
        stored: rows.length === 1,
        lockFree: lock?.free,
      });
    };

    await signIn(which === "a sign in again" ? name : undefined);

    expect(seen).toEqual([{ saved: true, stored: true, lockFree: true }]);
  },
);

test("a sign-in whose lists can't be written still succeeds", async () => {
  signedIn = async () => {
    throw new Error("the drive is down");
  };
  const email = `down-${randomUUID().slice(0, 8)}@example.com`;
  const r = await svc.fromGoogleSignIn({
    userId: "u-or",
    accountKey: agyAccountKey(email),
    email,
    bytes: token("down"),
  });
  expect(r).toMatchObject({ outcome: "added" });
});

test("sign in again as another Google account is refused and re-keys nothing", async () => {
  const other = agyAccountKey("someone@example.com");
  await expect(
    svc.fromGoogleSignIn({
      userId: "u-or",
      accountKey: other,
      email: "someone@example.com",
      bytes: token("x"),
      replace: NAME,
    }),
  ).resolves.toEqual({ mismatch: true });
  expect((await rowOf(NAME)).accountKey).toBe(KEY);
  expect(await drive.stat(agyAccountFolder(other))).toBeUndefined();
});

test("a second account whose default name is taken gets a free one", async () => {
  const key = agyAccountKey("person.name@example.com.");
  const r = await svc.fromGoogleSignIn({
    userId: "u-or",
    accountKey: key,
    email: "person.name@example.com.",
    bytes: token("b"),
  });
  expect(r).toMatchObject({ outcome: "added", credential: { name: `${NAME}-2` } });
});

test("a Google credential can't be created or replaced with a pasted value (sign-in only)", async () => {
  for (const call of [
    () =>
      svc.create(
        { name: "g-paste", harness: "antigravity", kind: "google", value: KEY, expiresAt: null },
        SYSTEM,
      ),
    () => svc.replace(NAME, KEY, SYSTEM),
  ])
    await expect(call()).rejects.toMatchObject({
      status: 400,
      code: "credential_sign_in_only",
      message: "Google accounts are added by signing in.",
    });
  expect(checked).toEqual([]);
  expect(await svc.nameTaken("g-paste")).toBe(false);
});

test("Verify runs the status check by account key: ok verifies, lost marks it, failed marks nothing", async () => {
  status = "lost";
  let c = await svc.reverify(NAME, SYSTEM);
  expect(checked).toEqual([KEY]);
  expect(c).toMatchObject({ rejected: true, lastError: GOOGLE_SIGN_IN_LOST });
  expect(raised).toEqual([["google", KEY]]);
  status = "ok";
  c = await svc.reverify(NAME, SYSTEM);
  expect(c).toMatchObject({ rejected: false, lastError: null });
  status = "failed";
  c = await svc.reverify(NAME, SYSTEM);
  expect(c).toMatchObject({ rejected: false, lastError: "Couldn't reach Google. Try again." });
});

test("Verify of an account file the drive refuses changes nothing, also of a sign-in marked lost", async () => {
  const marks = [
    { rejectedAt: new Date(), lastError: GOOGLE_SIGN_IN_LOST },
    { rejectedAt: null, lastError: null },
  ];
  for (const mark of marks) {
    await t.db.update(schema.credentials).set(mark).where(eq(schema.credentials.name, NAME));
    const before = await rowOf(NAME);
    raised.length = 0;
    status = "refused";
    await expect(svc.reverify(NAME, SYSTEM)).rejects.toMatchObject({
      status: 422,
      code: "credential_unverifiable",
      message: "Couldn't reach Google. Try again.",
    });
    expect(await rowOf(NAME)).toEqual(before);
    expect(raised).toEqual([]);
  }
});

test("a sign-in again whose account file the drive refuses fails and changes nothing", async () => {
  const [before, file] = [await rowOf(NAME), await fileOf(KEY)];
  restarts.length = 0;
  await drive.write("/elsewhere/x/f", Buffer.from("x"));
  await drive.link(agyAccountFolder(KEY), "/elsewhere/x");
  await expect(
    svc.fromGoogleSignIn({
      userId: "u-or",
      accountKey: KEY,
      email: EMAIL,
      bytes: token("refused"),
      replace: NAME,
    }),
  ).rejects.toThrow("Could not store the Google sign-in.");
  await drive.unlink(agyAccountFolder(KEY));
  expect(await rowOf(NAME)).toEqual(before);
  expect(await fileOf(KEY)).toEqual(file);
  expect(restarts).toEqual([]);
});

test("Verify's lost verdict on a file a sign-in again has replaced marks nothing", async () => {
  status = "lost";
  during = async () => {
    await drive.write(agyAccountTokenFile(KEY), token("signed-in-again"));
  };
  const c = await svc.reverify(NAME, SYSTEM);
  expect(c).toMatchObject({ rejected: false });
  expect(await rowOf(NAME)).toMatchObject({ rejectedAt: null });
  expect((await rowOf(NAME)).lastError).not.toBe(GOOGLE_SIGN_IN_LOST);
});

test("deleting an unused Google credential removes its account folder", async () => {
  const key = agyAccountKey("person.name@example.com.");
  await svc.remove(`${NAME}-2`, SYSTEM, A_HUMAN);
  expect(await drive.stat(agyAccountFolder(key))).toBeUndefined();
  expect(await drive.stat(agyAccountFolder(KEY))).toBeDefined();
});

// T-23 spec §16 M3 (Task 5): a Google sign-in is its adder's own; API keys stay shared.
describe("who can use a google sign-in", () => {
  const KEYS_NAME = "team-key";
  const kits = {
    validNames: async () => new Set<string>(),
    indexedValidNames: async () => new Set<string>(),
  };
  const orViewer = { kind: "human", userId: "u-or" } as const;
  const samViewer = { kind: "human", userId: "u-sam" } as const;
  /** What saving agent.yaml naming `credential` for an agent whose owner is `owner` finds wrong. */
  const saveIssues = async (credential: string, owner: string | null) =>
    validateConfigWrite({
      target: "agent",
      persistent: true,
      before: null,
      after: {
        yaml: { harness: "antigravity", runner: "this-machine-docker", credential },
        settings: {},
        mcp: { mcpServers: {} },
      },
      actor: { kind: "human", ref: "k7x2m9qd", handle: "or" },
      handle: "dev",
      ownerId: owner,
      refs: await configRefs(t.db, kits, "write"),
      localKits: new Set(),
      runners: thisMachineTestRunners(),
    }).map((i) => i.message);

  beforeAll(async () => {
    await seedTestUser(t.db, "sam");
    await t.db.insert(schema.credentials).values({
      id: randomUUID(),
      name: KEYS_NAME,
      harness: "antigravity",
      kind: "api_key",
      valueEnc: new Vault("t".repeat(40)).seal("AIza-fake", "x"),
      createdBy: "u-or",
    });
  });

  test("the refusal is the CPO's line", () => {
    expect(GOOGLE_CREDENTIAL_NOT_YOURS("work")).toBe(
      "work is a Google sign-in another person added. Pick one of your own.",
    );
  });

  // CPO 8: Settings › Credentials shows everyone's Google sign-ins (admins need to see what exists); only pickers hide them.
  test("everyone's list shows my google credential, with who added it", async () => {
    const names = async (v: Viewer) => (await svc.list(v)).map((c) => c.name);
    expect(await names(orViewer)).toContain(NAME);
    expect(await names(samViewer)).toContain(NAME);
    expect(await names(SYSTEM)).toContain(NAME);
    const mine = (await svc.list(samViewer)).find((c) => c.name === NAME);
    expect(mine?.addedBy).toEqual({ id: "u-or", name: "Or" });
    expect((await svc.list(samViewer)).find((c) => c.name === KEYS_NAME)?.addedBy).toEqual({
      id: "u-or",
      name: "Or",
    });
  });

  test("another user's picker list hides my google credential", async () => {
    const names = async (v: Viewer) => (await svc.listUsable(v)).map((c) => c.name);
    expect(await names(orViewer)).toContain(NAME);
    expect(await names(samViewer)).not.toContain(NAME);
    expect(await names(samViewer)).toContain(KEYS_NAME);
    expect(await names(SYSTEM)).toContain(NAME);
    // An agent's picker is its owner's: an agent of Or's sees it, one of Sam's doesn't.
    const orsAgent = await seedConfigAgent(t.db, home, { handle: "ors-dev", reportsTo: "u-or" });
    const samsAgent = await seedConfigAgent(t.db, home, { handle: "sams-dev", reportsTo: "u-sam" });
    const agentViewer = (id: string): Viewer => ({ kind: "agent", agentId: id, actsFor: null });
    expect(await names(agentViewer(orsAgent.id))).toContain(NAME);
    expect(await names(agentViewer(samsAgent.id))).not.toContain(NAME);
    expect(await names(agentViewer(samsAgent.id))).toContain(KEYS_NAME);
  });

  test("only the person who added a google sign-in can sign in again", async () => {
    await expect(
      svc.fromGoogleSignIn({
        userId: "u-sam",
        accountKey: KEY,
        email: EMAIL,
        bytes: token("sams"),
        replace: NAME,
      }),
    ).rejects.toMatchObject({ status: 403, code: "credential_not_yours" });
    expect((await fileOf(KEY))?.equals(token("sams"))).toBe(false);
  });

  // CPO 9: the same account added by someone else names that person, not the credential.
  test("another user adding the same account → duplicate naming the adder; nothing written", async () => {
    const before = await drive.stat(agyAccountTokenFile(KEY));
    const r = await svc.fromGoogleSignIn({
      userId: "u-sam",
      accountKey: KEY,
      email: EMAIL,
      bytes: token("sam"),
    });
    expect(r).toEqual({ duplicate: NAME, addedBy: "Or" });
    expect((await drive.stat(agyAccountTokenFile(KEY)))?.etag).toBe(before?.etag);
  });

  test("saving an agent of another user with my google credential is refused", async () => {
    expect(await saveIssues(NAME, "u-sam")).toEqual([GOOGLE_CREDENTIAL_NOT_YOURS(NAME)]);
    expect(await saveIssues(NAME, "u-or")).toEqual([]);
  });

  test("the start check refuses it too", async () => {
    const row = await rowOf(NAME);
    expect(googleOwnerIssue(row, "u-sam")).toBe(GOOGLE_CREDENTIAL_NOT_YOURS(NAME));
    expect(googleOwnerIssue(row, "u-or")).toBeNull();
  });

  // credentials.created_by is ON DELETE SET NULL: a sign-in whose adder is gone is nobody's, never everyone's.
  const ORPHAN = "orphan-google";
  test("a google sign-in with no recorded adder is nobody's: hidden, refused at save and at start", async () => {
    await t.db.insert(schema.credentials).values({
      id: randomUUID(),
      name: ORPHAN,
      harness: "antigravity",
      kind: "google",
      valueEnc: null,
      accountKey: agyAccountKey("orphan@example.com"),
      createdBy: null,
    });
    // Listed in Settings (with no adder to name), but in nobody's picker.
    const listed = (await svc.list(samViewer)).find((c) => c.name === ORPHAN);
    expect(listed?.addedBy).toBeNull();
    const names = async (v: Viewer) => (await svc.listUsable(v)).map((c) => c.name);
    expect(await names(orViewer)).not.toContain(ORPHAN);
    expect(await names(samViewer)).not.toContain(ORPHAN);
    // An agent with no resolvable owner sees no sign-in with no adder either.
    expect(await names({ kind: "agent", agentId: "a1", actsFor: null })).not.toContain(ORPHAN);
    expect(await names(SYSTEM)).toContain(ORPHAN);
    // Adding its account again: nobody to name.
    await expect(
      svc.fromGoogleSignIn({
        userId: "u-or",
        accountKey: agyAccountKey("orphan@example.com"),
        email: "orphan@example.com",
        bytes: token("orphan"),
      }),
    ).resolves.toEqual({ duplicate: ORPHAN, addedBy: null });
    // Nobody can sign it in again.
    await expect(
      svc.fromGoogleSignIn({
        userId: "u-or",
        accountKey: agyAccountKey("orphan@example.com"),
        email: "orphan@example.com",
        bytes: token("orphan"),
        replace: ORPHAN,
      }),
    ).rejects.toMatchObject({ status: 403, code: "credential_not_yours" });
    expect(await saveIssues(ORPHAN, "u-or")).toEqual([GOOGLE_CREDENTIAL_NOT_YOURS(ORPHAN)]);
    expect(googleOwnerIssue(await rowOf(ORPHAN), "u-or")).toBe(GOOGLE_CREDENTIAL_NOT_YOURS(ORPHAN));
  });

  test("an agent whose owner can't be resolved can't use a google sign-in", async () => {
    expect(await saveIssues(NAME, null)).toEqual([GOOGLE_CREDENTIAL_NOT_YOURS(NAME)]);
    expect(googleOwnerIssue(await rowOf(NAME), null)).toBe(GOOGLE_CREDENTIAL_NOT_YOURS(NAME));
    // An API key doesn't need an owner.
    expect(await saveIssues(KEYS_NAME, null)).toEqual([]);
    expect(googleOwnerIssue(await rowOf(KEYS_NAME), null)).toBeNull();
  });

  test("api keys stay shared", async () => {
    expect((await svc.listUsable(samViewer)).map((c) => c.name)).toContain(KEYS_NAME);
    expect(await saveIssues(KEYS_NAME, "u-sam")).toEqual([]);
    expect(googleOwnerIssue(await rowOf(KEYS_NAME), "u-sam")).toBeNull();
  });
});
