import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { schema } from "@brownie/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { loadConfig } from "../config.ts";
import { Vault } from "../crypto/vault.ts";
import { DRIVE_OUTSIDE_FOLDER } from "../drive/client.ts";
import { accountFolder, agyAccountFolder, codexHomeFolder } from "../drive/layout.ts";
import { DrivePrepare } from "../drive/prepare.ts";
import { createFakeDrive } from "../drive/testing/fake-drive.ts";
import { createAgyAdapter } from "../harnesses/antigravity/adapter.ts";
import { createCodexAdapter } from "../harnesses/codex/adapter.ts";
import { createHarnessRegistry } from "../harnesses/registry.ts";
import type { HarnessAdapter } from "../harnesses/types.ts";
import { fakeKits } from "../kits/testing/fake-kits.ts";
import { Neighborhood } from "../messaging/neighborhood.ts";
import { type AgentRecord, agentRecords } from "../principals/principal-store.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { thisMachineTestRunners } from "../runners/testing/this-machine.ts";
import { createTestDb } from "../test/helpers.ts";
import { principalSql, seedTestPrincipal, testManagerUserId, testRef } from "../test/principals.ts";
import { KeyedMutex } from "../workspace/lock.ts";
import { ConfigResolver } from "./config-resolver.ts";
import type { AgentConfigStore } from "./config-store.ts";
import { AgentStartError } from "./errors.ts";
import { createPrepareStart, type PrepareStart } from "./start.ts";
import { testConfigStore } from "./testing/config-agents.ts";
import { FakeDriver } from "./testing/fake-driver.ts";
import { testHarnesses } from "./testing/harnesses.ts";
import { RuntimeHarness, silentLog } from "./testing/runtime-harness.ts";

const KEY = "k".repeat(40);
const vault = new Vault(KEY);
let t: Awaited<ReturnType<typeof createTestDb>>;
let configs: AgentConfigStore;
let prepareStart: PrepareStart;
let deps: Parameters<typeof createPrepareStart>[0];
let seq = 0;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t.close());

/** Prepare without a drive: this file is about the credential a start resolves and records. */
const prepared: Record<string, unknown>[] = [];
const stubPrepare = {
  prepare: async (i: Record<string, unknown>) => {
    prepared.push(i);
    return {
      configDir: "/w/.claude-config",
      skillsDir: "/w/.claude-config/skills",
      mcpLeftOut: [],
      env: { CLAUDE_CONFIG_DIR: "/w/.claude-config", DISABLE_AUTOUPDATER: "1" },
    };
  },
} as unknown as Pick<DrivePrepare, "prepare">;

const baseAdapter = testHarnesses(new FakeDriver()).get("claude");
/** Every credential either adapter was asked to deliver: a credential for the other harness must never be. */
const delivered: { harness: string; name: string }[] = [];
const codexStub: HarnessAdapter = {
  ...baseAdapter,
  id: "codex",
  deliverCredential: (c) => {
    delivered.push({ harness: "codex", name: c.value ?? "" });
    return { env: {} };
  },
};
const registry = createHarnessRegistry([
  codexStub,
  {
    ...baseAdapter,
    deliverCredential: (c) => {
      delivered.push({ harness: "claude", name: c.value ?? "" });
      return baseAdapter.deliverCredential(c);
    },
  },
]);

beforeEach(async () => {
  prepared.length = 0;
  delivered.length = 0;
  await t.sql`delete from agents`;
  await t.sql`delete from credentials`;
  for (const [id, name] of [
    ["c-work", "work"],
    ["c-other", "other"],
  ] as const)
    await t.db.insert(schema.credentials).values({
      id,
      name,
      harness: "claude",
      kind: "oauth_token",
      valueEnc: vault.seal(`tok-${id}`, `credentials:${id}`),
    });
  await t.db.insert(schema.credentials).values({
    id: "c-openai",
    name: "openai",
    harness: "codex",
    kind: "api_key",
    valueEnc: vault.seal("sk-openai-secret", "credentials:c-openai"),
  });
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), "bwn-start-cred-")));
  const lock = new KeyedMutex();
  configs = testConfigStore(t.db, home, lock);
  const config = loadConfig({
    DATABASE_URL: t.url,
    BROWNIE_SECRET_KEY: KEY,
    BROWNIE_HOME: home,
    BROWNIE_ALLOW_HOST_RUNNERS: "true",
    LOG_LEVEL: "silent",
  });
  const runners = thisMachineTestRunners({ allowHostRunners: () => config.allowHostRunners });
  // The Host runner's base env (the server's allowlisted names, as `HostIsolation.baseEnv` gives them).
  runners.fakes.host.isolation.base = { PATH: "/usr/bin", HOME: "/home/u" };
  deps = {
    db: t.db,
    config,
    runners,
    harnesses: registry,
    vault,
    prepare: stubPrepare,
    resolver: new ConfigResolver({
      configs,
      library: { resolveSkill: async () => ({ ok: false }) } as never,
      kits: fakeKits(),
      serverImage: "img",
      warmWindowMinutes: () => 70,
    }),
    lock,
    neighborhood: new Neighborhood(t.db),
  };
  prepareStart = createPrepareStart(deps);
});

