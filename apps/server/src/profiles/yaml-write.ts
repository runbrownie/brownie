import { canonicalJson } from "@brownie/shared";
import {
  type Document,
  isAlias,
  isMap,
  isNode,
  isScalar,
  isSeq,
  parseDocument,
  visit,
  type YAMLMap,
  type YAMLSeq,
} from "yaml";

/** The `profile.yaml` keys the configuration form owns (I2 §12.1). Every other key is the file's own. */
export const FORM_OWNED_KEYS = [
  "display_name",
  "description",
  "model",
  "effort",
  "warm_window_minutes",
  "skills",
  "secrets",
  "runner",
  "image",
  "permission_mode",
  // The Browser setting (browser spec §8.7): the profile editor's Configuration tab has its section.
  "browser",
  // The Docker inside setting: the same section shape and off-means-absent rule as the Browser.
  "docker",
] as const;

/**
 * Sets or deletes only the form-owned keys of `text` to match `profile`, through the YAML Document so comments, key
 * order and every other key survive. A key already holding the value is left alone, so an unchanged doc returns the
 * text byte for byte. A scalar replaced by a scalar keeps its trailing comment, and a list of scalars is updated in
 * place: items that stay keep their node and comments, removed ones take theirs along, added ones are appended. A node
 * with an anchor is replaced, never mutated, and its aliases are expanded to the old value, so they keep it. `text` must parse (the caller
 * checks).
 */
export function applyConfigToYaml(text: string, profile: Record<string, unknown>): string {
  const doc: Document = parseDocument(text) as unknown as Document;
  if (doc.contents === null) doc.contents = doc.createNode({});
  const map = doc.contents;
  if (!isMap(map)) throw new Error("profile.yaml is not a mapping");
  let changed = false;
  for (const key of FORM_OWNED_KEYS) {
    const want = profile[key];
    const node = map.get(key, true);
    const have = isNode(node) ? node.toJS(doc) : node;
    if (want === undefined) {
      if (map.has(key)) {
        map.delete(key);
        changed = true;
      }
    } else if (!map.has(key) || canonicalJson(have) !== canonicalJson(want)) {
      if (isScalar(node) && !node.anchor && (typeof want === "string" || typeof want === "number"))
        node.value = want;
      else if (isSeq(node) && !node.anchor && Array.isArray(want) && updateSeq(doc, node, want)) {
        // updated in place
      } else replaceValue(doc, map, key, node, want);
      changed = true;
    }
  }
  return changed ? doc.toString({ lineWidth: 0 }) : text;
}

/** Rewrites the items of a sequence of scalars to `want`, keeping the nodes of the values that stay. False if not applicable. */
function updateSeq(doc: Document, seq: YAMLSeq, want: unknown[]): boolean {
  if (!want.every((v) => typeof v === "string" || typeof v === "number")) return false;
  if (!seq.items.every((i) => isScalar(i) && !i.anchor)) return false;
  const free = [...seq.items];
  seq.items = want.map((v) => {
    const at = free.findIndex((i) => isScalar(i) && i.value === v);
    return at < 0 ? doc.createNode(v) : (free.splice(at, 1)[0] as never);
  });
  return true;
}

/** Replaces the value of `key` with a new node (`Map.set` would mutate a scalar in place, through its anchor too). */
function replaceValue(doc: Document, map: YAMLMap, key: string, old: unknown, want: unknown) {
  const pair = map.items.find((p) => isScalar(p.key) && p.key.value === key);
  if (!pair) {
    map.set(key, want);
    return;
  }
  if (isNode(old) && !isAlias(old) && "anchor" in old && old.anchor) {
    const anchor = old.anchor;
    const was = old.toJS(doc);
    visit(doc, { Alias: (_k, a) => (a.source === anchor ? doc.createNode(was) : undefined) });
  }
  pair.value = doc.createNode(want);
}

/**
 * `text` (a profile.yaml or kit.yaml that parses) with `description` and `display_name` each set, or removed when none is given (the
 * copy's label then defaults to its own folder name), through the YAML Document so comments, key order and every other
 * key survive. A scalar replaced by a scalar keeps its trailing comment.
 */
export function copyIdentityToYaml(
  text: string,
  displayName: string | undefined,
  description: string | undefined,
): string {
  const doc = parseDocument(text) as unknown as Document;
  if (doc.contents === null) doc.contents = doc.createNode({});
  if (!isMap(doc.contents)) throw new Error("profile.yaml is not a mapping");
  const map = doc.contents;
  for (const [key, want] of [
    ["display_name", displayName],
    ["description", description],
  ] as const) {
    const node = map.get(key, true);
    if (want === undefined) map.delete(key);
    else if (isScalar(node) && !node.anchor) node.value = want;
    else map.set(key, want);
  }
  return String(doc);
}

/** The agent.yaml keys Save as profile leaves behind: who the agent is wired to, not what it is (spec §8.2). */
export const AGENT_ONLY_KEYS = ["credential", "projects", "may_spawn"] as const;

/**
 * An agent's `agent.yaml` text (a mapping that parses) as a new profile.yaml: `credential`, `projects` and `may_spawn`
 * removed, `display_name` and `description` set first, through the YAML Document so comments and every other key
 * (`runner` included) survive.
 */
export function agentYamlToProfile(
  text: string,
  displayName: string,
  description: string,
  /** More keys to leave behind: an agent actor's copy drops `browser` and `docker` (those settings are for humans). */
  drop: readonly string[] = [],
): string {
  const doc = parseDocument(text) as unknown as Document;
  if (doc.contents === null) doc.contents = doc.createNode({});
  if (!isMap(doc.contents)) throw new Error("agent.yaml is not a mapping");
  const map = doc.contents;
  for (const key of [...AGENT_ONLY_KEYS, "display_name", "description", ...drop]) map.delete(key);
  map.items.unshift(
    doc.createPair("display_name", displayName),
    doc.createPair("description", description),
  );
  return doc.toString({ lineWidth: 0 });
}
