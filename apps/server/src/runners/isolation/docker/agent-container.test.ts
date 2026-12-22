import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { AgentStartError } from "../../../agents/errors.ts";
import type { ContainerCreateOptions } from "../../../runtime/docker/client.ts";
import {
  FakeDockerClient,
  TEST_SERVER_ID,
  testContainerName,
  testImageLabels,
  testServerId,
} from "../../../runtime/docker/testing/fake-docker.ts";
import {
  ContainerManager,
  createOptions,
  DOCKER_ENGINE_LABEL,
  DOCKER_FAILED_MARKER,
  DOCKER_INSIDE_ANSWER_CHECK,
  DOCKER_INSIDE_WAIT_MS,
} from "./agent-container.ts";
import { specHash, workloadNames } from "./container-spec.ts";
import { MOUNT_READY_MS } from "./sidecar.ts";

const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

const AGENT = "0123456789abcdef-agent";
const IMAGE = "brownie-base:dev";
const names = workloadNames({ sid6: "abc123", ref: "p3dh8vcn" });
let docker: FakeDockerClient;
let mgr: ContainerManager;

beforeEach(() => {
  docker = new FakeDockerClient();
  docker.images.set(IMAGE, {
    id: "sha256:img1",
    labels: { "io.brownie.claude.version": "2.1.327" },
  });
  mgr = new ContainerManager({ docker, log, imageLabels: testImageLabels, serverId: testServerId });
});

afterEach(() => {
  vi.useRealTimers();
});

/** Fakes only the clock and setTimeout, so the test yields with a real setImmediate. */
const fakeClock = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
const until = async (cond: () => boolean) => {
  while (!cond()) await new Promise((r) => setImmediate(r));
};

test("pinned create options (changed? check the hardening, then update the pin)", () => {
  const inputs = { imageId: "sha256:img1", names, drive: true };
  expect(
    createOptions({
      ...inputs,
      name: names.container,
      image: IMAGE,
      agentId: AGENT,
      serverId: TEST_SERVER_ID,
      specHash: "abc123",
    }),
  ).toEqual({
    name: "brownie-abc123-p3dh8vcn",
    Image: "sha256:img1", // the hashed id, never the (retaggable) ref
    User: "1000:1000",
    Entrypoint: ["/usr/bin/tini", "--", "/usr/bin/sleep", "infinity"],
    Env: [],
    Labels: {
      "io.brownie.server": TEST_SERVER_ID,
      "io.brownie.agent-id": AGENT,
      "io.brownie.spec-hash": "abc123",
      "io.brownie.image-id": "sha256:img1",
      "io.brownie.image": IMAGE,
    },
    HostConfig: {
      NetworkMode: "brownie-abc123-net-p3dh8vcn",
      Mounts: [
        { Type: "volume", Source: names.home, Target: "/home/agent", ReadOnly: false },
        {
          Type: "volume",
          Source: names.downloads,
          Target: "/home/agent/downloads",
          ReadOnly: false,
        },
      ],
      Binds: ["/var/lib/docker/brownie-share/abc123/p3dh8vcn:/home/agent/.drive:rslave"],
      Tmpfs: {
        "/tmp": "rw,nosuid,nodev,exec,size=1g",
        "/run/brownie": "rw,nosuid,nodev,noexec,size=16m,mode=0755",
      },
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges:true"],
      ReadonlyRootfs: true,
    },
  });
  // Extra properties (an agent id, a handle, an image ref) never reach the hash.
  expect(specHash({ ...inputs, agentId: "x", ref: "y", image: "z" } as typeof inputs)).toBe(
    specHash(inputs),
  );
});

test("pull only when missing", async () => {
  const signal = new AbortController().signal;
  await mgr.ensureImage(IMAGE, signal);
  expect(docker.ops()).toEqual(["imageId"]);

  docker.calls = [];
  await mgr.ensureImage("ghcr.io/x/missing:1", signal);
  expect(docker.ops()).toEqual(["imageId", "pull"]);

  docker.pullError = new Error("manifest unknown: manifest unknown");
  await expect(mgr.ensureImage("ghcr.io/x/other:1", signal)).rejects.toThrow(
    "manifest unknown: manifest unknown",
  );
});

test("a container reports the harness version from the image label", async () => {
  const r = await mgr.ensure({
    agentId: AGENT,
    ref: "p3dh8vcn",
    image: IMAGE,
    names,
    drive: true,
  });
  expect(r.harnessVersions).toEqual({ claude: "2.1.327" });
});