async function seedAgent(
  yaml: string,
  o: { kind?: "persistent" | "ephemeral"; reportsTo?: string } = {},
): Promise<AgentRecord> {
  seq += 1;
  const id = `sc-${seq}`;
  await seedTestPrincipal(t.db, "agent", `agent-${seq}`, id);
  await t.db.insert(schema.agents).values({
    id,
    displayName: "Agent",
    kind: o.kind ?? "persistent",
    reportsTo: o.reportsTo ?? (await testManagerUserId(t.db)),
  });
  await configs.create({ id, ref: testRef(id) }, { "agent.yaml": yaml, "persona.md": "" });
  return reload(id);
}

async function reload(id: string): Promise<AgentRecord> {
  const [row] = await agentRecords(t.db, SYSTEM, eq(schema.agents.id, id));
  if (!row) throw new Error("no agent");
  return row;
}

test("an agent that never started has no started credential", async () => {
  const a = await seedAgent("harness: claude\nrunner: this-machine-host\ncredential: work\n");
  expect(a.startedCredentialId).toBeNull();
});

test("a start records the agent's credential; after the agent switches, the next start moves it", async () => {
  const a = await seedAgent("harness: claude\nrunner: this-machine-host\ncredential: work\n");
  const first = await prepareStart(a, { agentToken: "tok" });
  expect(first.credentialId).toBe("c-work");
  expect(first.env.CLAUDE_CODE_OAUTH_TOKEN).toBe("tok-c-work");
  expect((await reload(a.id)).startedCredentialId).toBe("c-work");

  const hash = (await configs.read(testRef(a.id)))["agent.yaml"]?.hash ?? null;
  await configs.write(testRef(a.id), {
    "agent.yaml": {
      content: "harness: claude\nrunner: this-machine-host\ncredential: other\n",
      baseHash: hash,
    },
  });
  const second = await prepareStart(await reload(a.id), { agentToken: "tok" });
  expect(second.credentialId).toBe("c-other");
  expect((await reload(a.id)).startedCredentialId).toBe("c-other");
});

test("an agent.yaml without harness fails the start with a config error naming harness and Configure; nothing crashes", async () => {
  const a = await seedAgent("runner: this-machine-host\ncredential: work\n");
  const err = await prepareStart(a, { agentToken: "tok" }).catch((e) => e);
  expect(err).toBeInstanceOf(AgentStartError);
  expect(err).toMatchObject({
    message: `@${a.handle} has no harness. Set harness: claude in Configure.`,
    fix: "config",
  });
  expect((await reload(a.id)).startedCredentialId).toBeNull();
});

test("an agent.yaml naming an unknown harness fails the start, naming the value; nothing crashes", async () => {
  const a = await seedAgent("harness: gemini\nrunner: this-machine-host\ncredential: work\n");
  const err = await prepareStart(a, { agentToken: "tok" }).catch((e) => e);
  expect(err).toBeInstanceOf(AgentStartError);
  expect(err).toMatchObject({
    message: `@${a.handle} has an unknown harness "gemini". Set harness: claude in Configure.`,
    fix: "config",
  });
  expect((await reload(a.id)).startedCredentialId).toBeNull();
});

test("a spawned agent starts on its spawner's credential and records it", async () => {
  const spawner = await seedAgent(
    "harness: claude\nrunner: this-machine-host\ncredential: other\n",
  );
  const child = await seedAgent("harness: claude\nrunner: this-machine-host\n", {
    kind: "ephemeral",
    reportsTo: spawner.id,
  });
  const spec = await prepareStart(child, { agentToken: "tok" });
  expect(spec.credentialId).toBe("c-other");
  expect((await reload(child.id)).startedCredentialId).toBe("c-other");
});

test("a spawned agent whose yaml names a credential starts on it, not its spawner's", async () => {
  const spawner = await seedAgent(
    "harness: claude\nrunner: this-machine-host\ncredential: other\n",
  );
  const child = await seedAgent("harness: codex\nrunner: this-machine-host\ncredential: openai\n", {
    kind: "ephemeral",
    reportsTo: spawner.id,
  });
  const spec = await prepareStart(child, { agentToken: "tok" });
  expect(spec.credentialId).toBe("c-openai");
  expect((await reload(child.id)).startedCredentialId).toBe("c-openai");
});

