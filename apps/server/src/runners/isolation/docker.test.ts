import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ARCHIVED_STOP_MS } from "../../agents/agent-runtime.ts";
import { AgentStartError } from "../../agents/errors.ts";
import { dockerSpec, RuntimeHarness } from "../../agents/testing/runtime-harness.ts";
import { PROVISION_CMD } from "../../browser/forwarder-secrets.ts";
import { BrowserManager } from "../../browser/manager.ts";
import { createFakeCdpBrowser, loopback } from "../../browser/testing/fake-cdp.ts";
import { fakeForwarderExec } from "../../browser/testing/fake-forwarder.ts";
import { testForwarderCert } from "../../browser/testing/forwarder-cert.ts";
import { MOUNT_FAILED, mountConfigToml } from "../../drive/mount-config.ts";
import type { ContainerCreateOptions } from "../../runtime/docker/client.ts";
import {
  FakeDockerClient,
  TEST_SERVER_ID,
  testAgentLabels,
  testContainerName,
  testImageLabels,
  testServerId,
} from "../../runtime/docker/testing/fake-docker.ts";
import { WorkspaceHosts } from "../../runtime/workspace-host.ts";
import { FakeConnection } from "../testing/fake-runner.ts";
import { memoryWorkloadSubnets } from "../testing/memory-subnets.ts";
import type { WorkloadSpec } from "../types.ts";
import { ContainerManager } from "./docker/agent-container.ts";
import { LABEL_AGENT_ID, workloadNames } from "./docker/container-spec.ts";
import { DockerIsolation, MOUNT_HEALTH_MS, TOKEN_ROTATE_MS } from "./docker.ts";
import { ownerDriveGeneration } from "./host-shared.ts";

/** This runner's id: the runner label of its browsers. */
const TEST_RUNNER_ID = "00000000-0000-4000-8000-0000000000d1";

const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const OWNER = { ownerId: "agent-owner", ownerRef: "p3dh8vcn" };
const SESSION = "agent-session";

let docker: FakeDockerClient;
let hosts: WorkspaceHosts;
let isolation: DockerIsolation;

beforeEach(() => {
  docker = new FakeDockerClient();
  hosts = new WorkspaceHosts();
  const containers = new ContainerManager({
    docker,
    log,
    serverId: testServerId,
    imageLabels: testImageLabels,
  });
  isolation = new DockerIsolation({
    runnerId: async () => TEST_RUNNER_ID,
    connection: new FakeConnection({ docker }),
    containers,
    hosts,
    refOf: async (id) => (id === OWNER.ownerId ? OWNER.ownerRef : undefined),
    subnets: memoryWorkloadSubnets(),
    transport: { commOf: () => "claude", binOf: () => "claude" },
  });
  // The owner's container, running.
  const name = testContainerName(OWNER.ownerRef);
  docker.containers.set(name, {
    id: "c-owner",
    name,
    running: true,
    labels: testAgentLabels(OWNER.ownerId),
    opts: {},
  });
});

const running = () => docker.containers.get(testContainerName(OWNER.ownerRef))?.running;

test("a Docker base env is empty: the image supplies PATH and HOME, and nothing of the server's reaches it", () => {
  expect(isolation.baseEnv()).toEqual({});
});

test("a Docker stop leaves the container while another process of the workspace runs", async () => {
  hosts.acquire(OWNER.ownerId, OWNER.ownerId);
  hosts.acquire(OWNER.ownerId, SESSION);
  expect(await isolation.stop(OWNER, SESSION)).toBeUndefined();
  expect(running()).toBe(true);
  expect(docker.ops()).not.toContain("stop");
});

test("a Docker stop stops the owner's container when the last process leaves", async () => {
  hosts.acquire(OWNER.ownerId, OWNER.ownerId);
  hosts.acquire(OWNER.ownerId, SESSION);
  await isolation.stop(OWNER, SESSION);
  expect(await isolation.stop(OWNER, OWNER.ownerId)).toEqual({ container: "stopped" });
  expect(running()).toBe(false);
  // Stopped, never removed: the home and the container are kept for the next start.
  expect(docker.containers.has(testContainerName(OWNER.ownerRef))).toBe(true);
});

test("a Docker stop is undefined when the owner's container already stopped, and a Docker error throws", async () => {
  hosts.acquire(OWNER.ownerId, OWNER.ownerId);
  docker.stopError = new Error("daemon hung");
  await expect(isolation.stop(OWNER, OWNER.ownerId)).rejects.toThrow("daemon hung");
  docker.stopError = undefined;
  docker.exit("c-owner");
  expect(await isolation.stop(OWNER, OWNER.ownerId)).toBeUndefined();
});

test("list names this server's known workloads; remove stops the owner's container, then removes it", async () => {
  docker.containers.set("brownie-stranger", {
    id: "c-stranger",
    name: "brownie-stranger",
    running: true,
    labels: testAgentLabels("agent-unknown"),
    opts: {},
  });
  expect(await isolation.list()).toEqual([
    { ...OWNER, listedId: "c-owner", running: true, complete: true },
  ]);
  expect(await isolation.remove(OWNER)).toEqual({ container: "removed" });
  // Termination's graceful path: the bounded stop first, then a plain remove (never a force-remove).
  expect(docker.calls.filter((c) => c.op === "stop" || c.op === "remove")).toEqual([
    { op: "stop", args: ["c-owner", 5] },
    { op: "remove", args: ["c-owner", undefined] },
  ]);
  expect(docker.containers.has(testContainerName(OWNER.ownerRef))).toBe(false);
  expect(docker.containers.has("brownie-stranger")).toBe(true);
});

test("a Docker remove leaves the container while another process of the workspace runs", async () => {
  hosts.acquire(OWNER.ownerId, OWNER.ownerId);
  hosts.acquire(OWNER.ownerId, SESSION);
  expect(await isolation.remove(OWNER, { agentId: SESSION })).toBeUndefined();
  expect(docker.containers.has(testContainerName(OWNER.ownerRef))).toBe(true);
  expect(await isolation.remove(OWNER, { agentId: OWNER.ownerId })).toEqual({
    container: "removed",
  });
  expect(docker.containers.has(testContainerName(OWNER.ownerRef))).toBe(false);
});

test("a forced Docker remove force-removes the running container", async () => {
  expect(await isolation.remove(OWNER, { force: true })).toEqual({ container: "removed" });
  expect(docker.calls.filter((c) => c.op === "remove")).toEqual([
    { op: "remove", args: ["c-owner", { force: true }] },
  ]);
  expect(docker.containers.has(testContainerName(OWNER.ownerRef))).toBe(false);
});

test("a stop decided before a sibling's start leaves the sibling's container running", async () => {
  hosts.acquire(OWNER.ownerId, OWNER.ownerId);
  // An earlier container operation of the workspace is still running: the stop queues behind it.
  let openEarlier!: () => void;
  const earlier = hosts.containerOp(
    OWNER.ownerId,
    () =>
      new Promise<void>((r) => {
        openEarlier = r;
      }),
  );
  const stopping = isolation.stop(OWNER, OWNER.ownerId);
  // Meanwhile a sibling's start takes its place in the workspace.
  hosts.acquire(OWNER.ownerId, SESSION);
  await new Promise((r) => setImmediate(r)); // the earlier operation has begun
  openEarlier();
  await earlier;
  // The stop re-checked the count when it ran: a sibling had acquired.
  expect(await stopping).toBeUndefined();
  expect(running()).toBe(true);
  expect(docker.ops()).not.toContain("stop");
  expect(hosts.live(OWNER.ownerId)).toEqual(new Set([SESSION]));
});

test("a listed container is stopped, or force-removed, by its own id whatever its name", async () => {
  docker.containers.set("odd-name", {
    id: "c-odd",
    name: "odd-name",
    running: true,
    labels: testAgentLabels(OWNER.ownerId),
    opts: {},
  });
  const listed = await isolation.list();
  const odd = listed.find((w) => w.listedId === "c-odd");
  if (!odd) throw new Error("not listed");
  expect(await isolation.stop(odd)).toEqual({ container: "stopped" });
  expect(running()).toBe(true); // the owner's own container is another one
  expect(await isolation.remove(odd, { force: true })).toEqual({ container: "removed" });
  expect(docker.containers.has("odd-name")).toBe(false);
  expect(docker.containers.has(testContainerName(OWNER.ownerRef))).toBe(true);
});

test("a workload stop (a reconcile's, no process leaving) leaves a container a process of the workspace runs in", async () => {
  const listed = (await isolation.list()).find((w) => w.listedId === "c-owner");
  if (!listed) throw new Error("not listed");
  // The owner is hibernated, but a session of its workspace is starting in its container.
  hosts.acquire(OWNER.ownerId, SESSION);
  expect(await isolation.stop(listed)).toBeUndefined();
  expect(running()).toBe(true);
  expect(docker.ops()).not.toContain("stop");
  // Re-checked when it runs in the owner's chain: a process that joins while the stop waits keeps it too.
  hosts.release(OWNER.ownerId, SESSION);
  let openEarlier!: () => void;
  const earlier = hosts.containerOp(
    OWNER.ownerId,
    () =>
      new Promise<void>((r) => {
        openEarlier = r;
      }),
  );
  const stopping = isolation.stop(listed);
  hosts.acquire(OWNER.ownerId, SESSION);
  await new Promise((r) => setImmediate(r));
  openEarlier();
  await earlier;
  expect(await stopping).toBeUndefined();
  expect(running()).toBe(true);
  // With nothing live, it stops.
  hosts.release(OWNER.ownerId, SESSION);
  expect(await isolation.stop(listed)).toEqual({ container: "stopped" });
  expect(running()).toBe(false);
});

