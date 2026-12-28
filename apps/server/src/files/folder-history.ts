import { basename, dirname, extname } from "node:path/posix";
import type { Readable } from "node:stream";
import {
  type ChangedBy,
  type DeletedEntry,
  type DeletedFiles,
  type FileVersion,
  HISTORY_DAYS,
  type OpenFile,
  type Restored,
  type RestoredVersion,
} from "@brownie/shared";
import {
  type DriveChange,
  type DriveClient,
  type DriveEntry,
  DriveError,
  type DriveVersion,
  mayLand,
  noAnswer,
} from "../drive/client.ts";
import { isGuardPath } from "../drive/layout.ts";
import { ApiError } from "../errors.ts";
import {
  DriveFiles,
  type FileContent,
  type FileRootSpec,
  fileView,
  isCredentialPath,
  notAFile,
  notFound,
  type RawFile,
  rawFile,
} from "./drive-files.ts";

/** How often a restore looks at the file's path, when that changed since the look before. */
const RESTORE_ATTEMPTS = 3;
/** The most rows of the log that one answer about deleted files reads. */
const LOG_ROWS = 50_000;
/**
 * How many rows of the log are read past the end of such an answer. An operation's rows can have those of others between
 * them: its next row is looked for this far.
 */
const ROWS_PAST = 1_000;
/** How many folders are listed, or files restored, at the same time. */
const AT_ONCE = 4;
const DAY_MS = 24 * 3_600_000;
/** How many "(restored)" names are tried. */
const RESTORED_NAMES = 100;
/** The longest name the drive takes. */
const NAME_BYTES = 255;
/** What the drive names as the actor of the server's own changes. */
const SERVER = "brownie";

const versionNotFound = () =>
  new ApiError(404, "version_not_found", "That version isn't kept any more.");
const versionConflict = () =>
  new ApiError(
    409,
    "version_conflict",
    "Couldn't restore that version. The file was changed meanwhile. Try again.",
  );
const fileConflict = () =>
  new ApiError(
    409,
    "version_conflict",
    "Couldn't restore that file. Something at its place keeps changing. Try again.",
  );
const folderConflict = () =>
  new ApiError(409, "version_conflict", "Couldn't restore that folder. Try again.");
const nothingDeleted = () =>
  new ApiError(404, "nothing_deleted", "It was already restored, or it isn't kept any more.");
const nameTaken = () =>
  new ApiError(
    409,
    "exists",
    "Couldn't restore that folder. A file or a link has its name now. Delete that first, then try again.",
  );
const isStatus = (e: unknown, status: number) => e instanceof DriveError && e.status === status;

/** The folder of a project, or Everyone's. */
export type SharedRoot = Extract<FileRootSpec, { kind: "shared" }>;

type FolderHistoryDeps = {
  drive: DriveClient;
  root: SharedRoot;
  /** `drive.as(<person>)`: who the drive names as the one that restored. */
  writer: DriveClient;
  /** What only looks: a client whose calls each have a limit. */
  looker: DriveClient;
  /** The refs of these principals, by id; one the app has no row for is left out. */
  refs: (principalIds: string[]) => Promise<Map<string, string>>;
  log: { warn(o: object, msg: string): void };
  /** In place of `LOG_ROWS`. */
  logRows?: number;
};

/** A row about a file's content. */
type FileRow = DriveChange & { path: string; hash: string };
/** The row of a file's delete. `last`: no later row of those that were read is about that file. */
type Delete = FileRow & { last: boolean };
/** Where the files of one restore are now, as a path on the drive, and the counts of its answer. */
type Back = { to: string } & Pick<Restored, "files" | "failed">;
/** A deleted file to restore. `older`: another file was deleted at its path since. */
type Gone = { file: Delete; older: boolean };
/**
 * What became of one try to restore a file: it is there; the file exists already, there or elsewhere; the name is taken;
 * something changed there since the look; or its old path doesn't have it any more.
 */
type Outcome = "restored" | "exists" | "taken" | "changed" | "lost";
/** A row of the deleted files: `path` on the drive, and its newest delete. */
type Missing = { path: string; kind: DeletedEntry["kind"]; files: number; newest: Delete };

