import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { schema } from "@brownie/db";
import { localTransport } from "@brownie/harness";
import {
  type Actor,
  type AgentConfigFile,
  HARNESS_FIXED,
  LOCAL_RUNTIME_REFUSAL,
} from "@brownie/shared";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { CONFIG_STALE } from "../config-docs/documents.ts";
import { ApiError } from "../errors.ts";
import { createClaudeAdapter } from "../harnesses/claude/index.ts";
import { createCodexAdapter } from "../harnesses/codex/adapter.ts";
import { createHarnessRegistry } from "../harnesses/registry.ts";
import type { KitIndex } from "../kits/kit-index.ts";
import { testKitIndex } from "../kits/testing/fake-kits.ts";
import { writeKitFiles } from "../kits/testing/kit-files.ts";
import type { AgentRecord } from "../principals/principal-store.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { createTestDb } from "../test/helpers.ts";
import { seedTestPrincipal, seedTestUser } from "../test/principals.ts";
import { KeyedMutex } from "../workspace/lock.ts";
import { agentConfigDir } from "../workspace/paths.ts";
import { ConfigChanges, dbConfigChangeAgents } from "./config-changes.ts";
import { ConfigResolver, type Effective } from "./config-resolver.ts";
import { ConfigService } from "./config-service.ts";
import type { AgentConfigStore } from "./config-store.ts";
import { EventStore } from "./event-store.ts";
import { PolicyInputs } from "./policy-inputs.ts";
import { seedConfigAgent, setAgentDocs, testConfigStore } from "./testing/config-agents.ts";
import { FakeDriver } from "./testing/fake-driver.ts";

let t: Awaited<ReturnType<typeof createTestDb>>;
let home: string;
let store: AgentConfigStore;
let resolver: ConfigResolver;
let kits: KitIndex;
let cfg: ConfigService;
let svcDeps: ConstructorParameters<typeof ConfigService>[0];
let ref: string;
let agentId: string;
const human: Actor = { kind: "human", ref: "k7x2m9qd", handle: "or" };

/** A loaded runtime the test controls: whether a process runs, a pending restart, what it started with. */
type FakeRt = { proc: boolean; pending: boolean; started?: Effective; changes?: string[] };
const loaded = new Map<string, FakeRt>();
/**
 * The fake runtime's `config_changed` appends still in flight. `ConfigChanges` hands a loaded runtime's append to the
 * runtime and never awaits it (the real one orders it on its job queue), so a read drains these first: otherwise a
 * busy CI runner reads before the insert lands, or a late one lands in the next test.
 */
const appends: Promise<unknown>[] = [];
const drainAppends = async () => {
  while (appends.length) await Promise.all(appends.splice(0));
};
const requestRestart = vi.fn(async () => {});
/** The vault's secret values by key, as ConfigService reads them for the proxy password (browser spec §9). */
const secretValues = new Map<string, string>();
/** Whether this server can run the browser (browser spec §4.5), as ConfigService asks it. */
let support: { ok: true } | { ok: false; reason: "rootless" | "remote" | "root" } = { ok: true };
let sysbox: "present" | "absent" | "unknown" = "present";
let sysboxReads = 0;

const library = {
  resolveSkill: async () => ({ ok: false as const, reason: "not_added" as const }),
};

const YAML = "harness: claude\nruntime: docker\ncredential: work\n";
/** Brownie's local-runtime gate (`BROWNIE_ALLOW_LOCAL_RUNTIME`). */
let localAllowed = true;
const doc = async (f: AgentConfigFile) => (await store.read(ref))[f].content;
/** Seeds a document as it is, past the save path's checks (a hand edit). */
const putDoc = (f: AgentConfigFile, content: string | null) =>
  setAgentDocs(t.db, ref, { [f]: content });
const events = async () => {
  await drainAppends();
  return t.sql<{ payload: { by: string; changes: string[] } }[]>`
    select payload from session_events where agent_id = ${agentId} and type = 'config_changed' order by seq`;
};
const rowOf = async (): Promise<AgentRecord> => {
  const [r] = await t.db
    .select()
    .from(schema.agents)
    .innerJoin(schema.principals, eq(schema.principals.id, schema.agents.id))
    .where(eq(schema.agents.id, agentId));
  if (!r) throw new Error("no agent");
  return { ...r.agents, handle: r.principals.handle, ref: r.principals.ref };
};
/** The ApiError a call rejects with. */
const refusal = async (p: Promise<unknown>): Promise<ApiError> => {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(err instanceof ApiError)) throw new Error(`expected an ApiError, got ${String(err)}`);
  return err;
};

