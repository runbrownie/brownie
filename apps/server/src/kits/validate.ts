import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import {
  type Actor,
  actsAsHuman,
  agentPolicyIssues,
  type ConfigDoc,
  HOST_SKILL_PATTERN,
  isReservedEnvName,
  isStrictEnvDisplayName,
  type KitFile,
  type KitYaml,
  kitYamlSchema,
  MCP_SECRET_MSG,
  MSG,
  type ProfileIssue,
  planMcpSecrets,
  schemaIssueMessage,
  tier1EnvIssues,
} from "@brownie/shared";
import { type LibraryIndex, skillProblem } from "../library/library-index.ts";
import { parseJson, parseYaml } from "../profiles/parse.ts";
import type { SecretCheck } from "../profiles/validate.ts";
import { redactOutput } from "../redact.ts";

/** kit.yaml and mcp.json as parsed: what the agent policy compares before and after. */
export type KitDoc = {
  yaml: Record<string, unknown>;
  mcp: { mcpServers: Record<string, unknown> } & Record<string, unknown>;
};

/** What a kit's references must name. */
export type KitRefs = {
  secrets: Set<string>;
  projects: Set<string>;
  /** Listed skills are resolved through the Library (spec §6.6). */
  library: Pick<LibraryIndex, "resolveSkill">;
};

/** A kit as read: parse issues, its `skills/` tree's structural issues, the doc and the bundled skill names. */
export type KitRead = {
  doc: KitDoc;
  /** kit.yaml and mcp.json parse errors (and a missing kit.yaml). */
  parseIssues: ProfileIssue[];
  /** Links anywhere in its `skills/` tree. */
  structure: ProfileIssue[];
  /** The real folders under `skills/` with a usable name, sorted. */
  bundledSkills: string[];
};

/** A kit's documents by name, as stored or as they would be written; an absent one is missing. */
export type KitTexts = Partial<Record<KitFile, string>>;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const err = (
  file: ProfileIssue["file"],
  message: string,
  extra: Partial<ProfileIssue> = {},
): ProfileIssue => ({ severity: "error", file, message, ...extra });

/** Every entry under `dir` (hidden ones too: a bundled skill is mounted whole) must be a real folder or file. */
async function hasLink(dir: string): Promise<boolean> {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (await hasLink(path.join(dir, e.name))) return true;
    } else if (!e.isFile()) return true;
  }
  return false;
}

/**
 * `skills/` (spec §5.1, Review Focus 4): a real folder whose non-hidden entries are real folders with no link anywhere
 * inside. Constant messages, except a folder name that passes the skill name rule.
 */
async function bundledSkills(dir: string, structure: ProfileIssue[]): Promise<string[]> {
  const root = path.join(dir, "skills");
  const top = await lstat(root).catch(() => undefined);
  if (!top) return [];
  const link = (message: string) => structure.push(err("skills", message));
  if (!top.isDirectory()) {
    link("skills/ must be a folder, not a link.");
    return [];
  }
  const names: string[] = [];
  for (const name of (await readdir(root)).sort()) {
    if (name.startsWith(".")) continue;
    if (!HOST_SKILL_PATTERN.test(name)) {
      link("A folder under skills/ has a name a skill can't have.");
      continue;
    }
    const st = await lstat(path.join(root, name)).catch(() => undefined);
    if (!st?.isDirectory()) link(`skills/${name} must be a folder, not a link.`);
    else if (await hasLink(path.join(root, name)).catch(() => true))
      link(`skills/${name} holds a link; a kit can't.`);
    else names.push(name);
  }
  return names;
}

/**
 * Reads a kit (spec §5.1, §5.3): its documents (`texts`), and its `skills/` tree under `dir`, which stays on disk.
 * Reads only.
 */