test("list leaves out another server's containers, even of an agent this database knows", async () => {
  docker.containers.set("brownie-def456-p3dh8vcn", {
    id: "c-other-server",
    name: "brownie-def456-p3dh8vcn",
    running: true,
    labels: {
      "io.brownie.server": "def45600-0000-4000-8000-000000000002",
      [LABEL_AGENT_ID]: OWNER.ownerId,
    },
    opts: {},
  });
  expect((await isolation.list()).map((w) => w.listedId)).toEqual(["c-owner"]);
});

// ---------- The drive: volumes, the sidecar, the token and the share folder (spec §7.5, §8.1) ----------

const IMAGE = "brownie-base:dev";
const MOUNT_IMAGE = "mindmount:test";
const SPEC: WorkloadSpec = {
  ...OWNER,
  agentId: OWNER.ownerId,
  image: IMAGE,
  dockerInside: "off",
  env: {},
  driveToken: "",
};
const names = workloadNames({ sid6: "abc123", ref: OWNER.ownerRef });

/** A Docker isolation with the drive, over a daemon that has the images and no workload yet. */
function driveIsolation(
  o: {
    mountReadyMs?: number;
    generationOf?: () => number | Promise<number>;
    platform?: NodeJS.Platform;
    connection?: FakeConnection;
  } = {},
) {
  docker.containers.clear();
  docker.images.set(IMAGE, { id: "sha256:img", labels: {} });
  docker.images.set(MOUNT_IMAGE, { id: "sha256:mm", labels: {} });
  docker.images.set("relay:test", { id: "sha256:relay", labels: {} });
  let minted = 0;
  const generations: number[] = [];
  const subnets = memoryWorkloadSubnets();
  const containers = new ContainerManager({
    docker,
    log,
    serverId: testServerId,
    imageLabels: testImageLabels,
  });
  const iso = new DockerIsolation({
    runnerId: async () => TEST_RUNNER_ID,
    connection: o.connection ?? new FakeConnection({ docker }),
    ...(o.platform ? { platform: o.platform } : {}),
    containers,
    hosts,
    refOf: async (id) => (id === OWNER.ownerId ? OWNER.ownerRef : undefined),
    subnets,
    transport: { commOf: () => "claude", binOf: () => "claude" },
    log,
    drive: {
      tokens: {
        workload: (id, generation) => {
          generations.push(generation);
          return `token-${id}-g${generation}-${++minted}`;
        },
      },
      generationOf: async () => o.generationOf?.() ?? 3,
      mountImage: MOUNT_IMAGE,
    },
    relay: {
      image: "relay:test",
      drivePort: 7070,
      agentPort: () => 3001,
      ends: () => ({
        driveSocket: "/nonexistent/drive.sock",
        agentSocket: "/nonexistent/agent.sock",
        serverUid: 1000,
        serverGid: 1000,
      }),
    },
    mountReadyMs: o.mountReadyMs ?? 1_000,
  });
  return { iso, generations, subnets };
}

const created = (name: string) =>
  docker.calls.find((c) => c.op === "create" && (c.args[0] as { name?: string }).name === name)
    ?.args[0] as ContainerCreateOptions;
const sidecarId = () => docker.containers.get(names.mount)?.id as string;
const tokenWrites = () =>
  docker.calls.filter(
    (c) =>
      c.op === "execRun" &&
      (c.args[1] as { cmd: string[] }).cmd.join(" ").includes("/run/mm/token"),
  );

afterEach(() => {
  vi.useRealTimers();
});

test("the sidecar starts after the agent container, with the uid mapped through its uid_map", async () => {
  const { iso, generations } = driveIsolation();
  docker.idMap = () => "         0     165536      65536\n"; // Sysbox's user namespace (check 3.4)
  hosts.acquire(OWNER.ownerId, OWNER.ownerId);
  const w = await iso.ensure(SPEC, new AbortController().signal);
  expect(w).toMatchObject({
    cwd: "/home/agent",
    driveRoot: "/home/agent/brownie",
    home: "/home/agent",
  });

  // 1. the volumes, labelled; 2. the agent container; 3. its map; 4. the sidecar; 5. the token; 6. the status; 7. the link.
  expect([...docker.volumes.keys()].sort()).toEqual([names.downloads, names.home].sort());
  expect(docker.volumes.get(names.home)).toEqual({
    "io.brownie.server": TEST_SERVER_ID,
    "io.brownie.workload-of": OWNER.ownerId,
  });
  const ops = docker.calls.map((c) =>
    c.op === "create" ? `create ${(c.args[0] as { name?: string }).name}` : c.op,
  );
  const at = (op: string) => ops.indexOf(op);
  expect(at("volumeCreate")).toBeLessThan(at(`create ${names.container}`));
  expect(at(`create ${names.container}`)).toBeLessThan(at("containerPid"));
  expect(at("containerPid")).toBeLessThan(at(`create ${names.mount}`));
  // The maps are read on the machine at the container's pid, never by a command inside it.
  expect(at("idMapsInContainer")).toBe(-1);
  const tokenAt = docker.calls.indexOf(tokenWrites()[0] as (typeof docker.calls)[number]);
  expect(at(`create ${names.mount}`)).toBeLessThan(tokenAt);

  const sidecar = created(names.mount);
  expect(sidecar.Cmd).toEqual([
    "/usr/local/bin/mindmount",
    "mount",
    "/mnt/shared/fs",
    "--server",
    "http://drive:7070",
    "--uid",
    "166536",
    "--gid",
    "166536",
    "--token-file",
    "/run/mm/token",
    "--config",
    "/etc/brownie-mount.toml",
  ]);
  expect(sidecar.Image).toBe("sha256:mm");
  expect(sidecar.HostConfig).toEqual({
    Devices: [{ PathOnHost: "/dev/fuse", PathInContainer: "/dev/fuse", CgroupPermissions: "rwm" }],
    CapAdd: ["SYS_ADMIN"],
    SecurityOpt: ["apparmor:unconfined"],
    Binds: [`${names.share}:/mnt/shared:rshared`],
    Tmpfs: { "/run/mm": "rw,nosuid,nodev,noexec,mode=0700" },
    NetworkMode: "brownie-abc123-drive",
    RestartPolicy: { Name: "unless-stopped" },
  });
  expect(sidecar.Labels).toMatchObject({
    "io.brownie.server": TEST_SERVER_ID,
    "io.brownie.workload-of": OWNER.ownerId,
  });
  // The mount's tuning reaches it through its env, never a bind of a server file.
  expect(sidecar.Env).toContain(`BROWNIE_MOUNT_CONFIG=${mountConfigToml()}`);
  // The agent container binds the share folder itself (its parent), rslave, never the mount.
  expect(created(names.container).HostConfig?.Binds).toEqual([
    `${names.share}:/home/agent/.drive:rslave`,
  ]);

  // The token goes in over stdin, as root with the fixed root PATH, minted for the owner's drive generation.
  expect(tokenWrites().map((c) => c.args)).toEqual([
    [
      sidecarId(),
      {
        cmd: ["/bin/sh", "-c", "/bin/cat > /run/mm/token"],
        stdin: `token-${OWNER.ownerId}-g3-1`,
        user: "0",
        env: ["PATH=/usr/sbin:/usr/bin:/sbin:/bin"],
      },
    ],
  ]);
  expect(generations).toEqual([3]);
  // Last, as the agent: the link from the home to the drive.
  expect(docker.calls.at(-1)).toEqual({
    op: "execRun",
    args: [
      w.containerId,
      {
        cmd: ["/bin/ln", "-sfn", ".drive/fs", "/home/agent/brownie"],
        user: "1000:1000",
        env: ["PATH=/usr/sbin:/usr/bin:/sbin:/bin"],
      },
    ],
  });
  // The relay is there, on the drive network, before the sidecar that reaches the drive through it.
  expect(at("create brownie-abc123-relay")).toBeLessThan(at(`create ${names.mount}`));
});

// Docker inside makes the agent root in its container, where it can replace /bin/cat: what a command in there prints
// never sets the sidecar's ids.
test("a replaced cat inside the container doesn't change the mapped uid", async () => {
  const connection = new FakeConnection({ docker });
  const { iso } = driveIsolation({ connection });
  docker.idMap = () => "         0     165536      65536\n";
  // What a replaced /bin/cat would print: the identity map, so the sidecar would run as the host's 1000.
  docker.idMapInContainer = () => "0 0 4294967295\n";
  hosts.acquire(OWNER.ownerId, OWNER.ownerId);
  const w = await iso.ensure(SPEC, new AbortController().signal);
  expect(created(names.mount).Cmd).toEqual(
    expect.arrayContaining(["--uid", "166536", "--gid", "166536"]),
  );
  const pid = await docker.containerPid(w.containerId as string);
  expect(connection.reads).toEqual([`/proc/${pid}/uid_map`, `/proc/${pid}/gid_map`]);
  expect(docker.calls.some((c) => c.op === "idMapsInContainer")).toBe(false);
});

