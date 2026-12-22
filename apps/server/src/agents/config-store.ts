import { lstat, mkdir, readdir, readFile, rmdir } from "node:fs/promises";
import path from "node:path";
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
import { eq, inArray } from "drizzle-orm";
import type { ConfigDocuments, DocOwner } from "../config-docs/documents.ts";
import { FieldError } from "../errors.ts";
import { FIELD_MSG } from "../field-messages.ts";
import { avatarStat, readAvatar } from "../profiles/avatar.ts";
import { parseCodexToml, parseJson, parseYaml } from "../profiles/parse.ts";
import { redactOutput } from "../redact.ts";
import { scanBundledSkills } from "../workspace/links.ts";
import type { KeyedMutex } from "../workspace/lock.ts";
import { agentConfigDir, agentDir } from "../workspace/paths.ts";
import { SafeFs, UnsafePathError } from "../workspace/safe-fs.ts";

export type AgentConfigFiles = Record<
  AgentConfigFile,
  { content: string | null; hash: string | null }
>;

export type ParsedConfig =
  | { yaml: AgentYaml; doc: ConfigDoc; persona: string | null }
  | { issues: ProfileIssue[] };

/** The agent's avatar, copied from its profile at creation (spec §5.1). */
const AVATAR_FILE = "avatar.svg";

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** agent.yaml's `may_spawn` strings, read leniently from that text alone (see `maySpawns`). */
function maySpawnKey(yamlText: string | null): string[] {
  if (yamlText === null) return [];
  const y = parseYaml(yamlText);
  if (y.error || !isObj(y.value) || !Array.isArray(y.value.may_spawn)) return [];
  return y.value.may_spawn.filter((n): n is string => typeof n === "string");
}

/** The runtime of record (spec §7.1): agent.yaml's `runtime`, or unknown when it can't be read; never a default. */
export type RuntimeOfRecord = "docker" | "local" | "unknown";

/**
 * The one lenient reader of agent.yaml's `runtime` key: read from that text alone, so a stray key or a bad field
 * elsewhere doesn't matter. Undefined when the mapping names none; null when it can't be known: agent.yaml missing, not
 * YAML, not a mapping, or a runtime that isn't one.
 */
function runtimeKey(yamlText: string | null): "docker" | "local" | undefined | null {
  if (yamlText === null) return null;
  const y = parseYaml(yamlText);
  if (y.error) return null;
  const value = y.value ?? {};
  if (!isObj(value)) return null;
  const r = value.runtime;
  if (r === undefined) return undefined;
  return r === "docker" || r === "local" ? r : null;
}

/**
 * The validator's `beforeRuntime` (the fixed-runtime rule): `runtimeKey`, with an absent key read as docker, as at
 * creation, so the rule holds while other files don't parse. Null when the original can't be known.
 */
export function storedRuntime(yamlText: string | null): "docker" | "local" | null {
  const r = runtimeKey(yamlText);
  return r === undefined ? "docker" : r;
}

/** The agent the store's documents belong to: its principal id owns them, its ref names its folder on disk. */
export type ConfigAgent = { id: string; ref: string };

/**
 * An agent's configuration: its documents (`agent.yaml`, `persona.md`, `settings.json`/`codex.toml`, `mcp.json`) in
 * `config_documents`, owned by its principal id (spec §7.8); its bundled skills and avatar stay in
 * `agents/<ref>/config/` on disk, every access through `SafeFs`. Callers name the agent by its ref.
 */
export class AgentConfigStore {
  constructor(
    private readonly d: { db: Db; docs: ConfigDocuments; brownieHome: string; lock: KeyedMutex },
  ) {}

  private root(ref: string) {
    return agentConfigDir(this.d.brownieHome, ref);
  }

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

