import { createHash } from "node:crypto";
import { type Db, schema } from "@brownie/db";
import {
  type Actor,
  actsAsHuman,
  BROWSER_PROXY_MSG,
  CHIEF_LOCKS,
  CONFIG_FILES,
  CONFIG_MSG,
  type ConfigDoc,
  type ConfigHashes,
  canonicalJson,
  configFilesFor,
  HARNESS_FIXED,
  HARNESSES,
  type HarnessId,
  harnessIdSchema,
  isReservedProfileName,
  type KitYaml,
  type Layer,
  MSG,
  NAME_PATTERN,
  PROFILE_FILES,
  type ProfileConfigResponse,
  type ProfileDetail,
  type ProfileFile,
  type ProfileIndexed,
  type ProfileIssue,
  profileDescriptionSchema,
  profileYamlShape,
  resolveCapabilities,
  touchesUnsandboxed,
} from "@brownie/shared";
import { and, eq, inArray, isNull, notInArray } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { stringify } from "yaml";
import type { AgentConfigStore } from "../agents/config-store.ts";
import {
  harnessChangeIssue,
  localRefusalFor,
  localRiskIssue,
  validateConfigWrite,
} from "../agents/config-validate.ts";
import { chiefLocked, OrgRefusedError } from "../agents/errors.ts";
import type { PolicyInputs } from "../agents/policy-inputs.ts";
import { proxyPasswordProblem } from "../browser/proxy-conf.ts";
import type { OrgActionsPort } from "../chief-of-staff/org-actions.ts";
import type { Config } from "../config.ts";
import {
  CONFIG_STALE,
  ConfigDocuments,
  type DocOwner,
  type DocsTx,
} from "../config-docs/documents.ts";
import {
  bundledOf,
  checkTree,
  EXPORT_MSG,
  type References,
  readExportTree,
  referencesOf,
} from "../config-docs/export.ts";
import { DRIVE_OUTSIDE_FOLDER, type DriveClient, isOutsideFolder } from "../drive/client.ts";
import { agentFolder, avatarFile, PROFILES, profileFolder } from "../drive/layout.ts";
import {
  driveTree,
  plannedTree,
  planSkillFiles,
  removeWritten,
  type TreeView,
  writeNewTree,
} from "../drive/trees.ts";
import { ApiError, FieldError } from "../errors.ts";
import { FIELD_MSG } from "../field-messages.ts";
import { effortLookupFor } from "../harnesses/efforts.ts";
import type { HarnessRegistry } from "../harnesses/types.ts";
import { carriesAny } from "../kits/carries.ts";
import type { KitIndex } from "../kits/kit-index.ts";
import type { LibraryIndex } from "../library/library-index.ts";
import { hiddenOwnerLabels, labelsOf } from "../principals/hidden-agents.ts";
import { SYSTEM, type Viewer, viewerOfActor, visibleAgents } from "../principals/viewer.ts";
import { NO_AGENT_AT_REF } from "../routes/ref-params.ts";
import type { RunnerRegistry } from "../runners/registry.ts";
import { avatarStat, readAvatar } from "./avatar.ts";
import { KeyLock } from "./key-lock.ts";
import { parseJson, parseYaml } from "./parse.ts";
import { type ProfileTexts, type ValidationContext, validateProfile } from "./validate.ts";
import { agentYamlToProfile, applyConfigToYaml, copyIdentityToYaml } from "./yaml-write.ts";

export type ProfileRow = typeof schema.profiles.$inferSelect;

export const fileHash = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const notFound = (name: string) =>
  new ApiError(404, "profile_not_found", `Profile ${name} not found.`);

const invalidConfig = (issues: ProfileIssue[]) =>
  new ApiError(400, "invalid_config", "The configuration has errors.", { issues });

const strs = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

/** A validation as a ConfigDoc (the three file-shaped parts). */
const docOf = (v: {
  yaml: Record<string, unknown>;
  settings: Record<string, unknown>;
  mcp: { mcpServers: Record<string, unknown> };
}): ConfigDoc => ({ yaml: v.yaml, settings: v.settings, mcp: v.mcp });

/**
 * An issue's identity across the two validators: validateProfile roots paths at `profile.`, `settings.` or `mcp.`,
 * validateConfigWrite at the file's own keys. Severity is left out, so a rule one of them warns on and the other
 * refuses is the same issue.
 */
const issueKey = (i: ProfileIssue) =>
  `${i.file}\0${i.message}\0${(i.path ?? "").replace(/^(profile|settings|mcp)\./, "")}`;

/** create and copy: the name must be free of the web's static routes, and the description one valid line. */
function checkNew(b: { name: string; description: string }) {
  if (isReservedProfileName(b.name)) throw new FieldError("name", MSG.nameReserved);
  const d = profileDescriptionSchema.safeParse(b.description);
  if (!d.success)
    throw new FieldError("description", d.error.issues[0]?.message ?? "Invalid value");
  return d.data;
}

/** An import never merges or overwrites: a taken name is refused (CPO clarification 15). */
const importExists = (name: string) =>
  new ApiError(409, "name_taken", EXPORT_MSG.exists("profile", name));
const exists = () => new FieldError("name", FIELD_MSG.profileExists, "folder_exists");

/** A base hash that misses: the configuration changed since the editor read it. */
const changedOnDisk = (extra: Record<string, unknown>) =>
  new ApiError(409, "changed_on_disk", CONFIG_STALE, extra);

type StoredDocs = Map<string, { content: string; hash: string }>;

/** The profile documents among an owner's documents, as texts. */
function textsOf(docs: Map<string, string> | StoredDocs): ProfileTexts {
  const out: ProfileTexts = {};
  for (const f of PROFILE_FILES) {
    const d = docs.get(f);
    if (d !== undefined) out[f] = typeof d === "string" ? d : d.content;
  }
  return out;
}

/** A profile's harness, read from its own profile.yaml (the harness can't change); undefined when unreadable. */
function harnessIn(texts: ProfileTexts): HarnessId | undefined {
  const y = parseYaml(texts["profile.yaml"] ?? "").value;
  const h = harnessIdSchema.safeParse(isRecord(y) ? y.harness : undefined);
  return h.success ? h.data : undefined;
}

/**
 * The harness-owned document the form's `settings` part is read from and written to (spec §9.1): the harness's
 * registered permissions file (settings.json while the harness is unreadable, as the validator does).
 */
function settingsFileOf(texts: ProfileTexts): "settings.json" | "codex.toml" | "antigravity.json" {
  const h = harnessIn(texts);
  return h ? HARNESSES[h].permissionsFile : "settings.json";
}

/** The hashes of the documents the editor sends back, by name; one the profile's harness doesn't own is null. */
function configHashes(docs: StoredDocs): ConfigHashes {
  const out: ConfigHashes = {
    "profile.yaml": null,
    "settings.json": null,
    "codex.toml": null,
    "antigravity.json": null,
    "mcp.json": null,
  };
  for (const f of configFilesFor(harnessIn(textsOf(docs)))) out[f] = docs.get(f)?.hash ?? null;
  return out;
}

/**
 * The profiles (spec §7.8): each one's documents (`profile.yaml`, `AGENTS.md`, `settings.json`/`codex.toml`,
 * `mcp.json`) in `config_documents`, owned by its name, and its `profiles` row, the documents' latest parse, written in
 * the same transaction as every document write. Its trees (`skills/`, `files/`, `avatar.svg`) are on the
 * drive at `/profiles/<name>/`. A read re-judges the row's references (secrets, credentials, kits, the Library), which
 * change apart from the profile.
 */
