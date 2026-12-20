import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import ssh2 from "ssh2";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { type DriveClient, httpDriveClient } from "../drive/client.ts";
import { driveIssuer } from "../drive/issuer.ts";
import { MOUNT_IMAGE } from "../drive/mount-config.ts";
import { type DriveSocket, startDriveSocket } from "../drive/socket-pipe.ts";
import { DriveTokens, subjectOf } from "../drive/tokens.ts";
import { startAgentListener } from "../mcp/listener.ts";
import { AgentTokens } from "../mcp/tokens.ts";
import { WorkspaceHosts } from "../runtime/workspace-host.ts";
import { sid6 as sid6Of } from "../settings/team-settings.ts";
import { fetchHostKey, formatHostKey, SshConnection } from "./connection/ssh.ts";
import { ContainerManager } from "./isolation/docker/agent-container.ts";
import { AGENT_RELAY_URL, driveNetworkName, relayName } from "./isolation/docker/relay.ts";
import type { DockerIsolation } from "./isolation/docker.ts";
import { sshDockerIsolation } from "./ssh-docker.ts";
import { memoryWorkloadSubnets } from "./testing/memory-subnets.ts";
import type { Workload } from "./types.ts";

/**
 * An agent on an SSH Docker runner end to end (runners spec §13, plan S2), against the stand-in remote: the Sysbox
 * container running sshd and its own dockerd described in the S1 PR, with `--device /dev/fuse` and `/` made rshared by
 * its entrypoint, user `ubuntu` in its docker group, `AllowStreamLocalForwarding yes`. Never a real host. Run by hand
 * (CI has no Sysbox), with:
 * - `BROWNIE_SSH_TESTS=1`, `BROWNIE_SSH_HOST` and `BROWNIE_SSH_PORT` (its sshd) and `BROWNIE_SSH_CONTAINER` (its
 *   name: the test authorizes a key made for this run with `docker exec`, and takes it out again at the end);
 * - a real mindmount on this machine: `BROWNIE_DRIVE_URL` and `BROWNIE_SECRET_KEY` (trusted by it as issuer
 *   "brownie"), as the drive's own int tests. The stand-in never reaches it directly: the drive goes through the
 *   reverse tunnel into the relay, as in production;
 * - these images already on the stand-in's Docker (nothing is pulled there): the relay (`BROWNIE_TEST_RELAY_IMAGE`,
 *   default `brownie-relay:test`, from `images/relay`), the mount image (`MOUNT_IMAGE`, the pinned mindmount) and the
 *   agent base image (`BROWNIE_TEST_BASE_IMAGE`, default `brownie-base:test`, whose `bwn` knows `--server-id`).
 * Everything it creates on the stand-in is named `<BROWNIE_CONTAINER_PREFIX>-<sid6>-…` (default `bwn-int`) under a fresh
 * server id, and removed afterwards.
 */
const url = process.env.BROWNIE_DRIVE_URL;
const secret = process.env.BROWNIE_SECRET_KEY;
const enabled = process.env.BROWNIE_SSH_TESTS === "1" && !!url && !!secret;
const host = process.env.BROWNIE_SSH_HOST ?? "127.0.0.1";
const port = Number(process.env.BROWNIE_SSH_PORT ?? 22);
const container = process.env.BROWNIE_SSH_CONTAINER ?? "";
const BASE_IMAGE = process.env.BROWNIE_TEST_BASE_IMAGE ?? "brownie-base:test";
const RELAY_IMAGE = process.env.BROWNIE_TEST_RELAY_IMAGE ?? "brownie-relay:test";
const PREFIX = process.env.BROWNIE_CONTAINER_PREFIX ?? "bwn-int";
const AUTHORIZED_KEYS = "/home/ubuntu/.ssh/authorized_keys";

const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const listenerLog = {
  fatal() {},
  trace() {},
  silent() {},
  level: "info",
  info() {},
  warn() {},
  error() {},
  debug() {},
  child() {
    return listenerLog;
  },
} as never;

