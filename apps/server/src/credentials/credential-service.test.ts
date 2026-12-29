import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { schema } from "@brownie/db";
import { createCredentialBodySchema, type ServerMessage } from "@brownie/shared";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { ConfigReadModel } from "../agents/config-read-model.ts";
import { EventStore } from "../agents/event-store.ts";
import { seedConfigAgent, testConfigStore } from "../agents/testing/config-agents.ts";
import { ev, FakeDriver } from "../agents/testing/fake-driver.ts";
import { ConfigDocuments } from "../config-docs/documents.ts";
import { Vault } from "../crypto/vault.ts";
import { accountFile, accountFolder } from "../drive/layout.ts";
import { createFakeDrive } from "../drive/testing/fake-drive.ts";
import { FIELD_MSG } from "../field-messages.ts";
import { AgyAccounts } from "../harnesses/antigravity/sign-in/accounts.ts";
import { createClaudeAdapter } from "../harnesses/claude/index.ts";
import { codexCredentialHooks } from "../harnesses/codex/adapter.ts";
import { ChatgptAccounts } from "../harnesses/codex/sign-in/accounts.ts";
import { createHarnessRegistry } from "../harnesses/registry.ts";
import type { VerifyResult } from "../harnesses/types.ts";
import { testInbox } from "../inbox/testing.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { createTestDb } from "../test/helpers.ts";
import { A_HUMAN, seedTestUser } from "../test/principals.ts";
import { KeyedMutex } from "../workspace/lock.ts";
import { CredentialService } from "./credential-service.ts";

let t: Awaited<ReturnType<typeof createTestDb>>;
let home: string;
const drive = createFakeDrive();
const vault = new Vault("t".repeat(40));
let result: VerifyResult = { ok: true };
const seen: string[] = [];
const harnesses = createHarnessRegistry(
  [
    createClaudeAdapter({
      bins: { host: "claude", docker: "claude" },
      driver: new FakeDriver(),
      verifyDriver: new FakeDriver(),
    }),
  ],
  {
    claude: {
      verifyCredential: async (_k, v) => {
        seen.push(v);
        return result;
      },
    },
  },
);
let svc: CredentialService;
let baseDeps: ConstructorParameters<typeof CredentialService>[0];
const restarts: string[] = [];
const resets: string[] = [];
const restartChanges: string[][] = [];
const failRestart = new Set<string>();
const warns: { obj: object; msg: string }[] = [];
const published: ServerMessage[] = [];

beforeAll(async () => {
  t = await createTestDb();
  await seedTestUser(t.db, "or");
  home = mkdtempSync(path.join(tmpdir(), "credentials-"));
  const readModel = new ConfigReadModel({
    db: t.db,
    configs: testConfigStore(t.db, home, new KeyedMutex()),
  });
  const runtimes = {
    credentialReplaced: (id: string) => void resets.push(id),
    requestRestart: async (id: string, o?: { changes?: string[] }) => {
      if (failRestart.has(id)) throw new Error("boom");
      restartChanges.push(o?.changes ?? []);
      restarts.push(id);
    },
  };
  baseDeps = {
    db: t.db,
    vault,
    accounts: new ChatgptAccounts({ drive, aclDrive: drive }),
    agyAccounts: new AgyAccounts({ drive }),
    harnesses,
    readModel,
    runtimes: runtimes as never,
    inbox: testInbox(t.db, new EventStore(t.db), {
      publishAll: (m) => void published.push(m),
      publishToUser: (_u, m) => void published.push(m),
    }),
    now: () => new Date(),
    log: { warn: (obj, msg) => void warns.push({ obj, msg }) },
  } as ConstructorParameters<typeof CredentialService>[0];
  svc = new CredentialService(baseDeps);
});
afterAll(() => t.close());

const TOKEN = "sk-ant-oat01-SECRET-TOKEN-VALUE";

test("create stores a sealed value; list never contains it", async () => {
  result = { ok: true };
  const c = await svc.create(
    {
      name: "work",
      harness: "claude",
      kind: "oauth_token",
      value: TOKEN,
      expiresAt: null,
    },
    SYSTEM,
  );
  expect(c).toMatchObject({
    name: "work",
    harness: "claude",
    kind: "oauth_token",
    lastError: null,
    usedBy: [],
  });
  expect(c.lastVerifiedAt).toEqual(expect.any(String));
  const row = await rowOf("work");
  expect((row.valueEnc as Buffer).includes(Buffer.from(TOKEN))).toBe(false);
  expect(vault.open(row.valueEnc as Buffer, `credentials:${row.id}`)).toBe(TOKEN);
  expect(JSON.stringify(await svc.list(SYSTEM))).not.toContain(TOKEN);
  expect(JSON.stringify(c)).not.toContain(TOKEN);
});

