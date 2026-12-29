import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { schema } from "@brownie/db";
import { createClaudeDriver } from "@brownie/harness";
import { createFakeClaude } from "@brownie/harness/testing";
import type { ServerMessage } from "@brownie/shared";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { loadConfig } from "../config.ts";
import { Vault } from "../crypto/vault.ts";
import { DrivePrepare } from "../drive/prepare.ts";
import { driveOfHome } from "../drive/testing/home-drive.ts";
import { createClaudeAdapter } from "../harnesses/claude/index.ts";
import { createHarnessRegistry } from "../harnesses/registry.ts";
import { fakeKits } from "../kits/testing/fake-kits.ts";
import { Neighborhood } from "../messaging/neighborhood.ts";
import { type AgentRecord, principalById } from "../principals/principal-store.ts";
import { SYSTEM } from "../principals/viewer.ts";
import {
  ContainerManager,
  DOCKER_ENGINE_LABEL,
} from "../runners/isolation/docker/agent-container.ts";
import { thisMachineRealRunners } from "../runners/testing/this-machine.ts";
import { sysboxPort, sysboxSupport } from "../runtime/docker/sysbox.ts";
import {
  FakeDockerClient,
  testContainerName,
  testImageLabels,
  testServerId,
} from "../runtime/docker/testing/fake-docker.ts";
import { WorkspaceHosts } from "../runtime/workspace-host.ts";
import { createTestDb } from "../test/helpers.ts";
import { hostOnlyLibrary } from "../test/library.ts";
import {
  principalSql,
  refOfHandle,
  seedTestPrincipal,
  testManagerUserId,
  testRef,
} from "../test/principals.ts";
import { KeyedMutex } from "../workspace/lock.ts";
import type { AgentRuntime } from "./agent-runtime.ts";
import { ConfigResolver } from "./config-resolver.ts";
import { EventBus } from "./event-bus.ts";
import { EventStore } from "./event-store.ts";
import { notices } from "./notices.ts";
import { AgentRuntimes } from "./runtimes.ts";
import { createPrepareStart } from "./start.ts";
import { testConfigStore } from "./testing/config-agents.ts";
import { FakeDriver } from "./testing/fake-driver.ts";
import { testHarnesses } from "./testing/harnesses.ts";
import { noForward, noopTokens, sendAs, silentLog } from "./testing/runtime-harness.ts";

/**
 * T-11 §6.7 (Q7): a Docker start whose Docker inside setting is on but which can't run it falls back and says why. The
 * real prepareStart, ContainerManager and runtime over the fake Docker daemon, with the real Sysbox probe reading the
 * fake daemon's runtime list.
 */

const KEY = "k".repeat(40);
const IMAGE = "brownie-base:dev";
const CLAUDE_LABEL = "io.brownie.claude.version";
const vault = new Vault(KEY);
let t: Awaited<ReturnType<typeof createTestDb>>;
let store: EventStore;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb();
  store = new EventStore(t.db);
  await t.sql.unsafe(principalSql("u1", "human", "or"));
  await t.sql`insert into users (id, name, email) values ('u1', 'Or', 'or@x.io')`;
});
afterAll(() => t.close());

const DOCKER_ON =
  "harness: claude\nrunner: this-machine-docker\ncredential: work\ndocker:\n  enabled: true\n";
const LOCAL_ON =
  "harness: claude\nrunner: this-machine-host\ncredential: work\ndocker:\n  enabled: true\n";

interface World {
  docker: FakeDockerClient;
  bus: EventBus;
  runtimes: AgentRuntimes;
  rt: AgentRuntime;
  agent: AgentRecord;
  ref: string;
  reboot(): Promise<void>;
}
let world: World | undefined;

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  if (world) {
    world.runtimes.supervisor.close();
    world.docker.killAll();
    await world.rt.settled();
  }
  world = undefined;
});

