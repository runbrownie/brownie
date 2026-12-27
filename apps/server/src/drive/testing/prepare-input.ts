import type { Entry } from "@brownie/shared";
import type { Effective } from "../../agents/config-resolver.ts";
import type { PrepareInput } from "../prepare.ts";

const own = { kind: "own" } as const;
export const skill = (
  key: string,
  value: Entry<unknown>["value"],
  source: Entry<unknown>["source"] = own,
) =>
  ({ key, value, source, overridden: [] }) as Entry<{ kind: "library" | "bundled"; dir?: string }>;

/** A start of `ref` on a Docker runner unless `driveRoot` and `cwd` say otherwise. */
export function input(
  ref: string,
  o: {
    harness?: "claude" | "codex" | "antigravity";
    skills?: ReturnType<typeof skill>[];
    driveRoot?: string;
    cwd?: string;
    ownerId?: string;
    session?: string;
  } = {},
): PrepareInput {
  const harness = o.harness ?? "claude";
  return {
    ownerId: o.ownerId ?? `id-${ref}`,
    ownerRef: ref,
    ref: o.session ?? ref,
    owner: !o.session,
    cwd: o.cwd ?? "/home/agent",
    driveRoot: o.driveRoot ?? "/home/agent/brownie",
    bwnPath: "/usr/local/bin/bwn",
    home: "/home/agent",
    handle: ref,
    self: { ref, handle: ref },
    displayName: "Dev",
    description: "Builds things.",
    effective: {
      doc: { settings: {}, mcp: {} },
      config: { harness, skills: [], permissionMode: "auto" },
      persona: null,
      capabilities: { skills: o.skills ?? [], mcpServers: [], env: [] },
    } as unknown as Effective,
    fromImage: true,
    manager: { kind: "human", ref: "u1", handle: "sam", name: "Sam" },
    peers: [],
    reports: [],
    humans: [],
    shared: { everyone: "/home/agent/brownie/shared/everyone", projects: [], all: false },
    mcpUrl: "http://relay/mcp",
    kind: "persistent",
    spawner: null,
    spawning: false,
    secretNames: [],
    descriptionWrittenBy: null,
    chiefOfStaff: null,
    credential: { kind: "api_key" },
  };
}
