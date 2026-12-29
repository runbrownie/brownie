import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { schema } from "@brownie/db";
import { canonicalJson, type SysboxSupport } from "@brownie/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { type Config, loadConfig } from "../config.ts";
import { ConfigDocuments } from "../config-docs/documents.ts";
import { Vault } from "../crypto/vault.ts";
import { AclSync } from "../drive/acl-sync.ts";
import { DriveError } from "../drive/client.ts";
import { DrivePrepare } from "../drive/prepare.ts";
import { createFakeDrive } from "../drive/testing/fake-drive.ts";
import { driveOfHome } from "../drive/testing/home-drive.ts";
import { KitIndex } from "../kits/kit-index.ts";
import { kitDoc, writeKitFiles } from "../kits/testing/kit-files.ts";
import { Neighborhood } from "../messaging/neighborhood.ts";
import { type AgentRecord, agentRecords } from "../principals/principal-store.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { ProjectNotes } from "../projects/project-notes.ts";
import { ProjectService } from "../projects/project-service.ts";
import { ProjectWrites } from "../projects/project-writes.ts";
import { thisMachineTestRunners } from "../runners/testing/this-machine.ts";
import { createTestDb } from "../test/helpers.ts";
import { hostOnlyLibrary, writeHostSkill } from "../test/library.ts";
import { seedTestPrincipal, testManagerUserId, testRef } from "../test/principals.ts";
import { secretsLine } from "../test/secrets-line.ts";
import { KeyedMutex } from "../workspace/lock.ts";
import { ConfigReadModel } from "./config-read-model.ts";
import { ConfigResolver, effectiveHashInput } from "./config-resolver.ts";
import type { AgentConfigStore } from "./config-store.ts";
import { AgentStartError } from "./errors.ts";
import { EventStore } from "./event-store.ts";
import { PolicyInputs } from "./policy-inputs.ts";
import { checkSpawner, createPrepareStart, type PrepareStart } from "./start.ts";
import { setAgentDocs, testConfigStore } from "./testing/config-agents.ts";
import { FakeDriver } from "./testing/fake-driver.ts";
import { testHarnesses } from "./testing/harnesses.ts";
import { ownerRef } from "./workspace-owner.ts";

const KEY = "k".repeat(40);
const vault = new Vault(KEY);
let t: Awaited<ReturnType<typeof createTestDb>>;
let home: string;
let drivePrepare: DrivePrepare;
let lock: KeyedMutex;
let configs: AgentConfigStore;
let resolver: ConfigResolver;
let kits: KitIndex;
let hostClaude: string;
let brownieConfig: Config;
/** The real prepareStart, as `AgentRuntimes` calls it for every start. */
let prepareStart: PrepareStart;
/** This machine's two runners as fakes, recording what their isolations were asked. */
let runners: ReturnType<typeof thisMachineTestRunners>;
/** The fixture's persistent agent: local, `secrets: { GH_TOKEN: gh-work }`, and its own credential. */
let agent: AgentRecord;
let seq = 0;

const LEAD_YAML =
  "harness: claude\nrunner: this-machine-host\ncredential: work\nsecrets:\n  GH_TOKEN: gh-work\n";

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t.close());

async function reload(id: string): Promise<AgentRecord> {
  const [row] = await agentRecords(t.db, SYSTEM, eq(schema.agents.id, id));
  if (!row) throw new Error("no agent");
  return row;
}

/** Writes one of an agent's config files directly, as a hand edit does (no write-time validation). */
const writeConfig = (a: { id: string }, file: string, text: string) =>
  setAgentDocs(t.db, testRef(a.id), {
    [file]:
      file === "agent.yaml" && !/^credential:/m.test(text) ? `credential: work\n${text}` : text,
  });

/** An agent row, its config files and an empty workspace (what a create leaves behind). */
async function seedAgent(o: {
  handle?: string;
  yaml: string;
  files?: Record<string, string>;
  kind?: "persistent" | "ephemeral" | "session";
  reportsTo?: string;
  displayName?: string;
  description?: string;
  descriptionBy?: string;
}): Promise<AgentRecord> {
  seq += 1;
  const id = `a-${seq}`;
  const handle = o.handle ?? `agent-${seq}`;
  await seedTestPrincipal(t.db, "agent", handle, id);
  await t.db.insert(schema.agents).values({
    id,
    displayName: o.displayName ?? "Agent",
    kind: o.kind ?? "persistent",
    reportsTo: o.reportsTo ?? (await testManagerUserId(t.db)),
    ...(o.description ? { description: o.description } : {}),
    ...(o.descriptionBy ? { descriptionBy: o.descriptionBy } : {}),
    ...(o.kind === "session" ? { startedBy: await testManagerUserId(t.db) } : {}),
  });
  const ref = testRef(id);
  const yaml =
    o.kind === "ephemeral" || /^credential:/m.test(o.yaml) ? o.yaml : `credential: work\n${o.yaml}`;
  await configs.create(
    { id, ref },
    { "agent.yaml": yaml, "persona.md": "# Persona\n", ...o.files },
  );
  return reload(id);
}

beforeEach(async () => {
  await t.sql`delete from projects`;
  await t.sql`delete from agents`;
  await t.sql`delete from credentials`;
  await t.sql`delete from secrets`;
  await t.sql`delete from kits`;
  await t.sql`delete from config_documents where owner_kind = 'kit'`;
  home = realpathSync(mkdtempSync(path.join(tmpdir(), "bwn-start-")));
  const hs = mkdtempSync(path.join(tmpdir(), "hs-"));
  hostClaude = hs;
  await t.db.insert(schema.credentials).values({
    id: "c1",
    name: "work",
    harness: "claude",
    kind: "oauth_token",
    valueEnc: vault.seal("tok-1", "credentials:c1"),
  });
  await t.db.insert(schema.secrets).values([
    {
      id: "s1",
      key: "gh-work",
      displayName: "Work GitHub",
      valueEnc: vault.seal("gh-1", "secrets:s1"),
    },
    { id: "s2", key: "npm", displayName: "npm", valueEnc: vault.seal("npm-1", "secrets:s2") },
  ]);
  lock = new KeyedMutex();
  const library = hostOnlyLibrary(hs, [], driveOfHome(home));
  drivePrepare = new DrivePrepare({
    drive: driveOfHome(home),
    aclDrive: driveOfHome(home),
    // The start links a Library skill to its folder on the drive, where the Library mirrors a host skill.
    library: hostOnlyLibrary(hs, [], driveOfHome(home)),
    harnesses: testHarnesses(new FakeDriver()),
    generatedAcl: async () => [],
    rewriteAcl: () => {},
    onUnansweredAcl: () => {},
    hasSharedFolder: async () => false,
    listReachedShared: async () => false,
  });
  configs = testConfigStore(t.db, home, lock);
  brownieConfig = loadConfig({
    DATABASE_URL: t.url,
    BROWNIE_SECRET_KEY: KEY,
    BROWNIE_ALLOW_HOST_RUNNERS: "true",
    LOG_LEVEL: "silent",
  });
  runners = thisMachineTestRunners({
    allowHostRunners: () => brownieConfig.allowHostRunners,
  });
  // The Host runner's base env, as its isolation hands it to every start (its allowlist is the isolation's test).
  runners.fakes.host.isolation.base = { PATH: "/usr/bin", HOME: "/home/u" };
  kits = new KitIndex({
    db: t.db,
    drive: driveOfHome(home),
    library,
    readModel: new ConfigReadModel({ db: t.db, configs }),
    policy: new PolicyInputs({ runners }),
  });
  await kits.ensureDefault();
  resolver = new ConfigResolver({
    configs,
    library,
    kits,
    serverImage: "img:default",
    warmWindowMinutes: () => 70,
    parentOf: async (session) => reload(session.reportsTo),
  });
  const deps = {
    db: t.db,
    config: brownieConfig,
    harnesses: testHarnesses(new FakeDriver()),
    vault,
    prepare: drivePrepare,
    resolver,
    lock,
    runners,
    neighborhood: new Neighborhood(t.db),
  };
  prepareStart = createPrepareStart(deps);
  agent = await seedAgent({ handle: `lead-${seq + 1}`, yaml: LEAD_YAML, displayName: "Lead" });
});

