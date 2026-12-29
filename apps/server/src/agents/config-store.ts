import { type Db, schema } from "@brownie/db";
import {
  AGENT_CONFIG_FILES,
  type AgentConfigFile,
  type AgentYaml,
  agentYamlSchema,
  type BrowserConfig,
  browserYamlSchema,
  type ConfigDoc,
  type DockerConfig,
  dockerYamlSchema,
  foreignConfigFile,
  HARNESS_CONFIG_FILES,
  HARNESSES,
  type HarnessId,
  harnessIdSchema,
  type ProfileIssue,
  schemaIssueMessage,
  settingsEnvRefused,
  toBrowserConfig,
  toDockerConfig,
} from "@brownie/shared";
import { and, eq, inArray } from "drizzle-orm";
import type { ConfigDocuments, DocOwner } from "../config-docs/documents.ts";
import type { DriveClient } from "../drive/client.ts";
import { agentFolder, avatarFile } from "../drive/layout.ts";
import { liveAgent } from "../messaging/neighborhood.ts";
import { parseAntigravityJson } from "../profiles/antigravity-json.ts";
import { avatarStat, readAvatar } from "../profiles/avatar.ts";
import { parseCodexToml, parseJson, parseYaml } from "../profiles/parse.ts";
import { redactOutput } from "../redact.ts";
import type { KeyedMutex } from "../workspace/lock.ts";
import { copyProfileTrees } from "./profile-copy.ts";

export type AgentConfigFiles = Record<
  AgentConfigFile,
  { content: string | null; hash: string | null }
>;

export type ParsedConfig =
  | { yaml: AgentYaml; doc: ConfigDoc; persona: string | null }
  | { issues: ProfileIssue[] };

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** agent.yaml's `may_spawn` strings, read leniently from that text alone (see `maySpawns`). */
function maySpawnKey(yamlText: string | null): string[] {
  if (yamlText === null) return [];
  const y = parseYaml(yamlText);
  if (y.error || !isObj(y.value) || !Array.isArray(y.value.may_spawn)) return [];
  return y.value.may_spawn.filter((n): n is string => typeof n === "string");
}

/**
 * The one lenient reader of agent.yaml's `runner` key (runners spec §6.3), read from that text alone, so a stray key
 * or a bad field elsewhere doesn't matter: the validator's `beforeRunner` (the fixed-runner rule) and the runner of
 * record. Null when it can't be known: agent.yaml missing, not YAML, not a mapping, or no runner named. Never a default.
 */
export function storedRunner(yamlText: string | null): string | null {
  if (yamlText === null) return null;
  const y = parseYaml(yamlText);
  if (y.error || !isObj(y.value)) return null;
  const r = y.value.runner;
  return typeof r === "string" ? r : null;
}

/** The agent the store's documents belong to: its principal id owns them, its ref names its folder on disk. */
export type ConfigAgent = { id: string; ref: string };

/**
 * An agent's configuration: its documents (`agent.yaml`, `persona.md`, `settings.json`/`codex.toml`, `mcp.json`) in
 * `config_documents`, owned by its principal id (spec §7.8); its bundled skills are on the drive at
 * `/agents/<ref>/skills/` and its avatar at `/avatars/<ref>.svg`. Callers name the agent by its ref.
 */
export class AgentConfigStore {
  constructor(
    private readonly d: { db: Db; docs: ConfigDocuments; drive: DriveClient; lock: KeyedMutex },
  ) {}

  /** The documents' owner for a ref; null when no principal holds it. */
  private async owner(ref: string): Promise<DocOwner | null> {
    const [p] = await this.d.db
      .select({ id: schema.principals.id })
      .from(schema.principals)
      .where(eq(schema.principals.ref, ref));
    return p ? { kind: "agent", id: p.id } : null;
  }

