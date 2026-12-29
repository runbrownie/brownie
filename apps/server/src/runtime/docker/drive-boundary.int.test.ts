import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import path from "node:path";
import Docker from "dockerode";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { type AclEntry, httpDriveClient } from "../../drive/client.ts";
import { driveIssuer } from "../../drive/issuer.ts";
import { MOUNT_IMAGE } from "../../drive/mount-config.ts";
import { type DriveSocket, startDriveSocket } from "../../drive/socket-pipe.ts";
import { DriveTokens, subjectOf } from "../../drive/tokens.ts";
import { ThisMachineConnection } from "../../runners/connection/this-machine.ts";
import { ContainerManager } from "../../runners/isolation/docker/agent-container.ts";
import {
  AGENT_USER,
  LABEL_SERVER,
  ROOT_EXEC_ENV,
} from "../../runners/isolation/docker/container-spec.ts";
import {
  AGENT_RELAY_URL,
  DRIVE_RELAY_PORT,
  driveNetworkName,
  relayName,
} from "../../runners/isolation/docker/relay.ts";
import { DockerIsolation } from "../../runners/isolation/docker.ts";
import {
  answersAgent,
  driveTokenHeader,
  driveTokensSeen,
  plantDriveTokens,
} from "../../runners/testing/drive-boundary.ts";
import { memoryWorkloadSubnets } from "../../runners/testing/memory-subnets.ts";
import type { Workload, WorkloadSpec } from "../../runners/types.ts";
import { sid6 } from "../../settings/team-settings.ts";
import { WorkspaceHosts } from "../workspace-host.ts";
import { dockerodeClient } from "./client.ts";

/**
 * Projects rest on this: a Docker agent holds no drive token and can't reach the drive's API, so its mount is its only
 * way in, and the mount makes no links. Against a real daemon and a real mindmount, with the gates, images and cleanup of `docker.int.test.ts`.
 */

const url = process.env.BROWNIE_DRIVE_URL;
const secret = process.env.BROWNIE_SECRET_KEY;
const enabled =
  process.env.BROWNIE_DOCKER_TESTS === "1" &&
  process.env.BROWNIE_DRIVE_TESTS === "1" &&
  !!url &&
  !!secret;

const BASE_IMAGE = process.env.BROWNIE_TEST_BASE_IMAGE ?? "brownie-base:test";
const RELAY_IMAGE = process.env.BROWNIE_TEST_RELAY_IMAGE ?? "brownie-relay:test";
const PREFIX = process.env.BROWNIE_CONTAINER_PREFIX ?? "bwn-int";
const SHARE_ROOT = "/var/lib/docker/brownie-share";

const serverId = randomUUID();
const ownerId = randomUUID();
const ref = `it${randomBytes(4).toString("hex")}`;
const dk = new Docker();
const docker = dockerodeClient(dk);
const hosts = new WorkspaceHosts();
const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

let socket: DriveSocket | undefined;
let socketDir = "";
let agentServer: Server | undefined;
let isolation: DockerIsolation;
let tokens: DriveTokens;
let drive: ReturnType<typeof httpDriveClient>;
let workload: Workload;
/** A test failed: `afterAll` prints every container's logs before it removes them (CI keeps nothing else). */
let failed = false;

const owner = { ownerId, ownerRef: ref };
const spec: WorkloadSpec = {
  ...owner,
  agentId: ownerId,
  image: BASE_IMAGE,
  dockerInside: "off",
  env: {},
  driveToken: "",
};

/** A command in the agent container as the agent, collected. */
const asAgent = (cmd: string) =>
  docker.execRun(workload.containerId as string, {
    cmd: ["/bin/sh", "-c", cmd],
    user: AGENT_USER,
    env: ROOT_EXEC_ENV,
  });

/** The workload's mount container. */
const sidecarId = async () => {
  const [c] = await dk.listContainers({
    filters: { name: [`${PREFIX}-${sid6(serverId)}-mount-${ref}`] },
  });
  if (!c) throw new Error("no sidecar");
  return c.Id;
};