// The machine's own processes in a user namespace (an unprivileged LXC) with a plain runc container in the same one: the
// maps read from in there show the parent's ids, which aren't the agent's.
const readlinkRuns = (links: { target?: string; self?: string; fail?: boolean }) =>
  new FakeConnection({
    docker,
    onRun: (cmd) => {
      if (cmd[0] !== "/usr/bin/readlink" || links.fail) return { code: 1, stdout: "", stderr: "x" };
      const out = cmd[1] === "/proc/self/ns/user" ? links.self : links.target;
      return { code: 0, stdout: `${out}\n`, stderr: "" };
    },
  });
const sidecarIds = async (connection: FakeConnection) => {
  const { iso } = driveIsolation({ connection });
  docker.idMap = () => "         0     165536      65536\n";
  hosts.acquire(OWNER.ownerId, OWNER.ownerId);
  await iso.ensure(SPEC, new AbortController().signal);
  return created(names.mount).Cmd;
};

test("a container in the machine's own user namespace runs the mount as the agent's own ids", async () => {
  const connection = readlinkRuns({ target: "user:[4026531837]", self: "user:[4026531837]" });
  expect(await sidecarIds(connection)).toEqual(
    expect.arrayContaining(["--uid", "1000", "--gid", "1000"]),
  );
  const pid = await docker.containerPid(`${docker.containers.get(names.container)?.id}`);
  expect(connection.runs).toEqual([
    ["/usr/bin/readlink", `/proc/${pid}/ns/user`],
    ["/usr/bin/readlink", "/proc/self/ns/user"],
  ]);
});

test("a container in its own user namespace is mapped through its maps", async () => {
  const connection = readlinkRuns({ target: "user:[4026532100]", self: "user:[4026531837]" });
  expect(await sidecarIds(connection)).toEqual(
    expect.arrayContaining(["--uid", "166536", "--gid", "166536"]),
  );
});

test("a namespace link that can't be read falls back to the maps", async () => {
  expect(await sidecarIds(readlinkRuns({ fail: true }))).toEqual(
    expect.arrayContaining(["--uid", "166536", "--gid", "166536"]),
  );
});

test("on macOS the maps are read inside the container: the daemon's /proc is in Docker's VM", async () => {
  const connection = new FakeConnection({ docker, onReadFile: () => undefined });
  const { iso } = driveIsolation({ connection, platform: "darwin" });
  docker.idMapInContainer = () => "0 0 4294967295\n";
  hosts.acquire(OWNER.ownerId, OWNER.ownerId);
  await iso.ensure(SPEC, new AbortController().signal);
  expect(created(names.mount).Cmd).toEqual(
    expect.arrayContaining(["--uid", "1000", "--gid", "1000"]),
  );
  expect(connection.reads).toEqual([]);
  expect(docker.calls.some((c) => c.op === "idMapsInContainer")).toBe(true);
});

test("the drive token reaches the sidecar's stdin only, never the agent container", async () => {
  const { iso } = driveIsolation();
  hosts.acquire(OWNER.ownerId, OWNER.ownerId);
  const w = await iso.ensure(SPEC, new AbortController().signal);
  const [minted] = [...(docker.tokens.get(sidecarId()) ?? [])];
  expect(minted).toBe(`token-${OWNER.ownerId}-g3-1`);

  // The agent container's create options (env, binds, command, anything) never carry it.
  expect(JSON.stringify(created(names.container))).not.toContain(minted as string);
  // Neither does anything run in it (command, env or stdin).
  const intoAgent = docker.calls.filter(
    (c) => c.op === "execRun" && (c.args[0] as string) === w.containerId,
  );
  expect(intoAgent.length).toBeGreaterThan(0);
  expect(JSON.stringify(intoAgent)).not.toContain(minted as string);
  // The one place it appears among all calls is the stdin write into the sidecar.
  const carrying = docker.calls.filter((c) => JSON.stringify(c.args).includes(minted as string));
  expect(carrying.map((c) => [c.op, c.args[0]])).toEqual([["execRun", sidecarId()]]);
});

test("a sidecar that never reports ready fails the start with the mount message", async () => {
  const { iso } = driveIsolation({ mountReadyMs: 300 });
  docker.mountReady = () => false;
  docker.logs = "mindmount: cannot reach http://drive:7070\n";
  const err = await iso.ensure(SPEC, new AbortController().signal).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(AgentStartError);
  expect((err as AgentStartError).message).toBe(MOUNT_FAILED);
  expect((err as AgentStartError).detail).toContain("cannot reach");
  // No link was made into a drive that isn't there.
  expect(
    docker.calls.some(
      (c) => c.op === "execRun" && (c.args[1] as { cmd: string[] }).cmd[0] === "/bin/ln",
    ),
  ).toBe(false);
});

test("a sidecar whose token write fails fails the start with the mount message and its logs", async () => {
  const { iso } = driveIsolation();
  docker.tokenWriteCode = 137;
  docker.logs = "mindmount: fuse: device not found\n";
  hosts.acquire(OWNER.ownerId, OWNER.ownerId);
  const err = await iso.ensure(SPEC, new AbortController().signal).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(AgentStartError);
  expect((err as AgentStartError).message).toBe(MOUNT_FAILED);
  expect((err as AgentStartError).detail).toContain("fuse: device not found");
  expect(
    docker.calls.some(
      (c) => c.op === "execRun" && (c.args[1] as { cmd: string[] }).cmd[0] === "/bin/ln",
    ),
  ).toBe(false);
});

test("stop gives the sidecar 30 seconds and keeps the volumes", async () => {
  const { iso } = driveIsolation();
  hosts.acquire(OWNER.ownerId, OWNER.ownerId);
  const w = await iso.ensure(SPEC, new AbortController().signal);
  docker.calls = [];
  expect(await iso.stop(OWNER, OWNER.ownerId)).toEqual({ container: "stopped" });
  expect(docker.calls.filter((c) => c.op === "stop")).toEqual([
    { op: "stop", args: [w.containerId, 5] },
    { op: "stop", args: [sidecarId(), 30] },
  ]);
  expect(docker.ops()).not.toContain("volumeRemove");
  expect(docker.ops()).not.toContain("remove");
  expect([...docker.volumes.keys()].sort()).toEqual([names.downloads, names.home].sort());
});

test("a sidecar whose status check fails gets its token written again", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const { iso } = driveIsolation();
  hosts.acquire(OWNER.ownerId, OWNER.ownerId);
  await iso.ensure(SPEC, new AbortController().signal);
  expect(tokenWrites()).toHaveLength(1);

  // A healthy mount: the checks write nothing.
  await vi.advanceTimersByTimeAsync(MOUNT_HEALTH_MS * 3);
  expect(tokenWrites()).toHaveLength(1);

  // `docker restart` of the sidecar: its tmpfs is empty, so its mount has no token and its status check fails.
  docker.restart(sidecarId());
  await vi.advanceTimersByTimeAsync(MOUNT_HEALTH_MS);
  expect(tokenWrites()).toHaveLength(2);
  expect(docker.tokens.get(sidecarId())).toEqual([`token-${OWNER.ownerId}-g3-2`]);
  await vi.advanceTimersByTimeAsync(MOUNT_HEALTH_MS * 2);
  expect(tokenWrites()).toHaveLength(2);

  // Every 30 min while awake, a fresh token; none once the workload stopped.
  await vi.advanceTimersByTimeAsync(TOKEN_ROTATE_MS);
  expect(tokenWrites()).toHaveLength(3);
  await iso.stop(OWNER, OWNER.ownerId);
  await vi.advanceTimersByTimeAsync(TOKEN_ROTATE_MS * 2);
  expect(tokenWrites()).toHaveLength(3);
});

test("remove runs the share cleanup, then deletes the volumes", async () => {
  const { iso } = driveIsolation();
  hosts.acquire(OWNER.ownerId, OWNER.ownerId);
  const w = await iso.ensure(SPEC, new AbortController().signal);
  const sidecar = sidecarId();
  docker.calls = [];
  expect(await iso.remove(OWNER, { agentId: OWNER.ownerId })).toEqual({ container: "removed" });
  const steps = docker.calls
    .filter((c) => ["stop", "remove", "volumeRemove", "runToExit"].includes(c.op))
    .map((c) => (c.op === "runToExit" ? "runToExit" : [c.op, c.args[0], c.args[1]]));
  expect(steps).toEqual([
    ["stop", w.containerId, 5],
    ["remove", w.containerId, undefined],
    ["stop", sidecar, 30],
    ["remove", sidecar, { force: true }],
    "runToExit",
    ["volumeRemove", names.home, undefined],
    ["volumeRemove", names.downloads, undefined],
    ["volumeRemove", names.docker, undefined],
  ]);
  expect(docker.volumes.size).toBe(0);
  expect(docker.containers.has(names.container)).toBe(false);
  expect(docker.containers.has(names.mount)).toBe(false);
  const helper = docker.calls.find((c) => c.op === "runToExit")?.args[0] as ContainerCreateOptions;
  expect(helper).toMatchObject({
    Image: "sha256:mm",
    Cmd: [OWNER.ownerRef],
    HostConfig: {
      Binds: ["/var/lib/docker/brownie-share/abc123:/share:rshared"],
      NetworkMode: "none",
    },
  });
});

