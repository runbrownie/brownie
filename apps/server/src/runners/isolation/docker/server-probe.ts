import { namesServerId } from "@brownie/shared";
import { runThrowaway } from "../../../harnesses/throwaway.ts";
import type { DockerClient } from "../../../runtime/docker/client.ts";
import type { ServerProbe } from "../../types.ts";
import { IMAGE_BWN, LABEL_SERVER } from "./container-spec.ts";
import {
  ensureWorkloadNetwork,
  gatewayOf,
  removeWorkloadNetwork,
  type WorkloadSubnets,
} from "./networks.ts";
import { AGENT_RELAY_URL, joinRelay, leaveRelay, type RelayInputs } from "./relay.ts";

/** The probe network's owner in the subnet ledger, and its ref in the names: one stable network, never an agent's. */
export const PROBE_OWNER = "probe";
/** How long the probe container may run (the same bound as a start's mount wait). */
export const PROBE_MS = 15_000;
/** `bwn status --server-id` exits 2 for another server's id (apps/cli). */
const EXIT_DIFFERENT = 2;

/** The port the LAN probe connects to on the bridge gateway: nothing listens there, so the host answers or stays silent. */
export const LAN_PROBE_PORT = 1;
/** How long the LAN probe's connect may take before it counts as dropped. */
const LAN_CONNECT_S = 5;
/** curl's exit codes: it couldn't connect (refused, unreachable), and it timed out. */
const CURL_COULDNT_CONNECT = 7;
const CURL_TIMED_OUT = 28;

/** The probe network's name, `<prefix>-<sid6>-net-probe`: its bridge is `brn`-named like an agent's (spec §9.4). */
export const probeNetworkName = (sid6: string, prefix = "brownie") => `${prefix}-${sid6}-net-probe`;

/**
 * Whether the server with `serverId` answers on the relay (runners spec §9.3), asked the way an agent would: a
 * throwaway container (the §8.2 hardening, `runThrowaway`) runs the image's `bwn status --server-id` on a probe
 * network of its own, which has its own /28 and the relay joined like an agent's network. The network is removed after,
 * its /28 freed. 0 with stdout naming this server (`namesServerId`) is the right server, 2 another one, anything else
 * (or a timeout) no answer. Throws when the probe
 * couldn't run (no relay, no image, Docker's error); the caller's check says it couldn't reach Brownie then.
 */
export async function probeServerThroughRelay(
  docker: DockerClient,
  i: {
    serverId: string;
    sid6: string;
    prefix: string;
    image: string;
    subnets: WorkloadSubnets;
    relay: RelayInputs | undefined;
    ensureImage: (image: string, signal: AbortSignal) => Promise<void>;
    log?: { warn(o: object, msg: string): void };
  },
): Promise<ServerProbe> {
  if (!i.relay) throw new Error("the server-address probe needs the relay");
  const name = probeNetworkName(i.sid6, i.prefix);
  await i.ensureImage(i.image, AbortSignal.timeout(5 * 60_000));
  await ensureWorkloadNetwork(docker, i.subnets, {
    ownerId: PROBE_OWNER,
    sid6: i.sid6,
    ref: PROBE_OWNER,
    name,
    labels: { [LABEL_SERVER]: i.serverId },
  });
  try {
    await joinRelay(docker, { ...i.relay, network: name });
    const container = probeContainerName(i.sid6, i.prefix, "server");
    await removeLeftover(docker, container);
    const r = await runThrowaway(docker, {
      name: container,
      image: i.image,
      serverId: i.serverId,
      cmd: [IMAGE_BWN, "status", "--server-id", i.serverId],
      env: [`BROWNIE_URL=${AGENT_RELAY_URL}`],
      timeoutMs: PROBE_MS,
      network: name,
      ...(i.log ? { log: i.log } : {}),
    });
    if (r === "timeout") return "unreachable";
    if (r.code === 0 && namesServerId(r.stdout, i.serverId)) return "match";
    return r.code === EXIT_DIFFERENT ? "different" : "unreachable";
  } finally {
    await leaveRelay(docker, {
      sid6: i.sid6,
      prefix: i.prefix,
      serverId: i.serverId,
      network: name,
    }).catch((err: unknown) => i.log?.warn({ err }, "the relay leaving the probe network failed"));
    await removeWorkloadNetwork(docker, i.subnets, { ownerId: PROBE_OWNER, name }).catch(
      (err: unknown) => i.log?.warn({ err }, "removing the probe network failed"),
    );
  }
}

/** A runner check's probe container, `<prefix>-<sid6>-probe-<what>`: one a crash left is removed before the next run. */
export const probeContainerName = (sid6: string, prefix: string, what: string) =>
  `${prefix}-${sid6}-probe-${what}`;

/** Removes the container of exactly this name, if one is there (what an earlier probe's crash left). */
export async function removeLeftover(docker: DockerClient, name: string): Promise<void> {
  const left = await docker.findContainer(name);
  if (left) await docker.remove(left.id, { force: true });
}

/**
 * What the LAN probe found (runners spec §9.4): the bridge gateway refused the connection ("refused": packets from an
 * agent network reach the host), or accepted it ("reached"); the connect timed out ("timeout": the operator's rules
 * drop them); or the probe gave no reading ("unknown").
 */
export type LanProbe = "refused" | "reached" | "timeout" | "unknown";

/**
 * The LAN probe (runners spec §9.4): a throwaway container (the §8.2 hardening, `runThrowaway`) on the probe network,
 * whose bridge is `brn`-named like an agent's, connects to the bridge gateway on port 1 with the image's
 * `/usr/bin/curl`. The network is removed after, its /28 freed. Throws when the probe couldn't run.
 */
export async function probeLan(
  docker: DockerClient,
  i: {
    serverId: string;
    sid6: string;
    prefix: string;
    image: string;
    subnets: WorkloadSubnets;
    ensureImage: (image: string, signal: AbortSignal) => Promise<void>;
    log?: { warn(o: object, msg: string): void };
  },
): Promise<LanProbe> {
  const network = probeNetworkName(i.sid6, i.prefix);
  await i.ensureImage(i.image, AbortSignal.timeout(5 * 60_000));
  const cidr = await ensureWorkloadNetwork(docker, i.subnets, {
    ownerId: PROBE_OWNER,
    sid6: i.sid6,
    ref: PROBE_OWNER,
    name: network,
    labels: { [LABEL_SERVER]: i.serverId },
  });
  try {
    const name = probeContainerName(i.sid6, i.prefix, "lan");
    await removeLeftover(docker, name);
    const r = await runThrowaway(docker, {
      name,
      image: i.image,
      serverId: i.serverId,
      cmd: [
        "/usr/bin/curl",
        "-sS",
        "-o",
        "/dev/null",
        "--connect-timeout",
        String(LAN_CONNECT_S),
        "--max-time",
        String(LAN_CONNECT_S + 3),
        `telnet://${gatewayOf(cidr)}:${LAN_PROBE_PORT}`,
      ],
      timeoutMs: PROBE_MS,
      network,
      ...(i.log ? { log: i.log } : {}),
    });
    if (r === "timeout") return "unknown";
    if (r.code === CURL_TIMED_OUT) return "timeout";
    if (r.code === CURL_COULDNT_CONNECT) return "refused";
    return r.code === 0 ? "reached" : "unknown";
  } finally {
    await removeWorkloadNetwork(docker, i.subnets, { ownerId: PROBE_OWNER, name: network }).catch(
      (err: unknown) => i.log?.warn({ err }, "removing the probe network failed"),
    );
  }
}