test("first ensure creates with the volumes and the share folder, starts and waits for an exec as the agent", async () => {
  const r = await mgr.ensure({
    agentId: AGENT,
    ref: "p3dh8vcn",
    image: IMAGE,
    names,
    drive: true,
  });
  expect(r).toEqual({
    containerId: "c1",
    action: "created",
    imageId: "sha256:img1",
    image: IMAGE,
    harnessVersions: { claude: "2.1.327" },
  });
  const create = docker.calls.find((c) => c.op === "create")?.args[0] as ContainerCreateOptions;
  expect(create.name).toBe("brownie-abc123-p3dh8vcn");
  expect(create.Image).toBe("sha256:img1");
  expect(create.HostConfig?.Mounts?.map((m) => [m.Type, m.Source, m.Target])).toEqual([
    ["volume", names.home, "/home/agent"],
    ["volume", names.downloads, "/home/agent/downloads"],
  ]);
  expect(create.HostConfig?.Binds).toEqual([`${names.share}:/home/agent/.drive:rslave`]);
  expect(docker.calls.find((c) => c.op === "imageLabel")?.args[0]).toBe("sha256:img1");
  const ops = docker.ops();
  expect(ops.indexOf("create")).toBeLessThan(ops.indexOf("start"));
  expect(ops.indexOf("start")).toBeLessThan(ops.indexOf("execRun"));
  // No entrypoint work to wait for (spec §8.2): an exec as the agent that answers.
  expect(docker.calls.find((c) => c.op === "execRun")?.args[1]).toEqual({
    cmd: ["/usr/bin/true"],
    user: "1000:1000",
    env: ["PATH=/usr/sbin:/usr/bin:/sbin:/bin"],
  });
});