/** One agent on a fake daemon: `sysbox` is what its runtime list shows, `engine` whether the image carries the label. */
async function setup(o: {
  yaml: string;
  sysbox?: "present" | "absent";
  engine?: boolean;
  dockerFailed?: boolean;
  /** The daemon never answers on its socket (default: it answers). */
  dockerSilent?: boolean;
  env?: Record<string, string>;
  /** The agent is archived or terminated before its runtime loads. */
  ended?: "archived" | "terminated";
  /** The bus the runtime publishes on (a test subscribes before the runtime loads). */
  bus?: EventBus;
}): Promise<World> {
  seq += 1;
  await t.sql`delete from agents`;
  await t.sql`delete from credentials`;
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), "bwn-dinside-")));
  const hs = realpathSync(mkdtempSync(path.join(tmpdir(), "hs-")));
  const cliBundle = path.join(realpathSync(mkdtempSync(path.join(tmpdir(), "cli-"))), "bwn.js");
  writeFileSync(cliBundle, "//");
  const handle = `dinside-${seq}`;
  await t.db.insert(schema.credentials).values({
    id: "c1",
    name: "work",
    harness: "claude",
    kind: "oauth_token",
    valueEnc: vault.seal("tok-1", "credentials:c1"),
  });
  const { ref } = await seedTestPrincipal(t.db, "agent", handle, `0123abcd-${seq}`);
  const [seeded] = await t.db
    .insert(schema.agents)
    .values({
      id: `0123abcd-${seq}`,
      displayName: "Inside",
      reportsTo: await testManagerUserId(t.db),
    })
    .returning();
  if (!seeded) throw new Error("seed failed");
  const agent = seeded;
  if (o.ended) {
    await t.db
      .update(schema.agents)
      .set(
        o.ended === "archived"
          ? { archivedAt: new Date() }
          : { kind: "ephemeral", terminatedAt: new Date() },
      )
      .where(eq(schema.agents.id, agent.id));
  }
  const lock = new KeyedMutex();
  const fake = createFakeClaude({ scenario: "reply" });
  const library = hostOnlyLibrary(hs);
  const prepare = new DrivePrepare({
    drive: driveOfHome(home),
    aclDrive: driveOfHome(home),
    library,
    harnesses: testHarnesses(new FakeDriver()),
    generatedAcl: async () => [],
    rewriteAcl: () => {},
    onUnansweredAcl: () => {},
    hasSharedFolder: async () => false,
    listReachedShared: async () => false,
  });
  const configs = testConfigStore(t.db, home, lock);
  await configs.create(
    { id: `0123abcd-${seq}`, ref },
    { "agent.yaml": o.yaml, "persona.md": "# Inside\n" },
  );
  const brownieConfig = loadConfig({
    DATABASE_URL: t.url,
    BROWNIE_SECRET_KEY: KEY,
    BROWNIE_HOME: home,
    BROWNIE_DEFAULT_IMAGE: IMAGE,
    BROWNIE_DOCKER_CLAUDE_BIN: fake.bin,
    BROWNIE_CLI_BUNDLE: cliBundle,
    BROWNIE_CLAUDE_BIN: fake.bin,
    LOG_LEVEL: "silent",
    ...o.env,
  });
  const docker = new FakeDockerClient();
  docker.runtimes = o.sysbox === "present" ? ["runc", "sysbox-runc"] : ["runc"];
  docker.dockerFailed = () => o.dockerFailed === true;
  docker.dockerAnswers = () => o.dockerSilent !== true;
  docker.images.set(IMAGE, {
    id: "sha256:img1",
    labels: {
      [CLAUDE_LABEL]: "2.1.327",
      ...(o.engine === false ? {} : { [DOCKER_ENGINE_LABEL]: "27.0.1" }),
    },
  });
  // A non-root host user whatever runs the tests.
  const containers = new ContainerManager({
    docker,
    log: silentLog,
    serverId: testServerId,
    imageLabels: testImageLabels,
    dockerInsideWaitMs: 300,
  });
  const resolver = new ConfigResolver({
    configs,
    library,
    kits: fakeKits(),
    serverImage: IMAGE,
    warmWindowMinutes: () => 70,
  });
  const driver = createClaudeDriver();
  const hosts = new WorkspaceHosts();
  const runners = thisMachineRealRunners({
    docker,
    containers,
    hosts,
    store,
    home: home,
    refOf: async (id) => (await principalById(t.db, id))?.ref,
    dockerBin: brownieConfig.harnessBins.claude.docker,
  });
  const harnesses = createHarnessRegistry([
    createClaudeAdapter({
      bins: brownieConfig.harnessBins.claude,
      driver,
      verifyDriver: driver,
    }),
  ]);
  const prepareStart = createPrepareStart({
    db: t.db,
    config: brownieConfig,
    harnesses,
    vault,
    prepare,
    resolver,
    lock,
    runners,
    hosts,
    neighborhood: new Neighborhood(t.db),
    dockerSetting: async (r) => (await configs.dockerOf(r)).enabled,
    sysbox: (s) => sysboxSupport({ docker }, s),
  });
  const bus = o.bus ?? new EventBus();
  const load = async () => {
    const runtimes = new AgentRuntimes({
      configs,
      tokens: noopTokens,
      forward: noForward,
      store,
      bus,
      sysbox: sysboxPort({ docker }),
      harnesses,
      prepareStart,
      log: silentLog,
      runners,
      hosts,
      images: { resolver },
    });
    const rt = await runtimes.byRef(await refOfHandle(t.db, handle), SYSTEM);
    if (!rt) throw new Error("no runtime");
    return { runtimes, rt };
  };
  const loaded = await load();
  const w: World = {
    docker,
    bus,
    ...loaded,
    agent: { ...agent, handle, ref: testRef(agent.id) },
    ref,
    // A server restart: the old runtimes close and new ones load the agent from the database.
    reboot: async () => {
      w.runtimes.supervisor.close();
      await w.rt.settled();
      Object.assign(w, await load());
    },
  };
  world = w;
  return w;
}