export async function readKit(texts: KitTexts, dir: string): Promise<KitRead> {
  const parseIssues: ProfileIssue[] = [];
  let yaml: Record<string, unknown> = {};
  let mcp: KitDoc["mcp"] = { mcpServers: {} };

  const yamlText = texts["kit.yaml"];
  if (yamlText === undefined) parseIssues.push(err("kit.yaml", "kit.yaml is missing."));
  else {
    const y = parseYaml(yamlText);
    if (y.error)
      parseIssues.push(
        err("kit.yaml", y.error.message, { line: y.error.line, column: y.error.column }),
      );
    else if (y.value === undefined || y.value === null) yaml = {};
    else if (isObj(y.value)) yaml = y.value;
    else parseIssues.push(err("kit.yaml", "kit.yaml must be a mapping."));
  }

  const mcpText = texts["mcp.json"];
  if (mcpText !== undefined) {
    const m = parseJson(mcpText);
    if (m.error)
      parseIssues.push(
        err("mcp.json", m.error.message, { line: m.error.line, column: m.error.column }),
      );
    else if (!isObj(m.value) || !isObj(m.value.mcpServers))
      parseIssues.push(err("mcp.json", 'mcp.json needs a top-level "mcpServers" object.'));
    else mcp = { ...m.value, mcpServers: m.value.mcpServers };
  }

  return { doc: { yaml, mcp }, parseIssues, ...(await readKitTree(dir)) };
}

/** A kit's `skills/` tree under `dir`, which stays on disk: its structural issues and its bundled skill names. */
export async function readKitTree(
  dir: string,
): Promise<{ structure: ProfileIssue[]; bundledSkills: string[] }> {
  const structure: ProfileIssue[] = [];
  // The folder holds the tree: through a link it would be a folder anywhere on the host.
  const own = await lstat(dir).catch(() => undefined);
  if (own?.isSymbolicLink()) {
    structure.push(err("skills", "The kit's folder must be a folder, not a link."));
    return { structure, bundledSkills: [] };
  }
  return { structure, bundledSkills: await bundledSkills(dir, structure) };
}

export type KitValidation = {
  /** The kit as it is now (an agent actor's rule-1 baseline); null for a create or when it doesn't parse. */
  before: KitDoc | null;
  after: KitRead;
  /** The writer; null at a scan (no actor, no agent rules). */
  actor: Actor | null;
  refs: KitRefs;
  /** A missing secret key: refused at a write, a warning at a scan (PR 3's rule). */
  mode: SecretCheck;
};

/**
 * The one kit validator (spec §10.2), for every actor and every path, in order: the schema; links in `skills/`;
 * in-layer duplicates; env tier 1, then tier 2 for agents; secret keys and projects; for agent actors the
 * rule-1 allow-list over the kit keys (the local-runtime rule is `KitIndex`'s, before any write). Messages never carry a value from a file: an env name
 * only when it is plain (`isStrictEnvDisplayName`), a secret key never.
 */