  private async files(o: DocOwner | null): Promise<AgentConfigFiles> {
    const docs = o
      ? await this.d.docs.read(o)
      : new Map<string, { content: string; hash: string }>();
    const out = {} as AgentConfigFiles;
    for (const f of AGENT_CONFIG_FILES) {
      const doc = docs.get(f);
      out[f] = { content: doc?.content ?? null, hash: doc?.hash ?? null };
    }
    return out;
  }

  /** The documents with their hashes; both null for one that doesn't exist. */
  async read(ref: string): Promise<AgentConfigFiles> {
    return this.files(await this.owner(ref));
  }

  /** agent.yaml's text alone, for the lenient readers; null when absent. */
  private async yamlText(ref: string): Promise<string | null> {
    return (await this.read(ref))["agent.yaml"].content;
  }

  /** The harness agent.yaml names (read leniently from that file alone); undefined when unknown. */
  async harnessOf(ref: string): Promise<HarnessId | undefined> {
    try {
      const y = parseYaml((await this.yamlText(ref)) ?? "");
      const h = harnessIdSchema.safeParse(isObj(y.value) ? y.value.harness : undefined);
      return h.success ? h.data : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * The Browser setting (browser spec §9): agent.yaml's `browser` key, read from that file alone and leniently. Off
   * when it can't be read or doesn't parse: a side feature never starts on a guess.
   */
  async browserOf(ref: string): Promise<BrowserConfig> {
    try {
      const y = parseYaml((await this.yamlText(ref)) ?? "");
      const b = browserYamlSchema.safeParse(isObj(y.value) ? y.value.browser : undefined);
      return toBrowserConfig(b.success ? b.data : undefined);
    } catch {
      return { enabled: false };
    }
  }

  /**
   * The Docker inside setting: agent.yaml's `docker` key, read from that file alone and leniently. Off when it can't
   * be read or doesn't parse, as the Browser's.
   */
  async dockerOf(ref: string): Promise<DockerConfig> {
    try {
      const y = parseYaml((await this.yamlText(ref)) ?? "");
      const d = dockerYamlSchema.safeParse(isObj(y.value) ? y.value.docker : undefined);
      return toDockerConfig(d.success ? d.data : undefined);
    } catch {
      return { enabled: false };
    }
  }

  /**
   * The runner of record (runners spec §6.3, fixed at creation): agent.yaml's `runner` key, read from that document
   * alone and leniently. Undefined when it can't be known (no or unreadable agent.yaml, not YAML, no or no valid
   * `runner`): never a default.
   */
  async runnerOf(ref: string): Promise<string | undefined> {
    try {
      return storedRunner(await this.yamlText(ref)) ?? undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * The bundled skills' names (`/agents/<ref>/skills/<name>/` on the drive, spec §10.3), for Configure's read-only
   * rows. A layout the start would refuse (a link, a file) lists none here: the start's own error names it.
   */
  async bundledSkills(ref: string): Promise<string[]> {
    return (await this.bundledSkillDirs(ref)).map((s) => s.name);
  }

  /** The bundled skills with their drive folders (the own capability layer); none for a layout the start refuses. */
  async bundledSkillDirs(ref: string): Promise<{ name: string; realDir: string }[]> {
    const root = `${agentFolder(ref)}/skills`;
    try {
      const entries = await this.d.drive.list(root);
      const out: { name: string; realDir: string }[] = [];
      for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
        if (e.name.startsWith(".")) continue;
        if (e.kind !== "dir") return [];
        out.push({ name: e.name, realDir: `${root}/${e.name}` });
      }
      return out;
    } catch {
      return [];
    }
  }

  /**
   * The caller holds `lock.run(ref)`. The changes are written in one transaction, and only when every base hash (null:
   * the document must not exist) still matches: else CONFIG_STALE and nothing is written.
   */
  async write(
    ref: string,
    changes: Partial<Record<AgentConfigFile, { content: string; baseHash: string | null }>>,
  ): Promise<AgentConfigFiles> {
    const o = await this.owner(ref);
    if (!o) throw new Error(`No principal holds ref ${ref}`);
    const entries = Object.entries(changes) as [
      AgentConfigFile,
      { content: string; baseHash: string | null },
    ][];
    await this.d.docs.write(
      o,
      Object.fromEntries(entries.map(([f, c]) => [f, c.content])),
      Object.fromEntries(entries.map(([f, c]) => [f, c.baseHash])),
    );
    return this.files(o);
  }

  /**
   * Writes the documents under the agent's principal id and, from a profile, copies its trees onto the drive (its
   * `files/` and `skills/` into `/agents/<ref>/`, its avatar to `/avatars/<ref>.svg`, one server-side copy per file).
   * The principal need not be committed yet. Not transactional: a caller whose create fails afterwards calls `discard`.
   */
  async create(
    agent: ConfigAgent,
    files: Partial<Record<AgentConfigFile, string>>,
    fromProfile?: string,
  ): Promise<void> {
    await this.d.docs.write({ kind: "agent", id: agent.id }, files);
    if (fromProfile) await copyProfileTrees(this.d.drive, fromProfile, agent.ref);
  }

  /** Removes what a failed create made: the agent's documents, its folder on the drive and its avatar. */
  async discard(agent: ConfigAgent): Promise<void> {
    await this.d.docs.removeOwner({ kind: "agent", id: agent.id });
    await this.d.drive.removeFolder(agentFolder(agent.ref));
    await this.d.drive.remove(avatarFile(agent.ref));
  }

  /**
   * The agent's `/avatars/<ref>.svg` version, or null: absent, not a regular file or too large (`avatarStat`).
   */
  async avatarVersion(ref: string): Promise<string | null> {
    return (await avatarStat(this.d.drive, avatarFile(ref))).version;
  }

  /** The avatar's bytes; null when `avatarVersion` would be. */
  async avatar(ref: string): Promise<{ version: string; body: Buffer } | null> {
    return readAvatar(this.d.drive, avatarFile(ref));
  }

  /** `parse` over the stored documents. */
  async parsed(ref: string): Promise<ParsedConfig> {
    return this.parse(await this.read(ref));
  }

  /**
   * The one parser of an agent's config (what is on disk, or what a save would write): issues (never a throw) or the
   * typed yaml, the document and the persona.
   */
  parse(files: Record<AgentConfigFile, { content: string | null }>): ParsedConfig {
    const issues: ProfileIssue[] = [];
    const err = (file: ProfileIssue["file"], message: string, extra: Partial<ProfileIssue> = {}) =>
      issues.push({ severity: "error", file, message, ...extra });

    let yaml: AgentYaml | undefined;
    let yamlDoc: Record<string, unknown> = {};
    // The mapping as written, schema or not: which harness-owned file to read is known from it alone.
    let rawYaml: Record<string, unknown> | undefined;
    const yamlText = files["agent.yaml"].content;
    if (yamlText === null) err("agent.yaml", "agent.yaml is missing.");
    else {
      const y = parseYaml(yamlText);
      if (y.error)
        err("agent.yaml", y.error.message, { line: y.error.line, column: y.error.column });
      else {
        if (isObj(y.value)) rawYaml = y.value;
        const r = agentYamlSchema.safeParse(y.value ?? {});
        if (r.success) {
          yaml = r.data;
          if (isObj(y.value)) yamlDoc = y.value;
        } else {
          for (const issue of r.error.issues) {
            const p = issue.path.map((s) => (typeof s === "symbol" ? String(s) : s));
            err("agent.yaml", redactOutput(schemaIssueMessage(p.join("."), issue.message)), {
              line: y.lineOf(p),
              path: redactOutput(p.join(".")),
            });
          }
        }
      }
    }

    // The harness-owned file (spec §9.1): the harness's own is the doc's `settings`; another harness's is refused.
    const harness = harnessIdSchema.safeParse(rawYaml?.harness);
    const own = harness.success ? HARNESSES[harness.data].configFiles[0] : "settings.json";
    if (harness.success)
      for (const f of HARNESS_CONFIG_FILES)
        if (f !== own && files[f as AgentConfigFile]?.content != null)
          err(f as ProfileIssue["file"], foreignConfigFile(harness.data, f));
    let settings: Record<string, unknown> = {};
    const settingsText = files[own as AgentConfigFile]?.content ?? null;
    if (settingsText !== null && own === "codex.toml") settings = parseCodexToml(settingsText, err);
    else if (settingsText !== null && own === "antigravity.json")
      settings =
        parseAntigravityJson(settingsText, (f, m, path) => err(f, m, path ? { path } : {})) ?? {};
    else if (settingsText !== null) {
      const s = parseJson(settingsText);
      if (s.error)
        err("settings.json", s.error.message, { line: s.error.line, column: s.error.column });
      else if (!isObj(s.value)) err("settings.json", "JSON: settings.json must be an object.");
      else if (settingsEnvRefused(s.value))
        err("settings.json", 'settings.json can\'t hold "env": set environment in agent.yaml.', {
          path: "env",
        });
      else settings = s.value;
    }

    let mcp: ConfigDoc["mcp"] = { mcpServers: {} };
    const mcpText = files["mcp.json"].content;
    if (mcpText !== null) {
      const m = parseJson(mcpText);
      if (m.error) err("mcp.json", m.error.message, { line: m.error.line, column: m.error.column });
      else if (!isObj(m.value) || !isObj(m.value.mcpServers))
        err("mcp.json", 'mcp.json needs a top-level "mcpServers" object.');
      else mcp = { ...m.value, mcpServers: m.value.mcpServers };
    }

    if (issues.length > 0 || !yaml) return { issues };
    return {
      yaml,
      doc: { yaml: yamlDoc, settings, mcp },
      persona: files["persona.md"].content,
    };
  }

  /** Every agent with documents (`live`: neither archived nor terminated), by ref, as its documents' owner. */
  private async agents(live = false): Promise<{ ref: string; owner: DocOwner }[]> {
    const ids = await this.d.docs.owners("agent");
    if (ids.length === 0) return [];
    const rows = await this.d.db
      .select({ id: schema.principals.id, ref: schema.principals.ref })
      .from(schema.principals)
      .leftJoin(schema.agents, eq(schema.agents.id, schema.principals.id))
      .where(and(inArray(schema.principals.id, ids), live ? liveAgent : undefined));
    return rows
      .map((r) => ({ ref: r.ref, owner: { kind: "agent", id: r.id } as DocOwner }))
      .sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
  }

  /** Every agent with documents (`live`: those that haven't ended), with its parsed agent.yaml; null when invalid. */
  async all(o: { live?: boolean } = {}): Promise<{ ref: string; yaml: AgentYaml | null }[]> {
    const out: { ref: string; yaml: AgentYaml | null }[] = [];
    for (const a of await this.agents(o.live)) {
      const r = this.parse(await this.files(a.owner));
      out.push({ ref: a.ref, yaml: "yaml" in r ? r.yaml : null });
    }
    return out;
  }

  /**
   * Every agent with documents, with the profile names its agent.yaml's `may_spawn` lists, read from that document
   * alone and leniently (spec §14): a broken settings.json or mcp.json, or a bad key elsewhere in agent.yaml, doesn't
   * matter. Empty when agent.yaml is missing, not YAML, not a mapping or has no `may_spawn` list; entries that aren't
   * strings are skipped.
   */
  async maySpawns(): Promise<{ ref: string; maySpawn: string[] }[]> {
    const out: { ref: string; maySpawn: string[] }[] = [];
    for (const a of await this.agents()) {
      const text = (await this.files(a.owner))["agent.yaml"].content;
      out.push({ ref: a.ref, maySpawn: maySpawnKey(text) });
    }
    return out;
  }
}