test("every exec of a start names its binary by absolute path and brings a system-only PATH", async () => {
  await mgr.ensure({
    agentId: AGENT,
    ref: "p3dh8vcn",
    image: IMAGE,
    names,
    drive: true,
  });
  const rootExecs = docker.calls.filter((c) => c.op === "execRun");
  expect(rootExecs.length).toBeGreaterThan(0);
  for (const c of rootExecs) {
    const o = c.args[1] as { cmd: string[]; env?: string[] };
    expect(o.cmd[0]).toMatch(/^\/usr\/(s)?bin\//);
    expect(o.env).toEqual(["PATH=/usr/sbin:/usr/bin:/sbin:/bin"]);
  }
});

test("the Docker inside probe is a root exec with an absolute binary and a system-only PATH", async () => {
  docker.images.set(IMAGE, {
    id: "sha256:img1",
    labels: { "io.brownie.claude.version": "2.1.327", [DOCKER_ENGINE_LABEL]: "27.0.1" },
  });
  await mgr.ensure({
    agentId: AGENT,
    ref: "p3dh8vcn",
    image: IMAGE,
    names,
    drive: true,
    dockerInside: "on",
  });
  const probe = docker.calls.find(
    (c) =>
      c.op === "execRun" && (c.args[1] as { cmd: string[] }).cmd.includes(DOCKER_FAILED_MARKER),
  );
  expect(probe?.args[1]).toEqual({
    cmd: ["/usr/bin/test", "-f", DOCKER_FAILED_MARKER],
    user: "root",
    env: ["PATH=/usr/sbin:/usr/bin:/sbin:/bin"],
  });
});

test("an on start waits, as the agent, for its daemon to answer or the failed marker; no ready marker", async () => {
  docker.images.set(IMAGE, { id: "sha256:img1", labels: { [DOCKER_ENGINE_LABEL]: "27.0.1" } });
  await mgr.ensure({
    agentId: AGENT,
    ref: "p3dh8vcn",
    image: IMAGE,
    names,
    drive: true,
    dockerInside: "on",
  });
  const execs = docker.calls.filter((c) => c.op === "execRun").map((c) => c.args[1]);
  // The agent answers first, then its daemon.
  expect(execs[0]).toMatchObject({ cmd: ["/usr/bin/true"] });
  const wait = execs[1] as { cmd: string[]; user: string; env: string[] };
  expect(wait.user).toBe("1000:1000");
  expect(wait.env).toEqual(["PATH=/usr/sbin:/usr/bin:/sbin:/bin"]);
  expect(wait.cmd.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
  expect(wait.cmd[2]).toContain(`/usr/bin/test -e ${DOCKER_FAILED_MARKER} ||`);
  expect(wait.cmd[2]).toContain("/usr/bin/docker -H unix:///var/run/docker.sock version");
  expect(JSON.stringify(docker.calls)).not.toContain("/run/brownie/ready");
});

const onStart = () =>
  mgr.ensure({
    agentId: AGENT,
    ref: "p3dh8vcn",
    image: IMAGE,
    names,
    drive: true,
    dockerInside: "on",
  });

test("Docker inside's wait is the start's mount wait", () => {
  expect(DOCKER_INSIDE_WAIT_MS).toBe(MOUNT_READY_MS);
});

test("an on start whose daemon neither answers nor fails within the wait reads unknown and goes on", async () => {
  docker.images.set(IMAGE, { id: "sha256:img1", labels: { [DOCKER_ENGINE_LABEL]: "27.0.1" } });
  docker.dockerAnswers = () => false;
  fakeClock();
  let done: Awaited<ReturnType<typeof onStart>> | undefined;
  let failed: unknown;
  onStart().then(
    (r) => {
      done = r;
    },
    (err: unknown) => {
      failed = err;
    },
  );
  // Still waiting just before the bound.
  await until(() => docker.calls.some((c) => c.op === "execRun"));
  await vi.advanceTimersByTimeAsync(MOUNT_READY_MS - 1_000);
  expect(done).toBeUndefined();
  await vi.advanceTimersByTimeAsync(2_000);
  await until(() => done !== undefined || failed !== undefined);
  expect(failed).toBeUndefined();
  expect(done?.dockerInside).toEqual({ engine: true, failed: false, unknown: true });
  // Never a stop: the container runs on.
  expect(docker.ops()).not.toContain("stop");
});

test("the failed marker is final: an on start reads failed at once, with no wait for the daemon", async () => {
  docker.images.set(IMAGE, { id: "sha256:img1", labels: { [DOCKER_ENGINE_LABEL]: "27.0.1" } });
  docker.dockerAnswers = () => false;
  docker.dockerFailed = () => true;
  const r = await onStart();
  expect(r.dockerInside).toEqual({ engine: true, failed: true });
  const waits = docker.calls.filter(
    (c) =>
      c.op === "execRun" &&
      (c.args[1] as { cmd: string[] }).cmd[2] === DOCKER_INSIDE_ANSWER_CHECK.cmd[2],
  );
  expect(waits).toHaveLength(1);
});

test("an on start whose daemon answers reads on", async () => {
  docker.images.set(IMAGE, { id: "sha256:img1", labels: { [DOCKER_ENGINE_LABEL]: "27.0.1" } });
  expect((await onStart()).dockerInside).toEqual({ engine: true, failed: false });
});

test("re-creates on hash change, starts on match", async () => {
  const first = await mgr.ensure({
    agentId: AGENT,
    ref: "p3dh8vcn",
    image: IMAGE,
    names,
    drive: true,
  });
  await mgr.stop(AGENT, "p3dh8vcn");

  // Same spec: the stopped container is started again, not re-created.
  docker.calls = [];
  const again = await mgr.ensure({
    agentId: AGENT,
    ref: "p3dh8vcn",
    image: IMAGE,
    names,
    drive: true,
  });
  expect(again).toMatchObject({ containerId: first.containerId, action: "started" });
  expect(docker.ops()).not.toContain("create");
  expect(docker.ops()).not.toContain("remove");

  // A rebuilt image (new id) changes the hash: stop + remove + create.
  docker.images.set(IMAGE, { id: "sha256:img2", labels: {} });
  docker.calls = [];
  const re = await mgr.ensure({
    agentId: AGENT,
    ref: "p3dh8vcn",
    image: IMAGE,
    names,
    drive: true,
  });
  expect(re).toEqual({
    containerId: "c2",
    action: "recreated",
    imageId: "sha256:img2",
    image: IMAGE,
    previousImage: IMAGE,
    harnessVersions: {},
  });
  const ops = docker.ops();
  expect(ops.indexOf("stop")).toBeLessThan(ops.indexOf("remove"));
  expect(ops.indexOf("remove")).toBeLessThan(ops.indexOf("create"));
  expect(docker.calls.find((c) => c.op === "stop")?.args).toEqual([first.containerId, 5]);
});

test("a spec-hash change while another process runs keeps the running container; the next start with no other process recreates it", async () => {
  const base = {
    agentId: AGENT,
    ref: "p3dh8vcn",
    image: IMAGE,
    names,
    drive: true,
  };
  const logged: string[] = [];
  mgr = new ContainerManager({
    docker,
    log: { ...log, info: (_: object, msg: string) => logged.push(msg) },
    imageLabels: testImageLabels,
    serverId: testServerId,
  });
  const first = await mgr.ensure(base);
  // A rebuilt image changes the hash; another process of the workspace runs in the container.
  const current = docker.images.get(IMAGE);
  if (!current) throw new Error("the image is seeded");
  docker.images.set("old-tag", { ...current, labels: { ...current.labels } });
  docker.images.set(IMAGE, { id: "sha256:img2", labels: {} });
  docker.calls = [];
  const kept = await mgr.ensure({ ...base, othersLive: true });
  expect(kept).toMatchObject({ containerId: first.containerId, action: "started" });
  expect(docker.ops()).not.toContain("stop");
  expect(docker.ops()).not.toContain("remove");
  expect(docker.ops()).not.toContain("create");
  expect(docker.containers.get(testContainerName("p3dh8vcn"))?.running).toBe(true);
  expect(logged).toContain(
    "container spec changed; another process of the workspace runs, so the running container is kept",
  );
  // It reports the container it kept: the image it runs, not the rebuilt one.
  expect(kept).toMatchObject({ imageId: "sha256:img1", image: IMAGE });
  expect(kept.harnessVersions).toEqual(first.harnessVersions);
  expect(
    docker.calls.filter((c) => c.op === "imageLabel").every((c) => c.args[0] === "sha256:img1"),
  ).toBe(true);

  // No other process: the start re-creates it with the new spec.
  const re = await mgr.ensure(base);
  expect(re).toMatchObject({ action: "recreated", imageId: "sha256:img2" });
  expect(re.containerId).not.toBe(first.containerId);

  // A stopped container (nothing runs in it) is re-created even when another process counts as live.
  await mgr.stop(AGENT, "p3dh8vcn");
  docker.images.set(IMAGE, { id: "sha256:img3", labels: {} });
  expect((await mgr.ensure({ ...base, othersLive: true })).action).toBe("recreated");
});

test("a running container with the same spec is reused without a start", async () => {
  const first = await mgr.ensure({
    agentId: AGENT,
    ref: "p3dh8vcn",
    image: IMAGE,
    names,
    drive: true,
  });
  docker.calls = [];
  const r = await mgr.ensure({
    agentId: AGENT,
    ref: "p3dh8vcn",
    image: IMAGE,
    names,
    drive: true,
  });
  expect(r).toMatchObject({ containerId: first.containerId, action: "started" });
  expect(docker.ops()).not.toContain("create");
  expect(docker.ops()).not.toContain("start");
});

test("ready timeout surfaces the container logs", async () => {
  fakeClock();
  docker.ready = () => false;
  docker.logs = "entrypoint: usermod failed\n";
  const p = mgr.ensure({
    agentId: AGENT,
    ref: "p3dh8vcn",
    image: IMAGE,
    names,
    drive: true,
  });
  const caught = p.catch((e: unknown) => e);
  await until(() => docker.ops().includes("execRun"));
  await vi.advanceTimersByTimeAsync(29_000);
  expect(docker.ops()).not.toContain("logsTail");
  await vi.advanceTimersByTimeAsync(2_000);
  const err = await caught;
  expect(err).toBeInstanceOf(AgentStartError);
  expect((err as Error).message).toContain("entrypoint: usermod failed");
  expect(docker.calls.find((c) => c.op === "logsTail")?.args).toEqual(["c1", 50]);
  // Polled every 200 ms for 30 s.
  const polls = docker.calls.filter((c) => c.op === "execRun").length;
  expect(polls).toBeGreaterThanOrEqual(140);
  expect(polls).toBeLessThanOrEqual(152);
});

test("a container that exits before it is ready fails the start with its logs", async () => {
  fakeClock();
  docker.ready = (c) => {
    c.running = false; // the entrypoint died
    return false;
  };
  docker.logs = "tini: exec failed\n";
  const p = mgr.ensure({
    agentId: AGENT,
    ref: "p3dh8vcn",
    image: IMAGE,
    names,
    drive: true,
  });
  const caught = p.catch((e: unknown) => e);
  await until(() => docker.ops().includes("execRun"));
  await vi.advanceTimersByTimeAsync(1_000);
  const err = await caught;
  expect(err).toBeInstanceOf(AgentStartError);
  expect((err as Error).message).toContain("tini: exec failed");
});

test("a missing image fails the start (the pull runs before, outside ensure)", async () => {
  await expect(
    mgr.ensure({
      agentId: AGENT,
      ref: "p3dh8vcn",
      image: "nope:1",
      names,
      drive: true,
    }),
  ).rejects.toBeInstanceOf(AgentStartError);
  expect(docker.ops()).not.toContain("pull");
});

test("stop, stopIfRunning, isRunning and listOurs", async () => {
  expect(await mgr.stopIfRunning(AGENT, "p3dh8vcn")).toBe(false);
  expect(await mgr.isRunning(AGENT, "p3dh8vcn")).toBe(false);
  const { containerId } = await mgr.ensure({
    agentId: AGENT,
    ref: "p3dh8vcn",
    image: IMAGE,
    names,
    drive: true,
  });
  expect(await mgr.isRunning(AGENT, "p3dh8vcn")).toBe(true);
  expect(await mgr.listOurs()).toEqual([{ id: containerId, agentId: AGENT, running: true }]);
  expect(await mgr.stopIfRunning(AGENT, "p3dh8vcn")).toBe(true);
  expect(docker.calls.at(-1)).toEqual({ op: "stop", args: [containerId, 5] });
  expect(await mgr.stopIfRunning(AGENT, "p3dh8vcn")).toBe(false);
  await mgr.stop(AGENT, "p3dh8vcn"); // a stopped container: no error
  await mgr.stop("ffffffff-none", "ghost"); // no container: no error
  // This server's containers only (spec §6.5).
  expect(docker.calls.filter((c) => c.op === "listByLabel").map((c) => c.args[0])).toEqual([
    `io.brownie.server=${TEST_SERVER_ID}`,
  ]);
});

test("a container stop that never answers is bounded", async () => {
  await mgr.ensure({
    agentId: AGENT,
    ref: "p3dh8vcn",
    image: IMAGE,
    names,
    drive: true,
  });
  docker.stop = () => new Promise<void>(() => {});
  fakeClock();
  const caught = mgr.stop(AGENT, "p3dh8vcn").catch((e: unknown) => e);
  await vi.advanceTimersByTimeAsync(20_000);
  const err = await caught;
  expect(err).toBeInstanceOf(Error);
  expect((err as Error).message).toMatch(/didn't finish within 15 s/);
});

test("a ready check the daemon never answers can't outlast the 30 s deadline", async () => {
  fakeClock();
  docker.execRun = () => new Promise(() => {});
  docker.logs = "still booting\n";
  const caught = mgr
    .ensure({
      agentId: AGENT,
      ref: "p3dh8vcn",
      image: IMAGE,
      names,
      drive: true,
    })
    .catch((e: unknown) => e);
  await until(() => docker.ops().includes("start"));
  await vi.advanceTimersByTimeAsync(31_000);
  const err = await caught;
  expect(err).toBeInstanceOf(AgentStartError);
  expect((err as Error).message).toContain("wasn't ready within 30 s");
  expect((err as Error).message).toContain("still booting");
});

test("a container with the agent's name that Brownie didn't create is never reused, stopped or removed", async () => {
  const name = testContainerName("p3dh8vcn");
  const foreign: Record<string, string>[] = [{}, { "io.brownie.agent-id": "someone-else" }];
  for (const labels of foreign) {
    docker.containers.set(name, {
      id: "foreign",
      name,
      running: true,
      labels: { ...labels, "io.brownie.spec-hash": "copied" },
      opts: {},
    });
    docker.calls = [];
    const msg = `A container named ${name} exists that Brownie didn't create.`;
    await expect(
      mgr.ensure({
        agentId: AGENT,
        ref: "p3dh8vcn",
        image: IMAGE,
        names,
        drive: true,
      }),
    ).rejects.toThrow(msg);
    await expect(mgr.stopIfRunning(AGENT, "p3dh8vcn")).rejects.toThrow(msg);
    await expect(mgr.stop(AGENT, "p3dh8vcn")).rejects.toThrow(msg);
    await expect(mgr.forceRemove(AGENT, "p3dh8vcn")).rejects.toThrow(msg);
    expect(docker.ops()).not.toContain("stop");
    expect(docker.ops()).not.toContain("remove");
    expect(docker.ops()).not.toContain("start");
    expect(docker.ops()).not.toContain("create");
  }
});

test("forceRemove removes the agent's running container with force; a missing one is fine", async () => {
  expect(await mgr.forceRemove(AGENT, "p3dh8vcn")).toBe(false);
  const { containerId } = await mgr.ensure({
    agentId: AGENT,
    ref: "p3dh8vcn",
    image: IMAGE,
    names,
    drive: true,
  });
  expect(await mgr.forceRemove(AGENT, "p3dh8vcn")).toBe(true);
  expect(docker.calls.at(-1)).toEqual({ op: "remove", args: [containerId, { force: true }] });
  expect(docker.containers.size).toBe(0);
});

test("remove (termination) stops a running container, then removes it; a missing one is fine", async () => {
  expect(await mgr.remove(AGENT, "p3dh8vcn")).toBe(false);
  const { containerId } = await mgr.ensure({
    agentId: AGENT,
    ref: "p3dh8vcn",
    image: IMAGE,
    names,
    drive: true,
  });
  docker.calls = [];
  expect(await mgr.remove(AGENT, "p3dh8vcn")).toBe(true);
  expect(docker.calls.filter((c) => c.op !== "findContainer")).toEqual([
    { op: "stop", args: [containerId, 5] },
    { op: "remove", args: [containerId, undefined] }, // not forced: it was stopped first
  ]);
  expect(docker.containers.size).toBe(0);
});

test("remove of a stopped container skips the stop; removeListed removes by id with force", async () => {
  const { containerId } = await mgr.ensure({
    agentId: AGENT,
    ref: "p3dh8vcn",
    image: IMAGE,
    names,
    drive: true,
  });
  await mgr.stop(AGENT, "p3dh8vcn");
  docker.calls = [];
  await mgr.remove(AGENT, "p3dh8vcn");
  expect(docker.ops().filter((op) => op !== "findContainer")).toEqual(["remove"]);

  const again = await mgr.ensure({
    agentId: AGENT,
    ref: "p3dh8vcn",
    image: IMAGE,
    names,
    drive: true,
  });
  expect(again.containerId).not.toBe(containerId);
  docker.calls = [];
  await mgr.removeListed(again.containerId);
  expect(docker.calls).toEqual([{ op: "remove", args: [again.containerId, { force: true }] }]);
  expect(docker.containers.size).toBe(0);
});

test("a removal that never answers is bounded", async () => {
  await mgr.ensure({
    agentId: AGENT,
    ref: "p3dh8vcn",
    image: IMAGE,
    names,
    drive: true,
  });
  await mgr.stop(AGENT, "p3dh8vcn");
  docker.remove = () => new Promise<void>(() => {});
  fakeClock();
  const caught = mgr.remove(AGENT, "p3dh8vcn").catch((e: unknown) => e);
  await vi.advanceTimersByTimeAsync(20_000);
  expect((await caught) as Error).toMatchObject({
    message: expect.stringMatching(/^Removing container .* didn't finish within 15 s\.$/),
  });
});

test("hostPort reads the port published after each start, and it changes across starts", async () => {
  const id = await docker.create({
    name: "browser-t-port",
    Image: IMAGE,
    HostConfig: { PortBindings: { "9410/tcp": [{ HostIp: "127.0.0.1", HostPort: "" }] } },
  });
  expect(await docker.hostPort(id, "9410/tcp")).toBeUndefined();
  await docker.start(id);
  const first = await docker.hostPort(id, "9410/tcp");
  expect(first).toBeGreaterThan(0);
  await docker.stop(id, 1);
  await docker.start(id);
  const second = await docker.hostPort(id, "9410/tcp");
  expect(second).toBeGreaterThan(0);
  expect(second).not.toBe(first);
});

test("fake ensureNetwork never recreates, wait resolves on stop or times out, info reports rootless", async () => {
  await docker.ensureNetwork("n", { iccOff: true });
  const net = docker.networks.get("n");
  await docker.ensureNetwork("n", { iccOff: true });
  expect(docker.networks.get("n")).toBe(net);
  const id = await docker.create({ name: "browser-t-wait", Image: IMAGE });
  expect(await docker.wait(id, 10)).toBe("exited"); // not running
  await docker.start(id);
  expect(await docker.wait(id, 10)).toBe("timeout");
  const w = docker.wait(id, 5000);
  await docker.stop(id, 1);
  expect(await w).toBe("exited");
  expect(await docker.info()).toEqual({
    rootless: false,
    runtimes: ["runc"],
    rootDir: "/var/lib/docker",
  });
});

// ---------- Docker inside (T-11 spec §6.5, §6.7): the start mode in the container spec ----------

test("turning the setting on re-creates the container (hash differs)", async () => {
  const first = await mgr.ensure({
    agentId: AGENT,
    ref: "p3dh8vcn",
    image: IMAGE,
    names,
    drive: true,
  });
  await mgr.stop(AGENT, "p3dh8vcn");
  docker.calls = [];
  const on = await mgr.ensure({
    agentId: AGENT,
    ref: "p3dh8vcn",
    image: IMAGE,
    names,
    drive: true,
    dockerInside: "on",
  });
  expect(on).toMatchObject({ containerId: "c2", action: "recreated" });
  expect(docker.ops().indexOf("remove")).toBeLessThan(docker.ops().indexOf("create"));
  const create = docker.calls.find((c) => c.op === "create")?.args[0] as ContainerCreateOptions;
  expect(create.HostConfig?.Runtime).toBe("sysbox-runc");
  expect(create.Env).toContain("BROWNIE_DOCKER_INSIDE=1");
  expect(create.HostConfig?.Mounts).toContainEqual({
    Type: "volume",
    Source: names.docker,
    Target: "/var/lib/docker",
    ReadOnly: false,
  });
  expect(first.containerId).toBe("c1");

  // Turning it off again re-creates it without the runtime or the data volume.
  docker.calls = [];
  const off = await mgr.ensure({
    agentId: AGENT,
    ref: "p3dh8vcn",
    image: IMAGE,
    names,
    drive: true,
  });
  expect(off.action).toBe("recreated");
  const plain = docker.calls.find((c) => c.op === "create")?.args[0] as ContainerCreateOptions;
  expect(plain.HostConfig?.Runtime).toBeUndefined();
  expect(plain.HostConfig?.Mounts?.map((m) => m.Target)).not.toContain("/var/lib/docker");
});

test("unavailable:unknown: no runtime, no data volume, BROWNIE_DOCKER_INSIDE=unavailable:unknown, never Privileged", async () => {
  await mgr.ensure({
    agentId: AGENT,
    ref: "p3dh8vcn",
    image: IMAGE,
    names,
    drive: true,
    dockerInside: "unavailable:unknown",
  });
  const create = docker.calls.find((c) => c.op === "create")?.args[0] as ContainerCreateOptions;
  expect(create.Env).toContain("BROWNIE_DOCKER_INSIDE=unavailable:unknown");
  expect(create.HostConfig?.Runtime).toBeUndefined();
  expect(create.HostConfig?.Mounts?.map((m) => m.Target)).not.toContain("/var/lib/docker");
  expect(create.HostConfig?.Privileged).toBeUndefined();
});

const readyWaitCase = async (dockerInside: boolean, seconds: number) => {
  fakeClock();
  docker.ready = () => false;
  const p = mgr.ensure({
    agentId: AGENT,
    ref: "p3dh8vcn",
    image: IMAGE,
    names,
    drive: true,
    ...(dockerInside ? { dockerInside: "on" as const } : {}),
  });
  const caught = p.catch((e: unknown) => e);
  await until(() => docker.ops().includes("execRun"));
  await vi.advanceTimersByTimeAsync((seconds - 1) * 1000);
  expect(docker.ops()).not.toContain("logsTail");
  await vi.advanceTimersByTimeAsync(2_000);
  expect(((await caught) as Error).message).toMatch(`wasn't ready within ${seconds} s`);
};

test("a container whose agent never answers fails the start after 30 s, on or not", async () => {
  await readyWaitCase(false, 30);
  vi.useRealTimers();
  docker = new FakeDockerClient();
  docker.images.set(IMAGE, { id: "sha256:img1", labels: {} });
  mgr = new ContainerManager({ docker, log, imageLabels: testImageLabels, serverId: testServerId });
  await readyWaitCase(true, 30);
});
