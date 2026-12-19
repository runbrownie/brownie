import path from "node:path";
import { Readable } from "node:stream";
import {
  type FileEntry,
  type FolderListing,
  MAX_TEXT_BYTES,
  type OpenFile,
  type SavedFile,
  type UploadedFile,
} from "@brownie/shared";
import {
  DRIVE_NAME_REFUSED,
  DRIVE_TOO_LARGE,
  type DriveClient,
  type DriveEntry,
  DriveError,
} from "../drive/client.ts";
import { removeEntry } from "../drive/folders.ts";
import { ACCOUNTS, TEAM } from "../drive/layout.ts";
import { checkDriveName } from "../drive/names.ts";
import { ApiError } from "../errors.ts";
import { KeyLock } from "../profiles/key-lock.ts";
import { fileHash } from "../profiles/profile-index.ts";
import { type ImageMime, sniffType } from "../uploads/sniff.ts";

export const MAX_LIST_ENTRIES = 1000;

/** How long after a delete the undo is accepted. */
export const UNDO_WINDOW_MS = 30_000;

const MAX_LINK_HOPS = 16;
const CREDENTIAL_MESSAGE = "This file holds a credential and is never shown.";
const GENERATED_MESSAGE = "Brownie writes this file. Change it in Configure.";
const INVALID_PATH = "That isn't a valid path.";

const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const epoch = () => new Date(0).toISOString();

/** "" is the root. Throws ApiError(400, "invalid_path", "That isn't a valid path.") */
export function parseDrivePath(raw: string): string[] {
  if (raw === "") return [];
  if (raw.includes("\0") || raw.startsWith("/"))
    throw new ApiError(400, "invalid_path", INVALID_PATH);
  const segments = raw.split("/");
  for (const segment of segments)
    if (segment === "" || segment === "." || segment === "..")
      throw new ApiError(400, "invalid_path", INVALID_PATH);
  return segments;
}

/** A drive path that holds a credential: a ChatGPT `auth.json` link in a Codex home, or anything under the accounts. */
export const isCredentialPath = (p: string): boolean =>
  p === ACCOUNTS || p.startsWith(`${ACCOUNTS}/`) || /(^|\/)\.codex-home[^/]*\/auth\.json$/.test(p);

/** The files Brownie writes in a config home, relative to the agent's folder (spec §7.6). */
const GENERATED =
  /^(\.claude-config(-[^/]+)?\/(CLAUDE\.md|settings\.json|mcp\.json)|\.codex-home(-[^/]+)?\/(config\.toml|AGENTS\.md|rules\/.+))$/;

/** A drive's failure as the API's answer: its own messages reach the person, never a 500. */
export function driveFailure(e: unknown): unknown {
  if (!(e instanceof DriveError)) return e;
  switch (e.code) {
    case "name_refused":
      return new ApiError(422, "name_refused", DRIVE_NAME_REFUSED);
    case "too_large":
      return new ApiError(413, "too_large", DRIVE_TOO_LARGE);
    case "forbidden":
      return new ApiError(403, "forbidden", e.message);
    case "not_found":
      return new ApiError(404, "path_not_found", "Nothing at this path.");
    default:
      return new ApiError(502, "drive_error", e.message);
  }
}

/** The first `bytes` of a file on the drive (fewer when it is shorter); the rest is never read. */
async function readHead(drive: DriveClient, file: string, bytes: number): Promise<Buffer> {
  if (bytes <= 0) return Buffer.alloc(0);
  const s = await drive.readStream(file);
  if (!s) throw notFound();
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of s.body as AsyncIterable<Buffer | string>) {
    const b = Buffer.from(c);
    chunks.push(b);
    n += b.length;
    if (n >= bytes) {
      (s.body as { destroy?: () => void }).destroy?.();
      break;
    }
  }
  return Buffer.concat(chunks).subarray(0, bytes);
}

const notFound = () => new ApiError(404, "path_not_found", "Nothing at this path.");
const notRegularFile = () =>
  new ApiError(422, "not_a_regular_file", "Only regular files can be saved.");

/** A file ready to stream: the stream, its size, its own name, and its image type when it is one. */
export interface RawFile {
  /** Absent for an empty file. */
  stream?: Readable;
  size: number;
  name: string;
  image?: ImageMime;
}

type Resolved = {
  /** The drive path the segments come to once every link on the way is followed (the logical path for a missing one). */
  abs: string;
  /** What is there, or undefined when nothing is (a link to nothing included). */
  entry: DriveEntry | undefined;
  /** Set when the last segment is a link: its target as the drive shows it. */
  linkTarget?: string;
  /** The last segment is a link whose target is missing. */
  brokenLink: boolean;
};