test("rejected → 422 credential_rejected and no row; unreachable → credential_unverifiable", async () => {
  result = { ok: false, kind: "rejected", message: "Claude rejected this token." };
  await expect(
    svc.create(
      {
        name: "bad",
        harness: "claude",
        kind: "oauth_token",
        value: "x",
        expiresAt: null,
      },
      SYSTEM,
    ),
  ).rejects.toMatchObject({
    status: 422,
    code: "credential_rejected",
    message: "Claude rejected this token.",
  });
  result = {
    ok: false,
    kind: "unreachable",
    message: FIELD_MSG.claudeUnreachable,
  };
  await expect(
    svc.create(
      {
        name: "bad",
        harness: "claude",
        kind: "oauth_token",
        value: "x",
        expiresAt: null,
      },
      SYSTEM,
    ),
  ).rejects.toMatchObject({
    status: 422,
    code: "credential_unverifiable",
  });
  expect((await svc.list(SYSTEM)).map((c) => c.name)).not.toContain("bad");
  result = { ok: true };
});

test("duplicate name → 409 credential_exists before any paid verification turn", async () => {
  seen.length = 0;
  await expect(
    svc.create(
      {
        name: "work",
        harness: "claude",
        kind: "oauth_token",
        value: "y",
        expiresAt: null,
      },
      SYSTEM,
    ),
  ).rejects.toMatchObject({
    status: 409,
    code: "credential_exists",
  });
  expect(seen).toEqual([]);
});

async function rowOf(name: string) {
  const [row] = await t.db
    .select()
    .from(schema.credentials)
    .where(eq(schema.credentials.name, name));
  if (!row) throw new Error(`no credential ${name}`);
  return row;
}

/** An agent whose agent.yaml names `credentialName` (or names none, inheriting the default, when null). */
async function agentUsing(handle: string, credentialName: string | null, archived = false) {
  const a = await seedConfigAgent(t.db, home, {
    handle,
    yaml: credentialName
      ? `harness: claude\nrunner: this-machine-host\ncredential: ${credentialName}\n`
      : "harness: claude\nrunner: this-machine-host\n",
    archived,
  });
  return a.id;
}

test("replace re-verifies, reseals and restarts each active user (not archived)", async () => {
  const a = await agentUsing("a", "work");
  const b = await agentUsing("b", "work");
  await agentUsing("c", "work", true);
  restarts.length = 0;
  restartChanges.length = 0;
  seen.length = 0;
  const r = await svc.replace("work", "new-token-value", SYSTEM);
  expect(seen).toEqual(["new-token-value"]);
  expect(r.lastError).toBeNull();
  expect(restarts.sort()).toEqual([a, b].sort());
  expect(restartChanges).toEqual([["credential changed"], ["credential changed"]]);
  const row = await rowOf("work");
  expect(vault.open(row.valueEnc as Buffer, `credentials:${row.id}`)).toBe("new-token-value");
});

test("replace with a rejected value keeps the old one and restarts nobody", async () => {
  result = { ok: false, kind: "rejected", message: "Claude rejected this token." };
  restarts.length = 0;
  await expect(svc.replace("work", "nope", SYSTEM)).rejects.toMatchObject({
    code: "credential_rejected",
  });
  expect(restarts).toEqual([]);
  const row = await rowOf("work");
  expect(vault.open(row.valueEnc as Buffer, `credentials:${row.id}`)).toBe("new-token-value");
  result = { ok: true };
});

test("replace on an unknown credential → 404", async () => {
  await expect(svc.replace("ghost", "v", SYSTEM)).rejects.toMatchObject({
    status: 404,
    code: "credential_not_found",
    message: "No credential named ghost.",
  });
});

test("reverify records lastVerifiedAt on success and lastError on failure; always returns the summary", async () => {
  result = { ok: false, kind: "rejected", message: "Claude rejected this token." };
  seen.length = 0;
  const bad = await svc.reverify("work", SYSTEM);
  expect(seen).toEqual(["new-token-value"]);
  expect(bad.lastError).toBe("Claude rejected this token.");
  result = { ok: true };
  const good = await svc.reverify("work", SYSTEM);
  expect(good.lastError).toBeNull();
  expect(good.lastVerifiedAt).toEqual(expect.any(String));
  expect((await svc.list(SYSTEM)).find((c) => c.name === "work")).toMatchObject({
    lastError: null,
  });
});

test("replace: one rejected restart doesn't abort the others and is logged by handle only", async () => {
  const a = await agentUsing("fa", "work");
  const b = await agentUsing("fb", "work");
  failRestart.add(a);
  restarts.length = 0;
  warns.length = 0;
  try {
    const r = await svc.replace("work", "newer-token-value", SYSTEM);
    expect(r.lastError).toBeNull();
  } finally {
    failRestart.clear();
  }
  expect(restarts).toContain(b);
  expect(restarts).not.toContain(a);
  expect(warns).toHaveLength(1);
  expect(warns[0]?.obj).toEqual({ handle: "fa" });
  expect(JSON.stringify(warns)).not.toContain("boom");
  await t.db
    .update(schema.agents)
    .set({ terminatedAt: new Date(), kind: "ephemeral" })
    .where(inArray(schema.agents.id, [a, b]));
});

test("reverify of an undecryptable value → readable 409, not a 500", async () => {
  result = { ok: true };
  await svc.create(
    {
      name: "broken",
      harness: "claude",
      kind: "api_key",
      value: "k",
      expiresAt: null,
    },
    SYSTEM,
  );
  await t.db
    .update(schema.credentials)
    .set({ valueEnc: Buffer.alloc(40, 1) })
    .where(eq(schema.credentials.name, "broken"));
  seen.length = 0;
  await expect(svc.reverify("broken", SYSTEM)).rejects.toMatchObject({
    status: 409,
    code: "credential_undecryptable",
    message: "Can't decrypt credential broken. Was BROWNIE_SECRET_KEY changed?",
  });
  expect(seen).toEqual([]);
});

