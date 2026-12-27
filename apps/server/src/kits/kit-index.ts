import { type Db, type KitRow, schema } from "@brownie/db";
import {
  type Actor,
  actsAsHuman,
  DEFAULT_KIT_DESCRIPTION,
  isReservedKitName,
  KIT_FILES,
  KIT_LOCAL_REFUSAL,
  KIT_MSG,
  type KitDetail,
  type KitFile,
  type KitYaml,
  kitDescriptionSchema,
  type Layer,
  MSG,
  NAME_PATTERN,
  type ProfileIssue,
  touchesUnsandboxed,
} from "@brownie/shared";
import { eq, notInArray } from "drizzle-orm";
import { stringify } from "yaml";
import type { ConfigChanges } from "../agents/config-changes.ts";
import type { ConfigReadModel } from "../agents/config-read-model.ts";
import { OrgRefusedError } from "../agents/errors.ts";
import type { PolicyInputs } from "../agents/policy-inputs.ts";
import type { OrgActionsPort } from "../chief-of-staff/org-actions.ts";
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
import type { DriveClient } from "../drive/client.ts";
import { KITS, kitFolder, kitSkillFolder } from "../drive/layout.ts";
import {
  driveTree,
  plannedTree,
  planSkillFiles,
  removeWritten,
  type TreeFile,
  type TreeView,
  writeNewTree,
} from "../drive/trees.ts";
import { ApiError, FieldError } from "../errors.ts";
import type { LibraryIndex } from "../library/library-index.ts";
import { hiddenOwnerLabels, labelsOf } from "../principals/hidden-agents.ts";
import { SYSTEM, type Viewer, viewerOfActor } from "../principals/viewer.ts";
import { KeyLock } from "../profiles/key-lock.ts";
import { copyIdentityToYaml } from "../profiles/yaml-write.ts";
import { carriesAny, DEFAULT_KIT } from "./carries.ts";
import {
  type KitDoc,
  type KitRefs,
  type KitTexts,
  readKit,
  readKitTree,
  validateKit,
} from "./validate.ts";

export { carriesAny, DEFAULT_KIT };

const notFound = (name: string) => new ApiError(404, "kit_not_found", `Kit ${name} not found.`);
const invalidConfig = (issues: ProfileIssue[]) =>
  new ApiError(400, "invalid_config", "The configuration has errors.", { issues });
/** An import never merges or overwrites: a taken name is refused (CPO clarification 15). */
const importExists = (name: string) =>
  new ApiError(409, "name_taken", EXPORT_MSG.exists("kit", name));
const exists = () => new FieldError("name", KIT_MSG.kitExists, "folder_exists");
const linkInCopy = (rel: string) =>
  new ApiError(400, "invalid_kit", `${rel} must be a file or folder, not a link.`);

type StoredDocs = Map<string, { content: string; hash: string }>;

/** The kit documents among an owner's documents, as texts. */
function textsOf(docs: Map<string, string> | StoredDocs): KitTexts {
  const out: KitTexts = {};
  for (const f of KIT_FILES) {
    const d = docs.get(f);
    if (d !== undefined) out[f] = typeof d === "string" ? d : d.content;
  }
  return out;
}

/** An issue's identity, severity left out: a rule one pass warns on and another refuses is the same issue. */
const issueKey = (i: ProfileIssue) => `${i.file}\0${i.message}\0${i.path ?? ""}`;

/** A carrier of a kit: what the delete refusal lists. */
export type KitCarriers = {
  agents: { id: string; handle: string; archived: boolean }[];
  profiles: { name: string }[];
};

/**
 * The kits (spec §5.1, §5.3, §5.5, §7.8), modelled on `ProfileIndex`: each one's documents (`kit.yaml`, `mcp.json`) in
 * `config_documents`, owned by its name, and its `kits` row, the documents' latest parse, written in the same
 * transaction as every document write. Its `skills/` tree is on the drive at `/kits/<name>/`. `default` is re-created
 * whenever it is missing (boot and every scan); an invalid one is left as it is, so starts fail closed on it. Kit names
 * are permanent: there is no rename.
 */
export class KitIndex {
  /** `/kits`: where each kit's `skills/` tree is on the drive, under its name. */
  readonly dir = KITS;
  private readonly drive: DriveClient;
  private readonly skillsChanged: (() => Promise<void>) | undefined;
  private readonly db: Db;
  private readonly docs: ConfigDocuments;
  private readonly library: Pick<LibraryIndex, "resolveSkill">;
  private readonly readModel: Pick<ConfigReadModel, "agents">;
  private readonly policy: Pick<PolicyInputs, "sandboxedOf">;
  private readonly changes: (() => Pick<ConfigChanges, "kitSaved">) | undefined;
  private readonly actions: OrgActionsPort | undefined;
  /**
   * One parse-upsert (and one row delete) at a time per kit; every kit write holds it. NOT re-entrant: inside it call
   * `indexLocked` and delete the row with the db, never `scanOne` or `scan`, and never take a second kit's lock (read a
   * kit with `peekLayer`). Lock order: an agent config or profile lock may be held when a kit's lock is taken
   * (`validNames` in their writes); nothing is taken under a kit's lock.
   */
  private readonly locks = new KeyLock();

