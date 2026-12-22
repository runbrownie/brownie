import { createHash } from "node:crypto";
import fs from "node:fs";
import type { ContainerCreateOptions, DockerClient } from "../../../runtime/docker/client.ts";
import { stableJson } from "./container-spec.ts";

/** The label that names the server a relay belongs to. */
export const LABEL_RELAY_SERVER = "io.brownie.server";
/** The hash of everything a relay runs with: a relay whose hash differs is recreated. */
export const LABEL_RELAY_SPEC = "io.brownie.relay-spec";
/** The port the relay answers on for the drive, on the runner's drive network (spec §7.1). */
export const DRIVE_RELAY_PORT = 7070;
/** The port the relay answers on for the agent listener, on each agent network (spec §9.2). */
export const AGENT_RELAY_PORT = 7000;
/** The relay's name on each agent network. */
export const AGENT_RELAY_ALIAS = "brownie";
/** Where a Docker agent reaches the agent listener (`BROWNIE_URL`): the relay on its own network. */
export const AGENT_RELAY_URL = `http://${AGENT_RELAY_ALIAS}:${AGENT_RELAY_PORT}`;
/** Where the server's drive socket appears inside the relay. */
const SOCKET_TARGET = "/run/brownie/drive.sock";
/** Where the server's agent socket appears inside the relay. */
const AGENT_SOCKET_TARGET = "/run/brownie/agent.sock";
const SOCAT = "/usr/bin/socat";
const PKILL = "/usr/bin/pkill";
/** The relay image's CA bundle (Alpine's base has `ca-certificates-bundle`): a typed https address is checked with it. */
const CA_FILE = "/etc/ssl/certs/ca-certificates.crt";

// `prefix` is `brownie` in production; a test passes its own.
export const relayName = (sid6: string, prefix = "brownie") => `${prefix}-${sid6}-relay`;
export const driveNetworkName = (sid6: string, prefix = "brownie") => `${prefix}-${sid6}-drive`;
export const relayOutNetworkName = (sid6: string, prefix = "brownie") =>
  `${prefix}-${sid6}-relay-out`;

/** A typed server address (runners spec §13.4): the agent half forwards there, over `relay-out`. */
export type RelayUpstream = { kind: "typed"; host: string; port: number; tls: boolean };