export class ProfileIndex {
  /** `/profiles`: where each profile's trees are on the drive, under its name. */
  readonly dir = PROFILES;
  private readonly drive: DriveClient;
  private readonly db: Db;
  private readonly docs: ConfigDocuments;
  private readonly library: Pick<LibraryIndex, "resolveSkill">;
  private readonly policy: Pick<PolicyInputs, "sandboxedOf">;
  private readonly runners: Pick<RunnerRegistry, "get" | "status">;
  private readonly configs: Pick<AgentConfigStore, "maySpawns" | "read">;
  private readonly kits: Pick<
    KitIndex,
    "validNames" | "indexedValidNames" | "locallyCarried" | "indexed" | "bundledSkillsOf"
  >;
  private readonly log: Pick<FastifyBaseLogger, "error"> | undefined;
  /**
   * One parse-upsert (and one row delete) at a time per profile, so the row always matches the last parse. Every
   * profile write (`writeFile`, `writeConfig`, `create`, `copyFrom`, `fromAgent`, `remove`) holds it too. NOT
   * re-entrant: inside it call `indexLocked` and delete the row with the db, never `scanOne` or `scan`, and
   * never take a second profile's lock.
   */
  private readonly locks = new KeyLock();
  private readonly harnesses: Pick<HarnessRegistry, "get"> | undefined;
  private readonly secretValue: ((key: string) => Promise<string | undefined>) | undefined;
  private readonly actions: OrgActionsPort | undefined;

  constructor(d: {
    db: Db;
    /** The drive that holds each profile's trees. */
    drive: DriveClient;
    config: Config;
    /** Skills are validated through the Library (spec §6.6). */
    library: Pick<LibraryIndex, "resolveSkill">;
    /** What the agent policy reads (spec §7.3a): whether the runner a profile names is sandboxed. */
    policy: Pick<PolicyInputs, "sandboxedOf">;
    /** The live runners: a profile's runner's capabilities and status (the validator's runner checks). */
    runners: Pick<RunnerRegistry, "get" | "status">;
    /** The agents' config files: who may spawn a profile (delete, `spawnableBy`) and Save as profile's source. */
    configs: Pick<AgentConfigStore, "maySpawns" | "read">;
    /** The kits a `kits:` entry may name, and rule 7 for an agent adding one (Or §18a item 3). */
    kits: Pick<
      KitIndex,
      "validNames" | "indexedValidNames" | "locallyCarried" | "indexed" | "bundledSkillsOf"
    >;
    log?: Pick<FastifyBaseLogger, "error">;
    /** Judges an effort against the model (spec §13.6); without it no effort is checked. */
    harnesses?: Pick<HarnessRegistry, "get">;
    /** A secret's value by key, for the proxy password's value rule (browser spec §8.7); without it none is checked. */
    secretValue?: (key: string) => Promise<string | undefined>;
    /** Records a profile write once it is stored (spec §6.2). */
    actions?: OrgActionsPort;
  }) {
    this.actions = d.actions;
    this.harnesses = d.harnesses;
    this.secretValue = d.secretValue;
    this.db = d.db;
    this.docs = new ConfigDocuments(d.db);
    this.configs = d.configs;
    this.kits = d.kits;
    this.policy = d.policy;
    this.runners = d.runners;
    this.library = d.library;
    this.log = d.log;
    this.drive = d.drive;
  }

  /** An issue on `browser.proxy.password` when the secret it names has a value tinyproxy can't take; else null. */
  private async proxyPasswordIssue(browser: unknown): Promise<ProfileIssue | null> {
    const proxy = isRecord(browser) ? browser.proxy : undefined;
    const key = isRecord(proxy) ? proxy.password : undefined;
    if (typeof key !== "string" || !this.secretValue) return null;
    const value = await this.secretValue(key).catch(() => undefined);
    if (value === undefined || !proxyPasswordProblem(value)) return null;
    return {
      severity: "error",
      file: "profile.yaml",
      path: "profile.browser.proxy.password",
      message: BROWSER_PROXY_MSG.passwordValue,
    };
  }

  /** Spec §6.2: a profile write, once it is stored (`OrgActions.emit` never throws). */
  private async emit(
    actor: Actor,
    verb: "profile_created" | "profile_updated" | "profile_deleted",
    name: string,
  ): Promise<void> {
    await this.actions?.emit(actor, { verb, subjectKind: "profile", subject: name });
  }

  private folder(name: string) {
    if (!NAME_PATTERN.test(name)) throw notFound(name);
    return profileFolder(name);
  }

  private tree(name: string): TreeView {
    return driveTree(this.drive, this.folder(name));
  }

  private owner(name: string): DocOwner {
    return { kind: "profile", id: name };
  }

  /** The profile's stored documents (empty for no profile). */
  private stored(name: string): Promise<StoredDocs> {
    return this.docs.read(this.owner(name));
  }

  /** Whether a new profile can't take `name`: it has documents, or a folder of trees is left at it. */
  private async taken(name: string): Promise<boolean> {
    if ((await this.stored(name)).size > 0) return true;
    return !!(await this.drive.stat(this.folder(name)));
  }

  /** Every profile: an owner of profile documents. */
  async names(): Promise<string[]> {
    return this.docs.owners("profile");
  }

  /**
   * What a profile's references must name. `"write"` re-judges the kits, so a write (and a full scan) checks them as
   * they are now (spec §10.2 step 3); `"read"`, for one profile's reads, takes them from the kits rows. Built
   * once per operation.
   */
  async context(use: "read" | "write"): Promise<ValidationContext> {
    const secrets = await this.db.select({ key: schema.secrets.key }).from(schema.secrets);
    const credentials = await this.db
      .select({ name: schema.credentials.name, harness: schema.credentials.harness })
      .from(schema.credentials);
    return {
      secrets: new Set(secrets.map((s) => s.key)),
      credentials: new Map(credentials.map((c) => [c.name, c.harness])),
      kits: use === "write" ? await this.kits.validNames() : await this.kits.indexedValidNames(),
      library: this.library,
      runners: this.runners,
    };
  }