  constructor(d: {
    db: Db;
    /** The drive that holds each kit's `skills/` tree. */
    drive: DriveClient;
    /** Listed skills are validated through the Library (spec §6.6). */
    library: Pick<LibraryIndex, "resolveSkill">;
    /** Who carries a kit: every non-terminated agent's agent.yaml (spec §14). */
    readModel: Pick<ConfigReadModel, "agents">;
    /** A profile's runtime as a spawn would get it (the local-runtime rule over profile carriers). */
    policy: Pick<PolicyInputs, "sandboxedOf">;
    /**
     * A kit write restarts the agents it changes (plan Task 6), through `kitSaved`, which takes over the write's lock.
     * Lazy: `ConfigChanges` is built after the index. Absent in tests of the index alone.
     */
    changes?: () => Pick<ConfigChanges, "kitSaved">;
    /** Records a kit write once it is stored (spec §6.2). */
    actions?: OrgActionsPort;
    /** Runners spec §7.3: a kit with skills was created, imported or deleted; the skills' ACLs follow. */
    skillsChanged?: () => Promise<void>;
  }) {
    this.skillsChanged = d.skillsChanged;
    this.actions = d.actions;
    this.db = d.db;
    this.docs = new ConfigDocuments(d.db);
    this.changes = d.changes;
    this.library = d.library;
    this.readModel = d.readModel;
    this.policy = d.policy;
    this.drive = d.drive;
  }

  /** The kit is stored: a failure writing the skills' ACLs never fails it (the next sync writes them again). */
  private async skillsChangedSafely(): Promise<void> {
    await this.skillsChanged?.().catch(() => {});
  }

  /** Spec §6.2: a kit write, once it is stored (`OrgActions.emit` never throws). */
  private async emit(
    actor: Actor,
    verb: "kit_created" | "kit_updated" | "kit_deleted",
    name: string,
  ): Promise<void> {
    await this.actions?.emit(actor, { verb, subjectKind: "kit", subject: name });
  }

  private folder(name: string) {
    if (!NAME_PATTERN.test(name)) throw notFound(name);
    return kitFolder(name);
  }

  private tree(name: string): TreeView {
    return driveTree(this.drive, this.folder(name));
  }

  private owner(name: string): DocOwner {
    return { kind: "kit", id: name };
  }

  /** The kit's stored documents (empty for no kit). */
  private stored(name: string): Promise<StoredDocs> {
    return this.docs.read(this.owner(name));
  }

  /**
   * `kits/`, and `default` with its one-line description when it has no kit.yaml. Never overwrites: an invalid default
   * stays as it is (spec §5.1).
   */
  async ensureDefault(): Promise<void> {
    if ((await this.stored(DEFAULT_KIT)).has("kit.yaml")) return;
    // Without the kit's lock (callers may hold it, as `peekLayer` under `kitSaved` does): the null base makes the
    // write create-only, so a default written meanwhile stays.
    try {
      await this.save(
        DEFAULT_KIT,
        { "kit.yaml": stringify({ description: DEFAULT_KIT_DESCRIPTION }) },
        { "kit.yaml": null },
        await this.refs(),
      );
    } catch (e) {
      if (!(e instanceof ApiError && e.code === "config_stale")) throw e;
    }
  }

  /** Every kit: an owner of kit documents. */
  async names(): Promise<string[]> {
    return this.docs.owners("kit");
  }

  /** What a kit's references must name, read now. */
  async refs(): Promise<KitRefs> {
    const secrets = await this.db.select({ key: schema.secrets.key }).from(schema.secrets);
    return {
      secrets: new Set(secrets.map((s) => s.key)),
      library: this.library,
    };
  }

  /** The documents parsed and validated as the row records them; reads only. */
  private async parse(name: string, texts: KitTexts, refs: KitRefs) {
    const dir = this.folder(name);
    const read = await readKit(texts, this.tree(name));
    // The row is the index's: a missing secret key warns, so the kit stays valid and carriers fail closed at start.
    const v = await validateKit({ before: null, after: read, actor: null, refs, mode: "scan" });
    return { dir, read, v, valid: !!v.config && !v.issues.some((i) => i.severity === "error") };
  }