test("remove while used → 409 with usedBy, archivedUsedBy and both sentences", async () => {
  await expect(svc.remove("work", SYSTEM, A_HUMAN)).rejects.toMatchObject({
    status: 409,
    code: "credential_in_use",
    message:
      "Used by @a, @b. Change their credential first. Archived agents @c still reference it. Edit them first.",
    extra: { usedBy: ["a", "b"], archivedUsedBy: ["c"] },
  });
});

test("remove: only-active and only-archived wording", async () => {
  result = { ok: true };
  await svc.create(
    {
      name: "solo",
      harness: "claude",
      kind: "api_key",
      value: "k",
      expiresAt: null,
    },
    SYSTEM,
  );
  await agentUsing("d", "solo");
  await expect(svc.remove("solo", SYSTEM, A_HUMAN)).rejects.toMatchObject({
    message: "Used by @d. Change their credential first.",
    extra: { usedBy: ["d"], archivedUsedBy: [] },
  });
  await svc.create(
    {
      name: "old",
      harness: "claude",
      kind: "api_key",
      value: "k",
      expiresAt: null,
    },
    SYSTEM,
  );
  await agentUsing("e", "old", true);
  await expect(svc.remove("old", SYSTEM, A_HUMAN)).rejects.toMatchObject({
    message: "Archived agents @e still reference it. Edit them first.",
  });
});

async function spawnedBy(handle: string, spawnerId: string, terminated = false) {
  const a = await seedConfigAgent(t.db, home, { handle, reportsTo: spawnerId, terminated });
  return a.id;
}

test("a terminated agent naming the credential never blocks its delete", async () => {
  result = { ok: true };
  await svc.create(
    {
      name: "gone",
      harness: "claude",
      kind: "api_key",
      value: "k",
      expiresAt: null,
    },
    SYSTEM,
  );
  await seedConfigAgent(t.db, home, {
    handle: "gone-t1",
    yaml: "harness: claude\nrunner: this-machine-host\ncredential: gone\n",
    terminated: true,
    reportsTo: await agentUsing("gone-lead", "elsewhere"),
  });
  await svc.remove("gone", SYSTEM, A_HUMAN);
  expect((await svc.list(SYSTEM)).map((c) => c.name)).not.toContain("gone");
});

test("#30: a live spawned user is named as its spawner, once, and restarts with it", async () => {
  result = { ok: true };
  await svc.create(
    {
      name: "lent",
      harness: "claude",
      kind: "api_key",
      value: "k",
      expiresAt: null,
    },
    SYSTEM,
  );
  const lead = await agentUsing("lead", "lent");
  const kidA = await spawnedBy("kid-a", lead);
  const kidB = await spawnedBy("kid-b", lead);
  await spawnedBy("kid-dead", lead, true);
  await expect(svc.remove("lent", SYSTEM, A_HUMAN)).rejects.toMatchObject({
    status: 409,
    code: "credential_in_use",
    message: "Used by @lead. Change their credential first.",
    extra: { usedBy: ["lead"], archivedUsedBy: [] },
  });
  restarts.length = 0;
  await svc.replace("lent", "k2", SYSTEM);
  expect(restarts.sort()).toEqual([lead, kidA, kidB].sort());
});

test("a credential used only through a spawner can't be deleted", async () => {
  result = { ok: true };
  await svc.create(
    {
      name: "pooled",
      harness: "claude",
      kind: "api_key",
      value: "k",
      expiresAt: null,
    },
    SYSTEM,
  );
  const boss = await agentUsing("boss", "pooled");
  await spawnedBy("boss-kid", boss);
  await expect(svc.remove("pooled", SYSTEM, A_HUMAN)).rejects.toMatchObject({
    status: 409,
    code: "credential_in_use",
    extra: { usedBy: ["boss"], archivedUsedBy: [] },
  });
});

/** A live spawned agent whose own agent.yaml names `credentialName` (copied from its profile at spawn). */
async function spawnedOwning(handle: string, spawnerId: string, credentialName: string) {
  const a = await seedConfigAgent(t.db, home, {
    handle,
    reportsTo: spawnerId,
    yaml: `harness: claude\nrunner: this-machine-host\ncredential: ${credentialName}\n`,
  });
  return a.id;
}

async function makeCredential(name: string) {
  result = { ok: true };
  await svc.create(
    { name, harness: "claude", kind: "api_key", value: "k", expiresAt: null },
    SYSTEM,
  );
}

test("a credential only a live spawned agent's own copy names can't be deleted", async () => {
  await makeCredential("own-copy");
  const lead = await agentUsing("own-lead", "own-lead-cred");
  await spawnedOwning("own-kid", lead, "own-copy");
  await expect(svc.remove("own-copy", SYSTEM, A_HUMAN)).rejects.toMatchObject({
    status: 409,
    code: "credential_in_use",
    extra: { usedBy: ["own-kid"], archivedUsedBy: [] },
  });
});