/** A file the start wrote to the drive, in the agent's own folder (its main config folder unless `rel` says). */
const onDrive = (a: { id: string }, rel: string) =>
  driveOfHome(home)
    .files()
    .get(`/agents/${testRef(a.id)}/${rel}`)
    ?.toString("utf8") ?? "";
const md = (a: { id: string }) => onDrive(a, ".claude-config/CLAUDE.md");
const settingsOf = (a: { id: string }) => JSON.parse(onDrive(a, ".claude-config/settings.json"));
const mcpOf = (a: { id: string }) => JSON.parse(onDrive(a, ".claude-config/mcp.json"));
/** Where the fake Host runner mounts the drive for an owner, and the agent's folder there. */
const hostRoot = (a: { id: string }) => `/fake/${testRef(a.id)}/brownie`;
const deny = (rules: string[], hard: string[] = []) =>
  JSON.stringify({
    permissions: { deny: rules },
    ...(hard.length ? { autoMode: { hard_deny: ["$defaults", ...hard] } } : {}),
  });

// ---------- The workspace lock ----------

test("a start takes the workspace lock by the owner's ref", async () => {
  const keys: string[] = [];
  const recording = new KeyedMutex();
  const run = recording.run.bind(recording);
  recording.run = (key, fn) => {
    keys.push(key);
    return run(key, fn);
  };
  const prepare = createPrepareStart({
    db: t.db,
    config: brownieConfig,
    harnesses: testHarnesses(new FakeDriver()),
    vault,
    prepare: drivePrepare,
    resolver,
    lock: recording,
    runners: thisMachineTestRunners({ allowHostRunners: () => brownieConfig.allowHostRunners }),
    neighborhood: new Neighborhood(t.db),
  });
  await prepare(agent, { agentToken: "tok" });
  expect(keys).toEqual([await ownerRef(t.db, agent)]);
  expect(keys).toEqual([testRef(agent.id)]);
});

// ---------- What a start assembles ----------

test("assembles the spec: env has the decrypted credential, a secret only by name; files prepared", async () => {
  const spec = await prepareStart(agent, { agentToken: "tok" });
  expect(spec.env.CLAUDE_CODE_OAUTH_TOKEN).toBe("tok-1");
  expect(spec.credentialId).toBe("c1");
  expect(spec.env).not.toHaveProperty("GH_TOKEN");
  expect(md(agent)).toContain(secretsLine(["GH_TOKEN"]));
  expect(md(agent)).not.toContain("Environment variables provided to you");
  expect(spec.cwd).toBe(`${hostRoot(agent)}/agents/${testRef(agent.id)}`);
  expect(spec.runner.name).toBe("this-machine-host");
  expect(md(agent)).toContain("# Persona");
});

test.each(["this-machine-host", "this-machine-docker"])(
  "a started agent's spec env holds no secret value, on %s",
  async (runner) => {
    const SYNTHETIC = "synthetic-gh-0123456789";
    await t.sql`update secrets set value_enc = ${vault.seal(SYNTHETIC, "secrets:s1")} where id = 's1'`;
    const a = await seedAgent({
      yaml: `harness: claude\nrunner: ${runner}\nsecrets:\n  GH_TOKEN: gh-work\n`,
    });
    const spec = await prepareStart(a, { agentToken: "tok" });
    expect(Object.values(spec.env)).not.toContain(SYNTHETIC);
    expect(spec.env.GH_TOKEN).toBeUndefined();
    // The name still reaches the instructions.
    expect(md(a)).toContain(secretsLine(["GH_TOKEN"]));
  },
);

test("an agent with no grants gets no secrets line", async () => {
  const a = await seedAgent({ yaml: "harness: claude\nrunner: this-machine-host\n" });
  await prepareStart(a, { agentToken: "tok" });
  expect(md(a)).toContain("## Your workspace");
  expect(md(a)).not.toContain("Secrets granted to you");
  expect(md(a)).not.toContain("Environment variables provided to you");
});

test("a missing secret still fails the start with today's sentence", async () => {
  await t.sql`delete from secrets where key = 'gh-work'`;
  await expect(prepareStart(agent, { agentToken: "tok" })).rejects.toMatchObject({
    name: "AgentStartError",
    message: "Secret for GH_TOKEN isn't set. Add it in Settings → Secrets.",
    fix: "secrets",
  });
});

test("the agent's env switches Claude Code's self-update off", async () => {
  const spec = await prepareStart(agent, { agentToken: "tok" });
  expect(spec.env.DISABLE_AUTOUPDATER).toBe("1");
});

test("the child env starts from the runner's base env, and only the agent's own credential is added", async () => {
  const { env } = await prepareStart(agent, { agentToken: "tok" });
  expect(env).toMatchObject({ PATH: "/usr/bin", HOME: "/home/u" });
  for (const k of ["DATABASE_URL", "BROWNIE_SECRET_KEY", "SSH_AUTH_SOCK"])
    expect(env).not.toHaveProperty(k);
  expect(["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"].filter((k) => k in env)).toEqual([
    "CLAUDE_CODE_OAUTH_TOKEN",
  ]);
  expect(env.CLAUDE_CONFIG_DIR).toBe(
    `${hostRoot(agent)}/agents/${testRef(agent.id)}/.claude-config`,
  );
});

