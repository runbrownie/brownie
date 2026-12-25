import { beforeEach, expect, test } from "vitest";
import { NO_SERVER, WRONG_SERVER } from "../agents/start.ts";
import type { ContainerCreateOptions } from "../runtime/docker/client.ts";
import {
  FakeDockerClient,
  TEST_SERVER_ID,
  testImageLabels,
  testServerId,
} from "../runtime/docker/testing/fake-docker.ts";
import { WorkspaceHosts } from "../runtime/workspace-host.ts";
import {
  FUSE_COMMAND,
  HARDENING_DOCS_URL,
  LAN_FIX,
  LAN_FIX_MAC,
  SSH_FORWARDING_FIX,
  serverAddressCheck,
} from "./checks.ts";
import { ContainerManager } from "./isolation/docker/agent-container.ts";
import { LAN_PROBE_SCRIPT } from "./isolation/docker/server-probe.ts";
import { DockerIsolation } from "./isolation/docker.ts";
import { HostIsolation } from "./isolation/host.ts";
import { sshDockerIsolation } from "./ssh-docker.ts";
import { createFakeRunner, FakeConnection, FakeSshConnection } from "./testing/fake-runner.ts";
import { memoryWorkloadSubnets } from "./testing/memory-subnets.ts";
import type { Runner } from "./types.ts";

const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const IMAGE = "brownie-base:dev";
const d = { serverId: TEST_SERVER_ID, image: IMAGE };

let docker: FakeDockerClient;
let subnets: ReturnType<typeof memoryWorkloadSubnets>;
let runner: Runner;
let connection: FakeConnection;
/**
 * What the machine answers to the checks' commands (`/usr/bin/test -c /dev/fuse`, `-d <root>`, and `findmnt`) and its
 * route table (`/proc/net/route`, undefined when it can't be read).
 */
let machine: { fuse: boolean; propagation: string; roots: string[]; routes?: string };
/** A route table whose default route goes through 192.168.1.1 (little-endian hex `0101A8C0`). */
const ROUTES =
  "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n" +
  "eth0\t00000000\t0101A8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0\n" +
  "eth0\t0001A8C0\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0\n";

function dockerRunner(platform: NodeJS.Platform = "linux"): Runner {
  connection = new FakeConnection({
    docker,
    onRun: (cmd) => {
      const yes = { code: 0, stdout: "", stderr: "" };
      const no = { code: 1, stdout: "", stderr: "" };
      if (cmd[0] === "/usr/bin/findmnt") return { ...yes, stdout: `${machine.propagation}\n` };
      if (cmd.join(" ") === "/usr/bin/test -c /dev/fuse") return machine.fuse ? yes : no;
      if (cmd[0] === "/usr/bin/test" && cmd[1] === "-d")
        return machine.roots.includes(cmd[2] ?? "") ? yes : no;
      return no;
    },
    onReadFile: (path) => (path === "/proc/net/route" ? machine.routes : undefined),
  });
  const isolation = new DockerIsolation({
    runnerId: async () => "test-docker-runner",
    checkImage: IMAGE,
    platform,
    connection,
    containers: new ContainerManager({
      docker,
      log,
      serverId: testServerId,
      imageLabels: testImageLabels,
    }),
    hosts: new WorkspaceHosts(),
    refOf: async () => undefined,
    subnets,
    transport: { commOf: () => "claude", binOf: () => "claude" },
    log,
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
  });
  return { id: "r1", name: "this-machine-docker", connection, isolation };
}

beforeEach(() => {
  docker = new FakeDockerClient();
  docker.images.set(IMAGE, { id: "sha256:img", labels: {} });
  docker.images.set("relay:test", { id: "sha256:relay", labels: {} });
  subnets = memoryWorkloadSubnets();
  machine = {
    fuse: true,
    propagation: "shared",
    roots: ["/var/lib/docker", "/var/lib/containerd", "/var/lib/sysbox"],
    routes: ROUTES,
  };
  runner = dockerRunner();
});

const throwaway = () =>
  docker.calls.find((c) => c.op === "runToExit")?.args[0] as ContainerCreateOptions | undefined;