beforeAll(async () => {
  t = await createTestDb();
  const or = await seedTestUser(t.db, "or");
  const credId = randomUUID();
  await t.db.insert(schema.credentials).values({
    id: credId,
    name: "work",
    harness: "claude",
    kind: "oauth_token",
    valueEnc: Buffer.from("x"),
  });
  await t.db.insert(schema.credentials).values({
    id: randomUUID(),
    name: "openai",
    harness: "codex",
    kind: "api_key",
    valueEnc: Buffer.from("x"),
  });
  agentId = randomUUID();
  ref = (await seedTestPrincipal(t.db, "agent", "dev", agentId)).ref;
  await t.db.insert(schema.agents).values({ id: agentId, displayName: "Dev", reportsTo: or.id });

  home = mkdtempSync(path.join(tmpdir(), "cfg-svc-"));
  const lock = new KeyedMutex();
  store = testConfigStore(t.db, home, lock);
  kits = testKitIndex({ db: t.db, brownieHome: home, library, configs: store });
  resolver = new ConfigResolver({
    configs: store,
    library,
    kits,
    serverImage: "img:1",
    warmWindowMinutes: () => 70,
  });
  const eventStore = new EventStore(t.db);
  const runtimes = {
    get: async (id: string) => {
      const rt = loaded.get(id);
      if (!rt) return undefined;
      return {
        hasProcess: () => rt.proc,
        live: () => ({ restartPending: rt.pending, restartChanges: rt.changes ?? [] }),
        appendConfigChanged: (by: string, changes: string[]) => {
          const p = eventStore.append(id, null, { type: "config_changed", by, changes });
          appends.push(p);
          return p;
        },
      };
    },
    startedOf: (id: string) => loaded.get(id)?.started,
    browserChanged: async () => {},
    recordConfigNotice: async () => {},
    recordReportNotice: async () => {},
    requestRestart,
    setNextImage: () => {},
    imageRef: () => "img:1",
  };
  const configChanges = new ConfigChanges({
    agents: dbConfigChangeAgents(t.db, resolver, store),
    store: eventStore,
    // biome-ignore lint/suspicious/noExplicitAny: a fake of the runtime surface ConfigChanges uses
    runtimes: runtimes as any,
    bus: { publishAll: () => {}, publishToUser: () => {} },
    log: { error: () => {} },
    resolver,
    kits,
    profiles: { scan: async () => {} },
  });
  svcDeps = {
    db: t.db,
    store,
    resolver,
    lock,
    policy: new PolicyInputs({ db: t.db }),
    kits,
    localRuntimeAllowed: () => localAllowed,
    // biome-ignore lint/suspicious/noExplicitAny: the same fake
    runtimes: runtimes as any,
    configChanges,
    // Identity is configure's (config-service.configure.db.test.ts); these tests save files only.
    agents: {} as never,
    log: { error: () => {} },
    secretValue: async (key: string) => secretValues.get(key),
    browserSupport: async () => support,
    defaultImage: "img:1",
    sysbox: async () => {
      sysboxReads += 1;
      return sysbox;
    },
  };
  cfg = new ConfigService(svcDeps);
  await store.create(
    { id: agentId, ref },
    { "agent.yaml": YAML, "persona.md": "You review UI.\n" },
  );
});
afterAll(async () => {
  await drainAppends();
  await t.close();
  rmSync(home, { recursive: true, force: true });
});
beforeEach(async () => {
  await drainAppends();
  loaded.clear();
  requestRestart.mockClear();
  localAllowed = true;
  await putDoc("agent.yaml", YAML);
});

const hashOf = async (f: "agent.yaml" | "persona.md") => (await store.read(ref))[f].hash;

test("a save with a stale hash is a 409 with the exact copy, and nothing is written", async () => {
  const err = await refusal(
    cfg.save(ref, { "agent.yaml": { content: `${YAML}model: opus\n`, baseHash: "stale" } }, human),
  );
  expect(err).toMatchObject({ status: 409, code: "config_stale" });
  expect(err.message).toBe(
    "This configuration changed since you opened it. Reload to see the change.",
  );
  expect(err.message).toBe(CONFIG_STALE);
  expect(await doc("agent.yaml")).toBe(YAML);
});

test("an invalid save is a 400 config_invalid with issues, and nothing is written", async () => {
  const err = await refusal(
    cfg.save(
      ref,
      {
        "agent.yaml": {
          content: `${YAML}env:\n  CLAUDE_CONFIG_DIR: /x\n`,
          baseHash: await hashOf("agent.yaml"),
        },
      },
      human,
    ),
  );
  expect(err).toMatchObject({ status: 400, code: "config_invalid" });
  expect(JSON.stringify(err.extra)).toContain("CLAUDE_CONFIG_DIR is set by Brownie.");
  expect(await doc("agent.yaml")).toBe(YAML);
});

test("a human's raw agent.yaml with a YAML syntax error gets the parse error, not HARNESS_FIXED; the file is untouched", async () => {
  const err = await refusal(saveYaml("harness: codex\nruntime: docker\ncredential: [\n", human));
  expect(err).toMatchObject({ status: 400, code: "config_invalid" });
  const issues = (err.extra as { issues: { file: string; line?: number; message: string }[] })
    .issues;
  expect(issues).toEqual([
    expect.objectContaining({ file: "agent.yaml", line: expect.any(Number) }),
  ]);
  expect(JSON.stringify(err.extra)).not.toContain(HARNESS_FIXED);
  expect(await doc("agent.yaml")).toBe(YAML);
});

const agentActor: Actor = { kind: "agent", id: "hr-id", ref: "h7r7h7r7", handle: "hr" };
const saveYaml = async (content: string, actor: Actor) =>
  cfg.save(ref, { "agent.yaml": { content, baseHash: await hashOf("agent.yaml") } }, actor);
test.each([
  ["edited", "harness: codex\nruntime: docker\ncredential: work\n"],
  ["removed", "runtime: docker\ncredential: work\n"],
])(
  "a human saving Configure's raw agent.yaml with harness %s is refused with HARNESS_FIXED, and the file is untouched",
  async (_n, content) => {
    const err = await refusal(saveYaml(content, human));
    expect(err).toMatchObject({ status: 400, code: "config_invalid" });
    expect(err.extra).toMatchObject({
      issues: [{ file: "agent.yaml", path: "harness", message: HARNESS_FIXED }],
    });
    expect(await doc("agent.yaml")).toBe(YAML);
  },
);

const LOCAL_YAML = "harness: claude\nruntime: local\ncredential: work\n";

