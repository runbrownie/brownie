import { beforeEach, expect, test } from "vitest";
import {
  ContainerManager,
  containerName,
  LABEL_AGENT_ID,
} from "../../runtime/docker/containers.ts";
import { FakeDockerClient, testImageLabels } from "../../runtime/docker/testing/fake-docker.ts";
import { WorkspaceHosts } from "../../runtime/workspace-host.ts";
import { FakeConnection } from "../testing/fake-runner.ts";
import { DockerIsolation } from "./docker.ts";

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
    uid: 1000,
    gid: 1000,
    imageLabels: testImageLabels,
  });
  isolation = new DockerIsolation({
    connection: new FakeConnection({ docker }),
    containers,
    hosts,
    brownieHome: "/nonexistent",
    refOf: async (id) => (id === OWNER.ownerId ? OWNER.ownerRef : undefined),
    transport: { commOf: () => "claude", binOf: () => "claude" },
  });
  // The owner's container, running.
  const name = containerName(OWNER.ownerRef);
  docker.containers.set(name, {
    id: "c-owner",
    name,
    running: true,
    labels: { [LABEL_AGENT_ID]: OWNER.ownerId },
    opts: {},
  });
});

const running = () => docker.containers.get(containerName(OWNER.ownerRef))?.running;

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
  expect(docker.containers.has(containerName(OWNER.ownerRef))).toBe(true);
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
    labels: { [LABEL_AGENT_ID]: "agent-unknown" },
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
  expect(docker.containers.has(containerName(OWNER.ownerRef))).toBe(false);
  expect(docker.containers.has("brownie-stranger")).toBe(true);
});

test("a Docker remove leaves the container while another process of the workspace runs", async () => {
  hosts.acquire(OWNER.ownerId, OWNER.ownerId);
  hosts.acquire(OWNER.ownerId, SESSION);
  expect(await isolation.remove(OWNER, { agentId: SESSION })).toBeUndefined();
  expect(docker.containers.has(containerName(OWNER.ownerRef))).toBe(true);
  expect(await isolation.remove(OWNER, { agentId: OWNER.ownerId })).toEqual({
    container: "removed",
  });
  expect(docker.containers.has(containerName(OWNER.ownerRef))).toBe(false);
});

test("a forced Docker remove force-removes the running container", async () => {
  expect(await isolation.remove(OWNER, { force: true })).toEqual({ container: "removed" });
  expect(docker.calls.filter((c) => c.op === "remove")).toEqual([
    { op: "remove", args: ["c-owner", { force: true }] },
  ]);
  expect(docker.containers.has(containerName(OWNER.ownerRef))).toBe(false);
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
    labels: { [LABEL_AGENT_ID]: OWNER.ownerId },
    opts: {},
  });
  const listed = await isolation.list();
  const odd = listed.find((w) => w.listedId === "c-odd");
  if (!odd) throw new Error("not listed");
  expect(await isolation.stop(odd)).toEqual({ container: "stopped" });
  expect(running()).toBe(true); // the owner's own container is another one
  expect(await isolation.remove(odd, { force: true })).toEqual({ container: "removed" });
  expect(docker.containers.has("odd-name")).toBe(false);
  expect(docker.containers.has(containerName(OWNER.ownerRef))).toBe(true);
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
