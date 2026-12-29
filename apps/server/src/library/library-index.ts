/**
 * The Library's skills, discovered live on every call (spec §5.2, §5.3): host, registered sources,
 * profiles' and kits' bundled skill folders, and names that resolve nowhere. No cache, no watcher.
 */
import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { type Db, type SkillSourceRow, schema } from "@brownie/db";
import { HOST_SKILL_PATTERN, type skillDetailSchema, type skillGroupSchema } from "@brownie/shared";
import { asc, isNull } from "drizzle-orm";
import type { z } from "zod";
import type { ConfigReadModel } from "../agents/config-read-model.ts";
import { hostSkillsDirOf } from "../config.ts";
import type { DriveClient } from "../drive/client.ts";
import { kitSkillFolder, LIBRARY, profileFolder } from "../drive/layout.ts";
import { ApiError } from "../errors.ts";
import { hiddenOwnerLabelsByRef, labelsOf } from "../principals/hidden-agents.ts";
import { SYSTEM, type Viewer } from "../principals/viewer.ts";
import {
  folderSignature,
  HOST_SOURCE,
  mirrorFolder,
  readInstall,
  sourceFolder,
} from "./drive-sync.ts";
import { readSkillMdText, type SkillWalk, walkSkill } from "./skill-files.ts";
import { frontmatterRows, readDriveSkillMd, readSkillMd } from "./skill-md.ts";

export type SkillGroup = z.infer<typeof skillGroupSchema>;
export type SkillDetail = z.infer<typeof skillDetailSchema>;
type SkillRow = SkillGroup["skills"][number];

export type ResolveFail = "not_added" | "missing" | "unusable";
export type Resolved =
  | { ok: true; name: string; dir: string; ref: string }
  | { ok: false; reason: ResolveFail; detail?: string };

/** What a skill that doesn't resolve is called in a start or validation error (spec §6.6). */
export function skillProblem(name: string, fail: Extract<Resolved, { ok: false }>): string {
  if (fail.reason === "not_added") return `Skill ${name} hasn't been added in Skills.`;
  if (fail.reason === "missing") return `Skill ${name} is missing from its folder.`;
  return `Skill ${name} is unusable: ${fail.detail ?? "it can't be used"}.`;
}

/**
 * What the Library reads from the profile side. `ProfileIndex` validates through the Library, so this
 * is a lazy port wired in app.ts once both exist.
 */
export interface ProfilesPort {
  /** Every profile's name. */
  names(): Promise<string[]>;
  /** The real folder names under a valid profile's `skills/` (empty for an invalid profile). */
  bundledSkillsOf(name: string): Promise<string[]>;
  /**
   * Every indexed profile's config, valid or not, by name (one read; a profile.yaml that doesn't parse has none): a
   * profile listing a skill that went missing still lists it.
   */
  indexedConfigs(): Promise<Map<string, { skills: string[] }>>;
}

/**
 * What the Library reads from the kit side: lock-free reads of the kit index (`KitIndex` validates through the Library,
 * so this is a lazy port too; no kit lock is taken from here).
 */
export interface KitsPort {
  /** Every indexed kit whose kit.yaml parsed, valid or not, sorted: a kit listing a missing skill still lists it. */
  indexed(): Promise<{ name: string; config: { skills?: string[] } }[]>;
  /** The real folder names under a valid kit's `skills/` (empty for an invalid kit). */
  bundledSkillsOf(name: string): Promise<string[]>;
}

const noKits: KitsPort = { indexed: async () => [], bundledSkillsOf: async () => [] };

/** `agents` maps each handle to its ref. */
type Usage = { kits: Set<string>; profiles: Set<string>; agents: Map<string, string> };
type UsedBy = { kits: string[]; profiles: string[]; agents: string[] };

/** An agent and the skills its agent.yaml lists: its whole skill list (spec §6.1). */
export interface AgentUse {
  ref: string;
  handle: string;
  skills: string[];
}

/** The database and config-file reads, behind a seam so the rules run without Postgres. */
export interface LibraryStore {
  /** Live (not soft-deleted) skill sources, oldest first. */
  sources(): Promise<SkillSourceRow[]>;
  /** Non-archived, non-terminated agents whose agent.yaml parses, those `viewer` may see. */
  agents(viewer: Viewer): Promise<AgentUse[]>;
}

