import { AgentStartError } from "../../agents/errors.ts";
import {
  AGENT_SUBNET_PREFIX,
  AGENT_SUBNETS_FULL,
  type WorkloadSubnets,
} from "../isolation/docker/networks.ts";

/**
 * A test's subnet ledger with no database behind it: `allocateSubnet`'s rules (the owner's own /28, else the lowest
 * free one; an avoided one given up) over a map. `held` shows what each owner holds.
 */
export function memoryWorkloadSubnets(
  pool = "10.213.0.0/16",
): WorkloadSubnets & { held: Map<string, string> } {
  const held = new Map<string, string>();
  const [ip, bits] = pool.split("/");
  const start = (ip ?? "").split(".").reduce((n, o) => n * 256 + Number(o), 0);
  const count = 2 ** (AGENT_SUBNET_PREFIX - Number(bits));
  const block = 2 ** (32 - AGENT_SUBNET_PREFIX);
  const cidrAt = (i: number) => {
    const n = start + i * block;
    return `${[24, 16, 8, 0].map((s) => Math.floor(n / 2 ** s) % 256).join(".")}/${AGENT_SUBNET_PREFIX}`;
  };
  return {
    held,
    async allocate(ownerId, avoid) {
      const mine = held.get(ownerId);
      if (mine && !avoid.includes(mine)) return mine;
      held.delete(ownerId);
      const taken = new Set([...avoid, ...held.values()]);
      for (let i = 0; i < count; i++) {
        const cidr = cidrAt(i);
        if (taken.has(cidr)) continue;
        held.set(ownerId, cidr);
        return cidr;
      }
      throw new AgentStartError(AGENT_SUBNETS_FULL);
    },
    async free(ownerId) {
      held.delete(ownerId);
    },
  };
}