  /**
   * What `spawn_agent` tells a spawner about each profile it may spawn, in `names` order (every MCP tools/list reads
   * it): the indexed profile rows, and its kits read lock-free (`KitIndex.indexed` rows and `bundledSkillsOf`, never a
   * kit's lock or a re-index). A profile that is missing or invalid is left out: it can't be spawned. A repeated name
   * (a hand-edited `may_spawn`) is listed once, at its first place. `skills` is the sorted union of the Library skills
   * it and its kits list and the ones they bundle.
   */
  async spawnable(
    maySpawn: string[],
  ): Promise<
    { name: string; description: string; harness: HarnessId; skills: string[]; kits: string[] }[]
  > {
    const names = [...new Set(maySpawn)];
    if (!names.length) return [];
    const rows = await this.db
      .select({
        name: schema.profiles.name,
        config: schema.profiles.config,
        valid: schema.profiles.valid,
      })
      .from(schema.profiles)
      .where(inArray(schema.profiles.name, names));
    const configs = new Map<string, ProfileIndexed>();
    for (const r of rows) if (r.valid && r.config) configs.set(r.name, r.config);
    const out: {
      name: string;
      description: string;
      harness: HarnessId;
      skills: string[];
      kits: string[];
    }[] = [];
    const kitRows = [...configs.values()].some((c) => c.kits.length)
      ? new Map(
          (await this.kits.indexed()).flatMap((k) =>
            k.valid ? [[k.name, k.config] as const] : [],
          ),
        )
      : new Map<string, KitYaml>();
    for (const name of names) {
      const c = configs.get(name);
      if (!c) continue;
      // Kits in order, then the profile's own layer; `default` is left out (every agent has it). A kit that is
      // missing or invalid in the index, or whose folder can't be read, adds no skills: the profile stays listed
      // (spec §6), and one kit never fails the spawner's tool list.
      const layers: Layer[] = [];
      for (const k of c.kits) {
        const kit = kitRows.get(k);
        if (!kit) continue;
        let bundled: string[];
        try {
          bundled = await this.kits.bundledSkillsOf(k);
        } catch (err) {
          this.log?.error({ err, kit: k }, "reading a kit's bundled skills failed");
          continue;
        }
        layers.push({
          source: { kind: "kit", name: k },
          env: {},
          secrets: {},
          git: {},
          mcpServers: {},
          skills: [
            ...(kit.skills ?? []).map((s) => ({ name: s, kind: "library" as const })),
            ...bundled.map((s) => ({ name: s, kind: "bundled" as const })),
          ],
        });
      }
      layers.push({
        source: { kind: "own" },
        env: {},
        secrets: {},
        git: {},
        mcpServers: {},
        skills: [
          ...c.bundledSkills.map((s) => ({ name: s, kind: "bundled" as const })),
          ...c.skills.map((s) => ({ name: s, kind: "library" as const })),
        ],
      });
      out.push({
        name,
        description: c.description,
        harness: c.harness,
        skills: resolveCapabilities(layers)
          .skills.map((e) => e.key)
          .sort(),
        kits: [...c.kits],
      });
    }
    return out;
  }

  /** The real folder names under a valid profile's `skills/` (empty for an invalid or unknown profile). */
  async bundledSkillsOf(name: string): Promise<string[]> {
    const [row] = await this.db
      .select({ config: schema.profiles.config, valid: schema.profiles.valid })
      .from(schema.profiles)
      .where(eq(schema.profiles.name, name));
    return row?.valid && row.config ? row.config.bundledSkills : [];
  }

  /**
   * Every indexed profile's config, valid or not, by name, in one read (one whose profile.yaml doesn't parse has none).
   * The Library counts the skills each lists even while one of them is missing.
   */
  async indexedConfigs(): Promise<Map<string, ProfileIndexed>> {
    const rows = await this.db
      .select({ name: schema.profiles.name, config: schema.profiles.config })
      .from(schema.profiles);
    return new Map(rows.flatMap((r) => (r.config ? [[r.name, r.config] as const] : [])));
  }

  /**
   * Secret key -> the sorted names of the profiles whose indexed `secrets` map or `browser.proxy.password` names it
   * (invalid ones with a parsed config too), or that carry a kit `viaKits` says maps it (key -> kit names; `default` reaches every profile). A
   * spawn from such a profile is granted the key through the kit. Each profile once per key.
   */
  async secretUsers(viaKits: Map<string, string[]> = new Map()): Promise<Map<string, string[]>> {
    const rows = await this.db
      .select({ name: schema.profiles.name, config: schema.profiles.config })
      .from(schema.profiles);
    const carriers = [...viaKits].map(([key, kits]) => [key, carriesAny(kits)] as const);
    const out = new Map<string, string[]>();
    for (const r of rows) {
      if (!r.config) continue;
      const keys = new Set(Object.values(r.config.secrets ?? {}));
      // The browser's proxy password names a secret too (browser spec §10, proxy review B4).
      const proxyPassword = r.config.browser?.proxy?.password;
      if (proxyPassword !== undefined) keys.add(proxyPassword);
      for (const [key, carries] of carriers) if (carries(r.config.kits)) keys.add(key);
      for (const key of keys) out.set(key, [...(out.get(key) ?? []), r.name]);
    }
    for (const names of out.values()) names.sort();
    return out;
  }

  /** The sorted names of the profiles whose `secrets` map or proxy password names `key`, or that carry one of `viaKits`. */
  async usingSecret(key: string, viaKits: string[] = []): Promise<string[]> {
    return (await this.secretUsers(new Map([[key, viaKits]]))).get(key) ?? [];
  }

  /** The documents parsed and validated as the row records them; reads only. */
  private async parse(name: string, texts: ProfileTexts, ctx: ValidationContext) {
    // The row is the index's: a missing secret key warns, so the profile stays valid and spawnable (spec §6).
    const v = await validateProfile(texts, this.tree(name), name, { ...ctx, mode: "scan" });
    const valid = !!v.config && !v.issues.some((i) => i.severity === "error");
    return {
      values: {
        name,
        config: v.config ? { ...v.config, bundledSkills: v.bundledSkills } : null,
        issues: v.issues,
        valid,
        updatedAt: new Date(),
      },
      doc: docOf(v),
    };
  }

  private async upsert(
    exec: Db | DocsTx,
    values: Awaited<ReturnType<ProfileIndex["parse"]>>["values"],
  ): Promise<ProfileRow> {
    const [row] = await exec
      .insert(schema.profiles)
      .values(values)
      .onConflictDoUpdate({ target: schema.profiles.name, set: values })
      .returning();
    if (!row) throw new Error("profile upsert returned no row");
    return row;
  }

  /**
   * Re-parses the stored documents and upserts the row (undefined, and no row, when there is no profile.yaml): the
   * references a profile names change apart from it. The caller holds the profile's lock.
   */
  private async indexLocked(
    name: string,
    ctx: ValidationContext,
  ): Promise<{ row: ProfileRow; doc: ConfigDoc } | undefined> {
    const texts = textsOf(await this.stored(name));
    if (texts["profile.yaml"] === undefined) {
      await this.deleteRowLocked(name);
      return undefined;
    }
    const p = await this.parse(name, texts, ctx);
    return { row: await this.upsert(this.db, p.values), doc: p.doc };
  }

  /**
   * Parse on write: the documents (`null` deletes) and the row they parse to, in one transaction. `base` as
   * `ConfigDocuments.write`. The caller holds the profile's lock.
   */
  private async save(
    name: string,
    files: Record<string, string | null>,
    base: Record<string, string | null> | undefined,
    ctx: ValidationContext,
  ): Promise<{ row: ProfileRow; hashes: Record<string, string> }> {
    let row: ProfileRow | undefined;
    const hashes = await this.docs.write(this.owner(name), files, base, {
      prepare: async (now) => (await this.parse(name, textsOf(now), ctx)).values,
      commit: async (tx, values) => {
        row = await this.upsert(tx, values);
      },
    });
    if (!row) throw new Error("profile save wrote no row");
    return { row, hashes };
  }

  /** Every profile re-judged from its documents; rows of profiles that are gone are deleted. */
  async scan(): Promise<ProfileRow[]> {
    const names = await this.names();
    // Judges the kits afresh once, so a kit fixed since counts at once.
    const ctx = await this.context("write");
    const rows: ProfileRow[] = [];
    for (const n of names) {
      const full = await this.locks.run(n, () => this.indexLocked(n, ctx));
      if (full) rows.push(full.row);
    }
    await this.db
      .delete(schema.profiles)
      .where(names.length ? notInArray(schema.profiles.name, names) : undefined);
    return rows;
  }

  /** One profile re-judged under its lock; `use` as `context`: a write (create, spawn, copy) judges its kits fresh. */
  private async scanOneFull(name: string, use: "read" | "write" = "read") {
    this.folder(name);
    // Under the lock, so a read started during `create` waits for the finished profile.
    return this.locks.run(name, async () => this.indexLocked(name, await this.context(use)));
  }