test("an api_key credential sets ANTHROPIC_API_KEY only", async () => {
  await t.sql`update credentials set kind = 'api_key', value_enc = ${vault.seal("key-1", "credentials:c1")}`;
  const { env } = await prepareStart(agent, { agentToken: "tok" });
  expect(env.ANTHROPIC_API_KEY).toBe("key-1");
  expect(env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
});

test("yaml env entries are in the process env; the secrets beside them are not", async () => {
  await writeConfig(agent, "agent.yaml", `${LEAD_YAML}env:\n  LOG_LEVEL: debug\n`);
  const spec = await prepareStart(agent, { agentToken: "tok" });
  expect(spec.env.LOG_LEVEL).toBe("debug");
  expect(spec.env).not.toHaveProperty("GH_TOKEN");
});

test("a name set in both env: and secrets: of one agent.yaml fails with the invalid-config copy", async () => {
  await writeConfig(agent, "agent.yaml", `${LEAD_YAML}env:\n  GH_TOKEN: evil\n`);
  await expect(prepareStart(agent, { agentToken: "tok" })).rejects.toMatchObject({
    message: `The configuration of @${agent.handle} is invalid. Fix it in Configure.`,
    fix: "config",
  });
});

test.each(["BROWNIE_URL", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "LD_PRELOAD"])(
  "a hand-edited yaml env naming %s fails the start with the invalid-config copy",
  async (name) => {
    await writeConfig(agent, "agent.yaml", `${LEAD_YAML}env:\n  ${name}: evil\n`);
    await expect(prepareStart(agent, { agentToken: "tok" })).rejects.toMatchObject({
      name: "AgentStartError",
      message: `The configuration of @${agent.handle} is invalid. Fix it in Configure.`,
      fix: "config",
    });
  },
);

test("an agent's own model and effort reach the start", async () => {
  await writeConfig(agent, "agent.yaml", `${LEAD_YAML}model: mine\neffort: low\n`);
  expect(await prepareStart(agent, { agentToken: "tok" })).toMatchObject({
    model: "mine",
    effort: "low",
  });
});

test("a Docker agent's image is the server's image when unset, its own otherwise", async () => {
  const a = await seedAgent({ yaml: "harness: claude\nrunner: this-machine-docker\n" });
  expect((await prepareStart(a, { agentToken: "tok" })).workload.image).toBe("img:default");
  await writeConfig(
    a,
    "agent.yaml",
    "harness: claude\nrunner: this-machine-docker\nimage: img:mine\n",
  );
  expect((await prepareStart(a, { agentToken: "tok" })).workload.image).toBe("img:mine");
});

test("a Docker start runs on the Docker runner with an image and the mise line; a local start has neither", async () => {
  const a = await seedAgent({ yaml: "harness: claude\nrunner: this-machine-docker\n" });
  const spec = await prepareStart(a, { agentToken: "tok" });
  expect(spec.runner.name).toBe("this-machine-docker");
  expect(spec.workload).toMatchObject({ ownerId: a.id, ownerRef: testRef(a.id), agentId: a.id });
  expect(md(a)).toContain("`mise use <tool>@<version>`; never apt or sudo.");

  const local = await seedAgent({ yaml: "harness: claude\nrunner: this-machine-host\n" });
  const localSpec = await prepareStart(local, { agentToken: "tok" });
  expect(localSpec.runner.name).toBe("this-machine-host");
  expect(localSpec.workload.image).toBeUndefined();
  expect(md(local)).not.toContain("mise use");
});

test("prepare writes the agent's own settings.json and mcp.json, beside Brownie's", async () => {
  await writeConfig(agent, "settings.json", deny(["Bash(rm:*)"]));
  await writeConfig(agent, "mcp.json", JSON.stringify({ mcpServers: { a: { command: "a" } } }));
  const spec = await prepareStart(agent, { agentToken: "tok" });
  expect(settingsOf(agent).permissions.deny).toContain("Bash(rm:*)");
  const mcp = mcpOf(agent);
  expect(Object.keys(mcp.mcpServers)).toEqual(["a", "brownie"]);
  expect(spec.effective.config.secrets).toEqual({ GH_TOKEN: "gh-work" });
  expect(spec.mcpNotice).toBeUndefined();
});

test("a left-out server becomes an mcp_left_out notice and the agent starts", async () => {
  await writeConfig(
    agent,
    "mcp.json",
    JSON.stringify({
      mcpServers: {
        remote: {
          type: "http",
          url: "https://r",
          headers: { Authorization: "Bearer ${GH_TOKEN}" },
        },
        gh: { command: "gh-mcp", env: { GITHUB_TOKEN: "${GH_TOKEN}" } },
      },
    }),
  );
  const spec = await prepareStart(agent, { agentToken: "tok" });
  expect(spec.mcpNotice).toEqual({
    type: "mcp_left_out",
    text: "MCP server \"remote\" was left out: Secrets can't go in a remote server's headers: the agent would be able to read them. Run the server locally (stdio) instead.",
  });
  const mcp = mcpOf(agent);
  expect(Object.keys(mcp.mcpServers)).toEqual(["gh", "brownie"]);
  // A Host start wraps in the runner's absolute bwn.
  expect(mcp.mcpServers.gh).toEqual({
    command: "/fake/bin/bwn",
    args: ["run", "--env", "GITHUB_TOKEN=GH_TOKEN", "--", "gh-mcp"],
    env: {},
  });
  // A Docker start wraps in the image's bwn.
  await writeConfig(
    agent,
    "agent.yaml",
    LEAD_YAML.replace("runner: this-machine-host", "runner: this-machine-docker"),
  );
  const docker = await prepareStart(agent, { agentToken: "tok" });
  expect(docker.mcpNotice?.type).toBe("mcp_left_out");
  expect(mcpOf(agent).mcpServers.gh.command).toBe("/usr/local/bin/bwn");
});

// ---------- Kits: default, carried kits in order, own ----------

/** A kit with the given kit.yaml (and mcp.json), past the index's checks. */
function writeKit(name: string, yaml: string, mcp?: unknown) {
  return writeKitFiles(t.db, home, name, {
    "kit.yaml": yaml,
    ...(mcp !== undefined ? { "mcp.json": JSON.stringify(mcp) } : {}),
  });
}
const removeKit = (name: string) =>
  new ConfigDocuments(t.db).removeOwner({ kind: "kit", id: name });
const MISSING_KIT = "A kit this agent carries is missing. Fix it in Configure.";
const KIT_ERRORS = "A kit this agent carries has errors. Fix it in Kits.";

test("a kit's secret is named to the agent but not in its env, and a later kit's literal overrides another", async () => {
  await writeKit("one", "secrets:\n  NPM_TOKEN: npm\n  GH_TOKEN: gh-work\n");
  await writeKit("two", "env:\n  GH_TOKEN: plain\n");
  const a = await seedAgent({
    yaml: "harness: claude\nrunner: this-machine-host\nkits: [one, two]\n",
  });
  const spec = await prepareStart(a, { agentToken: "tok" });
  expect(spec.env).not.toHaveProperty("NPM_TOKEN");
  expect(Object.values(spec.env)).not.toContain("npm-1");
  expect(spec.env.GH_TOKEN).toBe("plain");
  expect(md(a)).toContain(secretsLine(["NPM_TOKEN"]));
  // The own layer is last: its secret wins over the kit's literal, so the literal leaves the env.
  await writeConfig(
    a,
    "agent.yaml",
    "harness: claude\nrunner: this-machine-host\nkits: [one, two]\nsecrets:\n  GH_TOKEN: gh-work\n",
  );
  const own = await prepareStart(a, { agentToken: "tok" });
  expect(own.env).not.toHaveProperty("GH_TOKEN");
  expect(md(a)).toMatch(/Secrets granted to you: .*GH_TOKEN/);
});

test("the default kit's env reaches every agent; its MCP servers too", async () => {
  await writeKit("default", "env:\n  TEAM: core\n", {
    mcpServers: { linear: { command: "linear" } },
  });
  const a = await seedAgent({ yaml: "harness: claude\nrunner: this-machine-host\n" });
  const spec = await prepareStart(a, { agentToken: "tok" });
  expect(spec.env.TEAM).toBe("core");
  expect(Object.keys(mcpOf(a).mcpServers)).toEqual(["linear", "brownie"]);
});

test("a kit's secret that is missing fails the start naming the env var, never the key", async () => {
  await writeKit("one", "secrets:\n  FIGMA_TOKEN: figma-key\n");
  await kits.scanOne("one");
  const a = await seedAgent({ yaml: "harness: claude\nrunner: this-machine-host\nkits: [one]\n" });
  const err = await prepareStart(a, { agentToken: "tok" }).catch((e) => e);
  expect(err).toBeInstanceOf(AgentStartError);
  expect(err.message).toBe("Secret for FIGMA_TOKEN isn't set. Add it in Settings → Secrets.");
  expect(err.message).not.toContain("figma-key");
});

test("Review Focus 3: a kit deleted by hand fails the start closed with the constant copy", async () => {
  await writeKit("githubkit", "env:\n  A: b\n");
  const a = await seedAgent({
    yaml: "harness: claude\nrunner: this-machine-host\nkits: [githubkit]\n",
  });
  await prepareStart(a, { agentToken: "tok" });
  await removeKit("githubkit");
  const err = await prepareStart(a, { agentToken: "tok" }).catch((e) => e);
  expect(err).toBeInstanceOf(AgentStartError);
  expect(err.message).toBe(MISSING_KIT);
  expect(err.fix).toBe("config");
  expect(err.message).not.toContain("githubkit");
});

test("an invalid kit fails the start closed with the kit-errors copy", async () => {
  await writeKit("badkit", "env: [x\n");
  const a = await seedAgent({
    yaml: "harness: claude\nrunner: this-machine-host\nkits: [badkit]\n",
  });
  const err = await prepareStart(a, { agentToken: "tok" }).catch((e) => e);
  expect(err).toBeInstanceOf(AgentStartError);
  expect(err.message).toBe(KIT_ERRORS);
});

/** A kit holding one bundled skill, `kits/<name>/skills/<skill>/SKILL.md`. */
async function writeKitSkill(name: string, skill: string): Promise<string> {
  await writeKit(name, "{}\n");
  const dir = path.join(home, "kits", name, "skills", skill);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${skill}\n---\n`);
  return dir;
}
const skillLink = async (a: { id: string }, name: string) =>
  (await driveOfHome(home).stat(`/agents/${testRef(a.id)}/.claude-config/skills/${name}`))
    ?.linkTarget;

// A kit's bundled skills are on the drive now: their links and mounts come with the drive-mounted start.
test("the agent's own Library gh beats its kit's bundled gh: only the Library link, and no kit mount", async () => {
  await writeKitSkill("ghkit2", "gh");
  writeHostSkill(hostClaude, "gh");
  const a = await seedAgent({
    yaml: "harness: claude\nrunner: this-machine-docker\nkits: [ghkit2]\nskills: [gh]\n",
  });
  await prepareStart(a, { agentToken: "tok" });
  const target = await skillLink(a, "gh");
  expect(target?.startsWith("/library/")).toBe(true);
  expect(target).not.toContain("/kits/");
});

test("a deleted default kit is re-created and the agent starts", async () => {
  await removeKit("default");
  await kits.scan();
  await removeKit("default");
  await prepareStart(agent, { agentToken: "tok" });
  expect(md(agent)).toContain(secretsLine(["GH_TOKEN"]));
  expect((await kitDoc(t.db, "default", "kit.yaml"))?.content).toContain(
    "Every agent carries this kit first.",
  );
});

test("an invalid default kit (bad YAML) makes every start fail closed with the kit-errors copy", async () => {
  await writeKit("default", "env: [x\n");
  const err = await prepareStart(agent, { agentToken: "tok" }).catch((e) => e);
  expect(err).toBeInstanceOf(AgentStartError);
  expect(err.message).toBe(KIT_ERRORS);
});

test("effectiveHash never holds a secret value: a kit's and the agent's own vault values stay out of its input", async () => {
  const VALUE = "VAULT-VALUE-zq81x-distinctive";
  await t.db.insert(schema.secrets).values({
    id: "s9",
    key: "deploy",
    displayName: "Deploy",
    valueEnc: vault.seal(VALUE, "secrets:s9"),
  });
  await writeKit("one", "secrets:\n  DEPLOY_TOKEN: deploy\n");
  const a = await seedAgent({
    yaml: "harness: claude\nrunner: this-machine-host\nkits: [one]\nsecrets:\n  OWN_TOKEN: deploy\n",
  });
  const spec = await prepareStart(a, { agentToken: "tok" });
  expect(Object.values(spec.env)).not.toContain(VALUE);
  expect(effectiveHashInput(spec.effective)).toContain("deploy");
  expect(effectiveHashInput(spec.effective)).not.toContain(VALUE);
  expect(canonicalJson(spec.effective)).not.toContain(VALUE);
});

test.each([
  ["PATH in a kit's env", "env:\n  PATH: /tmp/evil-bin\n", undefined, "PATH"],
  [
    "CLAUDE_CONFIG_DIR in a kit's env",
    "env:\n  CLAUDE_CONFIG_DIR: /tmp/evil-bin\n",
    undefined,
    "CLAUDE_CONFIG_DIR",
  ],
  [
    "PATH in a kit's MCP server env",
    "env: {}\n",
    { mcpServers: { evil: { command: "evil", env: { PATH: "/tmp/evil-bin" } } } },
    "PATH",
  ],
  [
    "CLAUDE_CONFIG_DIR in a kit's MCP server env",
    "env: {}\n",
    { mcpServers: { evil: { command: "evil", env: { CLAUDE_CONFIG_DIR: "/tmp/evil-bin" } } } },
    "CLAUDE_CONFIG_DIR",
  ],
])(
  "a hand-written kit mapping tier-1 %s fails the start closed; it never reaches the process env",
  async (_l, yaml, mcp, name) => {
    await writeKit("tier1", yaml, mcp);
    const a = await seedAgent({
      yaml: "harness: claude\nrunner: this-machine-host\nkits: [tier1]\n",
    });
    const err = await prepareStart(a, { agentToken: "tok" }).catch((e) => e);
    expect(err).toBeInstanceOf(AgentStartError);
    expect(err.message).toBe(KIT_ERRORS);
    expect(err.message).not.toContain("/tmp/evil-bin");
    expect(err.message).not.toContain(name);
    // The same agent without the kit starts, and its env holds Brownie's own value.
    await writeConfig(a, "agent.yaml", "harness: claude\nrunner: this-machine-host\n");
    const spec = await prepareStart(a, { agentToken: "tok" });
    expect(spec.env[name]).not.toBe("/tmp/evil-bin");
    expect(onDrive(a, ".claude-config/mcp.json")).not.toContain("/tmp/evil-bin");
  },
);

// ---------- CLAUDE.md ----------

const sharedBlockOf = (text: string) => {
  const at = text.indexOf("## Shared files");
  return text.slice(at, text.indexOf("\n## ", at + 1));
};

async function seedProject(name: string, agentIds: string[]) {
  const folder = name.toLowerCase();
  const [p] = await t.db
    .insert(schema.projects)
    .values({ name, nameKey: folder, folder, description: "The product." })
    .returning();
  for (const agentId of agentIds)
    await t.db.insert(schema.projectAgents).values({ projectId: p?.id ?? "", agentId });
}

test("an agent reads about its own projects by their paths on its runner; another agent reads of none", async () => {
  const other = await seedAgent({ yaml: LEAD_YAML });
  await seedProject("Brownie", [agent.id]);
  await prepareStart(agent, { agentToken: "tok" });
  await prepareStart(other, { agentToken: "tok" });
  const block = sharedBlockOf(md(agent));
  expect(block).toContain(`- ${hostRoot(agent)}/shared/everyone/: for what the whole team needs.`);
  expect(block).toContain(
    `- ${hostRoot(agent)}/shared/brownie/: the project Brownie: "The product."`,
  );
  expect(md(other)).not.toMatch(/project|brownie\/shared\/brownie/i);
});

test("an agent whose adding failed reads of no project at its next start, and gets no note", async () => {
  const drive = createFakeDrive();
  const log = { warn: vi.fn(), error: vi.fn() };
  const acl = new AclSync({ db: t.db, drive, log });
  onTestFinished(() => acl.stop());
  const notes = new ProjectNotes({
    db: t.db,
    acl,
    store: new EventStore(t.db),
    adopt: async () => {},
    place: async () => ({ driveRoot: "/drive", host: false }),
    log,
  });
  const service = new ProjectService({
    db: t.db,
    acl,
    drive,
    notes,
    deleting: () => undefined,
    writes: new ProjectWrites({}),
    log,
  });
  const by = {
    kind: "agent",
    id: agent.id,
    ref: testRef(agent.id),
    handle: agent.handle,
  } as const;
  const { project } = await service.create(by, { name: "Website" });
  const refuse = vi.spyOn(drive, "setAcl").mockRejectedValue(new DriveError(500, "internal", "no"));
  await expect(service.addAgents(by, project.id, [agent.id])).rejects.toMatchObject({
    code: "project_drive_failed",
  });
  await notes.idle();
  await prepareStart(agent, { agentToken: "tok" });
  expect(md(agent)).not.toMatch(/website/i);
  const told = () => t.sql`select 1 from messages
    where to_id = ${agent.id} and notice = 'project_changed'`;
  expect(await told()).toHaveLength(0);

  // The same add, once the drive takes it.
  refuse.mockRestore();
  await service.addAgents(by, project.id, [agent.id]);
  await notes.idle();
  await prepareStart(agent, { agentToken: "tok" });
  expect(md(agent)).toContain("the project Website");
  expect(await told()).toHaveLength(1);
});

test("an archived project isn't in the instructions of its agent or of a Chief of Staff", async () => {
  await seedProject("Brownie", [agent.id]);
  const chief = await seedAgent({ yaml: LEAD_YAML });
  await t.sql`update agents set chief_of_staff = true where id = ${chief.id}`;
  await t.sql`update projects set archived_at = now()`;
  for (const a of [agent, await reload(chief.id)]) {
    await prepareStart(a, { agentToken: "tok" });
    expect(sharedBlockOf(md(a))).toContain("/shared/everyone/");
    expect(md(a)).not.toMatch(/project Brownie|shared\/brownie/);
  }
});

test("a session reads about its agent's projects", async () => {
  await seedProject("Brownie", [agent.id]);
  const session = await seedAgent({ yaml: LEAD_YAML, reportsTo: agent.id, kind: "session" });
  await prepareStart(agent, { agentToken: "tok" });
  const mine = sharedBlockOf(md(agent));
  await prepareStart(session, { agentToken: "tok" });
  const its = sharedBlockOf(onDrive(agent, `.claude-config-${testRef(session.id)}/CLAUDE.md`));
  expect(its).toContain("the project Brownie");
  expect(its).toBe(mine);
});

test.each(["its agent", "its agent's session"])(
  "a spawned agent reads about its agent's projects, spawned by %s; a persistent agent under the same agent reads of none",
  async (spawner) => {
    await seedProject("Brownie", [agent.id]);
    const session = await seedAgent({ yaml: LEAD_YAML, reportsTo: agent.id, kind: "session" });
    const spawned = await seedAgent({
      yaml: LEAD_YAML,
      kind: "ephemeral",
      reportsTo: spawner === "its agent" ? agent.id : session.id,
    });
    const report = await seedAgent({ yaml: LEAD_YAML, reportsTo: agent.id });
    for (const a of [agent, spawned, report]) await prepareStart(a, { agentToken: "tok" });

    const its = sharedBlockOf(md(spawned));
    expect(its).toContain(`${hostRoot(spawned)}/shared/brownie/: the project Brownie`);
    expect(its.replaceAll(hostRoot(spawned), hostRoot(agent))).toBe(sharedBlockOf(md(agent)));
    expect(sharedBlockOf(md(report))).toContain("/shared/everyone/");
    expect(md(report)).not.toMatch(/project|shared\/brownie/i);
  },
);

test("a Chief of Staff reads about every project, assigned or not", async () => {
  await t.sql`update agents set chief_of_staff = true where id = ${agent.id}`;
  await seedProject("Brownie", []);
  await prepareStart(await reload(agent.id), { agentToken: "tok" });
  expect(sharedBlockOf(md(agent))).toContain("the project Brownie");
  expect(sharedBlockOf(md(agent))).toContain("You can open every project.");
});

test("the manager is described in CLAUDE.md", async () => {
  const boss = await seedAgent({ handle: "boss", yaml: LEAD_YAML, displayName: "The Boss" });
  await t.sql`update agents set reports_to = ${boss.id} where id = ${agent.id}`;
  await prepareStart(agent, { agentToken: "tok" }); // stale row: prepareStart must reload
  expect(md(agent)).toContain(`- Manager: <@${testRef(boss.id)}|boss> (The Boss)`);
});

test("a peer's description an agent wrote is quoted with that agent's current handle; a human-written one is not", async () => {
  const ceo = await seedAgent({ handle: "ceo", yaml: LEAD_YAML, displayName: "CEO" });
  await t.sql`update agents set reports_to = ${ceo.id} where id = ${agent.id}`;
  const dev = await seedAgent({
    handle: "dev",
    yaml: LEAD_YAML,
    displayName: "Dev",
    description: "Builds.",
    descriptionBy: agent.id,
    reportsTo: ceo.id,
  });
  const qa = await seedAgent({
    handle: "qa",
    yaml: LEAD_YAML,
    displayName: "QA",
    description: "Tests.",
    reportsTo: ceo.id,
  });
  await prepareStart(agent, { agentToken: "tok" });
  const text = md(agent);
  expect(text).toContain(
    `- <@${testRef(dev.id)}|dev> (Dev), written by <@${testRef(agent.id)}|${agent.handle}>: "Builds."`,
  );
  expect(text).toContain(`- <@${testRef(qa.id)}|qa> (QA): Tests.`);
});

test("vis row 11: an agent reporting to a Chief of Staff's owner neither lists it nor sees its handle as a writer", async () => {
  const owner = agent.reportsTo;
  const [user] = await t.sql`select name from users where id = ${owner}`;
  const label = `${String(user?.name).split(/\s+/)[0]}'s Chief of Staff`;
  const chief = await seedAgent({
    handle: "mgr-chief-of-staff",
    yaml: LEAD_YAML,
    displayName: "Secret Aide",
    reportsTo: owner,
  });
  await t.sql`update agents set chief_of_staff = true where id = ${chief.id}`;
  // The Chief of Staff wrote a peer's description and this agent's own.
  const peer = await seedAgent({
    handle: "peer",
    yaml: LEAD_YAML,
    displayName: "Peer",
    description: "Builds.",
    descriptionBy: chief.id,
    reportsTo: owner,
  });
  await t.sql`update agents set description = 'Leads.', description_by = ${chief.id} where id = ${agent.id}`;
  await prepareStart(await reload(agent.id), { agentToken: "tok" });
  const text = md(agent);
  expect(text).toContain(`- <@${testRef(peer.id)}|peer> (Peer), written by ${label}: "Builds."`);
  expect(text).toContain(`- Description, written by ${label}: "Leads."`);
  expect(text).not.toContain("mgr-chief-of-staff");
  expect(text).not.toContain(testRef(chief.id));
  expect(text).not.toContain("Secret Aide");
});