const send = (w: World, body = "hi") =>
  sendAs(store, w.rt, { fromUserId: "u1", fromHandle: "or", body, urgent: false });
const until = (check: () => unknown | Promise<unknown>) =>
  vi.waitFor(check, { timeout: 10_000, interval: 20 });
const container = (w: World) => w.docker.containers.get(testContainerName(w.ref));
const execStarts = (w: World) => w.docker.calls.filter((c) => c.op === "execStream").length;
/** Every docker-inside notice queued for the agent, in queue order (delivered or not). */
const dockerNotices = (w: World) =>
  t.sql<{ body: string }[]>`select body from messages
    where to_id = ${w.agent.id} and notice = 'docker_inside_unavailable' order by created_at, id`;

/** Sends a message and waits for the agent's turn to end (its first start, or a later one). */
async function runTurn(w: World) {
  await send(w);
  await until(() => expect(w.rt.live().status).toBe("idle"));
}

test("an agent with the setting on, on a host without Sysbox, starts with BROWNIE_DOCKER_INSIDE=unavailable:no_sysbox and gets one docker_inside_unavailable notice", async () => {
  const w = await setup({ yaml: DOCKER_ON, sysbox: "absent" });

  await runTurn(w);

  const opts = container(w)?.opts;
  expect(opts?.Env).toContain("BROWNIE_DOCKER_INSIDE=unavailable:no_sysbox");
  // The fallback runs on the default runtime, with no data mount and never privileged.
  expect(opts?.HostConfig?.Runtime).toBeUndefined();
  expect(opts?.HostConfig?.Privileged).toBeFalsy();
  const rows = await dockerNotices(w);
  expect(rows.map((r) => r.body)).toEqual([notices.dockerInsideUnavailable("no_sysbox")]);
});

test("a second start in the same state sends no second notice", async () => {
  const w = await setup({ yaml: DOCKER_ON, sysbox: "absent" });
  await runTurn(w);
  expect(await dockerNotices(w)).toHaveLength(1);

  expect(await w.rt.hibernate("warm_window")).toBe(true);
  await until(() => expect(w.rt.live().status).toBe("hibernated"));
  const starts = execStarts(w);
  await runTurn(w);

  expect(execStarts(w)).toBeGreaterThan(starts); // a real second start ran
  expect(await dockerNotices(w)).toHaveLength(1);
});

test("a server restart in the same state sends no second notice", async () => {
  const w = await setup({ yaml: DOCKER_ON, sysbox: "absent" });
  await runTurn(w);
  expect(await w.rt.hibernate("warm_window")).toBe(true);
  await until(() => expect(w.rt.live().status).toBe("hibernated"));

  await w.reboot();
  const starts = execStarts(w);
  await runTurn(w);

  expect(execStarts(w)).toBeGreaterThan(starts);
  expect(await dockerNotices(w)).toHaveLength(1);
});

test("a state that changes and comes back is told again", async () => {
  const w = await setup({ yaml: DOCKER_ON, sysbox: "present", dockerFailed: true });
  const restart = async () => {
    expect(await w.rt.hibernate("warm_window")).toBe(true);
    await until(() => expect(w.rt.live().status).toBe("hibernated"));
    await runTurn(w);
  };
  await runTurn(w);
  expect(w.rt.live().dockerInside).toBe("failed");

  w.docker.dockerFailed = () => false;
  await restart();
  expect(w.rt.live().dockerInside).toBe("on");
  expect(await dockerNotices(w)).toHaveLength(1);

  w.docker.dockerFailed = () => true;
  await restart();
  expect(w.rt.live().dockerInside).toBe("failed");
  expect(await dockerNotices(w)).toHaveLength(2);
});

