import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { schema } from "@brownie/db";
import { createClaudeDriver } from "@brownie/harness";
import { createFakeClaude, type FakeScenario } from "@brownie/harness/testing";
import { type AnyEvent, THIS_MACHINE_DOCKER } from "@brownie/shared";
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
import type { AgentRecord } from "../principals/principal-store.ts";
import { principalById } from "../principals/principal-store.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { ContainerManager } from "../runners/isolation/docker/agent-container.ts";
import { workloadNames } from "../runners/isolation/docker/container-spec.ts";
import { LABEL_RELAY_SERVER, relayName } from "../runners/isolation/docker/relay.ts";
import { memoryWorkloadSubnets } from "../runners/testing/memory-subnets.ts";
import { thisMachineRealRunners } from "../runners/testing/this-machine.ts";
import { HARNESS_WRAPPER, harnessPidFile } from "../runtime/docker/exec-transport.ts";
import {
  FakeDockerClient,
  TEST_SERVER_ID,
  testAgentLabels,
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
import type { AgentConfigStore } from "./config-store.ts";
import { EventBus } from "./event-bus.ts";
import { EventStore } from "./event-store.ts";
import { AgentRuntimes } from "./runtimes.ts";
import {
  createPrepareStart,
  NO_SERVER,
  type PrepareStart,
  SERVER_CHECK_MS,
  WRONG_SERVER,
} from "./start.ts";
import { docAt, setAgentDoc, testConfigStore } from "./testing/config-agents.ts";
import { FakeDriver } from "./testing/fake-driver.ts";
import { testHarnesses } from "./testing/harnesses.ts";
import { noForward, noopTokens, sendAs, silentLog } from "./testing/runtime-harness.ts";

/**
 * The Docker start path end to end over a fake Docker daemon (spec §10, §11): the real prepareStart, Workspace,
 * checkMounts, ContainerManager, exec transport, ClaudeProcess and Supervisor. The fake daemon runs each exec's
 * claude path as a local child (the fake claude), so no test seam exists in production code.
 */

/** B1 has no session kind: a second process of one workspace exists only through this stub (B2 adds the real case). */
const owners = vi.hoisted(() => new Map<string, string>());
/** The owners' refs, by id, for the transport's `ownerOf`. */
const ownerRefs = new Map<string, string>();
vi.mock("./workspace-owner.ts", async () => {
  const { principalById } = await import("../principals/principal-store.ts");
  const workspaceOwner = (a: { id: string }) => owners.get(a.id) ?? a.id;
  return {
    workspaceOwner,
    ownerRef: async (store: Parameters<typeof principalById>[0], a: { id: string }) => {
      const p = await principalById(store, workspaceOwner(a));
      if (!p) throw new Error(`No principal ${workspaceOwner(a)}`);
      return p.ref;
    },
  };
});

const KEY = "k".repeat(40);
const IMAGE = "brownie-base:dev";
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

/** The long-tool scenario keeps a turn open (and the process alive past stdin EOF) for 30 s. */
const LONG: FakeScenario = {
  onUser: [
    { emit: { fixture: "interrupt-then-message", lines: [1, 3] } },
    { longTool: 30_000 },
    { emit: { fixture: "rate-limit-event-allowed", lines: [3, 5] } },
  ],
};

interface World {
  docker: FakeDockerClient;
  containers: ContainerManager;
  runtimes: AgentRuntimes;
  /** The live process counts of each workspace, shared by the starts, the runtimes and the transport. */
  hosts: WorkspaceHosts;
  rt: AgentRuntime;
  agent: AgentRecord;
  prepare: DrivePrepare;
  configs: AgentConfigStore;
  prepareStart: PrepareStart;
  fakeBin: string;
  fakeLog: () => { kind: string; code?: number }[];
  ref: string;
  home: string;
  /** The Docker runner's /28s, by owner. */
  subnets: ReturnType<typeof memoryWorkloadSubnets>;
}
let world: World | undefined;
const extra: ChildProcess[] = [];

afterEach(async () => {
  owners.clear();
  ownerRefs.clear();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  if (world) {
    world.runtimes.supervisor.close();
    world.docker.killAll();
    await world.rt.settled();
  }
  for (const c of extra.splice(0)) c.kill("SIGKILL");
  world = undefined;
});

async function setup(
  scenario: string | FakeScenario = "reply",
  image?: string,
  env: Record<string, string> = {},
  o: { serverCheck?: boolean } = {},
): Promise<World> {
  seq += 1;
  await t.sql`delete from agents`;
  await t.sql`delete from credentials`;
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), "bwn-dstart-")));
  const hs = realpathSync(mkdtempSync(path.join(tmpdir(), "hs-")));
  const handle = `dock-${seq}`;
  await t.db.insert(schema.credentials).values({
    id: "c1",
    name: "work",
    harness: "claude",
    kind: "oauth_token",
    valueEnc: vault.seal("tok-1", "credentials:c1"),
  });
  const { ref } = await seedTestPrincipal(t.db, "agent", handle, `0123abcd-${seq}`);
  const [agent] = await t.db
    .insert(schema.agents)
    .values({
      id: `0123abcd-${seq}`,
      displayName: "Dock",
      reportsTo: await testManagerUserId(t.db),
    })
    .returning();
  if (!agent) throw new Error("seed failed");
  const lock = new KeyedMutex();
  const fake = createFakeClaude({ scenario });
  const library = hostOnlyLibrary(hs, [], driveOfHome(home));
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
  // What a create leaves behind: the agent's config files and an empty workspace.
  const configs = testConfigStore(t.db, home, lock);
  await configs.create(
    { id: agent.id, ref },
    {
      "agent.yaml": `harness: claude\nrunner: this-machine-docker\ncredential: work\n${image ? `image: ${image}\n` : ""}`,
      "persona.md": "# Dock\n",
    },
  );
  const brownieConfig = loadConfig({
    DATABASE_URL: t.url,
    BROWNIE_SECRET_KEY: KEY,
    BROWNIE_DEFAULT_IMAGE: IMAGE,
    BROWNIE_DOCKER_CLAUDE_BIN: fake.bin,
    BROWNIE_CLAUDE_BIN: fake.bin,
    LOG_LEVEL: "silent",
    ...env,
  });
  const docker = new FakeDockerClient();
  docker.images.set(IMAGE, {
    id: "sha256:img1",
    labels: { "io.brownie.claude.version": "2.1.327" },
  });
  // A non-root host user whatever runs the tests.
  const containers = new ContainerManager({
    docker,
    log: silentLog,
    serverId: testServerId,
    imageLabels: testImageLabels,
  });
  const realPrepare = prepare.prepare.bind(prepare);
  vi.spyOn(prepare, "prepare").mockImplementation(async (i) => {
    docker.mark("prepare");
    return realPrepare(i);
  });
  const resolver = new ConfigResolver({
    configs,
    library,
    kits: fakeKits(),
    serverImage: IMAGE,
    warmWindowMinutes: () => 70,
  });
  // One handle for the starts, the runtimes and the transport, as in buildApp.
  const hosts = new WorkspaceHosts();
  const driver = createClaudeDriver();
  const subnets = memoryWorkloadSubnets();
  const runners = thisMachineRealRunners({
    subnets,
    docker,
    containers,
    hosts,
    store,
    home: home,
    refOf: async (id) => (await principalById(t.db, id))?.ref,
    dockerBin: brownieConfig.harnessBins.claude.docker,
    ownerOf: (id) => {
      const o = owners.get(id);
      return o ? { id: o, ref: ownerRefs.get(o) ?? "" } : undefined;
    },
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
  });
  const runtimes = new AgentRuntimes({
    configs,
    tokens: noopTokens,
    forward: noForward,
    store,
    bus: new EventBus(),
    harnesses,
    prepareStart,
    log: silentLog,
    runners,
    hosts,
    images: { resolver },
    ...(o.serverCheck ? { serverId: testServerId } : {}),
  });
  const rt = await runtimes.byRef(await refOfHandle(t.db, handle), SYSTEM);
  if (!rt) throw new Error("no runtime");
  world = {
    docker,
    containers,
    runtimes,
    hosts,
    rt,
    agent: { ...agent, handle, ref: testRef(agent.id) },
    prepare,
    configs,
    prepareStart,
    fakeBin: fake.bin,
    fakeLog: () => fake.log(),
    ref,
    home,
    subnets,
  };
  return world;
}