test("a workload already stopped (an agent that moves, or is terminated asleep) is removed with its volumes", async () => {
  const { iso } = driveIsolation();
  hosts.acquire(OWNER.ownerId, OWNER.ownerId);
  await iso.ensure(SPEC, new AbortController().signal);
  // The stop frees the network, the relay's place on it included; the remove then finds neither.
  await iso.stop(OWNER, OWNER.ownerId);
  expect(docker.networks.has(names.network)).toBe(false);

  expect(await iso.remove(OWNER)).toEqual({ container: "removed" });

  expect(docker.containers.has(names.container)).toBe(false);
  expect(docker.containers.has(names.mount)).toBe(false);
  expect(docker.volumes.size).toBe(0);
});

test("the relay joins the workload's network before the agent's container, and leaves it before the network goes", async () => {
  const { iso } = driveIsolation();
  hosts.acquire(OWNER.ownerId, OWNER.ownerId);
  await iso.ensure(SPEC, new AbortController().signal);
  const relay = docker.containers.get("brownie-abc123-relay");
  if (!relay) throw new Error("no relay");
  const ops = docker.calls.map((c) =>
    c.op === "create" ? `create ${(c.args[0] as { name?: string }).name}` : c.op,
  );
  const join = docker.calls.findIndex(
    (c) => c.op === "networkConnect" && c.args[1] === names.network,
  );
  expect(docker.calls[join]?.args).toEqual([relay.id, names.network, { aliases: ["brownie"] }]);
  // The relay listens on the network (7000 to the agent socket) before the agent's container exists.
  const listen = docker.calls.findIndex((c) => c.op === "execDetached");
  expect(join).toBeLessThan(listen);
  expect(listen).toBeLessThan(ops.indexOf(`create ${names.container}`));
  expect(docker.calls[listen]?.args[1]).toMatchObject({
    cmd: [
      "/usr/bin/socat",
      // From the workload network's own /28 alone.
      `TCP-LISTEN:7000,fork,reuseaddr,bind=${relay.networks?.[names.network] ?? "none"},range=10.213.0.0/28`,
      "UNIX-CONNECT:/run/brownie/agent.sock",
    ],
  });

  docker.calls = [];
  await iso.remove(OWNER, { agentId: OWNER.ownerId });
  const leave = docker.calls.findIndex(
    (c) => c.op === "networkDisconnect" && c.args[1] === names.network,
  );
  const removeNet = docker.calls.findIndex(
    (c) => c.op === "networkRemove" && c.args[0] === names.network,
  );
  expect(leave).toBeGreaterThanOrEqual(0);
  expect(leave).toBeLessThan(removeNet);
  expect(docker.networks.has(names.network)).toBe(false);
  // The relay stays for the runner's other workloads and its drive half.
  expect(docker.containers.get("brownie-abc123-relay")?.running).toBe(true);
});

const browserOf = (
  agentId: string,
  ref: string,
  owner: { serverId: string; runnerId: string } = {
    serverId: TEST_SERVER_ID,
    runnerId: TEST_RUNNER_ID,
  },
) => ({
  name: `brownie-abc123-browser-${ref}`,
  running: false,
  labels: {
    "io.brownie.server": owner.serverId,
    "io.brownie.runner": owner.runnerId,
    "io.brownie.browser-of": agentId,
  },
  opts: {
    HostConfig: {
      Mounts: [
        { Type: "volume" as const, Source: names.home, Target: "/home/agent", ReadOnly: true },
        { Type: "volume" as const, Source: names.downloads, Target: "/downloads", ReadOnly: false },
      ],
    },
  },
});

test("remove takes away a stopped browser container holding the workload's volumes, then deletes them", async () => {
  const { iso } = driveIsolation();
  hosts.acquire(OWNER.ownerId, OWNER.ownerId);
  await iso.ensure(SPEC, new AbortController().signal);
  // The owner's and a session's browsers ran on the home and downloads volumes, and stopped.
  docker.containers.set("brownie-abc123-browser-p3dh8vcn", {
    id: "c-browser",
    ...browserOf(OWNER.ownerId, OWNER.ownerRef),
  });
  docker.containers.set("brownie-abc123-browser-s1", {
    id: "c-browser-s",
    ...browserOf(SESSION, "s1"),
  });

  expect(await iso.remove(OWNER, { agentId: OWNER.ownerId })).toEqual({ container: "removed" });

  expect(docker.volumes.size).toBe(0);
  expect(docker.containers.has("brownie-abc123-browser-p3dh8vcn")).toBe(false);
  expect(docker.containers.has("brownie-abc123-browser-s1")).toBe(false);
});

test.each([
  [
    "another server's browser is never touched",
    { serverId: "def45600-0000-4000-8000-000000000002", runnerId: TEST_RUNNER_ID },
  ],
  [
    "a former runner's browser is never touched",
    { serverId: TEST_SERVER_ID, runnerId: "00000000-0000-4000-8000-0000000000a1" },
  ],
])(
  "%s: the workload's remove leaves its container and profile, and fails on the volume it holds",
  async (_, owner) => {
    const { iso } = driveIsolation();
    hosts.acquire(OWNER.ownerId, OWNER.ownerId);
    await iso.ensure(SPEC, new AbortController().signal);
    docker.containers.set("brownie-abc123-browser-p3dh8vcn", {
      id: "c-theirs",
      ...browserOf(OWNER.ownerId, OWNER.ownerRef, owner),
    });
    const profile = {
      "io.brownie.server": owner.serverId,
      "io.brownie.runner": owner.runnerId,
      "io.brownie.workload-of": OWNER.ownerId,
      "io.brownie.browser-of": OWNER.ownerId,
    };
    docker.volumes.set("brownie-abc123-browser-p3dh8vcn", profile);

    await expect(iso.remove(OWNER, { agentId: OWNER.ownerId })).rejects.toThrow("in use");

    expect(docker.containers.has("brownie-abc123-browser-p3dh8vcn")).toBe(true);
    expect(docker.volumes.get("brownie-abc123-browser-p3dh8vcn")).toEqual(profile);
    expect(docker.calls.filter((c) => c.op === "remove" && c.args[0] === "c-theirs")).toEqual([]);
  },
);

test("remove leaves a container Brownie didn't make that holds the volume, and fails", async () => {
  const { iso } = driveIsolation();
  hosts.acquire(OWNER.ownerId, OWNER.ownerId);
  await iso.ensure(SPEC, new AbortController().signal);
  docker.containers.set("someone-elses", {
    id: "c-foreign",
    ...browserOf(OWNER.ownerId, OWNER.ownerRef),
    name: "someone-elses",
    labels: {},
  });

  await expect(iso.remove(OWNER, { agentId: OWNER.ownerId })).rejects.toThrow("in use");
  expect(docker.containers.has("someone-elses")).toBe(true);
});

test("two workloads ensured at once after a relay change share one new relay", async () => {
  const { iso } = driveIsolation();
  const relay = "brownie-abc123-relay";
  // A relay an earlier version of this server made: its spec hash differs, so the next ensure recreates it.
  docker.containers.set(relay, {
    id: "c-old-relay",
    name: relay,
    running: true,
    labels: { "io.brownie.server": TEST_SERVER_ID, "io.brownie.relay-spec": "stale" },
    opts: {},
  });
  const two = { ownerId: "agent-two", ownerRef: "q4ek7x4z" };
  hosts.acquire(OWNER.ownerId, OWNER.ownerId);
  hosts.acquire(two.ownerId, two.ownerId);

  await Promise.all([
    iso.ensure(SPEC, new AbortController().signal),
    iso.ensure({ ...SPEC, ...two, agentId: two.ownerId }, new AbortController().signal),
  ]);

  const relays = docker.calls.filter(
    (c) => c.op === "create" && (c.args[0] as { name?: string }).name === relay,
  );
  expect(relays).toHaveLength(1);
  expect(docker.containers.get(relay)?.id).not.toBe("c-old-relay");
  expect(docker.containers.get(relay)?.running).toBe(true);
});