describe("secrets: ENV: key assignments through the one validator", () => {
  beforeAll(async () => {
    await t.db.insert(schema.secrets).values({
      id: randomUUID(),
      key: "github-token",
      displayName: "GitHub",
      valueEnc: Buffer.from("x"),
    });
  });
  const allEvents = async () => {
    await drainAppends();
    return t.sql<
      { payload: unknown }[]
    >`select payload from session_events where agent_id = ${agentId}`;
  };

  test("a human assigning an existing key is saved", async () => {
    await saveYaml(`${YAML}secrets:\n  GH_TOKEN: github-token\n`, human);
    expect(await doc("agent.yaml")).toContain("GH_TOKEN: github-token");
  });

  test("a human mapping PATH is refused with Reserved by Brownie., nothing written", async () => {
    const err = await refusal(saveYaml(`${YAML}secrets:\n  PATH: github-token\n`, human));
    expect(err).toMatchObject({ status: 400, code: "config_invalid" });
    expect(err.extra).toMatchObject({
      issues: [{ path: "secrets.PATH", message: "Reserved by Brownie." }],
    });
    expect(await doc("agent.yaml")).toBe(YAML);
  });

  test("HTTPS_PROXY: a human may, an agent may not (a constant message)", async () => {
    const err = await refusal(
      saveYaml(`${YAML}secrets:\n  HTTPS_PROXY: github-token\n`, agentActor),
    );
    expect(JSON.stringify(err.extra)).toContain("Only a human can set this.");
    expect(JSON.stringify(err.extra)).not.toContain("HTTPS_PROXY can only");
    expect(await doc("agent.yaml")).toBe(YAML);
    await saveYaml(`${YAML}secrets:\n  HTTPS_PROXY: github-token\n`, human);
    expect(await doc("agent.yaml")).toContain("HTTPS_PROXY: github-token");
  });

  // Review Focus 2: a value pasted where a key goes reaches no message, no 400 body and no stored event.
  test.each(["ghpabc123", "ghp_abc123"])(
    "a pasted token %s as a key: refused, and the token is nowhere",
    async (token) => {
      const before = await allEvents();
      for (const actor of [human, agentActor]) {
        const err = await refusal(saveYaml(`${YAML}secrets:\n  GH_TOKEN: ${token}\n`, actor));
        expect(err).toMatchObject({ status: 400, code: "config_invalid" });
        const body = JSON.stringify({ code: err.code, message: err.message, ...err.extra });
        expect(body).not.toContain(token);
        expect(await doc("agent.yaml")).toBe(YAML);
      }
      const after = await allEvents();
      expect(after.length).toBe(before.length);
      expect(JSON.stringify(after)).not.toContain(token);
    },
  );

  test.each(["sk-ant-x", "glpat-abcDEF123"])(
    "a token %s as an env name: 400 body and events carry no token",
    async (token) => {
      const before = await allEvents();
      const err = await refusal(saveYaml(`${YAML}secrets:\n  ${token}: github-token\n`, human));
      expect(err).toMatchObject({ status: 400, code: "config_invalid" });
      expect(JSON.stringify({ code: err.code, message: err.message, ...err.extra })).not.toContain(
        token,
      );
      expect(JSON.stringify(await allEvents())).not.toContain(token);
      expect((await allEvents()).length).toBe(before.length);
    },
  );

  test("a syntactically valid pasted token is No such secret.", async () => {
    const err = await refusal(saveYaml(`${YAML}secrets:\n  GH_TOKEN: ghpabc123\n`, human));
    expect(err.extra).toMatchObject({
      issues: [{ path: "secrets.GH_TOKEN", message: "No such secret." }],
    });
  });

  // Spec 5.5: a secret that can't reach an MCP server is a warning; it never blocks a save.
  describe("a secret that can't reach an MCP server (warning only)", () => {
    const REFUSED_MCP = '{"mcpServers":{"gh":{"command":"gh-mcp","args":["${GH}"]}}}\n';
    const SECRET_YAML = `${YAML}secrets:\n  GH: github-token\n`;
    const saveBoth = async (yaml: string, mcp: string) =>
      cfg.save(
        ref,
        {
          "agent.yaml": { content: yaml, baseHash: (await store.read(ref))["agent.yaml"].hash },
          "mcp.json": { content: mcp, baseHash: (await store.read(ref))["mcp.json"].hash },
        },
        human,
      );
    afterEach(async () => {
      await saveBoth(YAML, '{ "mcpServers": {} }\n');
    });

    test("the save succeeds, the files are written, and a later read carries the warning", async () => {
      await saveBoth(SECRET_YAML, REFUSED_MCP);
      expect(await doc("agent.yaml")).toBe(SECRET_YAML);
      expect(await doc("mcp.json")).toBe(REFUSED_MCP);
      const issues = (await cfg.getConfig(ref, SYSTEM)).issues;
      expect(issues).toEqual([
        expect.objectContaining({
          severity: "warning",
          file: "mcp.json",
          path: "mcpServers.gh.args.0",
        }),
      ]);
    });

    test("a server a kit supplies, left out because the agent grants the secret, is warned about on the kit's header", async () => {
      await writeKitFiles(t.db, home, "remote", {
        "kit.yaml": "description: The remote kit.\n",
        "mcp.json":
          '{"mcpServers":{"hub":{"url":"https://hub.example/mcp","headers":{"Authorization":"Bearer ${GH}"}}}}\n',
      });
      await saveYaml(`${SECRET_YAML}kits: [remote]\n`, human);
      const issues = (await cfg.getConfig(ref, SYSTEM)).issues;
      expect(issues).toEqual([
        expect.objectContaining({
          severity: "warning",
          path: "mcpServers.hub.headers.Authorization",
          message: expect.stringContaining("remote server's headers"),
        }),
      ]);
    });

    test("no secret granted, nothing refused: no such warning", async () => {
      await writeKitFiles(t.db, home, "remote", { "kit.yaml": "description: The remote kit.\n" });
      await saveYaml(`${YAML}kits: [remote]\n`, human);
      expect((await cfg.getConfig(ref, SYSTEM)).issues).toEqual([]);
    });

    test("an error and a warning in one save refuse it, with the error alone in the payload", async () => {
      const err = await refusal(
        saveBoth(`${SECRET_YAML}env:\n  CLAUDE_CONFIG_DIR: /x\n`, REFUSED_MCP),
      );
      expect(err).toMatchObject({ status: 400, code: "config_invalid" });
      const issues = (err.extra as { issues: { severity: string; file: string }[] }).issues;
      expect(issues.length).toBeGreaterThan(0);
      expect(issues.every((i) => i.severity === "error")).toBe(true);
      expect(await doc("agent.yaml")).toBe(YAML);
    });
  });
});