export async function validateKit(i: KitValidation): Promise<{
  issues: ProfileIssue[];
  config?: KitYaml;
}> {
  const issues: ProfileIssue[] = [...i.after.parseIssues];
  const { yaml, mcp } = i.after.doc;
  const at = (file: ProfileIssue["file"], root: string, p: (string | number)[], message: string) =>
    issues.push(err(file, redactOutput(message), { path: plainPath([root, ...p].join(".")) }));

  // 1. The schema (unknown keys are "Unknown field."; env vs secrets in one layer is its refinement).
  let config: KitYaml | undefined;
  if (!i.after.parseIssues.some((p) => p.file === "kit.yaml")) {
    const parsed = kitYamlSchema.safeParse(yaml);
    if (parsed.success) config = parsed.data;
    else
      for (const z of parsed.error.issues) {
        const p = z.path.map((s) => (typeof s === "symbol" ? String(s) : s));
        at("kit.yaml", "kit", p, schemaIssueMessage(p.join("."), z.message));
      }
  }

  // 2. Links in `skills/`.
  issues.push(...i.after.structure);

  // 3. In-layer duplicates (env vs secrets is the schema's): a skill bundled here and listed from the Library. Read
  // from the raw list too, so a kit that fails the schema still shows it.
  const bundled = new Set(i.after.bundledSkills);
  const raw = Array.isArray(yaml.skills) ? yaml.skills : [];
  for (const [n, s] of raw.entries())
    if (typeof s === "string" && bundled.has(s))
      at(
        "skills",
        "kit",
        ["skills", n],
        `${s} is bundled here and listed from the Library: pick one.`,
      );
  if (!config) return { issues };
  const listed = config.skills ?? [];

  // 4. Env tier 1, whoever writes.
  for (const t of tier1EnvIssues({ ...config, mcpServers: mcp.mcpServers }))
    if (t.file === "mcp") at("mcp.json", "mcp", t.path, t.message);
    else at("kit.yaml", "kit", t.path, t.message);
  if (Object.hasOwn(mcp.mcpServers, "brownie"))
    at("mcp.json", "mcp", ["mcpServers", "brownie"], 'The MCP server name "brownie" is reserved.');

  // A secret that can't reach an MCP server (spec 5.5): a warning, the save still succeeds.
  const secretNames = new Set(Object.keys(config.secrets ?? {}));
  for (const [name, server] of Object.entries(mcp.mcpServers)) {
    const plan = planMcpSecrets(server, secretNames);
    if (plan.kind === "refused")
      issues.push({
        severity: "warning",
        file: "mcp.json",
        message: MCP_SECRET_MSG[plan.reason],
        path: plainPath(["mcp", "mcpServers", name, ...plan.path].join(".")),
      });
  }

  // 5. References: secret keys (refused at a write, a warning at a scan), registered projects, Library skills.
  for (const [name, key] of Object.entries(config.secrets ?? {}))
    if (!isReservedEnvName(name) && !i.refs.secrets.has(key))
      issues.push({
        severity: i.mode === "write" ? "error" : "warning",
        file: "kit.yaml",
        message: MSG.noSuchSecret,
        path: plainPath(`kit.secrets.${name}`),
      });
  for (const [n, p] of (config.projects ?? []).entries())
    if (!i.refs.projects.has(p))
      at("kit.yaml", "kit", ["projects", n], `Project ${p} isn't registered.`);
  for (const [n, s] of listed.entries()) {
    if (bundled.has(s)) continue;
    const found = await i.refs.library.resolveSkill(s);
    if (!found.ok) at("kit.yaml", "kit", ["skills", n], skillProblem(s, found));
  }

  // 6. An agent actor: the I7 policy (rule 1 over the kit keys, env tier 2, the Brownie server) and the local rule.
  if (i.actor && !actsAsHuman(i.actor)) {
    const doc = (d: KitDoc | null): ConfigDoc => ({
      yaml: d?.yaml ?? {},
      settings: {},
      mcp: d?.mcp ?? { mcpServers: {} },
    });
    for (const p of agentPolicyIssues({
      actsAsHuman: actsAsHuman(i.actor),
      target: "kit",
      harness: null,
      before: doc(i.before),
      after: doc(i.after.doc),
    }))
      issues.push(plainNames(p));
  }
  return { issues, config };
}

/** The env name in an issue path (`…env.<NAME>…` or `…secrets.<NAME>…`) and where its map is. */
function envNameIn(p: string): { name: string; map: string } | undefined {
  const segs = p.split(".");
  const n = segs.findIndex((s, k) => (s === "env" || s === "secrets") && k < segs.length - 1);
  return n < 0 ? undefined : { name: segs[n + 1] as string, map: segs.slice(0, n + 1).join(".") };
}

/** An issue path that names an env var only when it is plain: otherwise it stops at the map (a name may be a value). */
function plainPath(p: string): string {
  const env = envNameIn(p);
  return redactOutput(env && !isStrictEnvDisplayName(env.name) ? env.map : p);
}

/** The agent policy names the env var it refuses: one that isn't plain gets the constant message and a trimmed path. */
function plainNames(p: ProfileIssue): ProfileIssue {
  const env = p.path ? envNameIn(p.path) : undefined;
  if (!env || isStrictEnvDisplayName(env.name)) return p;
  return { ...p, message: MSG.envHumanOnly, path: redactOutput(env.map) };
}