export function dbStore(
  db: Pick<Db, "select">,
  readModel: Pick<ConfigReadModel, "agents">,
): LibraryStore {
  return {
    sources: () =>
      db
        .select()
        .from(schema.skillSources)
        .where(isNull(schema.skillSources.deletedAt))
        .orderBy(asc(schema.skillSources.addedAt)),
    agents: async (viewer) =>
      (await readModel.agents(viewer)).flatMap((a) =>
        !a.archived && a.yaml ? [{ ref: a.ref, handle: a.handle, skills: a.yaml.skills }] : [],
      ),
  };
}

/** What one skill folder is, before it is placed in a group. */
export type Found = {
  state: "ok" | "missing" | "unusable";
  detail?: string;
  /** A GitHub cache with no code yet; the row says so for the page's Fetch again. */
  fetchAgain?: true;
  dir: string;
  description: string;
};

/** `inspect` for a skill folder on the drive. */
export async function inspectDrive(
  drive: DriveClient,
  dir: string,
  missing = "Missing",
): Promise<Found> {
  const md = await readDriveSkillMd(drive, dir);
  if (!md) return { state: "missing", detail: missing, dir, description: "" };
  return { state: "ok", dir, description: md.description ?? "" };
}

/** The rule every live skill folder meets: SKILL.md present. The folder's name is the skill's name; a frontmatter `name` is not checked. */
export async function inspect(_name: string, dir: string, missing = "Missing"): Promise<Found> {
  const md = await readSkillMd(dir);
  if (!md) return { state: "missing", detail: missing, dir, description: "" };
  const description = md.description ?? "";
  return { state: "ok", dir, description };
}

const NO_USERS = { kits: 0, profiles: 0, agents: 0 };

/** A skill's row in the listing: its state (hidden over the found one), the why, and how many list it. */
function skillRow(name: string, f: Found, usedBy: SkillRow["usedBy"], hidden?: string): SkillRow {
  return {
    name,
    description: f.description,
    state: hidden ? "hidden" : f.state,
    ...(hidden ? { stateDetail: hidden } : f.detail ? { stateDetail: f.detail } : {}),
    ...(!hidden && f.fetchAgain ? { fetchAgain: true } : {}),
    usedBy,
  };
}

/** `f()` once, on first use. */
const once = <T>(f: () => Promise<T>) => {
  let p: Promise<T> | undefined;
  return () => {
    p ??= f();
    return p;
  };
};

const sourceLabel = (s: SkillSourceRow) => (s.kind === "github" ? (s.repo ?? "") : (s.path ?? ""));

const WALK_TTL_MS = 3000;

export class LibraryIndex {
  private readonly walks = new Map<string, { at: number; walk: Promise<SkillWalk> }>();
  private readonly store: LibraryStore;
  private readonly hostSkillsDir: string;
  /** The drive the skills are read from: every `dir` this class returns is a folder on it. */
  readonly drive: DriveClient;
  /** What was last mirrored to the drive from the server's disk, by drive folder (a fingerprint of the local files). */
  private readonly mirrored: Map<string, string>;
  private readonly profiles: () => ProfilesPort;
  private readonly kits: () => KitsPort;
  private readonly checkingSince: (id: string) => string | undefined;
  private readonly db: Db;
  private readonly d: ConstructorParameters<typeof LibraryIndex>[0];

  constructor(d: {
    db: Db;
    /** Where the agents' skills are read from: their agent.yaml. */
    readModel: Pick<ConfigReadModel, "agents">;
    /** Test seam: the database reads; `dbStore(db, readModel)` when absent. */
    store?: LibraryStore;
    hostClaudeDir: string;
    drive: DriveClient;
    profiles: () => ProfilesPort;
    /** The kits that list or bundle skills; none when absent (tests of the Library alone). */
    kits?: () => KitsPort;
    /** When a check was queued for a source, while one is queued or running (the sources service's). */
    checkingSince?: (id: string) => string | undefined;
    /** Another instance's `mirrored`, so the two don't copy the same files twice (`through`). */
    mirrored?: Map<string, string>;
  }) {
    this.d = d;
    this.mirrored = d.mirrored ?? new Map();
    this.db = d.db;
    this.store = d.store ?? dbStore(d.db, d.readModel);
    this.hostSkillsDir = hostSkillsDirOf(d);
    this.drive = d.drive;
    this.profiles = d.profiles;
    this.kits = d.kits ?? (() => noKits);
    this.checkingSince = d.checkingSince ?? (() => undefined);
  }