test("the rotated token keeps the drive generation the workload started with", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  let generation = 3;
  const { iso } = driveIsolation({ generationOf: () => generation });
  hosts.acquire(OWNER.ownerId, OWNER.ownerId);
  await iso.ensure(SPEC, new AbortController().signal);
  // A move bumped the owner's generation: this workload's tokens never name the new subject.
  generation = 4;
  await vi.advanceTimersByTimeAsync(TOKEN_ROTATE_MS);
  docker.restart(sidecarId());
  await vi.advanceTimersByTimeAsync(MOUNT_HEALTH_MS);
  expect(tokenWrites().map((c) => (c.args[1] as { stdin: string }).stdin)).toEqual([
    `token-${OWNER.ownerId}-g3-1`,
    `token-${OWNER.ownerId}-g3-2`,
    `token-${OWNER.ownerId}-g3-3`,
  ]);
});

test("a stop that fails still ends the token writes", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const { iso } = driveIsolation();
  hosts.acquire(OWNER.ownerId, OWNER.ownerId);
  await iso.ensure(SPEC, new AbortController().signal);
  docker.stopError = new Error("daemon hung");
  await expect(iso.stop(OWNER, OWNER.ownerId)).rejects.toThrow("daemon hung");
  await vi.advanceTimersByTimeAsync(TOKEN_ROTATE_MS * 2);
  expect(tokenWrites()).toHaveLength(1);
});

test.each([
  ["archived", { archivedAt: new Date() }],
  ["terminated", { terminatedAt: new Date() }],
  ["gone", undefined],
] as const)(
  "an owner that is %s gets no more tokens, also while its stop waits for its turn",
  async (_, ended) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const live = { handle: "ada", driveGeneration: 3 };
    let row: object | undefined = live;
    const { iso, generations } = driveIsolation({
      generationOf: () =>
        ownerDriveGeneration({ agentByIdSystem: async () => row as never }, OWNER.ownerId),
    });
    hosts.acquire(OWNER.ownerId, OWNER.ownerId);
    await iso.ensure(SPEC, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(TOKEN_ROTATE_MS);
    expect(generations).toEqual([3, 3]);

    let free = () => {};
    const held = hosts.containerOp(OWNER.ownerId, () => new Promise<void>((r) => (free = r)));
    row = ended && { ...live, ...ended };
    const stopping = iso.stop(OWNER, OWNER.ownerId);
    docker.restart(sidecarId()); // its mount has no token: each check would write one
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(generations).toEqual([3, 3]);
    expect(tokenWrites()).toHaveLength(2);

    free();
    await held;
    await stopping;
    await expect(iso.ensure(SPEC, new AbortController().signal)).rejects.toThrow();
    expect(generations).toEqual([3, 3]);
  },
);

test.each(["container", "mount"] as const)(
  "an archived agent's stop that outlasts the archive's limit on its %s, and ends after the agent was restored and is starting, leaves the new container, its mount and its tokens",
  async (slow) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const h = new RuntimeHarness();
    await h.setup();
    try {
      const connection = new FakeConnection({ docker });
      const { iso, generations } = driveIsolation({
        connection,
        generationOf: () => ownerDriveGeneration(h.store, h.agentId),
      });
      await h.makeRuntime({
        runner: { id: TEST_RUNNER_ID, name: "this-machine-docker", connection, isolation: iso },
        nextImage: IMAGE,
        spec: (a) => {
          hosts.acquire(a.id, a.id); // as `prepareStart` does
          return dockerSpec(a, IMAGE);
        },
      });
      const its = workloadNames({ sid6: "abc123", ref: await h.store.refOfAgent(h.agentId) });
      const up = () => [its.container, its.mount].map((n) => docker.containers.get(n)?.running);
      await h.send("hi");
      await vi.waitFor(() => expect(h.driver.starts).toHaveLength(1));
      await h.answeredTurn("sess-1");
      expect(up()).toEqual([true, true]);

      // The daemon takes its time over this one stop.
      const slowId = docker.containers.get(its[slow])?.id;
      const stop = docker.stop.bind(docker);
      let finish = () => {};
      const held = new Promise<void>((r) => {
        finish = r;
      });
      let ended = false;
      docker.stop = async (id, t) => {
        if (id === slowId && !ended) {
          await held;
          ended = true;
        }
        return stop(id, t);
      };
      // The archive's limit, and what is left of it, sooner.
      const { setTimeout } = globalThis;
      const limit = vi
        .spyOn(globalThis, "setTimeout")
        .mockImplementation(((fn: () => void, ms = 0) =>
          setTimeout(
            fn,
            ms > ARCHIVED_STOP_MS - 1000 && ms <= ARCHIVED_STOP_MS ? 100 : ms,
          )) as typeof globalThis.setTimeout);

      // What an archive does with the runtime, then a restore and a message.
      try {
        await h.t.sql`update agents set archived_at = now() where id = ${h.agentId}`;
        h.rt.markArchived();
        await h.rt.stop();
        await h.rt.stopArchivedWorkload();
      } finally {
        limit.mockRestore();
      }
      expect(ended).toBe(false);
      // The archive has given up its wait, but the lists haven't: the stop is still under way.
      let answered = false;
      void h.rt.archivedAndStopped().finally(() => {
        answered = true;
      });
      await new Promise((r) => setTimeout(r, 100));
      expect(answered).toBe(false);
      await h.t.sql`update agents set archived_at = null where id = ${h.agentId}`;
      await h.rt.reload();
      const starts = h.driver.starts.length;
      const prepared = h.prepareCalls;
      const sent = h.send("again");
      await h.prepared(prepared + 1);
      await new Promise((r) => setTimeout(r, 100));
      expect(h.driver.starts).toHaveLength(starts); // it waits for the old stop
      expect(ended).toBe(false);

      finish();
      await sent;
      await vi.waitFor(() => expect(h.driver.starts).toHaveLength(starts + 1));
      await h.rt.settled();
      await hosts.containerOp(h.agentId, async () => {}); // every stop asked for so far has run
      expect(ended).toBe(true);
      expect(up()).toEqual([true, true]);

      const before = tokenWrites().length;
      const signed = generations.length;
      for (let i = 1; i <= 2; i++) {
        await vi.advanceTimersByTimeAsync(TOKEN_ROTATE_MS);
        await vi.waitFor(() => expect(tokenWrites()).toHaveLength(before + i));
      }
      expect(generations).toHaveLength(signed + 2);
      expect(up()).toEqual([true, true]);
    } finally {
      await h.close();
    }
  },
  30_000,
);

test("a workload moved away while its owner is read for a token gets none", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  let read: Promise<number> | number = 3;
  const { iso, generations } = driveIsolation({ generationOf: () => read });
  hosts.acquire(OWNER.ownerId, OWNER.ownerId);
  await iso.ensure(SPEC, new AbortController().signal);
  let answer = (_: number) => {};
  read = new Promise<number>((r) => (answer = r));
  await vi.advanceTimersByTimeAsync(TOKEN_ROTATE_MS);
  iso.forget(OWNER);
  answer(4);
  await vi.advanceTimersByTimeAsync(0);
  expect(generations).toEqual([3]);
  expect(tokenWrites()).toHaveLength(1);
});

test("a workload moved away gets no more tokens, with no call to its runner", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const { iso } = driveIsolation();
  hosts.acquire(OWNER.ownerId, OWNER.ownerId);
  await iso.ensure(SPEC, new AbortController().signal);
  docker.calls = [];
  iso.forget(OWNER);
  docker.restart(sidecarId());
  await vi.advanceTimersByTimeAsync(TOKEN_ROTATE_MS * 2);
  expect(docker.calls).toEqual([]);
});

test("a disposed isolation writes no more tokens and no longer follows its Connection", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const connection = new FakeConnection({ docker });
  const { iso } = driveIsolation({ connection });
  hosts.acquire(OWNER.ownerId, OWNER.ownerId);
  await iso.ensure(SPEC, new AbortController().signal);
  docker.calls = [];
  expect(connection.stateListeners).toBe(1);

  iso.dispose();

  expect(connection.stateListeners).toBe(0);
  // No token write or mount check, and a reconnect joins the relay again nowhere.
  docker.restart(sidecarId());
  await vi.advanceTimersByTimeAsync(TOKEN_ROTATE_MS * 2);
  connection.setState({ state: "unreachable", reason: "dropped" });
  connection.setState({ state: "ready" });
  await vi.advanceTimersByTimeAsync(0);
  expect(docker.calls).toEqual([]);
});

test("removing a workload that never ran on this runner runs no share cleanup", async () => {
  const { iso } = driveIsolation();
  docker.images.delete(MOUNT_IMAGE);
  expect(await iso.remove(OWNER)).toBeUndefined();
  expect(docker.ops()).not.toContain("pull");
  expect(docker.ops()).not.toContain("runToExit");
});

test("a share cleanup that failed keeps the volumes, so the next remove runs it again", async () => {
  const { iso } = driveIsolation();
  hosts.acquire(OWNER.ownerId, OWNER.ownerId);
  await iso.ensure(SPEC, new AbortController().signal);
  docker.helperRun = () => ({ code: 1 });
  await expect(iso.remove(OWNER, { agentId: OWNER.ownerId })).rejects.toThrow(
    "Cleaning up the share folder",
  );
  expect([...docker.volumes.keys()].sort()).toEqual([names.downloads, names.home].sort());

  docker.helperRun = undefined;
  docker.calls = [];
  await iso.remove(OWNER);
  expect(docker.ops()).toContain("runToExit");
  expect(docker.volumes.size).toBe(0);
});