test("a Docker runner's probe runs bwn in a hardened throwaway on a probe network through the relay", async () => {
  expect(await serverAddressCheck(runner, d)).toEqual({
    id: "server_address",
    name: "Server address",
    status: "ok",
    title: "Server address",
  });
  const probe = throwaway();
  expect(probe).toMatchObject({
    Image: IMAGE,
    User: "1000:1000",
    Cmd: ["/usr/local/bin/bwn", "status", "--server-id", TEST_SERVER_ID],
    HostConfig: {
      NetworkMode: "brownie-abc123-net-probe",
      CapDrop: ["ALL"],
      ReadonlyRootfs: true,
      SecurityOpt: ["no-new-privileges:true"],
    },
  });
  expect(probe?.Env).toContain("BROWNIE_URL=http://brownie:7000");
  // The probe network has its own /28 and the relay joined it with the agents' alias, before the probe ran.
  const created = docker.calls.find(
    (c) => c.op === "networkCreate" && c.args[0] === "brownie-abc123-net-probe",
  );
  expect((created?.args[1] as { subnet?: string } | undefined)?.subnet).toMatch(
    /^10\.213\.0\.\d+\/28$/,
  );
  const ops = docker.calls.map((c) => c.op);
  expect(ops.indexOf("networkConnect")).toBeLessThan(ops.indexOf("runToExit"));
  // Cleaned up: the relay left, the network is gone, its /28 is free.
  expect(ops.indexOf("networkDisconnect")).toBeGreaterThan(ops.indexOf("runToExit"));
  expect(docker.networks.has("brownie-abc123-net-probe")).toBe(false);
  expect(subnets.held.size).toBe(0);
});

test("a probe that finds another server fails the row with the different-server message", async () => {
  docker.helperRun = () => ({ code: 2 });
  expect(await serverAddressCheck(runner, d)).toEqual({
    id: "server_address",
    name: "Server address",
    status: "failed",
    title: `${WRONG_SERVER}.`,
    fix: "Check the server address below.",
  });
  // Even a failed probe leaves nothing behind.
  expect(docker.networks.has("brownie-abc123-net-probe")).toBe(false);
  expect(subnets.held.size).toBe(0);
});

test("a probe with no answer, or one that couldn't run, fails the row with the can't-reach message", async () => {
  docker.helperRun = () => ({ code: 1 });
  expect(await serverAddressCheck(runner, d)).toMatchObject({
    status: "failed",
    title: `${NO_SERVER}.`,
  });
  // A bwn that doesn't know `--server-id` exits 0 with the plain status, naming no server: no answer either.
  docker.helperRun = () => ({ code: 0, stdout: "Server: http://brownie:7000\n" });
  expect(await serverAddressCheck(runner, d)).toMatchObject({ title: `${NO_SERVER}.` });
  // Docker failed the probe container: the probe couldn't run, which reads as no answer.
  docker.helperRun = () => {
    throw new Error("the daemon hung up");
  };
  expect(await serverAddressCheck(runner, d)).toMatchObject({ title: `${NO_SERVER}.` });
  expect(subnets.held.size).toBe(0);
});

test("a Host runner's probe is a curl through the connection to the address its agents use", async () => {
  const runs: string[][] = [];
  let answer = JSON.stringify({ version: "1", serverId: TEST_SERVER_ID });
  const connection = new FakeConnection({
    endpoint: { kind: "tcp", host: "127.0.0.1", port: 3001 },
    onRun: (cmd) => {
      runs.push(cmd);
      return { code: 0, stdout: answer, stderr: "" };
    },
  });
  const isolation = new HostIsolation({
    connection,
    store: { agentByIdSystem: async () => undefined, listAgents: async () => [] },
    bwnDir: "/nonexistent/bin",
    drive: {
      url: "http://127.0.0.1:7070",
      tokens: { workload: () => "t" },
      mindmountBin: "/nonexistent/mindmount",
    },
  });
  const host: Runner = { id: "r2", name: "this-machine-host", connection, isolation };
  expect((await serverAddressCheck(host, d)).status).toBe("ok");
  expect(runs[0]?.[0]).toBe("/usr/bin/curl");
  expect(runs[0]?.at(-1)).toBe("http://127.0.0.1:3001/api/status");
  answer = JSON.stringify({ version: "1", serverId: "another" });
  expect(await serverAddressCheck(host, d)).toMatchObject({ title: `${WRONG_SERVER}.` });
  answer = "not json";
  expect(await serverAddressCheck(host, d)).toMatchObject({ title: `${NO_SERVER}.` });
});