/**
 * Rewrites the agent's runner in agent.yaml by hand (no API changes it after creation, a file edit can), and refreshes
 * the next image as `ConfigChanges` does on every change.
 */
const handEditRunner = async (w: World, runner: string) => {
  await setAgentDoc(
    docAt(t.db, w.ref, "agent.yaml"),
    `harness: claude\nrunner: ${runner}\ncredential: work\n`,
  );
  w.runtimes.setNextImage(w.agent.id, w.runtimes.imageRef({ runner, image: IMAGE }), runner);
};
const send = (w: World, body = "hi") =>
  sendAs(store, w.rt, { fromUserId: "u1", fromHandle: "or", body, urgent: false });
const events = async (w: World): Promise<AnyEvent[]> =>
  (await store.after(w.agent.id, 0, 1000)).map((e) => e.event as AnyEvent);
const until = (check: () => unknown | Promise<unknown>) =>
  vi.waitFor(check, { timeout: 10_000, interval: 20 });
const execs = (w: World) => w.docker.calls.filter((c) => c.op === "execStream");
const execRuns = (w: World) =>
  w.docker.calls
    .filter((c) => c.op === "execRun")
    .map((c) => (c.args[1] as { cmd: string[]; user: string }).cmd);
const container = (w: World) => w.docker.containers.get(testContainerName(w.ref));

/** A started agent whose turn ended. */
async function idleAgent(w: World) {
  await send(w);
  await until(() => expect(w.rt.live().status).toBe("idle"));
}

test("a Docker wake stops a running container, prepares, ensures, then execs", async () => {
  const w = await setup();
  // A container left running (a missed reconciliation): it must be stopped before anything is prepared.
  const left = await w.docker.create({
    name: testContainerName(w.ref),
    Labels: testAgentLabels(w.agent.id),
  });
  await w.docker.start(left);
  w.docker.calls = [];

  await idleAgent(w);

  const ops = w.docker.ops();
  const stop = ops.indexOf("stop");
  expect(w.docker.calls[stop]?.args).toEqual([left, 5]);
  expect(stop).toBeLessThan(ops.indexOf("prepare"));
  expect(ops.indexOf("prepare")).toBeLessThan(ops.indexOf("create"));
  expect(ops.indexOf("create")).toBeLessThan(ops.lastIndexOf("start"));
  expect(ops.lastIndexOf("start")).toBeLessThan(ops.indexOf("execStream"));
  expect(ops).toContain("remove"); // the left container's spec hash didn't match: re-created

  const [exec] = execs(w);
  const o = exec?.args[1] as { cmd: string[]; user: string; workdir: string; env: string[] };
  expect(exec?.args[0]).toBe(container(w)?.id);
  expect(o.user).toBe("1000:1000");
  // The agent works in its home and finds its config on the drive, as the container shows both (runners spec §7.3).
  expect(o.workdir).toBe("/home/agent");
  expect(o.cmd.slice(0, 4)).toEqual([
    "/bin/sh",
    "-c",
    HARNESS_WRAPPER(harnessPidFile(w.agent.ref)),
    w.fakeBin,
  ]);
  const env = Object.fromEntries(o.env.map((kv) => kv.split(/=(.*)/s).slice(0, 2)));
  expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("tok-1");
  expect(env.CLAUDE_CONFIG_DIR).toBe(`/home/agent/brownie/agents/${w.ref}/.claude-config`);
  expect(env.BROWNIE_URL).toBe("http://brownie:7000");
  // HOME is the explicit identity value, never the server's own.
  expect(env.HOME).toBe("/home/agent");
  for (const k of ["PATH", "DATABASE_URL", "BROWNIE_SECRET_KEY"]) expect(env).not.toHaveProperty(k);

  // No host folder reaches the container: only its own home and downloads volumes.
  const mounts = container(w)?.opts.HostConfig?.Mounts ?? [];
  expect(mounts.every((m) => m.Type === "volume")).toBe(true);
  expect(mounts.map((m) => m.Target)).toEqual(["/home/agent", "/home/agent/downloads"]);
  expect(container(w)?.opts.HostConfig?.Binds ?? []).toEqual([]);
});