  private async upsert(
    exec: Db | DocsTx,
    p: Awaited<ReturnType<KitIndex["parse"]>>,
    name: string,
  ): Promise<KitRow> {
    const values = {
      name,
      config: p.v.config ?? null,
      issues: p.v.issues,
      valid: p.valid,
      updatedAt: new Date(),
    };
    const [row] = await exec
      .insert(schema.kits)
      .values(values)
      .onConflictDoUpdate({ target: schema.kits.name, set: values })
      .returning();
    if (!row) throw new Error("kit upsert returned no row");
    return row;
  }

  /**
   * Re-parses the stored documents and upserts the row (undefined, and no row, when there is no kit.yaml): the
   * references a kit names change apart from it. The caller holds the kit's lock.
   */
  private async indexLocked(name: string, refs: KitRefs) {
    const texts = textsOf(await this.stored(name));
    if (texts["kit.yaml"] === undefined) {
      await this.deleteRowLocked(name);
      return undefined;
    }
    const p = await this.parse(name, texts, refs);
    return {
      row: await this.upsert(this.db, p, name),
      doc: p.read.doc,
      bundledSkills: p.read.bundledSkills,
    };
  }

  /**
   * Parse on write: the documents (`null` deletes) and the row they parse to, in one transaction. `base` as
   * `ConfigDocuments.write`. The caller holds the kit's lock (but `ensureDefault`, whose write is create-only).
   */
  private async save(
    name: string,
    files: Record<string, string | null>,
    base: Record<string, string | null>,
    refs: KitRefs,
  ): Promise<{ row: KitRow; hashes: Record<string, string> }> {
    let row: KitRow | undefined;
    const hashes = await this.docs.write(this.owner(name), files, base, {
      prepare: (now) => this.parse(name, textsOf(now), refs),
      commit: async (tx, parsed) => {
        row = await this.upsert(tx, parsed, name);
      },
    });
    if (!row) throw new Error("kit save wrote no row");
    return { row, hashes };
  }

  /** `default` first ensured, then every kit re-judged from its documents; rows of kits that are gone are deleted. */
  async scan(): Promise<KitRow[]> {
    await this.ensureDefault();
    const names = await this.names();
    const refs = await this.refs();
    const rows: KitRow[] = [];
    for (const n of names) {
      const full = await this.locks.run(n, () => this.indexLocked(n, refs));
      if (full) rows.push(full.row);
    }
    await this.db
      .delete(schema.kits)
      .where(names.length ? notInArray(schema.kits.name, names) : undefined);
    return rows;
  }

  private async scanOneFull(name: string) {
    this.folder(name);
    if (name === DEFAULT_KIT) await this.ensureDefault();
    return this.locks.run(name, async () => this.indexLocked(name, await this.refs()));
  }

  async scanOne(name: string): Promise<KitRow | undefined> {
    return (await this.scanOneFull(name))?.row;
  }

  /**
   * Every non-terminated agent (archived included and marked) whose own agent.yaml lists the kit, spawned agents too
   * (their `kits:` is copied from the profile), and every profile whose indexed config lists it, sorted. For `default`:
   * every agent and every profile. The agents are those `viewer` may see: a display passes its own; the delete refusal reads every agent (`SYSTEM`).
   */
  async carriedBy(name: string, viewer: Viewer): Promise<KitCarriers> {
    return (await this.carriedByEach([name], viewer)).get(name) as KitCarriers;
  }

  /** `carriedBy` for each of `names`, from one read of the agents' configs and the profile rows (a kits list). */
  async carriedByEach(names: string[], viewer: Viewer): Promise<Map<string, KitCarriers>> {
    const [agents, rows] = await Promise.all([
      this.readModel.agents(viewer),
      this.db
        .select({ name: schema.profiles.name, config: schema.profiles.config })
        .from(schema.profiles),
    ]);
    const out = new Map<string, KitCarriers>();
    for (const name of names) {
      const all = name === DEFAULT_KIT;
      out.set(name, {
        agents: agents
          .filter((a) => all || (a.yaml?.kits ?? []).includes(name))
          .map((a) => ({
            id: a.id,
            handle: a.handle,
            archived: a.archived,
          }))
          .sort((x, y) => x.handle.localeCompare(y.handle)),
        profiles: rows
          .filter((r) => all || (r.config?.kits ?? []).includes(name))
          .map((r) => ({ name: r.name }))
          .sort((x, y) => x.name.localeCompare(y.name)),
      });
    }
    return out;
  }