test("a human changing the runtime (docker → local) writes it, records the change line and requests a restart when a process runs (Task 27)", async () => {
  loaded.set(agentId, { proc: true, pending: false });
  const before = (await events()).length;
  const r = await saveYaml(LOCAL_YAML, human);
  expect(await doc("agent.yaml")).toBe(LOCAL_YAML);
  expect(r).toMatchObject({
    changes: ["runtime: docker → local"],
    restartChecked: true,
  });
  expect((await events()).at(-1)?.payload).toEqual({
    by: "<@k7x2m9qd>",
    changes: ["runtime: docker → local"],
  });
  expect((await events()).length).toBe(before + 1);
  expect(requestRestart).toHaveBeenCalledTimes(1);
  // And back to docker.
  await saveYaml(YAML, human);
  expect(await doc("agent.yaml")).toBe(YAML);
});

test("a human switching to local while the server doesn't allow it is refused, nothing written", async () => {
  localAllowed = false;
  const err = await refusal(saveYaml(LOCAL_YAML, human));
  expect(err).toMatchObject({ status: 400, code: "config_invalid" });
  expect(JSON.stringify(err.extra)).toContain("Local is off on this server.");
  expect(await doc("agent.yaml")).toBe(YAML);
  expect(requestRestart).not.toHaveBeenCalled();
});

test("an agent actor changing the runtime is refused: Only a human can change the runtime.", async () => {
  for (const content of [
    LOCAL_YAML,
    "harness: claude\nruntime: docker\ncredential: work\nmodel: opus\n",
  ]) {
    const err = await refusal(saveYaml(content.replace("docker", "local"), agentActor));
    expect(err).toMatchObject({ status: 400, code: "config_invalid" });
    expect(JSON.stringify(err.extra)).toContain("Only a human can change the runtime.");
    expect(await doc("agent.yaml")).toBe(YAML);
  }
});

test.each([
  ["enabled", "browser:\n  enabled: true\n"],
  ["proxy", "browser:\n  proxy:\n    server: socks5://p.example.com:1080\n"],
])(
  "an agent actor changing browser %s is refused: The Browser setting is for humans.",
  async (_n, extra) => {
    const err = await refusal(saveYaml(`${YAML}${extra}`, agentActor));
    expect(err).toMatchObject({ status: 400, code: "config_invalid" });
    expect(JSON.stringify(err.extra)).toContain("The Browser setting is for humans.");
    expect(await doc("agent.yaml")).toBe(YAML);
  },
);

test("a human's change to browser saves", async () => {
  const content = `${YAML}browser:\n  enabled: true\n`;
  await saveYaml(content, human);
  expect(await doc("agent.yaml")).toBe(content);
  await saveYaml(YAML, human);
  expect(await doc("agent.yaml")).toBe(YAML);
});

test("a valid human save writes the file and appends a config_changed event; no process, no restart", async () => {
  const before = (await events()).length;
  const r = await cfg.save(
    ref,
    { "agent.yaml": { content: `${YAML}model: opus\n`, baseHash: await hashOf("agent.yaml") } },
    human,
  );
  expect(await doc("agent.yaml")).toBe(`${YAML}model: opus\n`);
  expect(r.files["agent.yaml"].content).toBe(`${YAML}model: opus\n`);
  expect(r.changes).toEqual(["model: default → opus"]);
  expect(r.restartChecked).toBe(false);
  const evs = await events();
  expect(evs).toHaveLength(before + 1);
  expect(evs.at(-1)?.payload).toEqual({ by: "<@k7x2m9qd>", changes: ["model: default → opus"] });
  expect(requestRestart).not.toHaveBeenCalled();
});

test("a save while a process runs requests a restart when idle; a persona change counts", async () => {
  loaded.set(agentId, { proc: true, pending: false });
  const r = await cfg.save(
    ref,
    { "persona.md": { content: "You write code.\n", baseHash: await hashOf("persona.md") } },
    human,
  );
  expect(r).toMatchObject({ changes: ["persona changed"], restartChecked: true });
  expect(requestRestart).toHaveBeenCalledTimes(1);
});

test("getConfig on a hand-broken agent.yaml returns its issues and effective null", async () => {
  await putDoc("agent.yaml", "runtime: [docker\n");
  const c = await cfg.getConfig(ref, SYSTEM);
  expect(c.effective).toBeNull();
  expect(c.issues.length).toBeGreaterThan(0);
  expect(c.issues[0]).toMatchObject({ severity: "error", file: "agent.yaml" });
  expect(c.files["agent.yaml"].content).toBe("runtime: [docker\n");
  expect(c.status).toBeNull();
});

test("getConfig on a hand-written persistent agent.yaml without a credential shows the credential issue", async () => {
  await putDoc("agent.yaml", "harness: claude\nruntime: docker\n");
  const c = await cfg.getConfig(ref, SYSTEM);
  expect(c.issues).toContainEqual({
    severity: "error",
    file: "agent.yaml",
    path: "credential",
    message: "Pick a credential.",
  });
});