test("a spawned agent of another harness than its spawner with no credential of its own fails the start with the no-credential copy", async () => {
  const spawner = await seedAgent("harness: claude\nrunner: this-machine-host\ncredential: work\n");
  const child = await seedAgent("harness: codex\nrunner: this-machine-host\n", {
    kind: "ephemeral",
    reportsTo: spawner.id,
  });
  const err = await prepareStart(child, { agentToken: "tok" }).catch((e) => e);
  expect(err).toBeInstanceOf(AgentStartError);
  expect(err.message).toBe(`@${child.handle} has no credential for Codex. Set one on the profile.`);
  expect(delivered).toEqual([]);
  expect((await reload(child.id)).startedCredentialId).toBeNull();
});

test("a start whose runtime is unknown (absent or not one) fails closed with the invalid-config copy", async () => {
  for (const yaml of [
    "harness: claude\ncredential: work\n",
    "harness: claude\nruntime: podman\n",
  ]) {
    const a = await seedAgent(yaml);
    const err = await prepareStart(a, { agentToken: "tok" }).catch((e) => e);
    expect(err).toBeInstanceOf(AgentStartError);
    expect(err).toMatchObject({
      message: `The configuration of @${a.handle} is invalid. Fix it in Configure.`,
      fix: "config",
    });
    expect((await reload(a.id)).startedCredentialId).toBeNull();
  }
});

test("a start whose credential is gone fails and records nothing", async () => {
  const a = await seedAgent("harness: claude\nrunner: this-machine-host\ncredential: gone\n");
  await expect(prepareStart(a, { agentToken: "tok" })).rejects.toThrow(
    "Credential gone no longer exists.",
  );
  expect((await reload(a.id)).startedCredentialId).toBeNull();
});

test("the prepare gets the start's credential by kind, never its value", async () => {
  const a = await seedAgent("harness: claude\nrunner: this-machine-host\ncredential: work\n");
  const spec = await prepareStart(a, { agentToken: "tok" });
  expect(prepared[0]?.credential).toEqual({ kind: "oauth_token" });
  expect(JSON.stringify(prepared[0])).not.toContain("tok-c-work");
  expect(spec.env.CLAUDE_CODE_OAUTH_TOKEN).toBe("tok-c-work");
});

test("a spawned agent never starts on a credential of another harness (a hand edit): nothing is delivered or marked rejected", async () => {
  const spawner = await seedAgent("harness: claude\nrunner: this-machine-host\ncredential: work\n");
  const child = await seedAgent("harness: codex\nrunner: this-machine-host\ncredential: work\n", {
    kind: "ephemeral",
    reportsTo: spawner.id,
  });
  const err = await prepareStart(child, { agentToken: "tok" }).catch((e) => e);
  expect(err).toBeInstanceOf(AgentStartError);
  expect(err).toMatchObject({
    message: `work is a Claude Code credential; @${child.handle} runs on Codex.`,
    fix: "credentials",
  });
  expect(delivered).toEqual([]);
  expect(prepared).toEqual([]);
  expect((await reload(child.id)).startedCredentialId).toBeNull();
  const [row] = await t.sql`select rejected_at from credentials where id = 'c-work'`;
  expect(row?.rejected_at).toBeNull();
});

test("a Claude agent whose credential is an OpenAI one is refused before delivery", async () => {
  const spawner = await seedAgent(
    "harness: codex\nrunner: this-machine-host\ncredential: openai\n",
  );
  const child = await seedAgent(
    "harness: claude\nrunner: this-machine-host\ncredential: openai\n",
    {
      kind: "ephemeral",
      reportsTo: spawner.id,
    },
  );
  const err = await prepareStart(child, { agentToken: "tok" }).catch((e) => e);
  expect(err).toBeInstanceOf(AgentStartError);
  expect(err.message).toMatch(/^openai is a Codex credential; @.+ runs on Claude Code\.$/);
  expect(delivered).toEqual([]);
  const [row] = await t.sql`select rejected_at from credentials where id = 'c-openai'`;
  expect(row?.rejected_at).toBeNull();
});

test("a start carries the generation of the credential row it read (the stale-event gate must never fail open)", async () => {
  const a = await seedAgent("harness: claude\nrunner: this-machine-host\ncredential: work\n");
  expect((await prepareStart(a, { agentToken: "tok" })).credentialGeneration).toBe(0);
  await t.db
    .update(schema.credentials)
    .set({ generation: 7 })
    .where(eq(schema.credentials.id, "c-work"));
  expect((await prepareStart(a, { agentToken: "tok" })).credentialGeneration).toBe(7);
  await t.db
    .update(schema.credentials)
    .set({ generation: 0 })
    .where(eq(schema.credentials.id, "c-work"));
});

