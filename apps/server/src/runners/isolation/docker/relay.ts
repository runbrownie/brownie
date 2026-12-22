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
/** Where the server's drive socket appears inside the relay. */
const SOCKET_TARGET = "/run/brownie/drive.sock";

// `prefix` is `brownie` in production; a test passes its own.
export const relayName = (sid6: string, prefix = "brownie") => `${prefix}-${sid6}-relay`;
export const driveNetworkName = (sid6: string, prefix = "brownie") => `${prefix}-${sid6}-drive`;
export const relayOutNetworkName = (sid6: string, prefix = "brownie") =>
  `${prefix}-${sid6}-relay-out`;

export interface RelayInputs {
  sid6: string;
  serverId: string;
  serverUid: number;
  serverGid: number;
  /** The server's drive socket (`BROWNIE_DRIVE_SOCKET`), bound into the relay on Linux. */
  driveSocket: string;
  /** The drive's port on this machine, which the relay reaches over TCP on macOS. */
  drivePort: number;
  /** `BROWNIE_RELAY_IMAGE`. */
  image: string;
  /** The name prefix, `brownie` by default. */
  prefix?: string;
  /** Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  signal?: AbortSignal;
}

/** The socket file's identity: a server restart makes a new file, and a bind of the old one goes stale. */
function socketIdentity(file: string): string {
  try {
    const st = fs.statSync(file);
    return `${st.dev}:${st.ino}`;
  } catch {
    return "";
  }
}

/** The tail of each relay's ensures (`ensureRelay`); dropped once it settles with nothing after it. */
const relayChains = new Map<string, Promise<void>>();

const statusOf = (err: unknown) => (err as { statusCode?: number } | null)?.statusCode;

/**
 * The drive half of the relay (spec §9.2): one container per Docker runner, `brownie-<sid6>-relay`, run as the server's
 * own uid:gid so it can open the server's 0600 socket, with nothing else: no capabilities, a read-only root,
 * no-new-privileges. On the runner's drive network, as `drive`, it forwards port 7070 and only that port to the drive
 * socket. On macOS unix sockets don't cross into Docker's VM, so it forwards over TCP to `host.docker.internal` on its own
 * `relay-out` network instead. A relay whose spec differs from what's wanted is recreated; a stopped one of the same spec
 * is started; one another server labelled is never touched. Ensures of one relay run one at a time in this process, and
 * one another process created meanwhile is used. Returns the container id.
 */
export function ensureRelay(docker: DockerClient, i: RelayInputs): Promise<string> {
  // One at a time per relay in this process: two workloads ensured at once would both recreate a changed relay.
  const name = relayName(i.sid6, i.prefix);
  const run = (relayChains.get(name) ?? Promise.resolve()).then(() => ensureRelayNow(docker, i));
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

async function ensureRelayNow(docker: DockerClient, i: RelayInputs): Promise<string> {
  const darwin = (i.platform ?? process.platform) === "darwin";
  const name = relayName(i.sid6, i.prefix);
  const driveNet = driveNetworkName(i.sid6, i.prefix);
  const imageId = await resolveImage(docker, i);

  const spec = {
    Image: imageId,
    User: `${i.serverUid}:${i.serverGid}`,
    Cmd: [
      `TCP-LISTEN:${DRIVE_RELAY_PORT},fork,reuseaddr`,
      darwin ? `TCP:host.docker.internal:${i.drivePort}` : `UNIX-CONNECT:${SOCKET_TARGET}`,
    ],
    HostConfig: {
      NetworkMode: driveNet,
      CapDrop: ["ALL"],
      ReadonlyRootfs: true,
      SecurityOpt: ["no-new-privileges:true"],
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
            ],
          }),
    },
    NetworkingConfig: { EndpointsConfig: { [driveNet]: { Aliases: ["drive"] } } },
  } satisfies ContainerCreateOptions;
  const hash = createHash("sha256")
    .update(stableJson({ spec, socket: darwin ? null : socketIdentity(i.driveSocket) }))
    .digest("hex");

  const started = async (c: { id: string; running: boolean }) => {
    if (!c.running) await docker.start(c.id);
    return c.id;
  };
  const existing = await docker.findContainer(name);
  if (existing) {
    // Never another server's: two servers on one daemon can't share a relay, and this one doesn't remove theirs.
    if (existing.labels[LABEL_RELAY_SERVER] !== i.serverId)
      throw new Error(`A container named ${name} exists that belongs to another server.`);
    if (existing.labels[LABEL_RELAY_SPEC] === hash) return started(existing);
    await docker.stop(existing.id, 5);
    await docker.remove(existing.id, { force: true });
  }

  const labels = { [LABEL_RELAY_SERVER]: i.serverId };
  // Internal: the drive network reaches nothing outside it (spec §9.4). On macOS the relay's way out is `relay-out`.
  await docker.networkCreate(driveNet, { labels, internal: true });
  if (darwin) await docker.networkCreate(relayOutNetworkName(i.sid6, i.prefix), { labels });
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
  if (darwin) await docker.networkConnect(id, relayOutNetworkName(i.sid6, i.prefix));
  await docker.start(id);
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