test("the row maps what the isolation answers, and a probe that throws reads as no answer", async () => {
  const fake = createFakeRunner({ isolation: "docker", name: "r" });
  expect((await serverAddressCheck(fake, d)).status).toBe("ok");
  fake.isolation.serverProbe = "different";
  expect(await serverAddressCheck(fake, d)).toMatchObject({ title: `${WRONG_SERVER}.` });
  fake.isolation.serverProbe = new Error("boom");
  expect(await serverAddressCheck(fake, d)).toMatchObject({ title: `${NO_SERVER}.` });
});

// Runners spec §9.4 and §13.3: This machine (Docker)'s rows, the LAN probe and private storage.

/** The container a probe of this kind ran (`brownie-abc123-probe-<what>`), as Docker was asked to create it. */
const probeRun = (what: string) =>
  docker.calls
    .filter((c) => c.op === "runToExit")
    .map((c) => c.args[0] as ContainerCreateOptions)
    .find((o) => o.name === `brownie-abc123-probe-${what}`);
const rowOf = async (id: string) => (await runner.isolation.check()).find((r) => r.id === id);

/**
 * The LAN probe's output: for each target it was given (`/bin/sh -c SCRIPT sh <host:port>…`), the line curl's run
 * prints, `<target> <exit code> <time_connect>`, from what `answer` says that target does (default: dropped). A
 * target answered undefined prints nothing.
 */
type LanAnswer = "timeout" | "refused" | "reached" | "error" | undefined;
const LINE: Record<Exclude<LanAnswer, undefined>, string> = {
  timeout: "28 0.000000",
  refused: "7 0.000000",
  // A listener that says nothing: connected, then the session ran out its time.
  reached: "28 0.000412",
  error: "6 0.000000",
};
function lanRun(answer: (target: string) => LanAnswer = () => "timeout", delayMs = 0) {
  return (opts: ContainerCreateOptions) => {
    if (opts.name !== "brownie-abc123-probe-lan") return undefined;
    const targets = (opts.Cmd ?? []).slice(4);
    const stdout = targets
      .map((t) => {
        const a = answer(t);
        return a ? `${t} ${LINE[a]}\n` : "";
      })
      .join("");
    return { code: 0, stdout, delayMs };
  };
}
/** The probe network's bridge gateway, as the probe was given it. */
const bridgeTarget = () => probeRun("lan")?.Cmd?.[4] ?? "";

test("a refused probe connection warns LAN not blocked", async () => {
  docker.helperRun = lanRun((t) => (t.endsWith(":1") ? "refused" : "timeout"));
  expect(await rowOf("lan")).toEqual({
    id: "lan",
    name: "LAN",
    status: "warning",
    title: "LAN not blocked",
    fix: LAN_FIX,
    link: { text: "Self-hosting → Hardening", url: HARDENING_DOCS_URL },
  });
  // The probe: hardened, on the brn-named probe network, one script connecting to the bridge gateway on port 1, the
  // machine's default-route gateway on 53 and 80, and the metadata address, all at once.
  const probe = probeRun("lan");
  expect(probe).toMatchObject({
    Image: IMAGE,
    User: "1000:1000",
    HostConfig: {
      NetworkMode: "brownie-abc123-net-probe",
      CapDrop: ["ALL"],
      ReadonlyRootfs: true,
      SecurityOpt: ["no-new-privileges:true"],
    },
  });
  expect(probe?.Cmd?.slice(0, 4)).toEqual(["/bin/sh", "-c", LAN_PROBE_SCRIPT, "sh"]);
  expect(LAN_PROBE_SCRIPT).toContain("/usr/bin/curl ");
  const created = docker.calls.find(
    (c) => c.op === "networkCreate" && c.args[0] === "brownie-abc123-net-probe",
  );
  const subnet = (created?.args[1] as { subnet: string; options: Record<string, string> }) ?? {};
  const gateway = subnet.subnet.replace(/\.(\d+)\/28$/, (_, n) => `.${Number(n) + 1}`);
  expect(probe?.Cmd?.slice(4)).toEqual([
    `${gateway}:1`,
    "192.168.1.1:53",
    "192.168.1.1:80",
    "169.254.169.254:80",
  ]);
  expect(connection.reads).toEqual(["/proc/net/route"]);
  expect(subnet.options["com.docker.network.bridge.name"]).toMatch(/^brn[0-9a-f]{10}$/);
  // Nothing is left: the network is gone and its /28 is free.
  expect(docker.networks.has("brownie-abc123-net-probe")).toBe(false);
  expect(subnets.held.size).toBe(0);
  // A connection the gateway accepts, or a probe with no reading, doesn't show the rules are in either.
  docker.helperRun = lanRun((t) => (t.endsWith(":1") ? "reached" : "timeout"));
  expect((await rowOf("lan"))?.status).toBe("warning");
  docker.helperRun = lanRun((t) => (t.endsWith(":1") ? "error" : "timeout"));
  expect((await rowOf("lan"))?.status).toBe("warning");
  docker.helperRun = lanRun((t) => (t.endsWith(":1") ? undefined : "timeout"));
  expect((await rowOf("lan"))?.status).toBe("warning");
});