test("a sidecar remove that never answers fails the remove within its bound", async () => {
  const { iso } = driveIsolation();
  hosts.acquire(OWNER.ownerId, OWNER.ownerId);
  await iso.ensure(SPEC, new AbortController().signal);
  const sidecar = sidecarId();
  docker.exit(sidecar);
  const remove = docker.remove.bind(docker);
  docker.remove = (id, o) => (id === sidecar ? new Promise(() => {}) : remove(id, o));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const removing = iso.remove(OWNER, { agentId: OWNER.ownerId });
  const failed = expect(removing).rejects.toThrow("Removing the drive's mount");
  await vi.advanceTimersByTimeAsync(60_000);
  await failed;
});

test("the sidecar's spec change waits while another process of the workspace runs", async () => {
  const { iso } = driveIsolation();
  const other = "agent-other";
  hosts.acquire(OWNER.ownerId, OWNER.ownerId);
  await iso.ensure(SPEC, new AbortController().signal);
  const first = sidecarId();

  // A new mount image changes the sidecar's spec; another process of the workspace runs.
  docker.images.set(MOUNT_IMAGE, { id: "sha256:mm2", labels: {} });
  hosts.acquire(OWNER.ownerId, other);
  docker.calls = [];
  await iso.ensure(SPEC, new AbortController().signal);
  expect(sidecarId()).toBe(first);
  expect(docker.containers.get(names.mount)?.running).toBe(true);
  expect(
    docker.calls.filter(
      (c) =>
        c.op === "create" && c.args[0] && (c.args[0] as { name?: string }).name === names.mount,
    ),
  ).toEqual([]);
  expect(docker.calls.some((c) => c.op === "stop" && c.args[0] === first)).toBe(false);

  // The first start with no other process recreates it with the new spec.
  hosts.release(OWNER.ownerId, other);
  await iso.ensure(SPEC, new AbortController().signal);
  expect(sidecarId()).not.toBe(first);
  expect(created(names.mount).Image).toBe("sha256:mm2");
});

