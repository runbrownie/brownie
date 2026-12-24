import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createDb, type Db, schema } from "@brownie/db";
import { createMigratedTestDatabase } from "@brownie/db/testing";
import { createFakeClaude } from "@brownie/harness/testing";
import {
  type CredentialKind,
  HARNESSES,
  type HarnessId,
  type Me,
  type SignUpInput,
} from "@brownie/shared";
import type { FastifyInstance } from "fastify";
import { testConfigStore } from "../agents/testing/config-agents.ts";
import { type AppDeps, buildApp, loggerOptions } from "../app.ts";
import type { PasswordHasher } from "../auth/options.ts";
import { hostSkillsDirOf, loadConfig } from "../config.ts";
import type { Vault } from "../crypto/vault.ts";
import { hostMountPoint } from "../drive/mount-config.ts";
import { driveOfHome } from "../drive/testing/home-drive.ts";
import type { AgentRecord } from "../principals/principal-store.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { FakePushSender } from "../push/sender.ts";
import {
  fakeFusermount,
  fakeMindmount,
  fakeMountState,
} from "../runners/testing/fake-mindmount.ts";
import type { DockerClient } from "../runtime/docker/client.ts";
import type { TeamSettingsValues } from "../settings/team-settings.ts";
import { hashToken } from "../users/invites.ts";
import type { KeyedMutex } from "../workspace/lock.ts";
import { refOfHandle, seedTestPrincipal, testManagerUserId, testRef } from "./principals.ts";

export const TEST_ORIGIN = "http://localhost:3000";

/** The version floor runs `claude --version` before a local start, so a test app never relies on a `claude` on PATH
 *  (CI has none): `BROWNIE_CLAUDE_BIN` is the fake's wrapper unless a test sets its own. One per process. */
let versionClaudeBin: string | undefined;
const versionOnlyClaude = () => {
  versionClaudeBin ??= createFakeClaude({ scenario: "reply" }).bin;
  return versionClaudeBin;
};

/** The boot probe's Docker: no daemon is consulted, so the image check is unknown and the fake `claude` decides. */
const noImageInfo = { imageId: async () => undefined, imageLabel: async () => undefined };

export const NO_NETWORK_IN_TESTS = "network not allowed in tests";
export const NO_DOCKER_IN_TESTS = "Docker not allowed in tests: pass a fake DockerClient";

/** A test app's `fetch` unless the test passes its own: every call rejects, so no test reaches Anthropic or OpenAI. */
export const noNetworkFetch: typeof fetch = async () => {
  throw new Error(NO_NETWORK_IN_TESTS);
};

/**
 * Which `DockerClient` calls only read (true) and which would change the daemon (false). A read rejects as an
 * unreachable daemon (`ENOENT`), so the app sees Docker as not available, the same as a machine with no daemon; a
 * change rejects with a plain error. Both carry `NO_DOCKER_IN_TESTS`.
 */
const DOCKER_READS: Record<keyof DockerClient, boolean> = {
  imageId: true,
  imageLabel: true,
  findContainer: true,
  listByLabel: true,
  listByVolume: true,
  logsTail: true,
  hostPort: true,
  info: true,
  containerPid: true,
  idMapsInContainer: true,
  containerNetworks: true,
  volumeInspect: true,
  listVolumesByLabel: true,
  volumeSizes: true,
  networkInfo: true,
  wait: true,
  pull: false,
  create: false,
  start: false,
  stop: false,
  remove: false,
  execRun: false,
  execStream: false,
  ensureNetwork: false,
  networkConnect: false,
  networkDisconnect: false,
  execDetached: false,
  volumeCreate: false,
  volumeRemove: false,
  networkCreate: false,
  networkRemove: false,
  runToExit: false,
  runAttached: false,
};

/** A test app's Docker unless the test passes its own: no call reaches a daemon, so no test starts a real container. */
export function noDocker(): DockerClient {
  return Object.fromEntries(
    Object.entries(DOCKER_READS).map(([op, read]) => [
      op,
      async () => {
        throw read
          ? Object.assign(new Error(NO_DOCKER_IN_TESTS), { code: "ENOENT" })
          : new Error(NO_DOCKER_IN_TESTS);
      },
    ]),
  ) as unknown as DockerClient;
}

/** Each test app's database, so `signUp(app)` can mint an invite without changing its call sites. */
const appDbs = new WeakMap<FastifyInstance, Db>();