/** The file at a path and its versions that belong to this folder. */
type Found = {
  abs: string;
  etag: string;
  /** Of the content that goes with the etag. */
  hash: string | null;
  linkTarget?: string;
  /** The newest version the drive has of it, listed or not: made at `abs`. */
  latest: DriveVersion | undefined;
  /** Newest first; the first has the file's present content. */
  versions: DriveVersion[];
  /** By the id of any version of the file here, a rename's too: the one of `versions` with its content. */
  listed: Map<number, DriveVersion>;
};

/**
 * The history of one shared folder (a project's or Everyone's), for people: the only place that knows which part of what
 * the drive keeps belongs to the folder. An id is only taken when it is in the list that a person sees. Paths are found,
 * and the folder is refused, as `DriveFiles` does it.
 */
export class FolderHistory {
  readonly #d: FolderHistoryDeps;
  readonly #files: DriveFiles;
  readonly #reader: DriveClient;
  readonly #writer: DriveClient;

  constructor(d: FolderHistoryDeps) {
    this.#d = d;
    this.#files = new DriveFiles(d.drive, d.root, d.writer, d.looker);
    this.#reader = d.drive.within([d.root.path]);
    this.#writer = d.writer.within([d.root.path]);
  }

  /** The id of the newest `purge` on the folder's own path; 0 without one. The one place that knows this rule. */
  async cutoff(): Promise<number> {
    const { path } = this.#d.root;
    return (await this.#newestRow(path, (c) => c.path === path, "purge"))?.id ?? 0;
  }

  /** The newest row about the path itself that `wanted` takes. */
  async #newestRow(
    path: string,
    wanted: (c: DriveChange) => boolean = () => true,
    op?: string,
  ): Promise<DriveChange | undefined> {
    let cursor: number | undefined;
    do {
      const page = await this.#d.looker.changes(path, { op, cursor });
      const newest = page.changes.find(wanted);
      if (newest) return newest;
      cursor = page.next;
    } while (cursor !== undefined);
    return undefined;
  }

  async versions(segments: string[]): Promise<FileVersion[]> {
    return this.#answer(async () => {
      const { versions, listed } = await this.#find(segments, "read");
      const [by, sources] = await Promise.all([this.#changedBy(versions), this.#sources(versions)]);
      return versions.map((v) => ({
        id: v.id,
        at: v.at,
        by: by(v.actor),
        size: v.size,
        restoredFrom: listed.get(sources.get(v.id) ?? 0)?.at ?? null,
      }));
    });
  }

