import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { schema } from "@brownie/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { loadConfig } from "../config.ts";
import { Vault } from "../crypto/vault.ts";
import type { DrivePrepare } from "../drive/prepare.ts";
import { createHarnessRegistry } from "../harnesses/registry.ts";
import type { HarnessAdapter } from "../harnesses/types.ts";
import { fakeKits } from "../kits/testing/fake-kits.ts";
import { Neighborhood } from "../messaging/neighborhood.ts";
import { type AgentRecord, agentRecords } from "../principals/principal-store.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { thisMachineTestRunners } from "../runners/testing/this-machine.ts";
import { createTestDb } from "../test/helpers.ts";
import { seedTestPrincipal, testManagerUserId, testRef } from "../test/principals.ts";
import { WorkspaceError } from "../workspace/links.ts";
import { KeyedMutex } from "../workspace/lock.ts";
import { ConfigResolver } from "./config-resolver.ts";
import type { AgentConfigStore } from "./config-store.ts";
import { AgentStartError } from "./errors.ts";
import { createPrepareStart, type PrepareStart } from "./start.ts";
import { testConfigStore } from "./testing/config-agents.ts";
import { FakeDriver } from "./testing/fake-driver.ts";
import { testHarnesses } from "./testing/harnesses.ts";

const KEY = "k".repeat(40);
const vault = new Vault(KEY);
let t: Awaited<ReturnType<typeof createTestDb>>;
let configs: AgentConfigStore;
let prepareStart: PrepareStart;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t.close());

/** Prepare without a drive: this file is about the credential a start resolves and records. */
const prepared: Record<string, unknown>[] = [];
let prepareError: Error | undefined;
const stubPrepare = {
  prepare: async (i: Record<string, unknown>) => {
    prepared.push(i);
    if (prepareError) throw prepareError;
    return {
      configDir: "/w/.claude-config",
      skillsDir: "/w/.claude-config/skills",
      mcpLeftOut: [],
      env: { CLAUDE_CONFIG_DIR: "/w/.claude-config", DISABLE_AUTOUPDATER: "1" },
    };
  },
} as unknown as Pick<DrivePrepare, "prepare">;

/** What the registry's adapter does for a credential, when a test replaces it (Claude's by default). */
let deliverHook: HarnessAdapter["deliverCredential"] | undefined;
const released: { ref: string; how: string }[] = [];
const baseAdapter = testHarnesses(new FakeDriver()).get("claude");
/** Every credential either adapter was asked to deliver: a credential for the other harness must never be. */
const delivered: { harness: string; name: string }[] = [];
const codexStub: HarnessAdapter = {
  ...baseAdapter,
  id: "codex",
  deliverCredential: (c) => {
    delivered.push({ harness: "codex", name: c.value ?? "" });
    return { env: {}, files: [] };
  },
};
const registry = createHarnessRegistry([
  codexStub,
  {
    ...baseAdapter,
    deliverCredential: (c, where) => {
      delivered.push({ harness: "claude", name: c.value ?? "" });
      return (deliverHook ?? baseAdapter.deliverCredential)(c, where);
    },
    releaseCredential: async (i) => {
      released.push(i);
    },
  },
]);

beforeEach(async () => {
  prepared.length = 0;
  released.length = 0;
  delivered.length = 0;
  prepareError = undefined;
  deliverHook = undefined;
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
  prepareStart = createPrepareStart({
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
  });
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

test("a credential's files stay out of the env; the delivery gets the agent's ref and its paths on the runner", async () => {
  const files = [
    { hostPath: "/fh/state/agents/r/key.json", mountTarget: "/w/.home/auth.json", readOnly: true },
  ];
  const seen: { ref: string; workdir: string; processDir: string }[] = [];
  deliverHook = (_c, where) => {
    seen.push(where);
    return { env: {}, files };
  };
  const a = await seedAgent("harness: claude\nrunner: this-machine-host\ncredential: work\n");
  const spec = await prepareStart(a, { agentToken: "tok" });
  const ref = testRef(a.id);
  expect(seen[0]?.ref).toBe(ref);
  expect(seen[0]?.workdir).toBe(`/fake/${ref}/brownie/agents/${ref}`);
  expect(seen[0]?.processDir).toBe(`/fake/${ref}/brownie/agents/${ref}/.claude-config`);
  expect(JSON.stringify(spec.env)).not.toContain("key.json");
  expect(spec.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
});

test("a prepare that fails empties what the credential delivery just wrote", async () => {
  prepareError = new WorkspaceError("no", "config");
  const a = await seedAgent("harness: claude\nrunner: this-machine-host\ncredential: work\n");
  await expect(prepareStart(a, { agentToken: "tok" })).rejects.toThrow();
  expect(released).toEqual([{ ref: testRef(a.id), ownerRef: testRef(a.id), how: "stop" }]);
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