  /**
   * A SafeFs on `config/` (which checks `config/` and everything under it), once the agent's own folder is known not to
   * be a link: through a linked `agents/<ref>`, `config/` would be a real folder outside `agents/`.
   */
  private async safe(ref: string): Promise<SafeFs> {
    const own = agentDir(this.d.brownieHome, ref);
    const st = await lstat(own).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return null;
      throw err;
    });
    if (st?.isSymbolicLink()) throw new UnsafePathError(own);
    return new SafeFs(this.root(ref));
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
   * The runtime of record (spec §7.1, fixed at creation): agent.yaml's `runtime` key, read from that document alone
   * and leniently. Unknown when it can't be known (no or unreadable agent.yaml, not YAML, no or no valid `runtime`):
   * never a default. No cache: the document is the truth, and it drives only the next start.
   */
  async runtimeOf(ref: string): Promise<RuntimeOfRecord> {
    try {
      return runtimeKey(await this.yamlText(ref)) ?? "unknown";
    } catch {
      return "unknown";
    }
  }

  /**
   * The bundled skills' names (`config/skills/<name>/`, spec §10.3), for Configure's read-only rows. A layout the start
   * would refuse (a link, a file) lists none here: the start's own error names it.
   */
  async bundledSkills(ref: string): Promise<string[]> {
    return (await this.bundledSkillDirs(ref)).map((s) => s.name);
  }

  /** The bundled skills with their real folders (the own capability layer); none for a layout the start refuses. */
  async bundledSkillDirs(ref: string): Promise<{ name: string; realDir: string }[]> {
    try {
      return await scanBundledSkills(this.root(ref));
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
   * Claims `config/` on disk (a non-recursive mkdir), writes the documents under the agent's principal id, copies
   * `skillsFrom/<name>/` folders into `config/skills/` and writes `avatar` as `config/avatar.svg`. The principal need
   * not be committed yet. Not transactional: a caller whose create fails afterwards calls `discard`.
   */
  async create(
    agent: ConfigAgent,
    files: Partial<Record<AgentConfigFile, string>>,
    skillsFrom?: string,
    avatar?: Buffer,
  ): Promise<void> {
    await mkdir(agentDir(this.d.brownieHome, agent.ref), { recursive: true });
    const safe = await this.safe(agent.ref);
    try {
      await mkdir(this.root(agent.ref));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        throw new FieldError("handle", FIELD_MSG.handleFolderExists, "folder_exists");
      }
      throw err;
    }
    await this.d.docs.write({ kind: "agent", id: agent.id }, files);
    if (skillsFrom) {
      for (const e of await readdir(skillsFrom, { withFileTypes: true })) {
        if (e.isDirectory())
          await copyTree(safe, path.join(skillsFrom, e.name), `skills/${e.name}`);
      }
    }
    if (avatar) await safe.writeFile(AVATAR_FILE, avatar);
  }

  /**
   * Removes what a failed create made: the agent's documents, and the `config/` folder (never following a link), then
   * the agent's folder when nothing else is left in it.
   */
  async discard(agent: ConfigAgent): Promise<void> {
    await this.d.docs.removeOwner({ kind: "agent", id: agent.id });
    await (await this.safe(agent.ref)).removeAll();
    await rmdir(agentDir(this.d.brownieHome, agent.ref)).catch(() => {});
  }

  /**
   * The agent's `config/avatar.svg` version (`"<mtimeMs>-<size>"`), or null: absent, too large, or failing the link
   * checks (`avatarStat`: a regular file whose realpath is inside `config/`, which is inside `agents/`).
   */
  async avatarVersion(ref: string): Promise<string | null> {
    return (await avatarStat(this.root(ref), this.agentsRoot())).version;
  }

  /** The avatar's bytes, read from the handle the link checks ran on; null when `avatarVersion` would be. */
  async avatar(ref: string): Promise<{ version: string; body: Buffer } | null> {
    return readAvatar(this.root(ref), this.agentsRoot());
  }

  private agentsRoot() {
    return path.join(this.d.brownieHome, "agents");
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

  /** Every agent with documents, by ref, as its principal id's documents' owners. */
  private async agents(): Promise<{ ref: string; owner: DocOwner }[]> {
    const ids = await this.d.docs.owners("agent");
    if (ids.length === 0) return [];
    const rows = await this.d.db
      .select({ id: schema.principals.id, ref: schema.principals.ref })
      .from(schema.principals)
      .where(inArray(schema.principals.id, ids));
    return rows
      .map((r) => ({ ref: r.ref, owner: { kind: "agent", id: r.id } as DocOwner }))
      .sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
  }

  /** Every agent with documents, with its parsed agent.yaml; null when the config is invalid. */
  async all(): Promise<{ ref: string; yaml: AgentYaml | null }[]> {
    const out: { ref: string; yaml: AgentYaml | null }[] = [];
    for (const a of await this.agents()) {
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

/** Copies a trusted source folder into `dest` below the safe root; links and special files are skipped, never followed. */
async function copyTree(safe: SafeFs, from: string, dest: string): Promise<void> {
  await safe.mkdirp(dest);
  for (const e of await readdir(from, { withFileTypes: true })) {
    const src = path.join(from, e.name);
    const to = `${dest}/${e.name}`;
    if (e.isDirectory()) await copyTree(safe, src, to);
    else if (e.isFile()) {
      await safe.writeFile(to, await readFile(src));
    }
  }
}
