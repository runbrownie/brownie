import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { type DriveSocket, startDriveSocket } from "../drive/socket-pipe.ts";
import { startAgentListener } from "../mcp/listener.ts";
import { AgentTokens } from "../mcp/tokens.ts";
import { dockerodeClient } from "../runtime/docker/client.ts";
import { WorkspaceHosts } from "../runtime/workspace-host.ts";
import { sid6 as sid6Of } from "../settings/team-settings.ts";
import { ThisMachineConnection } from "./connection/this-machine.ts";
import { ContainerManager } from "./isolation/docker/agent-container.ts";
import {
  AGENT_USER,
  IMAGE_BWN,
  IMAGE_MISE_SHIMS,
  ROOT_EXEC_ENV,
  workloadNames,
} from "./isolation/docker/container-spec.ts";
import { ensureWorkloadNetwork, removeWorkloadNetwork } from "./isolation/docker/networks.ts";
import {
  driveNetworkName,
  joinRelay,
  leaveRelay,
  type RelayInputs,
  relayName,
} from "./isolation/docker/relay.ts";
import { DockerIsolation } from "./isolation/docker.ts";
import { memoryWorkloadSubnets } from "./testing/memory-subnets.ts";

/**
 * The relay against a real daemon (runners spec §9.2): two agent networks and the drive network, the relay on all
 * three, the agent listener on its unix socket and a stand-in drive behind the drive socket. Gated:
 * `BROWNIE_DOCKER_TESTS=1`. The relay image is `BROWNIE_TEST_RELAY_IMAGE` (default `brownie-relay:test`, built from
 * `images/relay`); it also stands in for the agents and the sidecar, since it has socat and a shell. The /28s come from
 * `BROWNIE_AGENT_SUBNETS` (default `10.213.0.0/16`). Everything it creates is named `<BROWNIE_CONTAINER_PREFIX>-<sid6>-…`
 * (default prefix `bwn-int`) under a fresh server id, and removed by name afterwards. One agent workload runs from
 * `BROWNIE_TEST_BASE_IMAGE` (default `brownie-base:test`) through `DockerIsolation`, stopped and started again.
 */
const enabled = process.env.BROWNIE_DOCKER_TESTS === "1";
const RELAY_IMAGE = process.env.BROWNIE_TEST_RELAY_IMAGE ?? "brownie-relay:test";
const PREFIX = process.env.BROWNIE_CONTAINER_PREFIX ?? "bwn-int";
const POOL = process.env.BROWNIE_AGENT_SUBNETS ?? "10.213.0.0/16";
const BASE_IMAGE = process.env.BROWNIE_TEST_BASE_IMAGE ?? "brownie-base:test";

const log = {
  fatal() {},
  trace() {},
  silent() {},
  level: "info",
  info() {},
  warn() {},
  error() {},
  debug() {},
  child() {
    return log;
  },
} as never;

const serverId = randomUUID();
const sid6 = sid6Of(serverId);
const base = `${PREFIX}-${sid6}`;
/** `none` is made and removed by the test of a relay with nothing to leave. */
const net = { a: `${base}-net-a`, b: `${base}-net-b`, none: `${base}-net-none` };
const box = {
  a: `${base}-agent-a`,
  b: `${base}-agent-b`,
  sidecar: `${base}-mount-a`,
  // An agent on A's network that holds NET_ADMIN in its own network namespace, as a Docker-inside agent does.
  router: `${base}-router-a`,
};
const docker = dockerodeClient();
const subnets = memoryWorkloadSubnets(POOL);
/** The workload `DockerIsolation` runs (its own ledger, so the stand-ins' /28s don't count). */
const agentC = { ownerId: randomUUID(), ownerRef: "c" };
const agentSubnets = memoryWorkloadSubnets(POOL);
const names = workloadNames({ sid6, ref: agentC.ownerRef, prefix: PREFIX });
let isolation: DockerIsolation | undefined;

let dir: string;
let drive: Server;
let driveSocket: DriveSocket;
let listener: Awaited<ReturnType<typeof startAgentListener>>;
let inputs: RelayInputs;
const ids: Record<keyof typeof box, string> = { a: "", b: "", sidecar: "", router: "" };
/** The relay's own address on each of its networks. */
let relayOn: Record<string, string> = {};
/** Each agent container's address on its own network. */
const agentIp: Record<"a" | "b", string> = { a: "", b: "" };