  /**
   * Every indexed kit whose kit.yaml parsed, valid or not, sorted by name: a lock-free read of the `kits` rows for the
   * used-by and in-use checks (secrets, the Library), which may run while their own locks are held. A kit
   * listing a key or skill that went missing still lists it.
   */
  async indexed(): Promise<{ name: string; valid: boolean; config: KitYaml }[]> {
    const rows = await this.db
      .select({ name: schema.kits.name, valid: schema.kits.valid, config: schema.kits.config })
      .from(schema.kits);
    return rows
      .flatMap((r) => (r.config ? [{ name: r.name, valid: r.valid, config: r.config }] : []))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * The real folders under a valid kit's `skills/`, sorted (empty for an invalid or unknown kit, or one whose folder
   * now has a structural issue). Lock-free: the row, then the tree read with `readKitTree`, never re-indexed.
   */
  async bundledSkillsOf(name: string): Promise<string[]> {
    if (!NAME_PATTERN.test(name)) return [];
    const [row] = await this.db
      .select({ valid: schema.kits.valid })
      .from(schema.kits)
      .where(eq(schema.kits.name, name));
    if (!row?.valid) return [];
    const tree = await readKitTree(this.tree(name)).catch(() => undefined);
    if (!tree || tree.structure.length) return [];
    return [...tree.bundledSkills].sort();
  }

  /**
   * Or §18a item 3: whether an agent (archived included) or a profile on a runner that isn't sandboxed carries the kit.
   * Fails closed: an agent whose agent.yaml doesn't parse, or a profile with no indexed config, may carry any kit on any
   * runner, so it counts as such a carrier of every kit (as every agent does for `default`). `carriedBy` (the in-use list) still
   * lists only real carriers.
   */
  async carriedLocally(name: string): Promise<boolean> {
    const all = name === DEFAULT_KIT;
    const agents = await this.readModel.agents(SYSTEM); // whether any agent carries it: every agent
    if (
      agents.some((a) =>
        a.yaml
          ? (all || a.yaml.kits.includes(name)) &&
            touchesUnsandboxed({ agentSandboxed: this.policy.sandboxedOf(a.yaml.runner) })
          : true,
      )
    )
      return true;
    const rows = await this.db.select({ config: schema.profiles.config }).from(schema.profiles);
    return rows.some((r) =>
      r.config
        ? (all || r.config.kits.includes(name)) &&
          touchesUnsandboxed({ profileSandboxed: this.policy.sandboxedOf(r.config.runner) })
        : true,
    );
  }

  /** Of `names`, the kits an agent or profile outside a sandbox carries: what an agent actor may not add to a `kits:` list. */
  async locallyCarried(names: string[]): Promise<Set<string>> {
    const out = new Set<string>();
    for (const n of new Set(names)) if (await this.carriedLocally(n)) out.add(n);
    return out;
  }

  /**
   * The kits a `kits:` entry may name at a write (spec §10.2): every kit, freshly re-judged, that is valid.
   * Takes each kit's lock in turn: never call it while holding one.
   */
  async validNames(): Promise<Set<string>> {
    const out = new Set<string>();
    for (const n of await this.names()) {
      if ((await this.scanOneFull(n))?.row.valid) out.add(n);
    }
    return out;
  }

  /**
   * The valid kits as last indexed: a lock-free read of the `kits` rows for read paths, which never re-index. A write
   * checks its references with `validNames` instead, freshly re-judged (spec §10.2 step 3).
   */
  async indexedValidNames(): Promise<Set<string>> {
    const rows = await this.db
      .select({ name: schema.kits.name })
      .from(schema.kits)
      .where(eq(schema.kits.valid, true));
    return new Set(rows.map((r) => r.name));
  }

  private async refuseLocal(name: string, actor: Actor) {
    if (!actsAsHuman(actor) && (await this.carriedLocally(name)))
      throw new OrgRefusedError(KIT_LOCAL_REFUSAL);
  }

  /** The editor's view: documents with hashes, issues, the parsed kit.yaml, bundled skills and carriers. */
  async detail(name: string, viewer: Viewer): Promise<KitDetail> {
    const full = await this.scanOneFull(name);
    if (!full) throw notFound(name);
    const { row } = full;
    const docs = await this.stored(name);
    const c = await this.carriedBy(name, viewer);
    return {
      name,
      displayName: row.config?.display_name ?? name,
      description: row.config?.description ?? "",
      valid: row.valid,
      files: KIT_FILES.map((file) => {
        const d = docs.get(file);
        return { file, content: d?.content ?? null, hash: d?.hash ?? null };
      }),
      issues: row.issues,
      config: row.config,
      bundledSkills: full.bundledSkills,
      carriers: {
        agents: c.agents.map(({ handle, archived }) => ({ handle, archived })),
        profiles: c.profiles.map((p) => p.name),
      },
      carriedBy: { agents: c.agents.length, profiles: c.profiles.length },
    };
  }

