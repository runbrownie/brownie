import type { DockerClient } from "../runtime/docker/client.ts";
import { sshDockerChecks } from "./checks.ts";
import type { SshConnection, SshServerAddress } from "./connection/ssh.ts";
import type { ContainerManager } from "./isolation/docker/agent-container.ts";
import { lazyDocker } from "./isolation/docker/lazy-docker.ts";
import type { WorkloadSubnets } from "./isolation/docker/networks.ts";
import type { RelayUpstream } from "./isolation/docker/relay.ts";
import { type DockerDrive, DockerIsolation, type RelayEnds } from "./isolation/docker.ts";
import type { RunnerConnection } from "./types.ts";

/** What an SSH Docker runner's isolation reads of its Connection beyond `RunnerConnection`: the tunnel's ends. */
export type SshDockerConnection = RunnerConnection &
  Pick<SshConnection, "driveSocketPath" | "remoteIds" | "tunnelId" | "tunnelState">;

/** An SSH Docker runner as its row has it. */
export type SshDockerRunner = {
  id: string;
  name: string;
  /** The SSH user: the Docker row names it. */
  user: string;
  serverAddress: SshServerAddress;
  connection: SshDockerConnection;
};

/** What every SSH Docker runner's isolation shares with This machine (Docker)'s, and what is made per runner. */
export type SshDockerShared = Pick<
  ConstructorParameters<typeof DockerIsolation>[0],
  "hosts" | "refOf" | "transport" | "log" | "checkImage" | "mountReadyMs"
> & {
  /** The runner's ContainerManager on its Docker Engine (one per runner, made once). */
  containers: (docker: DockerClient) => ContainerManager;
  /** The runner's /28 ledger (spec §9.4), by its row id. */
  subnets: (runnerId: string) => WorkloadSubnets;
  /** The drive mount and the relay's image; absent (a test's fake drive), workloads have neither. */
  drive?: DockerDrive & { relayImage: string };
};

/** A typed server address as the relay's agent half reaches it (spec §13.4): https goes over TLS. */
export function relayUpstream(url: string): RelayUpstream {
  const u = new URL(url);
  const tls = u.protocol === "https:";
  const port = u.port ? Number(u.port) : tls ? 443 : 80;
  // An IPv6 literal without its brackets.
  return { kind: "typed", host: u.hostname.replace(/^\[(.*)\]$/, "$1"), port, tls };
}

/**
 * The relay's ends on an SSH runner (spec §9.2, §13.4), read at each ensure from this connect's tunnel: the tunnel's
 * `drive.sock` always, its `agent.sock` with the tunnel or the typed address over `relay-out`, run as the SSH user's
 * uid:gid (read on the host at connect), the tunnel's id as both sockets' identity (a reconnect makes new files).
 * Throws while the tunnel isn't made.
 */
export function sshRelayEnds(
  connection: SshDockerConnection,
  serverAddress: SshServerAddress,
): () => RelayEnds {
  return () => {
    const { uid, gid } = connection.remoteIds();
    const driveSocket = connection.driveSocketPath();
    const id = connection.tunnelId();
    const socketIdentity = async () => id;
    if (serverAddress.mode === "typed")
      return {
        driveSocket,
        agentSocket: "",
        agentUpstream: relayUpstream(serverAddress.url),
        serverUid: uid,
        serverGid: gid,
        socketIdentity,
      };
    const endpoint = connection.serverEndpoint();
    if (endpoint.kind !== "unix") throw new Error("The tunnel's agent socket isn't a socket.");
    return {
      driveSocket,
      agentSocket: endpoint.path,
      serverUid: uid,
      serverGid: gid,
      socketIdentity,
    };
  };
}

/**
 * An SSH Docker runner's isolation (runners spec §13): `DockerIsolation` on the runner's own Docker Engine, through its
 * Connection. Its ContainerManager follows each reconnect (`lazyDocker`); the relay's ends are the tunnel's; the check
 * rows name the runner, with the SSH rows around the Docker ones. The remote is Linux (CPO clarification 18), whatever
 * this server runs on.
 */
export function sshDockerIsolation(r: SshDockerRunner, s: SshDockerShared): DockerIsolation {
  const { drive, containers, subnets, ...shared } = s;
  return new DockerIsolation({
    ...shared,
    connection: r.connection,
    containers: containers(lazyDocker(r.connection)),
    subnets: subnets(r.id),
    runnerId: async () => r.id,
    machine: r.name,
    platform: "linux",
    checks: sshDockerChecks(r.connection, r),
    ...(drive
      ? {
          drive: {
            tokens: drive.tokens,
            generationOf: drive.generationOf,
            mountImage: drive.mountImage,
          },
          relay: {
            image: drive.relayImage,
            // Over TCP on macOS only: never on a Linux runner.
            drivePort: 0,
            agentPort: () => 0,
            ends: sshRelayEnds(r.connection, r.serverAddress),
          },
        }
      : {}),
  });
}