test("a probe timeout on every target passes", async () => {
  docker.helperRun = lanRun();
  expect(await rowOf("lan")).toEqual({ id: "lan", name: "LAN", status: "ok", title: "LAN" });
  expect(probeRun("lan")?.Cmd).toHaveLength(8);
  expect(docker.networks.has("brownie-abc123-net-probe")).toBe(false);
  expect(subnets.held.size).toBe(0);
});

// A host whose INPUT chain drops everything gives the bridge gateway's timeout while forwarded traffic goes out.
test("the default-route gateway refusing alone warns", async () => {
  docker.helperRun = lanRun((t) => (t === "192.168.1.1:80" ? "refused" : "timeout"));
  expect(await rowOf("lan")).toMatchObject({ status: "warning", title: "LAN not blocked" });
  docker.helperRun = lanRun((t) => (t === "192.168.1.1:53" ? "reached" : "timeout"));
  expect(await rowOf("lan")).toMatchObject({ status: "warning", title: "LAN not blocked" });
});

test("the metadata address connecting alone warns", async () => {
  docker.helperRun = lanRun((t) => (t === "169.254.169.254:80" ? "reached" : "timeout"));
  expect(await rowOf("lan")).toMatchObject({ status: "warning", title: "LAN not blocked" });
  expect(bridgeTarget()).toMatch(/^10\.213\.0\.\d+:1$/);
});

test("with no default route, the probe skips the gateway and the rest decides", async () => {
  machine.routes = ROUTES.split("\n")
    .filter((l) => !l.includes("\t00000000\t0101A8C0"))
    .join("\n");
  docker.helperRun = lanRun();
  expect(await rowOf("lan")).toEqual({ id: "lan", name: "LAN", status: "ok", title: "LAN" });
  expect(probeRun("lan")?.Cmd?.slice(5)).toEqual(["169.254.169.254:80"]);
  // A route table it can't read is no default route either.
  machine.routes = undefined;
  docker.calls.length = 0;
  expect(await rowOf("lan")).toEqual({ id: "lan", name: "LAN", status: "ok", title: "LAN" });
  expect(probeRun("lan")?.Cmd?.slice(5)).toEqual(["169.254.169.254:80"]);
});