  /** The same Library, its drive calls made through `drive`. */
  through(drive: DriveClient): LibraryIndex {
    return new LibraryIndex({ ...this.d, drive, mirrored: this.mirrored });
  }

  /** Where profile `profile` bundles skill `name` on the drive. */
  private bundledDir(profile: string, name: string): string {
    return `${profileFolder(profile)}/skills/${name}`;
  }

  /** Where kit `kit` bundles skill `name` on the drive. */
  private kitBundledDir(kit: string, name: string): string {
    return kitSkillFolder(kit, name);
  }

  /**
   * Mirrors a local skill folder to `folder` on the drive, unless it is unchanged since the last time. A file too large
   * for the drive refuses the skill before anything is written: the refusal comes back as the skill's unusable state.
   */
  private async mirror(local: string, folder: string): Promise<Found | undefined> {
    const sig = await folderSignature(local);
    if (this.mirrored.get(folder) === sig && (await this.drive.stat(`${folder}/SKILL.md`))) return;
    try {
      await mirrorFolder(this.drive, local, folder);
    } catch (e) {
      if (e instanceof ApiError && e.code === "file_too_large") {
        return { state: "unusable", detail: e.message, dir: folder, description: "" };
      }
      throw e;
    }
    this.mirrored.set(folder, sig);
  }

  /** The host skills: directories (links followed) with a SKILL.md and a valid name, sorted. */
  private async hostNames(): Promise<string[]> {
    const out: string[] = [];
    for (const n of (await readdir(this.hostSkillsDir).catch(() => [] as string[])).sort()) {
      if (!HOST_SKILL_PATTERN.test(n)) continue;
      if (await readSkillMd(path.join(this.hostSkillsDir, n))) out.push(n);
    }
    return out;
  }

  private async host(name: string): Promise<Found> {
    const local = await realpath(path.join(this.hostSkillsDir, name)).catch(() => undefined);
    if (!local) return { state: "missing", detail: "Missing", dir: "", description: "" };
    const folder = `${sourceFolder(HOST_SOURCE)}/${name}`;
    return (await this.mirror(local, folder)) ?? inspectDrive(this.drive, folder);
  }

  /** One picked skill of a registered source, with its ref. */
  private async registered(s: SkillSourceRow, name: string): Promise<Found & { ref: string }> {
    if (s.kind === "folder") {
      const root = s.path ?? "";
      const oneSkill = (await readSkillMd(root)) !== null;
      const dir = oneSkill ? root : path.join(root, name);
      // Edits inside a picked skill are picked up at each read (the folder is mirrored to the drive then), but the
      // pick itself must still be a real folder.
      const st = await lstat(dir).catch(() => undefined);
      if (!st) return { state: "missing", detail: "Missing", dir, description: "", ref: "folder" };
      if (st.isSymbolicLink()) {
        return { state: "unusable", detail: "It's a link", dir, description: "", ref: "folder" };
      }
      const folder = `${sourceFolder(s.id)}/${name}`;
      const refused = await this.mirror(dir, folder);
      return { ...(refused ?? (await inspectDrive(this.drive, folder))), ref: "folder" };
    }
    const sha = s.commit ?? "";
    const folder = `${sourceFolder(s.id)}/${name}`;
    const ref = `github:${sha}`;
    if ((await readInstall(this.drive, s.id))?.commit !== sha) {
      return {
        state: "missing",
        detail: "Fetch again",
        fetchAgain: true,
        dir: folder,
        description: "",
        ref,
      };
    }
    return { ...(await inspectDrive(this.drive, folder, "Fetch again")), ref };
  }

  async resolveSkill(name: string): Promise<Resolved> {
    for (const s of await this.store.sources()) {
      if (s.state !== "ready" || !s.skills.includes(name)) continue;
      const f = await this.registered(s, name);
      if (f.state !== "ok") return { ok: false, reason: f.state, detail: f.detail };
      return { ok: true, name, dir: f.dir, ref: f.ref };
    }
    if (
      !(HOST_SKILL_PATTERN.test(name) && (await readSkillMd(path.join(this.hostSkillsDir, name))))
    ) {
      return { ok: false, reason: "not_added" };
    }
    const f = await this.host(name);
    if (f.state !== "ok") return { ok: false, reason: f.state, detail: f.detail };
    return { ok: true, name, dir: f.dir, ref: "host" };
  }

  /**
   * Where a Brownie link to a Library skill can point (spec §6.4): the Library's folder on the drive. The
   * drop-unlisted pass of the link sync removes only links that point at or under one of these.
   */
  async linkPrefixes(): Promise<string[]> {
    return [LIBRARY];
  }