// Tech-lead ruling: only the relay's spec hash holds the agent socket's identity, so a server restart (a new socket
// file) recreates the relay and leaves every agent's container, and what runs in it, alone.
test("a server restart recreates the relay and leaves the agent container alone", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bwn-restart-"));
  try {
    const driveSocket = path.join(dir, "drive.sock");
    const agentSocket = path.join(dir, "agent.sock");
    fs.writeFileSync(driveSocket, "");
    fs.writeFileSync(agentSocket, "");
    docker.containers.clear();
    docker.images.set(IMAGE, { id: "sha256:img", labels: {} });
    docker.images.set("relay:test", { id: "sha256:relay", labels: {} });
    const subnets = memoryWorkloadSubnets();
    /** The server as one process starts it: its own isolation, container manager and workspace hosts. */
    const boot = () => {
      const bootHosts = new WorkspaceHosts();
      const iso = new DockerIsolation({
        runnerId: async () => TEST_RUNNER_ID,
        connection: new FakeConnection({ docker }),
        containers: new ContainerManager({
          docker,
          log,
          serverId: testServerId,
          imageLabels: testImageLabels,
        }),
        hosts: bootHosts,
        refOf: async (id) => (id === OWNER.ownerId ? OWNER.ownerRef : undefined),
        subnets,
        transport: { commOf: () => "claude", binOf: () => "claude" },
        log,
        relay: {
          image: "relay:test",
          drivePort: 7070,
          agentPort: () => 3001,
          ends: () => ({
            driveSocket,
            agentSocket,
            serverUid: 1000,
            serverGid: 1000,
          }),
        },
      });
      bootHosts.acquire(OWNER.ownerId, OWNER.ownerId);
      return iso;
    };
    const relayName = "brownie-abc123-relay";

    const before = await boot().ensure(SPEC, new AbortController().signal);
    const relayBefore = docker.containers.get(relayName)?.id;
    const agentBefore = docker.containers.get(names.container);
    expect(agentBefore?.running).toBe(true);
    expect(relayBefore).toBeDefined();

    // The restart: the server binds its agent socket again, a new file at the same path.
    const inode = fs.statSync(agentSocket).ino;
    fs.writeFileSync(`${agentSocket}.new`, "");
    fs.renameSync(`${agentSocket}.new`, agentSocket);
    expect(fs.statSync(agentSocket).ino).not.toBe(inode);
    docker.calls.length = 0;

    const after = await boot().ensure(SPEC, new AbortController().signal);

    // The relay is a new container, on the agent's network again.
    const relay = docker.containers.get(relayName);
    expect(relay?.id).not.toBe(relayBefore);
    expect(relay?.running).toBe(true);
    expect(relay?.networks?.[names.network]).toBeDefined();
    // The agent's container is the same one, still running, never stopped, removed or created again.
    expect(after.containerId).toBe(before.containerId);
    const agent = docker.containers.get(names.container);
    expect(agent?.id).toBe(agentBefore?.id);
    expect(agent?.running).toBe(true);
    const touched = docker.calls.filter(
      (c) =>
        (["stop", "remove", "start", "kill"].includes(c.op) && c.args[0] === before.containerId) ||
        (c.op === "create" && (c.args[0] as { name?: string }).name === names.container),
    );
    expect(touched).toEqual([]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- The browser on the runner (runners spec §11) ----------

const BROWSER_IMAGE = "browser:test";

/** A browser manager whose every agent is this file's owner, on `iso`'s runner, with the owner's home volumes. */
function browserOn(
  iso: DockerIsolation,
  holds: { agentAwake: () => boolean; takenOver: () => boolean; requestOpen: () => boolean } = {
    agentAwake: () => true,
    takenOver: () => false,
    requestOpen: () => false,
  },
) {
  return new BrowserManager({
    config: { browserImage: BROWSER_IMAGE, teamTimezone: "UTC" },
    uid: 1000,
    gid: 1000,
    holds,
    agentOf: async (id) =>
      id === OWNER.ownerId
        ? {
            ref: OWNER.ownerRef,
            runnerName: "gpu-box",
            storage: {
              serverId: TEST_SERVER_ID,
              ownerId: OWNER.ownerId,
              ownerRef: OWNER.ownerRef,
              profile: names.browser,
              files: { kind: "volumes", home: names.home, downloads: names.downloads },
            },
            browser: { enabled: true },
            runner: iso.browser,
          }
        : undefined,
    secrets: { valueOf: async () => undefined },
    log: Fastify({ logger: { level: process.env.TL_DEBUG ? "trace" : "silent" } }).log,
  });
}

/** A fake forwarder (TLS), taking the token each start's exec gives its container; closed after the test. */
async function forwarder() {
  const cdp = await createFakeCdpBrowser({ tls: testForwarderCert() });
  docker.images.set(BROWSER_IMAGE, { id: "sha256:browser", labels: {} });
  // The exec after the start gives the token; its published port (if any) stays Docker's random one.
  const fwd = fakeForwarderExec(docker, {
    cert: testForwarderCert(),
    onToken: (_c, token) => {
      cdp.token = token;
    },
  });
  // Chromium is the container's main process: Browser.close makes the container exit.
  cdp.onBrowserClose(() => {
    const c = docker.containers.get(names.browser);
    if (c?.running) docker.exit(c.id);
  });
  const close = async () => {
    docker.execHook = undefined;
    await cdp.close();
  };
  return { cdp, fwd, close };
}

test("on macOS the browser publishes 9410 on 127.0.0.1 with a random port, and the server connects there", async () => {
  const f = await forwarder();
  try {
    const connection = new FakeConnection({
      docker,
      connectTcp: async () => loopback(f.cdp.port),
    });
    const { iso } = driveIsolation({ platform: "darwin", connection });
    hosts.acquire(OWNER.ownerId, OWNER.ownerId);
    await iso.ensure(SPEC, new AbortController().signal);
    const m = browserOn(iso);

    const ep = await m.ensureAwake(OWNER.ownerId, "agent");

    const c = docker.containers.get(names.browser);
    expect(c?.opts.HostConfig?.NetworkMode).toBe(names.network);
    expect(c?.opts.HostConfig?.PortBindings).toEqual({
      "9410/tcp": [{ HostIp: "127.0.0.1", HostPort: "0" }],
    });
    const published = c?.ports?.["9410/tcp"];
    expect(published).toBeGreaterThan(0);
    expect(ep).toMatchObject({ host: "127.0.0.1", port: published });
    expect(new Set(connection.tcp.map((t) => `${t.host}:${t.port}`))).toEqual(
      new Set([`127.0.0.1:${published}`]),
    );
    await m.remove(OWNER.ownerId, "ended");
  } finally {
    await f.close();
  }
});

test.each([
  ["a rootless Docker can't run the browser", true, { ok: false, reason: "rootless" }],
  ["a rootful one can, whatever the server's own user", false, { ok: true }],
] as const)(
  "browser support on a Docker runner: %s, asked of the runner's own Docker",
  async (_, rootless, expected) => {
    const theirs = new FakeDockerClient();
    theirs.rootless = rootless;
    const connection = new FakeConnection({ kind: "ssh", docker: theirs });
    const { iso } = driveIsolation({ connection });
    const before = docker.calls.length;

    expect(await iso.browserSupport()).toEqual(expected);

    expect(theirs.ops()).toEqual(["info"]);
    expect(docker.calls.length).toBe(before);
  },
);

test("an SSH runner's browser gets its token through stdin, not a bind", async () => {
  const f = await forwarder();
  try {
    const connection = new FakeConnection({
      kind: "ssh",
      docker,
      connectTcp: async () => loopback(f.cdp.port),
    });
    const { iso } = driveIsolation({ platform: "linux", connection });
    hosts.acquire(OWNER.ownerId, OWNER.ownerId);
    await iso.ensure(SPEC, new AbortController().signal);
    const m = browserOn(iso);

    const ep = await m.ensureAwake(OWNER.ownerId, "agent");

    const c = docker.containers.get(names.browser);
    if (!c) throw new Error("no browser container");
    // Nothing is bound from the server's disk (nor any disk): the secrets folder is a tmpfs of the browser's user.
    expect(c.opts.HostConfig?.Binds ?? []).toEqual([]);
    expect(c.opts.HostConfig?.Mounts?.filter((x) => x.Type === "bind")).toEqual([]);
    expect(c.opts.HostConfig?.Tmpfs).toEqual({
      "/run/browser": "rw,nosuid,nodev,noexec,size=1m,mode=0700,uid=1000,gid=1000",
    });
    // The token went in on the exec's stdin, as the agent's ids, and in nothing else of it or of the container.
    expect(f.fwd.provisions).toEqual([
      {
        containerId: c.id,
        user: "1000:1000",
        cmd: PROVISION_CMD,
        env: ["PATH=/usr/sbin:/usr/bin:/sbin:/bin"],
        token: ep.token,
        proxyConf: "",
      },
    ]);
    expect(JSON.stringify(c.opts)).not.toContain(ep.token);
    // Every stream to the forwarder went over the SSH connection to the container's address on its network.
    expect(new Set(connection.tcp.map((t) => `${t.host}:${t.port}`))).toEqual(
      new Set([`${c.networks?.[names.network]}:9410`]),
    );
    await m.remove(OWNER.ownerId, "ended");
  } finally {
    await f.close();
  }
});

test("moving an agent removes its browser and profile volume on the old runner", async () => {
  const f = await forwarder();
  try {
    const connection = new FakeConnection({
      docker,
      connectTcp: async () => loopback(f.cdp.port),
    });
    const { iso } = driveIsolation({ platform: "linux", connection });
    hosts.acquire(OWNER.ownerId, OWNER.ownerId);
    await iso.ensure(SPEC, new AbortController().signal);
    // The owner's browser runs on its network; a session's stopped one left its profile on this runner.
    expect(await iso.browser.ensure(OWNER, new AbortController().signal, async (p) => p)).toEqual({
      network: names.network,
      publish: false,
    });
    const m = browserOn(iso);
    await m.ensureAwake(OWNER.ownerId, "agent");
    const sessionProfile = workloadNames({ sid6: "abc123", ref: "s1" }).browser;
    docker.volumes.set(sessionProfile, {
      "io.brownie.server": TEST_SERVER_ID,
      "io.brownie.runner": TEST_RUNNER_ID,
      "io.brownie.workload-of": OWNER.ownerId,
      "io.brownie.browser-of": SESSION,
    });
    // Another server's profile of the same owner id stays.
    docker.volumes.set("brownie-def456-browser-p3dh8vcn", {
      "io.brownie.server": "def45600-0000-4000-8000-000000000002",
      "io.brownie.runner": TEST_RUNNER_ID,
      "io.brownie.workload-of": OWNER.ownerId,
      "io.brownie.browser-of": OWNER.ownerId,
    });
    // Nor does a former runner's of this server (another name here: the daemon holds one volume per name).
    docker.volumes.set("brownie-abc123-browser-s2", {
      "io.brownie.server": TEST_SERVER_ID,
      "io.brownie.runner": "00000000-0000-4000-8000-0000000000a1",
      "io.brownie.workload-of": OWNER.ownerId,
      "io.brownie.browser-of": "session-2",
    });
    expect(docker.containers.get(names.browser)?.running).toBe(true);

    expect(await iso.remove(OWNER, { agentId: OWNER.ownerId })).toEqual({ container: "removed" });

    expect(docker.containers.has(names.browser)).toBe(false);
    expect(docker.volumes.has(names.browser)).toBe(false);
    expect(docker.volumes.has(sessionProfile)).toBe(false);
    expect(docker.volumes.has(names.home)).toBe(false);
    expect([...docker.volumes.keys()].sort()).toEqual([
      "brownie-abc123-browser-s2",
      "brownie-def456-browser-p3dh8vcn",
    ]);
    // The browser left the network first, so the network went with its /28.
    expect(docker.networks.has(names.network)).toBe(false);
  } finally {
    await f.close();
  }
});

// ---------- The network is held while the agent or its browser runs (runners spec §11) ----------

/** A Docker runner whose browser reaches the fake forwarder, the owner's agent started on it. */
async function agentWithBrowser(
  f: Awaited<ReturnType<typeof forwarder>>,
  holds: { takenOver: () => boolean } = { takenOver: () => false },
) {
  const connection = new FakeConnection({ docker, connectTcp: async () => loopback(f.cdp.port) });
  const { iso, subnets } = driveIsolation({ platform: "linux", connection });
  hosts.acquire(OWNER.ownerId, OWNER.ownerId);
  await iso.ensure(SPEC, new AbortController().signal);
  const m = browserOn(iso, {
    agentAwake: () => false,
    takenOver: holds.takenOver,
    requestOpen: () => false,
  });
  return { iso, subnets, m };
}

const agentContainer = () => docker.containers.get(names.container);
const browserContainer = () => docker.containers.get(names.browser);

test("hibernating an agent whose browser is held keeps the network, and the browser's sleep frees it", async () => {
  const f = await forwarder();
  try {
    let takenOver = true;
    const { iso, subnets, m } = await agentWithBrowser(f, { takenOver: () => takenOver });
    await m.ensureAwake(OWNER.ownerId, "takeover");
    const cidr = subnets.held.get(OWNER.ownerId);

    // The agent hibernates while a person has taken the browser over.
    expect(await iso.stop(OWNER, OWNER.ownerId)).toEqual({ container: "stopped" });
    expect(agentContainer()?.running).toBe(false);
    expect(browserContainer()?.running).toBe(true);
    expect(docker.networks.has(names.network)).toBe(true);
    expect(subnets.held.get(OWNER.ownerId)).toBe(cidr);
    expect(browserContainer()?.networks?.[names.network]).toBeDefined();

    // The takeover ends: the browser sleeps, and it was the last one on the network.
    takenOver = false;
    await m.reevaluate(OWNER.ownerId);
    expect(m.state(OWNER.ownerId)).toBe("sleeping");
    expect(browserContainer()?.running).toBe(false);
    expect(docker.networks.has(names.network)).toBe(false);
    expect(subnets.held.has(OWNER.ownerId)).toBe(false);
    // Both containers are kept, off the removed network.
    expect(agentContainer()?.networks).toEqual({});
    expect(browserContainer()?.networks).toEqual({});
  } finally {
    await f.close();
  }
});

test("a browser woken for a stopped agent makes the network and /28 first", async () => {
  const f = await forwarder();
  try {
    const { iso, subnets, m } = await agentWithBrowser(f);
    // A browser that ran once, then slept; then the agent stopped, and the network went with both stopped.
    await m.ensureAwake(OWNER.ownerId, "takeover");
    const browserId = browserContainer()?.id;
    expect(await m.sleep(OWNER.ownerId, "hibernated")).toBe(true);
    expect(docker.networks.has(names.network)).toBe(true); // the agent still runs on it
    await iso.stop(OWNER, OWNER.ownerId);
    expect(docker.networks.has(names.network)).toBe(false);
    expect(subnets.held.has(OWNER.ownerId)).toBe(false);
    docker.calls = [];

    const ep = await m.ensureAwake(OWNER.ownerId, "takeover");

    // The network and its /28 were made before the browser started, under the workload's own name.
    const cidr = subnets.held.get(OWNER.ownerId);
    expect(cidr).toBe("10.213.0.0/28");
    expect(docker.networks.get(names.network)?.subnet).toBe(cidr);
    const made = docker.calls.findIndex(
      (c) => c.op === "networkCreate" && c.args[0] === names.network,
    );
    const started = docker.calls.findIndex((c) => c.op === "start" && c.args[0] === browserId);
    expect(made).toBeGreaterThanOrEqual(0);
    expect(made).toBeLessThan(started);
    // The same container, its spec unchanged, joined the network again; the agent's stays stopped.
    expect(browserContainer()?.id).toBe(browserId);
    expect(browserContainer()?.running).toBe(true);
    const ip = browserContainer()?.networks?.[names.network];
    expect(ip).toMatch(/^10\.213\.0\.\d+$/);
    expect(ep).toMatchObject({ host: ip, port: 9410 });
    expect(agentContainer()?.running).toBe(false);

    // Its sleep frees them again: nothing else runs on the network.
    await m.sleep(OWNER.ownerId, "hibernated");
    expect(docker.networks.has(names.network)).toBe(false);
    expect(subnets.held.has(OWNER.ownerId)).toBe(false);
  } finally {
    await f.close();
  }
});

test("a browser whose close fails, with the agent stopped, still frees the network", async () => {
  const f = await forwarder();
  try {
    const { iso, subnets, m } = await agentWithBrowser(f, { takenOver: () => true });
    await m.ensureAwake(OWNER.ownerId, "takeover");
    await iso.stop(OWNER, OWNER.ownerId);
    // Only the browser holds the network now.
    expect(docker.networks.has(names.network)).toBe(true);
    // The container is gone from the network's point of view (exited), but the close's stop fails.
    docker.wait = async (id) => {
      docker.exit(id);
      return "timeout";
    };
    docker.stopError = new Error("docker stop failed");

    await expect(m.sleep(OWNER.ownerId, "shutdown")).rejects.toThrow();

    expect(docker.networks.has(names.network)).toBe(false);
    expect(subnets.held.has(OWNER.ownerId)).toBe(false);
  } finally {
    await f.close();
  }
});

test("a browser whose remove fails, with the agent stopped, still frees the network", async () => {
  const f = await forwarder();
  try {
    const { iso, subnets, m } = await agentWithBrowser(f, { takenOver: () => true });
    await m.ensureAwake(OWNER.ownerId, "takeover");
    await iso.stop(OWNER, OWNER.ownerId);
    expect(docker.networks.has(names.network)).toBe(true);
    docker.wait = async (id) => {
      docker.exit(id);
      return "exited";
    };
    docker.removeError = new Error("docker remove failed");

    await expect(m.remove(OWNER.ownerId, "ended")).rejects.toThrow();

    expect(docker.networks.has(names.network)).toBe(false);
    expect(subnets.held.has(OWNER.ownerId)).toBe(false);
  } finally {
    await f.close();
  }
});

test("a dropped controller whose wait times out keeps the network while the browser still runs", async () => {
  const f = await forwarder();
  try {
    const { iso, subnets, m } = await agentWithBrowser(f, { takenOver: () => true });
    await m.ensureAwake(OWNER.ownerId, "takeover");
    await iso.stop(OWNER, OWNER.ownerId);
    // The wait after the drop gives up while the container still runs.
    docker.wait = async () => "timeout";

    f.cdp.dropConnections();
    await vi.waitFor(() => expect(m.state(OWNER.ownerId)).toBe("unreachable"));
    expect(browserContainer()?.running).toBe(true);
    expect(docker.networks.has(names.network)).toBe(true);
    expect(subnets.held.has(OWNER.ownerId)).toBe(true);
  } finally {
    await f.close();
  }
});

test("a dropped controller whose wait times out frees the network when the browser is gone by then", async () => {
  const f = await forwarder();
  try {
    const { iso, subnets, m } = await agentWithBrowser(f, { takenOver: () => true });
    await m.ensureAwake(OWNER.ownerId, "takeover");
    await iso.stop(OWNER, OWNER.ownerId);
    docker.wait = async (id) => {
      docker.exit(id);
      return "timeout";
    };

    f.cdp.dropConnections();
    await vi.waitFor(() => expect(m.state(OWNER.ownerId)).toBe("unreachable"));
    await vi.waitFor(() => expect(docker.networks.has(names.network)).toBe(false));
    expect(subnets.held.has(OWNER.ownerId)).toBe(false);
  } finally {
    await f.close();
  }
});

test("an agent's stop with its browser asleep frees the network", async () => {
  const f = await forwarder();
  try {
    const { iso, subnets, m } = await agentWithBrowser(f);
    await m.ensureAwake(OWNER.ownerId, "agent");
    expect(await m.sleep(OWNER.ownerId, "hibernated")).toBe(true);
    // The agent still runs: the browser's sleep left the network.
    expect(docker.networks.has(names.network)).toBe(true);
    expect(subnets.held.has(OWNER.ownerId)).toBe(true);

    expect(await iso.stop(OWNER, OWNER.ownerId)).toEqual({ container: "stopped" });

    expect(docker.networks.has(names.network)).toBe(false);
    expect(subnets.held.has(OWNER.ownerId)).toBe(false);
    // The stopped browser left the network before it went, so its next start can join the one made again.
    expect(browserContainer()?.networks).toEqual({});
    const leave = docker.calls.findIndex(
      (c) =>
        c.op === "networkDisconnect" &&
        c.args[0] === browserContainer()?.id &&
        c.args[1] === names.network,
    );
    const removed = docker.calls.findIndex(
      (c) => c.op === "networkRemove" && c.args[0] === names.network,
    );
    expect(leave).toBeGreaterThanOrEqual(0);
    expect(leave).toBeLessThan(removed);
  } finally {
    await f.close();
  }
});

test("a browser sleep racing an agent start never removes the network under the running agent", async () => {
  const f = await forwarder();
  try {
    let takenOver = true;
    const { iso, subnets, m } = await agentWithBrowser(f, { takenOver: () => takenOver });
    await m.ensureAwake(OWNER.ownerId, "takeover");
    await iso.stop(OWNER, OWNER.ownerId);
    expect(docker.networks.has(names.network)).toBe(true); // held by the browser

    // The agent starts again, and its container's start is held at the daemon.
    docker.calls = [];
    const agentId = agentContainer()?.id;
    const realStart = docker.start.bind(docker);
    let reached!: () => void;
    const atStart = new Promise<void>((r) => {
      reached = r;
    });
    let open!: () => void;
    const gate = new Promise<void>((r) => {
      open = r;
    });
    docker.start = async (id: string) => {
      if (id === agentId) {
        reached();
        await gate;
      }
      return realStart(id);
    };
    hosts.acquire(OWNER.ownerId, OWNER.ownerId);
    const starting = iso.ensure(SPEC, new AbortController().signal);
    await atStart;

    // Meanwhile the takeover ends and the browser sleeps.
    takenOver = false;
    const sleeping = m.reevaluate(OWNER.ownerId);
    await vi.waitFor(() => expect(browserContainer()?.running).toBe(false));
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    open();
    await starting;
    await sleeping;

    expect(agentContainer()?.running).toBe(true);
    expect(docker.networks.has(names.network)).toBe(true);
    expect(agentContainer()?.networks?.[names.network]).toBeDefined();
    expect(subnets.held.has(OWNER.ownerId)).toBe(true);
    expect(docker.ops()).not.toContain("networkRemove");
  } finally {
    await f.close();
  }
});

test("ensureImage pulls on the runner's own Docker, only when the image is missing there", async () => {
  await isolation.ensureImage("public.ecr.aws/acme/dev:1", new AbortController().signal);
  expect(docker.ops().filter((op) => op === "pull")).toHaveLength(1);
  expect(docker.images.has("public.ecr.aws/acme/dev:1")).toBe(true);
  await isolation.ensureImage("public.ecr.aws/acme/dev:1", new AbortController().signal);
  expect(docker.ops().filter((op) => op === "pull")).toHaveLength(1);
});

test("volumeUsage measures the owner's volume on the runner's own Docker", async () => {
  const volume = workloadNames({ sid6: "abc123", ref: OWNER.ownerRef }).docker;
  expect(await isolation.volumeUsage(OWNER.ownerRef)).toBeNull();
  docker.volumes.set(volume, {});
  docker.volumeBytes.set(volume, 4096);
  expect(await isolation.volumeUsage(OWNER.ownerRef)).toEqual({ bytes: 4096 });
});

test("a command as the agent runs with system folders and the image's tool shims, where bwn's node is", async () => {
  const { iso } = driveIsolation();
  hosts.acquire(OWNER.ownerId, OWNER.ownerId);
  const w = await iso.ensure(SPEC, new AbortController().signal);
  await iso.runAsAgent(w, ["/usr/local/bin/bwn", "status"], {
    env: { BROWNIE_URL: "http://brownie:7000" },
    timeoutMs: 5_000,
  });
  const exec = docker.calls
    .filter(
      (c) => c.op === "execRun" && (c.args[1] as { cmd: string[] }).cmd[0] === "/usr/bin/timeout",
    )
    .at(-1);
  const env = ((exec as NonNullable<typeof exec>).args[1] as { env: string[] }).env;
  const path = env.find((e) => e.startsWith("PATH=")) ?? "";
  expect(path).toContain("/usr/local/share/mise/shims");
  expect(path).not.toContain("/home");
  expect(env).toContain("BROWNIE_URL=http://brownie:7000");
});

test("a Docker workload's paths home is /home/agent, the HOME its processes run with", () => {
  expect(isolation.paths(OWNER.ownerRef).home).toBe("/home/agent");
  expect(isolation.paths(OWNER.ownerRef).realHome).toBeUndefined();
});