test("rotating restarts a child on its own credential, and not when only its spawner's rotates", async () => {
  await makeCredential("kid-own");
  await makeCredential("lead-own");
  const lead = await agentUsing("rot-lead", "lead-own");
  const kid = await spawnedOwning("rot-kid", lead, "kid-own");
  const follower = await spawnedBy("rot-follower", lead);
  restarts.length = 0;
  await svc.replace("kid-own", "k2", SYSTEM);
  expect(restarts).toEqual([kid]);
  restarts.length = 0;
  await svc.replace("lead-own", "k3", SYSTEM);
  expect(restarts.sort()).toEqual([lead, follower].sort());
});

test("usedBy of a spawner's credential doesn't list the lead for a child with its own", async () => {
  await makeCredential("lead-only");
  await makeCredential("kid-only");
  const lead = await agentUsing("ub-lead", "lead-only");
  await spawnedOwning("ub-kid", lead, "kid-only");
  const named = async (n: string) => (await svc.list(SYSTEM)).find((c) => c.name === n)?.usedBy;
  expect(await named("lead-only")).toEqual(["ub-lead"]);
  expect(await named("kid-only")).toEqual(["ub-kid"]);
});

test("a credential nobody names is deleted", async () => {
  result = { ok: true };
  await svc.create(
    {
      name: "nobody",
      harness: "claude",
      kind: "api_key",
      value: "k",
      expiresAt: null,
    },
    SYSTEM,
  );
  await agentUsing("picky-2", "work");
  await svc.remove("nobody", SYSTEM, A_HUMAN);
  expect((await svc.list(SYSTEM)).map((c) => c.name)).not.toContain("nobody");
});

test("remove when unused succeeds", async () => {
  await svc.create(
    {
      name: "spare",
      harness: "claude",
      kind: "api_key",
      value: "k",
      expiresAt: null,
    },
    SYSTEM,
  );
  await svc.remove("spare", SYSTEM, A_HUMAN);
  expect((await svc.list(SYSTEM)).map((c) => c.name)).not.toContain("spare");
  await expect(svc.remove("spare", SYSTEM, A_HUMAN)).rejects.toMatchObject({ status: 404 });
});

test("a failing verification run never logs or returns the value or raw output", async () => {
  const leak = `fatal: https://user:pw@example.com/x ${TOKEN}`;
  const driver = new FakeDriver();
  const real = createClaudeAdapter({
    bins: { host: "/x", docker: "/x" },
    driver,
    verifyDriver: driver,
    verifyTimeoutMs: 2000,
  });
  const logged: string[] = [];
  const spies = [
    vi.spyOn(process.stdout, "write").mockImplementation((c) => {
      logged.push(String(c));
      return true;
    }),
    vi.spyOn(process.stderr, "write").mockImplementation((c) => {
      logged.push(String(c));
      return true;
    }),
    vi.spyOn(console, "log").mockImplementation((...a) => void logged.push(a.join(" "))),
    vi.spyOn(console, "error").mockImplementation((...a) => void logged.push(a.join(" "))),
  ];
  try {
    const p = real.verifyCredential("oauth_token", TOKEN);
    await vi.waitFor(() => expect(driver.starts.length).toBe(1));
    driver.last.emit(
      ev.session(),
      { type: "error", source: "api", message: leak, detail: leak },
      ev.end({ isError: true }),
    );
    const out = await p;
    expect(out.ok).toBe(false);
    expect(JSON.stringify(out)).not.toContain(TOKEN);
    expect(JSON.stringify(out)).not.toContain("user:pw@");
  } finally {
    for (const s of spies) s.mockRestore();
  }
  expect(logged.join("\n")).not.toContain(TOKEN);
  expect(logged.join("\n")).not.toContain("user:pw@");
});

test("create stores expiresAt; paste passes null", async () => {
  result = { ok: true };
  const c = await svc.create(
    {
      name: "w-exp",
      harness: "claude",
      kind: "oauth_token",
      value: "sk-ant-oat01-SYNTHETICxxxxxxxxxxxxxxxx",
      expiresAt: new Date("2027-11-12T00:00:00Z"),
    },
    SYSTEM,
  );
  expect(c.expiresAt).toBe("2027-11-12T00:00:00.000Z");
  expect(c.rejected).toBe(false);
  const pasted = await svc.create(
    {
      name: "w-paste",
      harness: "claude",
      kind: "oauth_token",
      value: "p",
      expiresAt: null,
    },
    SYSTEM,
  );
  expect(pasted.expiresAt).toBeNull();
});

test("insertVerified never calls the verifier, seals the value and rejects a duplicate name", async () => {
  const before = seen.length;
  const summary = await svc.insertVerified(
    {
      name: "w-iv",
      harness: "claude",
      kind: "oauth_token",
      value: "v",
      expiresAt: null,
    },
    SYSTEM,
  );
  expect(seen.length).toBe(before);
  const row = await rowOf("w-iv");
  expect(vault.open(row.valueEnc as Buffer, `credentials:${row.id}`)).toBe("v");
  expect(JSON.stringify(summary)).not.toContain('"v"');
  await expect(
    svc.insertVerified(
      {
        name: "w-iv",
        harness: "claude",
        kind: "oauth_token",
        value: "v2",
        expiresAt: null,
      },
      SYSTEM,
    ),
  ).rejects.toMatchObject({ status: 409, code: "credential_exists" });
  expect(seen.length).toBe(before);
});