test("a storage root others can traverse warns and names the folder", async () => {
  // Docker's storage root is elsewhere here, and the machine has no Sysbox folder.
  docker.rootDir = "/srv/docker";
  machine.roots = ["/srv/docker", "/var/lib/containerd"];
  docker.helperRun = (opts) =>
    opts.name === "brownie-abc123-probe-storage" ? { stdout: "/check/1\n" } : undefined;
  expect(await rowOf("storage_private")).toEqual({
    id: "storage_private",
    name: "Docker storage",
    status: "warning",
    title: "Other users on this machine can open Docker's storage: /var/lib/containerd.",
    fix: "Remove their access:",
    command: "sudo chmod o-rwx /var/lib/containerd",
  });
  // The helper: nobody, hardened, no network, each root that exists bound read-only on its own.
  const helper = probeRun("storage");
  expect(helper).toMatchObject({
    Image: IMAGE,
    User: "65534:65534",
    Entrypoint: ["/bin/sh", "-c", expect.any(String), "sh"],
    Cmd: ["/check/0", "/check/1"],
    Env: ["PATH=/usr/sbin:/usr/bin:/sbin:/bin"],
    HostConfig: {
      NetworkMode: "none",
      CapDrop: ["ALL"],
      ReadonlyRootfs: true,
      SecurityOpt: ["no-new-privileges:true"],
    },
  });
  expect(helper?.HostConfig?.Binds).toBeUndefined();
  expect(helper?.HostConfig?.Mounts).toEqual([
    expect.objectContaining({
      Type: "bind",
      Source: "/srv/docker",
      Target: "/check/0",
      ReadOnly: true,
    }),
    expect.objectContaining({
      Type: "bind",
      Source: "/var/lib/containerd",
      Target: "/check/1",
      ReadOnly: true,
    }),
  ]);
  // Every root private passes.
  docker.helperRun = () => ({ stdout: "" });
  expect(await rowOf("storage_private")).toEqual({
    id: "storage_private",
    name: "Docker storage",
    status: "ok",
    title: "Docker storage",
  });
});

test("two checks at once run the storage probe one at a time", async () => {
  // The probe's container has one name: a second probe at once would remove the first's as a leftover.
  let running = 0;
  let most = 0;
  docker.helperRun = async (opts) => {
    if (opts.name !== "brownie-abc123-probe-storage") return {};
    running += 1;
    most = Math.max(most, running);
    await new Promise((r) => setImmediate(r));
    running -= 1;
    return { stdout: "" };
  };

  const [a, b] = await Promise.all([runner.isolation.check(), runner.isolation.check()]);

  expect(most).toBe(1);
  for (const rows of [a, b])
    expect(rows.find((r) => r.id === "storage_private")).toMatchObject({ status: "ok" });
});

test("the shared-root row names the machine and says the fix must be repeated after a reboot", async () => {
  expect(await rowOf("shared_root")).toEqual({
    id: "shared_root",
    name: "Shared mounts",
    status: "ok",
    title: "Shared mounts",
  });
  machine.propagation = "private";
  expect(await rowOf("shared_root")).toEqual({
    id: "shared_root",
    name: "Shared mounts",
    status: "failed",
    title:
      "The root folder (/) on this machine isn't a shared mount, so agents can't see the drive.",
    fix: "Make it shared:",
    command: "sudo mount --make-rshared /",
    commandNote: "(again after each reboot)",
  });
});

test("check rows keep the spec's order whatever their status", async () => {
  const order = ["fuse", "shared_root", "storage_private", "sysbox", "server_address", "lan"];
  // Everything passes, the slow probes last to answer.
  docker.runtimes = ["runc", "sysbox-runc"];
  docker.helperRun = (opts) => lanRun(undefined, 30)(opts) ?? { code: 0 };
  const ok = await runner.isolation.check();
  expect(ok.map((r) => r.id)).toEqual(order);
  expect(ok.every((r) => r.status === "ok")).toBe(true);
  // Everything fails or warns, the first rows' probes now the slow ones.
  machine = { fuse: false, propagation: "private", roots: ["/var/lib/docker"] };
  docker.runtimes = ["runc"];
  docker.helperRun = (opts) =>
    opts.name === "brownie-abc123-probe-storage"
      ? { stdout: "/check/0\n", delayMs: 30 }
      : (lanRun(() => "refused")(opts) ?? { code: 7 });
  const bad = await runner.isolation.check();
  expect(bad.map((r) => r.id)).toEqual(order);
  expect(bad.map((r) => r.status)).toEqual([
    "failed",
    "failed",
    "warning",
    "warning",
    "failed",
    "warning",
  ]);
  // The name leads a row whatever its status; a warning or failed row's title is its sentence.
  const names = ["FUSE", "Shared mounts", "Docker storage", "Sysbox", "Server address", "LAN"];
  expect(ok.map((r) => r.name)).toEqual(names);
  expect(bad.map((r) => r.name)).toEqual(names);
  expect(bad[0]).toMatchObject({ title: "This machine has no /dev/fuse.", command: FUSE_COMMAND });
  expect(bad[3]).toMatchObject({
    title: "No Sysbox: agents here can't use Docker inside.",
    link: { text: "How to install Sysbox" },
  });
});