describe("a start refused by the drive", () => {
  const h = new RuntimeHarness();
  beforeAll(() => h.setup());
  afterAll(() => h.close());

  /** What a person sees of `a`'s refused start: the timeline's row, the live line and the caller's error. */
  async function shown(a: AgentRecord, drive: ReturnType<typeof createFakeDrive>) {
    const harnesses = createHarnessRegistry([
      baseAdapter,
      createCodexAdapter({ bins: { host: "codex", docker: "codex" } }),
      createAgyAdapter({ bins: { host: "agy", docker: "agy" } }),
    ]);
    const lost: string[] = [];
    const prepare = new DrivePrepare({
      drive,
      aclDrive: drive,
      library: { resolveSkill: async () => ({ ok: false, reason: "not_added" }) },
      harnesses,
      generatedAcl: async () => [],
      rewriteAcl: () => {},
      onUnansweredAcl: () => {},
      hasSharedFolder: async () => false,
      listReachedShared: async () => false,
      log: silentLog,
      onSignInLost: async (_kind, accountKey) => void lost.push(accountKey),
    });
    const startError: Error = await createPrepareStart({ ...deps, harnesses, prepare })(a, {
      agentToken: "tok",
    }).then(
      () => new Error("started"),
      (e) => e,
    );
    const logged: object[] = [];
    await h.makeRuntime({
      startError,
      log: { ...silentLog, error: (o: object) => void logged.push(o) },
      seed: async (id) => {
        if (a.kind !== "ephemeral") return;
        await h.t.sql.unsafe(principalSql(`lead-${id}`, "agent", `lead-${id}`));
        await h.t.sql`insert into agents (id, display_name, started_credential_id, reports_to)
                      select ${`lead-${id}`}, 'Lead', started_credential_id, reports_to from agents where id = ${id}`;
        await h.t
          .sql`update agents set kind = 'ephemeral', reports_to = ${`lead-${id}`} where id = ${id}`;
      },
    });
    await h.rt.reload();
    const thrown = await h.send("hi").catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(AgentStartError);
    const event = (await h.store.after(h.agentId, 0, 100)).at(-1)?.event;
    expect(event).toEqual({ type: "error", source: "spawn", message: (thrown as Error).message });
    expect(h.rt.live()).toMatchObject({ status: "errored", lastError: (thrown as Error).message });
    return { message: (thrown as Error).message, startError, logged, lost };
  }

  /** A drive on which the start of `a` is refused in the agent's folder. */
  async function refusing(a: AgentRecord) {
    const drive = createFakeDrive();
    const file = `${codexHomeFolder(testRef(a.id))}/config.toml`;
    await drive.write("/elsewhere/x", Buffer.from("x"));
    const { stat } = drive;
    drive.stat = async (p) => {
      const found = await stat(p);
      if (p === file && drive.acl(file)) {
        drive.stat = stat;
        await drive.remove(file);
        await drive.link(file, "/elsewhere/x");
      }
      return found;
    };
    return drive;
  }

  test("in the agent's folder, says so and what to do", async () => {
    const a = await seedAgent("harness: codex\nrunner: this-machine-host\ncredential: openai\n");
    const { message } = await shown(a, await refusing(a));
    expect(message).toBe(`Couldn't start @${a.handle}. ${DRIVE_OUTSIDE_FOLDER}`);
  });

  test("in a spawned agent's folder, ends with the advice for a spawned agent", async () => {
    const lead = await seedAgent("harness: claude\nrunner: this-machine-host\ncredential: work\n");
    const a = await seedAgent("harness: codex\nrunner: this-machine-host\ncredential: openai\n", {
      kind: "ephemeral",
      reportsTo: lead.id,
    });
    const { message } = await shown(a, await refusing(a));
    expect(message).toBe(
      "A link in this path leads out of the agent's folder. Terminate the agent and spawn a new one.",
    );
  });

  test.each([
    ["codex", "chatgpt", accountFolder("k1")],
    ["antigravity", "google", agyAccountFolder("k1")],
  ] as const)(
    "in the account's folder (%s), gives the general message and logs the error",
    async (harness, kind, folder) => {
      await t.db.insert(schema.credentials).values({
        id: "c-account",
        name: "account",
        harness,
        kind,
        valueEnc: null,
        accountKey: "k1",
        // A Google sign-in runs the agents of the person who added it.
        createdBy: await testManagerUserId(t.db),
      });
      const a = await seedAgent(
        `harness: ${harness}\nrunner: this-machine-host\ncredential: account\n`,
      );
      const drive = createFakeDrive();
      await drive.write("/elsewhere/x/auth.json", Buffer.from("x"));
      await drive.link(folder, "/elsewhere/x");
      const { message, startError, logged, lost } = await shown(a, drive);
      expect(message).toBe("The agent couldn't be prepared to start.");
      expect(startError).toMatchObject({ code: "outside_folder", folders: [folder] });
      expect(lost).toEqual([]);
      expect(logged).toEqual([expect.objectContaining({ err: startError })]);
    },
  );
});
