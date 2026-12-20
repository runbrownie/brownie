import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ContainerCreateOptions } from "../runtime/docker/client.ts";
import {
  FakeDockerClient,
  testImageLabels,
  testServerId,
} from "../runtime/docker/testing/fake-docker.ts";
import { WorkspaceHosts } from "../runtime/workspace-host.ts";
import { SshConnection } from "./connection/ssh.ts";
import { ContainerManager } from "./isolation/docker/agent-container.ts";
import { workloadNames } from "./isolation/docker/container-spec.ts";
import { MOUNT_HEALTH_MS } from "./isolation/docker.ts";
import { relayUpstream, sshDockerIsolation } from "./ssh-docker.ts";
import { FakeSshConnection } from "./testing/fake-runner.ts";
import { memoryWorkloadSubnets } from "./testing/memory-subnets.ts";
import type { WorkloadSpec } from "./types.ts";

const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const IMAGE = "brownie-base:dev";
const OWNER = { ownerId: "agent-owner", ownerRef: "p3dh8vcn" };
const SPEC: WorkloadSpec = {
  ...OWNER,
  agentId: OWNER.ownerId,
  image: IMAGE,
  dockerInside: "off",
  env: {},
  driveToken: "",
};
const names = workloadNames({ sid6: "abc123", ref: OWNER.ownerRef });
const RELAY = "brownie-abc123-relay";
const RUN = "/home/ubuntu/.brownie/run/abc123";

let docker: FakeDockerClient;
let hosts: WorkspaceHosts;
let ssh: FakeSshConnection;

beforeEach(() => {
  docker = new FakeDockerClient();
  docker.images.set(IMAGE, { id: "sha256:img", labels: {} });
  docker.images.set("mount:test", { id: "sha256:mm", labels: {} });
  docker.images.set("relay:test", { id: "sha256:relay", labels: {} });
  hosts = new WorkspaceHosts();
});
afterEach(() => {
  vi.useRealTimers();
});

/** gpu-box's isolation, reached as ubuntu; its files are read with `cat` through `run`, as `SshConnection` does. */
function gpuBox(
  serverAddress: { mode: "tunnel" } | { mode: "typed"; url: string } = { mode: "tunnel" },
) {
  ssh = new FakeSshConnection({
    docker,
    onRun: (cmd) => {
      const [bin, dashes, file] = cmd;
      const text = bin === "/bin/cat" && dashes === "--" ? docker.hostFile(file ?? "") : undefined;
      return text === undefined
        ? { code: 1, stdout: "", stderr: "No such file" }
        : { code: 0, stdout: text, stderr: "" };
    },
  });
  // The machine's files come through the SSH run, as on a real runner: never read here.
  ssh.readFile = SshConnection.prototype.readFile;
  let minted = 0;
  return sshDockerIsolation(
    { id: "r-gpu", name: "gpu-box", user: "ubuntu", serverAddress, connection: ssh },
    {
      containers: (on) =>
        new ContainerManager({
          docker: on,
          log,
          serverId: testServerId,
          imageLabels: testImageLabels,
        }),
      hosts,
      refOf: async (id) => (id === OWNER.ownerId ? OWNER.ownerRef : undefined),
      subnets: () => memoryWorkloadSubnets(),
      transport: { commOf: () => "claude", binOf: () => "claude" },
      log,
      mountReadyMs: 1_000,
      drive: {
        tokens: { workload: (id, g) => `token-${id}-g${g}-${++minted}` },
        generationOf: async () => 0,
        mountImage: "mount:test",
        relayImage: "relay:test",
      },
    },
  );
}

const relayCreates = () =>
  docker.calls
    .filter((c) => c.op === "create" && (c.args[0] as { name?: string }).name === RELAY)
    .map((c) => c.args[0] as ContainerCreateOptions & { User: string });
const listeners = () =>
  docker.calls
    .filter((c) => c.op === "execDetached")
    .map((c) => (c.args[1] as { cmd: string[] }).cmd);
const tokenWrites = () =>
  docker.calls.filter(
    (c) =>
      c.op === "execRun" &&
      (c.args[1] as { cmd: string[] }).cmd.join(" ").includes("/run/mm/token"),
  );

test("the uid maps are read on the remote through cat", async () => {
  // Even when this server runs on macOS: the runner is Linux, so its /proc is read, never the container's own maps.
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "darwin" });
  try {
    const iso = gpuBox();
    docker.idMap = () => "         0     165536      65536\n"; // Sysbox's user namespace
    hosts.acquire(OWNER.ownerId, OWNER.ownerId);
    const w = await iso.ensure(SPEC, new AbortController().signal);

    const pid = await docker.containerPid(w.containerId as string);
    expect(ssh.runs).toEqual([
      ["/usr/bin/readlink", `/proc/${pid}/ns/user`],
      ["/bin/cat", "--", `/proc/${pid}/uid_map`],
      ["/bin/cat", "--", `/proc/${pid}/gid_map`],
    ]);
    expect(docker.calls.some((c) => c.op === "idMapsInContainer")).toBe(false);
    // What the host's maps said: the agent's 1000 shifted by Sysbox, not this machine's own ids.
    const sidecar = docker.calls.find(
      (c) => c.op === "create" && (c.args[0] as { name?: string }).name === names.mount,
    )?.args[0] as ContainerCreateOptions;
    expect(sidecar.Cmd).toEqual(expect.arrayContaining(["--uid", "166536", "--gid", "166536"]));
  } finally {
    if (platform) Object.defineProperty(process, "platform", platform);
  }
});