test("on macOS the LAN row is always the Mac warning", async () => {
  runner = dockerRunner("darwin");
  docker.runtimes = ["runc", "sysbox-runc"];
  // A probe would time out (the rules' answer), but none runs: the row is the Mac warning whatever the VM does.
  docker.helperRun = () => ({ code: 28 });
  const rows = await runner.isolation.check();
  expect(rows.map((r) => r.id)).toEqual(["sysbox", "server_address", "lan"]);
  expect(rows.at(-1)).toEqual({
    id: "lan",
    name: "LAN",
    status: "warning",
    title: "LAN not blocked",
    fix: LAN_FIX_MAC,
  });
  expect(LAN_FIX_MAC).toBe(
    "Agents here can reach your local network and this Mac. Docker on macOS can't block it; use a Linux machine for that.",
  );
  // No LAN or storage probe ran, and nothing was read of the Mac's own mounts.
  expect(probeRun("lan")).toBeUndefined();
  expect(probeRun("storage")).toBeUndefined();
  expect(connection.runs).toEqual([]);
  expect(connection.reads).toEqual([]);
});

test("This machine (Host) checks its server address", async () => {
  const host = new HostIsolation({
    connection: new FakeConnection({
      endpoint: { kind: "tcp", host: "127.0.0.1", port: 3001 },
      onRun: () => ({ code: 0, stdout: JSON.stringify({ serverId: TEST_SERVER_ID }), stderr: "" }),
    }),
    store: { agentByIdSystem: async () => undefined, listAgents: async () => [] },
    bwnDir: "/nonexistent/bin",
    drive: {
      url: "http://127.0.0.1:7070",
      tokens: { workload: () => "t" },
      mindmountBin: "/nonexistent/mindmount",
    },
    serverId: testServerId,
  });
  expect(await host.check()).toEqual([
    { id: "server_address", name: "Server address", status: "ok", title: "Server address" },
  ]);
});

// Runners spec §13.3: an SSH Docker runner's rows (design C4 as ruled; CPO clarification 54 for SSH forwarding).

const SSH_ORDER = [
  "connection",
  "linux",
  "docker",
  "ssh_forwarding",
  "fuse",
  "shared_root",
  "storage_private",
  "sysbox",
  "server_address",
  "lan",
  "plain_http",
];
let ssh: FakeSshConnection;

/** gpu-box, reached as ubuntu, its machine answering as `machine` says and Linux to `uname -s`. */
function sshDockerRunner(
  serverAddress: { mode: "tunnel" } | { mode: "typed"; url: string } = { mode: "tunnel" },
): Runner {
  ssh = new FakeSshConnection({
    docker,
    onRun: (cmd) => {
      const yes = { code: 0, stdout: "", stderr: "" };
      const no = { code: 1, stdout: "", stderr: "" };
      if (cmd.join(" ") === "uname -s") return { ...yes, stdout: "Linux\n" };
      if (cmd[0] === "/usr/bin/findmnt") return { ...yes, stdout: `${machine.propagation}\n` };
      if (cmd.join(" ") === "/usr/bin/test -c /dev/fuse") return machine.fuse ? yes : no;
      if (cmd[0] === "/usr/bin/test" && cmd[1] === "-d")
        return machine.roots.includes(cmd[2] ?? "") ? yes : no;
      return no;
    },
    onReadFile: (path) => (path === "/proc/net/route" ? machine.routes : undefined),
  });
  const runner = { id: "r-gpu", name: "gpu-box", user: "ubuntu", serverAddress, connection: ssh };
  const isolation = sshDockerIsolation(runner, {
    containers: (on) =>
      new ContainerManager({
        docker: on,
        log,
        serverId: testServerId,
        imageLabels: testImageLabels,
      }),
    hosts: new WorkspaceHosts(),
    refOf: async () => undefined,
    subnets: () => subnets,
    transport: { commOf: () => "claude", binOf: () => "claude" },
    log,
    checkImage: IMAGE,
    drive: {
      tokens: { workload: () => "t" },
      generationOf: async () => 0,
      mountImage: "mount:test",
      relayImage: "relay:test",
    },
  });
  return { id: runner.id, name: runner.name, connection: ssh, isolation };
}

