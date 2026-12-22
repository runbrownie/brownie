import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { schema } from "@brownie/db";
import type { Actor, AgentConfigFile, AgentSummary, IdentityChanges } from "@brownie/shared";
import { vi } from "vitest";
import { OrgActions } from "../../chief-of-staff/org-actions.ts";
import { loadConfig } from "../../config.ts";
import { AclSync } from "../../drive/acl-sync.ts";
import { createFakeDrive } from "../../drive/testing/fake-drive.ts";
import { testKitIndex } from "../../kits/testing/fake-kits.ts";
import type { PeerChange } from "../../messaging/router.ts";
import { ProfileIndex } from "../../profiles/profile-index.ts";
import { writeProfileFiles } from "../../profiles/testing/profile-files.ts";
import { thisMachineTestRunners } from "../../runners/testing/this-machine.ts";
import { createTestDb } from "../../test/helpers.ts";
import { hostOnlyLibrary } from "../../test/library.ts";
import { seedTestUser } from "../../test/principals.ts";
import { KeyedMutex } from "../../workspace/lock.ts";
import { Workspace } from "../../workspace/workspace.ts";
import { AgentService } from "../agent-service.ts";
import { PolicyInputs } from "../policy-inputs.ts";
import { agentDoc, type DocAt, setAgentDocs, testConfigStore } from "./config-agents.ts";
import { FakeDriver } from "./fake-driver.ts";
import { testHarnesses } from "./harnesses.ts";

const silent = { debug() {}, info() {}, warn() {}, error() {} };

/**
 * An `AgentService` over a fresh test database and `BROWNIE_HOME`, with the real profile index, workspace and config
 * store, and recording stand-ins for the runtimes, the router and the bus (no process ever starts). Brownie's
 * local-runtime gate is the mutable `defaults.allowLocal`.
 */
export async function makeAgentServiceHarness() {
  const t = await createTestDb();
  const home = mkdtempSync(path.join(tmpdir(), "agent-svc-"));
  const hostClaude = mkdtempSync(path.join(tmpdir(), "agent-svc-host-"));
  const config = loadConfig({
    DATABASE_URL: t.url,
    BROWNIE_SECRET_KEY: "k".repeat(40),
    BROWNIE_HOME: home,
    BROWNIE_HOST_CLAUDE_DIR: hostClaude,
  });
  const library = hostOnlyLibrary(hostClaude, home);
  const lock = new KeyedMutex();
  const defaults = {
    /** Brownie's Host runner gate. */
    allowLocal: true,
    /** Whether the boot probe found Claude Code. */
    claudeInstalled: true,
    /** Whether the harness can start agent sessions (`caps.sessions`). */
    sessions: true,
    /** The team's default runner (`settings.defaultRunner`); unset is This machine (Docker). */
    defaultRunner: undefined as string | undefined,
  };
  const runners = thisMachineTestRunners({ allowHostRunners: () => defaults.allowLocal });
  const policy = new PolicyInputs({ runners });
  const configs = testConfigStore(t.db, home, lock);
  const kits = testKitIndex({ db: t.db, brownieHome: home, library, configs, policy });
  const profiles = new ProfileIndex({ db: t.db, config, library, policy, runners, configs, kits });
  const claude = testHarnesses(new FakeDriver());
  const workspace = new Workspace({
    brownieHome: home,
    library,
    harnesses: claude,
    cliBundle: home,
    lock,
  });
  const runtimes = {
    get: vi.fn(async (_id: string) => undefined),
    refresh: vi.fn(async (_id: string) => {}),
    statusOf: vi.fn((_a: { id: string }) => "hibernated" as const),
    requestRestart: vi.fn(async (_id: string, _o?: unknown) => {}),
    liveFields: vi.fn(async () => ({
      status: "hibernated" as const,
      turnOpen: false,
      restartPending: false,
      restartWaitingOn: 0,
      restartChanges: [],
    })),
  };
  const peerEvents: { id: string; change: PeerChange }[] = [];
  const router = {
    peerEvents: vi.fn(async (id: string, change: PeerChange) => {
      peerEvents.push({ id, change });
    }),
    snapshot: vi.fn(async () => ({ managerId: null, peerIds: [] })),
  };
  const bus = { publishAll: vi.fn(), publishToUser: vi.fn() };
  const publishPrincipal = vi.fn(async (_id: string) => {});
  const drive = createFakeDrive();
  const svc = new AgentService({
    db: t.db,
    acl: new AclSync({ db: t.db, drive }),
    profiles,
    kits,
    workspace,
    lock,
    configs,
    runtimes: runtimes as never,
    log: silent,
    router: router as never,
    policy,
    bus,
    actions: new OrgActions({ db: t.db, bus, log: silent }),
    publishPrincipal,
    runners,
    teamDefaultRunner: () => defaults.defaultRunner,
    harnesses: {
      get: (id) => {
        const a = claude.get(id);
        return defaults.sessions
          ? a
          : { ...a, harnessCapabilities: { ...a.harnessCapabilities, sessions: false } };
      },
      installed: () => defaults.claudeInstalled,
    },
  });
  await seedTestUser(t.db, "or");

  return {
    t,
    db: t.db,
    sql: t.sql,
    home,
    svc,
    profiles,
    workspace,
    configs,
    lock,
    kits,
    policy,
    library,
    runtimes,
    router,
    peerEvents,
    bus,
    publishPrincipal,
    drive,
    defaults,
    runners,
    configDir: (ref: string) => path.join(home, "agents", ref, "config"),
    docAt: (ref: string, name: AgentConfigFile): DocAt => ({ ref, name }),
    /** An agent's config document's text; absent throws. */
    doc: (at: DocAt) => agentDoc({ ...at, db: t.db }),
    /** Writes (null: deletes) an agent's config document as it is, past the save path's checks (a hand edit). */
    setDoc: (at: DocAt, content: string | null) =>
      setAgentDocs(t.db, at.ref, { [at.name]: content }),
    workdir: (ref: string) => path.join(home, "agents", ref, "workspace"),
    /**
     * A profile with the given profile.yaml text and an AGENTS.md, plus any other files (`writeProfileFiles`: documents,
     * and tree paths on disk). Returns its folder of trees.
     */
    async writeProfile(name: string, yaml: string, files: Record<string, string> = {}) {
      await writeProfileFiles(t.db, home, name, {
        "profile.yaml": yaml,
        "AGENTS.md": `# ${name}\n`,
        ...files,
      });
      return path.join(home, "profiles", name);
    },
    async addCredential(name: string) {
      const id = randomUUID();
      await t.db
        .insert(schema.credentials)
        .values({ id, name, harness: "claude", kind: "oauth_token", valueEnc: Buffer.from("x") });
      return id;
    },
    async addProject(name: string) {
      const hostPath = mkdtempSync(path.join(tmpdir(), "agent-svc-repo-"));
      await t.db.insert(schema.projects).values({ id: randomUUID(), name, hostPath });
      return hostPath;
    },
    close: () => t.close(),
  };
}
export type AgentServiceHarness = Awaited<ReturnType<typeof makeAgentServiceHarness>>;

/**
 * An identity change straight through the service (no config lock or version check, which `ConfigService.configure`
 * adds): plan, write, then the refresh, peer events and restarts. The services' own tests use it.
 */
export async function updateIdentity(
  svc: AgentService,
  ref: string,
  b: IdentityChanges,
  actor: Actor,
): Promise<AgentSummary> {
  const plan = await svc.planUpdate(ref, b, actor);
  await svc.writePlan(plan);
  return (await plan.after()).agent;
}