test("on SSH the relay runs as the SSH user's ids, read on the remote", async () => {
  const iso = gpuBox();
  hosts.acquire(OWNER.ownerId, OWNER.ownerId);
  await iso.ensure(SPEC, new AbortController().signal);

  const [relay] = relayCreates();
  // The ids the connection read with `id -u` and `id -g` on the host when it connected.
  expect(relay?.User).toBe("1001:1002");
  expect(relay?.HostConfig?.Mounts?.map((m) => [m.Source, m.Target])).toEqual([
    [`${RUN}/drive.sock`, "/run/brownie/drive.sock"],
    [`${RUN}/agent.sock`, "/run/brownie/agent.sock"],
  ]);
  expect(listeners()).toEqual([
    [
      "/usr/bin/socat",
      expect.stringMatching(/^TCP-LISTEN:7000,fork,reuseaddr,bind=/),
      "UNIX-CONNECT:/run/brownie/agent.sock",
    ],
  ]);
});

test("a typed address sends the agent half there, and the drive still through the tunnel", async () => {
  expect(relayUpstream("https://brownie.example.com")).toEqual({
    kind: "typed",
    host: "brownie.example.com",
    port: 443,
    tls: true,
  });
  expect(relayUpstream("http://[fd00::1]:8080")).toEqual({
    kind: "typed",
    host: "fd00::1",
    port: 8080,
    tls: false,
  });
  const iso = gpuBox({ mode: "typed", url: "https://brownie.example.com" });
  hosts.acquire(OWNER.ownerId, OWNER.ownerId);
  await iso.ensure(SPEC, new AbortController().signal);

  expect(relayCreates()[0]?.HostConfig?.Mounts?.map((m) => m.Source)).toEqual([
    `${RUN}/drive.sock`,
  ]);
  expect(listeners()[0]?.[2]).toBe(
    "OPENSSL:brownie.example.com:443,verify=1,cafile=/etc/ssl/certs/ca-certificates.crt",
  );
});

test("a start on a runner whose tunnel was refused fails, and nothing of the agent is made", async () => {
  const iso = gpuBox();
  ssh.tunnel = { ok: false, reason: "streamlocal-forward refused" };
  hosts.acquire(OWNER.ownerId, OWNER.ownerId);

  await expect(iso.ensure(SPEC, new AbortController().signal)).rejects.toThrow(
    "The reverse tunnel failed: streamlocal-forward refused",
  );
  expect(docker.containers.has(names.container)).toBe(false);
});

test("after a reconnect the relay is made again on the new tunnel and listens on the awake agents' networks", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const iso = gpuBox();
  hosts.acquire(OWNER.ownerId, OWNER.ownerId);
  await iso.ensure(SPEC, new AbortController().signal);
  const before = docker.containers.get(RELAY)?.id;
  expect(relayCreates()).toHaveLength(1);
  expect(tokenWrites()).toHaveLength(1);

  // The link drops: no client for Docker, and the mount's checks wait.
  ssh.setState({ state: "unreachable", reason: "Can't reach gpu-box." });
  ssh.dockerNow = undefined;
  await vi.advanceTimersByTimeAsync(MOUNT_HEALTH_MS * 2);
  docker.calls = [];

  // Back, with a new tunnel (new socket files) and a new client.
  ssh.id = "tunnel-2";
  ssh.dockerNow = docker;
  ssh.setState({ state: "ready" });
  await vi.waitFor(() => expect(listeners()).toHaveLength(1));

  // A new relay, bound to the new sockets, listening again on the agent's network.
  expect(relayCreates()).toHaveLength(1);
  expect(docker.containers.get(RELAY)?.id).not.toBe(before);
  expect(Object.keys(docker.containers.get(RELAY)?.networks ?? {})).toContain(names.network);
  expect(listeners()[0]).toEqual([
    "/usr/bin/socat",
    expect.stringMatching(/^TCP-LISTEN:7000,fork,reuseaddr,bind=/),
    "UNIX-CONNECT:/run/brownie/agent.sock",
  ]);
  // The mount's checks go to the new client: a mount that lost its token gets it written again.
  docker.restart(docker.containers.get(names.mount)?.id as string);
  await vi.advanceTimersByTimeAsync(MOUNT_HEALTH_MS);
  expect(tokenWrites()).toHaveLength(1);

  // Nothing awake: a reconnect makes no relay.
  await iso.stop(OWNER, OWNER.ownerId);
  docker.calls = [];
  ssh.setState({ state: "unreachable", reason: "Can't reach gpu-box." });
  ssh.setState({ state: "ready" });
  await Promise.resolve();
  expect(relayCreates()).toEqual([]);
});
