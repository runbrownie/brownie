import { type Db, schema } from "@brownie/db";
import {
  type CapabilityView,
  capabilityView,
  type Layer,
  type ProfileDetail,
  resolveCapabilities,
} from "@brownie/shared";
import { eq } from "drizzle-orm";
import { viewKitLayers } from "../agents/config-resolver.ts";
import { secretDisplayNames } from "../agents/config-service.ts";
import type { KitIndex } from "../kits/kit-index.ts";

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * A profile's effective view (plan Task 10): what a child spawned from it carries, `default` first (a child carries it
 * too), then the profile's kits in order, then its own env, secrets, MCP servers and skills. Kit projects are left out:
 * a spawned child's projects are its spawner's. A missing or invalid kit is marked, never thrown. Undefined while
 * profile.yaml doesn't parse.
 */
export async function profileView(
  db: Db,
  kits: Pick<KitIndex, "layerOf">,
  detail: ProfileDetail,
): Promise<CapabilityView | undefined> {
  const config = detail.config;
  if (!config) return undefined;
  const [row] = await db
    .select({ config: schema.profiles.config })
    .from(schema.profiles)
    .where(eq(schema.profiles.name, detail.name));
  const bundled = row?.config?.bundledSkills ?? [];
  let mcpServers: Record<string, unknown> = {};
  const mcp = detail.files.find((f) => f.file === "mcp.json")?.content;
  if (mcp) {
    try {
      const parsed: unknown = JSON.parse(mcp);
      if (isObj(parsed) && isObj(parsed.mcpServers)) mcpServers = parsed.mcpServers;
    } catch {
      // An unparseable mcp.json is the profile's issue; the view lists no servers from it.
    }
  }
  const view = await viewKitLayers(kits, ["default", ...config.kits]);
  const own: Layer = {
    source: { kind: "own" },
    env: config.env,
    secrets: config.secrets,
    git: {},
    mcpServers,
    skills: [
      ...bundled.map((name) => ({ name, kind: "bundled" as const })),
      ...config.skills.map((name) => ({ name, kind: "library" as const })),
    ],
    projects: [],
  };
  const layers = [...view.layers.map((l) => ({ ...l, projects: [] })), own];
  return capabilityView(resolveCapabilities(layers), view.kits, await secretDisplayNames(db));
}