test("an SSH Docker runner's check rows run in the spec's order", async () => {
  docker.runtimes = ["runc", "sysbox-runc"];
  docker.helperRun = (opts) => lanRun(undefined, 30)(opts) ?? { code: 0 };
  const gpu = sshDockerRunner();

  const ok = await gpu.isolation.check();

  expect(ok.map((r) => r.id)).toEqual(SSH_ORDER);
  expect(ok.every((r) => r.status === "ok")).toBe(true);
  expect(ok.map((r) => r.name)).toEqual([
    "Connection",
    "Linux",
    "Docker",
    "SSH forwarding",
    "FUSE",
    "Shared mounts",
    "Docker storage",
    "Sysbox",
    "Server address",
    "LAN",
    "Plain http",
  ]);
  // The server-address probe went through the relay on the runner's Docker, bound to the tunnel's sockets and run as
  // the SSH user's ids read on the host.
  const relay = docker.calls.find(
    (c) => c.op === "create" && (c.args[0] as { name?: string }).name === "brownie-abc123-relay",
  )?.args[0] as ContainerCreateOptions & { User: string };
  expect(relay.User).toBe("1001:1002");
  expect(relay.HostConfig?.Mounts?.map((m) => m.Source)).toEqual([
    "/home/ubuntu/.brownie/run/abc123/drive.sock",
    "/home/ubuntu/.brownie/run/abc123/agent.sock",
  ]);

  // Every row that can fail or warn does, and they name the runner, in the same order.
  machine = { fuse: false, propagation: "private", roots: ["/var/lib/docker"] };
  docker.runtimes = ["runc"];
  docker.helperRun = (opts) =>
    opts.name === "brownie-abc123-probe-storage"
      ? { stdout: "/check/0\n" }
      : (lanRun(() => "refused")(opts) ?? { code: 7 });
  const typed = sshDockerRunner({ mode: "typed", url: "http://brownie.lan:8080" });
  // The drive's forward was refused: the relay can't be made, so the server can't be reached either.
  ssh.tunnel = { ok: false, reason: "refused" };
  const bad = await typed.isolation.check();
  expect(bad.map((r) => r.id)).toEqual(SSH_ORDER);
  expect(bad.map((r) => r.status)).toEqual([
    "ok",
    "ok",
    "ok",
    "failed",
    "failed",
    "failed",
    "warning",
    "warning",
    "failed",
    "warning",
    "warning",
  ]);
  expect(bad.find((r) => r.id === "fuse")?.title).toBe("gpu-box has no /dev/fuse.");
  expect(bad.find((r) => r.id === "shared_root")?.title).toBe(
    "The root folder (/) on gpu-box isn't a shared mount, so agents can't see the drive.",
  );
  expect(bad.find((r) => r.id === "storage_private")?.title).toBe(
    "Other users on gpu-box can open Docker's storage: /var/lib/docker.",
  );
});

test("a user without docker.sock access fails the Docker row with the usermod fix", async () => {
  const gpu = sshDockerRunner();
  docker.down = new Error("(HTTP code 403) unexpected - permission denied");

  const rows = await gpu.isolation.check();

  expect(rows.find((r) => r.id === "docker")).toEqual({
    id: "docker",
    name: "Docker",
    status: "failed",
    title: "ubuntu can't use Docker.",
    fix: "Add ubuntu to the docker group:",
    command: "sudo usermod -aG docker ubuntu",
    commandNote: ", then reconnect.",
  });
  // The rows that need Docker are left out; those read through the connection still run, in order.
  expect(rows.map((r) => r.id)).toEqual([
    "connection",
    "linux",
    "docker",
    "ssh_forwarding",
    "fuse",
    "shared_root",
    "plain_http",
  ]);
  expect(docker.ops().filter((op) => op !== "info")).toEqual([]);
  // A socket forward that fails (no client for Docker) fails it the same way.
  docker.down = undefined;
  ssh.dockerNow = undefined;
  expect((await gpu.isolation.check()).find((r) => r.id === "docker")).toMatchObject({
    status: "failed",
    title: "ubuntu can't use Docker.",
  });
});

