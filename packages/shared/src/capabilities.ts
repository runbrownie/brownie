import { z } from "zod";
import { canonicalJson } from "./config-merge.ts";

export type LayerSource = { kind: "default" } | { kind: "kit"; name: string } | { kind: "own" };
export type Layer = {
  source: LayerSource;
  /** Literals. */
  env: Record<string, string>;
  /** ENV name -> secret key. */
  secrets: Record<string, string>;
  /** Git host -> secret key. */
  git: Record<string, string>;
  /** Whole entries. */
  mcpServers: Record<string, unknown>;
  skills: { name: string; kind: "library" | "bundled"; dir?: string }[];
  projects: string[];
};
export type Entry<V> = {
  key: string;
  value: V;
  source: LayerSource;
  /** Earlier layers' values for the same key, oldest first. */
  overridden: { source: LayerSource; value: V }[];
};
export type EnvValue = { kind: "literal"; value: string } | { kind: "secret"; key: string };
export type SkillValue = { kind: "library" | "bundled"; dir?: string };
export type Capabilities = {
  env: Entry<EnvValue>[];
  git: Entry<string>[];
  mcpServers: Entry<unknown>[];
  skills: Entry<SkillValue>[];
  projects: Entry<true>[];
};

type Defined<V> = { key: string; value: V };

/** The one merge rule: per key, the last layer that defines it wins; nothing is removed. */
function merge<V>(layers: Layer[], defs: (l: Layer) => Defined<V>[]): Entry<V>[] {
  const byKey = new Map<string, { layer: number; source: LayerSource; value: V }[]>();
  layers.forEach((l, layer) => {
    // A layer defines a key once; if a caller repeats one, the later definition replaces the earlier.
    const own = new Map<string, V>();
    for (const d of defs(l)) own.set(d.key, d.value);
    for (const [key, value] of own) {
      const list = byKey.get(key) ?? [];
      list.push({ layer, source: l.source, value });
      byKey.set(key, list);
    }
  });
  const out: (Entry<V> & { layer: number })[] = [];
  for (const [key, list] of byKey) {
    const win = list[list.length - 1];
    if (!win) continue;
    out.push({
      key,
      value: win.value,
      source: win.source,
      overridden: list.slice(0, -1).map((o) => ({ source: o.source, value: o.value })),
      layer: win.layer,
    });
  }
  out.sort((x, y) => x.layer - y.layer || (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
  return out.map(({ layer: _layer, ...e }) => e);
}

/** Layers in order (default, kits as listed, own); the last to define a key wins. */
export function resolveCapabilities(layers: Layer[]): Capabilities {
  return {
    // Literal env and secret mapping share one key space. In-layer duplicates are validated
    // elsewhere; if one reaches here, the secret (listed after env) wins rather than crashing.
    env: merge<EnvValue>(layers, (l) => [
      ...Object.entries(l.env).map(([key, value]) => ({
        key,
        value: { kind: "literal", value } as EnvValue,
      })),
      ...Object.entries(l.secrets).map(([key, k]) => ({
        key,
        value: { kind: "secret", key: k } as EnvValue,
      })),
    ]),
    git: merge<string>(layers, (l) =>
      Object.entries(l.git).map(([key, value]) => ({ key, value })),
    ),
    mcpServers: merge<unknown>(layers, (l) =>
      Object.entries(l.mcpServers).map(([key, value]) => ({ key, value })),
    ),
    skills: merge<SkillValue>(layers, (l) =>
      l.skills.map((s) => ({
        key: s.name,
        value: s.dir === undefined ? { kind: s.kind } : { kind: s.kind, dir: s.dir },
      })),
    ),
    projects: merge<true>(layers, (l) => l.projects.map((key) => ({ key, value: true as const }))),
  };
}

function changed<V>(before: Entry<V>[], after: Entry<V>[], id: (v: V) => string): string[] {
  const b = new Map(before.map((e) => [e.key, e]));
  const a = new Map(after.map((e) => [e.key, e]));
  const out: string[] = [];
  for (const key of new Set([...b.keys(), ...a.keys()])) {
    const x = b.get(key);
    const y = a.get(key);
    if (!x || !y || id(x.value) !== id(y.value)) out.push(key);
  }
  return out;
}

/**
 * Sorted key NAMES (never values) whose effective value changed, or that were added or removed.
 * A change of winning source alone (same effective value) is not a change.
 */
export function capabilityChanges(before: Capabilities, after: Capabilities): string[] {
  const names = new Set([
    ...changed(before.env, after.env, canonicalJson),
    ...changed(before.git, after.git, canonicalJson),
    ...changed(before.mcpServers, after.mcpServers, canonicalJson),
    ...changed(before.skills, after.skills, canonicalJson),
    ...changed(before.projects, after.projects, canonicalJson),
  ]);
  return [...names].sort();
}

// ---------- The effective view (spec §7.2, §13.3): what Configure and the profile page render ----------

const layerSourceSchema = z.union([
  z.object({ kind: z.literal("default") }),
  z.object({ kind: z.literal("kit"), name: z.string() }),
  z.object({ kind: z.literal("own") }),
]);

/**
 * An env entry's value as shown: a literal as the config view shows it, or a secret by key and display name (null when
 * the vault has no such key), NEVER its value.
 */
export const envViewValueSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("literal"), value: z.string() }),
  z.object({ kind: z.literal("secret"), key: z.string(), displayName: z.string().nullable() }),
]);
export type EnvViewValue = z.infer<typeof envViewValueSchema>;