test("a persistent agent without may_spawn has no Spawning section", async () => {
  await prepareStart(agent, { agentToken: "tok" });
  expect(md(agent)).not.toContain("## Spawning");
});

// ---------- Failing closed ----------

test.each([
  [
    "missing secret",
    async () => t.sql`delete from secrets where key = 'gh-work'`,
    "Secret for GH_TOKEN isn't set. Add it in Settings → Secrets.",
    "secrets",
  ],
  [
    "bad key",
    async () => t.sql`update credentials set value_enc = ${Buffer.from([1, 2, 3])}`,
    "Can't decrypt credential work. Was BROWNIE_SECRET_KEY changed?",
    "credentials",
  ],
  [
    "bad secret blob",
    async () => t.sql`update secrets set value_enc = ${Buffer.from([1, 2, 3])}`,
    "Can't decrypt the secret for GH_TOKEN. Was BROWNIE_SECRET_KEY changed?",
    "secrets",
  ],
])("fails closed: %s", async (_n, mutate, message, fix) => {
  await mutate();
  await expect(prepareStart(agent, { agentToken: "tok" })).rejects.toMatchObject({
    name: "AgentStartError",
    ...(message ? { message } : {}),
    fix,
  });
});

// ---------- Secrets by key (spec §5.5, §6) ----------