test("replaceVerified keeps the id, sets expiry, clears notified/rejected and publishes inbox_changed", async () => {
  result = { ok: true };
  const c = await svc.create(
    {
      name: "w-rv",
      harness: "claude",
      kind: "oauth_token",
      value: "a",
      expiresAt: null,
    },
    SYSTEM,
  );
  const row = await rowOf("w-rv");
  await t.db
    .update(schema.credentials)
    .set({ expiryNotifiedAt: new Date(), rejectedAt: new Date() })
    .where(eq(schema.credentials.id, row.id));
  published.length = 0;
  const r = await svc.replaceVerified(
    row.id,
    "b",
    { expiresAt: new Date("2028-01-01T00:00:00Z") },
    SYSTEM,
  );
  expect(r.name).toBe(c.name);
  expect(r.expiresAt).toBe("2028-01-01T00:00:00.000Z");
  const after = await rowOf("w-rv");
  expect(after.id).toBe(row.id);
  expect(after.expiryNotifiedAt).toBeNull();
  expect(after.rejectedAt).toBeNull();
  expect(published).toContainEqual({ type: "inbox_changed" });
});

test("remove publishes inbox_changed when its expiry notice was sent (the notice cascades away), nothing otherwise", async () => {
  result = { ok: true };
  for (const name of ["rm-notified", "rm-quiet"])
    await svc.create(
      { name, harness: "claude", kind: "oauth_token", value: "a", expiresAt: null },
      SYSTEM,
    );
  await t.db
    .update(schema.credentials)
    .set({ expiryNotifiedAt: new Date() })
    .where(eq(schema.credentials.id, (await rowOf("rm-notified")).id));
  published.length = 0;
  await svc.remove("rm-quiet", SYSTEM, A_HUMAN);
  expect(published).toEqual([]);
  await svc.remove("rm-notified", SYSTEM, A_HUMAN);
  expect(published).toEqual([{ type: "inbox_changed" }]);
});

test("replaceVerified publishes nothing when no expiry notice was sent", async () => {
  const row = await rowOf("w-rv");
  published.length = 0;
  await svc.replaceVerified(row.id, "c", { expiresAt: null }, SYSTEM);
  expect(published).toEqual([]);
});

test("replaceVerified on a deleted id is 404", async () => {
  await expect(
    svc.replaceVerified("missing", "b", { expiresAt: null }, SYSTEM),
  ).rejects.toMatchObject({
    code: "credential_not_found",
  });
});

test("byName and nameTaken", async () => {
  expect(await svc.nameTaken("w-rv")).toBe(true);
  expect(await svc.nameTaken("nope-xyz")).toBe(false);
  expect(await svc.byName("w-rv")).toMatchObject({
    name: "w-rv",
    kind: "oauth_token",
  });
  expect(await svc.byName("nope-xyz")).toBeUndefined();
});

test("reverify sets rejected_at on rejected, clears on ok, leaves it on unreachable", async () => {
  result = { ok: true };
  await svc.create(
    {
      name: "w-rj",
      harness: "claude",
      kind: "oauth_token",
      value: "a",
      expiresAt: null,
    },
    SYSTEM,
  );
  result = { ok: false, kind: "rejected", message: "Claude rejected this token." };
  const bad = await svc.reverify("w-rj", SYSTEM);
  expect(bad.rejected).toBe(true);
  const rejectedAt = (await rowOf("w-rj")).rejectedAt;
  expect(rejectedAt).not.toBeNull();
  result = { ok: false, kind: "unreachable", message: FIELD_MSG.claudeUnreachable };
  const unreachable = await svc.reverify("w-rj", SYSTEM);
  expect(unreachable.lastError).toBe(FIELD_MSG.claudeUnreachable);
  expect((await rowOf("w-rj")).rejectedAt).toEqual(rejectedAt);
  result = { ok: true };
  const good = await svc.reverify("w-rj", SYSTEM);
  expect(good.rejected).toBe(false);
  expect((await rowOf("w-rj")).rejectedAt).toBeNull();
});

test("a Codex api_key is verified with GET /v1/models and stored in the vault; its value is never returned", async () => {
  const KEY = "sk-test-FAKE-service";
  const calls: { url: string; auth: string | null }[] = [];
  const codexFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), auth: new Headers(init?.headers).get("authorization") });
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  const claude = harnesses.get("claude");
  const reg = createHarnessRegistry([
    claude,
    {
      ...claude,
      id: "codex",
      credentialKinds: ["api_key"],
      ...codexCredentialHooks({ fetch: codexFetch }),
    },
  ]);
  const codexSvc = new CredentialService({ ...baseDeps, harnesses: reg });
  const made = await codexSvc.create(
    {
      name: "codex-key",
      harness: "codex",
      kind: "api_key",
      value: KEY,
      expiresAt: null,
    },
    SYSTEM,
  );
  expect(JSON.stringify(made)).not.toContain(KEY);
  expect(calls).toEqual([{ url: "https://api.openai.com/v1/models", auth: `Bearer ${KEY}` }]);
  const row = await rowOf("codex-key");
  expect(row).toMatchObject({ harness: "codex", kind: "api_key" });
  expect((row.valueEnc as Buffer).includes(Buffer.from(KEY))).toBe(false);
  expect(vault.open(row.valueEnc as Buffer, `credentials:${row.id}`)).toBe(KEY);
});