export interface TestAppOptions {
  webRoot?: string;
  env?: Record<string, string>;
  harnesses?: AppDeps["harnesses"];
  /** A fake Docker client for the whole app (images, containers); `noDocker()` when absent, never the real one. */
  docker?: AppDeps["docker"];
  /** The scheduling clock and timer functions (S9); real ones when absent. */
  clock?: AppDeps["clock"];
  schedulerTimers?: AppDeps["schedulerTimers"];
  /** Capture the app's real log output (production redact config, no transport) at `logLevel`. */
  logStream?: { write(s: string): void };
  /** The capture's level; `"info"` when absent. */
  logLevel?: string;
  /** Spawns the sign-in bridge and python3 probe (I3); the real `spawn` when absent. */
  signInSpawn?: AppDeps["signInSpawn"];
  /** Tests only: stands in for reading the auth file a Codex sign-in wrote. */
  codexReadAuth?: AppDeps["codexReadAuth"];
  /** Written to the `team_settings` row before the first boot only, not on `reopen()` (S10 §8.1). */
  teamSettings?: Partial<TeamSettingsValues>;
  /** Stands in for the Web Push service; a recording `FakePushSender` answering 201 when absent. */
  pushSender?: AppDeps["pushSender"];
  /** The drive; a fresh `createFakeDrive()` when absent, so no test reaches a real mindmount. */
  drive?: AppDeps["drive"];
  /** Runs the ChatGPT refresh sweep (off unless a test turns it on: it leaves no timer behind otherwise). */
  chatgptRefresh?: boolean;
  /** Runs every start's server-address check (off unless a test turns it on: its Host runner has no `bwn`). */
  serverAddressCheck?: boolean;
  /** The server's calls to Anthropic and OpenAI; `noNetworkFetch` when absent, never the global `fetch`. */
  fetch?: AppDeps["fetch"];
}

/**
 * Salted scrypt like production, at a tiny cost factor: better-auth's default (N=16384, r=16) costs ~100 ms of CPU
 * per sign-up and sign-in, which dominated the suite under parallel load. Same hash/verify contract.
 */
export const testPasswordHasher: PasswordHasher = {
  async hash(password) {
    const salt = randomBytes(16);
    return `${salt.toString("hex")}:${scryptSync(password.normalize("NFKC"), salt, 32, { N: 16 }).toString("hex")}`;
  },
  async verify({ hash, password }) {
    const [salt, key] = hash.split(":");
    if (!salt || !key) return false;
    const expected = Buffer.from(key, "hex");
    const actual = scryptSync(password.normalize("NFKC"), Buffer.from(salt, "hex"), 32, { N: 16 });
    return expected.length === actual.length && timingSafeEqual(actual, expected);
  },
};