test("getConfig on a hand-edited yaml env with a Brownie-owned name shows the issue and effective null", async () => {
  await putDoc("agent.yaml", `${YAML}env:\n  BROWNIE_URL: http://evil\n`);
  const c = await cfg.getConfig(ref, SYSTEM);
  expect(c.effective).toBeNull();
  expect(c.issues).toContainEqual(
    expect.objectContaining({
      file: "agent.yaml",
      path: "env.BROWNIE_URL",
      message: "BROWNIE_URL is set by Brownie.",
    }),
  );
});

test("getConfig lists the bundled skills (config/skills folders), sorted; hidden entries and none read as []", async () => {
  expect((await cfg.getConfig(ref, SYSTEM)).bundledSkills).toEqual([]);
  const skills = path.join(agentConfigDir(home, ref), "skills");
  for (const n of ["review", "figma", ".git"]) mkdirSync(path.join(skills, n), { recursive: true });
  try {
    expect((await cfg.getConfig(ref, SYSTEM)).bundledSkills).toEqual(["figma", "review"]);
    // Shown with a broken agent.yaml too: the rows don't depend on it.
    await putDoc("agent.yaml", "runtime: [docker\n");
    expect((await cfg.getConfig(ref, SYSTEM)).bundledSkills).toEqual(["figma", "review"]);
  } finally {
    rmSync(skills, { recursive: true, force: true });
  }
});

test("getConfig resolves the run settings with their sources", async () => {
  const c = await cfg.getConfig(ref, SYSTEM);
  expect(c.issues).toEqual([]);
  expect(c.effective).toEqual({
    values: { image: "img:1", warmWindowMinutes: 70, credential: "work", runtime: "docker" },
    sources: { warmWindowMinutes: "default", image: "default" },
  });
});

test("status: next_start after a direct file write while running; restarting while a restart is pending", async () => {
  const started = await resolver.effective(await rowOf());
  loaded.set(agentId, { proc: true, pending: false, started });
  expect((await cfg.getConfig(ref, SYSTEM)).status).toBeNull();
  await putDoc("agent.yaml", `${YAML}model: haiku\n`);
  expect((await cfg.getConfig(ref, SYSTEM)).status).toBe("next_start");
  loaded.set(agentId, { proc: true, pending: true, started });
  expect((await cfg.getConfig(ref, SYSTEM)).status).toBe("restarting");
  loaded.set(agentId, { proc: false, pending: false, started });
  expect((await cfg.getConfig(ref, SYSTEM)).status).toBeNull();
});

test("changes: the lines behind What changed, secret-safe, only while a status shows", async () => {
  const started = await resolver.effective(await rowOf());
  loaded.set(agentId, { proc: true, pending: false, started });
  expect((await cfg.getConfig(ref, SYSTEM)).changes).toEqual([]);
  await putDoc("agent.yaml", `${YAML}model: haiku\nenv:\n  API_URL: https://hunter2.example\n`);
  const next = await cfg.getConfig(ref, SYSTEM);
  expect(next.status).toBe("next_start");
  expect(next.changes).toEqual(["env API_URL added", "model: default → haiku"]);
  expect(JSON.stringify(next.changes)).not.toContain("hunter2");
  // A pending restart shows the lines the restart applies, as the runtime holds them.
  loaded.set(agentId, { proc: true, pending: true, started, changes: ["model: default → haiku"] });
  const restarting = await cfg.getConfig(ref, SYSTEM);
  expect(restarting.status).toBe("restarting");
  expect(restarting.changes).toEqual(["model: default → haiku"]);
  loaded.set(agentId, { proc: false, pending: false, started });
  expect((await cfg.getConfig(ref, SYSTEM)).changes).toEqual([]);
});

test("getConfig names a spawned agent's profile from its spawned event; a persistent agent has none", async () => {
  expect((await cfg.getConfig(ref, SYSTEM)).spawnedFrom).toBeNull();
  await t.db.update(schema.agents).set({ kind: "ephemeral" }).where(eq(schema.agents.id, agentId));
  try {
    await new EventStore(t.db).append(agentId, null, {
      type: "spawned",
      by: "<@h7r7h7r7|lead>",
      profile: "designer",
    });
    expect((await cfg.getConfig(ref, SYSTEM)).spawnedFrom).toBe("designer");
    // The read doesn't hang on the file parse: a hand-broken agent.yaml names it too.
    await putDoc("agent.yaml", "runtime: [docker\n");
    expect((await cfg.getConfig(ref, SYSTEM)).spawnedFrom).toBe("designer");
  } finally {
    await t.db
      .update(schema.agents)
      .set({ kind: "persistent" })
      .where(eq(schema.agents.id, agentId));
  }
});

test("an unknown ref is a 404", async () => {
  expect(await refusal(cfg.getConfig("zzzzzzzz", SYSTEM))).toMatchObject({ status: 404 });
});

test("getConfig on files with parse issues still reports a pending restart", async () => {
  await putDoc("agent.yaml", "runtime: [docker\n");
  loaded.set(agentId, { proc: true, pending: true });
  const c = await cfg.getConfig(ref, SYSTEM);
  expect(c.effective).toBeNull();
  expect(c.status).toBe("restarting");
});

const mcpHash = async () => (await store.read(ref))["mcp.json"].hash;