  /**
   * Who lists each name: kit names by their kit.yaml's skills, profile names by their profile.yaml's, and agent
   * handles by their agent.yaml's.
   */
  private async usage(viewer: Viewer): Promise<Map<string, Usage>> {
    const port = this.profiles();
    const out = new Map<string, Usage>();
    const of = (n: string) => {
      const have = out.get(n);
      if (have) return have;
      const fresh: Usage = { kits: new Set(), profiles: new Set(), agents: new Map() };
      out.set(n, fresh);
      return fresh;
    };
    for (const k of await this.kits().indexed())
      for (const n of k.config.skills ?? []) of(n).kits.add(k.name);
    const configs = await port.indexedConfigs();
    for (const p of await port.names()) {
      for (const n of configs.get(p)?.skills ?? []) of(n).profiles.add(p);
    }
    for (const a of await this.store.agents(viewer))
      for (const n of a.skills) of(n).agents.set(a.handle, a.ref);
    return out;
  }

  async usedBy(name: string, viewer: Viewer): Promise<UsedBy> {
    return this.usedByAny([name], viewer);
  }

  /** Who lists any of `names` (one usage pass): sorted kit and profile names and agent handles, each once. */
  async usedByAny(names: string[], viewer: Viewer): Promise<UsedBy> {
    const u = await this.usedByAnyRefs(names, viewer);
    return { kits: u.kits, profiles: u.profiles, agents: u.agents };
  }

  /** `usedByAny` with each agent handle's ref. */
  private async usedByAnyRefs(
    names: string[],
    viewer: Viewer,
  ): Promise<UsedBy & { refs: Map<string, string> }> {
    const usage = await this.usage(viewer);
    const out = { kits: new Set<string>(), profiles: new Set<string>() };
    const refs = new Map<string, string>();
    for (const n of names) {
      const u = usage.get(n);
      for (const k of u?.kits ?? []) out.kits.add(k);
      for (const p of u?.profiles ?? []) out.profiles.add(p);
      for (const [handle, ref] of u?.agents ?? []) refs.set(handle, ref);
    }
    return {
      kits: [...out.kits].sort(),
      profiles: [...out.profiles].sort(),
      agents: [...refs.keys()].sort(),
      refs,
    };
  }

  /**
   * For a refusal that must name its dependants (vis §8): who lists any of `names`, read over every agent so the
   * refusal can't break one `viewer` can't see. Such an agent is in `chiefsOfStaff` by its owner's label, never in
   * `agents` by its handle.
   */
  async usersForRefusal(
    names: string[],
    viewer: Viewer,
  ): Promise<UsedBy & { chiefsOfStaff: string[] }> {
    const all = await this.usedByAnyRefs(names, SYSTEM);
    const hidden = await hiddenOwnerLabelsByRef(this.db, viewer, [...all.refs.values()]);
    return {
      kits: all.kits,
      profiles: all.profiles,
      agents: all.agents.filter((h) => !hidden.has(all.refs.get(h) ?? "")),
      chiefsOfStaff: labelsOf(hidden),
    };
  }