export async function makeTestApp(opts: TestAppOptions = {}) {
  const tdb = await createMigratedTestDatabase();
  // The test's home: the key of its fake drive, and the Host user's home its Host runner mounts the drive in.
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), "bwn-home-")));
  const mindmountBin = fakeMindmount(mkdtempSync(path.join(tmpdir(), "bwn-mm-")));
  const hostClaudeDir = mkdtempSync(path.join(tmpdir(), "bwn-claude-"));
  mkdirSync(path.join(hostClaudeDir, "skills"));
  const build = async (o: TestAppOptions) => {
    const config = loadConfig({
      DATABASE_URL: tdb.url,
      BROWNIE_SECRET_KEY: "t".repeat(40),
      PORT: "3000",
      LOG_LEVEL: "silent",
      BROWNIE_MINDMOUNT_BIN: mindmountBin,
      BROWNIE_HOST_CLAUDE_DIR: hostClaudeDir,
      BROWNIE_ALLOW_HOST_RUNNERS: "true",
      // Every app binds a real agent listener: let the OS pick the port so test files can run in parallel.
      BROWNIE_AGENT_PORT: "0",
      // Each app's own agent socket, in its own home: never another app's (or a live server's).
      BROWNIE_AGENT_SOCKET: path.join(home, "run", "agent.sock"),
      BROWNIE_CLAUDE_BIN: versionOnlyClaude(),
      // Never the host's own `codex`: Codex is not installed unless a test points this at a fake.
      BROWNIE_CODEX_BIN: path.join(home, "no-codex", "codex"),
      // Nor the host's own `agy`.
      BROWNIE_AGY_BIN: path.join(home, "no-agy", "agy"),
      ...o.env,
    });
    const { db, sql, close: closeDb } = createDb(tdb.url);
    if (o.teamSettings && Object.keys(o.teamSettings).length > 0) {
      await db.update(schema.teamSettings).set({ settings: o.teamSettings });
    }
    // A boot that throws (a drive that refuses the token) must not leave this connection open.
    const app = await buildApp(config, {
      db,
      sql,
      webRoot: o.webRoot,
      logger: o.logStream
        ? (() => {
            const { transport: _t, ...rest } = loggerOptions(config) as ReturnType<
              typeof loggerOptions
            > & { transport?: unknown };
            return { ...rest, level: o.logLevel ?? "info", stream: o.logStream };
          })()
        : false,
      ...(o.harnesses ? { harnesses: o.harnesses } : {}),
      passwordHasher: testPasswordHasher,
      pushSender: o.pushSender ?? new FakePushSender(),
      imageProbe: noImageInfo,
      drive: o.drive ?? driveOfHome(home),
      hostHome: home,
      hostMountState: fakeMountState(mindmountBin),
      hostFusermountBin: fakeFusermount(mindmountBin),
      docker: o.docker ?? noDocker(),
      ...(o.signInSpawn ? { signInSpawn: o.signInSpawn } : {}),
      ...(o.codexReadAuth ? { codexReadAuth: o.codexReadAuth } : {}),
      ...(o.clock ? { clock: o.clock } : {}),
      ...(o.schedulerTimers ? { schedulerTimers: o.schedulerTimers } : {}),
      chatgptRefresh: o.chatgptRefresh === true,
      serverAddressCheck: o.serverAddressCheck === true,
      fetch: o.fetch ?? noNetworkFetch,
      // No test starts a throwaway container on the real daemon: the server's own harness calls use the host binary.
      harnessCallsOnHost: true,
    }).catch(async (e) => {
      await closeDb();
      throw e;
    });
    appDbs.set(app, db);
    return { app, config, db, sql, closeDb };
  };
  const first = await build(opts);
  const opened = [first];
  const seeded = new Map<string, string>();
  const seededRefs = new Map<string, string>();
  return {
    ...first,
    home,
    /** The drive the app was built over (the home's fake one unless the test passed its own). */
    drive: (opts.drive ?? driveOfHome(home)) as ReturnType<typeof driveOfHome>,
    /** Where host skills are read from: `<config.hostClaudeDir>/skills`. */
    hostSkillsDir: hostSkillsDirOf(first.config),
    seedAgent: async (o?: SeedAgentOptions) => {
      const row = await seedTestAgent(
        {
          db: first.db,
          vault: first.app.vault,
          lock: first.app.workspaceLock,
          home,
        },
        o,
      );
      const ref = testRef(row.id);
      seeded.set(row.handle, path.join(hostMountPoint(ref, home), "agents", ref));
      seededRefs.set(row.handle, testRef(row.id));
      return row;
    },
    /** The ref of an agent made by `seedAgent`, synchronously (a URL's `:ref`). */
    seededRef(handle: string): string {
      const ref = seededRefs.get(handle);
      if (!ref) throw new Error(`no seeded agent ${handle}`);
      return ref;
    },
    /** The workdir of an agent made by `seedAgent` on This machine (Host): its folder on the drive mounted in the
     *  test's home. */
    seededWorkdir(handle: string): string {
      const dir = seeded.get(handle);
      if (!dir) throw new Error(`no seeded agent ${handle}`);
      return dir;
    },
    signUpUser: (input?: Partial<SignUpInput>) => signUp(first.app, input),
    /** The ref of the agent or person with this handle: what routes and services address an agent by. */
    refOf: (handle: string) => refOfHandle(first.db, handle),
    /** A second app on the same DB and home (the first should be closed first). */
    /** Reopens over the same database; `teamSettings` is not re-applied (a PATCH before the restart persists). */
    async reopen(o: TestAppOptions = { ...opts, teamSettings: undefined }) {
      const next = await build(o);
      opened.push(next);
      return next;
    },
    async close() {
      // Tests may already have closed an app (restart tests); both closes tolerate a second call.
      for (const o of [...opened].reverse()) {
        await o.app.close().catch(() => {});
        await o.closeDb().catch(() => {});
      }
      await tdb.release();
    },
  };
}

export interface SeedAgentOptions {
  handle?: string;
  /** The agent's harness (default claude), and its credential's, of the harness's first kind. */
  harness?: HarnessId;
  /**
   * More agent.yaml keys (snake_case, as written), over `harness: claude\nrunner: this-machine-host` and its own credential; e.g.
   * `{ secrets: { GH_TOKEN: "gh-key" } }`.
   */
  yaml?: Record<string, unknown>;
  credentialValue?: string;
  /** The credential's kind, over the harness's first (Antigravity's is Google, which needs an account). */
  credentialKind?: CredentialKind;
  /** The principal id it reports to; defaults to the oldest user (`testManagerUserId`). */
  reportsTo?: string;
}

/** The `test` profile (local, nothing listed). */
export const TEST_PROFILE_YAML =
  "display_name: Test agent\ndescription: A test agent.\nharness: claude\nrunner: this-machine-host\n";