/**
 * A folder of the drive as the file browser sees it: an agent's own folder, or Team files (`/team`). Every path is
 * read and written through the drive's API with the admin token. Unlike every other reader it deliberately follows
 * links (the browser is for signed-in humans only), so a path is refused by where it really is: a ChatGPT sign-in
 * is never shown, however it is reached. A home volume has no drive path, so it can't be browsed.
 */
export class DriveFiles {
  private readonly locks = new KeyLock();

  constructor(
    private readonly drive: DriveClient,
    /** An agent's folder (`/agents/<ref>`) or `/team`. */
    readonly root: string,
  ) {}

  private get isTeam(): boolean {
    return this.root === TEAM;
  }

  /** Throws 404 workspace_deleted when an agent's folder isn't there. Team files exist from the start. */
  private async checkRoot(): Promise<void> {
    if (this.isTeam) return;
    if ((await this.drive.stat(this.root))?.kind !== "dir")
      throw new ApiError(404, "workspace_deleted", "This agent's workspace no longer exists.");
  }

  private refuseCredential(p: string): void {
    if (isCredentialPath(p)) throw new ApiError(403, "credential_protected", CREDENTIAL_MESSAGE);
  }

  /** The generated flag of the path (as asked, relative to the agent's folder): such a file is shown, never saved. */
  private isGenerated(segments: string[]): boolean {
    return !this.isTeam && GENERATED.test(segments.join("/"));
  }

  private refuseGenerated(segments: string[]): void {
    if (this.isGenerated(segments)) throw new ApiError(403, "generated_file", GENERATED_MESSAGE);
  }

  /** A link's target as an absolute drive path (a relative one is read from the link's own folder). */
  private target(link: DriveEntry): string {
    const t = link.linkTarget ?? "";
    return t.startsWith("/") ? t : path.posix.resolve(path.posix.dirname(link.path), t);
  }

  /**
   * Walks the segments from the root, following every link (a file's or a folder's) up to a bound, and checking each
   * step: a credential is refused at the path as asked and again at where a link leads.
   */
  private async resolve(segments: string[], o: { followLast?: boolean } = {}): Promise<Resolved> {
    const followLast = o.followLast ?? true;
    let cur = this.root;
    let hops = 0;
    let linkTarget: string | undefined;
    let brokenLink = false;
    let missing = false;
    let entry: DriveEntry | undefined =
      segments.length === 0 ? await this.drive.stat(cur) : undefined;
    for (const [i, seg] of segments.entries()) {
      const last = i === segments.length - 1;
      cur = `${cur === "/" ? "" : cur}/${seg}`;
      this.refuseCredential(cur);
      // Below a missing folder nothing exists; the path is still built, so a save can name where it would go.
      if (missing) {
        entry = undefined;
        continue;
      }
      entry = await this.drive.stat(cur);
      while (entry?.kind === "link" && (!last || followLast)) {
        if (++hops > MAX_LINK_HOPS) throw new ApiError(422, "fs_error", "Too many links");
        if (last && linkTarget === undefined) linkTarget = entry.linkTarget ?? undefined;
        cur = this.target(entry);
        this.refuseCredential(cur);
        entry = await this.drive.stat(cur);
        if (!entry && last) brokenLink = true;
      }
      if (!entry) missing = true;
    }
    return { abs: cur, entry, ...(linkTarget !== undefined ? { linkTarget } : {}), brokenLink };
  }

  /** A folder's rows. A link is listed as what it points at; a broken link has no size. */
  async list(segments: string[]): Promise<FolderListing> {
    try {
      await this.checkRoot();
      const r = await this.resolve(segments);
      if (segments.length > 0) {
        if (!r.entry) throw notFound();
        if (r.entry.kind !== "dir") throw new ApiError(422, "not_a_folder", "That isn't a folder.");
      }
      const dirents = await this.drive.list(r.abs);
      const rows = await Promise.all(
        dirents.map(async (d): Promise<FileEntry & { sort: number }> => {
          if (d.kind === "link") {
            const info = await this.drive.stat(this.target(d)).catch(() => undefined);
            const kind: FileEntry["kind"] = info
              ? info.kind === "dir"
                ? "folder"
                : "file"
              : "broken";
            return {
              name: d.name,
              kind,
              isLink: true,
              ...(d.linkTarget !== null ? { linkTarget: d.linkTarget } : {}),
              ...(info && info.kind !== "dir" && info.size !== null ? { size: info.size } : {}),
              ...(info?.modifiedAt ? { modifiedAt: info.modifiedAt } : {}),
              sort: Number(kind === "folder"),
            };
          }
          const folder = d.kind === "dir";
          return {
            name: d.name,
            kind: folder ? "folder" : "file",
            isLink: false,
            ...(d.size !== null ? { size: d.size } : {}),
            ...(d.modifiedAt ? { modifiedAt: d.modifiedAt } : {}),
            sort: Number(folder),
          };
        }),
      );
      rows.sort((a, b) => b.sort - a.sort || byName(a.name, b.name));
      return {
        path: segments.join("/"),
        ...(r.linkTarget !== undefined ? { linkTarget: r.linkTarget } : {}),
        entries: rows.slice(0, MAX_LIST_ENTRIES).map(({ sort: _sort, ...e }) => e),
        total: rows.length,
      };
    } catch (e) {
      throw driveFailure(e);
    }
  }