test("an agent.yaml hand-edited from Docker to local: its next start removes the old container and runs Claude on the host", async () => {
  const w = await setup("reply", undefined, { BROWNIE_ALLOW_HOST_RUNNERS: "true" });
  await idleAgent(w);
  expect(container(w)).toBeDefined();
  const execsBefore = execs(w).length;

  await handEditRunner(w, "this-machine-host");
  await w.runtimes.refresh(w.agent.id);
  await w.runtimes.requestRestart(w.agent.id);
  await send(w, "again");
  await until(async () => {
    expect(w.rt.live().status).toBe("idle");
    expect((await events(w)).filter((e) => e.type === "turn_end")).toHaveLength(4); // two messages, each then the reminder's turn
  });

  expect(w.docker.containers.size).toBe(0);
  expect(execs(w)).toHaveLength(execsBefore);
});

/** The Docker runner's relay, as another agent's start left it: running, on that agent's network. */
function runningRelay(w: World) {
  const name = relayName("abc123");
  w.docker.containers.set(name, {
    id: "c-relay",
    name,
    running: true,
    labels: { [LABEL_RELAY_SERVER]: TEST_SERVER_ID },
    opts: {},
    networks: { "another-agents-network": "10.213.0.2" },
  });
}

test("a local agent that never ran in Docker starts beside a Docker runner whose relay is up", async () => {
  const w = await setup("reply", undefined, { BROWNIE_ALLOW_HOST_RUNNERS: "true" });
  runningRelay(w);
  await handEditRunner(w, "this-machine-host");
  await w.runtimes.refresh(w.agent.id);

  await idleAgent(w);

  expect((await events(w)).filter((e) => e.type === "turn_end")).not.toEqual([]);
  expect(execs(w)).toEqual([]);
});

test("terminating a hibernated agent removes its container and volumes", async () => {
  const w = await setup();
  runningRelay(w);
  await idleAgent(w);
  expect(await w.rt.hibernate("warm_window")).toBe(true);
  await until(() => expect(w.rt.live().status).toBe("hibernated"));
  await w.rt.settled();
  const { home } = workloadNames({ sid6: "abc123", ref: w.ref });
  await w.docker.volumeCreate(home, {});

  w.rt.markTerminated({ committed: true });
  await w.rt.terminateStop("@or");

  expect((await events(w)).at(-1)).toEqual({ type: "cleanup", container: "removed" });
  expect(container(w)).toBeUndefined();
  expect(w.docker.volumes.has(home)).toBe(false);
});

test("a local start with Docker unreachable still starts: nothing can run in a daemon that is down", async () => {
  const w = await setup("reply", undefined, { BROWNIE_ALLOW_HOST_RUNNERS: "true" });
  await handEditRunner(w, "this-machine-host");
  w.docker.down = Object.assign(new Error("connect ENOENT /var/run/docker.sock"), {
    code: "ENOENT",
    syscall: "connect",
  });
  await w.runtimes.refresh(w.agent.id);
  await idleAgent(w);
});

test("container event carries image id and claude version label", async () => {
  const w = await setup();
  await idleAgent(w);
  const evs = await events(w);
  const at = evs.findIndex((e) => e.type === "container");
  expect(evs[at]).toEqual({
    type: "container",
    action: "created",
    image: IMAGE,
    imageId: "sha256:img1",
    harnessVersion: "2.1.327",
  });
  expect(evs[at + 1]).toMatchObject({ type: "process_started", reason: "message" });
  expect(w.rt.live().image).toEqual({ running: IMAGE, next: IMAGE });

  // The next wake reuses the stopped container.
  expect(await w.rt.hibernate("warm_window")).toBe(true);
  await until(() => expect(w.rt.live().status).toBe("hibernated"));
  await send(w, "again");
  await until(() => expect(w.rt.live().status).toBe("idle"));
  expect((await events(w)).filter((e) => e.type === "container").at(-1)).toMatchObject({
    action: "started",
  });
});

test("a crash stops the container before the recovery start; background processes die with it", async () => {
  const w = await setup(LONG);
  await send(w);
  await until(() => expect(w.rt.live().turnOpen).toBe(true));
  const cid = container(w)?.id ?? "";
  const sleeper = spawn("sleep", ["60"]);
  extra.push(sleeper);
  w.docker.track(cid, sleeper); // a background shell the agent left in its container
  const [claude] = w.docker.live(cid);
  const before = w.docker.calls.length;

  // The exec stream ends while the container keeps running (Docker can't tell the code): a crash (spec §11.3).
  claude?.kill("SIGKILL");
  await until(async () =>
    expect((await events(w)).filter((e) => e.type === "process_started")).toHaveLength(2),
  );

  const evs = await events(w);
  expect(evs).toContainEqual(expect.objectContaining({ type: "exited", code: null, signal: null }));
  expect(evs).toContainEqual({ type: "cleanup", container: "stopped" });
  const after = w.docker.calls.slice(before).map((c) => c.op);
  expect(after.indexOf("stop")).toBeGreaterThan(-1);
  expect(after.indexOf("stop")).toBeLessThan(after.indexOf("execStream"));
  await until(() => expect(sleeper.signalCode).toBe("SIGKILL"));
  expect(evs.filter((e) => e.type === "process_started").at(-1)).toMatchObject({
    reason: "crash_recovery",
    resumed: true,
  });
});

test("hibernate stops the container (not removed)", async () => {
  const w = await setup();
  await idleAgent(w);
  expect(await w.rt.hibernate("warm_window")).toBe(true);
  // The status flips when the exit job begins; its events are recorded later in that job.
  await until(async () =>
    expect((await events(w)).at(-1)).toMatchObject({ type: "hibernated", reason: "warm_window" }),
  );
  expect(w.rt.live().status).toBe("hibernated");
  expect(container(w)).toMatchObject({ running: false });
  expect(w.docker.ops()).not.toContain("remove");
  const evs = await events(w);
  expect(evs.map((e) => e.type)).not.toContain("cleanup");
  await until(() => expect(w.runtimes.supervisor.running().count).toBe(0));
});

test("a container stop that fails on hibernate makes the agent stop_failed and keeps its slot", async () => {
  const w = await setup();
  await idleAgent(w);
  w.docker.stopError = new Error("daemon error");
  expect(await w.rt.hibernate("warm_window")).toBe(true);
  await until(() => expect(w.rt.live().errorKind).toBe("stop_failed"));
  expect(w.rt.live().status).toBe("errored");
  expect(w.runtimes.supervisor.running().count).toBe(1);
});