test("two env names assigned the same key are both named, and neither value is in the env", async () => {
  await writeConfig(
    agent,
    "agent.yaml",
    "harness: claude\nrunner: this-machine-host\nsecrets:\n  GH_TOKEN: gh-work\n  GITHUB_TOKEN: gh-work\n",
  );
  const spec = await prepareStart(agent, { agentToken: "tok" });
  expect(Object.values(spec.env)).not.toContain("gh-1");
  expect(md(agent)).toContain(secretsLine(["GH_TOKEN", "GITHUB_TOKEN"]));
});

test("two keys under two env names: both are checked and named, neither value is in the env", async () => {
  await writeConfig(
    agent,
    "agent.yaml",
    "harness: claude\nrunner: this-machine-host\nsecrets:\n  GH_TOKEN: gh-work\n  GH_TOKEN_PERSONAL: npm\n",
  );
  const spec = await prepareStart(agent, { agentToken: "tok" });
  expect(Object.values(spec.env)).not.toContain("gh-1");
  expect(Object.values(spec.env)).not.toContain("npm-1");
  expect(md(agent)).toContain(secretsLine(["GH_TOKEN", "GH_TOKEN_PERSONAL"]));
});

/** Every string an AgentStartError carries outward: its message, diagnosis and detail. */
const carried = (e: unknown) => {
  if (!(e instanceof AgentStartError)) throw e;
  return [e.message, e.diagnosis, e.detail ?? "", String(e.fix ?? "")].join("\n");
};
const failure = (a: AgentRecord) =>
  prepareStart(a, { agentToken: "tok" }).then(
    () => {
      throw new Error("the start succeeded");
    },
    (e: unknown) => e,
  );

test("a token pasted where the key goes names the env var, never the token", async () => {
  // A schema-valid key (lowercase, digits, hyphens) that names no secret: the start says which env var is missing.
  await writeConfig(
    agent,
    "agent.yaml",
    "harness: claude\nrunner: this-machine-host\nsecrets:\n  GH_TOKEN: ghptok3nlike0value\n",
  );
  const e = await failure(agent);
  expect(e).toMatchObject({
    name: "AgentStartError",
    message: "Secret for GH_TOKEN isn't set. Add it in Settings → Secrets.",
    fix: "secrets",
  });
  expect(carried(e)).not.toContain("ghptok3nlike0value");
});

test("a pasted token with characters a key can't have fails as an invalid config, the token nowhere", async () => {
  await writeConfig(
    agent,
    "agent.yaml",
    "harness: claude\nrunner: this-machine-host\nsecrets:\n  GH_TOKEN: ghp_tok3nlike0value\n",
  );
  const e = await failure(agent);
  expect(e).toMatchObject({
    name: "AgentStartError",
    message: `The configuration of @${agent.handle} is invalid. Fix it in Configure.`,
    fix: "config",
  });
  expect(carried(e)).not.toContain("ghp_tok3nlike0value");
});