  /** For a start: the validated kit, its folder of trees, parsed kit.yaml and mcp.json, and bundled skills. */
  async loadValid(name: string): Promise<{
    dir: string;
    config: KitYaml;
    doc: KitDoc;
    bundledSkills: string[];
  }> {
    const full = NAME_PATTERN.test(name) ? await this.scanOneFull(name) : undefined;
    if (!full) throw new ApiError(409, "kit_missing", `Kit ${name} no longer exists.`);
    const { row, doc, bundledSkills } = full;
    if (!row.valid || !row.config)
      throw new ApiError(409, "kit_invalid", `Kit ${name} has errors. Fix it in Kits.`, {
        issues: row.issues,
      });
    return { dir: this.folder(name), config: row.config, doc, bundledSkills };
  }

  /**
   * The kit as a capability layer (Task 2's shape). Listed skills are Library skills; a bundled skill's `dir` is its
   * drive folder `/kits/<name>/skills/<skill>`, each re-checked to be a real folder there (a link placed since the scan
   * refuses the kit).
   */
  async layerOf(name: string): Promise<Layer> {
    return this.layerFrom(name, await this.loadValid(name));
  }

  /**
   * `layerOf` without the kit's lock and without writing its row (the same 409s): what `ConfigChanges.kitSaved`
   * resolves carriers with while it holds a kit's lock. A missing `default` is re-created first, as `layerOf` does.
   */
  async peekLayer(name: string): Promise<Layer> {
    const missing = () => new ApiError(409, "kit_missing", `Kit ${name} no longer exists.`);
    if (!NAME_PATTERN.test(name)) throw missing();
    if (name === DEFAULT_KIT) await this.ensureDefault();
    const texts = textsOf(await this.stored(name));
    if (texts["kit.yaml"] === undefined) throw missing();
    const { read, v, valid } = await this.parse(name, texts, await this.refs());
    if (!valid || !v.config)
      throw new ApiError(409, "kit_invalid", `Kit ${name} has errors. Fix it in Kits.`);
    return this.layerFrom(name, {
      config: v.config,
      doc: read.doc,
      bundledSkills: read.bundledSkills,
    });
  }

  /**
   * The kit's parsed documents as they are stored, valid or not, without its lock (undefined for no kit): what
   * `ConfigChanges.kitSaved` compares when a carrier doesn't resolve on one side of a write.
   */
  async peekDoc(name: string): Promise<KitDoc | undefined> {
    if (!NAME_PATTERN.test(name)) return undefined;
    const texts = textsOf(await this.stored(name));
    if (texts["kit.yaml"] === undefined) return undefined;
    return (await readKit(texts, this.tree(name)).catch(() => undefined))?.doc;
  }

