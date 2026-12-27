import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import ssh2 from "ssh2";
import { type DriveClient, httpDriveClient } from "../../drive/client.ts";
import { driveIssuer } from "../../drive/issuer.ts";
import { MOUNT_IMAGE } from "../../drive/mount-config.ts";
import { type DriveSocket, startDriveSocket } from "../../drive/socket-pipe.ts";
import { DriveTokens, subjectOf } from "../../drive/tokens.ts";
import { startAgentListener } from "../../mcp/listener.ts";
import { AgentTokens } from "../../mcp/tokens.ts";
import { WorkspaceHosts } from "../../runtime/workspace-host.ts";
import { sid6 as sid6Of } from "../../settings/team-settings.ts";
import { fetchHostKey, formatHostKey, SshConnection } from "../connection/ssh.ts";
import { ContainerManager } from "../isolation/docker/agent-container.ts";
import { driveNetworkName, relayName } from "../isolation/docker/relay.ts";
import type { DockerIsolation } from "../isolation/docker.ts";
import { sshDockerIsolation } from "../ssh-docker.ts";
import { memoryWorkloadSubnets } from "./memory-subnets.ts";

/**
 * The stand-in remote for the gated SSH Docker int tests (`ssh-docker.int.test.ts`, `ssh-sessions.int.test.ts`): the
 * Sysbox container running sshd and its own dockerd described in the S1 PR, with `--device /dev/fuse` and `/` made
 * rshared by its entrypoint, user `ubuntu` in its docker group, `AllowStreamLocalForwarding yes`. Never a real host. Run
 * by hand (CI has no Sysbox), with:
 * - `BROWNIE_SSH_TESTS=1`, `BROWNIE_SSH_HOST` and `BROWNIE_SSH_PORT` (its sshd) and `BROWNIE_SSH_CONTAINER` (its
 *   name: a key made for the run is authorized with `docker exec`, and taken out again at the end);
 * - a real mindmount on this machine: `BROWNIE_DRIVE_URL` and `BROWNIE_SECRET_KEY` (trusted by it as issuer
 *   "brownie"), as the drive's own int tests. The stand-in never reaches it directly: the drive goes through the
 *   reverse tunnel into the relay, as in production;
 * - these images already on the stand-in's Docker (nothing is pulled there): the relay (`BROWNIE_TEST_RELAY_IMAGE`,
 *   default `brownie-relay:test`, from `images/relay`), the mount image (`MOUNT_IMAGE`, the pinned mindmount) and the
 *   agent base image (`BROWNIE_TEST_BASE_IMAGE`, default `brownie-base:test`, whose `bwn` knows `--server-id`).
 * Everything made on the stand-in is named `<BROWNIE_CONTAINER_PREFIX>-<sid6>-…` (default `bwn-int`) under a fresh
 * server id, and removed by `close`.
 */
export const standInEnv = {
  enabled:
    process.env.BROWNIE_SSH_TESTS === "1" &&
    !!process.env.BROWNIE_DRIVE_URL &&
    !!process.env.BROWNIE_SECRET_KEY,
  host: process.env.BROWNIE_SSH_HOST ?? "127.0.0.1",
  port: Number(process.env.BROWNIE_SSH_PORT ?? 22),
  container: process.env.BROWNIE_SSH_CONTAINER ?? "",
  baseImage: process.env.BROWNIE_TEST_BASE_IMAGE ?? "brownie-base:test",
  relayImage: process.env.BROWNIE_TEST_RELAY_IMAGE ?? "brownie-relay:test",
  prefix: process.env.BROWNIE_CONTAINER_PREFIX ?? "bwn-int",
};

const AUTHORIZED_KEYS = "/home/ubuntu/.ssh/authorized_keys";

export const quietLog = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
export const quietListenerLog = {
  fatal() {},
  trace() {},
  silent() {},
  level: "info",
  info() {},
  warn() {},
  error() {},
  debug() {},
  child() {
    return quietListenerLog;
  },
} as never;

export type StandInOwner = { ownerId: string; ownerRef: string };

export type StandIn = {
  serverId: string;
  sid6: string;
  conn: SshConnection;
  isolation: DockerIsolation;
  containers: ContainerManager;
  hosts: WorkspaceHosts;
  drive: DriveClient;
  /** Removes everything made on the stand-in and here, and takes the key out of `authorized_keys`. */
  close(): Promise<void>;
};

/**
 * An SSH Docker runner on the stand-in, as the server builds one: a key made for the run (never on disk) authorized on
 * it, its host key pinned, the reverse tunnel ending at this test's drive pipe and agent listener, and the Docker
 * isolation over the connection. Each owner gets its drive folder, writable by its workload token (generation 0).
 */
