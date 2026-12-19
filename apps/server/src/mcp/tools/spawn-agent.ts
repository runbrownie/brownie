import { type AgentStatus, HARNESSES, type HarnessId, spawnAgentToolSchema } from "@brownie/shared";
import {
  callerOf,
  callIdOf,
  type McpServer,
  type ToolContext,
  type ToolRegistration,
  textResult,
  toolError,
} from "../server.ts";

export type SpawnArgs = { profile: string; suffix?: string; description: string; prompt: string };
export type SpawnResult =
  | {
      ok: true;
      handle: string;
      /** The new agent as `<@ref|handle>`. */
      mention: string;
      agentId: string;
      status: AgentStatus;
      warnings?: string[];
    }
  | { ok: false; message: string };
/**
 * What a spawner is told about one profile it may spawn. `skills` is already the union of the Library skills it lists
 * and the ones bundled in its `skills/` folder, plus its kits' skills; `kits` are the names it lists, in order
 * (`ProfileIndex.spawnable`).
 */
export type SpawnableProfile = {
  name: string;
  description: string;
  harness: HarnessId;
  skills: string[];
  kits: string[];
};

/**
 * The "Your profiles:" block of `spawn_agent`'s description (spec §9): one line per allowed profile, sorted by name,
 * `- <name> (<Harness label>): <description>.[ Skills: a, b.][ Kits: x, y]` with the skills sorted and the kits as listed. A description's whitespace collapses to single
 * spaces, so a hand-edited one can't break out of its line or pose as another entry.
 */
export function spawnProfilesBlock(profiles: SpawnableProfile[]): string {
  const lines = [...profiles]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((p) => {
      const description = p.description.replace(/\s+/g, " ").trim();
      const end = /[.!?]$/.test(description) ? "" : ".";
      const skills = p.skills.length ? ` Skills: ${[...p.skills].sort().join(", ")}` : "";
      const kits = p.kits.length ? `${skills ? ". " : " "}Kits: ${p.kits.join(", ")}` : "";
      return `- ${p.name} (${HARNESSES[p.harness].label}): ${description}${end}${skills}${kits}`;
    });
  return ["Your profiles:", ...lines].join("\n");
}

export interface SpawnPort {
  spawn(callerId: string, args: SpawnArgs, callId: string | null): Promise<SpawnResult>;
}

/**
 * `spawn_agent` (spec §7.1, §9). Registered only for a caller that `maySpawn`; the profile enum is its allowlist (its
 * `may_spawn` ∩ the valid profiles), and the description lists each allowed profile's description and skills.
 */
export function spawnAgentTool(d: {
  spawn: SpawnPort;
  profiles: [SpawnableProfile, ...SpawnableProfile[]];
  /** The caller's harness: how its MCP client names the calling tool row (see `callIdOf`). */
  harness: HarnessId | undefined;
}): ToolRegistration {
  const names = d.profiles.map((p) => p.name) as [string, ...string[]];
  return {
    register(server: McpServer) {
      server.registerTool(
        "spawn_agent",
        {
          description:
            "Spawn a fresh agent from one of your profiles for one phase of work. Its handle ends in a random 5-character suffix, so use the returned mention. Returns at once: the agent tells you with `send_message` (its text output is not forwarded), and you can message it or read its session with `read_session`. Its first message is your prompt, so make the brief complete and name, by mention, the collaborators it will work with.\n\n" +
            spawnProfilesBlock(d.profiles),
          inputSchema: spawnAgentToolSchema(names),
        },
        async (args: SpawnArgs, tctx: ToolContext) => {
          const r = await d.spawn.spawn(callerOf(tctx), args, callIdOf(tctx, d.harness));
          if (!r.ok) return toolError(r.message);
          return textResult({
            handle: r.handle,
            mention: r.mention,
            agent_id: r.agentId,
            status: r.status,
            ...(r.warnings?.length ? { warnings: r.warnings } : {}),
          });
        },
      );
    },
  };
}