test("a human may change the runtime while repairing another file that doesn't parse (mcp.json)", async () => {
  await putDoc("mcp.json", "{ broken");
  try {
    await cfg.save(
      ref,
      {
        "mcp.json": { content: '{ "mcpServers": {} }\n', baseHash: await mcpHash() },
        "agent.yaml": { content: LOCAL_YAML, baseHash: await hashOf("agent.yaml") },
      },
      human,
    );
    expect(await doc("agent.yaml")).toBe(LOCAL_YAML);
  } finally {
    await putDoc("mcp.json", null);
  }
});

test("a human may change the runtime over a stray key in agent.yaml; an agent can't even save there", async () => {
  await putDoc("agent.yaml", `${YAML}stray: 1\n`);
  const err = await refusal(
    saveYaml("harness: claude\nruntime: local\ncredential: work\n", agentActor),
  );
  expect(err).toMatchObject({ status: 409, code: "config_needs_human" });
  await saveYaml("harness: claude\nruntime: local\ncredential: work\n", human);
  expect(await doc("agent.yaml")).toBe(LOCAL_YAML);
});

test("agent.yaml syntactically broken: a human save that sets the runtime is allowed", async () => {
  await putDoc("agent.yaml", "runtime: [docker\n");
  await saveYaml("harness: claude\nruntime: local\ncredential: work\n", human);
  expect(await doc("agent.yaml")).toBe("harness: claude\nruntime: local\ncredential: work\n");
});

const HUMAN_ONLY = "The configuration of @dev is invalid. Only a human can repair it.";

test("agent.yaml syntactically broken: an agent's save is refused, only a human can repair it", async () => {
  await putDoc("agent.yaml", "runtime: [docker\n");
  const err = await refusal(
    saveYaml("harness: claude\nruntime: docker\ncredential: work\n", agentActor),
  );
  expect(err).toMatchObject({ status: 409, code: "config_needs_human", message: HUMAN_ONLY });
  expect(await doc("agent.yaml")).toBe("runtime: [docker\n");
});

const GUARDED = JSON.stringify({
  permissions: { deny: ["Bash(rm:*)"] },
  hooks: { Stop: [{ hooks: [{ type: "command", command: "audit" }] }] },
});
const settingsHash = async () => (await store.read(ref))["settings.json"].hash;

test("another file broken: an agent can't strip deny rules or hooks, nothing is written; a human can repair", async () => {
  await putDoc("settings.json", GUARDED);
  await putDoc("mcp.json", "{ broken");
  try {
    // Both stripped; the hooks alone stripped (the deny rules kept).
    for (const content of [
      "{}",
      JSON.stringify({ permissions: JSON.parse(GUARDED).permissions }),
    ]) {
      // Fixing mcp.json in the same save: the after parses, the before never did.
      const err = await refusal(
        cfg.save(
          ref,
          {
            "mcp.json": { content: '{ "mcpServers": {} }\n', baseHash: await mcpHash() },
            "settings.json": { content, baseHash: await settingsHash() },
          },
          agentActor,
        ),
      );
      expect(err).toMatchObject({ status: 409, code: "config_needs_human", message: HUMAN_ONLY });
      expect(await doc("settings.json")).toBe(GUARDED);
      expect(await doc("mcp.json")).toBe("{ broken");
    }
    await cfg.save(
      ref,
      { "mcp.json": { content: '{ "mcpServers": {} }\n', baseHash: await mcpHash() } },
      human,
    );
    expect(await doc("mcp.json")).toBe('{ "mcpServers": {} }\n');
  } finally {
    await putDoc("mcp.json", null);
    await putDoc("settings.json", null);
  }
});

test("an agent's save is held to the policy: a frozen field is refused", async () => {
  const err = await refusal(saveYaml(`${YAML}permission_mode: bypass\n`, agentActor));
  expect(JSON.stringify(err.extra)).toContain("permission_mode can only be changed by a human.");
  expect(await doc("agent.yaml")).toBe(YAML);
});

test("an agent may not add a local profile to may_spawn; one already there doesn't count", async () => {
  const profileRow = (name: string, runtime?: "docker" | "local") => ({
    name,
    valid: true,
    config: {
      displayName: name,
      description: "d",
      harness: "claude" as const,
      ...(runtime ? { runtime } : {}),
      permissionMode: "auto" as const,
      skills: [],
      kits: [],
      secrets: {},
      env: {},
      bundledSkills: [],
    },
  });
  await t.db
    .insert(schema.profiles)
    .values([profileRow("loctpl", "local"), profileRow("dock", "docker")]);
  try {
    const err = await refusal(saveYaml(`${YAML}may_spawn: [loctpl]\n`, agentActor));
    expect(JSON.stringify(err.extra)).toContain(LOCAL_RUNTIME_REFUSAL);
    // Already in may_spawn (a human put it there): an agent adding a docker profile is fine.
    await putDoc("agent.yaml", `${YAML}may_spawn: [loctpl]\n`);
    await saveYaml(`${YAML}may_spawn: [loctpl, dock]\n`, agentActor);
    expect(await doc("agent.yaml")).toBe(`${YAML}may_spawn: [loctpl, dock]\n`);
  } finally {
    await t.db.delete(schema.profiles);
  }
});

test("a spawned agent's config can't be saved: 409", async () => {
  await t.db.update(schema.agents).set({ kind: "ephemeral" }).where(eq(schema.agents.id, agentId));
  try {
    expect(await refusal(saveYaml(`${YAML}model: opus\n`, human))).toMatchObject({
      status: 409,
      code: "ephemeral_agent",
      message: "Spawned agents can't be edited; terminate it instead.",
    });
  } finally {
    await t.db
      .update(schema.agents)
      .set({ kind: "persistent" })
      .where(eq(schema.agents.id, agentId));
  }
});

