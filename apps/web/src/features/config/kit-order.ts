import {
  type CapabilityView,
  capabilityChanges,
  type Layer,
  type LayerSource,
  resolveCapabilities,
} from "@brownie/shared";

const sourceKey = (s: LayerSource) => (s.kind === "kit" ? `kit:${s.name}` : s.kind);

/**
 * The layers rebuilt from the effective view: every entry lists the winner and, oldest first, what it overrides, so
 * together they hold each layer's value for every key it sets. Values are as the view shows them (a secret by key, an
 * MCP server summarised, a skill by kind): enough to tell whether a winner's value changes, never a secret's value.
 */
function layersOf(view: CapabilityView): Map<string, Layer> {
  const layers = new Map<string, Layer>();
  const at = (source: LayerSource) => {
    const k = sourceKey(source);
    let l = layers.get(k);
    if (!l) {
      l = { source, env: {}, secrets: {}, git: {}, mcpServers: {}, skills: [], projects: [] };
      layers.set(k, l);
    }
    return l;
  };
  const every = <V>(e: {
    source: LayerSource;
    value: V;
    overridden: { source: LayerSource; value: V }[];
  }) => [...e.overridden, { source: e.source, value: e.value }];
  for (const e of view.env)
    for (const d of every(e)) {
      if (d.value.kind === "literal") at(d.source).env[e.key] = d.value.value;
      else at(d.source).secrets[e.key] = d.value.key;
    }
  for (const e of view.mcpServers)
    for (const d of every(e)) at(d.source).mcpServers[e.key] = d.value;
  for (const e of view.skills)
    for (const d of every(e)) at(d.source).skills.push({ name: e.key, kind: d.value.kind });
  for (const e of view.projects) for (const d of every(e)) at(d.source).projects.push(e.key);
  return layers;
}

const EMPTY = (source: LayerSource): Layer => ({
  source,
  env: {},
  secrets: {},
  git: {},
  mcpServers: {},
  skills: [],
  projects: [],
});

/**
 * Spec §13.3: the keys (names only, sorted) whose effective value changes when the saved layers are re-resolved in the
 * draft's kit order. Before is the server's order; after is the draft's. Only the kits on both sides count, so a kit
 * added in the draft (no layer known yet) or removed from it is not read as a reorder.
 *
 * Coarser than the server's comparison, so it may under-report, never invent a change: an MCP server is compared by
 * its view summary (command, args, url, env NAMES; not its env values or other fields) and a skill by name and kind
 * only (not its Library ref or bundled folder), so two kits whose entries differ only there read as the same value.
 */
export function kitReorderChanges(
  view: CapabilityView | null,
  draftKits: readonly string[],
): string[] {
  if (!view) return [];
  const saved = view.kits.filter((k) => k.source.kind === "kit" && !k.missing).map((k) => k.name);
  const draft = new Set(draftKits);
  const both = new Set(saved.filter((k) => draft.has(k)));
  const before = saved.filter((k) => both.has(k));
  const after = [...new Set(draftKits)].filter((k) => both.has(k));
  if (before.join("\0") === after.join("\0")) return [];
  const layers = layersOf(view);
  const layer = (s: LayerSource) => layers.get(sourceKey(s)) ?? EMPTY(s);
  const order = (kits: string[]) => [
    layer({ kind: "default" }),
    ...kits.map((name) => layer({ kind: "kit", name })),
    layer({ kind: "own" }),
  ];
  return capabilityChanges(resolveCapabilities(order(before)), resolveCapabilities(order(after)));
}

/**
 * A layer's place in the draft's kit order (spec §7: `default` first, the kits as the draft lists them, the own layer
 * last), for re-ranking the saved view's layers before the draft is saved. A kit the draft no longer lists has no place
 * (undefined): its layers drop out.
 */
export function draftLayerRank(
  draftKits: readonly string[],
): (source: LayerSource) => number | undefined {
  const at = new Map<string, number>();
  for (const k of draftKits) if (k !== "default" && !at.has(k)) at.set(k, at.size + 1);
  return (s) => {
    if (s.kind === "default") return 0;
    if (s.kind === "own") return Number.POSITIVE_INFINITY;
    return at.get(s.name);
  };
}

/** The kits the draft lists that the saved view doesn't carry: they have no layer data until a save. */
export function kitsAddedSinceSave(view: CapabilityView, draftKits: readonly string[]): string[] {
  const saved = new Set(view.kits.map((k) => k.name));
  return [...new Set(draftKits)].filter((k) => k !== "default" && !saved.has(k));
}

/** "Reordering changes 1 value: GH_TOKEN." — key names only; undefined when nothing changes. */
export function reorderSentence(keys: readonly string[]): string | undefined {
  if (keys.length === 0) return undefined;
  return `Reordering changes ${keys.length} ${keys.length === 1 ? "value" : "values"}: ${keys.join(", ")}.`;
}

/** The kit names of a draft's `kits:` (agent.yaml or profile.yaml as a record); anything else reads as none. */
export function kitNames(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((k): k is string => typeof k === "string") : [];
}