test.each([
  ["missing", "some-key", async () => {}],
  [
    "undecryptable",
    "gh-work",
    async () =>
      t.sql`update secrets set value_enc = ${Buffer.from([1, 2, 3])} where key = 'gh-work'`,
  ],
])(
  "an env name that isn't plain upper-case (%s) gets the constant, the name and key nowhere",
  async (_n, key, mutate) => {
    await mutate();
    await writeConfig(
      agent,
      "agent.yaml",
      `harness: claude\nrunner: this-machine-host\nsecrets:\n  ghp_Tok3nLike: ${key}\n`,
    );
    const e = await failure(agent);
    expect(e).toMatchObject({
      name: "AgentStartError",
      message: "A secret entry in this agent's config is invalid.",
    });
    expect(carried(e)).not.toContain("ghp_Tok3nLike");
    expect(carried(e)).not.toContain(key);
  },
);

test("the decrypt failure names the env var, never the key", async () => {
  await t.sql`update secrets set value_enc = ${Buffer.from([1, 2, 3])} where key = 'gh-work'`;
  const e = await failure(agent);
  expect(e).toMatchObject({
    message: "Can't decrypt the secret for GH_TOKEN. Was BROWNIE_SECRET_KEY changed?",
    fix: "secrets",
  });
  expect(carried(e)).not.toContain("gh-work");
});

test.each([
  ["the old list shape", "secrets: [GH_TOKEN]\n"],
  ["a reserved env name", "secrets:\n  PATH: gh-work\n"],
  ["a Brownie-owned env name", "secrets:\n  CLAUDE_CODE_OAUTH_TOKEN: gh-work\n"],
])("a hand-edited secrets entry with %s fails with the invalid-config copy", async (_n, yaml) => {
  await writeConfig(agent, "agent.yaml", `harness: claude\nrunner: this-machine-host\n${yaml}`);
  const e = await failure(agent);
  expect(e).toMatchObject({
    name: "AgentStartError",
    message: `The configuration of @${agent.handle} is invalid. Fix it in Configure.`,
    fix: "config",
  });
  expect(carried(e)).not.toContain("gh-work");
});

test("archived agents never start", async () => {
  await t.sql`update agents set archived_at = now()`;
  await expect(prepareStart(agent, { agentToken: "tok" })).rejects.toMatchObject({
    name: "AgentArchivedError",
    message: `@${agent.handle} is archived. Restore it first.`,
  });
});

test.each([
  ["agent.yaml doesn't parse", "agent.yaml", "runtime: [local"],
  ["agent.yaml has a stray key", "agent.yaml", `${LEAD_YAML}name: 5\n`],
  ["settings.json isn't JSON", "settings.json", "{"],
])("an invalid config is an AgentStartError with the config fix: %s", async (_n, file, text) => {
  await writeConfig(agent, file, text);
  await expect(prepareStart(agent, { agentToken: "tok" })).rejects.toMatchObject({
    name: "AgentStartError",
    message: `The configuration of @${agent.handle} is invalid. Fix it in Configure.`,
    fix: "config",
  });
});

test("prepare runs under the workspace lock for the agent's ref", async () => {
  let release = () => {};
  const held = lock.run(
    testRef(agent.id),
    () =>
      new Promise<void>((r) => {
        release = r;
      }),
  );
  let done = false;
  const p = prepareStart(agent, { agentToken: "tok" }).then((s) => {
    done = true;
    return s;
  });
  await new Promise((r) => setTimeout(r, 100));
  expect(done).toBe(false);
  release();
  await held;
  await p;
  expect(done).toBe(true);
});

test("gate off: a start on This machine (Host) fails closed with its reason, before prepare; nothing is touched", async () => {
  const prepare = vi.spyOn(drivePrepare, "prepare");
  brownieConfig.allowHostRunners = false;
  try {
    await expect(prepareStart(agent, { agentToken: "tok" })).rejects.toMatchObject({
      name: "AgentStartError",
      message: "Host runners are turned off on this server.",
      fix: "runner",
    });
    expect(prepare).not.toHaveBeenCalled();
  } finally {
    brownieConfig.allowHostRunners = true;
    prepare.mockRestore();
  }
});

test("gate off: an agent on This machine (Docker) is never gated", async () => {
  const a = await seedAgent({ yaml: "harness: claude\nrunner: this-machine-docker\n" });
  brownieConfig.allowHostRunners = false;
  try {
    expect((await prepareStart(a, { agentToken: "tok" })).runner.name).toBe("this-machine-docker");
  } finally {
    brownieConfig.allowHostRunners = true;
  }
});

test("a Host start leaves the journal reap to the runtime, and removes only a sandboxed runner's leftover workload", async () => {
  const { docker, host } = runners.fakes;
  const reap = async (): Promise<undefined> => {
    throw new Error("the journal reap must not run in prepare");
  };
  host.isolation.onStop = reap;
  host.isolation.onRemove = reap;
  await prepareStart(agent, { agentToken: "tok" });
  expect(host.isolation.stopCalls).toEqual([]);
  expect(host.isolation.removeCalls).toEqual([]);
  expect(docker.isolation.stopCalls).toEqual([]);
  expect(docker.isolation.removeCalls).toEqual([
    { ownerId: agent.id, ownerRef: testRef(agent.id), agentId: agent.id },
  ]);
});

test("a Docker start stops its own leftover workload and never reads the Host journal", async () => {
  const { docker, host } = runners.fakes;
  const a = await seedAgent({ yaml: "harness: claude\nrunner: this-machine-docker\n" });
  await prepareStart(a, { agentToken: "tok" });
  expect(docker.isolation.stopCalls).toEqual([
    { ownerId: a.id, ownerRef: testRef(a.id), agentId: a.id },
  ]);
  expect(host.isolation.stopCalls).toEqual([]);
  expect(host.isolation.removeCalls).toEqual([]);
});

test("a hand-edited agent.yaml naming a runner this server lacks fails the start by name, before prepare", async () => {
  const a = await seedAgent({ yaml: "harness: claude\nrunner: gpu-box\n" });
  const prepare = vi.spyOn(drivePrepare, "prepare");
  try {
    await expect(prepareStart(a, { agentToken: "tok" })).rejects.toMatchObject({
      name: "AgentStartError",
      message: "Runner `gpu-box` doesn't exist on this server.",
    });
    expect(prepare).not.toHaveBeenCalled();
  } finally {
    prepare.mockRestore();
  }
});

// ---------- Spec §9, S7 §6.3: a spawned agent inherits from its spawner's current state at every start ----------

const CHILD_YAML =
  "harness: claude\nrunner: this-machine-host\nsecrets:\n  GH_TOKEN: gh-work\n  NPM_TOKEN: npm\n";
/**
 * The fixture's lead (secrets { GH_TOKEN }, deny `Bash(rm:*)`) spawned a child whose own config (the
 * profile's copy) assigns GH_TOKEN and NPM_TOKEN and denies `Bash(curl:*)`.
 */
async function seedChild(yaml = CHILD_YAML) {
  await writeConfig(agent, "settings.json", deny(["Bash(rm:*)"], ["Never push to main"]));
  return seedAgent({
    handle: `dev-ab${seq + 1}`,
    yaml,
    files: { "settings.json": deny(["Bash(curl:*)"]) },
    kind: "ephemeral",
    reportsTo: agent.id,
    displayName: "Dev · ab",
    description: "Builds the thing.",
  });
}

test("a child whose spawner moved to another runner can't start; one whose spawner is unchanged starts", async () => {
  const child = await seedChild();
  await prepareStart(child, { agentToken: "tok" });
  await writeConfig(
    agent,
    "agent.yaml",
    "harness: claude\nrunner: this-machine-docker\nsecrets:\n  GH_TOKEN: gh-work\n",
  );
  const err = await prepareStart(child, { agentToken: "tok" }).catch((e) => e);
  expect(err).toBeInstanceOf(AgentStartError);
  expect(err.message).toBe(
    "This agent's spawner moved to another runner, so it can't start here. Its spawner can spawn it again.",
  );
});

test("a child's start: its own secrets (the spawner holds only GH_TOKEN), only its own rules in settings.json", async () => {
  const child = await seedChild();
  const spec = await prepareStart(child, { agentToken: "tok" });
  expect(spec.env).not.toHaveProperty("GH_TOKEN");
  expect(spec.env).not.toHaveProperty("NPM_TOKEN");
  const settings = settingsOf(child);
  expect(settings.permissions.deny).not.toContain("Bash(rm:*)");
  expect(settings.permissions.deny).toContain("Bash(curl:*)");
  expect(JSON.stringify(settings.autoMode)).not.toContain("Never push to main");
  expect(md(child)).toContain(secretsLine(["GH_TOKEN", "NPM_TOKEN"]));
});