  /** What the browser shows for a path. Reads at most one cap's worth of a file. */
  async open(segments: string[]): Promise<OpenFile> {
    try {
      await this.checkRoot();
      const r = await this.resolve(segments);
      if (!r.entry) throw notFound();
      const size = r.entry.size ?? 0;
      const base = {
        path: segments.join("/"),
        ...(r.linkTarget !== undefined ? { linkTarget: r.linkTarget } : {}),
        size,
        modifiedAt: r.entry.modifiedAt || epoch(),
        ...(this.isGenerated(segments) ? { readOnly: "generated" as const } : {}),
      };
      const download = { kind: "file" as const, tooLarge: false };
      if (r.entry.kind === "dir") return { ...base, view: { kind: "folder" } };
      if (r.entry.kind !== "file") return { ...base, view: download };
      if (size === 0)
        return { ...base, view: { kind: "text", content: "", hash: fileHash(Buffer.alloc(0)) } };
      const head = await readHead(this.drive, r.abs, Math.min(size, MAX_TEXT_BYTES));
      const sniffed = sniffType(head);
      if (!("kind" in sniffed)) return { ...base, view: download };
      if (sniffed.kind === "image")
        return {
          ...base,
          view: { kind: "image", mime: sniffed.mime, width: sniffed.width, height: sniffed.height },
        };
      if (size > MAX_TEXT_BYTES) return { ...base, view: { kind: "file", tooLarge: true } };
      if (sniffed.kind === "text")
        return {
          ...base,
          view: { kind: "text", content: head.toString("utf8"), hash: fileHash(head) },
        };
      return { ...base, view: download };
    } catch (e) {
      throw driveFailure(e);
    }
  }

  /** A file for download or inline preview, streamed from the drive. */
  async raw(segments: string[]): Promise<RawFile> {
    try {
      await this.checkRoot();
      const r = await this.resolve(segments);
      if (!r.entry) throw notFound();
      if (r.entry.kind === "dir")
        throw new ApiError(422, "not_a_file", "That's a folder, not a file.");
      if (r.entry.kind !== "file")
        throw new ApiError(422, "not_a_regular_file", "Only regular files can be downloaded.");
      const name = segments.at(-1) ?? "";
      const size = r.entry.size ?? 0;
      const sniffed = sniffType(await readHead(this.drive, r.abs, Math.min(size, MAX_TEXT_BYTES)));
      const image = "kind" in sniffed && sniffed.kind === "image" ? sniffed.mime : undefined;
      const meta = { size, name, ...(image ? { image } : {}) };
      if (size === 0) return meta;
      const s = await this.drive.readStream(r.abs);
      if (!s) throw notFound();
      return { ...meta, stream: s.body as Readable };
    } catch (e) {
      throw driveFailure(e);
    }
  }

  /** A new file's folder must exist already (the browser never creates one by saving); the root always does. */
  private async requireFolder(abs: string): Promise<void> {
    const folder = path.posix.dirname(abs);
    if (folder === this.root) return;
    if ((await this.drive.stat(folder))?.kind !== "dir")
      throw new ApiError(422, "fs_error", "That folder doesn't exist.");
  }

  /**
   * Saves a file's exact bytes, through links (the link stays, its target changes), if it is still what the browser
   * opened: `baseHash` is the hash it showed, or null for a file that wasn't there. A missing folder is never created.
   * A file Brownie generates is never saved.
   */
  async save(segments: string[], content: Buffer, baseHash: string | null): Promise<SavedFile> {
    try {
      await this.checkRoot();
      if (segments.length === 0) throw notRegularFile();
      this.refuseGenerated(segments);
      const r = await this.resolve(segments);
      if (r.brokenLink) throw new ApiError(422, "fs_error", "The link's target is missing");
      if (r.entry && r.entry.kind !== "file") throw notRegularFile();
      checkDriveName(r.abs);
      if (!r.entry) await this.requireFolder(r.abs);
      return await this.locks.run(r.abs, async () => {
        const cur = await this.drive.read(r.abs);
        const current = cur ? fileHash(cur.body) : null;
        if (current !== baseHash) throw this.changed(current);
        try {
          await this.drive.write(
            r.abs,
            content,
            cur ? { ifMatch: cur.etag } : { ifNoneMatch: "*" },
          );
        } catch (e) {
          // Another writer got in between the read and the write.
          if (e instanceof DriveError && e.status === 412)
            throw this.changed(await this.currentHash(r.abs));
          throw e;
        }
        const written = await this.drive.stat(r.abs);
        return {
          hash: fileHash(content),
          size: content.length,
          modifiedAt: written?.modifiedAt || new Date().toISOString(),
        };
      });
    } catch (e) {
      throw driveFailure(e);
    }
  }