/** A shell line in one of the stand-ins, as its own user; the exit code and what it printed. */
const sh = (id: string, line: string) =>
  docker.execRun(id, { cmd: ["/bin/sh", "-c", line], user: "" });
/** Whether a TCP connection from the container to host:port opens (3 s at most). */
const connects = async (id: string, host: string, port: number) =>
  (await sh(id, `/usr/bin/socat -u /dev/null TCP:${host}:${port},connect-timeout=3`)).code === 0;

/**
 * A long-running stand-in on one network, from the relay image: no capabilities, as the image's user. `netAdmin` runs
 * it as root with NET_ADMIN alone, so it can change its own routes.
 */
async function standIn(
  name: string,
  network: string,
  cmd: string[],
  o: { netAdmin?: boolean } = {},
): Promise<string> {
  const id = await docker.create({
    name,
    Image: RELAY_IMAGE,
    Entrypoint: cmd,
    ...(o.netAdmin ? { User: "0:0" } : {}),
    HostConfig: {
      NetworkMode: network,
      CapDrop: ["ALL"],
      ...(o.netAdmin ? { CapAdd: ["NET_ADMIN"] } : {}),
      SecurityOpt: ["no-new-privileges:true"],
    },
  });
  await docker.start(id);
  return id;
}

describe.skipIf(!enabled)("the relay on a real daemon", () => {
  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "bwn-relay-int-"));
    // The drive's stand-in, behind the drive socket as in production.
    drive = createServer((_req, res) => res.end("drive-ok"));
    await new Promise<void>((r) => drive.listen(0, "127.0.0.1", r));
    const drivePort = (drive.address() as { port: number }).port;
    driveSocket = await startDriveSocket({
      socketPath: path.join(dir, "run", "drive.sock"),
      driveUrl: `http://127.0.0.1:${drivePort}`,
    });
    // The agent listener on its socket alone: no TCP bind, so nothing reaches it but through the relay.
    listener = await startAgentListener({
      hosts: [],
      port: 0,
      allowedSources: [],
      socketPath: path.join(dir, "run", "agent.sock"),
      version: "int",
      serverId: async () => serverId,
      tokens: new AgentTokens(),
      isEnded: async () => false,
      mcp: async () => new Response("{}"),
      secrets: async () => ({ ok: true, secrets: [] }),
      gitCredential: async () => undefined,
      harnessHook: () => undefined,
      log,
    });
    inputs = {
      sid6,
      prefix: PREFIX,
      serverId,
      serverUid: process.getuid?.() ?? 0,
      serverGid: process.getgid?.() ?? 0,
      driveSocket: driveSocket.path,
      drivePort,
      agentSocket: listener.socketPath as string,
      agentPort: listener.port,
      image: RELAY_IMAGE,
      platform: "linux",
    };
    for (const k of ["a", "b"] as const)
      await ensureWorkloadNetwork(docker, subnets, {
        ownerId: k,
        sid6,
        ref: k,
        name: net[k],
        labels: {},
      });
    await joinRelay(docker, { ...inputs, network: net.a });
    await joinRelay(docker, { ...inputs, network: net.b });
    const relay = await docker.findContainer(relayName(sid6, PREFIX));
    if (!relay) throw new Error("no relay");
    relayOn = await docker.containerNetworks(relay.id);

    ids.a = await standIn(box.a, net.a, ["/bin/sleep", "infinity"]);
    // Agent B serves a port of its own, which agent A must not reach.
    ids.b = await standIn(box.b, net.b, [
      "/usr/bin/socat",
      "TCP-LISTEN:8080,fork,reuseaddr",
      "SYSTEM:echo agent-b",
    ]);
    ids.sidecar = await standIn(box.sidecar, driveNetworkName(sid6, PREFIX), [
      "/bin/sleep",
      "infinity",
    ]);
    ids.router = await standIn(box.router, net.a, ["/bin/sleep", "infinity"], { netAdmin: true });
    for (const k of ["a", "b"] as const)
      agentIp[k] = (await docker.containerNetworks(ids[k]))[net[k]] ?? "";
  }, 180_000);

  afterAll(async () => {
    // The agent workload first (its container, volumes and network), then the stand-ins and the relay by name.
    await isolation?.remove(agentC, { force: true }).catch(() => undefined);
    const c = await docker.findContainer(names.container).catch(() => undefined);
    if (c) await docker.remove(c.id, { force: true }).catch(() => undefined);
    await docker.networkRemove(names.network).catch(() => undefined);
    for (const name of [box.a, box.b, box.sidecar, box.router, relayName(sid6, PREFIX)]) {
      const c = await docker.findContainer(name).catch(() => undefined);
      if (c) await docker.remove(c.id, { force: true }).catch(() => undefined);
    }
    for (const name of [net.a, net.b, net.none, driveNetworkName(sid6, PREFIX)])
      await docker.networkRemove(name).catch(() => undefined);
    await listener?.close();
    await driveSocket?.close();
    await new Promise<void>((r) => (drive ? drive.close(() => r()) : r()));
    if (dir) rmSync(dir, { recursive: true, force: true });
  }, 120_000);

  test("the relay offers 7000 only on agent networks and 7070 only on the drive network", async () => {
    const driveNet = driveNetworkName(sid6, PREFIX);
    expect(Object.keys(relayOn).sort()).toEqual([driveNet, net.a, net.b].sort());

    // Each agent reaches the listener at brownie:7000, and it is this server's.
    for (const k of ["a", "b"] as const) {
      const r = await sh(ids[k], "/usr/bin/wget -q -T 5 -O - http://brownie:7000/api/status");
      expect(r.code, `agent ${k}: ${r.stdout}`).toBe(0);
      expect(JSON.parse(r.stdout)).toEqual({ version: "int", serverId });
    }
    // The sidecar reaches the drive at drive:7070.
    const d = await sh(ids.sidecar, "/usr/bin/wget -q -T 5 -O - http://drive:7070/");
    expect(d.code, d.stdout).toBe(0);
    expect(d.stdout).toBe("drive-ok");

    // 7070 isn't offered on an agent network, nor 7000 on the drive network.
    expect(await connects(ids.a, relayOn[net.a] as string, 7070)).toBe(false);
    expect(await connects(ids.b, relayOn[net.b] as string, 7070)).toBe(false);
    expect(await connects(ids.sidecar, relayOn[driveNet] as string, 7000)).toBe(false);
    // The ports that are offered do open, so the refusals above are the binds, not a dead relay.
    expect(await connects(ids.a, relayOn[net.a] as string, 7000)).toBe(true);
    expect(await connects(ids.sidecar, relayOn[driveNet] as string, 7070)).toBe(true);
  }, 60_000);

  test("an agent can't reach another agent or the drive network through the relay", async () => {
    const driveNet = driveNetworkName(sid6, PREFIX);
    // B's own port answers on B's network.
    expect(await connects(ids.b, agentIp.b, 8080)).toBe(true);
    // From A: B itself, the relay's address on B's network, and the relay's on the drive network all fail.
    expect(await connects(ids.a, agentIp.b, 8080)).toBe(false);
    expect(await connects(ids.a, relayOn[net.b] as string, 7000)).toBe(false);
    expect(await connects(ids.a, relayOn[driveNet] as string, 7070)).toBe(false);
    // `drive` is no name on an agent network.
    expect(await connects(ids.a, "drive", 7070)).toBe(false);
    expect((await sh(ids.a, "/usr/bin/wget -q -T 5 -O - http://drive:7070/")).code).not.toBe(0);
  }, 60_000);

  test("an agent that routes through the relay reaches neither the drive nor another agent's network", async () => {
    const driveNet = driveNetworkName(sid6, PREFIX);
    const via = relayOn[net.a] as string;
    const subnetB = (await docker.networkInfo(net.b))?.subnet as string;
    // Its own routes: the relay's drive address, and B's whole /28, by way of the relay's address on A's network.
    const route = await sh(
      ids.router,
      `/sbin/ip route add ${relayOn[driveNet]}/32 via ${via} && /sbin/ip route add ${subnetB} via ${via}`,
    );
    expect(route.code, route.stdout).toBe(0);
    // What it gets back over HTTP: the relay may take a connection before it checks the source, then closes it.
    const get = (url: string) => sh(ids.router, `/usr/bin/wget -q -T 5 -O - ${url}`);
    // The relay still serves it at brownie:7000, so the refusals below are the relay's, not a broken route.
    expect((await get(`http://${via}:7000/api/status`)).code).toBe(0);

    const drive = await get(`http://${relayOn[driveNet]}:7070/`);
    expect(drive.stdout).not.toContain("drive-ok");
    expect(drive.code).not.toBe(0);
    expect((await get(`http://${relayOn[net.b]}:7000/api/status`)).code).not.toBe(0);
    expect(await connects(ids.router, agentIp.b, 8080)).toBe(false);
  }, 60_000);

  test("the relay leaving a network that doesn't exist, one it isn't on, or the same one twice is done", async () => {
    const leave = (network: string) =>
      leaveRelay(docker, { sid6, prefix: PREFIX, serverId, network });
    const name = net.none;
    const relay = await docker.findContainer(relayName(sid6, PREFIX));
    const before = Object.keys(await docker.containerNetworks(relay?.id as string)).sort();
    await expect(leave(name)).resolves.toBeUndefined();
    await docker.ensureNetwork(name, { iccOff: false });
    try {
      await expect(leave(name)).resolves.toBeUndefined();
      await joinRelay(docker, { ...inputs, network: name });
      expect(Object.keys(await docker.containerNetworks(relay?.id as string))).toContain(name);
      await leave(name);
      await docker.networkRemove(name);
      await expect(leave(name)).resolves.toBeUndefined();
      // Only that network: the relay is still on all the others.
      expect(Object.keys(await docker.containerNetworks(relay?.id as string)).sort()).toEqual(
        before,
      );
    } finally {
      // The relay may still be on it after a failure, which would keep the network.
      await docker.networkDisconnect(relay?.id as string, name).catch(() => undefined);
      await docker.networkRemove(name).catch(() => undefined);
    }
  }, 60_000);

  test("the relay leaves an agent network, which can then be removed, and the other keeps working", async () => {
    await leaveRelay(docker, { sid6, prefix: PREFIX, serverId, network: net.a });
    // Agent A's containers are still on it: take them away first, as a workload's removal does.
    await docker.remove(ids.a, { force: true });
    await docker.remove(ids.router, { force: true });
    await removeWorkloadNetwork(docker, subnets, { ownerId: "a", name: net.a });
    const relay = await docker.findContainer(relayName(sid6, PREFIX));
    expect(Object.keys(await docker.containerNetworks(relay?.id as string))).not.toContain(net.a);
    const r = await sh(ids.b, "/usr/bin/wget -q -T 5 -O - http://brownie:7000/api/status");
    expect(r.code).toBe(0);
    // Its listener on that address is gone with it.
    const left = await sh(
      relay?.id as string,
      `/bin/ps -o args | /bin/grep -F "bind=${relayOn[net.a]}," | /bin/grep -v grep; true`,
    );
    expect(left.stdout).toBe("");
  }, 60_000);

  test("a stopped workload gives its network and /28 back, and its next start makes them again", async () => {
    const hosts = new WorkspaceHosts();
    isolation = new DockerIsolation({
      runnerId: async () => "test-docker-runner",
      connection: new ThisMachineConnection({ docker, agentPort: () => 0 }),
      containers: new ContainerManager({
        docker,
        log,
        imageLabels: () => ({
          claude: "io.brownie.claude.version",
          codex: "io.brownie.codex.version",
          antigravity: "io.brownie.agy.version",
        }),
        serverId: async () => serverId,
        prefix: PREFIX,
      }),
      hosts,
      refOf: async (id) => (id === agentC.ownerId ? agentC.ownerRef : undefined),
      subnets: agentSubnets,
      transport: { commOf: () => "claude", binOf: () => "claude" },
      relay: {
        image: RELAY_IMAGE,
        drivePort: inputs.drivePort,
        agentPort: () => inputs.agentPort,
        ends: () => ({
          driveSocket: inputs.driveSocket,
          agentSocket: inputs.agentSocket,
          serverUid: inputs.serverUid,
          serverGid: inputs.serverGid,
        }),
      },
      platform: "linux",
    });
    const spec = {
      ...agentC,
      agentId: agentC.ownerId,
      image: BASE_IMAGE,
      dockerInside: "off" as const,
      env: {},
      driveToken: "",
    };
    const reachesBrownie = async (id: string) => {
      const r = await docker.execRun(id, {
        cmd: ["/usr/bin/curl", "-sf", "-m", "5", "http://brownie:7000/api/status"],
        user: AGENT_USER,
        env: ROOT_EXEC_ENV,
      });
      return r.code === 0 && JSON.parse(r.stdout).serverId === serverId;
    };
    const relayId = async () => (await docker.findContainer(relayName(sid6, PREFIX)))?.id as string;

    hosts.acquire(agentC.ownerId, agentC.ownerId);
    const first = await isolation.ensure(spec, new AbortController().signal);
    const id = first.containerId as string;
    const cidr = agentSubnets.held.get(agentC.ownerId);
    expect((await docker.networkInfo(names.network))?.subnet).toBe(cidr);
    expect(await reachesBrownie(id)).toBe(true);

    // The last process out (a hibernate): the container stops, and its network and /28 go.
    expect(await isolation.stop(agentC, agentC.ownerId)).toEqual({ container: "stopped" });
    expect((await docker.findContainer(names.container))?.running).toBe(false);
    expect(await docker.networkInfo(names.network)).toBeUndefined();
    expect(agentSubnets.held.has(agentC.ownerId)).toBe(false);
    expect(Object.keys(await docker.containerNetworks(id))).toEqual([]);
    expect(Object.keys(await docker.containerNetworks(await relayId()))).not.toContain(
      names.network,
    );

    // The wake: the same container (nothing re-created) on its network again, reaching Brownie through the relay.
    hosts.acquire(agentC.ownerId, agentC.ownerId);
    const again = await isolation.ensure(spec, new AbortController().signal);
    expect(again.containerId).toBe(id);
    expect(again.container).toMatchObject({ action: "started" });
    expect((await docker.networkInfo(names.network))?.subnet).toBe(
      agentSubnets.held.get(agentC.ownerId),
    );
    expect(Object.keys(await docker.containerNetworks(id))).toEqual([names.network]);
    expect(await reachesBrownie(id)).toBe(true);

    // The base image's `bwn` runs on the image's Node, found through the agent's PATH: a start's server-address check
    // (as the agent, in the workload) and the runner's probe (a throwaway, through the relay) both pass.
    const check = await isolation.runAsAgent(
      again,
      [IMAGE_BWN, "status", "--server-id", serverId],
      { env: { BROWNIE_URL: "http://brownie:7000" }, timeoutMs: 15_000 },
    );
    expect(check).toMatchObject({ code: 0 });
    expect(check.stdout).toContain(serverId);
    expect(await isolation.probeServer({ serverId, image: BASE_IMAGE })).toBe("match");

    // The shims folder and everything under the image's mise are root's, and nothing there is the agent's to write.
    const owner = await docker.execRun(id, {
      cmd: ["/usr/bin/stat", "-c", "%u:%g %a", IMAGE_MISE_SHIMS],
      user: "0",
      env: ROOT_EXEC_ENV,
    });
    expect(owner.stdout.trim()).toBe("0:0 755");
    const notRoots = await docker.execRun(id, {
      cmd: ["/usr/bin/find", "/usr/local/share/mise", "!", "-user", "0", "-print", "-quit"],
      user: "0",
      env: ROOT_EXEC_ENV,
    });
    expect(notRoots).toMatchObject({ code: 0, stdout: "" });
    const writable = await docker.execRun(id, {
      cmd: ["/usr/bin/find", "/usr/local/share/mise", "-writable", "-print", "-quit"],
      user: AGENT_USER,
      env: ROOT_EXEC_ENV,
    });
    expect(writable).toMatchObject({ code: 0, stdout: "" });
  }, 180_000);
});
