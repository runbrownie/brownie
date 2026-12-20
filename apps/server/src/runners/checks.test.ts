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
  serverAddressCheck,
} from "./checks.ts";
import { ContainerManager } from "./isolation/docker/agent-container.ts";
import { LAN_PROBE_SCRIPT } from "./isolation/docker/server-probe.ts";
import { DockerIsolation } from "./isolation/docker.ts";
import { HostIsolation } from "./isolation/host.ts";
import { createFakeRunner, FakeConnection } from "./testing/fake-runner.ts";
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
      driveSocket: "/nonexistent/drive.sock",
      drivePort: 7070,
      agentSocket: "/nonexistent/agent.sock",
      agentPort: () => 3001,
      serverUid: 1000,
      serverGid: 1000,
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