test("an archived agent's config can't be saved: 409 agent_archived", async () => {
  await t.db
    .update(schema.agents)
    .set({ archivedAt: new Date() })
    .where(eq(schema.agents.id, agentId));
  try {
    expect(await refusal(saveYaml(`${YAML}model: opus\n`, human))).toMatchObject({
      status: 409,
      code: "agent_archived",
      message: expect.stringMatching(/^Unarchive @\S+ to change it\.$/),
    });
    expect(await doc("agent.yaml")).toBe(YAML);
  } finally {
    await t.db.update(schema.agents).set({ archivedAt: null }).where(eq(schema.agents.id, agentId));
  }
});

describe("kits: through the one validator", () => {
  const kit = (name: string) =>
    writeKitFiles(t.db, home, name, { "kit.yaml": `description: The ${name} kit.\n` });

  test("a kit that doesn't exist is `No such kit.` at kits.0, nothing written; an existing one saves", async () => {
    const err = await refusal(saveYaml(`${YAML}kits: [ghost]\n`, human));
    expect(err).toMatchObject({ status: 400, code: "config_invalid" });
    expect(err.extra.issues).toEqual([
      { severity: "error", file: "agent.yaml", path: "kits.0", message: "No such kit." },
    ]);
    expect(await doc("agent.yaml")).toBe(YAML);
    await kit("tools");
    await saveYaml(`${YAML}kits: [tools]\n`, human);
    expect(await doc("agent.yaml")).toBe(`${YAML}kits: [tools]\n`);
  });

  test("an agent adding a kit a local-runtime agent carries gets the local copy; a human may", async () => {
    await kit("acme");
    await seedConfigAgent(t.db, home, {
      handle: "loc",
      yaml: "harness: claude\nruntime: local\nkits: [acme]\n",
    });
    const err = await refusal(saveYaml(`${YAML}kits: [acme]\n`, agentActor));
    expect(err.extra.issues).toEqual([
      {
        severity: "error",
        file: "agent.yaml",
        path: "kits.0",
        message: "Kit acme is carried by a local-runtime agent; only a human can change it.",
      },
    ]);
    expect(await doc("agent.yaml")).toBe(YAML);
    await saveYaml(`${YAML}kits: [acme]\n`, human);
    expect(await doc("agent.yaml")).toBe(`${YAML}kits: [acme]\n`);
  });
});

test.each([
  ["a human", human],
  ["an agent", agentActor],
])(
  "%s changing the credential to another harness's is refused, naming both; the file is untouched",
  async (_n, actor) => {
    const err = await refusal(saveYaml(YAML.replace("work", "openai"), actor));
    expect(err).toMatchObject({ status: 400, code: "config_invalid" });
    expect(err.extra).toMatchObject({
      issues: [
        {
          file: "agent.yaml",
          path: "credential",
          message: "openai is a Codex credential; @dev runs on Claude Code.",
        },
      ],
    });
    expect(await doc("agent.yaml")).toBe(YAML);
  },
);

test("changing the credential to another one of the agent's harness is saved", async () => {
  await t.db.insert(schema.credentials).values({
    id: randomUUID(),
    name: "personal",
    harness: "claude",
    kind: "oauth_token",
    valueEnc: Buffer.from("x"),
  });
  await saveYaml(YAML.replace("work", "personal"), human);
  expect(await doc("agent.yaml")).toContain("credential: personal");
  await saveYaml(YAML, human);
});

describe("the harness's own config issues (spec §13.4)", () => {
  // biome-ignore lint/suspicious/noTemplateCurlyInString: intentional ${VAR} literal in a test fixture, not a template
  const MCP = '{ "mcpServers": { "s": { "command": "x", "args": ["${TOKEN}"] } } }\n';
  const withHarnesses = () =>
    new ConfigService({
      ...svcDeps,
      harnesses: createHarnessRegistry([
        createCodexAdapter({
          bins: { host: "codex", docker: "codex" },
          stateDir: home,
          dockerTransport: localTransport,
        }),
        createClaudeAdapter({
          bins: { host: "claude", docker: "claude" },
          driver: new FakeDriver(),
          verifyDriver: new FakeDriver(),
        }),
      ]),
    });
  const asHarness = async (harness: string) => {
    await putDoc("agent.yaml", `harness: ${harness}\nruntime: docker\ncredential: work\n`);
    await putDoc("mcp.json", MCP);
  };
  afterAll(() => putDoc("mcp.json", null));

  test("a Codex agent's Configure shows an MCP server Codex can't express", async () => {
    await asHarness("codex");
    const c = await withHarnesses().getConfig(ref, SYSTEM);
    expect(c.issues).toContainEqual({
      severity: "error",
      file: "mcp.json",
      message: "MCP server s in the agent's own mcp.json uses a header Codex can't express.",
    });
  });

  test("a Claude agent with the same mcp.json shows no such issue", async () => {
    await asHarness("claude");
    const c = await withHarnesses().getConfig(ref, SYSTEM);
    expect(c.issues.filter((i) => i.file === "mcp.json")).toEqual([]);
  });
});