describe.skipIf(!enabled)("an agent on an SSH Docker runner (the stand-in)", () => {
  const serverId = randomUUID();
  const sid6 = sid6Of(serverId);
  const owner = { ownerId: randomUUID(), ownerRef: `it${randomBytes(4).toString("hex")}` };
  const marker = `brownie-ssh-docker-int-${randomUUID()}`;
  // A key made for this run only, never written to disk; its public half is authorized under a unique comment.
  const key = ssh2.utils.generateKeyPairSync("ed25519", { comment: marker });
  const hosts = new WorkspaceHosts();
  let dir = "";
  let drive: DriveClient;
  let driveSocket: DriveSocket | undefined;
  let listener: Awaited<ReturnType<typeof startAgentListener>> | undefined;
  let conn: SshConnection | undefined;
  let isolation: DockerIsolation;
  let workload: Workload;

  beforeAll(async () => {
    if (!container) throw new Error("BROWNIE_SSH_CONTAINER names the stand-in's container.");
    execFileSync("docker", ["exec", "-i", container, "sh", "-c", `cat >> ${AUTHORIZED_KEYS}`], {
      input: `${key.public}\n`,
    });
    const tokens = new DriveTokens(driveIssuer(secret as string));
    drive = httpDriveClient({ url: url as string, token: () => tokens.admin() });
    // The agent's own folder, readable and writable by its workload token (generation 0).
    await drive.setAcl(`/agents/${owner.ownerRef}`, [
      { principal: `user:${subjectOf(owner.ownerId, 0)}`, write: true },
    ]);
    // This server's two sockets, which the reverse tunnel ends at: the drive's pipe and the agent listener's.
    dir = mkdtempSync(path.join(tmpdir(), "bwn-ssh-docker-int-"));
    driveSocket = await startDriveSocket({
      socketPath: path.join(dir, "drive.sock"),
      driveUrl: url as string,
    });
    listener = await startAgentListener({
      hosts: [],
      port: 0,
      allowedSources: [],
      socketPath: path.join(dir, "agent.sock"),
      version: "int",
      serverId: async () => serverId,
      tokens: new AgentTokens(),
      isEnded: async () => false,
      mcp: async () => new Response("{}"),
      secrets: async () => ({ ok: true, secrets: [] }),
      gitCredential: async () => undefined,
      log: listenerLog,
    });
    const drivePath = driveSocket.path;
    const agentPath = listener.socketPath as string;
    // The runner as added: its host key pinned after the fingerprint was shown, and the tunnel as the server address.
    const offered = await fetchHostKey({ name: "stand-in", host, port, timeoutMs: 15_000 });
    const runner = {
      id: randomUUID(),
      name: "stand-in",
      user: "ubuntu",
      serverAddress: { mode: "tunnel" as const },
    };
    conn = new SshConnection({
      runner: { id: runner.id, name: runner.name, host, port, user: runner.user },
      privateKey: () => key.private,
      hostKey: formatHostKey(offered),
      tunnel: {
        agent: () => ({ kind: "unix", path: agentPath }),
        drive: () => ({ kind: "unix", path: drivePath }),
      },
      serverAddress: runner.serverAddress,
    });
    expect(await conn.connect()).toEqual({ state: "ready" });
    expect(conn.tunnelState()).toEqual({ ok: true });
    isolation = sshDockerIsolation(
      { ...runner, connection: conn },
      {
        containers: (on) =>
          new ContainerManager({
            docker: on,
            log,
            imageLabels: () => ({
              claude: "io.brownie.claude.version",
              codex: "io.brownie.codex.version",
            }),
            serverId: async () => serverId,
            prefix: PREFIX,
          }),
        hosts,
        refOf: async (id) => (id === owner.ownerId ? owner.ownerRef : undefined),
        subnets: () => memoryWorkloadSubnets(),
        transport: { commOf: () => "claude", binOf: () => "claude" },
        log,
        checkImage: BASE_IMAGE,
        drive: {
          tokens,
          generationOf: async () => 0,
          mountImage: MOUNT_IMAGE,
          relayImage: RELAY_IMAGE,
        },
      },
    );
  }, 180_000);

  afterAll(async () => {
    await isolation?.remove(owner, { force: true }).catch(() => undefined);
    const docker = conn?.docker();
    for (const name of [relayName(sid6, PREFIX)]) {
      const c = await docker?.findContainer(name).catch(() => undefined);
      if (c) await docker?.remove(c.id, { force: true }).catch(() => undefined);
    }
    await docker?.networkRemove(driveNetworkName(sid6, PREFIX)).catch(() => undefined);
    await conn?.close();
    await listener?.close();
    await driveSocket?.close();
    await drive?.removeFolder(`/agents/${owner.ownerRef}`).catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
    if (container)
      execFileSync("docker", [
        "exec",
        container,
        "sh",
        "-c",
        `t=$(mktemp) && { grep -v -F "$1" ${AUTHORIZED_KEYS} || true; } > "$t" && cat "$t" > ${AUTHORIZED_KEYS}; rm -f "$t"`,
        "sh",
        marker,
      ]);
  }, 180_000);

  test("an agent on an SSH Docker runner starts, its drive mounts and its server-address check passes", async () => {
    hosts.acquire(owner.ownerId, owner.ownerId);
    workload = await isolation.ensure(
      {
        ...owner,
        agentId: owner.ownerId,
        image: BASE_IMAGE,
        dockerInside: "off",
        env: {},
        driveToken: "",
      },
      AbortSignal.timeout(120_000),
    );

    // The start's server-address check, as the agent: Brownie answers through the relay and the reverse tunnel.
    const status = await isolation.runAsAgent(
      workload,
      [isolation.paths(owner.ownerRef).bwn, "status", "--server-id", serverId],
      { env: { BROWNIE_URL: AGENT_RELAY_URL }, timeoutMs: 15_000 },
    );
    expect(status.code, status.stdout).toBe(0);
    expect(status.stdout).toContain(serverId);

    // The drive is mounted in the agent's home, its own folder writable, and the write reaches the drive.
    const listed = await isolation.runAsAgent(workload, ["/bin/ls", "/home/agent/brownie"], {
      env: {},
      timeoutMs: 15_000,
    });
    expect(listed.code, listed.stdout).toBe(0);
    const wrote = await isolation.runAsAgent(
      workload,
      ["/bin/sh", "-c", `echo hello > /home/agent/brownie/agents/${owner.ownerRef}/x`],
      { env: {}, timeoutMs: 15_000 },
    );
    expect(wrote.code, wrote.stdout).toBe(0);
    await expect
      .poll(async () => (await drive.read(`/agents/${owner.ownerRef}/x`))?.body.toString() ?? "", {
        timeout: 15_000,
      })
      .toBe("hello\n");

    // The runner's checks: connected, Linux, Docker, the tunnel, and the server address through the relay.
    const rows = await isolation.check();
    for (const id of ["connection", "linux", "docker", "ssh_forwarding", "server_address"])
      expect(
        rows.find((r) => r.id === id),
        id,
      ).toMatchObject({ status: "ok" });
  }, 300_000);
});