test("a fallback notice left pending by a start that never launched is dropped once Docker inside runs", async () => {
  const w = await setup({ yaml: DOCKER_ON, sysbox: "present" });
  await store.createNotice({
    toAgentId: w.agent.id,
    notice: "docker_inside_unavailable",
    body: notices.dockerInsideUnavailable("failed"),
  });

  await runTurn(w);

  expect(w.rt.live().dockerInside).toBe("on");
  expect(await dockerNotices(w)).toEqual([]);
});

test("an image without the engine label gives no_engine", async () => {
  const w = await setup({ yaml: DOCKER_ON, sysbox: "present", engine: false });

  await runTurn(w);

  expect(w.rt.live().dockerInside).toBe("no_engine");
  expect((await dockerNotices(w)).map((r) => r.body)).toEqual([
    notices.dockerInsideUnavailable("no_engine"),
  ]);
});

test.each([
  ["no_sysbox", { yaml: DOCKER_ON, sysbox: "absent" as const }, "no_sysbox"],
  ["on", { yaml: DOCKER_ON, sysbox: "present" as const }, "on"],
  [
    "ignored",
    { yaml: LOCAL_ON, sysbox: "absent" as const, env: { BROWNIE_ALLOW_HOST_RUNNERS: "true" } },
    "ignored",
  ],
  [
    "off",
    {
      yaml: "harness: claude\nrunner: this-machine-docker\ncredential: work\n",
      sysbox: "present" as const,
    },
    "off",
  ],
  [
    "off for a local agent with the setting off, started",
    {
      yaml: "harness: claude\nrunner: this-machine-host\ncredential: work\n",
      sysbox: "present" as const,
      env: { BROWNIE_ALLOW_HOST_RUNNERS: "true" },
    },
    "off",
  ],
] as const)(
  "the summary reads %s for an agent in that Docker inside state",
  async (_name, o, state) => {
    const w = await setup(o);

    await runTurn(w);

    expect(w.rt.live().dockerInside).toBe(state);
  },
);

test("a dockerd that didn't start reads failed, the container is still ready, and the notice says so", async () => {
  const w = await setup({ yaml: DOCKER_ON, sysbox: "present", dockerFailed: true });

  await runTurn(w);

  expect(w.rt.live().dockerInside).toBe("failed");
  expect(container(w)?.running).toBe(true);
  expect((await dockerNotices(w)).map((r) => r.body)).toEqual([
    "Docker inside is on, but its daemon didn't start this time; see /var/log/dockerd.log in the sandbox.",
  ]);
});

test("a daemon that neither answers nor fails within the wait reads unknown, never failed, and the start goes on", async () => {
  const w = await setup({ yaml: DOCKER_ON, sysbox: "present", dockerSilent: true });

  await runTurn(w);

  expect(w.rt.live().dockerInside).toBe("unknown");
  expect(container(w)?.running).toBe(true);
  expect((await dockerNotices(w)).map((r) => r.body)).toEqual([
    notices.dockerInsideUnavailable("unknown"),
  ]);
});

test("a pending access_approved queues ahead of the fallback notice on the first start", async () => {
  const w = await setup({ yaml: DOCKER_ON, sysbox: "absent", engine: false });
  // The Approve that turned the setting on writes this row before the agent's first start.
  await store.insertNotice(
    {
      toAgentId: w.agent.id,
      notice: "access_approved",
      body: notices.accessApproved({ by: "Or", capability: "docker" }),
    },
    t.db,
  );

  await runTurn(w);

  const rows = await t.sql<{ notice: string }[]>`select notice from messages
    where to_id = ${w.agent.id} and kind = 'system' order by created_at, id`;
  // The turn ended without an answer to the human: the end-of-loop reminder comes last.
  expect(rows.map((r) => r.notice)).toEqual([
    "access_approved",
    "docker_inside_unavailable",
    "reminder",
  ]);
});

/** The Sysbox reading the daemon gives for this agent's host, cached as a start's read would cache it. */
const readSysbox = (w: World) => sysboxSupport({ docker: w.docker });