test("a missing image is pulled before the grant; status queued + pulling", async () => {
  const w = await setup();
  w.docker.images.clear();
  let release = () => {};
  w.docker.pullGate = new Promise<void>((r) => {
    release = r;
  });
  await send(w);
  expect(w.rt.live()).toMatchObject({ status: "queued", pulling: true });
  expect(w.docker.ops()).toContain("pull");
  expect(w.docker.ops()).not.toContain("prepare");
  expect(w.runtimes.supervisor.running().count).toBe(0);
  // A second wake joins the same pull.
  await send(w, "more");
  release();
  await until(() => expect(w.rt.live().status).toBe("idle"));
  expect(w.rt.live().pulling).toBeUndefined();
  expect(w.docker.ops().filter((o) => o === "pull")).toHaveLength(1);
  expect(w.docker.ops().indexOf("pull")).toBeLessThan(w.docker.ops().indexOf("prepare"));
});

test("the closing latch aborts an in-flight pull; nothing starts", async () => {
  const w = await setup();
  w.docker.images.clear();
  let release = () => {};
  w.docker.pullGate = new Promise<void>((r) => {
    release = r;
  });
  await send(w);
  expect(w.docker.pullSignals[0]?.aborted).toBe(false);
  w.runtimes.supervisor.close();
  expect(w.docker.pullSignals[0]?.aborted).toBe(true);
  release();
  await w.rt.settled();
  expect(w.rt.live()).toMatchObject({ status: "hibernated" });
  expect(w.rt.live().pulling).toBeUndefined();
  expect(w.docker.ops()).not.toContain("prepare");
});

/** What `docker pull` and an upgrade leave: a container created from an older tag of Brownie's default image. */
async function leaveContainerFrom(w: World, image: string) {
  await w.docker.create({
    name: testContainerName(w.ref),
    Labels: { ...testAgentLabels(w.agent.id), "io.brownie.image": image },
  });
}
const imageNotices = (w: World) =>
  t.sql<{ body: string }[]>`select body from messages
    where to_id = ${w.agent.id} and notice = 'image_updated' order by created_at, id`;

test("after the default image moved to a new tag, a default-image agent pulls it, is recreated and is told once", async () => {
  const w = await setup();
  await leaveContainerFrom(w, "brownie-base:0.0.3");
  w.docker.images.delete(IMAGE); // the new tag isn't local yet
  await idleAgent(w);
  expect(w.docker.calls.filter((c) => c.op === "pull").map((c) => c.args[0])).toEqual([IMAGE]);
  expect(w.docker.ops()).toContain("remove");
  expect((await imageNotices(w)).map((n) => n.body)).toEqual([
    "Your image was updated to dev; your workspace and tools are kept.",
  ]);

  // The next wake finds the container on the new image: no second notice.
  expect(await w.rt.hibernate("warm_window")).toBe(true);
  await until(() => expect(w.rt.live().status).toBe("hibernated"));
  await send(w, "again");
  await until(() => expect(w.rt.live().status).toBe("idle"));
  expect(await imageNotices(w)).toHaveLength(1);
});

test("an agent on a custom image gets no update notice when its container is recreated", async () => {
  const w = await setup("reply", "brownie-base:custom");
  await leaveContainerFrom(w, "brownie-base:0.0.3");
  await idleAgent(w);
  expect(w.docker.ops()).toContain("remove");
  expect(await imageNotices(w)).toEqual([]);
});

test("a recreate for another reason (same image reference) sends no update notice", async () => {
  const w = await setup();
  await leaveContainerFrom(w, IMAGE);
  await idleAgent(w);
  expect(w.docker.ops()).toContain("remove");
  expect(await imageNotices(w)).toEqual([]);
});

test("an image removed after it was seen fails that start, and the next wake pulls it again", async () => {
  const w = await setup();
  await idleAgent(w);
  expect(await w.rt.hibernate("warm_window")).toBe(true);
  await until(() => expect(w.rt.live().status).toBe("hibernated"));
  w.docker.images.clear(); // `docker rmi` while Brownie runs
  const pull = vi.spyOn(w.docker, "pull").mockResolvedValue(undefined); // "succeeds", but no image
  await expect(send(w, "after rmi")).rejects.toThrow(`The image ${IMAGE} isn't available locally.`);
  await until(() => expect(w.rt.live().status).toBe("errored"));
  expect(w.rt.live()).toMatchObject({
    errorKind: "start",
    lastError: `The image ${IMAGE} isn't available locally.`,
  });
  await until(() => expect(w.runtimes.supervisor.running().count).toBe(0));
  // The image was forgotten: a human's retry pulls it for real and starts.
  pull.mockRestore();
  await send(w, "retry");
  await until(() => expect(w.rt.live().status).toBe("idle"));
  expect(w.docker.ops()).toContain("pull");
});

const statusRuns = (w: World) => execRuns(w).filter((c) => c.includes("status"));