test("a Codex key OpenAI rejects is refused and nothing is stored", async () => {
  const claude = harnesses.get("claude");
  const reg = createHarnessRegistry([
    claude,
    {
      ...claude,
      id: "codex",
      ...codexCredentialHooks({
        fetch: (async () => new Response("no", { status: 401 })) as typeof fetch,
      }),
    },
  ]);
  const codexSvc = new CredentialService({ ...baseDeps, harnesses: reg });
  await expect(
    codexSvc.create(
      {
        name: "bad-key",
        harness: "codex",
        kind: "api_key",
        value: "sk-test-FAKE-bad",
        expiresAt: null,
      },
      SYSTEM,
    ),
  ).rejects.toMatchObject({ status: 422 });
  expect(
    await t.db.select().from(schema.credentials).where(eq(schema.credentials.name, "bad-key")),
  ).toEqual([]);
});

test("the create body refuses a Codex oauth_token (400 by schema)", () => {
  const r = createCredentialBodySchema.safeParse({
    name: "x",
    harness: "codex",
    kind: "oauth_token",
    value: "sk-test-FAKE",
  });
  expect(r.success).toBe(false);
});

async function mkCred(name: string) {
  result = { ok: true };
  await svc.create(
    { name, harness: "claude", kind: "api_key", value: "k", expiresAt: null },
    SYSTEM,
  );
}

async function profileNaming(name: string, credential: string, opts: { unparsed?: boolean } = {}) {
  const raw = `harness: claude\ncredential: ${credential}\n`;
  await new ConfigDocuments(t.db).write({ kind: "profile", id: name }, { "profile.yaml": raw });
  await t.db.insert(schema.profiles).values({
    name,
    config: opts.unparsed
      ? null
      : ({ harness: "claude", credential, bundledSkills: [] } as unknown as never),
    issues: [],
    valid: !opts.unparsed,
  });
}

test("deleting a credential only a profile names is refused with 409 and lists the profile", async () => {
  await mkCred("prof-only");
  await profileNaming("designer", "prof-only");
  await expect(svc.remove("prof-only", SYSTEM, A_HUMAN)).rejects.toMatchObject({
    status: 409,
    code: "credential_in_use",
    message: "Used by 1 profile. Switch them first.",
    extra: { usedBy: [], archivedUsedBy: [], profiles: ["designer"] },
  });
  expect(await rowOf("prof-only")).toBeTruthy();
});

test("a profile whose yaml is invalid still blocks the delete through its raw yaml", async () => {
  await mkCred("raw-named");
  await profileNaming("broken-prof", "raw-named", { unparsed: true });
  await expect(svc.remove("raw-named", SYSTEM, A_HUMAN)).rejects.toMatchObject({
    code: "credential_in_use",
    extra: { profiles: ["broken-prof"] },
  });
});

test("the in-use message names agents and counts profiles", async () => {
  await mkCred("shared");
  await agentUsing("dev", "shared");
  await agentUsing("lead2", "shared");
  await profileNaming("p-one", "shared");
  await profileNaming("p-two", "shared");
  await expect(svc.remove("shared", SYSTEM, A_HUMAN)).rejects.toMatchObject({
    message: "Used by @dev, @lead2 and 2 profiles. Switch them first.",
    extra: { usedBy: ["dev", "lead2"], profiles: ["p-one", "p-two"] },
  });
});

test("a credential's summary counts the profiles that name it", async () => {
  await mkCred("counted");
  await profileNaming("p-counted", "counted");
  const s = (await svc.list(SYSTEM)).find((c) => c.name === "counted");
  expect(s?.profilesUsing).toBe(1);
  expect((await svc.list(SYSTEM)).find((c) => c.name === "prof-only")?.profilesUsing).toBe(1);
});

const authBytes = (n: string) => Buffer.from(JSON.stringify({ tokens: { access_token: n } }));
const hasAccount = async (id: string) => (await drive.stat(accountFolder(id))) !== undefined;
const accountText = async (id: string) =>
  (await drive.read(accountFile(id)))?.body.toString("utf8");

test("a first ChatGPT sign-in writes the account file to the drive and adds a credential row", async () => {
  const r = await svc.fromChatgptSignIn({
    userId: "u-or",
    name: "chat-a",
    accountId: "acct-a",
    bytes: authBytes("one"),
  });
  expect(r.outcome).toBe("added");
  expect(r.credential).toMatchObject({ name: "chat-a", harness: "codex", kind: "chatgpt" });
  const row = await rowOf("chat-a");
  expect(row).toMatchObject({ accountKey: "acct-a", valueEnc: null });
  expect(await accountText("acct-a")).toBe(authBytes("one").toString("utf8"));
});