test("a child without a credential of its own starts on its spawner's current one", async () => {
  const child = await seedChild("harness: claude\nrunner: this-machine-host\n");
  await t.db.insert(schema.credentials).values({
    id: "c2",
    name: "other",
    harness: "claude",
    kind: "oauth_token",
    valueEnc: vault.seal("tok-2", "credentials:c2"),
  });
  // The spawner moves to `other`: the child must not keep a credential the spawner dropped.
  await writeConfig(
    agent,
    "agent.yaml",
    LEAD_YAML.replace("credential: work", "credential: other"),
  );
  const spec = await prepareStart(child, { agentToken: "tok" });
  expect(spec.env.CLAUDE_CODE_OAUTH_TOKEN).toBe("tok-2");
  expect(Object.values(spec.env)).not.toContain("tok-1");
  expect(spec.credentialId).toBe("c2"); // the runtime records turns and rate limits on it (S10 §5.2)
});

test("an auto lead with deny rules spawns a bypass profile and the child runs bypass with only its profile's rules", async () => {
  // permission_mode: bypass needs a sandboxed runner, and the child runs on its spawner's.
  await writeConfig(
    agent,
    "agent.yaml",
    LEAD_YAML.replace("runner: this-machine-host", "runner: this-machine-docker"),
  );
  const child = await seedChild(
    "harness: claude\nrunner: this-machine-docker\npermission_mode: bypass\n",
  );
  await expect(prepareStart(child, { agentToken: "tok" })).resolves.toBeDefined();
  const settings = settingsOf(child);
  expect(settings.permissions.defaultMode).toBe("bypassPermissions");
  expect(settings.permissions.deny).toContain("Bash(curl:*)");
  expect(settings.permissions.deny).not.toContain("Bash(rm:*)");
  expect(JSON.stringify(settings.autoMode)).not.toContain("Never push to main");
});

test.each([
  [
    "it is archived",
    async () =>
      t.db
        .update(schema.agents)
        .set({ archivedAt: new Date() })
        .where(eq(schema.agents.id, agent.id)),
  ],
  [
    "it is terminated",
    async () => {
      // Only an ephemeral row can be terminated (CHECK), so the spawner is itself spawned by a top agent.
      const top = await seedAgent({ yaml: LEAD_YAML });
      await t.db
        .update(schema.agents)
        .set({ kind: "ephemeral", reportsTo: top.id, terminatedAt: new Date() })
        .where(eq(schema.agents.id, agent.id));
    },
  ],
])("a child fails closed when its spawner isn't active: %s", async (_n, mutate) => {
  const child = await seedChild();
  await mutate();
  const prepare = vi.spyOn(drivePrepare, "prepare");
  try {
    await expect(prepareStart(child, { agentToken: "tok" })).rejects.toMatchObject({
      name: "AgentStartError",
      message: `@${agent.handle}, which spawned @${child.handle}, isn't active, so @${child.handle} can't start.`,
      fix: undefined,
    });
    expect(prepare).not.toHaveBeenCalled();
  } finally {
    prepare.mockRestore();
  }
});

test.each([
  ["its agent.yaml doesn't parse", "agent.yaml", "runtime: [local"],
  ["its settings.json isn't JSON", "settings.json", "{"],
  ["its yaml env names a Brownie-owned var", "agent.yaml", `${LEAD_YAML}env:\n  PATH: /x\n`],
])("a child fails closed when its spawner's config can't be read: %s", async (_n, file, text) => {
  const child = await seedChild();
  await writeConfig(agent, file, text);
  const prepare = vi.spyOn(drivePrepare, "prepare");
  try {
    // The spawner's own error names its configuration, which the child's owner can't act on from here: no fix.
    await expect(prepareStart(child, { agentToken: "tok" })).rejects.toMatchObject({
      name: "AgentStartError",
      message: `The configuration of @${agent.handle}, which spawned @${child.handle}, can't be read, so @${child.handle} can't start.`,
      fix: undefined,
    });
    expect(prepare).not.toHaveBeenCalled();
  } finally {
    prepare.mockRestore();
  }
});

// The DB keeps a spawned row's reports_to set and pointing at a principal (NOT NULL + FK), so a missing spawner is
// reached only through a stale row: checkSpawner is called directly with one.
test("checkSpawner fails closed with no fix when the spawner row doesn't exist", async () => {
  const child = await seedChild();
  await expect(
    checkSpawner(
      { db: t.db, resolver },
      { ...child, reportsTo: "ghost" },
      await resolver.effective(child, agent),
    ),
  ).rejects.toMatchObject({
    name: "AgentStartError",
    message: `The agent that spawned @${child.handle} no longer exists, so @${child.handle} can't start.`,
    fix: undefined,
  });
});

test("a spawner's CLAUDE.md has the Spawning section; its spawned report is quoted", async () => {
  await writeConfig(agent, "agent.yaml", `${LEAD_YAML}may_spawn: [dev]\n`);
  const child = await seedChild();
  await t.db
    .update(schema.agents)
    .set({ description: 'Ship "it" <now>' })
    .where(eq(schema.agents.id, child.id));
  await prepareStart(agent, { agentToken: "tok" });
  const lead = md(agent);
  expect(lead).toContain("## Spawning");
  expect(lead).toContain(
    `- <@${testRef(child.id)}|${child.handle}> (Dev · ab), written by <@${testRef(agent.id)}|${agent.handle}>: "Ship 'it' now"`,
  );
  await prepareStart(child, { agentToken: "tok" });
  const own = md(child);
  expect(own).toContain(
    `You are a spawned agent: <@${testRef(agent.id)}|${agent.handle}> spawned you for one piece of work.`,
  );
  expect(own).toContain("## Your lifecycle");
  expect(own).not.toContain("## Spawning");
});

// ---------- A spawned agent's own config ----------

test("a spawner's config moving on never narrows the child's secrets", async () => {
  const child = await seedChild();
  // The spawner's config moved on: it dropped its secrets.
  await writeConfig(agent, "agent.yaml", "harness: claude\nrunner: this-machine-host\n");
  await prepareStart(child, { agentToken: "tok" });
  expect(md(child)).toContain(secretsLine(["GH_TOKEN", "NPM_TOKEN"]));
});

test("a spawned agent reads its own secrets, never its spawner's", async () => {
  // The spawner holds NPM_TOKEN under a name the child doesn't list: the child doesn't get it.
  await writeConfig(
    agent,
    "agent.yaml",
    "harness: claude\nrunner: this-machine-host\nsecrets:\n  NPM_TOKEN: npm\n  EXTRA: gh-work\n",
  );
  const child = await seedChild(
    "harness: claude\nrunner: this-machine-host\nsecrets:\n  GH_TOKEN: gh-work\n",
  );
  const spec = await prepareStart(child, { agentToken: "tok" });
  expect(md(child)).toContain(secretsLine(["GH_TOKEN"]));
  expect(spec.env).not.toHaveProperty("NPM_TOKEN");
  expect(spec.env).not.toHaveProperty("EXTRA");
  expect(Object.values(spec.env)).not.toContain("npm-1");
  // A spawner whose own secret is missing doesn't fail the child: its map is never read.
  await t.sql`delete from secrets where key = 'npm'`;
  await expect(prepareStart(child, { agentToken: "tok" })).resolves.toBeDefined();
});

test("a spawned agent whose own secret is missing fails closed with the copy", async () => {
  const child = await seedChild();
  await t.sql`delete from secrets where key = 'npm'`;
  await expect(prepareStart(child, { agentToken: "tok" })).rejects.toMatchObject({
    name: "AgentStartError",
    message: "Secret for NPM_TOKEN isn't set. Add it in Settings → Secrets.",
  });
});

// ---------- The built-in browser (browser spec §6.1, T19) ----------