test("a start whose runner reaches another server fails with the different-server message", async () => {
  const w = await setup("reply", undefined, {}, { serverCheck: true });
  w.docker.serverCheckCode = 2;
  await send(w);
  await until(() => expect(w.rt.live().status).toBe("errored"));
  expect(w.rt.live()).toMatchObject({ errorKind: "start", lastError: WRONG_SERVER });
  // Checked as the agent, with the server's id, and never reached the harness; the workload is stopped.
  // Under the image's `timeout`, which kills it at the check's bound: Docker can't kill an exec.
  expect(statusRuns(w)).toEqual([
    [
      "/usr/bin/timeout",
      "-s",
      "KILL",
      `${SERVER_CHECK_MS / 1000}s`,
      "/usr/local/bin/bwn",
      "status",
      "--server-id",
      TEST_SERVER_ID,
    ],
  ]);
  const call = w.docker.calls.find(
    (c) => c.op === "execRun" && (c.args[1] as { cmd: string[] }).cmd.includes("status"),
  );
  const o = call?.args[1] as { user: string; env: string[] };
  expect(o.user).toBe("1000:1000");
  // The agent's system PATH: the image's mise shims first, so `bwn` (`#!/usr/bin/env node`) finds Node.
  expect(o.env).toContain(
    "PATH=/usr/local/share/mise/shims:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  );
  expect(o.env.filter((e) => e.startsWith("PATH="))).toHaveLength(1);
  expect(o.env).toContain("BROWNIE_URL=http://brownie:7000");
  expect(w.docker.ops()).not.toContain("execStream");
  await until(() => expect(container(w)).toMatchObject({ running: false }));
});

test("a start whose bwn exits 0 without naming this server fails as no answer", async () => {
  // A bwn that doesn't know `--server-id` prints the plain status and exits 0.
  const w = await setup("reply", undefined, {}, { serverCheck: true });
  w.docker.serverCheckStdout = "Server: http://brownie:7000\nServer version: 1.0.0\n";
  await send(w);
  await until(() => expect(w.rt.live().status).toBe("errored"));
  expect(w.rt.live()).toMatchObject({ errorKind: "start", lastError: NO_SERVER });
  expect(w.docker.ops()).not.toContain("execStream");
});

test("a start that can't reach Brownie fails with that message", async () => {
  const w = await setup("reply", undefined, {}, { serverCheck: true });
  w.docker.serverCheckCode = 1;
  await send(w);
  await until(() => expect(w.rt.live().status).toBe("errored"));
  expect(w.rt.live()).toMatchObject({ errorKind: "start", lastError: NO_SERVER });
  expect(w.docker.ops()).not.toContain("execStream");
});

test("a start whose runner reaches this server runs the check before the harness", async () => {
  const w = await setup("reply", undefined, {}, { serverCheck: true });
  await idleAgent(w);
  expect(statusRuns(w)).toHaveLength(1);
  const calls = w.docker.calls;
  const check = calls.findIndex(
    (c) => c.op === "execRun" && (c.args[1] as { cmd: string[] }).cmd.includes("status"),
  );
  expect(check).toBeGreaterThan(-1);
  expect(check).toBeLessThan(calls.findIndex((c) => c.op === "execStream"));
});

/** Runs `then` right after the real `ensure` started the container, before the launch. */
function afterEnsure(w: World, then: () => void | Promise<void>) {
  const real = w.containers.ensure.bind(w.containers);
  vi.spyOn(w.containers, "ensure").mockImplementation(async (i) => {
    const r = await real(i);
    await then();
    return r;
  });
}
const opsAfterStart = (w: World) => {
  const ops = w.docker.ops();
  return ops.slice(ops.lastIndexOf("start"));
};

test("the closing latch between ensure and launch: the container is stopped and the slot released", async () => {
  const w = await setup();
  afterEnsure(w, () => w.runtimes.supervisor.close());
  await send(w);
  await until(() => expect(opsAfterStart(w)).toContain("stop"));
  await w.rt.settled();
  expect(w.docker.ops()).not.toContain("execStream");
  expect(container(w)).toMatchObject({ running: false });
  expect(w.runtimes.supervisor.running().count).toBe(0);
});

test("a credential pause between ensure and launch: the container is stopped and the wake re-queued", async () => {
  const w = await setup();
  afterEnsure(w, () =>
    // The credential the start runs on (agent.yaml's `credential: work`).
    w.runtimes.supervisor.pause("c1", new Date(Date.now() + 3_600_000), true),
  );
  await send(w);
  await until(() => expect(opsAfterStart(w)).toContain("stop"));
  await w.rt.settled();
  expect(w.docker.ops()).not.toContain("execStream");
  expect(container(w)).toMatchObject({ running: false });
  expect(w.runtimes.supervisor.running().count).toBe(0);
  expect(w.runtimes.supervisor.isQueued(w.agent.id)).toBe(true);
});

test("a container that can't be stopped before the launch: stop_failed, and the slot is kept", async () => {
  const w = await setup();
  afterEnsure(w, () => {
    w.docker.stopError = new Error("daemon error");
    w.runtimes.supervisor.close();
  });
  await send(w);
  await until(() => expect(w.rt.live().errorKind).toBe("stop_failed"));
  await w.rt.settled();
  expect(w.docker.ops()).not.toContain("execStream");
  expect(container(w)).toMatchObject({ running: true });
  expect(w.runtimes.supervisor.running().count).toBe(1);
});

test("ensure failing after the container started: errored start, container stopped, slot released", async () => {
  const w = await setup();
  afterEnsure(w, () => {
    throw new Error("label lookup failed");
  });
  await send(w);
  await until(() => expect(w.rt.live().status).toBe("errored"));
  await w.rt.settled();
  expect(w.rt.live()).toMatchObject({
    errorKind: "start",
    lastError: "Docker failed: label lookup failed",
  });
  expect(opsAfterStart(w)).toContain("stop");
  expect(container(w)).toMatchObject({ running: false });
  expect(w.docker.ops()).not.toContain("execStream");
  expect(w.runtimes.supervisor.running().count).toBe(0);
});

test("ensure failing and the stop failing too: the start failure is recorded, then stop_failed keeps the slot", async () => {
  const w = await setup();
  afterEnsure(w, () => {
    w.docker.stopError = new Error("daemon error");
    throw new Error("label lookup failed");
  });
  await send(w);
  await until(() => expect(w.rt.live().errorKind).toBe("stop_failed"));
  await w.rt.settled();
  expect(await events(w)).toContainEqual({
    type: "error",
    source: "spawn",
    message: "Docker failed: label lookup failed",
  });
  expect(container(w)).toMatchObject({ running: true });
  expect(w.runtimes.supervisor.running().count).toBe(1);
});

test("ensure failing while the DB can't record it: the container is stopped anyway", async () => {
  const w = await setup();
  const realAppend = store.append.bind(store);
  vi.spyOn(store, "append").mockImplementation((id, turn, event, tx) =>
    event.type === "error" ? Promise.reject(new Error("db down")) : realAppend(id, turn, event, tx),
  );
  afterEnsure(w, () => {
    throw new Error("label lookup failed");
  });
  await send(w);
  await until(() => expect(opsAfterStart(w)).toContain("stop"));
  await w.rt.settled();
  expect(container(w)).toMatchObject({ running: false });
  expect(w.runtimes.supervisor.running().count).toBe(0);
});

test("a failed stop before the launch keeps the slot even when stop_failed can't be written", async () => {
  const w = await setup();
  vi.spyOn(store, "setErrored").mockRejectedValue(new Error("db down"));
  afterEnsure(w, () => {
    w.docker.stopError = new Error("daemon error");
    w.runtimes.supervisor.close();
  });
  await send(w);
  await until(() => expect(w.rt.live().errorKind).toBe("stop_failed"));
  await w.rt.settled();
  expect(container(w)).toMatchObject({ running: true });
  expect(w.runtimes.supervisor.running().count).toBe(1);
});

/** Hibernate with a failing container stop: stop_failed with no process left. */
async function stopFailedWithoutProcess(w: World) {
  await idleAgent(w);
  w.docker.stopError = new Error("daemon error");
  expect(await w.rt.hibernate("warm_window")).toBe(true);
  await until(() => expect(w.rt.live().errorKind).toBe("stop_failed"));
}
const removes = (w: World) => w.docker.calls.filter((c) => c.op === "remove");

test("Restart of a stop_failed Docker agent: the stop fails again, so the container is removed and it starts", async () => {
  const w = await setup();
  await stopFailedWithoutProcess(w);
  const old = container(w)?.id;
  await w.rt.restartNow({ by: "@or", force: false, changes: [] });
  await until(() => expect(w.rt.live().status).toBe("idle"));
  w.docker.stopError = undefined;
  expect(removes(w).map((c) => c.args)).toEqual([[old, { force: true }]]);
  const evs = await events(w);
  expect(evs).toContainEqual({ type: "cleanup", container: "removed" });
  expect(evs.filter((e) => e.type === "process_started").at(-1)).toMatchObject({
    reason: "restart",
  });
  expect(container(w)?.id).not.toBe(old); // a fresh container
  expect(w.runtimes.supervisor.running().count).toBe(1);
});

test("Restart of a stop_failed Docker agent whose remove fails too: still stop_failed, slot kept, no start", async () => {
  const w = await setup();
  await stopFailedWithoutProcess(w);
  w.docker.removeError = new Error("daemon error");
  await w.rt.restartNow({ by: "@or", force: false, changes: [] });
  await w.rt.settled();
  expect(w.rt.live()).toMatchObject({ status: "errored", errorKind: "stop_failed" });
  expect(execs(w)).toHaveLength(1);
  expect(w.runtimes.supervisor.running().count).toBe(1);
});

test("Restart of a stop_failed Docker agent with its process left: the escalation fails again, so the container is removed", async () => {
  const w = await setup(LONG);
  await send(w);
  await until(() => expect(w.rt.live().turnOpen).toBe(true));
  w.docker.pidFile = "abc"; // terminate can't signal it
  w.docker.stopError = new Error("daemon error"); // and the container stop fails
  await w.rt.stop({ graceMs: 50, termWaitMs: 200 });
  await until(() => expect(w.rt.live().errorKind).toBe("stop_failed"));
  expect(w.docker.live(container(w)?.id ?? "")).toHaveLength(1); // Claude still runs
  await w.rt.restartNow({ by: "@or", force: false, changes: [] });
  await until(async () =>
    expect((await events(w)).filter((e) => e.type === "process_started").at(-1)).toMatchObject({
      reason: "restart",
    }),
  );
  w.docker.stopError = undefined;
  expect(removes(w).map((c) => c.args[1])).toEqual([{ force: true }]);
  expect(execs(w)).toHaveLength(2);
});

test("a missing image that can't be pulled fails the start with a plain message", async () => {
  const w = await setup();
  w.docker.images.clear();
  w.docker.pullError = new Error("manifest for brownie-base:dev not found: manifest unknown");
  const message = `Image \`${IMAGE}\` isn't available locally and couldn't be pulled.`;
  await send(w);
  await until(() => expect(w.rt.live().status).toBe("errored"));
  expect(w.rt.live()).toMatchObject({ errorKind: "start", lastError: message });
  expect(await events(w)).toContainEqual({ type: "error", source: "spawn", message });
  expect(w.docker.ops()).not.toContain("prepare");
  expect(w.runtimes.supervisor.running().count).toBe(0);
  // The in-memory status is set first and the row written after it, so the row is waited for too.
  await until(async () => {
    const [row] = await t.db.select().from(schema.agents).where(eq(schema.agents.id, w.agent.id));
    expect(row).toMatchObject({ status: "errored", errorKind: "start", lastError: message });
  });
});

test("Docker unreachable: start fails with the DOCKER_HOST message", async () => {
  const w = await setup();
  vi.stubEnv("DOCKER_HOST", "unix:///tmp/of-test-docker.sock");
  w.docker.down = Object.assign(new Error("connect ECONNREFUSED /tmp/of-test-docker.sock"), {
    code: "ECONNREFUSED",
    syscall: "connect",
  });
  const message =
    "Can't reach Docker at unix:///tmp/of-test-docker.sock: connect ECONNREFUSED /tmp/of-test-docker.sock.";
  // The prepare path (the image is known): stopIfRunning can't reach the daemon.
  await expect(w.prepareStart(w.agent, { agentToken: "tok" })).rejects.toMatchObject({
    name: "AgentStartError",
    message,
  });
  expect(w.prepare.prepare).not.toHaveBeenCalled();
  // A wake: the image check can't reach it either.
  await send(w);
  await until(() => expect(w.rt.live().status).toBe("errored"));
  expect(w.rt.live()).toMatchObject({ errorKind: "start", lastError: message });
});

test.each(["abc", "0", "-5", "12345678901"])(
  "a bad pid file (%s): no kill exec, the stop times out and escalates to the container stop",
  async (pidFile) => {
    const w = await setup(LONG);
    await send(w);
    await until(() => expect(w.rt.live().turnOpen).toBe(true));
    w.docker.pidFile = pidFile;
    await w.rt.stop({ graceMs: 50, termWaitMs: 200 });
    await until(async () => expect((await events(w)).map((e) => e.type)).toContain("exited"));
    // `exited` is appended mid-job and the slot is released further down that same job: let the job finish.
    await w.rt.settled();

    expect(execRuns(w)).toContainEqual(["/bin/cat", harnessPidFile(w.agent.ref)]);
    expect(execRuns(w).some((cmd) => cmd[0] === "/bin/kill")).toBe(false);
    const evs = await events(w);
    expect(evs).toContainEqual({ type: "stop_escalated", how: "container_stop" });
    expect(evs.filter((e) => e.type === "exited")).toHaveLength(1);
    expect(container(w)).toMatchObject({ running: false });
    expect(w.fakeLog().some((l) => l.kind === "exit")).toBe(false); // never SIGTERMed: killed with the container
    expect(w.runtimes.supervisor.running().count).toBe(0);
  },
);

test("a good pid file: terminate SIGTERMs Claude in the container, no escalation", async () => {
  const w = await setup(LONG);
  await send(w);
  await until(() => expect(w.rt.live().turnOpen).toBe(true));
  const pid = w.docker.live(container(w)?.id ?? "")[0]?.pid;
  await w.rt.stop({ graceMs: 50, termWaitMs: 5000 });
  expect(execRuns(w)).toContainEqual(["/bin/kill", "-TERM", "--", `-${pid}`]);
  expect(w.fakeLog()).toContainEqual({ kind: "exit", code: 143 });
  expect((await events(w)).map((e) => e.type)).not.toContain("stop_escalated");
  await until(() => expect(container(w)).toMatchObject({ running: false })); // the exit stops the container
});

test("agent.yaml's image is used as written, and a missing one is pulled", async () => {
  const w = await setup("reply", "playwright");
  await send(w);
  await until(() => expect(w.rt.live().status).toBe("idle"));
  expect(w.docker.ops()).toContain("pull");
  expect(w.rt.live().image).toEqual({ running: "playwright", next: "playwright" });
});

test("image.next follows an image change before the restart; image.running keeps the old one", async () => {
  const w = await setup();
  expect(w.rt.live().image).toEqual({ running: null, next: IMAGE });
  await idleAgent(w);
  w.runtimes.setNextImage(w.agent.id, "ghcr.io/acme/dev:2", THIS_MACHINE_DOCKER);
  expect(w.rt.live().image).toEqual({ running: IMAGE, next: "ghcr.io/acme/dev:2" });
  expect(await w.rt.hibernate("warm_window")).toBe(true);
  await until(() => expect(w.rt.live().status).toBe("hibernated"));
  expect(w.rt.live().image).toEqual({ running: null, next: "ghcr.io/acme/dev:2" });
});

/** A second agent whose process runs in `w`'s workspace and container (its owner is `w`'s agent, through the stub). */
async function secondProcess(w: World): Promise<{ id: string; rt: AgentRuntime }> {
  const id = `0123abcd-${seq}-b`;
  const handle = `dock-${seq}-b`;
  const { ref } = await seedTestPrincipal(t.db, "agent", handle, id);
  await t.db
    .insert(schema.agents)
    .values({ id, displayName: "Dock B", reportsTo: await testManagerUserId(t.db) });
  await w.configs.create(
    { id, ref },
    {
      "agent.yaml": "harness: claude\nrunner: this-machine-docker\ncredential: work\n",
      "persona.md": "# Dock B\n",
    },
  );
  owners.set(id, w.agent.id);
  ownerRefs.set(w.agent.id, w.ref);
  const rt = await w.runtimes.byRef(ref, SYSTEM);
  if (!rt) throw new Error("no runtime");
  return { id, rt };
}

test("a second process's start doesn't stop the running container", async () => {
  const w = await setup();
  await idleAgent(w);
  const running = container(w)?.id;
  const b = await secondProcess(w);
  w.docker.calls = [];

  await sendAs(store, b.rt, { fromUserId: "u1", fromHandle: "or", body: "hi", urgent: false });
  await until(() => expect(b.rt.live().status).toBe("idle"));

  const ops = w.docker.ops();
  expect(ops).not.toContain("stop");
  expect(ops).not.toContain("remove");
  expect(ops).not.toContain("create");
  expect(execs(w).map((c) => c.args[0])).toEqual([running]);
  expect(container(w)).toMatchObject({ id: running, running: true });
  expect(w.rt.live().status).toBe("idle");
});

test("a session's failed start or termination doesn't stop or remove the owner's running container", async () => {
  const w = await setup();
  await idleAgent(w);
  const running = container(w)?.id;
  const b = await secondProcess(w);
  afterEnsure(w, () => {
    throw new Error("label lookup failed");
  });
  w.docker.calls = [];

  // The second process's start fails after its ensure: the container another process runs in is left running. (The
  // delivery may wake it inline and report the start failure.)
  await sendAs(store, b.rt, {
    fromUserId: "u1",
    fromHandle: "or",
    body: "hi",
    urgent: false,
  }).catch(() => undefined);
  await until(() => expect(b.rt.live().status).toBe("errored"));
  await b.rt.settled();
  expect(w.docker.ops()).not.toContain("stop");
  expect(container(w)).toMatchObject({ id: running, running: true });

  // Its termination neither stops nor removes it.
  b.rt.markTerminated({ committed: true });
  await b.rt.terminateStop("@or");
  await b.rt.settled();
  expect(w.docker.ops()).not.toContain("stop");
  expect(w.docker.ops()).not.toContain("remove");
  expect(container(w)).toMatchObject({ id: running, running: true });
  expect(w.rt.live().status).toBe("idle");

  // Both are released: the owner's own hibernate, now the last process, stops the container as before.
  expect(await w.rt.hibernate("warm_window")).toBe(true);
  await until(() => expect(container(w)).toMatchObject({ running: false }));
});

test("a clean exit while a sibling is live kills the exited process's group; the sibling's group and the container stay", async () => {
  const w = await setup();
  await idleAgent(w);
  const cid = container(w)?.id ?? "";
  const [own] = w.docker.live(cid);
  const b = await secondProcess(w);
  await sendAs(store, b.rt, { fromUserId: "u1", fromHandle: "or", body: "hi", urgent: false });
  await until(() => expect(b.rt.live().status).toBe("idle"));
  const sibling = w.docker.live(cid).find((p) => p !== own);
  // A background shell in each harness's group.
  const shell = spawn("sleep", ["60"]);
  const siblingShell = spawn("sleep", ["60"]);
  extra.push(shell, siblingShell);
  w.docker.track(cid, shell, own?.pid);
  w.docker.track(cid, siblingShell, sibling?.pid);
  // Both starts were verified (their pid files were read after the exec) before the hibernate.
  await until(() => expect(execRuns(w)).toContainEqual(["/bin/cat", `/proc/${sibling?.pid}/comm`]));

  // Hibernate closes stdin: the harness exits by itself, and nothing else signals its group.
  expect(await w.rt.hibernate("warm_window")).toBe(true);
  await until(() => expect(w.rt.live().status).toBe("hibernated"));
  await until(() => expect(shell.signalCode).toBe("SIGKILL"));
  expect(execRuns(w)).toContainEqual(["/bin/kill", "-KILL", "--", `-${own?.pid}`]);
  expect(siblingShell.exitCode).toBeNull();
  expect(siblingShell.signalCode).toBeNull();
  expect(sibling && w.docker.live(cid).includes(sibling)).toBe(true);
  expect(container(w)).toMatchObject({ id: cid, running: true });
  expect(b.rt.live().status).toBe("idle");
});

test("an unverified start that exits while a sibling runs releases its count and settles", async () => {
  const w = await setup();
  await idleAgent(w);
  const cid = container(w)?.id ?? "";
  const [own] = w.docker.live(cid);
  await until(() => expect(execRuns(w)).toContainEqual(["/bin/cat", `/proc/${own?.pid}/comm`]));
  // From here every pid file read is garbage: the second process's start is never verified (no group recorded).
  w.docker.pidFile = "not a pid";
  const b = await secondProcess(w);
  await sendAs(store, b.rt, { fromUserId: "u1", fromHandle: "or", body: "hi", urgent: false });
  await until(() => expect(b.rt.live().status).toBe("idle"));

  // Its harness exits by itself (hibernate closes stdin) while the owner's process still runs.
  expect(await b.rt.hibernate("warm_window")).toBe(true);
  await until(() => expect(b.rt.live().status).toBe("hibernated"));
  await b.rt.settled();
  expect(execRuns(w).some((cmd) => cmd[0] === "/bin/kill")).toBe(false); // nothing to kill
  expect(w.docker.ops()).not.toContain("stop");
  expect(container(w)).toMatchObject({ id: cid, running: true });
  expect(own && w.docker.live(cid).includes(own)).toBe(true);
  expect(w.rt.live().status).toBe("idle");

  // Its count went: the owner's hibernate, now the last process, stops the container.
  expect(await w.rt.hibernate("warm_window")).toBe(true);
  await until(() => expect(container(w)).toMatchObject({ running: false }));
});

test("an unverified start stopped while a sibling runs: stop_failed, its count held until the process exits, then released", async () => {
  // LONG keeps each process alive past its stdin EOF, so the stop's grace doesn't end it.
  const w = await setup(LONG);
  await send(w);
  await until(() => expect(w.rt.live().turnOpen).toBe(true));
  const cid = container(w)?.id ?? "";
  const [own] = w.docker.live(cid);
  await until(() => expect(execRuns(w)).toContainEqual(["/bin/cat", `/proc/${own?.pid}/comm`]));
  // From here every pid file read is garbage: the second process's start is never verified, and nothing can signal it.
  w.docker.pidFile = "not a pid";
  const b = await secondProcess(w);
  await sendAs(store, b.rt, { fromUserId: "u1", fromHandle: "or", body: "hi", urgent: false });
  await until(() => expect(b.rt.live().turnOpen).toBe(true));
  const sibling = w.docker.live(cid).find((p) => p !== own);
  if (!sibling) throw new Error("no second process");
  expect(w.hosts.live(w.agent.id)).toEqual(new Set([w.agent.id, b.id]));
  expect(w.runtimes.supervisor.running().count).toBe(2);

  // The stop: SIGTERM and the escalation can't name its group, and the owner's process keeps the container up.
  await b.rt.stop({ graceMs: 50, termWaitMs: 200 });
  await until(() => expect(b.rt.live().errorKind).toBe("stop_failed"));
  expect(execRuns(w)).not.toContainEqual(["/bin/cat", `/proc/${sibling.pid}/comm`]); // never verified
  expect(execRuns(w).some((cmd) => cmd[0] === "/bin/kill")).toBe(false);
  expect(w.docker.ops()).not.toContain("stop");
  expect(container(w)).toMatchObject({ id: cid, running: true });
  // Its process still runs, so its count and slot are held: the container isn't the owner's alone.
  expect(w.docker.live(cid)).toContain(sibling);
  expect(w.hosts.live(w.agent.id)).toEqual(new Set([w.agent.id, b.id]));
  expect(w.runtimes.supervisor.running().count).toBe(2);

  // The process exits (here: killed from outside): its count and slot go, and the agent stays stop_failed.
  sibling.kill("SIGKILL");
  await until(() => expect(w.hosts.live(w.agent.id)).toEqual(new Set([w.agent.id])));
  await b.rt.settled();
  expect(w.runtimes.supervisor.running().count).toBe(1);
  expect(b.rt.live()).toMatchObject({ status: "errored", errorKind: "stop_failed" });
  // The owner's process and its container are untouched.
  expect(w.docker.live(cid)).toEqual([own]);
  expect(container(w)).toMatchObject({ id: cid, running: true });
  expect(w.rt.live().turnOpen).toBe(true);
  // The stop waits out the real TERMINATE_BOUND_MS (5 s) on the unverified group, among real processes that fake timers
  // would stall: a longer bound for this test alone.
}, 20_000);

/** The agent's workload network, by the name its container runs on. */
const networkOf = (w: World) => container(w)?.opts.HostConfig?.NetworkMode ?? "";

test("hibernating an agent's only process stops the container and frees its /28; its wake allocates one again", async () => {
  const w = await setup();
  await idleAgent(w);
  const cid = container(w)?.id;
  const network = networkOf(w);
  expect(w.subnets.held.get(w.agent.id)).toBe("10.213.0.0/28");
  expect(w.docker.networks.get(network)?.subnet).toBe("10.213.0.0/28");

  expect(await w.rt.hibernate("warm_window")).toBe(true);
  await until(() => expect(w.rt.live().status).toBe("hibernated"));
  await w.rt.settled();
  expect(container(w)).toMatchObject({ id: cid, running: false, networks: {} });
  expect(w.docker.networks.has(network)).toBe(false);
  expect(w.subnets.held.has(w.agent.id)).toBe(false);

  // The wake: a /28 again, the same container connected to the network made again under the same name.
  await idleAgent(w);
  expect(container(w)).toMatchObject({ id: cid, running: true });
  expect(Object.keys(container(w)?.networks ?? {})).toEqual([network]);
  expect(w.subnets.held.get(w.agent.id)).toBe("10.213.0.0/28");
  expect(w.docker.networks.get(network)?.subnet).toBe("10.213.0.0/28");
});

test("with two processes on one container, the first hibernate keeps the /28 and the last frees it", async () => {
  const w = await setup();
  await idleAgent(w);
  const b = await secondProcess(w);
  await sendAs(store, b.rt, { fromUserId: "u1", fromHandle: "or", body: "hi", urgent: false });
  await until(() => expect(b.rt.live().status).toBe("idle"));
  const network = networkOf(w);

  expect(await b.rt.hibernate("warm_window")).toBe(true);
  await until(() => expect(b.rt.live().status).toBe("hibernated"));
  await b.rt.settled();
  expect(container(w)?.running).toBe(true);
  expect(w.docker.networks.has(network)).toBe(true);
  expect(w.subnets.held.get(w.agent.id)).toBe("10.213.0.0/28");

  expect(await w.rt.hibernate("warm_window")).toBe(true);
  await until(() => expect(w.rt.live().status).toBe("hibernated"));
  await w.rt.settled();
  expect(container(w)?.running).toBe(false);
  expect(w.docker.networks.has(network)).toBe(false);
  expect(w.subnets.held.has(w.agent.id)).toBe(false);
});