test("a host that refuses socket forwarding fails the SSH forwarding row, in typed mode too", async () => {
  const forwarding = {
    id: "ssh_forwarding",
    name: "SSH forwarding",
    status: "failed",
    title: "gpu-box doesn't allow socket forwarding.",
    fix: SSH_FORWARDING_FIX,
  };
  expect(SSH_FORWARDING_FIX).toBe(
    "Set `AllowStreamLocalForwarding yes` in /etc/ssh/sshd_config and reload sshd. Brownie needs it for the drive, even with a typed server address.",
  );
  for (const address of [
    { mode: "tunnel" as const },
    { mode: "typed" as const, url: "https://brownie.example.com" },
  ]) {
    const gpu = sshDockerRunner(address);
    // The drive's forward failed (with a typed address it is the only one made).
    ssh.tunnel = { ok: false, reason: "streamlocal-forward refused" };
    expect((await gpu.isolation.check()).find((r) => r.id === "ssh_forwarding")).toEqual(
      forwarding,
    );
  }
});

test("a typed http server address warns plain http; https and the tunnel pass", async () => {
  const plain = async (address: { mode: "tunnel" } | { mode: "typed"; url: string }) =>
    (await sshDockerRunner(address).isolation.check()).find((r) => r.id === "plain_http");

  expect(await plain({ mode: "typed", url: "http://10.0.0.9:8080" })).toEqual({
    id: "plain_http",
    name: "Plain http",
    status: "warning",
    title: "The server address uses http.",
    fix: "Traffic between agents and Brownie isn't encrypted on the network. Use https, or the tunnel.",
  });
  expect(await plain({ mode: "typed", url: "https://brownie.example.com" })).toMatchObject({
    status: "ok",
    title: "Plain http",
  });
  expect(await plain({ mode: "tunnel" })).toMatchObject({ status: "ok" });
});

test("an SSH Docker runner that isn't connected, or isn't Linux, shows those rows alone", async () => {
  const gpu = sshDockerRunner();
  ssh.setState({ state: "unreachable", reason: "Can't connect to gpu-box." });
  expect(await gpu.isolation.check()).toEqual([
    { id: "connection", name: "Connection", status: "failed", title: "Can't connect to gpu-box." },
  ]);
  expect(docker.calls).toEqual([]);
});

const REGISTRY_ARGS = {
  bins: {
    claude: { host: "/x/claude", docker: "/x/claude" },
    codex: { host: "/x/codex", docker: "/x/codex" },
    antigravity: { host: "/x/agy", docker: "/x/agy" },
  },
  image: {
    docker: { imageId: async () => undefined, imageLabel: async () => undefined },
    ref: "x",
  },
};

test("an SSH Host probes each harness by its binary name: the Antigravity row runs agy --version", async () => {
  const { buildHarnessRegistry } = await import("../harnesses/index.ts");
  const { harnessChecks, harnessInstalls } = await import("./checks.ts");
  const ran: string[][] = [];
  const connection = {
    run: async (argv: string[]) => {
      ran.push(argv);
      return { code: argv[0] === "claude" ? 0 : 127, stdout: "", stderr: "" };
    },
  };

  const rows = await harnessChecks(
    connection,
    harnessInstalls(buildHarnessRegistry(REGISTRY_ARGS)),
    "or",
  );

  expect(ran).toEqual([
    ["claude", "--version"],
    ["codex", "--version"],
    ["agy", "--version"],
  ]);
  expect(rows.find((r) => r.id === "harness_antigravity")).toEqual({
    id: "harness_antigravity",
    name: "Antigravity",
    status: "warning",
    title: "Antigravity isn't installed for or.",
    fix: "Agents here can't use Antigravity.",
  });
});

test("with no harness installed, every row fails", async () => {
  const { harnessChecks } = await import("./checks.ts");
  const connection = {
    run: async () => ({ code: 127, stdout: "", stderr: "" }),
  };

  const rows = await harnessChecks(
    connection,
    [
      { id: "claude", bin: "claude" },
      { id: "codex", bin: "codex" },
      { id: "antigravity", bin: "agy" },
    ],
    "or",
  );

  expect(rows.map((r) => r.status)).toEqual(["failed", "failed", "failed"]);
});