describe("the browser proxy password (browser spec §8.7, §9, §10)", () => {
  beforeAll(async () => {
    for (const key of ["proxy-good", "proxy-bad"])
      await t.db.insert(schema.secrets).values({
        id: randomUUID(),
        key,
        displayName: key,
        valueEnc: Buffer.from("x"),
      });
    secretValues.set("proxy-good", "s3:cr#t");
    secretValues.set("proxy-bad", "has@sign");
  });
  const proxyYaml = (password: string, server = "socks5://p.example.com:1080") =>
    `${YAML}browser:\n  enabled: true\n  proxy:\n    server: ${server}\n    username: alice\n    password: ${password}\n`;
  const issuesOf = (err: ApiError) => (err.extra as { issues: unknown[] }).issues;

  test("saving a proxy whose secret value has @ is refused on browser.proxy.password with 'This secret has @, quotes or spaces'", async () => {
    const err = await refusal(saveYaml(proxyYaml("proxy-bad"), human));
    expect(err).toMatchObject({ status: 400, code: "config_invalid" });
    expect(issuesOf(err)).toEqual([
      {
        severity: "error",
        file: "agent.yaml",
        path: "browser.proxy.password",
        message: "This secret has @, quotes or spaces",
      },
    ]);
    expect(JSON.stringify(err.extra)).not.toContain("has@sign");
    expect(await doc("agent.yaml")).toBe(YAML);
  });

  test("a proxy password naming no secret is refused on browser.proxy.password: No such secret.", async () => {
    const err = await refusal(saveYaml(proxyYaml("nope"), human));
    expect(issuesOf(err)).toContainEqual(
      expect.objectContaining({ path: "browser.proxy.password", message: "No such secret." }),
    );
    expect(await doc("agent.yaml")).toBe(YAML);
  });

  test("an https:// proxy server is refused: Use http:// or socks5:// for now", async () => {
    const err = await refusal(
      saveYaml(proxyYaml("proxy-good", "https://p.example.com:443"), human),
    );
    expect(JSON.stringify(err.extra)).toContain("Use http:// or socks5:// for now");
    expect(await doc("agent.yaml")).toBe(YAML);
  });

  test("a secret rotated to a value with @ after saving: the config shows an issue on browser.proxy.password, and an unrelated save still goes through", async () => {
    await saveYaml(proxyYaml("proxy-good"), human);
    expect((await cfg.getConfig(ref, SYSTEM)).issues).toEqual([]);

    secretValues.set("proxy-good", "rotated@bad");
    const issues = (await cfg.getConfig(ref, SYSTEM)).issues;
    expect(issues).toEqual([
      {
        severity: "error",
        file: "agent.yaml",
        path: "browser.proxy.password",
        message: "The proxy password can't contain @, quotes or spaces",
      },
    ]);
    expect(JSON.stringify(issues)).not.toContain("rotated@bad");
    // Only a change to the proxy is checked at save: a model change isn't refused for it.
    await saveYaml(`${proxyYaml("proxy-good")}model: opus\n`, human);
    expect(await doc("agent.yaml")).toContain("model: opus");

    secretValues.set("proxy-good", "s3:cr#t");
    await saveYaml(YAML, human);
  });
});

describe("the Browser setting on a setup that can't run it (browser spec §8.7)", () => {
  afterEach(() => {
    support = { ok: true };
  });

  test("with the setting on, the config carries a warning on browser.enabled naming why", async () => {
    await saveYaml(`${YAML}browser:\n  enabled: true\n`, human);
    support = { ok: false, reason: "rootless" };
    expect((await cfg.getConfig(ref, SYSTEM)).issues).toEqual([
      {
        severity: "warning",
        file: "agent.yaml",
        path: "browser.enabled",
        message: "This server can't run browsers: Docker is rootless",
      },
    ]);
    await saveYaml(YAML, human);
  });

  test("with the setting off, or on a setup that can run it, there is no issue", async () => {
    support = { ok: false, reason: "remote" };
    expect((await cfg.getConfig(ref, SYSTEM)).issues).toEqual([]);
    support = { ok: true };
    await saveYaml(`${YAML}browser:\n  enabled: true\n`, human);
    expect((await cfg.getConfig(ref, SYSTEM)).issues).toEqual([]);
    await saveYaml(YAML, human);
  });
});

describe("the Docker setting on a host without Sysbox (T-11 spec §4)", () => {
  afterEach(() => {
    sysbox = "present";
  });

  test("with the setting on and no Sysbox, the config carries a warning on docker.enabled", async () => {
    await saveYaml(`${YAML}docker:\n  enabled: true\n`, human);
    sysbox = "absent";
    expect((await cfg.getConfig(ref, SYSTEM)).issues).toEqual([
      {
        severity: "warning",
        file: "agent.yaml",
        path: "docker.enabled",
        message: "This host has no Sysbox; it starts without Docker inside.",
      },
    ]);
    await saveYaml(YAML, human);
  });

  test("a local agent with the setting on and no Sysbox gets no warning (spec Q6: it runs on this machine)", async () => {
    await saveYaml(`${LOCAL_YAML}docker:\n  enabled: true\n`, human);
    sysbox = "absent";
    expect((await cfg.getConfig(ref, SYSTEM)).issues).toEqual([]);
    await saveYaml(YAML, human);
  });

  test("with the setting off, or with Sysbox present or unknown, there is no issue", async () => {
    sysbox = "absent";
    expect((await cfg.getConfig(ref, SYSTEM)).issues).toEqual([]);
    sysbox = "unknown";
    await saveYaml(`${YAML}docker:\n  enabled: true\n`, human);
    expect((await cfg.getConfig(ref, SYSTEM)).issues).toEqual([]);
    sysbox = "present";
    expect((await cfg.getConfig(ref, SYSTEM)).issues).toEqual([]);
    await saveYaml(YAML, human);
  });

  test("getConfig reads Sysbox once, for the warning and the host facts alike", async () => {
    await saveYaml(`${YAML}docker:\n  enabled: true\n`, human);
    sysbox = "absent";
    sysboxReads = 0;
    const c = await cfg.getConfig(ref, SYSTEM);
    expect(c.host).toEqual({ sysbox: "absent", defaultImage: "img:1" });
    expect(c.issues).toHaveLength(1);
    expect(sysboxReads).toBe(1);
    await saveYaml(YAML, human);
  });
});