  /** Runs `fn` under the kit's lock (not re-entrant: `fn` must take no kit's lock; read kits with `peekLayer`). */
  withLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
    return this.locks.run(name, fn);
  }

  private async layerFrom(
    name: string,
    { config, doc, bundledSkills }: { config: KitYaml; doc: KitDoc; bundledSkills: string[] },
  ): Promise<Layer> {
    const skills: Layer["skills"] = (config.skills ?? []).map((s) => ({
      name: s,
      kind: "library",
    }));
    if (bundledSkills.length) {
      for (const s of bundledSkills) {
        const at = kitSkillFolder(name, s);
        const st = await this.drive.stat(at);
        if (st?.kind !== "dir")
          throw new ApiError(409, "kit_invalid", `Kit ${name} has errors. Fix it in Kits.`);
        skills.push({ name: s, kind: "bundled", dir: at });
      }
    }
    return {
      source: name === DEFAULT_KIT ? { kind: "default" } : { kind: "kit", name },
      env: config.env ?? {},
      secrets: config.secrets ?? {},
      git: config.git ?? {},
      mcpServers: doc.mcp.mcpServers,
      skills,
    };
  }

  /**
   * Validate-first (spec §10.2), for every actor, under the kit's lock. A hash miss is a 409. An agent actor is refused
   * outright for a kit an agent or profile on a Host runner carries. The kit is validated as it is and as it would be
   * written; the errors the write causes (absent before) refuse it, so a fix that leaves an older issue in place still
   * saves. Then the documents and the row (`save`). The carriers it changes
   * restart when idle (`ConfigChanges.kitSaved`, which holds the kit's lock around the write).
   */
  async writeFile(
    name: string,
    file: KitFile,
    content: string,
    baseHash: string | null,
    actor: Actor,
  ): Promise<{ hash: string; issues: ProfileIssue[] }> {
    if (!(KIT_FILES as readonly string[]).includes(file)) throw notFound(name);
    const { hashes, issues } = await this.write(
      name,
      { [file]: { content, baseHash } },
      actor,
      (currentHash) => new ApiError(409, "changed_on_disk", CONFIG_STALE, { currentHash }),
    );
    return { hash: hashes[file] as string, issues };
  }

  /**
   * `PUT /api/kits/:name/files`: several files at once, all or none, like an agent's configure. Every base hash is
   * checked first (any miss is the stale copy, 409 `config_stale`, and nothing is written), then the kit as it would be
   * is validated as a whole (`writeFile`'s rule), and only then are the files written.
   */
  async writeFiles(
    name: string,
    files: Partial<Record<KitFile, { content: string; baseHash: string | null }>>,
    actor: Actor,
  ): Promise<{ issues: ProfileIssue[] }> {
    const { issues } = await this.write(
      name,
      files,
      actor,
      () => new ApiError(409, "config_stale", CONFIG_STALE),
    );
    return { issues };
  }

  private async write(
    name: string,
    files: Partial<Record<KitFile, { content: string; baseHash: string | null }>>,
    actor: Actor,
    stale: (currentHash: string | null) => ApiError,
  ): Promise<{ hashes: Partial<Record<KitFile, string>>; issues: ProfileIssue[] }> {
    this.folder(name);
    const entries = (
      Object.entries(files) as [KitFile, { content: string; baseHash: string | null }][]
    ).filter(([f]) => (KIT_FILES as readonly string[]).includes(f));
    const run = () => this.writeLocked(name, entries, actor, stale);
    const changes = this.changes?.();
    // `kitSaved` records the write itself (its rows name what the write granted to or revoked from the carriers).
    if (changes) return changes.kitSaved(name, actor, run);
    const done = await this.locks.run(name, run);
    await this.emit(actor, "kit_updated", name);
    return done;
  }

  /** `write`'s body; the caller holds the kit's lock. */
  private async writeLocked(
    name: string,
    entries: [KitFile, { content: string; baseHash: string | null }][],
    actor: Actor,
    stale: (currentHash: string | null) => ApiError,
  ): Promise<{ hashes: Partial<Record<KitFile, string>>; issues: ProfileIssue[] }> {
    const docs = await this.stored(name);
    if (!docs.has("kit.yaml")) throw notFound(name);
    for (const [file, { baseHash }] of entries) {
      const currentHash = docs.get(file)?.hash ?? null;
      if (currentHash !== baseHash) throw stale(currentHash);
    }
    await this.refuseLocal(name, actor);
    const texts = textsOf(docs);
    const next: KitTexts = Object.fromEntries(entries.map(([f, c]) => [f, c.content]));
    await this.refuseCaused(name, actor, texts, { ...texts, ...next });
    const refs = await this.refs();
    const saved = await this.save(
      name,
      next,
      Object.fromEntries(entries.map(([f, c]) => [f, c.baseHash])),
      refs,
    );
    return { hashes: saved.hashes as Partial<Record<KitFile, string>>, issues: saved.row.issues };
  }

  /** Throws the errors a change causes: the kit validated as `was` and as `now`, both in write mode. Reads only. */
  private async refuseCaused(name: string, actor: Actor, was: KitTexts, now: KitTexts) {
    const refs = await this.refs();
    const tree = this.tree(name);
    const before = await readKit(was, tree);
    const after = await readKit(now, tree);
    const doc = before.parseIssues.length ? null : before.doc;
    const base = { refs, mode: "write" as const };
    const had = new Set(
      (await validateKit({ ...base, before: doc, after: before, actor })).issues.map(issueKey),
    );
    const caused = (await validateKit({ ...base, before: doc, after, actor })).issues.filter(
      (i) => i.severity === "error" && !had.has(issueKey(i)),
    );
    if (caused.length) throw invalidConfig(dedupe(caused));
  }

  /** Whether a new kit can't take `name`: it has documents, or a folder of trees is left at it. */
  private async taken(name: string): Promise<boolean> {
    if ((await this.stored(name)).size > 0) return true;
    return !!(await this.drive.stat(this.folder(name)));
  }

  /**
   * A new kit: kit.yaml with the display name and description given, or a copy of `from` (kit.yaml with the new
   * identity, mcp.json, and `skills/` on disk, every entry `lstat`ed: a link refuses the copy). `new` is a 400,
   * `default` or a taken name a 409. The tree is built in a hidden staging folder and the kit validated with it (an
   * error is a 400 and nothing is written), then the folder is renamed into place and the documents written. An agent
   * can't create a kit an agent or profile on a Host runner already names. It restarts nobody (no `kitSaved`): a valid
   * config can't name a kit that doesn't exist yet, so no running agent carries it, and `default` can't be created.
   */
  async create(
    b: { name: string; displayName?: string; description?: string; from?: string },
    actor: Actor,
  ): Promise<{ issues: ProfileIssue[] }> {
    if (!NAME_PATTERN.test(b.name)) throw new FieldError("name", MSG.nameChars);
    if (b.name === DEFAULT_KIT) throw exists();
    if (isReservedKitName(b.name)) throw new FieldError("name", MSG.nameReserved);
    let description: string | undefined;
    if (b.description !== undefined) {
      const d = kitDescriptionSchema.safeParse(b.description);
      if (!d.success)
        throw new FieldError("description", d.error.issues[0]?.message ?? "Invalid value");
      description = d.data || undefined;
    }
    const dir = this.folder(b.name);
    let srcFiles: TreeFile[] = [];
    let srcTexts: KitTexts = {};
    const srcDir = b.from !== undefined ? this.folder(b.from) : "";
    if (b.from !== undefined) {
      if (b.from === b.name) throw exists();
      const src = await this.scanOneFull(b.from);
      if (!src) throw notFound(b.from);
      srcFiles = await planSkillFiles(this.drive, srcDir, (rel) => linkInCopy(rel));
      if (!src.row.valid)
        throw new ApiError(409, "kit_invalid", `Kit ${b.from} has errors; fix it first.`, {
          issues: src.row.issues,
        });
      srcTexts = textsOf(await this.stored(b.from));
    }
    await this.refuseLocal(b.name, actor);
    const texts: KitTexts = {
      ...srcTexts,
      "kit.yaml":
        srcTexts["kit.yaml"] !== undefined
          ? copyIdentityToYaml(srcTexts["kit.yaml"], b.displayName, description)
          : stringify(
              {
                ...(b.displayName !== undefined ? { display_name: b.displayName } : {}),
                ...(description !== undefined ? { description } : {}),
              },
              { lineWidth: 0 },
            ),
    };

    const done = await this.locks.run(b.name, async () => {
      if (await this.taken(b.name)) throw exists();
      // Only what this copy wrote is removed on a failure: the folder may hold other content by then.
      const written: string[] = [];
      let lostRace = false;
      try {
        const refs = await this.refs();
        // Validated as the copy would be (the files of the source's tree), before anything is written.
        const v = await validateKit({
          before: null,
          after: await readKit(texts, plannedTree(srcFiles.map((f) => f.rel))),
          actor,
          refs,
          mode: "write",
        });
        const errors = v.issues.filter((i) => i.severity === "error");
        if (errors.length) throw invalidConfig(dedupe(errors));
        for (const { rel, executable } of srcFiles) {
          await this.drive.copy(`${srcDir}/${rel}`, `${dir}/${rel}`, {
            ifNoneMatch: "*",
            executable,
          });
          written.push(rel);
        }
        try {
          const saved = await this.save(
            b.name,
            texts,
            Object.fromEntries(KIT_FILES.map((f) => [f, null])),
            refs,
          );
          return { issues: saved.row.issues };
        } catch (e) {
          // A name taken meanwhile (by another server process) is the 409 on `name`; the folder is that
          // process's now, so nothing is removed.
          if (e instanceof ApiError && e.code === "config_stale") {
            lostRace = true;
            throw exists();
          }
          throw e;
        }
      } catch (e) {
        if (!lostRace) await removeWritten(this.drive, dir, written);
        // A file there already (`If-None-Match: *`) is a folder made meanwhile elsewhere: the same 409.
        if ((e as { code?: unknown }).code === "stale") throw exists();
        throw e;
      }
    });
    await this.emit(actor, "kit_created", b.name);
    await this.skillsChangedSafely();
    return done;
  }

  /** A kit's stored documents by name, for an export; 404 for no kit. */
  async exportDocuments(name: string): Promise<Record<string, string>> {
    this.folder(name);
    const docs = await this.stored(name);
    if (!docs.has("kit.yaml")) throw notFound(name);
    return Object.fromEntries([...docs].map(([f, d]) => [f, d.content]));
  }

  /** A kit's own skills for an export: its `skills/` tree by path below the kit's folder, held to the import's limits. */
  async exportTree(name: string): Promise<Map<string, Buffer>> {
    return readExportTree("kit", this.drive, this.folder(name), (p) => p.startsWith("skills/"));
  }

  /**
   * What an import's documents name that this server lacks: secrets (by key) and Library skills, the kit's own bundled
   * skills (in `files`) not counted.
   */
  async missingReferences(
    documents: Record<string, string>,
    files: Map<string, Uint8Array>,
  ): Promise<References> {
    const want = referencesOf("kit", documents, bundledOf(files.keys()));
    const refs = await this.refs();
    const skills: string[] = [];
    for (const n of want.skills) if (!(await refs.library.resolveSkill(n)).ok) skills.push(n);
    return {
      secrets: want.secrets.filter((k) => !refs.secrets.has(k)),
      kits: [],
      skills,
      credentials: [],
    };
  }

  /**
   * An import: a new kit from an export's documents and its own skills (`files`, by path below the kit's folder),
   * written like a create (parse on write). `default`, a reserved
   * name or a taken one is a 409 or 400 as in create; a document that isn't a kit file or one with errors is refused
   * and nothing is written.
   */
  async importDocuments(
    name: string,
    documents: Record<string, string>,
    actor: Actor,
    files: Map<string, Uint8Array> = new Map(),
  ): Promise<{ issues: ProfileIssue[] }> {
    if (!NAME_PATTERN.test(name)) throw new FieldError("name", MSG.nameChars);
    if (name === DEFAULT_KIT) throw importExists(name);
    checkTree("kit", files);
    if (isReservedKitName(name)) throw new FieldError("name", MSG.nameReserved);
    const known = KIT_FILES as readonly string[];
    const stray = Object.keys(documents).find((f) => !known.includes(f));
    if (stray !== undefined) throw new ApiError(422, "bad_export", EXPORT_MSG.unknownEntry(stray));
    await this.refuseLocal(name, actor);
    const texts = textsOf(new Map(Object.entries(documents)));
    const done = await this.locks.run(name, async () => {
      if (await this.taken(name)) throw importExists(name);
      const refs = await this.refs();
      const v = await validateKit({
        before: null,
        after: await readKit(texts, plannedTree([...files.keys()])),
        actor,
        refs,
        mode: "write",
      });
      const errors = v.issues.filter((i) => i.severity === "error");
      if (errors.length) throw invalidConfig(dedupe(errors));
      // Only what this import wrote is removed on a failure: a kit of that name made meanwhile elsewhere stays.
      const written: string[] = [];
      try {
        await writeNewTree(this.drive, this.folder(name), files, written);
        return {
          issues: (
            await this.save(name, texts, Object.fromEntries(KIT_FILES.map((f) => [f, null])), refs)
          ).row.issues,
        };
      } catch (e) {
        await removeWritten(this.drive, this.folder(name), written);
        // `config_stale` here means the name appeared, or its documents changed, under the import (another process,
        // between the read and the write); it passes through as the stale-config error.
        if ((e as { code?: unknown }).code === "stale") throw importExists(name);
        throw e;
      }
    });
    await this.emit(actor, "kit_created", name);
    await this.skillsChangedSafely();
    return done;
  }

  /**
   * `default` is a 400. Under the kit's lock: a kit any non-terminated agent (archived included) or profile carries is a
   * 409 `kit_in_use` listing them, and nothing is deleted (spec §14). Otherwise the documents and the row go in one
   * transaction, then the folder of trees (a link is unlinked, never followed). It restarts nobody (no `kitSaved`): only a kit nobody carries is deleted.
   */
  async remove(name: string, actor: Actor): Promise<void> {
    const dir = this.folder(name);
    if (name === DEFAULT_KIT) throw new ApiError(400, "kit_default", KIT_MSG.defaultUndeletable);
    const done = await this.locks.run(name, async () => {
      await this.refuseLocal(name, actor);
      // Every carrier refuses, so the delete can't break an agent the caller can't see; such a carrier is named by
      // its owner's label, never its handle (vis §8).
      const c = await this.carriedBy(name, SYSTEM);
      if (c.agents.length || c.profiles.length) {
        const hidden = await hiddenOwnerLabels(
          this.db,
          await viewerOfActor(this.db, actor),
          c.agents.map((a) => a.id),
        );
        const chiefsOfStaff = labelsOf(hidden);
        throw new ApiError(
          409,
          "kit_in_use",
          `${kitInUseMessage(name)}${chiefsOfStaff.length ? ` Carried by: ${chiefsOfStaff.join(", ")}.` : ""}`,
          {
            agents: c.agents
              .filter((a) => !hidden.has(a.id))
              .map(({ handle, archived }) => ({ handle, archived })),
            profiles: c.profiles.map((p) => p.name),
            ...(chiefsOfStaff.length ? { chiefsOfStaff } : {}),
          },
        );
      }
      if (!(await this.stored(name)).has("kit.yaml")) {
        await this.deleteRowLocked(name);
        throw notFound(name);
      }
      await this.docs.removeOwner(this.owner(name), async (tx) => {
        await tx.delete(schema.kits).where(eq(schema.kits.name, name));
      });
      await this.drive.removeFolder(dir);
    });
    await this.emit(actor, "kit_deleted", name);
    await this.skillsChangedSafely();
    return done;
  }

  /** The row delete itself: the caller holds the kit's lock, so an index in flight can't upsert it back. */
  private async deleteRowLocked(name: string) {
    await this.db.delete(schema.kits).where(eq(schema.kits.name, name));
  }
}

/** The kit_in_use refusal's first sentence (the agent tool adds its own "Carried by:" list). */
export const kitInUseMessage = (name: string) =>
  `Kit ${name} is in use. Remove it from the agents and profiles that carry it first.`;

/** One issue per `issueKey`. */
function dedupe(issues: ProfileIssue[]): ProfileIssue[] {
  const seen = new Set<string>();
  return issues.filter((i) => {
    const k = issueKey(i);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}