  async skills(viewer: Viewer): Promise<SkillGroup[]> {
    const usage = await this.usage(viewer);
    const usedBy = (n: string) => ({
      kits: usage.get(n)?.kits.size ?? 0,
      profiles: usage.get(n)?.profiles.size ?? 0,
      agents: usage.get(n)?.agents.size ?? 0,
    });
    const row = (name: string, f: Found, hidden?: string, bundled = false): SkillRow =>
      // A bundled skill is not in the Library namespace, so a same-named entry's users aren't its users.
      skillRow(name, f, bundled ? NO_USERS : usedBy(name), hidden);

    const sources = await this.store.sources();
    const registeredBy = new Map<string, SkillSourceRow>();
    const known = new Set<string>();
    for (const s of sources)
      for (const n of s.skills) {
        known.add(n);
        if (s.state === "ready" && !registeredBy.has(n)) registeredBy.set(n, s);
      }
    const groups: SkillGroup[] = [];

    const hostRows: SkillRow[] = [];
    for (const n of await this.hostNames()) {
      known.add(n);
      const s = registeredBy.get(n);
      hostRows.push(row(n, await this.host(n), s && `the name is used by ${sourceLabel(s)}`));
    }
    groups.push({ group: "host", kind: "host", skills: hostRows });

    for (const s of sources) {
      const rows: SkillRow[] = [];
      const checkingSince = this.checkingSince(s.id);
      if (s.state === "ready") {
        for (const n of s.skills) rows.push(row(n, await this.registered(s, n)));
      }
      // Known only from an install of the pin: where a skill sits in the repo follows from it.
      const install = s.kind === "github" ? await readInstall(this.drive, s.id) : null;
      const oneSkill = install?.commit === s.commit ? (install?.one ?? null) : null;
      groups.push({
        group: `source:${s.id}`,
        kind: "source",
        source: {
          id: s.id,
          kind: s.kind,
          path: s.path,
          repo: s.repo,
          subpath: s.subpath,
          branch: s.branch,
          pin: s.commit,
          state: s.state,
          skillCount: s.skills.length,
          since: s.state === "adding" ? s.startedAt.toISOString() : null,
          checking: checkingSince ? { since: checkingSince } : null,
          update: s.updateCommit !== null,
          checkFailed: s.checkError !== null,
          oneSkill,
        },
        skills: rows,
      });
    }

    const port = this.profiles();
    for (const p of await port.names()) {
      const rows: SkillRow[] = [];
      for (const n of [...(await port.bundledSkillsOf(p))].sort()) {
        rows.push(row(n, await inspectDrive(this.drive, this.bundledDir(p, n)), undefined, true));
      }
      if (rows.length > 0) {
        groups.push({ group: `profile:${p}`, kind: "profile", profile: p, skills: rows });
      }
    }

    // A kit's bundled skills, grouped as a profile's are: outside the Library namespace.
    const kits = this.kits();
    for (const { name: k } of await kits.indexed()) {
      const rows: SkillRow[] = [];
      for (const n of await kits.bundledSkillsOf(k)) {
        rows.push(
          row(n, await inspectDrive(this.drive, this.kitBundledDir(k, n)), undefined, true),
        );
      }
      if (rows.length > 0) groups.push({ group: `kit:${k}`, kind: "kit", kit: k, skills: rows });
    }

    const unknown = [...usage.keys()]
      .filter((n) => !known.has(n))
      .sort()
      .map((n) => row(n, { state: "missing", dir: "", description: "" }));
    if (unknown.length > 0) groups.push({ group: "unknown", kind: "unknown", skills: unknown });
    return groups;
  }

  /**
   * One skill's row and what it was read from, built as `skills()` builds that row but alone (no other group or skill
   * is read); undefined when the group has no such skill. `usage` is read only when the row needs it: for the
   * `unknown` group, and for the counts unless `counts` is false (they are then zero).
   */
  private async lookup(
    group: string,
    name: string,
    usage: () => Promise<Map<string, Usage>>,
    counts = true,
  ): Promise<{ row: SkillRow; found: Found } | undefined> {
    const listed = async (found: Found, hidden?: string) => {
      if (!counts) return { row: skillRow(name, found, NO_USERS, hidden), found };
      const u = (await usage()).get(name);
      const usedBy = {
        kits: u?.kits.size ?? 0,
        profiles: u?.profiles.size ?? 0,
        agents: u?.agents.size ?? 0,
      };
      return { row: skillRow(name, found, usedBy, hidden), found };
    };
    const bundled = (found: Found) => ({ row: skillRow(name, found, NO_USERS), found });
    if (group === "host") {
      if (!(await this.hostNames()).includes(name)) return undefined;
      const s = (await this.store.sources()).find(
        (x) => x.state === "ready" && x.skills.includes(name),
      );
      return listed(await this.host(name), s && `the name is used by ${sourceLabel(s)}`);
    }
    if (group.startsWith("source:")) {
      const s = (await this.store.sources()).find((x) => `source:${x.id}` === group);
      if (s?.state !== "ready" || !s.skills.includes(name)) return undefined;
      return listed(await this.registered(s, name));
    }
    if (group.startsWith("profile:")) {
      const p = group.slice("profile:".length);
      const port = this.profiles();
      if (!(await port.names()).includes(p) || !(await port.bundledSkillsOf(p)).includes(name))
        return undefined;
      return bundled(await inspectDrive(this.drive, this.bundledDir(p, name)));
    }
    if (group.startsWith("kit:")) {
      const k = group.slice("kit:".length);
      const kits = this.kits();
      if (
        !(await kits.indexed()).some((x) => x.name === k) ||
        !(await kits.bundledSkillsOf(k)).includes(name)
      )
        return undefined;
      return bundled(await inspectDrive(this.drive, this.kitBundledDir(k, name)));
    }
    if (group === "unknown") {
      if (!(await usage()).has(name)) return undefined;
      if ((await this.hostNames()).includes(name)) return undefined;
      if ((await this.store.sources()).some((x) => x.skills.includes(name))) return undefined;
      return listed({ state: "missing", dir: "", description: "" });
    }
    return undefined;
  }

