import { runThrowaway } from "../../../harnesses/throwaway.ts";
import type { DockerClient } from "../../../runtime/docker/client.ts";
import type { ServerProbe } from "../../types.ts";
import { IMAGE_BWN, LABEL_SERVER } from "./container-spec.ts";
import { ensureWorkloadNetwork, removeWorkloadNetwork, type WorkloadSubnets } from "./networks.ts";
import { AGENT_RELAY_URL, joinRelay, leaveRelay, type RelayInputs } from "./relay.ts";

/** The probe network's owner in the subnet ledger, and its ref in the names: one stable network, never an agent's. */
export const PROBE_OWNER = "probe";
/** How long the probe container may run (the same bound as a start's mount wait). */
export const PROBE_MS = 15_000;
/** `bwn status --server-id` exits 2 for another server's id (apps/cli). */
const EXIT_DIFFERENT = 2;

/** The probe network's name, `<prefix>-<sid6>-net-probe`: its bridge is `brn`-named like an agent's (spec §9.4). */
export const probeNetworkName = (sid6: string, prefix = "brownie") => `${prefix}-${sid6}-net-probe`;

/**
 * Whether the server with `serverId` answers on the relay (runners spec §9.3), asked the way an agent would: a
 * throwaway container (the §8.2 hardening, `runThrowaway`) runs the image's `bwn status --server-id` on a probe
 * network of its own, which has its own /28 and the relay joined like an agent's network. The network is removed after,
 * its /28 freed. 0 is the right server, 2 another one, anything else (or a timeout) no answer. Throws when the probe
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
    const r = await runThrowaway(docker, {
      image: i.image,
      serverId: i.serverId,
      cmd: [IMAGE_BWN, "status", "--server-id", i.serverId],
      env: [`BROWNIE_URL=${AGENT_RELAY_URL}`],
      timeoutMs: PROBE_MS,
      network: name,
      ...(i.log ? { log: i.log } : {}),
    });
    if (r === "timeout") return "unreachable";
    if (r.code === 0) return "match";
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