  async openVersion(segments: string[], id: number): Promise<OpenFile> {
    return this.#answer(async () => {
      const found = await this.#find(segments, "read");
      const version = pick(found, id);
      const content = await this.#content(version);
      return {
        path: segments.join("/"),
        ...(found.linkTarget !== undefined ? { linkTarget: found.linkTarget } : {}),
        size: content.size,
        modifiedAt: version.at,
        view: await fileView(content),
      };
    });
  }

  async rawVersion(segments: string[], id: number): Promise<RawFile> {
    return this.#answer(async () => {
      const version = pick(await this.#find(segments, "read"), id);
      return rawFile(await this.#content(version), segments.at(-1) ?? "");
    });
  }

  /**
   * Writes the version onto the file's present path. `before` is the version with exactly what this replaced: a restore
   * that comes after another change is refused by the drive, and looks again. A version with the content that the file
   * has is there already: nothing is written, so an undo of that is a success too.
   */
  async restoreVersion(segments: string[], id: number): Promise<RestoredVersion> {
    return this.#answer(async () => {
      for (let attempt = 0; attempt < RESTORE_ATTEMPTS; attempt++) {
        const found = await this.#find(segments, "write");
        const version = pick(found, id);
        const [present] = found.versions;
        // Changed since the look that has the etag.
        if (!present || present.hash !== found.hash) continue;
        if (version.hash !== null && version.hash === found.hash) return { before: present.id };
        await this.#checkOldPath(version.path);
        try {
          const o = { to: found.abs, overwrite: true, ifMatch: found.etag };
          await this.#writer.restore(version.path, version.id, o);
        } catch (e) {
          if (isStatus(e, 404)) throw versionNotFound();
          if (!isStatus(e, 412)) throw e;
          continue;
        }
        await this.#checkRestored(found, version);
        return { before: present.id };
      }
      throw versionConflict();
    });
  }

  /**
   * What was deleted in this folder and doesn't exist now, from `before` back (the `next` of the answer before this one).
   * One answer reads a part of the log, so it can have a file that has a new path by a newer part.
   */
  async deleted(before?: number): Promise<DeletedFiles> {
    return this.#answer(async () => {
      await this.#files.find([], "read");
      const { rows, since, next } = await this.#log(before);
      const missing = await this.#missing(this.#deletes(rows).filter((d) => d.last));
      // A missing name says something only in the folder that was checked, so it is checked again.
      await this.#files.find([], "read");
      const by = await this.#changedBy(missing.map((m) => m.newest));
      return {
        entries: missing.map(({ path, kind, files, newest }) => ({
          kind,
          id: newest.id,
          path: path.slice(this.#d.root.path.length + 1),
          files,
          at: newest.at,
          by: by(newest.actor),
        })),
        since,
        ...(next === undefined ? {} : { next }),
      };
    });
  }

  /**
   * The folder's log from `before` back, newest first: whole operations, up to `logRows` rows, or one operation that is
   * longer. It ends at the cutoff and after `HISTORY_DAYS`; `next` is absent once it got there.
   */
  async #log(before?: number): Promise<{ rows: DriveChange[]; since: string; next?: string }> {
    const most = this.#d.logRows ?? LOG_ROWS;
    const start = new Date(Date.now() - HISTORY_DAYS * DAY_MS);
    const cutoff = await this.cutoff();
    const rows: DriveChange[] = [];
    let cursor = before;
    for (;;) {
      const o = { recursive: true, since: start, cursor };
      const page = await this.#d.looker.changes(this.#d.root.path, o);
      rows.push(...page.changes.filter((c) => c.id > cutoff));
      const complete = (page.next ?? 0) <= cutoff;
      if (complete || rows.length >= most + ROWS_PAST) {
        const whole = wholeOperations(rows, most);
        if (complete && whole === rows.length) return { rows, since: start.toISOString() };
        const last = rows[whole - 1];
        if (last && (complete || rows.length - whole >= ROWS_PAST))
          return { rows: rows.slice(0, whole), since: last.at, next: `${last.id}` };
      }
      cursor = page.next;
    }
  }

  /**
   * The deletes of files in these rows, both newest first, without those of a save's temporary file. A file was deleted
   * if its own newest row is a delete, whatever had its name since. Only the rows about a file's content and the moves
   * count. With `upTo`, only the deletes up to that id.
   */
  #deletes(rows: DriveChange[], upTo = Number.POSITIVE_INFINITY): Delete[] {
    const written = new Set(
      rows
        .filter(isFileRow)
        .filter((c) => c.op === "write")
        .map(savedAs),
    );
    const seen = new Set<string>();
    const deletes: Delete[] = [];
    for (const c of rows) {
      if (c.op !== "move" && !isFileRow(c)) continue;
      const last = !seen.has(c.fileId);
      seen.add(c.fileId);
      if (c.id > upTo) continue;
      if (c.op === "delete" && isFileRow(c) && this.#isShown(c.path) && !written.has(savedAs(c)))
        deletes.push({ ...c, last });
    }
    return deletes;
  }

  /**
   * The rows for these, newest first. What was in a folder that is gone is one row, for the highest such folder. A folder
   * is gone too when its name is a file's or a link's now. Any other path has one row: its newest delete, or the newest
   * of another file with another content than the one that is there now; none while a link is there. What was in a `.git`
   * folder that is there has no row.
   */
  async #missing(deletes: Delete[]): Promise<Missing[]> {
    const missing: Missing[] = [];
    let level = deletes.length > 0 ? [{ folder: this.#d.root.path, deletes }] : [];
    while (level.length > 0) {
      const below: typeof level = [];
      await eachOf(level, async ({ folder, deletes }) => {
        const there = new Map((await this.#d.looker.list(folder)).map((e) => [e.name, e]));
        const own = new Map<string, Delete[]>();
        const inside = new Map<string, Delete[]>();
        for (const d of deletes) {
          const [name = "", ...rest] = d.path.slice(folder.length + 1).split("/");
          const group = rest.length === 0 ? own : inside;
          const found = group.get(name);
          if (found) found.push(d);
          else group.set(name, [d]);
        }
        for (const [name, found] of own) {
          const now = there.get(name);
          if (now?.kind === "link") continue;
          const newest = found.find((d) => now?.id !== d.fileId && now?.hash !== d.hash);
          if (newest) missing.push({ path: newest.path, kind: "file", files: 1, newest });
        }
        for (const [name, found] of inside) {
          const path = `${folder}/${name}`;
          const [newest] = found;
          if (there.get(name)?.kind === "dir") {
            if (name !== ".git") below.push({ folder: path, deletes: found });
          } else if (newest) {
            missing.push({ path, kind: "folder", files: newestAtEach(found).length, newest });
          }
        }
      });
      level = below;
    }
    return missing.sort((a, b) => b.newest.id - a.newest.id);
  }

  /**
   * Puts the file of one delete (`id`) back at its path, or each file of a folder that isn't there and was deleted up to
   * `id`, as it was right before its own newest delete. Beside it under another name when something else has the name.
   * What exists already, anywhere, is left alone.
   */
  async restoreDeleted(
    segments: string[],
    { kind, id }: Pick<DeletedEntry, "kind" | "id">,
  ): Promise<Restored> {
    return this.#answer(async () => {
      await this.#files.find([], "write", { sure: true });
      const path = [this.#d.root.path, ...segments].join("/");
      const { to, files, failed } =
        kind === "file" ? await this.#restoreFile(path, id) : await this.#restoreFolder(path, id);
      const { length } = this.#d.root.path;
      return { path: to.slice(length + 1), renamed: to !== path, files, failed };
    });
  }

  async #restoreFile(path: string, id: number): Promise<Back> {
    const now = await this.#lookAt(path);
    if (!now || now.inGit || now.entry?.kind === "link") throw nothingDeleted();
    const deletes = this.#deletes(await this.#allRows(path));
    const file = deletes.find((d) => d.id === id && d.path === path && d.last);
    if (!file || (await this.#isTemporary(file))) throw nothingDeleted();
    let to = path;
    let outcome = await this.#restoreTo(file, to);
    for (let tries = 1; outcome === "changed" && tries < RESTORE_ATTEMPTS; tries++)
      outcome = await this.#restoreTo(file, to);
    if (outcome === "changed") throw fileConflict();
    // At another name a change means that the name was used since: the next one is tried.
    for (let n = 1; outcome === "taken" || outcome === "changed"; n++) {
      if (n > RESTORED_NAMES) throw fileConflict();
      to = `${dirname(path)}/${restoredName(basename(path), "file", n)}`;
      outcome = await this.#restoreTo(file, to);
    }
    if (outcome !== "restored") throw nothingDeleted();
    return { to, files: 1, failed: 0 };
  }

  /**
   * File by file. If some can't be restored the others are all the same, and doing it again brings those. If none can, the
   * answer has the folder's own path and counts all its files.
   */
  async #restoreFolder(path: string, id: number): Promise<Back> {
    const now = await this.#lookAt(path);
    if (!now || now.inGit) throw nothingDeleted();
    const isTaken = now.entry !== undefined && now.entry.kind !== "dir";
    // Of a taken name, the log of the folder it is in.
    const rows = await this.#allRows(isTaken ? dirname(path) : path, true);
    const deletes = this.#deletes(rows, id).filter((d) => d.path.startsWith(`${path}/`));
    if (isTaken) {
      const gone = goneOf(deletes, await this.#existing(deletes));
      throw gone.length > 0 ? nameTaken() : nothingDeleted();
    }
    const { to, isNew } = await this.#folderFor(path, deletes);
    // After the look at the folder: what another restore put there since isn't restored once more. An older file goes to
    // its own path only.
    const existing = await this.#existing(deletes);
    const all = goneOf(deletes, existing);
    const gone = all.filter(({ older }) => to === path || !older);
    let restored = 0;
    // One that exists outside `to` isn't a file of this folder any more.
    let back = [...existing.values()].filter((e) => e.path.startsWith(`${to}/`)).length;
    let failed = 0;
    let unclear: DriveError | undefined;
    await eachOf(gone, async ({ file, older }) => {
      try {
        const outcome = await this.#restoreInFolder(file, `${to}${file.path.slice(path.length)}`);
        if (outcome === "restored") restored++;
        else if (outcome === "exists") back++;
        else if (!(older && outcome === "taken")) failed++;
      } catch (e) {
        if (!(e instanceof DriveError)) throw e;
        if (mayLand(e)) unclear ??= e;
        if (noAnswer(e)) throw e;
        // The drive answered, so the other files can still be restored.
        failed++;
      }
    }).catch((e) => {
      throw unclear ?? e;
    });
    // No answer with a count: it is this error that says that a change may still land (`ProjectWrites`).
    if (unclear) throw unclear;
    if (restored + failed === 0) throw nothingDeleted();
    if (isNew && restored + back === 0) return { to: path, files: all.length, failed: all.length };
    return { to, files: restored + back + failed, failed };
  }

  async #restoreInFolder(file: Delete, to: string): Promise<Outcome> {
    let outcome: Outcome = "changed";
    for (let n = 0; outcome === "changed" && n < RESTORE_ATTEMPTS; n++) {
      if (to !== file.path && !(await this.#isOwnPath(to))) return "taken";
      outcome = await this.#restoreTo(file, to);
    }
    return outcome;
  }

  /**
   * One look, and a restore that the drive refuses if anything changed at `to` since. The row there is read before the
   * rest of the look, so a change during the look is one since.
   */
  async #restoreTo({ path, fileId, id, hash }: Delete, to: string): Promise<Outcome> {
    const { looker } = this.#d;
    await this.#files.find([], "write", { sure: true });
    if (!(await this.#isOwnPath(path))) return "lost";
    const isDelete = (c: DriveChange) => c.fileId === fileId && c.op === "delete" && isFileRow(c);
    let content: string | null;
    try {
      const newest = await this.#newestRow(to);
      const [there, existing, deleted] = await Promise.all([
        looker.stat(to),
        looker.find([fileId]),
        // It can have been restored and deleted again since the log was read.
        this.#newestRow(path, (c) => c.path === path && isDelete(c)),
      ]);
      // The two looks aren't one: it can have come to `to` between them.
      if (existing.size > 0 || there?.id === fileId) return "exists";
      if (there) return "taken";
      const o = { to, ifUnchangedSince: newest?.id ?? id };
      await this.#writer.restore(path, (deleted?.id ?? id) - 1, o);
      content = deleted?.hash ?? hash;
    } catch (e) {
      if (isStatus(e, 412) || isStatus(e, 409)) return "changed";
      if (isStatus(e, 404)) return "lost";
      throw e;
    }
    return (await this.#isRestored(path, to, content)) ? "restored" : "lost";
  }

  /**
   * Compares the file with the deleted one after a restore. If they differ and the old path isn't the file's own any more,
   * it isn't restored, and a file that was written over gets its content back. If it still is, the other content is a
   * later save, which stays.
   */
  async #isRestored(path: string, to: string, hash: string): Promise<boolean> {
    const now = await this.#files.written(to);
    if (!now || now.hash === hash || (await this.#isOwnPath(path))) return true;
    this.#d.log.warn({ path, to }, "What a restore wrote isn't the deleted file");
    const segments = to.slice(this.#d.root.path.length + 1).split("/");
    const there = await this.#files.find(segments, "write").catch((e) => {
      if (e instanceof ApiError && (e.status === 403 || e.status === 422)) return undefined;
      throw e;
    });
    if (there?.entry?.kind !== "file") return false;
    const { abs, entry } = there;
    const [newest, versions] = await Promise.all([
      this.#newestRow(abs),
      this.#d.looker.versions(abs),
    ]);
    const [written, before] = versions ?? [];
    // Only what the restore itself wrote, over a file that was there.
    if (newest?.op === "restore" && newest.id === written?.id && before && before.kind !== "delete")
      await this.#putBack(abs, before.id, entry.etag);
    return false;
  }

  /**
   * Where a folder's files go: to its path, or to the first other name that is free. One that has a file that was deleted
   * in this folder is where a restore before this one put them, so the rest go there too. `isNew`: there is none yet.
   */
  async #folderFor(path: string, deletes: Delete[]): Promise<{ to: string; isNew: boolean }> {
    const taken: string[] = [];
    let to: string | undefined = path;
    while (to !== undefined && (await this.#d.looker.stat(to))) {
      taken.push(to);
      const n = taken.length;
      to =
        n > RESTORED_NAMES
          ? undefined
          : `${dirname(path)}/${restoredName(basename(path), "folder", n)}`;
    }
    if (to === path) return { to, isNew: true };
    const now = [...(await this.#existing(deletes)).values()].map((e) => e.path);
    const folder = taken.find((f) => now.some((p) => p.startsWith(`${f}/`))) ?? to;
    if (folder === undefined) throw folderConflict();
    return { to: folder, isNew: folder === to };
  }

  /** What there is now of the files of these deletes, wherever it is, by id. */
  #existing(deletes: Delete[]): Promise<Map<string, DriveEntry>> {
    return this.#d.looker.find([...new Set(deletes.map((d) => d.fileId))]);
  }

  /** The path's own rows, or with `recursive` those of everything in it too, back to the cutoff or `HISTORY_DAYS`. */
  async #allRows(path: string, recursive = false): Promise<DriveChange[]> {
    const since = new Date(Date.now() - HISTORY_DAYS * DAY_MS);
    const cutoff = await this.cutoff();
    const rows: DriveChange[] = [];
    let cursor: number | undefined;
    do {
      const page = await this.#d.looker.changes(path, { recursive, since, cursor });
      for (const c of page.changes) if (c.id > cutoff) rows.push(c);
      cursor = page.next;
    } while (cursor !== undefined && cursor > cutoff);
    return rows;
  }

  /**
   * Whether it was a save's temporary file, for a delete whose folder's log wasn't read. The save's write is looked for
   * among the rows around the delete, `ROWS_PAST` to each side.
   */
  async #isTemporary(deleted: Delete): Promise<boolean> {
    const oldest = deleted.id - ROWS_PAST;
    let cursor: number | undefined = deleted.id + ROWS_PAST;
    while (cursor !== undefined && cursor > oldest) {
      const o = { recursive: true, op: "write", cursor };
      const page = await this.#d.looker.changes(dirname(deleted.path), o);
      if (page.changes.some((c) => isFileRow(c) && savedAs(c) === savedAs(deleted))) return true;
      cursor = page.next;
    }
    return false;
  }

  /**
   * Compares the file with the version after a restore. If they differ and the old path isn't the file's own any more,
   * the content from before goes back. If it still is, the other content is a later save, which stays.
   */
  async #checkRestored({ abs, latest }: Found, version: DriveVersion): Promise<void> {
    const now = await this.#files.written(abs);
    if (!now || !latest || now.hash === version.hash || (await this.#isOwnPath(version.path)))
      return;
    this.#d.log.warn(
      { path: abs, version: version.id },
      "What a restore wrote isn't the version; the content from before goes back",
    );
    await this.#putBack(abs, latest.id, now.etag);
    throw versionNotFound();
  }

  /** Gives the file at `abs` the content of its version `id` back, unless it was changed since it had this etag. */
  async #putBack(abs: string, id: number, etag: string): Promise<void> {
    await this.#writer.restore(abs, id, { overwrite: true, ifMatch: etag }).catch((e) => {
      if (!isStatus(e, 412)) throw e;
    });
  }

  /** In this folder, and a path that people are shown. */
  #isShown(path: string): boolean {
    return (
      path.startsWith(`${this.#d.root.path}/`) && !isGuardPath(path) && !isCredentialPath(path)
    );
  }

  /**
   * Whether an old path is still the one it was: shown to people, with no link on it now, at the last name or at a
   * folder above it in this folder, and no file above it. A version is only read or restored from such a path.
   */
  async #isOwnPath(path: string): Promise<boolean> {
    const now = await this.#lookAt(path);
    return now !== undefined && now.entry?.kind !== "link";
  }

  /**
   * What is at an old path now. Undefined for one that people aren't shown, or with a link or a file above its last name
   * in this folder. `inGit`: it is in a `.git` folder that is there.
   */
  async #lookAt(path: string): Promise<{ entry?: DriveEntry; inGit: boolean } | undefined> {
    if (!this.#isShown(path)) return undefined;
    let inGit = false;
    let at = this.#d.root.path;
    const names = path.slice(at.length + 1).split("/");
    for (const [i, name] of names.entries()) {
      at = `${at}/${name}`;
      const entry = await this.#d.looker.stat(at);
      if (!entry) return { inGit };
      if (i === names.length - 1) return { entry, inGit };
      if (entry.kind !== "dir") return undefined;
      inGit ||= name === ".git";
    }
    return undefined;
  }

  /** Before anything kept at an old path is read or restored. */
  async #checkOldPath(path: string): Promise<void> {
    if (!(await this.#isOwnPath(path))) throw versionNotFound();
  }

  async #answer<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (e) {
      throw this.#files.failure(e);
    }
  }

  async #find(segments: string[], access: "read" | "write"): Promise<Found> {
    const { abs, entry, linkTarget } = await this.#files.find(segments, access, {
      sure: access === "write",
    });
    if (!entry) throw notFound();
    if (entry.kind !== "file") throw notAFile();
    // After the etag: a change since then is refused by it, so the etag never belongs to a newer version than these.
    const [all, cutoff] = await Promise.all([this.#d.looker.versions(abs), this.cutoff()]);
    if (!all) throw notFound();
    const { etag, hash } = entry;
    return { abs, etag, hash, linkTarget, latest: all[0], ...this.#here(all, cutoff) };
  }

  /**
   * Which of a file's versions (`all`, newest first) belong to this folder: those after the cutoff and from while the
   * file was in it. A delete isn't one, nor is a move that follows a version in this folder with the same content.
   */
  #here(all: DriveVersion[], cutoff: number): Pick<Found, "versions" | "listed"> {
    const versions: DriveVersion[] = [];
    const listed = new Map<number, DriveVersion>();
    let previous: DriveVersion | undefined;
    for (const v of all.toReversed()) {
      if (v.id > cutoff && this.#isShown(v.path) && v.kind !== "delete") {
        const same =
          v.kind === "move" && previous?.hash === v.hash ? listed.get(previous.id) : undefined;
        if (!same) versions.unshift(v);
        listed.set(v.id, same ?? v);
      }
      previous = v;
    }
    return { versions, listed };
  }

  /** Read at the path the file had then, and only if what comes is that version's content. */
  async #content({ path, id, size, hash }: DriveVersion): Promise<FileContent> {
    await this.#checkOldPath(path);
    return {
      size: size ?? 0,
      stream: async () => {
        const s = await this.#reader.readStream(path, { at: id });
        if (!s) throw versionNotFound();
        if (!s.hashStart || !hash?.startsWith(s.hashStart)) {
          (s.body as Readable).destroy();
          throw versionNotFound();
        }
        return s.body;
      },
    };
  }

  /** Who an actor of these versions or changes is. A workload's names its principal and the drive generation (`subjectOf`). */
  async #changedBy(made: { actor: string }[]): Promise<(actor: string) => ChangedBy> {
    const principal = (actor: string) => actor.replace(/\.g\d+$/, "");
    const ids = new Set(made.map((m) => principal(m.actor)));
    ids.delete(SERVER);
    const refs = await this.#d.refs([...ids]);
    return (actor) => {
      if (actor === SERVER) return "brownie";
      const ref = refs.get(principal(actor));
      return ref === undefined ? "unknown" : { ref };
    };
  }

  /** For each version that a restore made, the id of the one it was restored from: the log has it, at the path of then. */
  async #sources(versions: DriveVersion[]): Promise<Map<number, number>> {
    const restores = new Map<string, number[]>();
    for (const { kind, path, id } of versions)
      if (kind === "restore") restores.set(path, [...(restores.get(path) ?? []), id]);
    const sources = new Map<number, number>();
    await Promise.all(
      [...restores].map(async ([path, ids]) => {
        const oldest = Math.min(...ids);
        let cursor: number | undefined = Math.max(...ids) + 1;
        while (cursor !== undefined && cursor > oldest) {
          const page = await this.#d.looker.changes(path, { op: "restore", cursor });
          for (const c of page.changes)
            if (c.restoredFrom !== null && ids.includes(c.id)) sources.set(c.id, c.restoredFrom);
          cursor = page.next;
        }
      }),
    );
    return sources;
  }
}

