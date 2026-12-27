import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Docker from "dockerode";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { httpDriveClient } from "../../drive/client.ts";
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
import { DockerIsolation } from "../../runners/isolation/docker.ts";
import { memoryWorkloadSubnets } from "../../runners/testing/memory-subnets.ts";
import type { Workload, WorkloadSpec } from "../../runners/types.ts";
import { sid6 } from "../../settings/team-settings.ts";
import { WorkspaceHosts } from "../workspace-host.ts";
import { dockerodeClient } from "./client.ts";

/**
 * A Docker workload against a real daemon and a real mindmount (spec §7.5, §8.1): the base image built locally, the
 * relay's drive half, the sidecar, the share folder and its cleanup, through `DockerIsolation` and the dockerode
 * adapter. Gated: `BROWNIE_DOCKER_TESTS=1` with the drive's own gate (`BROWNIE_DRIVE_TESTS=1`, `BROWNIE_DRIVE_URL`,
 * `BROWNIE_SECRET_KEY` trusted by that mindmount as issuer "brownie"). The images are `BROWNIE_TEST_BASE_IMAGE`
 * (default `brownie-base:test`) and `BROWNIE_TEST_RELAY_IMAGE` (default `brownie-relay:test`). Everything it creates
 * is named `<BROWNIE_CONTAINER_PREFIX>-<sid6>-…` (default prefix `bwn-int`) under a fresh server id, labelled with
 * it, and removed in `afterAll`.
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
const share = `${SHARE_ROOT}/${sid6(serverId)}/${ref}`;
const dk = new Docker();
const docker = dockerodeClient(dk);
const hosts = new WorkspaceHosts();
const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

let socket: DriveSocket | undefined;
let socketDir = "";
let isolation: DockerIsolation;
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

const until = async <T>(f: () => Promise<T | undefined>, timeoutMs: number): Promise<T> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await f().catch(() => undefined);
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error(`not within ${timeoutMs / 1000} s`);
    await new Promise((r) => setTimeout(r, 250));
  }
};

/** The host's mounts under the share folder, as `/proc/self/mountinfo` lists them. */
const mountsUnderShare = () =>
  readFileSync("/proc/self/mountinfo", "utf8")
    .split("\n")
    .filter((l) => {
      const target = l.split(" ")[4] ?? "";
      return target === share || target.startsWith(`${share}/`);
    });

const placeholder = (file: string) => {
  writeFileSync(file, "");
  return file;
};

describe.skipIf(!enabled)("a Docker workload with its home volume and the drive", () => {
  beforeAll(async () => {
    const tokens = new DriveTokens(driveIssuer(secret as string));
    drive = httpDriveClient({ url: url as string, token: (paths) => tokens.admin(paths) });
    // The agent's own folder, readable and writable by its workload token (generation 0).
    await drive.setAcl(`/agents/${ref}`, [
      { principal: `user:${subjectOf(ownerId, 0)}`, write: true },
    ]);
    socketDir = mkdtempSync(path.join(tmpdir(), "bwn-int-drive-"));
    socket = await startDriveSocket({
      socketPath: path.join(socketDir, "drive.sock"),
      driveUrl: url as string,
    });
    // No agent listener in this test: the relay binds a placeholder, which nothing answers on.
    const agentSocket = placeholder(path.join(socketDir, "agent.sock"));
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
    for (const c of await dk.listContainers({ all: true, filters: byServer }))
      await dk
        .getContainer(c.Id)
        .remove({ force: true })
        .catch(() => {});
    // A failed test may have left a mount or the folder: the cleanup helper's own path, then the server's folder.
    if (existsSync(share)) await isolation?.remove(owner).catch(() => {});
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
    if (socketDir) rmSync(socketDir, { recursive: true, force: true });
  }, 180_000);

  test("the agent writes to its drive folder and the server reads it through the API", async () => {
    hosts.acquire(ownerId, ownerId);
    workload = await isolation.ensure(spec, new AbortController().signal);
    expect(workload).toMatchObject({ cwd: "/home/agent", driveRoot: "/home/agent/brownie" });

    // The agent runs as 1000 in its own home volume, with ~/brownie a link into the share folder's mount.
    const who = await asAgent(
      "/usr/bin/id -u; /usr/bin/readlink /home/agent/brownie; /usr/bin/touch ~/home-ok && echo home",
    );
    expect(who.stdout.split("\n").slice(0, 3)).toEqual(["1000", ".drive/fs", "home"]);

    const wrote = await asAgent(`echo hello > /home/agent/brownie/agents/${ref}/x`);
    expect(wrote.code).toBe(0);
    const body = await until(async () => {
      const r = await drive.read(`/agents/${ref}/x`);
      return r?.body.toString() === "hello\n" ? r.body.toString() : undefined;
    }, 20_000);
    expect(body).toBe("hello\n");
  }, 120_000);

  test("after `docker restart` of the sidecar the agent reads its file again, with no restart of its own", async () => {
    const agentBefore = await dk.getContainer(workload.containerId as string).inspect();
    const sidecar = (
      await dk.listContainers({
        all: true,
        filters: { name: [`${PREFIX}-${sid6(serverId)}-mount-${ref}`] },
      })
    )[0];
    if (!sidecar) throw new Error("no sidecar");
    await dk.getContainer(sidecar.Id).restart({ t: 30 });

    // The restarted sidecar's tmpfs is empty: the server's status check writes the token again (every 10 s).
    const text = await until(async () => {
      const r = await asAgent(`/bin/cat /home/agent/brownie/agents/${ref}/x`);
      return r.code === 0 && r.stdout === "hello\n" ? r.stdout : undefined;
    }, 45_000);
    expect(text).toBe("hello\n");
    const agentAfter = await dk.getContainer(workload.containerId as string).inspect();
    expect(agentAfter.State.StartedAt).toBe(agentBefore.State.StartedAt);
    expect(agentAfter.RestartCount).toBe(agentBefore.RestartCount);
  }, 120_000);

  test("remove leaves no mount under the share folder and no folder", async () => {
    expect(mountsUnderShare().length).toBeGreaterThan(0);
    expect(await isolation.remove(owner, { agentId: ownerId })).toEqual({ container: "removed" });
    expect(mountsUnderShare()).toEqual([]);
    expect(existsSync(share)).toBe(false);
    const left = await dk.listVolumes({ filters: { label: [`${LABEL_SERVER}=${serverId}`] } });
    expect(left.Volumes ?? []).toEqual([]);
  }, 120_000);
});