  /** The harness a valid profile names (undefined when it is missing or invalid). */
  async harnessOf(name: string): Promise<HarnessId | undefined> {
    return (await this.scanOne(name))?.config?.harness;
  }

  async scanOne(name: string): Promise<ProfileRow | undefined> {
    return (await this.scanOneFull(name))?.row;
  }

  /**
   * Every non-terminated agent (archived included and marked) with the profiles its agent.yaml's `may_spawn` names,
   * sorted by handle. Read from agent.yaml alone and leniently (spec §14, `maySpawns`): an agent whose agent.yaml isn't
   * YAML names none. Those `viewer` may see (vis §4.4); the delete refusal reads every agent.
   */
  private async spawners(
    viewer: Viewer,
  ): Promise<{ id: string; ref: string; handle: string; archived: boolean; maySpawn: string[] }[]> {
    const rows = await this.db
      .select({
        id: schema.agents.id,
        ref: schema.principals.ref,
        handle: schema.principals.handle,
        archivedAt: schema.agents.archivedAt,
      })
      .from(schema.agents)
      .innerJoin(schema.principals, eq(schema.principals.id, schema.agents.id))
      .where(and(visibleAgents(viewer), isNull(schema.agents.terminatedAt)));
    const lists = new Map((await this.configs.maySpawns()).map((c) => [c.ref, c.maySpawn]));
    return rows
      .map((r) => ({
        id: r.id,
        ref: r.ref,
        handle: r.handle,
        archived: r.archivedAt !== null,
        maySpawn: lists.get(r.ref) ?? [],
      }))
      .sort((a, b) => a.handle.localeCompare(b.handle));
  }

  /** The agents whose `may_spawn` names `name` (archived ones too), sorted by handle. */
  async spawnableBy(
    name: string,
    viewer: Viewer,
  ): Promise<{ ref: string; handle: string; archived: boolean }[]> {
    return (await this.spawnersOf(name, viewer)).map(({ ref, handle, archived }) => ({
      ref,
      handle,
      archived,
    }));
  }

  private async spawnersOf(name: string, viewer: Viewer) {
    return (await this.spawners(viewer)).filter((a) => a.maySpawn.includes(name));
  }