test("signing in again with the same account rewrites the file and updates the one row", async () => {
  const a = await agentUsing("chat-user", "chat-a");
  await t.db
    .update(schema.credentials)
    .set({ rejectedAt: new Date(), lastError: "x" })
    .where(eq(schema.credentials.name, "chat-a"));
  restarts.length = 0;
  const r = await svc.fromChatgptSignIn({
    userId: "u-or",
    accountId: "acct-a",
    bytes: authBytes("two-longer-value"),
  });
  expect(r.outcome).toBe("updated");
  expect(r.credential.rejected).toBe(false);
  expect(JSON.parse((await accountText("acct-a")) ?? "").tokens.access_token).toBe(
    "two-longer-value",
  );
  const rows = await t.db
    .select()
    .from(schema.credentials)
    .where(eq(schema.credentials.accountKey, "acct-a"));
  expect(rows).toHaveLength(1);
  expect(rows[0]?.rejectedAt).toBeNull();
  expect(restarts).toEqual([a]);
});

test("a sign-in again whose account file the drive refuses fails and changes nothing", async () => {
  await t.db
    .update(schema.credentials)
    .set({ rejectedAt: new Date(), lastError: "x" })
    .where(eq(schema.credentials.name, "chat-a"));
  const [before, file] = [await rowOf("chat-a"), await accountText("acct-a")];
  restarts.length = 0;
  await drive.write("/elsewhere/x/f", Buffer.from("x"));
  await drive.link(accountFolder("acct-a"), "/elsewhere/x");
  await expect(
    svc.fromChatgptSignIn({ userId: "u-or", accountId: "acct-a", bytes: authBytes("refused") }),
  ).rejects.toThrow("Could not store the ChatGPT sign-in.");
  await drive.unlink(accountFolder("acct-a"));
  expect(await rowOf("chat-a")).toEqual(before);
  expect(await accountText("acct-a")).toBe(file);
  expect(restarts).toEqual([]);
});

test("a shorter rewrite leaves no tail of the old bytes", async () => {
  await svc.fromChatgptSignIn({ userId: "u-or", accountId: "acct-a", bytes: authBytes("s") });
  expect(await accountText("acct-a")).toBe(authBytes("s").toString("utf8"));
});

test("a new ChatGPT name colliding with an existing credential is refused and leaves no folder", async () => {
  await expect(
    svc.fromChatgptSignIn({
      userId: "u-or",
      name: "work",
      accountId: "acct-b",
      bytes: authBytes("b"),
    }),
  ).rejects.toMatchObject({ status: 409, code: "credential_exists" });
  expect(await hasAccount("acct-b")).toBe(false);
});

test("a ChatGPT sign-in with no name gets a free default", async () => {
  const r = await svc.fromChatgptSignIn({
    userId: "u-or",
    accountId: "acct-c",
    bytes: authBytes("c"),
  });
  expect(r.credential.name).toBe("ChatGPT");
});

test("deleting an unused ChatGPT credential removes its account folder; one in use is refused", async () => {
  await expect(svc.remove("chat-a", SYSTEM, A_HUMAN)).rejects.toMatchObject({
    code: "credential_in_use",
  });
  expect(await hasAccount("acct-a")).toBe(true);
  await svc.remove("ChatGPT", SYSTEM, A_HUMAN);
  expect(await hasAccount("acct-c")).toBe(false);
  expect(await svc.nameTaken("ChatGPT")).toBe(false);
});

test("deleting a ChatGPT credential whose account folder can't be removed still succeeds and logs a fixed line", async () => {
  await svc.fromChatgptSignIn({
    userId: "u-or",
    name: "chat-stuck",
    accountId: "acct-stuck",
    bytes: authBytes("s"),
  });
  const warn = vi.fn();
  const failing = new CredentialService({
    ...baseDeps,
    accounts: {
      remove: async () => {
        throw new Error("EACCES acct-stuck");
      },
    } as unknown as ChatgptAccounts,
    log: { warn },
  });
  await failing.remove("chat-stuck", SYSTEM, A_HUMAN);
  expect(await svc.nameTaken("chat-stuck")).toBe(false);
  expect(warn).toHaveBeenCalled();
  expect(JSON.stringify(warn.mock.calls)).not.toContain("acct-stuck");
});

test("replacing with a different account is refused and re-keys nothing", async () => {
  await svc.fromChatgptSignIn({
    userId: "u-or",
    name: "chat-r",
    accountId: "acct-r",
    bytes: authBytes("r"),
  });
  await expect(
    svc.fromChatgptSignIn({
      userId: "u-or",
      replace: "chat-r",
      accountId: "acct-other",
      bytes: authBytes("o"),
    }),
  ).rejects.toMatchObject({
    status: 409,
    code: "credential_account_mismatch",
    message: "Sign in with the same ChatGPT account to replace this credential.",
  });
  expect((await rowOf("chat-r"))?.accountKey).toBe("acct-r");
  expect(await hasAccount("acct-other")).toBe(false);
  expect(await hasAccount("acct-r")).toBe(true);
});

test("replacing with the same account updates that credential", async () => {
  const r = await svc.fromChatgptSignIn({
    userId: "u-or",
    replace: "chat-r",
    accountId: "acct-r",
    bytes: authBytes("r2"),
  });
  expect(r).toMatchObject({ outcome: "updated", credential: { name: "chat-r" } });
});