export interface RelayInputs {
  sid6: string;
  serverId: string;
  /** The uid:gid the relay runs as, which can open the sockets: the server's here, the SSH user's on an SSH runner. */
  serverUid: number;
  serverGid: number;
  /**
   * The drive socket bound into the relay on Linux: the server's (`BROWNIE_DRIVE_SOCKET`) here, the tunnel's
   * `drive.sock` on an SSH runner's host.
   */
  driveSocket: string;
  /** The drive's port on this machine, which the relay reaches over TCP on macOS. */
  drivePort: number;
  /**
   * The agent socket bound into the relay on Linux: the server's (`BROWNIE_AGENT_SOCKET`) here, the tunnel's
   * `agent.sock` on an SSH runner's host. Unused with a typed address.
   */
  agentSocket: string;
  /** An SSH runner's typed server address: the agent half forwards there instead of to `agentSocket`. */
  agentUpstream?: RelayUpstream;
  /**
   * A socket's identity (part of the spec hash); by default read on this machine. An SSH runner's sockets are on its
   * host, so the caller reads theirs there.
   */
  socketIdentity?: (path: string) => Promise<string>;
  /** The agent listener's port on this machine, which the relay reaches over TCP on macOS. */
  agentPort: number;
  /** `BROWNIE_RELAY_IMAGE`. */
  image: string;
  /** The name prefix, `brownie` by default. */
  prefix?: string;
  /**
   * The runner's id: the relay's name is the same on every runner of this server, so its operations run one at a time
   * per runner's daemon, and a slow runner holds up no other.
   */
  chainKey?: string;
  /** Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  signal?: AbortSignal;
  log?: { warn: (o: object, msg: string) => void };
}

/** The socket file's identity: a server restart makes a new file, and a bind of the old one goes stale. */
async function localSocketIdentity(file: string): Promise<string> {
  try {
    const st = fs.statSync(file);
    return `${st.dev}:${st.ino}`;
  } catch {
    return "";
  }
}

/** The tail of each relay's ensures (`ensureRelay`), per runner; dropped once it settles with nothing after it. */
const relayChains = new Map<string, Promise<void>>();

const statusOf = (err: unknown) => (err as { statusCode?: number } | null)?.statusCode;

/**
 * The relay (spec §9.2): one container per Docker runner, `brownie-<sid6>-relay`, run as the server's own uid:gid so it
 * can open the server's 0600 sockets, with nothing else: no capabilities, a read-only root, no-new-privileges. On the
 * runner's drive network, as `drive`, it forwards port 7070 and only that port to the drive socket, bound to its address
 * there, to the drive network's own sources, and forwards no packet between its networks; the agent socket is bound in
 * for its agent half (`joinRelay`). On macOS unix sockets don't cross into Docker's
 * VM, so it forwards over TCP to `host.docker.internal` on its own `relay-out` network instead. On an SSH runner the
 * sockets are the reverse tunnel's on the runner's host, and the relay runs as the SSH user; with a typed server
 * address the agent half forwards there over `relay-out`, and only the drive socket is bound. A relay whose spec
 * differs from what's wanted is recreated, and joins the agent networks the old one was on again; one of the same spec
 * is started when it is stopped and listens on its agent networks again, at every ensure (boot's included), so a
 * listener that died comes back; one another server labelled is never touched. Ensures
 * of one relay run one at a time in this process, and one another process created meanwhile is used. Returns the
 * container id.
 */
export function ensureRelay(docker: DockerClient, i: RelayInputs): Promise<string> {
  return inChain(chainOf(i), () => ensureRelayNow(docker, i));
}

/**
 * The agent half on one agent network (spec §9.2): the relay (ensured as `ensureRelay` does) joins the network with the
 * alias `brownie`, and a socat bound to the relay's address there, read after the join, forwards 7000 to the server's
 * agent socket (on macOS, over TCP to `host.docker.internal:<agentPort>`). Bound to that one address, the port is
 * offered on that network alone. Run at every ensure of the workload: a listener already there keeps its address, and
 * the new one exits at once (the address is in use). Returns the relay's address on the network.
 */
export function joinRelay(
  docker: DockerClient,
  i: RelayInputs & { network: string },
): Promise<string> {
  return inChain(chainOf(i), async () => {
    const id = await ensureRelayNow(docker, i, i.network);
    return listenOn(docker, id, i, i.network);
  });
}

/**
 * The relay leaves an agent network before the network is removed (Docker refuses to remove a network with endpoints):
 * its listener there stops, then it is disconnected. No relay, or a relay not on the network, is fine.
 */
export function leaveRelay(
  docker: DockerClient,
  i: { sid6: string; prefix?: string; serverId: string; network: string; chainKey?: string },
): Promise<void> {
  const name = relayName(i.sid6, i.prefix);
  return inChain(chainOf(i), async () => {
    const relay = await docker.findContainer(name);
    if (!relay || relay.labels[LABEL_RELAY_SERVER] !== i.serverId) return;
    const address = (await docker.containerNetworks(relay.id))[i.network];
    if (address && relay.running)
      await docker
        // As the relay's own user (an empty user is the container's): the server's uid, which started the listener.
        .execRun(relay.id, { cmd: stopListenerCmd(address), user: "" })
        .catch(() => undefined); // its socket closes with the interface anyway
    await docker.networkDisconnect(relay.id, i.network);
  });
}

/** The agent half's listen argument on one address, up to the source filter. */
const agentListen = (address: string) =>
  `TCP-LISTEN:${AGENT_RELAY_PORT},fork,reuseaddr,bind=${address},`;

/**
 * The agent half's socat on one address (spec §9.2). It accepts only sources in that network's own subnet: an agent
 * that routes to another of the relay's addresses through this one reaches it (the relay's own addresses are all
 * local to it) and is refused.
 */
export function agentListenerCmd(
  address: string,
  target: { darwin: boolean; agentPort: number; subnet: string; upstream?: RelayUpstream },
): string[] {
  return [SOCAT, `${agentListen(address)}range=${target.subnet}`, agentTarget(target)];
}

/** Where the agent half forwards: a typed address, `host.docker.internal` on macOS, else the bound agent socket. */
function agentTarget(t: { darwin: boolean; agentPort: number; upstream?: RelayUpstream }): string {
  if (t.upstream) {
    const host = t.upstream.host.includes(":") ? `[${t.upstream.host}]` : t.upstream.host;
    return t.upstream.tls
      ? `OPENSSL:${host}:${t.upstream.port},verify=1,cafile=${CA_FILE}`
      : `TCP:${host}:${t.upstream.port}`;
  }
  return t.darwin
    ? `TCP:host.docker.internal:${t.agentPort}`
    : `UNIX-CONNECT:${AGENT_SOCKET_TARGET}`;
}

/** Stops the agent half's socat on one address: its exact listen argument, up to the source filter. */
function stopListenerCmd(address: string): string[] {
  return [PKILL, "-f", agentListen(address).replace(/[.]/g, "\\.")];
}

/** A network's IPv4 subnet, which a listener on it takes its sources from. */
async function subnetOf(docker: DockerClient, network: string): Promise<string> {
  const subnet = (await docker.networkInfo(network))?.subnet;
  if (!subnet) throw new Error(`The network ${network} has no IPv4 subnet.`);
  return subnet;
}

/** Joins the relay to an agent network when it isn't on it, reads its address there and starts the listener. */
async function listenOn(
  docker: DockerClient,
  id: string,
  i: RelayInputs,
  network: string,
): Promise<string> {
  let address = (await docker.containerNetworks(id))[network];
  if (address === undefined) {
    await docker.networkConnect(id, network, { aliases: [AGENT_RELAY_ALIAS] });
    address = (await docker.containerNetworks(id))[network];
  }
  if (!address) throw new Error(`The relay has no address on the network ${network}.`);
  const darwin = (i.platform ?? process.platform) === "darwin";
  const subnet = await subnetOf(docker, network);
  await docker.execDetached(id, {
    cmd: agentListenerCmd(address, {
      darwin,
      agentPort: i.agentPort,
      subnet,
      upstream: i.agentUpstream,
    }),
    user: `${i.serverUid}:${i.serverGid}`,
  });
  return address;
}

/** A relay's chain: its runner's (`chainKey`) and its name. */
const chainOf = (i: { sid6: string; prefix?: string; chainKey?: string }) =>
  `${i.chainKey ?? ""}:${relayName(i.sid6, i.prefix)}`;

/** Runs `fn` after every earlier operation on this relay in this process. */
function inChain<T>(name: string, fn: () => Promise<T>): Promise<T> {
  // One at a time per relay (per runner) in this process: two workloads ensured at once would both recreate a changed relay.
  const run = (relayChains.get(name) ?? Promise.resolve()).then(fn);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  relayChains.set(name, tail);
  void tail.then(() => {
    if (relayChains.get(name) === tail) relayChains.delete(name);
  });
  return run;
}

/**
 * An existing drive network that isn't `internal` (made before it was) is kept by `networkCreate`, so it is checked at
 * each ensure, the first one after boot included. With no container but the relay on it, it is recreated (the caller
 * removes the relay and the network); with a sidecar attached it can't be, and the log warns.
 */
async function driveNetworkNeedsRecreate(
  docker: DockerClient,
  network: string,
  relayId: string | undefined,
  i: RelayInputs,
): Promise<boolean> {
  const info = await docker.networkInfo(network);
  if (!info || info.internal) return false;
  if (info.containerIds.some((id) => id !== relayId)) {
    i.log?.warn(
      { network },
      "the drive network isn't internal and a sidecar is attached to it, so it is kept until no sidecar runs",
    );
    return false;
  }
  return true;
}

async function ensureRelayNow(
  docker: DockerClient,
  i: RelayInputs,
  /** The agent network the caller listens on itself (`joinRelay`), skipped here. */
  except?: string,
): Promise<string> {
  const darwin = (i.platform ?? process.platform) === "darwin";
  // A way out of the drive network: to the host on macOS, to a typed server address on an SSH runner.
  const needsOut = darwin || i.agentUpstream !== undefined;
  const name = relayName(i.sid6, i.prefix);
  const driveNet = driveNetworkName(i.sid6, i.prefix);
  const relayOut = relayOutNetworkName(i.sid6, i.prefix);
  const labels = { [LABEL_RELAY_SERVER]: i.serverId };
  const imageId = await resolveImage(docker, i);

  // The agent networks a relay is on: its listeners there are execs, gone once it stops, so a relay started again or
  // recreated listens on each of them again, and no awake agent loses Brownie.
  const agentNetworksOf = async (id: string) =>
    Object.keys(await docker.containerNetworks(id)).filter((n) => n !== driveNet && n !== relayOut);
  const listenAgain = async (id: string, networks: string[]) => {
    for (const network of networks.filter((n) => n !== except))
      await listenOn(docker, id, i, network).catch(() => undefined); // removed meanwhile: its workload is gone
  };
  // A running relay listens on each of its agent networks again too: a listener that died comes back, and one still
  // there keeps its address (the new one exits at once).
  const started = async (c: { id: string; running: boolean }) => {
    if (!c.running) await docker.start(c.id);
    await listenAgain(c.id, await agentNetworksOf(c.id));
    return c.id;
  };
  const removeRelay = async (id: string) => {
    await docker.stop(id, 5);
    await docker.remove(id, { force: true });
  };

  let existing = await docker.findContainer(name);
  // Never another server's: two servers on one daemon can't share a relay, and this one doesn't remove theirs.
  if (existing && existing.labels[LABEL_RELAY_SERVER] !== i.serverId)
    throw new Error(`A container named ${name} exists that belongs to another server.`);
  let agentNetworks: string[] = [];
  if (await driveNetworkNeedsRecreate(docker, driveNet, existing?.id, i)) {
    if (existing) {
      agentNetworks = await agentNetworksOf(existing.id);
      await removeRelay(existing.id);
      existing = undefined;
    }
    await docker.networkRemove(driveNet);
  }
  // Internal: the drive network reaches nothing outside it (spec §9.4). The relay's way out, when it needs one (macOS,
  // a typed address), is `relay-out`.
  await docker.networkCreate(driveNet, { labels, internal: true });

  const spec = {
    Image: imageId,
    User: `${i.serverUid}:${i.serverGid}`,
    // Bound to its address on the drive network (the name `drive` is the relay itself there), so 7070 is never offered
    // on an agent network the relay joins, and from the drive network's sources alone: an agent that routes to that
    // address through the relay's address on its own network reaches it there (it is local to the relay) and is refused.
    Cmd: [
      `TCP-LISTEN:${DRIVE_RELAY_PORT},fork,reuseaddr,bind=drive,range=${await subnetOf(docker, driveNet)}`,
      darwin ? `TCP:host.docker.internal:${i.drivePort}` : `UNIX-CONNECT:${SOCKET_TARGET}`,
    ],
    HostConfig: {
      NetworkMode: driveNet,
      CapDrop: ["ALL"],
      ReadonlyRootfs: true,
      SecurityOpt: ["no-new-privileges:true"],
      // The relay forwards no packet between its networks: an agent with its own routes gets nowhere through it.
      Sysctls: { "net.ipv4.ip_forward": "0", "net.ipv4.conf.all.forwarding": "0" },
      RestartPolicy: { Name: "unless-stopped" as const },
      ...(darwin
        ? {}
        : {
            Mounts: [
              {
                Type: "bind" as const,
                Source: i.driveSocket,
                Target: SOCKET_TARGET,
                ReadOnly: false,
              },
              // With a typed address the agent half goes out over `relay-out`: no agent socket is bound.
              ...(i.agentUpstream
                ? []
                : [
                    {
                      Type: "bind" as const,
                      Source: i.agentSocket,
                      Target: AGENT_SOCKET_TARGET,
                      ReadOnly: false,
                    },
                  ]),
            ],
          }),
    },
    NetworkingConfig: { EndpointsConfig: { [driveNet]: { Aliases: ["drive"] } } },
  } satisfies ContainerCreateOptions;
  const identity = i.socketIdentity ?? localSocketIdentity;
  const hash = createHash("sha256")
    .update(
      stableJson({
        spec,
        socket: darwin ? null : await identity(i.driveSocket),
        agentSocket: darwin || i.agentUpstream ? null : await identity(i.agentSocket),
        // The agent listeners' target on macOS, or a typed address: they are execs, so a new one takes a new relay.
        agentPort: darwin ? i.agentPort : null,
        agentUpstream: i.agentUpstream ?? null,
      }),
    )
    .digest("hex");

  if (existing) {
    if (existing.labels[LABEL_RELAY_SPEC] === hash) return started(existing);
    agentNetworks = await agentNetworksOf(existing.id);
    await removeRelay(existing.id);
  }

  if (needsOut) await docker.networkCreate(relayOut, { labels });
  let id: string;
  try {
    id = await docker.create({
      name,
      ...spec,
      Labels: { [LABEL_RELAY_SERVER]: i.serverId, [LABEL_RELAY_SPEC]: hash },
    });
  } catch (err) {
    // Created meanwhile by another process of this server: that one is used when it has this spec.
    if (statusOf(err) !== 409) throw err;
    const raced = await docker.findContainer(name);
    if (
      !raced ||
      raced.labels[LABEL_RELAY_SERVER] !== i.serverId ||
      raced.labels[LABEL_RELAY_SPEC] !== hash
    )
      throw err;
    return started(raced);
  }
  if (needsOut) await docker.networkConnect(id, relayOut);
  await docker.start(id);
  await listenAgain(id, agentNetworks);
  return id;
}

async function resolveImage(docker: DockerClient, i: RelayInputs): Promise<string> {
  let id = await docker.imageId(i.image);
  if (!id) {
    await docker.pull(i.image, i.signal ?? AbortSignal.timeout(5 * 60_000));
    id = await docker.imageId(i.image);
  }
  if (!id) throw new Error(`The relay image ${i.image} isn't available.`);
  return id;
}