  /** For the list: how many agents (archived included) name each profile in `may_spawn`; one none name is absent. */
  async spawnableByCounts(viewer: Viewer): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    for (const a of await this.spawners(viewer))
      for (const n of new Set(a.maySpawn)) counts.set(n, (counts.get(n) ?? 0) + 1);
    return counts;
  }

  /** The editor's view, with the agents whose `may_spawn` names it. */
  async detail(name: string, viewer: Viewer): Promise<ProfileDetail> {
    const row = await this.scanOne(name);
    if (!row) throw notFound(name);
    const docs = await this.stored(name);
    const dir = this.folder(name);
    return {
      name,
      ...(row.config ? { config: configOnly(row.config) } : {}),
      files: PROFILE_FILES.map((file) => {
        const d = docs.get(file);
        return { file, content: d?.content ?? null, hash: d?.hash ?? null };
      }),
      issues: row.issues,
      spawnableBy: await this.spawnableBy(name, viewer),
      avatar: await avatarStat(this.drive, `${dir}/avatar.svg`),
    };
  }

  /**
   * What an agent's `get_profile` shows (I7 §7.1): the four documents with their hashes, the issues and the indexed
   * config (null while profile.yaml doesn't parse). Never the folder's host path.
   */
  async orgView(name: string): Promise<{
    config: ProfileIndexed | null;
    files: Record<ProfileFile, { content: string; hash: string } | { error: string } | null>;
    issues: ProfileIssue[];
  }> {
    const row = await this.scanOne(name);
    if (!row) throw notFound(name);
    const docs = await this.stored(name);
    const files = Object.fromEntries(
      PROFILE_FILES.map((file) => [file, docs.get(file) ?? null] as const),
    ) as Record<ProfileFile, { content: string; hash: string } | null>;
    return { config: row.config, files, issues: row.issues };
  }

  /**
   * Validate-first (spec §7.3a), for every caller, under the profile's lock. A hash miss is a 409. The whole profile
   * is validated as it would be written; an agent actor is also judged by `validateConfigWrite` (the agent policy over
   * the files as they are now and as written) and refused on the errors the write causes (absent from the current
   * issues). A human's write is saved with errors, as the editor shows them.
   * Then the document and its row (`save`).
   */
  async writeFile(
    name: string,
    file: ProfileFile,
    content: string,
    baseHash: string | null,
    actor: Actor,
    acknowledgedRisk?: string,
  ): Promise<{ hash: string; issues: ProfileIssue[] }> {
    this.folder(name);
    const done = await this.locks.run(name, async () => {
      const ctx = await this.context("write");
      const docs = await this.stored(name);
      if (!docs.has("profile.yaml")) throw notFound(name);
      const current = docs.get(file)?.content ?? null;
      const currentHash = docs.get(file)?.hash ?? null;
      if (currentHash !== baseHash) throw changedOnDisk({ currentHash });
      // The harness is fixed for every actor, a human's raw edit included (spec §16).
      const fixed =
        file === "profile.yaml" ? harnessChangeIssue("profile.yaml", current, content) : null;
      if (fixed) throw invalidConfig([fixed]);
      const texts = textsOf(docs);
      if (!actsAsHuman(actor)) await this.refuseAgentWrite(texts, name, ctx, file, content, actor);
      else if (file === "profile.yaml") {
        const was = parseYaml(current ?? "").value;
        const now = parseYaml(content).value;
        // A Chief of Staff acting for its owner changes a profile's runner as a human can (CoS spec §3.3).
        if (isRecord(now))
          this.refuseUnacknowledgedLocal({
            harness: now.harness,
            beforeHarness: isRecord(was) ? was.harness : undefined,
            before: isRecord(was) ? was.runner : undefined,
            after: now.runner,
            acknowledgedRisk,
          });
      }
      const saved = await this.save(name, { [file]: content }, { [file]: baseHash }, ctx);
      return { hash: saved.hashes[file] as string, issues: saved.row.issues };
    });
    await this.emit(actor, "profile_updated", name);
    return done;
  }

  /**
   * Spec §13.1: a human's write that makes a profile run a harness's `localRisk` outside a sandbox (a create by copy, or
   * a switch to a runner that isn't sandboxed) must carry the acknowledgement. `before` and `after` are the yaml's
   * `runner:` values (none is not judged). A stored runner that isn't a live runner (hand-broken, or removed) reads as
   * sandboxed here, so writing a Host runner over it is a switch, never one kept (fail-closed for the acknowledgement;
   * `PolicyInputs.sandboxedOf` reads it as not sandboxed).
   */
  private refuseUnacknowledgedLocal(i: {
    harness: unknown;
    beforeHarness?: unknown;
    before: unknown;
    after: unknown;
    acknowledgedRisk: string | undefined;
  }) {
    const harness = harnessIdSchema.safeParse(i.harness);
    const issue = localRiskIssue({
      file: "profile.yaml",
      harness: harness.success ? harness.data : undefined,
      beforeHarness: harnessIdSchema.safeParse(i.beforeHarness).data,
      beforeSandboxed:
        typeof i.before === "string"
          ? (this.runners.get(i.before)?.isolation.capabilities.sandboxed ?? true)
          : undefined,
      afterSandboxed:
        i.after === undefined || i.after === null ? undefined : this.policy.sandboxedOf(i.after),
      beforeRunner: typeof i.before === "string" ? i.before : undefined,
      afterRunner: typeof i.after === "string" ? i.after : undefined,
      acknowledgedRisk: i.acknowledgedRisk,
    });
    if (issue) throw invalidConfig([issue]);
  }

  /**
   * Throws when an agent's write touches a runner that isn't sandboxed or causes an error (the validator's included). `texts` are the
   * documents as they are now, read under the lock. Reads only.
   */
  private async refuseAgentWrite(
    texts: ProfileTexts,
    name: string,
    ctx: ValidationContext,
    file: ProfileFile,
    content: string,
    actor: Actor,
  ) {
    const yamlText = texts["profile.yaml"];
    if (yamlText === undefined || parseYaml(yamlText).error)
      throw new OrgRefusedError("profile.yaml has errors; ask a human to fix it.");
    const dir = this.tree(name);
    const was = await validateProfile(texts, dir, name, { ...ctx, mode: "write" });
    const now = await validateProfile({ ...texts, [file]: content }, dir, name, {
      ...ctx,
      mode: "write",
    });
    const had = new Set(
      [...was.issues, ...(await this.agentRules(docOf(was), docOf(was), ctx, actor, name))].map(
        issueKey,
      ),
    );
    const caused = dedupe([
      ...now.issues.filter((i) => i.severity === "error"),
      ...(await this.agentRules(docOf(was), docOf(now), ctx, actor, name)),
    ]).filter((i) => !had.has(issueKey(i)));
    if (caused.length) throw invalidConfig(caused);
  }

  /**
   * The agent rules over a change from `before` to `after` of a profile, through the one validator
   * (`validateConfigWrite`, target `"profile"`). A profile on a runner that isn't sandboxed is refused outright
   * (`OrgRefusedError`) when `before` is one (rule 7); anything else is returned. Reads only.
   */
  private async agentRules(
    before: ConfigDoc,
    after: ConfigDoc,
    ctx: ValidationContext,
    actor: Actor,
    name: string,
  ) {
    if (touchesUnsandboxed({ profileSandboxed: this.policy.sandboxedOf(before.yaml.runner) })) {
      const harness = harnessIdSchema.safeParse(before.yaml.harness);
      throw new OrgRefusedError(localRefusalFor(harness.success ? harness.data : undefined));
    }
    const had = new Set(strs(before.yaml.kits));
    const localKits = await this.kits.locallyCarried(
      strs(after.yaml.kits).filter((k) => !had.has(k)),
    );
    const efforts = await effortLookupFor(this.harnesses, after);
    // Warnings (a secret an MCP server cannot be given) never refuse a save.
    return validateConfigWrite({
      ...(efforts ? { efforts } : {}),
      target: "profile",
      name,
      persistent: false,
      before,
      after,
      actor,
      refs: {
        credentials: ctx.credentials,
        profiles: new Set(),
        secrets: ctx.secrets,
        kits: ctx.kits,
      },
      localKits,
      runners: ctx.runners,
    }).filter((i) => i.severity === "error");
  }

  /**
   * I2 §12.1 `GET /api/profiles/:name/config`. `doc` is the parsed configuration while the profile has no errors;
   * `bundledSkills` is its `skills/` folder names.
   */
  async readConfig(name: string): Promise<Omit<ProfileConfigResponse, "host">> {
    this.folder(name);
    // Hashes and parse under one lock hold: a save can't land between them, and a read started during `create` waits
    // for the finished profile instead of reporting a 404.
    const { hashes, full } = await this.locks.run(name, async () => {
      const full = await this.indexLocked(name, await this.context("read"));
      if (!full) throw notFound(name);
      return { hashes: configHashes(await this.stored(name)), full };
    });
    const { row, doc } = full;
    return {
      doc: row.valid ? doc : null,
      hashes,
      issues: row.issues,
      bundledSkills: row.config?.bundledSkills ?? [],
    };
  }

  /**
   * I2 §12.1 `PUT /api/profiles/:name/config`. Under the profile's lock: every base hash is checked (409
   * `changed_on_disk` with today's hashes), a doc key profile.yaml doesn't have (`name` included: names are
   * permanent) is a 400, the three new texts are built and the whole profile is validated as it would be written (an
   * error gives a 400 and nothing is written), then only the documents whose content changed are written, with the
   * row, in one transaction. Human only, by type: no agent policy runs here, so no agent path exists (spec §7.3a).
   */
  async writeConfig(
    name: string,
    doc: ConfigDoc,
    baseHashes: ConfigHashes,
    _actor: Extract<Actor, { kind: "human" }>,
    acknowledgedRisk?: string,
  ): Promise<{ hashes: ConfigHashes; issues: ProfileIssue[]; changed: boolean }> {
    this.folder(name);
    return this.locks.run(name, async () => {
      const docs = await this.stored(name);
      const texts = textsOf(docs);
      const yamlText = texts["profile.yaml"];
      if (yamlText === undefined) throw notFound(name);
      const own = settingsFileOf(texts);
      const current = {
        settings: texts[own] ?? null,
        "mcp.json": texts["mcp.json"] ?? null,
      };
      const hashes = configHashes(docs);
      if (CONFIG_FILES.some((f) => hashes[f] !== baseHashes[f]))
        throw changedOnDisk({ currentHashes: hashes });

      const unknown = Object.keys(doc.yaml).filter((k) => !Object.hasOwn(profileYamlShape, k));
      if (unknown.length)
        throw invalidConfig(
          unknown.map((k) => ({
            severity: "error",
            file: "profile.yaml",
            message: CONFIG_MSG.unknownField,
            path: `profile.${k}`,
          })),
        );
      const parsed = parseYaml(yamlText);
      if (parsed.error)
        throw invalidConfig([
          {
            severity: "error",
            file: "profile.yaml",
            message: parsed.error.message,
            ...(parsed.error.line ? { line: parsed.error.line } : {}),
          },
        ]);
      // The form can't change the harness: the key isn't one it owns, so a different value would be dropped silently.
      const fixed = harnessChangeIssue(
        "profile.yaml",
        yamlText,
        stringify({ harness: doc.yaml.harness }),
      );
      if (fixed) throw invalidConfig([fixed]);
      this.refuseUnacknowledgedLocal({
        harness: doc.yaml.harness,
        beforeHarness: isRecord(parsed.value) ? parsed.value.harness : undefined,
        before: isRecord(parsed.value) ? parsed.value.runner : undefined,
        after: doc.yaml.runner,
        acknowledgedRisk,
      });
      const next: Partial<Record<ProfileFile, string>> = {};
      const yamlOut = applyConfigToYaml(yamlText, doc.yaml);
      if (yamlOut !== yamlText) next["profile.yaml"] = yamlOut;
      // codex.toml is TOML: the form's part is serialized from the doc (comments in it don't survive a form edit).
      const toml = (want: Record<string, unknown>) => {
        const text = current.settings;
        let have: unknown = {};
        try {
          have = text !== null ? parseToml(text) : {};
        } catch {
          have = undefined;
        }
        if (have !== undefined && canonicalJson(have) === canonicalJson(want)) return;
        next["codex.toml"] = stringifyToml(want);
      };
      const json = (
        file: "settings.json" | "antigravity.json" | "mcp.json",
        want: unknown,
        empty: unknown,
      ) => {
        const text = file === "mcp.json" ? current["mcp.json"] : current.settings;
        const have = text !== null ? parseJson(text) : { value: empty };
        // Top-level keys the form doesn't know (mcp.json's) are the file's own: they stay.
        const merged =
          file === "mcp.json" && isRecord(have.value) && isRecord(want)
            ? { ...have.value, ...want }
            : want;
        if (!have.error && canonicalJson(have.value) === canonicalJson(merged)) return;
        next[file] = `${JSON.stringify(merged, null, 2)}\n`;
      };
      if (own === "codex.toml") toml(doc.settings);
      // antigravity.json is JSON: the form's part is written to it as settings.json's is.
      else json(own, doc.settings, {});
      json("mcp.json", doc.mcp, { mcpServers: {} });

      const ctx = await this.context("write");
      const v = await validateProfile({ ...texts, ...next }, this.tree(name), name, {
        ...ctx,
        mode: "write",
      });
      if (v.issues.some((i) => i.severity === "error")) throw invalidConfig(v.issues);
      // Browser spec §8.7: a changed Browser setting's proxy password is resolved now, so a value the proxy can't take
      // is refused at save on that field (as an agent's configure does). Never the value.
      const beforeBrowser = isRecord(parsed.value) ? parsed.value.browser : undefined;
      if (canonicalJson(beforeBrowser ?? null) !== canonicalJson(doc.yaml.browser ?? null)) {
        const issue = await this.proxyPasswordIssue(doc.yaml.browser);
        if (issue) throw invalidConfig([issue]);
      }
      const changed = Object.keys(next) as ProfileFile[];
      if (!changed.length) {
        const full = await this.indexLocked(name, ctx);
        return { hashes, issues: full?.row.issues ?? v.issues, changed: false };
      }
      const saved = await this.save(
        name,
        next,
        Object.fromEntries(changed.map((f) => [f, docs.get(f)?.hash ?? null])),
        ctx,
      );
      return {
        hashes: { ...hashes, ...(saved.hashes as Partial<ConfigHashes>) },
        issues: saved.row.issues,
        changed: true,
      };
    });
  }

  async validate(name: string, file: ProfileFile, content: string): Promise<ProfileIssue[]> {
    const texts = textsOf(await this.stored(name));
    if (texts["profile.yaml"] === undefined) throw notFound(name);
    return (
      await validateProfile({ ...texts, [file]: content }, this.tree(name), name, {
        ...(await this.context("write")),
        mode: "write",
      })
    ).issues;
  }

  /**
   * A blank profile: `profile.yaml` (the description, and `display_name` when given) and an `AGENTS.md`. A reserved
   * name or a bad description is a 400 on its field, a taken name a 409 on `name`; nothing is written then. An agent
   * creates one with no `runner:`, which is never judged by rule 7.
   */
  async create(
    b: {
      name: string;
      displayName?: string;
      description: string;
      harness?: HarnessId;
      credential?: string;
    },
    actor: Actor,
  ): Promise<{ issues: ProfileIssue[] }> {
    const description = checkNew(b);
    // The harness is fixed at creation (spec §16): a blank profile names it.
    const harness = b.harness;
    if (harness === undefined) throw new FieldError("harness", "Pick a harness.");
    const done = await this.locks.run(b.name, async () => {
      const ctx = await this.context("write");
      if (await this.taken(b.name)) throw exists();
      const displayName = b.displayName;
      const texts = {
        "profile.yaml": stringify(
          {
            ...(displayName !== undefined ? { display_name: displayName } : {}),
            description,
            harness,
            ...(b.credential !== undefined ? { credential: b.credential } : {}),
          },
          { lineWidth: 0 },
        ),
        "AGENTS.md": `# ${displayName ?? b.name}\n`,
      };
      // A credential is judged at the write, like a secret key: a refusal writes nothing.
      if (b.credential !== undefined) {
        const v = await validateProfile(texts, this.tree(b.name), b.name, {
          ...ctx,
          mode: "write",
        });
        const issues = v.issues.filter((i) => i.severity === "error");
        if (issues.length) throw invalidConfig(issues);
      }
      return { issues: (await this.saveNew(b.name, texts, ctx)).row.issues };
    });
    await this.emit(actor, "profile_created", b.name);
    return done;
  }

  /** A profile's stored documents by name, for an export; 404 for no profile. */
  async exportDocuments(name: string): Promise<Record<string, string>> {
    this.folder(name);
    const docs = await this.stored(name);
    if (!docs.has("profile.yaml")) throw notFound(name);
    return Object.fromEntries([...docs].map(([f, d]) => [f, d.content]));
  }

  /** The profile's avatar, read from the drive; null when it has none (see `readAvatar`). */
  avatar(name: string) {
    return readAvatar(this.drive, `${this.folder(name)}/avatar.svg`);
  }

  /**
   * A profile's trees for an export: `files/`, `skills/` and `avatar.svg` by path below the profile's folder. One an
   * import would refuse is a 413 before it is read (`readExportTree`).
   */
  async exportTree(name: string): Promise<Map<string, Buffer>> {
    return readExportTree(
      "profile",
      this.drive,
      this.folder(name),
      (p) => p.startsWith("files/") || p.startsWith("skills/") || p === "avatar.svg",
    );
  }

  /**
   * What an import's documents name that this server lacks, in the order the refusal lists them: secrets (by key), kits,
   * Library skills (the profile's own bundled skills, in `files`, not counted) and the credential.
   */
  async missingReferences(
    documents: Record<string, string>,
    files: Map<string, Uint8Array>,
  ): Promise<References> {
    const want = referencesOf("profile", documents, bundledOf(files.keys()));
    const ctx = await this.context("write");
    const skills: string[] = [];
    for (const n of want.skills) if (!(await ctx.library.resolveSkill(n)).ok) skills.push(n);
    return {
      secrets: want.secrets.filter((k) => !ctx.secrets.has(k)),
      kits: want.kits.filter((k) => !ctx.kits.has(k)),
      skills,
      credentials: want.credentials.filter((c) => !ctx.credentials.has(c)),
    };
  }

  /**
   * An import: a new profile from an export's documents and its trees (`files`, by path below the profile's folder),
   * written like a create (parse on write). A reserved name, a
   * document that isn't a profile file or one with errors is refused and nothing is written; a taken name is a 409.
   * Human only, by type. An imported local profile is a new local profile: its own acknowledgement (spec §13.1), as a
   * copy's.
   */
  async importDocuments(
    name: string,
    documents: Record<string, string>,
    actor: Extract<Actor, { kind: "human" }>,
    acknowledgedRisk?: string,
    files: Map<string, Uint8Array> = new Map(),
  ): Promise<{ issues: ProfileIssue[] }> {
    if (!NAME_PATTERN.test(name)) throw new FieldError("name", MSG.nameChars);
    checkTree("profile", files);
    if (isReservedProfileName(name)) throw new FieldError("name", MSG.nameReserved);
    const known = PROFILE_FILES as readonly string[];
    const stray = Object.keys(documents).find((f) => !known.includes(f));
    if (stray !== undefined) throw new ApiError(422, "bad_export", EXPORT_MSG.unknownEntry(stray));
    const texts = textsOf(new Map(Object.entries(documents)));
    const yaml = parseYaml(texts["profile.yaml"] ?? "").value;
    if (isRecord(yaml))
      this.refuseUnacknowledgedLocal({
        harness: yaml.harness,
        before: undefined,
        after: yaml.runner,
        acknowledgedRisk,
      });
    const done = await this.locks.run(name, async () => {
      const ctx = await this.context("write");
      if (await this.taken(name)) throw importExists(name);
      const v = await validateProfile(texts, plannedTree([...files.keys()]), name, {
        ...ctx,
        mode: "write",
      });
      const errors = v.issues.filter((i) => i.severity === "error");
      if (errors.length) throw invalidConfig(errors);
      // Only what this import wrote is removed on a failure: a profile of that name made meanwhile elsewhere stays.
      const written: string[] = [];
      try {
        await writeNewTree(this.drive, this.folder(name), files, written);
        // `config_stale` here means the name appeared, or its documents changed, under the import (another process,
        // between the read and the write); it passes through as the stale-config error.
        return { issues: (await this.saveNewRaw(name, texts, ctx)).row.issues };
      } catch (e) {
        await removeWritten(this.drive, this.folder(name), written);
        if (e instanceof FieldError && e.code === "folder_exists") throw importExists(name);
        if ((e as { code?: unknown }).code === "stale") throw importExists(name);
        throw e;
      }
    });
    await this.emit(actor, "profile_created", name);
    return done;
  }

  /** A new profile's documents and row; a name taken meanwhile (by another server process) is the 409 on `name`. */
  private async saveNew(name: string, texts: ProfileTexts, ctx: ValidationContext) {
    try {
      return await this.saveNewRaw(name, texts, ctx);
    } catch (e) {
      if (e instanceof ApiError && e.code === "config_stale") throw exists();
      throw e;
    }
  }

  /** `saveNew` without the 409 mapping: a copy tells the lost race (nothing to remove) from its own failure. */
  private saveNewRaw(name: string, texts: ProfileTexts, ctx: ValidationContext) {
    return this.save(name, texts, Object.fromEntries(PROFILE_FILES.map((f) => [f, null])), ctx);
  }

  /**
   * The failure path of a copy: removes what the copy wrote, unless the name was taken meanwhile (the folder is
   * that other process's now: nothing is removed). A file already there (`If-None-Match: *`) is the same 409.
   */
  private async undoCopy(e: unknown, dir: string, written: string[]): Promise<never> {
    const lost = e instanceof ApiError && e.code === "config_stale";
    if (!lost) await removeWritten(this.drive, dir, written);
    if (lost || (e as { code?: unknown }).code === "stale") throw exists();
    throw e;
  }

  /**
   * I7 §7.3: a new profile from an existing one. The source is checked (`scanOneFull` takes only its lock) and
   * `from === name` refused before the new name's lock is taken, and no step holds two locks, so crossed copies
   * can't deadlock. Under the new name's lock: a taken name is a 409; the documents are copied (profile.yaml with the
   * description rewritten and display_name set or dropped, through the YAML Document, comments kept) and `skills/`
   * entry by entry, a link refusing the whole copy and the half-made folder being removed. `files/`
   * and `avatar.svg` stay behind. An agent actor is judged by the agent rules over the source and the copy.
   */
  async copyFrom(
    b: {
      name: string;
      displayName?: string;
      description: string;
      from: string;
      harness?: HarnessId;
      acknowledgedRisk?: string;
    },
    actor: Actor,
  ): Promise<{ issues: ProfileIssue[] }> {
    const description = checkNew(b);
    const srcDir = this.folder(b.from);
    const dir = this.folder(b.name);
    if (b.from === b.name) throw exists();
    const src = await this.scanOneFull(b.from, "write");
    if (!src) throw notFound(b.from);
    // Links first: a linked `skills/` is also a profile error, and the refusal should say which link it is.
    const files = await planSkillFiles(this.drive, srcDir, notLink);
    if (!src.row.valid || !src.row.config)
      throw new ApiError(409, "profile_invalid", `Profile ${b.from} has errors; fix it first.`, {
        issues: src.row.issues,
      });
    // The copy keeps its source's harness, which no actor can change.
    if (b.harness !== undefined && b.harness !== src.row.config.harness)
      throw new FieldError("harness", HARNESS_FIXED);
    const ctx = await this.context("write");
    if (!actsAsHuman(actor)) {
      const issues = await this.agentRules(src.doc, src.doc, ctx, actor, b.name);
      if (issues.length) throw invalidConfig(issues);
    } else {
      // A copy of a profile outside a sandbox is a new one: its own acknowledgement (spec §13.1).
      this.refuseUnacknowledgedLocal({
        harness: src.row.config.harness,
        before: undefined,
        after: src.row.config.runner,
        acknowledgedRisk: b.acknowledgedRisk,
      });
    }
    const srcTexts = textsOf(await this.stored(b.from));
    const texts: ProfileTexts = {
      ...srcTexts,
      "profile.yaml": copyIdentityToYaml(
        srcTexts["profile.yaml"] ?? "",
        b.displayName,
        description,
      ),
    };
    const done = await this.locks.run(b.name, async () => {
      if (await this.taken(b.name)) throw exists();
      // Only what this copy wrote is removed on a failure: the folder may hold other content by then.
      const written: string[] = [];
      try {
        for (const { rel, executable } of files) {
          await this.drive.copy(`${srcDir}/${rel}`, `${dir}/${rel}`, {
            ifNoneMatch: "*",
            executable,
          });
          written.push(rel);
        }
        if (!actsAsHuman(actor)) await this.refuseCopied(src.doc, texts, b.name, actor, ctx);
        return { issues: (await this.saveNewRaw(b.name, texts, ctx)).row.issues };
      } catch (e) {
        return await this.undoCopy(e, dir, written);
      }
    });
    await this.emit(actor, "profile_created", b.name);
    return done;
  }

  /** What was copied, not the snapshot: the copy is validated and the agent rules run over it (spec §7.3). */
  private async refuseCopied(
    before: ConfigDoc,
    texts: ProfileTexts,
    name: string,
    actor: Actor,
    ctx: ValidationContext,
  ) {
    const v = await validateProfile(texts, this.tree(name), name, { ...ctx, mode: "write" });
    const issues = dedupe([
      ...v.issues.filter((i) => i.severity === "error"),
      ...(await this.agentRules(before, docOf(v), ctx, actor, name)),
    ]);
    if (issues.length) throw invalidConfig(issues);
  }

  /**
   * Under the profile's lock: a profile that any non-terminated agent (archived included) names in `may_spawn` is a 409
   * `profile_in_use` listing them, and nothing is deleted (spec §14). Otherwise the documents and the row go in one
   * transaction, then the folder of trees (a link is unlinked, never followed). The same for humans and agents. Every agent refuses; one the actor can't see is named by
   * its owner's label, never its handle or ref (vis §8).
   */
  async remove(name: string, actor: Actor): Promise<void> {
    const dir = this.folder(name);
    const done = await this.locks.run(name, async () => {
      const all = await this.spawnersOf(name, SYSTEM);
      if (all.length) {
        const hidden = await hiddenOwnerLabels(
          this.db,
          await viewerOfActor(this.db, actor),
          all.map((a) => a.id),
        );
        const agents = all
          .filter((a) => !hidden.has(a.id))
          .map(({ ref, handle, archived }) => ({ ref, handle, archived }));
        const chiefsOfStaff = labelsOf(hidden);
        const who = [...agents.map((a) => `<@${a.ref}|${a.handle}>`), ...chiefsOfStaff];
        throw new ApiError(
          409,
          "profile_in_use",
          `Can't delete ${name}: ${who.join(", ")} may spawn it. Remove it from their Spawning first.`,
          { agents, ...(chiefsOfStaff.length ? { chiefsOfStaff } : {}) },
        );
      }
      if (!(await this.stored(name)).has("profile.yaml")) {
        await this.deleteRowLocked(name);
        throw notFound(name);
      }
      await this.docs.removeOwner(this.owner(name), async (tx) => {
        await tx.delete(schema.profiles).where(eq(schema.profiles.name, name));
      });
      await this.drive.removeFolder(dir);
    });
    await this.emit(actor, "profile_deleted", name);
    return done;
  }

  /**
   * Save as profile (spec §8.2): a new profile from a non-terminated agent's config. profile.yaml is its agent.yaml
   * without `credential` and `may_spawn` (`runner` kept), with the description and `display_name` (given,
   * else the agent's display name). Its documents (`persona.md` as `AGENTS.md`, `settings.json`, `mcp.json`,
   * `codex.toml`) are copied, and from disk `avatar.svg` and `skills/`, every entry `lstat`ed (a link refuses the whole
   * save); the agent's `workspace/` is never read. The trees are built in a hidden staging folder and the profile is
   * validated there before it is renamed into place: an error is a 400 with the issues and nothing is written. An agent
   * actor can't save an agent outside a sandbox (rule 7) and is judged by the agent rules over the result.
   */
  async fromAgent(
    b: {
      name: string;
      displayName?: string;
      description: string;
      agentRef: string;
      harness?: HarnessId;
      acknowledgedRisk?: string;
    },
    actor: Actor,
  ): Promise<{ issues: ProfileIssue[] }> {
    const description = checkNew(b);
    const dir = this.folder(b.name);
    // Resolved as the actor sees it (vis §4.3): a Chief of Staff it can't see is the not-found of a missing ref.
    const viewer = await viewerOfActor(this.db, actor);
    const [agentRow] = await this.db
      .select({ displayName: schema.agents.displayName, chief: schema.agents.chiefOfStaff })
      .from(schema.agents)
      .innerJoin(schema.principals, eq(schema.principals.id, schema.agents.id))
      .where(
        and(
          eq(schema.principals.ref, b.agentRef),
          isNull(schema.agents.terminatedAt),
          visibleAgents(viewer),
        ),
      );
    if (!agentRow) throw new ApiError(404, "agent_not_found", NO_AGENT_AT_REF);
    // Its role is built into Brownie, so nobody (its owner and itself included) copies it.
    if (agentRow.chief) throw chiefLocked(CHIEF_LOCKS.profile);
    const agentFiles = await this.configs.read(b.agentRef);
    const yamlText = agentFiles["agent.yaml"].content;
    const parsed = yamlText === null ? null : parseYaml(yamlText);
    const value = parsed && !parsed.error ? (parsed.value ?? {}) : null;
    if (yamlText === null || !isRecord(value))
      throw new ApiError(
        409,
        "agent_config_invalid",
        "This agent's agent.yaml has errors; fix it first.",
      );
    // Save as profile copies the agent's harness verbatim.
    if (b.harness !== undefined && b.harness !== value.harness)
      throw new FieldError("harness", HARNESS_FIXED);
    if (
      !actsAsHuman(actor) &&
      touchesUnsandboxed({ profileSandboxed: this.policy.sandboxedOf(value.runner) })
    ) {
      const harness = harnessIdSchema.safeParse(value.harness);
      throw new OrgRefusedError(localRefusalFor(harness.success ? harness.data : undefined));
    }
    if (actsAsHuman(actor))
      this.refuseUnacknowledgedLocal({
        harness: value.harness,
        before: undefined,
        after: value.runner,
        acknowledgedRisk: b.acknowledgedRisk,
      });
    const texts: ProfileTexts = {
      "profile.yaml": agentYamlToProfile(
        yamlText,
        b.displayName ?? agentRow.displayName,
        description,
        !actsAsHuman(actor) ? ["browser", "docker"] : [],
      ),
    };
    const fromAgentDocs = {
      "AGENTS.md": agentFiles["persona.md"].content,
      "settings.json": agentFiles["settings.json"].content,
      "mcp.json": agentFiles["mcp.json"].content,
      "codex.toml": agentFiles["codex.toml"].content,
      "antigravity.json": agentFiles["antigravity.json"].content,
    } as const;
    for (const [f, content] of Object.entries(fromAgentDocs))
      if (content !== null) texts[f as ProfileFile] = content;
    // From the drive: the bundled skills and the avatar.
    const srcDir = agentFolder(b.agentRef);
    const files = await planSkillFiles(this.drive, srcDir, notLink);
    const avatar = await this.drive.stat(avatarFile(b.agentRef));
    if (avatar && avatar.kind !== "file")
      throw new ApiError(400, "invalid_profile", "avatar.svg must be a file, not a link.");

    const done = await this.locks.run(b.name, async () => {
      if (await this.taken(b.name)) throw exists();
      const ctx = await this.context("write");
      // Only what this save wrote is removed on a failure: the folder may hold other content by then.
      const written: string[] = [];
      try {
        // Validated as the copy would be (the skills' files and the avatar), before anything is written.
        const v = await validateProfile(
          texts,
          plannedTree([...files.map((f) => f.rel), ...(avatar ? ["avatar.svg"] : [])]),
          b.name,
          { ...ctx, mode: "write" },
        );
        const issues = dedupe([
          ...v.issues.filter((i) => i.severity === "error"),
          ...(!actsAsHuman(actor)
            ? await this.agentRules(docOf(v), docOf(v), ctx, actor, b.name)
            : []),
        ]);
        if (issues.length) throw invalidConfig(issues);
        const both = this.drive.within([srcDir, dir]);
        for (const { rel, executable } of files) {
          await both.copy(`${srcDir}/${rel}`, `${dir}/${rel}`, { ifNoneMatch: "*", executable });
          written.push(rel);
        }
        if (avatar) {
          await this.drive.copy(avatarFile(b.agentRef), `${dir}/avatar.svg`, { ifNoneMatch: "*" });
          written.push("avatar.svg");
        }
        return { issues: (await this.saveNewRaw(b.name, texts, ctx)).row.issues };
      } catch (e) {
        const refused = isOutsideFolder(e)
          ? new ApiError(422, "outside_folder", DRIVE_OUTSIDE_FOLDER)
          : e;
        return await this.undoCopy(refused, dir, written);
      }
    });
    await this.emit(actor, "profile_created", b.name);
    return done;
  }

  /** The row delete itself: the caller holds the profile's lock, so an index in flight can't upsert it back. */
  private async deleteRowLocked(name: string) {
    await this.db.delete(schema.profiles).where(eq(schema.profiles.name, name));
  }

  /**
   * For agent creation: the validated profile, its folder of trees, its indexed config, its ConfigDoc and its
   * documents.
   */
  async loadValid(name: string): Promise<{
    dir: string;
    config: ProfileIndexed;
    doc: ConfigDoc;
    texts: ProfileTexts;
  }> {
    const full = await this.scanOneFull(name, "write");
    if (!full) throw new ApiError(409, "profile_missing", `Profile ${name} no longer exists.`);
    const { row, doc } = full;
    if (!row.valid || !row.config)
      throw new ApiError(
        409,
        "profile_invalid",
        `Profile ${name} has errors. Fix it in Profiles.`,
        {
          issues: row.issues,
        },
      );
    return {
      dir: this.folder(name),
      config: row.config,
      doc,
      texts: textsOf(await this.stored(name)),
    };
  }
}

/** The profile's config without the index's own `bundledSkills` (the detail's `config` is the parsed profile.yaml). */
function configOnly({ bundledSkills: _b, ...config }: ProfileIndexed) {
  return config;
}

/** One issue per `issueKey`: the validator repeats some validateProfile rules. */
function dedupe(issues: ProfileIssue[]): ProfileIssue[] {
  const seen = new Set<string>();
  return issues.filter((i) => {
    const k = issueKey(i);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

const notLink = (rel: string, what: "file" | "folder") =>
  new ApiError(400, "invalid_profile", `${rel} must be a ${what}, not a link.`);