test("replacing a credential that is not a ChatGPT sign-in is refused", async () => {
  await mkCred("plain-key");
  await expect(
    svc.fromChatgptSignIn({
      userId: "u-or",
      replace: "plain-key",
      accountId: "acct-p",
      bytes: authBytes("p"),
    }),
  ).rejects.toMatchObject({ status: 409, code: "credential_not_chatgpt" });
  expect(await hasAccount("acct-p")).toBe(false);
});

test("two concurrent sign-ins of the same account make one row", async () => {
  const [x, y] = await Promise.all([
    svc.fromChatgptSignIn({ userId: "u-or", accountId: "acct-race", bytes: authBytes("x") }),
    svc.fromChatgptSignIn({ userId: "u-or", accountId: "acct-race", bytes: authBytes("y") }),
  ]);
  expect([x.outcome, y.outcome].sort()).toEqual(["added", "updated"]);
  const rows = await t.db
    .select()
    .from(schema.credentials)
    .where(eq(schema.credentials.accountKey, "acct-race"));
  expect(rows).toHaveLength(1);
});

test("replace clears the old value's rate-limit pause and usage, bumps the generation, and resumes its agents", async () => {
  result = { ok: true };
  await svc.create(
    {
      name: "paused",
      harness: "claude",
      kind: "oauth_token",
      value: "old",
      expiresAt: null,
    },
    SYSTEM,
  );
  const before = await rowOf("paused");
  await t.db
    .update(schema.credentials)
    .set({
      rateLimitedUntil: new Date(Date.now() + 3_600_000),
      rateLimitExact: false,
      rlStatus: "rejected",
      rlType: "five_hour",
      rlUtilization: 1,
      rlResetsAt: new Date(Date.now() + 3_600_000),
      rlObservedAt: new Date(),
    })
    .where(eq(schema.credentials.id, before.id));
  resets.length = 0;
  const r = await svc.replace("paused", "new-value", SYSTEM);
  const after = await rowOf("paused");
  expect(after).toMatchObject({
    rateLimitedUntil: null,
    rateLimitExact: true,
    rlStatus: null,
    rlType: null,
    rlUtilization: null,
    rlResetsAt: null,
    rlObservedAt: null,
    generation: before.generation + 1,
  });
  expect(r.pausedUntil).toBeUndefined();
  expect(r.rateLimit).toBeNull();
  expect(resets).toEqual([before.id]);
});

test("a rejected replace leaves the pause alone", async () => {
  const before = await rowOf("paused");
  await t.db
    .update(schema.credentials)
    .set({ rateLimitedUntil: new Date(Date.now() + 3_600_000) })
    .where(eq(schema.credentials.id, before.id));
  result = { ok: false, kind: "rejected", message: "no" };
  resets.length = 0;
  await expect(svc.replace("paused", "bad", SYSTEM)).rejects.toBeDefined();
  expect((await rowOf("paused")).rateLimitedUntil).not.toBeNull();
  expect(resets).toEqual([]);
  result = { ok: true };
});

describe("vis rows 17-18: a Chief of Staff using a credential", () => {
  const handle = "or-chief-of-staff";
  let chief: string;
  let follower: string;
  beforeAll(async () => {
    await seedTestUser(t.db, "bea");
    await makeCredential("cos-cred");
    chief = await agentUsing(handle, "cos-cred");
    await t.db
      .update(schema.agents)
      .set({ chiefOfStaff: true, reportsTo: "u-or" })
      .where(eq(schema.agents.id, chief));
    // An agent the Chief of Staff spawned, on its spawner's credential: it shows as its spawner.
    follower = await spawnedBy("cos-follower", chief);
  });

  test.each([
    ["owner", { kind: "human", userId: "u-or" }, true],
    ["other human", { kind: "human", userId: "u-bea" }, false],
  ] as const)(
    "%s: the used-by and the refusal name it by handle: %s, else by its label; a new value restarts it",
    async (_who, viewer, sees) => {
      const listed = (await svc.list(viewer)).find((c) => c.name === "cos-cred");
      expect(listed?.usedBy).toEqual(sees ? [handle] : []);

      const err = await svc.remove("cos-cred", viewer, A_HUMAN).catch((e: unknown) => e);
      expect(err).toMatchObject({ status: 409, code: "credential_in_use" });
      const refusal = JSON.stringify({
        message: (err as Error).message,
        extra: (err as { extra: unknown }).extra,
      });
      expect(refusal.includes(handle)).toBe(sees);
      expect(refusal.includes("Or's Chief of Staff")).toBe(!sees);
      if (!sees)
        expect(err).toMatchObject({
          message: "Carried by: Or's Chief of Staff.",
          extra: { usedBy: [], archivedUsedBy: [], chiefsOfStaff: ["Or's Chief of Staff"] },
        });
      expect((await svc.list(SYSTEM)).some((c) => c.name === "cos-cred")).toBe(true);

      restarts.length = 0;
      await svc.replace("cos-cred", "k2", viewer);
      expect(restarts.sort()).toEqual([chief, follower].sort());
    },
  );
});