  private changed(currentHash: string | null) {
    return new ApiError(409, "changed_on_disk", "This file changed on disk since you opened it.", {
      currentHash,
    });
  }

  private async currentHash(abs: string): Promise<string | null> {
    const cur = await this.drive.read(abs);
    return cur ? fileHash(cur.body) : null;
  }

  /**
   * Puts a file's bytes (a stream, so a big one is never held) at the path. One already there is an `exists`
   * answer unless `replace` says so. The drive's own limit and name rules answer for themselves.
   */
  async upload(
    segments: string[],
    body: Buffer | AsyncIterable<Buffer>,
    o: { replace?: boolean } = {},
  ): Promise<UploadedFile> {
    try {
      await this.checkRoot();
      if (segments.length === 0) throw new ApiError(400, "invalid_path", INVALID_PATH);
      this.refuseGenerated(segments);
      const r = await this.resolve(segments);
      if (r.brokenLink) throw new ApiError(422, "fs_error", "The link's target is missing");
      if (r.entry?.kind === "dir")
        throw new ApiError(422, "not_a_regular_file", "That's a folder, not a file.");
      if (r.entry && !o.replace) throw new ApiError(409, "exists", `${segments.at(-1)} exists.`);
      checkDriveName(r.abs);
      if (!r.entry) await this.requireFolder(r.abs);
      await this.drive
        .write(
          r.abs,
          Buffer.isBuffer(body) ? body : Readable.from(body),
          r.entry && o.replace ? {} : { ifNoneMatch: "*" },
        )
        .catch((e) => {
          if (e instanceof DriveError && e.status === 412)
            throw new ApiError(409, "exists", `${segments.at(-1)} exists.`);
          throw e;
        });
      const written = await this.drive.stat(r.abs);
      return {
        path: segments.join("/"),
        size: written?.size ?? 0,
        modifiedAt: written?.modifiedAt || new Date().toISOString(),
      };
    } catch (e) {
      throw driveFailure(e);
    }
  }

  /**
   * Makes a folder. The drive has no plain folder create, so the folder is made as an anchor that keeps the history
   * of the place it is in: on in Team files, off in an agent's folder.
   */
  async mkdir(segments: string[]): Promise<{ path: string }> {
    try {
      await this.checkRoot();
      if (segments.length === 0) throw new ApiError(400, "invalid_path", INVALID_PATH);
      this.refuseGenerated(segments);
      const r = await this.resolve(segments);
      checkDriveName(r.abs);
      if (r.entry || r.brokenLink) throw new ApiError(409, "exists", `${segments.at(-1)} exists.`);
      await this.requireFolder(r.abs);
      await this.drive.setAnchor(r.abs, this.isTeam ? "on" : "off");
      return { path: segments.join("/") };
    } catch (e) {
      throw driveFailure(e);
    }
  }

  /**
   * Deletes a file, a link (as a link, never what it points at) or a folder with everything in it. `at` is the moment
   * before it, what `undoRemove` restores to; the undo is accepted until `undoUntil`.
   */
  async remove(segments: string[]): Promise<{ at: Date; undoUntil: Date }> {
    try {
      await this.checkRoot();
      if (segments.length === 0) throw new ApiError(400, "invalid_path", INVALID_PATH);
      this.refuseGenerated(segments);
      const r = await this.resolve(segments, { followLast: false });
      if (!r.entry) throw notFound();
      const now = Date.now();
      await removeEntry(this.drive, r.entry);
      return { at: new Date(now - 1), undoUntil: new Date(now + UNDO_WINDOW_MS) };
    } catch (e) {
      throw driveFailure(e);
    }
  }

  /** Brings back what `remove` deleted, as it was at `at` (only where the drive keeps history: Team files). */
  async undoRemove(segments: string[], at: Date): Promise<void> {
    try {
      await this.checkRoot();
      if (segments.length === 0) throw new ApiError(400, "invalid_path", INVALID_PATH);
      const now = Date.now();
      if (at.getTime() > now || now - at.getTime() > UNDO_WINDOW_MS)
        throw new ApiError(410, "undo_expired", "It can't be undone any more.");
      const r = await this.resolve(segments, { followLast: false });
      if (r.entry) throw new ApiError(409, "exists", `${segments.at(-1)} exists.`);
      await this.drive.restore(r.abs, at);
    } catch (e) {
      throw driveFailure(e);
    }
  }
}