/** An MCP server entry summarised: what it runs (`command` and `args`) or where it connects (`url`); no env values. */
export const mcpViewValueSchema = z.object({
  type: z.string().optional(),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  url: z.string().optional(),
  /** The env NAMES the entry sets, sorted. */
  envNames: z.array(z.string()),
});
export type McpViewValue = z.infer<typeof mcpViewValueSchema>;

const viewEntrySchema = <V extends z.ZodType>(value: V) =>
  z.object({
    key: z.string(),
    value,
    source: layerSourceSchema,
    /** Earlier layers' values for the same key, oldest first. */
    overridden: z.array(z.object({ source: layerSourceSchema, value })),
    /** A secret key the vault doesn't hold (env only): the start fails closed on it. */
    missing: z.literal("secret").optional(),
  });

/**
 * The effective capabilities with where each came from: the kits in layer order (`default` first; one that is missing
 * or invalid is marked and contributes nothing), then per key the winner, its source and what it overrides.
 */
export const capabilityViewSchema = z.object({
  kits: z.array(
    z.object({
      name: z.string(),
      source: layerSourceSchema,
      missing: z.literal("kit").optional(),
    }),
  ),
  env: z.array(viewEntrySchema(envViewValueSchema)),
  mcpServers: z.array(viewEntrySchema(mcpViewValueSchema)),
  skills: z.array(viewEntrySchema(z.object({ kind: z.enum(["library", "bundled"]) }))),
  projects: z.array(viewEntrySchema(z.literal(true))),
});
export type CapabilityView = z.infer<typeof capabilityViewSchema>;
export type CapabilityViewKit = CapabilityView["kits"][number];

const str = (v: unknown): v is string => typeof v === "string";

/** An MCP entry as `mcpViewValueSchema` shows it. */
export function mcpViewValue(entry: unknown): McpViewValue {
  const e = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
  const env = typeof e.env === "object" && e.env !== null ? Object.keys(e.env).sort() : [];
  return {
    ...(str(e.type) ? { type: e.type } : {}),
    ...(str(e.command) ? { command: e.command } : {}),
    ...(Array.isArray(e.args) ? { args: e.args.filter(str) } : {}),
    ...(str(e.url) ? { url: e.url } : {}),
    envNames: env,
  };
}

/**
 * The view of resolved capabilities. `secrets` is the vault's key -> display name; a secret key it lacks is shown with
 * a null display name and `missing: "secret"`. Skill dirs (host paths) are left out.
 */
export function capabilityView(
  caps: Capabilities,
  kits: CapabilityViewKit[],
  secrets: ReadonlyMap<string, string>,
): CapabilityView {
  const env = (v: EnvValue): EnvViewValue =>
    v.kind === "literal"
      ? { kind: "literal", value: v.value }
      : { kind: "secret", key: v.key, displayName: secrets.get(v.key) ?? null };
  const map = <V, W>(entries: Entry<V>[], f: (v: V) => W) =>
    entries.map((e) => ({
      key: e.key,
      value: f(e.value),
      source: e.source,
      overridden: e.overridden.map((o) => ({ source: o.source, value: f(o.value) })),
    }));
  return {
    kits,
    env: map(caps.env, env).map((e) =>
      e.value.kind === "secret" && e.value.displayName === null
        ? { ...e, missing: "secret" as const }
        : e,
    ),
    mcpServers: map(caps.mcpServers, mcpViewValue),
    skills: map(caps.skills, (v) => ({ kind: v.kind })),
    projects: map(caps.projects, () => true as const),
  };
}