/** The version with this id, if a person sees it in the list. */
function pick(found: Found, id: number): DriveVersion {
  const version = found.versions.find((v) => v.id === id);
  if (!version) throw versionNotFound();
  return version;
}

/** Whether the row is about a file's content; any other has no hash, a move's too. */
const isFileRow = (c: DriveChange): c is FileRow => c.path !== null && c.hash !== null;

/** The same for a save's write and for the delete of its temporary file: one operation, content and folder. */
const savedAs = (c: FileRow) => JSON.stringify([c.operation, c.hash, dirname(c.path)]);

/** Of several files that were deleted at one path, the newest delete. */
function newestAtEach(deletes: Delete[]): Delete[] {
  const newest = new Map<string, Delete>();
  for (const d of deletes) if (!newest.has(d.path)) newest.set(d.path, d);
  return [...newest.values()];
}

/** The newest deleted file of each path of these, without the files that exist now (`existing`), wherever they are. */
function goneOf(deletes: Delete[], existing: Map<string, DriveEntry>): Gone[] {
  const newest = new Set(newestAtEach(deletes));
  const gone = newestAtEach(deletes.filter((d) => d.last && !existing.has(d.fileId)));
  return gone.map((file) => ({ file, older: !newest.has(file) }));
}

/**
 * "plan (restored).md", and from the second on "plan (restored 2).md": before a file's last extension, and at the end of
 * a folder's name. One that gets too long loses the end of what comes before it, by whole characters.
 */