/**
 * A persistent agent that never started (no `started_credential_id`), with its own credential named in its agent.yaml
 * and a minimal persona, its documents written through the store over the test home's fake drive.
 */
export async function seedTestAgent(
  app: { db: Db; vault: Vault; lock: KeyedMutex; home: string },
  opts: SeedAgentOptions = {},
): Promise<AgentRecord> {
  const handle = opts.handle ?? "dev";
  const credentialId = randomUUID();
  const credentialName = `test-cred-${credentialId.slice(0, 8)}`;
  const harness = opts.harness ?? "claude";
  await app.db.insert(schema.credentials).values({
    id: credentialId,
    name: credentialName,
    harness,
    kind: opts.credentialKind ?? HARNESSES[harness].credentialKinds[0] ?? "api_key",
    valueEnc: app.vault.seal(opts.credentialValue ?? "test-token", `credentials:${credentialId}`),
  });
  const principal = await seedTestPrincipal(app.db, "agent", handle);
  const [row] = await app.db
    .insert(schema.agents)
    .values({
      id: principal.id,
      displayName: "Test agent",
      description: "",
      reportsTo: opts.reportsTo ?? (await testManagerUserId(app.db)),
    })
    .returning();
  if (!row) throw new Error("seed failed");
  // JSON is valid YAML.
  const yaml = JSON.stringify({
    harness,
    runner: "this-machine-host",
    credential: credentialName,
    ...opts.yaml,
  });
  const configs = testConfigStore(app.db, app.home, app.lock);
  await configs.create(principal, { "agent.yaml": yaml, "persona.md": "# Test agent\n" });
  return { ...row, handle, ref: principal.ref };
}

/**
 * An invite token for the next sign-up when Brownie already has users (S10 §9.3), inserted directly
 * (hashed, created by any user, far-future expiry so fake clocks don't expire it); undefined with zero users.
 */
export async function testInvite(app: FastifyInstance): Promise<string | undefined> {
  const db = appDbs.get(app);
  if (!db) throw new Error("testInvite: app was not built by makeTestApp");
  const [creator] = await db.select({ id: schema.users.id }).from(schema.users).limit(1);
  if (!creator) return undefined;
  const token = randomBytes(32).toString("base64url");
  await db.insert(schema.invites).values({
    id: randomUUID(),
    tokenHash: hashToken(token),
    createdBy: creator.id,
    expiresAt: new Date("9999-01-01T00:00:00Z"),
  });
  return token;
}

let n = 0;
export async function signUp(app: FastifyInstance, input: Partial<SignUpInput> = {}) {
  n += 1;
  const body: SignUpInput = {
    name: `User ${n}`,
    handle: `user-${n}-${Date.now() % 100000}`,
    email: `u${n}-${Date.now()}@example.com`,
    password: "password123",
    ...input,
  };
  const invite = await testInvite(app);
  const res = await app.inject({
    method: "POST",
    url: "/api/auth/sign-up/email",
    headers: { origin: TEST_ORIGIN },
    payload: invite ? { ...body, invite } : body,
  });
  if (res.statusCode !== 200) throw new Error(`sign-up failed ${res.statusCode}: ${res.body}`);
  const setCookie = res.headers["set-cookie"];
  const cookie = (Array.isArray(setCookie) ? setCookie : [setCookie ?? ""])
    .map((c) => c.split(";")[0])
    .join("; ");
  const token = String(res.headers["set-auth-token"] ?? "");
  const me = await app.inject({ method: "GET", url: "/api/me", headers: { cookie } });
  return { cookie, token, user: me.json() as Me, input: body };
}

/** A migrated throwaway database for unit tests that don't need the app. */
export async function createTestDb() {
  const tdb = await createMigratedTestDatabase();
  const h = createDb(tdb.url);
  return {
    ...h,
    url: tdb.url,
    async close() {
      await h.close();
      await tdb.release();
    },
  };
}

/** The agent row with this handle (what a test names an agent by), or undefined. */
export async function agentRowOf(app: Pick<FastifyInstance, "store">, handle: string) {
  const r = await app.store.agentByArg(handle, SYSTEM);
  return r.kind === "agent" ? r.row : undefined;
}

/** The runtime of the agent with this handle, created on first use. */
export async function runtimeOf(app: Pick<FastifyInstance, "store" | "runtimes">, handle: string) {
  const row = await agentRowOf(app, handle);
  return row ? app.runtimes.load(row.id) : undefined;
}

/** The ref of the agent with this handle, for a test that holds only the app. */
export async function agentRefOf(app: Pick<FastifyInstance, "store">, handle: string) {
  const row = await agentRowOf(app, handle);
  if (!row) throw new Error(`no agent @${handle}`);
  return app.store.refOfAgent(row.id);
}