  /** The drive folder of a found skill, only when it is usable: a missing or unusable one's files are never read. */
  private async dirOf(found: Found): Promise<string | undefined> {
    return found.state === "ok" ? found.dir : undefined;
  }

  /** One skill's row, hooks, users, frontmatter and file counts (spec §9.1); a 404 when the group has no such skill. */
  async detail(group: string, name: string, viewer: Viewer): Promise<SkillDetail> {
    const usage = once(() => this.usage(viewer));
    const hit = await this.lookup(group, name, usage);
    if (!hit) throw new ApiError(404, "skill_not_found", "That skill isn't in the Library.");
    const { row } = hit;
    const dir = await this.dirOf(hit.found);
    // A bundled skill is outside the Library namespace: only its own profile or kit "uses" it.
    const bundled = group.startsWith("profile:") || group.startsWith("kit:");
    const use = bundled ? undefined : (await usage()).get(name);
    const users = {
      agents: [...(use?.agents ?? [])]
        .map(([handle, ref]) => ({ ref, handle }))
        .sort((a, b) => (a.handle < b.handle ? -1 : a.handle > b.handle ? 1 : 0)),
      profiles: [...(use?.profiles ?? [])].sort(),
      kits: [...(use?.kits ?? [])].sort(),
    };
    if (group.startsWith("profile:")) users.profiles = [group.slice("profile:".length)];
    if (group.startsWith("kit:")) users.kits = [group.slice("kit:".length)];
    const fm = frontmatterRows(dir ? (await readSkillMdText(this.drive, dir)).text : "");
    const walk = dir ? await this.walkOf(dir) : undefined;
    return {
      ...row,
      group,
      hooks: dir ? ((await readDriveSkillMd(this.drive, dir))?.hooks ?? []) : [],
      users,
      frontmatter: fm.rows,
      frontmatterError: fm.error,
      files: { shown: walk?.shown.size ?? 0, total: walk?.total ?? 0 },
    };
  }

  /**
   * The real folder of a readable skill. 404 `skill_not_found` when the group has no such skill; 409
   * `skill_unavailable` (the row's `stateDetail` as the message) when it is missing or unusable, so no file is read.
   */
  async skillDir(group: string, name: string, viewer: Viewer): Promise<string> {
    // Only the row's state is read here: no counts.
    const hit = await this.lookup(
      group,
      name,
      once(() => this.usage(viewer)),
      false,
    );
    if (!hit) throw new ApiError(404, "skill_not_found", "That skill isn't in the Library.");
    const dir = await this.dirOf(hit.found);
    if (!dir) {
      throw new ApiError(
        409,
        "skill_unavailable",
        hit.row.stateDetail ?? "This skill can't be read.",
      );
    }
    return dir;
  }

  /** `skillDir` and the skill's walk: only the folder listing needs the walk. */
  async skillFiles(
    group: string,
    name: string,
    viewer: Viewer,
  ): Promise<{ dir: string; walk: SkillWalk }> {
    const dir = await this.skillDir(group, name, viewer);
    return { dir, walk: await this.walkOf(dir) };
  }

  /** Drops the shared walks: the Library changed, so the next listing walks afresh. */
  forgetWalks(): void {
    this.walks.clear();
  }

  /**
   * The skill's walk, shared for a few seconds: every folder listing of an open skill page would otherwise walk the
   * whole tree again. It sees the same links/.git/cap rules as a fresh walk; it is only that many seconds stale.
   */
  private walkOf(dir: string): Promise<SkillWalk> {
    const now = Date.now();
    const hit = this.walks.get(dir);
    if (hit && now - hit.at < WALK_TTL_MS) return hit.walk;
    for (const [k, v] of this.walks) if (now - v.at >= WALK_TTL_MS) this.walks.delete(k);
    const walk = walkSkill(this.drive, dir);
    this.walks.set(dir, { at: now, walk });
    // A failed walk must not be served again.
    walk.catch(() => {
      if (this.walks.get(dir)?.walk === walk) this.walks.delete(dir);
    });
    return walk;
  }
}