test.each([
  ["present", "present" as const, "on"],
  ["absent", "absent" as const, "no_sysbox"],
  ["unknown", "unknown" as const, "unknown"],
])(
  "a Docker agent with the setting on and no start yet reads the Sysbox reading it has (%s) as %s",
  async (_name, reading, state) => {
    const w = await setup({
      yaml: DOCKER_ON,
      sysbox: reading === "present" ? "present" : "absent",
    });
    if (reading === "unknown") w.docker.down = new Error("connect ENOENT /var/run/docker.sock");
    await readSysbox(w);
    w.docker.down = undefined;

    expect(w.rt.live().dockerInside).toBe(state);
  },
);

test("a cold Sysbox reading reads null, asks the daemon once, then sends the agent's status with the state", async () => {
  const bus = new EventBus();
  const frames: ServerMessage[] = [];
  bus.subscribeAll((m) => frames.push(m));
  const w = await setup({ yaml: DOCKER_ON, sysbox: "present", bus });

  expect(w.rt.live().dockerInside).toBeNull();
  expect(w.rt.live().dockerInside).toBeNull();

  await until(() =>
    expect(frames.some((m) => m.type === "agent_status" && m.dockerInside === "on")).toBe(true),
  );
  expect(w.docker.ops().filter((op) => op === "info")).toHaveLength(1);
});

test("an unknown Sysbox reading is asked again once it is a minute old, not before and not in a loop", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000 });
  try {
    const w = await setup({ yaml: DOCKER_ON, sysbox: "present" });
    const info = vi.spyOn(w.docker, "info");
    const infos = () => info.mock.calls.length;
    w.docker.down = new Error("connect ENOENT /var/run/docker.sock");

    // The cold read asks once and lands as unknown (the daemon was still coming up).
    expect(w.rt.live().dockerInside).toBeNull();
    await until(() => expect(w.rt.live().dockerInside).toBe("unknown"));
    const asked = infos();
    w.docker.down = undefined;

    // Reading it again inside the minute doesn't ask again, however often it is read.
    vi.setSystemTime(1_000_000 + 59_000);
    expect(w.rt.live().dockerInside).toBe("unknown");
    expect(w.rt.live().dockerInside).toBe("unknown");
    expect(infos()).toBe(asked);

    // A little over a minute on, the next read asks (once, though read twice) and the answer replaces it.
    vi.setSystemTime(1_000_000 + 61_000);
    expect(w.rt.live().dockerInside).toBe("unknown");
    expect(w.rt.live().dockerInside).toBe("unknown");
    await until(() => expect(w.rt.live().dockerInside).toBe("on"));
    expect(infos()).toBe(asked + 1);
  } finally {
    vi.useRealTimers();
  }
});

test("an unknown reading that is still unknown a minute later waits another minute before the next ask", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: 2_000_000 });
  try {
    const w = await setup({ yaml: DOCKER_ON, sysbox: "present" });
    const info = vi.spyOn(w.docker, "info");
    const infos = () => info.mock.calls.length;
    w.docker.down = new Error("connect ENOENT /var/run/docker.sock");
    w.rt.live();
    await until(() => expect(w.rt.live().dockerInside).toBe("unknown"));

    vi.setSystemTime(2_000_000 + 61_000);
    w.rt.live();
    await until(() => expect(infos()).toBe(2));
    // Let that refresh settle, then read again straight away: it was just refreshed, so no ask.
    await new Promise((r) => setTimeout(r, 50));
    w.rt.live();
    w.rt.live();
    await new Promise((r) => setTimeout(r, 50));
    expect(infos()).toBe(2);
  } finally {
    vi.useRealTimers();
  }
});

test.each([
  ["a Host agent with the setting on", LOCAL_ON, "ignored"],
  [
    "a local agent with the setting off",
    "harness: claude\nrunner: this-machine-host\ncredential: work\n",
    "off",
  ],
  [
    "a Docker agent with the setting off",
    "harness: claude\nrunner: this-machine-docker\ncredential: work\n",
    "off",
  ],
])("%s reads %s with no start, without asking the Sysbox daemon", async (_name, yaml, state) => {
  const w = await setup({
    yaml,
    sysbox: "present",
    env: { BROWNIE_ALLOW_HOST_RUNNERS: "true" },
  });

  expect(w.rt.live().dockerInside).toBe(state);
  expect(w.docker.ops()).not.toContain("info");
});

test.each(["archived", "terminated"] as const)(
  "a %s Docker agent reads null for Docker inside, whatever the Sysbox reading",
  async (ended) => {
    const w = await setup({ yaml: DOCKER_ON, sysbox: "present", ended });
    await readSysbox(w);

    expect(w.rt.live().dockerInside).toBeNull();
  },
);