export async function startStandIn(o: {
  owners: StandInOwner[];
  /** The connection's exec-session cap; its default when absent. */
  maxSessions?: number;
}): Promise<StandIn> {
  const env = standInEnv;
  if (!env.container) throw new Error("BROWNIE_SSH_CONTAINER names the stand-in's container.");
  const url = process.env.BROWNIE_DRIVE_URL as string;
  const secret = process.env.BROWNIE_SECRET_KEY as string;
  const serverId = randomUUID();
  const sid6 = sid6Of(serverId);
  const marker = `brownie-ssh-int-${randomUUID()}`;
  // A key made for this run only, never written to disk; its public half is authorized under a unique comment.
  const key = ssh2.utils.generateKeyPairSync("ed25519", { comment: marker });
  const hosts = new WorkspaceHosts();
  const tokens = new DriveTokens(driveIssuer(secret));
  const drive = httpDriveClient({ url, token: (paths) => tokens.admin(paths) });
  let dir = "";
  let driveSocket: DriveSocket | undefined;
  let listener: Awaited<ReturnType<typeof startAgentListener>> | undefined;
  let conn: SshConnection | undefined;
  let isolation: DockerIsolation | undefined;

  const close = async () => {
    for (const owner of o.owners)
      await isolation?.remove(owner, { force: true }).catch(() => undefined);
    const docker = conn?.docker();
    const relay = await docker?.findContainer(relayName(sid6, env.prefix)).catch(() => undefined);
    if (relay) await docker?.remove(relay.id, { force: true }).catch(() => undefined);
    await docker?.networkRemove(driveNetworkName(sid6, env.prefix)).catch(() => undefined);
    await conn?.close();
    // Whatever is left of this run on the stand-in (a browser, a volume, a network), by its name.
    execFileSync("docker", [
      "exec",
      env.container,
      "sh",
      "-c",
      [
        `docker ps -a --format '{{.Names}}' | grep "^$1" | xargs -r docker rm -f`,
        `docker volume ls --format '{{.Name}}' | grep "^$1" | xargs -r docker volume rm -f`,
        `docker network ls --format '{{.Name}}' | grep "^$1" | xargs -r docker network rm`,
        "true",
      ].join("; "),
      "sh",
      `${env.prefix}-${sid6}-`,
    ]);
    // sshd leaves a forwarded socket behind when the forward ends; every run has its own server id, so its folder goes.
    if (/^[0-9a-f]{6}$/.test(sid6))
      execFileSync("docker", [
        "exec",
        env.container,
        "/bin/rm",
        "-rf",
        `/home/ubuntu/.brownie/run/${sid6}`,
      ]);
    await listener?.close();
    await driveSocket?.close();
    for (const owner of o.owners)
      await drive.removeFolder(`/agents/${owner.ownerRef}`).catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
    execFileSync("docker", [
      "exec",
      env.container,
      "sh",
      "-c",
      `t=$(mktemp) && { grep -v -F "$1" ${AUTHORIZED_KEYS} || true; } > "$t" && cat "$t" > ${AUTHORIZED_KEYS}; rm -f "$t"`,
      "sh",
      marker,
    ]);
  };

  try {
    execFileSync("docker", ["exec", "-i", env.container, "sh", "-c", `cat >> ${AUTHORIZED_KEYS}`], {
      input: `${key.public}\n`,
    });
    for (const owner of o.owners)
      await drive.setAcl(`/agents/${owner.ownerRef}`, [
        { principal: `user:${subjectOf(owner.ownerId, 0)}`, write: true },
      ]);
    // This server's two sockets, which the reverse tunnel ends at: the drive's pipe and the agent listener's.
    dir = mkdtempSync(path.join(tmpdir(), "bwn-ssh-int-"));
    driveSocket = await startDriveSocket({
      socketPath: path.join(dir, "drive.sock"),
      driveUrl: url,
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
      harnessHook: () => undefined,
      log: quietListenerLog,
    });
    const drivePath = driveSocket.path;
    const agentPath = listener.socketPath as string;
    // The runner as added: its host key pinned after the fingerprint was shown, and the tunnel as the server address.
    const offered = await fetchHostKey({
      name: "stand-in",
      host: env.host,
      port: env.port,
      timeoutMs: 15_000,
    });
    const runner = {
      id: randomUUID(),
      name: "stand-in",
      user: "ubuntu",
      serverAddress: { mode: "tunnel" as const },
    };
    conn = new SshConnection({
      runner: {
        id: runner.id,
        name: runner.name,
        host: env.host,
        port: env.port,
        user: runner.user,
      },
      privateKey: () => key.private,
      hostKey: formatHostKey(offered),
      tunnel: {
        agent: () => ({ kind: "unix", path: agentPath }),
        drive: () => ({ kind: "unix", path: drivePath }),
      },
      serverAddress: runner.serverAddress,
      serverSid6: sid6,
      ...(o.maxSessions !== undefined ? { maxSessions: o.maxSessions } : {}),
    });
    const state = await conn.connect();
    if (state.state !== "ready")
      throw new Error(`The stand-in didn't connect: ${"reason" in state ? state.reason : ""}`);
    const tunnel = conn.tunnelState();
    if (!tunnel.ok) throw new Error(`The stand-in's tunnel failed: ${tunnel.reason}`);
    let containers: ContainerManager | undefined;
    const refs = new Map(o.owners.map((w) => [w.ownerId, w.ownerRef]));
    isolation = sshDockerIsolation(
      { ...runner, connection: conn },
      {
        containers: (on) => {
          containers = new ContainerManager({
            docker: on,
            log: quietLog,
            imageLabels: () => ({
              claude: "io.brownie.claude.version",
              codex: "io.brownie.codex.version",
              antigravity: "io.brownie.agy.version",
            }),
            serverId: async () => serverId,
            prefix: env.prefix,
          });
          return containers;
        },
        hosts,
        refOf: async (id) => refs.get(id),
        subnets: () => memoryWorkloadSubnets(),
        transport: { commOf: () => "claude", binOf: () => "claude" },
        log: quietLog,
        checkImage: env.baseImage,
        drive: {
          tokens,
          generationOf: async () => 0,
          mountImage: MOUNT_IMAGE,
          relayImage: env.relayImage,
        },
      },
    );
    if (!containers) throw new Error("The isolation made no ContainerManager.");
    return { serverId, sid6, conn, isolation, containers, hosts, drive, close };
  } catch (err) {
    await close().catch(() => undefined);
    throw err;
  }
}