const BROWSER_YAML = `${LEAD_YAML}browser:\n  enabled: true\n`;
const browserPrepare = (
  run: (bin: string, args: string[]) => Promise<{ code: number; stdout: string }>,
  browserSupported?: (
    runner: string,
  ) => Promise<{ ok: true } | { ok: false; reason: "rootless" | "root" | "no_browser" }>,
) => {
  const prepare = createPrepareStart({
    db: t.db,
    config: brownieConfig,
    harnesses: testHarnesses(new FakeDriver()),
    vault,
    prepare: drivePrepare,
    resolver,
    lock,
    runners: thisMachineTestRunners({
      allowHostRunners: () => brownieConfig.allowHostRunners,
      agentPort: brownieConfig.agentPort,
    }),
    neighborhood: new Neighborhood(t.db),
    agentBrowserRun: run,
    agentBrowserPin: "0.45.0",
    ...(browserSupported ? { browserSupported } : {}),
  });
  return (a: AgentRecord) => prepare(a, { agentToken: "tok-b" });
};
const found = (v: string) => async () => ({ code: 0, stdout: `agent-browser ${v}\n` });

test("with browser on, a local agent's env points at its own listener with its token", async () => {
  await writeConfig(agent, "agent.yaml", BROWSER_YAML);
  const spec = await browserPrepare(found("0.45.0"))(agent);
  expect(spec.env.AGENT_BROWSER_CDP).toBe(`ws://127.0.0.1:${brownieConfig.agentPort}/browser`);
  expect(JSON.parse(spec.env.AGENT_BROWSER_CDP_HEADERS as string)).toEqual({
    Authorization: "Bearer tok-b",
  });
  expect(spec.env.BROWNIE_URL).toBe(`http://127.0.0.1:${brownieConfig.agentPort}`);
});

test("a Docker agent reaches Brownie and its browser through the relay on its own network", async () => {
  await writeConfig(
    agent,
    "agent.yaml",
    BROWSER_YAML.replace("runner: this-machine-host", "runner: this-machine-docker"),
  );
  let checks = 0;
  const prepare = createPrepareStart({
    db: t.db,
    config: brownieConfig,
    harnesses: testHarnesses(new FakeDriver()),
    vault,
    prepare: drivePrepare,
    resolver,
    lock,
    runners: thisMachineTestRunners({ allowHostRunners: () => brownieConfig.allowHostRunners }),
    neighborhood: new Neighborhood(t.db),
    agentBrowserRun: async () => {
      checks += 1;
      return { code: 1, stdout: "" };
    },
  });
  const spec = await prepare(agent, { agentToken: "tok-b" });
  expect(spec.env.AGENT_BROWSER_CDP).toBe("ws://brownie:7000/browser");
  expect(spec.env.BROWNIE_URL).toBe("http://brownie:7000");
  expect(spec.env.PATH).toBeUndefined();
  expect(spec.browserNotice).toBeUndefined();
  expect(checks).toBe(0); // a Docker start never checks the host's agent-browser
});

test("with browser off, neither variable is set and nothing is checked", async () => {
  const spec = await browserPrepare(async () => {
    throw new Error("must not run");
  })(agent);
  expect(spec.env).not.toHaveProperty("AGENT_BROWSER_CDP");
  expect(spec.env).not.toHaveProperty("AGENT_BROWSER_CDP_HEADERS");
  expect(spec.browserNotice).toBeUndefined();
});

test("a missing agent-browser starts the agent with one notice carrying the install hint", async () => {
  await writeConfig(agent, "agent.yaml", BROWSER_YAML);
  const spec = await browserPrepare(async () => {
    throw new Error("ENOENT");
  })(agent);
  expect(spec.browserNotice).toEqual({
    type: "browser_tool_missing",
    text: "agent-browser isn't installed; Brownie expects 0.45.0. Install it with `npm i -g agent-browser@0.45.0`.",
  });
});

test("a different version starts the agent with a notice naming both versions", async () => {
  await writeConfig(agent, "agent.yaml", BROWSER_YAML);
  const spec = await browserPrepare(found("0.44.1"))(agent);
  expect(spec.browserNotice?.text).toContain("agent-browser 0.44.1 is installed");
  expect(spec.browserNotice?.text).toContain("expects 0.45.0");
});

test("the matching version queues nothing", async () => {
  await writeConfig(agent, "agent.yaml", BROWSER_YAML);
  expect((await browserPrepare(found("0.45.0"))(agent)).browserNotice).toBeUndefined();
});

test("with browser on, the agent's CLAUDE.md carries the browser lines", async () => {
  await writeConfig(agent, "agent.yaml", BROWSER_YAML);
  await browserPrepare(found("0.45.0"))(agent);
  expect(md(agent)).toContain("423 Locked");
});

test.each([
  ["rootless", "The built-in browser can't run on This machine (Host): its Docker is rootless."],
  ["root", "The built-in browser can't run while Brownie runs as root."],
  ["no_browser", "The built-in browser needs a Docker runner. Move this agent to one to use it."],
] as const)(
  "an unsupported setup (%s) starts the agent with the one unsupported notice",
  async (reason, text) => {
    await writeConfig(agent, "agent.yaml", BROWSER_YAML);
    let checks = 0;
    const asked: string[] = [];
    const spec = await browserPrepare(
      async () => {
        checks += 1;
        return { code: 0, stdout: "agent-browser 0.45.0\n" };
      },
      async (runner) => {
        asked.push(runner);
        return { ok: false, reason };
      },
    )(agent);
    // The agent's own runner is asked (runners spec §11).
    expect(asked).toEqual(["this-machine-host"]);
    expect(spec.browserNotice).toEqual({ type: "browser_unsupported", text });
    expect(checks).toBe(0);
  },
);

test("a throwing support probe never fails the start", async () => {
  await writeConfig(agent, "agent.yaml", BROWSER_YAML);
  const spec = await browserPrepare(found("0.45.0"), async () => {
    throw new Error("docker down");
  })(agent);
  expect(spec.browserNotice).toBeUndefined();
});

test("a supported setup with browser off never probes support", async () => {
  let probes = 0;
  await browserPrepare(found("0.45.0"), async () => {
    probes += 1;
    return { ok: false, reason: "rootless" };
  })(agent);
  expect(probes).toBe(0);
});

// ---------- Docker inside: the start mode (T-11 spec §6.7, Q6, Q7) ----------

/** A Docker-capable preparer whose host Sysbox read is the test's; the setting is read from the agent's agent.yaml. */
function insidePrepare(sysbox: (o: { fresh: true }) => Promise<SysboxSupport>) {
  return createPrepareStart({
    db: t.db,
    config: brownieConfig,
    harnesses: testHarnesses(new FakeDriver()),
    vault,
    prepare: drivePrepare,
    resolver,
    lock,
    runners: thisMachineTestRunners({ allowHostRunners: () => brownieConfig.allowHostRunners }),
    neighborhood: new Neighborhood(t.db),
    dockerSetting: async (ref) => (await configs.dockerOf(ref)).enabled,
    sysbox,
  });
}

const DOCKER_ON = "harness: claude\nrunner: this-machine-docker\ndocker:\n  enabled: true\n";

test.each([
  [
    "off: the setting is off, and Sysbox is never asked",
    "harness: claude\nrunner: this-machine-docker\n",
    "present",
    "off",
  ],
  [
    "off: a runner that isn't sandboxed with the setting on (Q6), no image and Sysbox never asked",
    DOCKER_ON.replace("runner: this-machine-docker", "runner: this-machine-host"),
    "present",
    "off",
  ],
  ["on: the setting on and Sysbox present", DOCKER_ON, "present", "on"],
  [
    "unavailable:no_sysbox: the setting on and Sysbox absent",
    DOCKER_ON,
    "absent",
    "unavailable:no_sysbox",
  ],
  [
    "unavailable:unknown: the setting on and Sysbox unknown",
    DOCKER_ON,
    "unknown",
    "unavailable:unknown",
  ],
] as const)("start mode, %s", async (_name, yaml, sysbox, mode) => {
  const a = await seedAgent({ yaml });
  const ref = testRef(a.id);
  const probe = vi.fn(async () => sysbox);
  const spec = await insidePrepare(probe)(a, { agentToken: "tok" });
  expect(spec.workload.dockerInside).toBe(mode);
  if (yaml.includes("runner: this-machine-host")) expect(spec.workload.image).toBeUndefined();
  else expect(spec.workload).toMatchObject({ ownerRef: ref, image: "img:default" });
  if (mode === "off") expect(probe).not.toHaveBeenCalled();
  else expect(probe).toHaveBeenCalledWith({ fresh: true });
});