function restoredName(name: string, kind: DeletedEntry["kind"], n: number): string {
  const mark = n === 1 ? " (restored)" : ` (restored ${n})`;
  const bytes = (s: string) => Buffer.byteLength(s);
  let end = kind === "file" ? extname(name) : "";
  // An ending as long as this isn't one that says what the file is.
  if (bytes(end) > NAME_BYTES / 2) end = "";
  let stem = "";
  const room = NAME_BYTES - bytes(mark) - bytes(end);
  for (const { segment } of new Intl.Segmenter().segment(name.slice(0, name.length - end.length))) {
    if (bytes(stem) + bytes(segment) > room) break;
    stem += segment;
  }
  return `${stem}${mark}${end}`;
}

/**
 * How many of the rows end between two operations: the most up to `most`, else the fewest above it. 0 without rows. It
 * only knows the rows it is given: later ones can belong to any recent operation, so an end near the last row isn't sure.
 */
function wholeOperations(rows: DriveChange[], most: number): number {
  const last = new Map(rows.map((c, i) => [c.operation, i]));
  let whole = 0;
  let end = 0;
  for (const [i, c] of rows.entries()) {
    end = Math.max(end, last.get(c.operation) ?? i);
    if (i < end) continue;
    if (whole > 0 && i >= most) break;
    whole = i + 1;
    if (whole >= most) break;
  }
  return whole;
}

/**
 * Runs `job` for each, `AT_ONCE` at a time. After a failure no further one starts, and it fails once those that run have
 * ended.
 */
async function eachOf<T>(items: T[], job: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  const failures: unknown[] = [];
  const worker = async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift())
      await job(item).catch((e) => {
        queue.length = 0;
        failures.push(e);
      });
  };
  await Promise.all(Array.from({ length: AT_ONCE }, worker));
  if (failures.length > 0) throw failures[0];
}