describe.skipIf(!enabled)("a Docker agent and the drive's token, API and links", () => {
  beforeAll(async () => {
    tokens = new DriveTokens(driveIssuer(secret as string));
    drive = httpDriveClient({ url: url as string, token: (o) => tokens.admin(o) });
    // The agent's own folder, readable and writable by its workload token (generation 0).
    await drive.setAcl(`/agents/${ref}`, [
      { principal: `user:${subjectOf(ownerId, 0)}`, write: true },
    ]);
    socketDir = mkdtempSync(path.join(tmpdir(), "bwn-int-drive-"));
    socket = await startDriveSocket({
      socketPath: path.join(socketDir, "drive.sock"),
      driveUrl: url as string,
    });
    // In place of the agent listener: it answers anything, at the one address the agent may reach.
    const agentSocket = path.join(socketDir, "agent.sock");
    agentServer = createServer((_req, res) => res.end("ok"));
    await new Promise<void>((r) => agentServer?.listen(agentSocket, r));
    const driveSocket = socket.path;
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
        shareRoot: SHARE_ROOT,
      }),
      hosts,
      refOf: async (id) => (id === ownerId ? ref : undefined),
      subnets: memoryWorkloadSubnets(),
      transport: { commOf: () => "claude", binOf: () => "claude" },
      log,
      drive: {
        tokens,
        generationOf: async () => 0,
        mountImage: MOUNT_IMAGE,
      },
      relay: {
        image: RELAY_IMAGE,
        drivePort: Number(new URL(url as string).port) || 80,
        agentPort: () => 0,
        ends: () => ({
          driveSocket,
          agentSocket,
          serverUid: process.getuid?.() ?? 0,
          serverGid: process.getgid?.() ?? 0,
        }),
      },
    });
  }, 120_000);

  beforeEach(({ onTestFailed }) => {
    onTestFailed(() => {
      failed = true;
    });
  });

  afterAll(async () => {
    const byServer = { label: [`${LABEL_SERVER}=${serverId}`] };
    if (failed)
      for (const c of await dk.listContainers({ all: true, filters: byServer })) {
        const logs = await docker.logsTail(c.Id, 200).catch((e) => `(no logs: ${e})`);
        console.error(`--- ${c.Names.join(",")} (${c.State}: ${c.Status})\n${logs}`);
      }
    // First, while its containers and volumes still name it: this unmounts and deletes the share folder.
    await isolation?.remove(owner).catch(() => {});
    for (const c of await dk.listContainers({ all: true, filters: byServer }))
      await dk
        .getContainer(c.Id)
        .remove({ force: true })
        .catch(() => {});
    for (const v of (await dk.listVolumes({ filters: byServer })).Volumes ?? [])
      await dk
        .getVolume(v.Name)
        .remove()
        .catch(() => {});
    for (const n of await dk.listNetworks({ filters: byServer }))
      await dk
        .getNetwork(n.Id)
        .remove()
        .catch(() => {});
    // The server's own share parent, empty by now: rmdir only, as root in the mount image, nothing else bound.
    await docker
      .runToExit(
        {
          Image: MOUNT_IMAGE,
          User: "0:0",
          Entrypoint: ["/bin/rmdir", "--ignore-fail-on-non-empty", `/s/${sid6(serverId)}`],
          Env: [...ROOT_EXEC_ENV],
          Labels: { [LABEL_SERVER]: serverId },
          HostConfig: { Binds: [`${SHARE_ROOT}:/s`], NetworkMode: "none", CapDrop: ["ALL"] },
        },
        30_000,
      )
      .catch(() => {});
    await drive?.removeFolder(`/agents/${ref}`).catch(() => {});
    await socket?.close();
    agentServer?.closeAllConnections();
    agentServer?.close();
    if (socketDir) rmSync(socketDir, { recursive: true, force: true });
  }, 180_000);

  test("the agent finds no drive token in files, nor in the environment or command line of a process", async () => {
    hosts.acquire(ownerId, ownerId);
    workload = await isolation.ensure(spec, new AbortController().signal);
    const header = driveTokenHeader(tokens);
    const sidecar = await sidecarId();
    const held = await docker.execRun(sidecar, {
      cmd: ["/bin/grep", "-c", header, "/run/mm/token"],
      user: "0:0",
      env: ROOT_EXEC_ENV,
    });
    expect(held.stdout.trim()).toBe("1");

    expect(await driveTokensSeen(asAgent, header)).toEqual([]);
    // The search does find one in each kind of place it looks.
    const planted = await plantDriveTokens(asAgent, header);
    expect((await driveTokensSeen(asAgent, header)).sort()).toEqual(planted.sort());
  }, 240_000);

  test("the agent can't reach the drive's API at any IPv4 address of the drive, its relay, its mount or this machine", async () => {
    const containers = await dk.listContainers({
      filters: { label: [`${LABEL_SERVER}=${serverId}`] },
    });
    // The drive's own container: the one behind the port this machine reaches it on.
    const urlPort = Number(new URL(url as string).port);
    const driveContainers = (await dk.listContainers()).filter((c) =>
      c.Ports.some((p) => p.PublicPort === urlPort),
    );
    const drivePorts = new Set(
      driveContainers.flatMap((c) =>
        c.Ports.filter((p) => p.PublicPort === urlPort).map((p) => p.PrivatePort),
      ),
    );
    const addressesOf = (c: Docker.ContainerInfo) =>
      Object.values(c.NetworkSettings.Networks)
        .map((n) => n.IPAddress)
        .filter(Boolean);
    const driveIps = driveContainers.flatMap(addressesOf);
    expect(driveIps).not.toEqual([]);
    // The drive answers this machine at each of them.
    for (const ip of driveIps)
      for (const port of drivePorts)
        expect((await fetch(`http://${ip}:${port}/ready`)).status, `${ip}:${port}`).toBe(200);

    const others = containers.filter((c) => c.Id !== workload.containerId);
    const driveNet = driveNetworkName(sid6(serverId), PREFIX);
    const relay = others.find((c) => c.Names.includes(`/${relayName(sid6(serverId), PREFIX)}`));
    const relayIp = relay?.NetworkSettings.Networks[driveNet]?.IPAddress;
    expect(relayIp).toBeTruthy();
    const sidecar = await sidecarId();
    const mountIps = others.filter((c) => c.Id === sidecar).flatMap(addressesOf);
    expect(mountIps).not.toEqual([]);

    const ips = new Set<string>();
    for (const c of [...driveContainers, ...others])
      for (const n of Object.values(c.NetworkSettings.Networks)) {
        if (n.IPAddress) ips.add(n.IPAddress);
        if (n.Gateway) ips.add(n.Gateway);
      }
    for (const list of Object.values(networkInterfaces()))
      for (const i of list ?? []) if (i.family === "IPv4") ips.add(i.address);
    expect([...ips]).toEqual(expect.arrayContaining([relayIp, ...driveIps, ...mountIps]));
    const hostsTried = [...ips, "drive", "brownie", "host.docker.internal", "172.17.0.1"];
    // The relay's agent half answers the same probe, so these are refusals.
    expect(
      await answersAgent(
        asAgent,
        hostsTried,
        [DRIVE_RELAY_PORT, urlPort, ...drivePorts],
        `${AGENT_RELAY_URL}/ready`,
      ),
    ).toEqual([]);
    // The drive does answer its mount, and this machine: the refusals are the agent's.
    const viaMount = await docker.execRun(sidecar, {
      cmd: ["/bin/grep", "-x", "reachable: yes", "/mnt/shared/fs/.mindmount/status"],
      user: "0:0",
      env: ROOT_EXEC_ENV,
    });
    expect(viaMount.code).toBe(0);
    expect((await fetch(`${url}/ready`)).status).toBe(200);
  }, 120_000);

  test("`ln -s` is refused on the agent's mount: in /shared, in a project's folder and in its own", async () => {
    const project = `/shared/t-${ref}`;
    const me: AclEntry[] = [{ principal: `user:${subjectOf(ownerId, 0)}`, write: true }];
    await drive.setAcl("/shared", []);
    await drive.setAcl(project, me);
    await drive.write(`${project}/plan.md`, Buffer.from("plan"));
    try {
      const at = "/home/agent/brownie";
      await expect
        .poll(async () => (await asAgent(`cat ${at}${project}/plan.md`)).stdout, { timeout: 5000 })
        .toBe("plan");
      const own = `/agents/${ref}`;
      for (const [dir, to] of [
        ["/shared", own],
        ["/shared", project],
        [project, own],
        [own, project],
      ] as const) {
        const made = await asAgent(`ln -s ${at}${to} ${at}${dir}/link-${ref} 2>&1`);
        expect(made.code, `${dir}: ${made.stdout}`).toBe(1);
        expect(made.stdout).toMatch(/Permission denied|Operation not permitted/);
      }
      // A file written after them, in the folders it may write in, arrives; no link has.
      for (const dir of [project, own]) {
        expect((await asAgent(`echo x > ${at}${dir}/file`)).code).toBe(0);
        await expect
          .poll(async () => (await drive.read(`${dir}/file`))?.body.toString(), { timeout: 10_000 })
          .toBe("x\n");
      }
      for (const dir of ["/shared", project, own])
        expect((await drive.list(dir)).map((e) => e.name)).not.toContain(`link-${ref}`);
    } finally {
      await drive.removeFolder(project);
    }
  }, 120_000);
});
