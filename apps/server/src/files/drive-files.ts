import path from "node:path";
import { Readable } from "node:stream";
import {
  type FileEntry,
  type FileView,
  type FolderListing,
  MAX_TEXT_BYTES,
  needsRepair,
  type OpenFile,
  type SavedFile,
  type UploadedFile,
} from "@brownie/shared";
import { ACL_TIMEOUT_MS, isFolder } from "../drive/acl-sync.ts";
import {
  callFailure,
  DRIVE_NAME_REFUSED,
  DRIVE_TOO_LARGE,
  type DriveClient,
  type DriveEntry,
  DriveError,
  noAnswer,
} from "../drive/client.ts";
import { removeEntry } from "../drive/folders.ts";
import {
  ACCOUNTS,
  AGY_TOKEN_FILE,
  EVERYONE,
  isGeneratedFile,
  isGuardPath,
  SHARED,
} from "../drive/layout.ts";
import { checkDriveName } from "../drive/names.ts";
import { ApiError } from "../errors.ts";
import { fileHash } from "../profiles/profile-index.ts";
import { type ImageMime, sniffType } from "../uploads/sniff.ts";
import { MAX_UPLOAD_BYTES } from "../uploads/store.ts";

export const MAX_LIST_ENTRIES = 1000;

/** How long after a delete the undo is accepted. */
export const UNDO_WINDOW_MS = 30_000;

const MAX_LINK_HOPS = 16;
const CREDENTIAL_MESSAGE = "This file holds a credential and is never shown.";
const GENERATED_MESSAGE = "Brownie writes this file. Change it in Configure.";
const INVALID_PATH = "That isn't a valid path.";
const OUTSIDE_MESSAGE = "This link leads outside these files.";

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

/** `<…>/.agy-home[-<session>]/antigravity-cli/antigravity-oauth-token-unified`. */
const AGY_TOKEN_LINK = new RegExp(
  `(^|/)\\.agy-home[^/]*/${AGY_TOKEN_FILE.replaceAll(".", "\\.")}$`,
);

/**
 * A drive path that holds a credential: a ChatGPT `auth.json` link in a Codex home, Antigravity's token link in an agy
 * home (T-23 spec §16 M7: `.agy-home*` + `AGY_TOKEN_FILE`, a link or the plain file agy's refresh leaves), or anything
 * under the accounts.
 */
export const isCredentialPath = (p: string): boolean =>
  p === ACCOUNTS ||
  p.startsWith(`${ACCOUNTS}/`) ||
  /(^|\/)\.codex-home[^/]*\/auth\.json$/.test(p) ||
  AGY_TOKEN_LINK.test(p);

/** `p` is `dir` or below it. */
const within = (p: string, dir: string) => p === dir || p.startsWith(`${dir}/`);

/**
 * A drive's failure as the API's answer: its own messages reach the person, never a 500. The failure stays its cause,
 * which says whether a change may still land (`mayLand`).
 */
export function driveFailure(e: unknown): unknown {
  return e instanceof DriveError ? Object.assign(apiAnswer(e), { cause: e }) : e;
}

function apiAnswer(e: DriveError): ApiError {
  switch (e.code) {
    case "name_refused":
      return new ApiError(422, "name_refused", DRIVE_NAME_REFUSED);
    case "too_large":
      return new ApiError(413, "too_large", DRIVE_TOO_LARGE);
    case "outside_folder":
      return linkOutside();
    case "forbidden":
      return new ApiError(403, "forbidden", e.message);
    case "not_found":
      return new ApiError(404, "path_not_found", "Nothing at this path.");
    default:
      return new ApiError(502, "drive_error", e.message);
  }
}

/**
 * The body as it streams, refused with the drive's own too-large error once it passes the drive's limit: the server
 * counts itself rather than trusting the drive to refuse mid-stream. `count` hears the bytes so far.
 */
async function* capped(
  body: AsyncIterable<Buffer>,
  limit: number,
  count: (bytes: number) => void,
): AsyncIterable<Buffer> {
  let n = 0;
  for await (const chunk of body) {
    n += chunk.length;
    count(n);
    if (n > limit) throw new DriveError(413, "too_large", DRIVE_TOO_LARGE);
    yield chunk;
  }
}

/** A file's bytes: those of the file at a path, or of one of its versions. */
export type FileContent = {
  size: number;
  /** From the start, a new stream each time. Rejects when nothing is there any more. */
  stream: () => Promise<NodeJS.ReadableStream>;
};

/** What `drive` has at the path. */
const contentAt = (drive: DriveClient, abs: string, size: number): FileContent => ({
  size,
  stream: async () => {
    const s = await drive.readStream(abs);
    if (!s) throw notFound();
    return s.body;
  },
});

/** The first bytes of a file, up to one text's limit; the rest is never read. */
async function readHead(file: FileContent): Promise<Buffer> {
  const bytes = Math.min(file.size, MAX_TEXT_BYTES);
  if (bytes <= 0) return Buffer.alloc(0);
  const body = await file.stream();
  const chunks: Buffer[] = [];
  let n = 0;
  try {
    for await (const c of body as AsyncIterable<Buffer | string>) {
      const b = Buffer.from(c);
      chunks.push(b);
      n += b.length;
      if (n >= bytes) {
        (body as { destroy?: () => void }).destroy?.();
        break;
      }
    }
  } catch (e) {
    throw callFailure(e);
  }
  return Buffer.concat(chunks).subarray(0, bytes);
}

/** What the browser shows for a file's bytes. */
export async function fileView(file: FileContent): Promise<FileView> {
  const download = { kind: "file" as const, tooLarge: false };
  if (file.size === 0) return { kind: "text", content: "", hash: fileHash(Buffer.alloc(0)) };
  const head = await readHead(file);
  const sniffed = sniffType(head);
  if (!("kind" in sniffed)) return download;
  if (sniffed.kind === "image")
    return { kind: "image", mime: sniffed.mime, width: sniffed.width, height: sniffed.height };
  if (file.size > MAX_TEXT_BYTES) return { kind: "file", tooLarge: true };
  if (sniffed.kind === "text")
    return { kind: "text", content: head.toString("utf8"), hash: fileHash(head) };
  return download;
}

/** A file's bytes to send under this name. */
export async function rawFile(file: FileContent, name: string): Promise<RawFile> {
  const sniffed = sniffType(await readHead(file));
  const image = "kind" in sniffed && sniffed.kind === "image" ? sniffed.mime : undefined;
  const meta = { size: file.size, name, ...(image ? { image } : {}) };
  return file.size === 0 ? meta : { ...meta, stream: (await file.stream()) as Readable };
}

export const notFound = () => new ApiError(404, "path_not_found", "Nothing at this path.");
const linkOutside = () => new ApiError(403, "link_outside", OUTSIDE_MESSAGE);
const unreachable = (cause?: unknown) =>
  Object.assign(
    new ApiError(
      503,
      "files_unreachable",
      "The files here can't be reached right now. Try again in a few minutes.",
    ),
    { cause },
  );
/** Resolves when `job` does, or after the limit on a look, whichever is first; `job` goes on either way. */
async function awaitBriefly(job: Promise<void>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ACL_TIMEOUT_MS);
  });
  try {
    await Promise.race([job, limit]);
  } finally {
    clearTimeout(timer);
  }
}
export const notAFile = () => new ApiError(422, "not_a_file", "That's a folder, not a file.");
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

/** The folder that is browsed: an agent's own, or a shared one (a project's or Everyone's). */
export type FileRootSpec =
  | { kind: "agent"; path: string }
  | {
      kind: "shared";
      path: string;
      /** The folder's stored id on the drive; null: not known yet. */
      folderId: string | null;
      /** Something else is at the folder's place (`AclSync.blocked`). */
      blocked(): boolean;
      /** Told that the folder isn't at its place; resolves once that was looked into (`AclSync.putBack`). */
      away(): Promise<void>;
    };

/** What a path is resolved for: a write or a delete never goes through a link that leaves the browsed folder. */
type Access = "read" | "write";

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
 * A folder of the drive as the file browser sees it: an agent's own folder, or a shared one (a project's or Everyone's).
 * Paths are looked up and listed with the admin token. What is opened uses a token for the folder (and Everyone's, from
 * an agent's), and what is changed uses one for the folder only. A shared folder is used only while the one at its path
 * has the stored id (projects spec §2.3): otherwise, or without an answer from the drive, every call is
 * `files_unreachable`, and `files_blocked` while something else is known to be at its place.
 *
 * Unlike every other reader it follows links (the browser is for signed-in humans only), but only where the browsed
 * folder may lead: anywhere inside it, and from an agent's folder into Everyone's to read. A link to anywhere else
 * (another agent's folder, a project's, the server's own roots) is refused, and a write or a delete never goes through a
 * link that leaves the folder. A ChatGPT sign-in is never shown, however it is reached. A home volume has no drive path,
 * so it can't be browsed.
 */
export class DriveFiles {
  private readonly root: string;
  /** What files are opened with. */
  private readonly reader: DriveClient;
  /** What changes go through, and the read that a save compares with. */
  private readonly writer: DriveClient;

  constructor(
    drive: DriveClient,
    private readonly spec: FileRootSpec,
    /** `drive.as(<person>)` where the drive should name who made the changes. */
    writer: DriveClient = drive,
    /** What paths are looked up and listed with: for a shared folder, a client whose calls each have a limit. */
    private readonly looker: DriveClient = drive,
  ) {
    this.root = spec.path;
    this.reader = drive.within(this.isShared ? [this.root] : [this.root, EVERYONE]);
    this.writer = writer.within([this.root]);
  }

  private get isShared(): boolean {
    return this.spec.kind === "shared";
  }

  /** Set on what an agent's folder reaches through a link into Everyone's: read-only, with its path in Everyone. */
  private linked(abs: string): { readOnly: "link"; everyonePath: string } | undefined {
    if (this.isShared || within(abs, this.root)) return undefined;
    return { readOnly: "link", everyonePath: abs.slice(EVERYONE.length + 1) };
  }

  /** `p` is in a project's folder other than the browsed one: nothing about it is answered. */
  private inOtherProject(p: string): boolean {
    return p !== SHARED && within(p, SHARED) && !within(p, EVERYONE) && !within(p, this.root);
  }

  /**
   * Runs before every read and every change. Throws 404 workspace_deleted when an agent's folder isn't there. A shared
   * folder that isn't at its place is told to `away`; a drive that doesn't answer says nothing about the folder. `sure`:
   * waits up to 10 s to know whether that folder needs repair, for a change that isn't offered a second time.
   */
  private async checkRoot(o: { sure?: boolean } = {}): Promise<void> {
    const { spec } = this;
    if (spec.kind === "shared") {
      const refuseBlocked = () => {
        if (spec.blocked())
          throw new ApiError(409, "files_blocked", needsRepair(path.posix.basename(spec.path)));
      };
      refuseBlocked();
      if (isFolder(await this.looker.stat(spec.path), spec.folderId)) return;
      const looked = spec.away();
      if (o.sure) {
        await awaitBriefly(looked);
        refuseBlocked();
      }
      throw unreachable();
    }
    if ((await this.looker.stat(this.root))?.kind !== "dir")
      throw new ApiError(404, "workspace_deleted", "This agent's workspace no longer exists.");
  }

  /** What was just written. In a shared folder it is saved, whatever becomes of this look. */
  async written(abs: string): Promise<DriveEntry | undefined> {
    try {
      return await this.looker.stat(abs);
    } catch (e) {
      if (this.isShared && e instanceof DriveError) return undefined;
      throw e;
    }
  }

  /** `driveFailure`, and in a shared folder a drive that didn't answer is `files_unreachable`. */
  failure(e: unknown): unknown {
    return this.isShared && noAnswer(e) ? unreachable(e) : driveFailure(e);
  }

  /**
   * Where the segments lead, once the folder is known to be at its place: for what works with a file's history. `sure`
   * as in `checkRoot`.
   */
  async find(segments: string[], access: Access, o: { sure?: boolean } = {}): Promise<Resolved> {
    await this.checkRoot(o);
    return this.resolve(segments, access);
  }

  private refuseCredential(p: string): void {
    if (isCredentialPath(p)) throw new ApiError(403, "credential_protected", CREDENTIAL_MESSAGE);
  }

  /** Where a link may lead: inside the browsed folder, and from an agent's folder into Everyone's to read. */
  private reachable(p: string, access: Access): boolean {
    if (isGuardPath(p)) return false;
    if (within(p, this.root)) return true;
    return access === "read" && !this.isShared && within(p, EVERYONE);
  }

  /**
   * The generated flag of a drive path (relative to the agent's folder): such a file is shown, never saved. Checked
   * where the path really is, so a link to a generated file is one too.
   */
  private isGenerated(abs: string): boolean {
    return (
      !this.isShared && within(abs, this.root) && isGeneratedFile(abs.slice(this.root.length + 1))
    );
  }

  /** A path that is a generated file as asked, or where it really is, is never changed. */
  private refuseGenerated(segments: string[], abs?: string): void {
    if (this.isGenerated(`${this.root}/${segments.join("/")}`) || (abs && this.isGenerated(abs)))
      throw new ApiError(403, "generated_file", GENERATED_MESSAGE);
  }

  /** A link's target as a normalized absolute drive path (a relative one is read from the link's own folder). */
  private target(link: DriveEntry): string {
    return path.posix.resolve(path.posix.dirname(link.path), link.linkTarget ?? "");
  }

  /**
   * What a link leads to in the end. Its target is walked one part at a time, because the drive itself follows a link
   * in the middle of a path: each one is followed and checked here like the first. `hops` counts the links of the
   * whole walk. Today the drive stores a link's direct target, not a path through another link; this doesn't rely on that.
   */
  private async follow(
    link: DriveEntry,
    access: Access,
    hops: { n: number },
  ): Promise<{ abs: string; entry: DriveEntry | undefined }> {
    if (++hops.n > MAX_LINK_HOPS) throw new ApiError(422, "fs_error", "Too many links");
    const check = (p: string) => {
      this.refuseCredential(p);
      if (!this.reachable(p, access)) throw linkOutside();
    };
    const to = this.target(link);
    check(to);
    let abs = within(to, this.root) ? this.root : EVERYONE;
    let entry = await this.looker.stat(abs);
    for (const part of to.slice(abs.length).split("/").filter(Boolean)) {
      abs = `${abs}/${part}`;
      check(abs);
      // Below a missing folder nothing exists; the path is still built.
      if (entry) entry = await this.looker.stat(abs);
      if (entry?.kind === "link") ({ abs, entry } = await this.follow(entry, access, hops));
    }
    return { abs, entry };
  }

  /**
   * Walks the segments from the root, following every link (a file's or a folder's) up to a bound, and checking each
   * step: a credential is refused at the path as asked and again at where a link leads, and a link may only lead where
   * the browsed folder reaches for `access`.
   */
  private async resolve(
    segments: string[],
    access: Access,
    o: { followLast?: boolean } = {},
  ): Promise<Resolved> {
    const followLast = o.followLast ?? true;
    let cur = this.root;
    const hops = { n: 0 };
    let linkTarget: string | undefined;
    let brokenLink = false;
    let missing = false;
    let entry: DriveEntry | undefined =
      segments.length === 0 ? await this.looker.stat(cur) : undefined;
    for (const [i, seg] of segments.entries()) {
      const last = i === segments.length - 1;
      cur = `${cur === "/" ? "" : cur}/${seg}`;
      this.refuseCredential(cur);
      // A shared folder's guard isn't there for people, and nothing can take its name.
      if (isGuardPath(cur))
        throw access === "read"
          ? notFound()
          : new ApiError(422, "name_refused", DRIVE_NAME_REFUSED);
      // Below a missing folder nothing exists; the path is still built, so a save can name where it would go.
      if (missing) {
        entry = undefined;
        continue;
      }
      entry = await this.looker.stat(cur);
      if (entry?.kind === "link" && (!last || followLast)) {
        if (last) linkTarget = entry.linkTarget ?? undefined;
        ({ abs: cur, entry } = await this.follow(entry, access, hops));
        if (!entry && last) brokenLink = true;
      }
      if (!entry) missing = true;
    }
    return { abs: cur, entry, ...(linkTarget !== undefined ? { linkTarget } : {}), brokenLink };
  }

  /**
   * A folder's rows. A link is listed as what it points at; a broken link has no size. A link that leads where the
   * browser doesn't follow is listed as a file and nothing of its target is read.
   */
  async list(segments: string[]): Promise<FolderListing> {
    try {
      await this.checkRoot();
      const r = await this.resolve(segments, "read");
      if (segments.length > 0) {
        if (!r.entry) throw notFound();
        if (r.entry.kind !== "dir") throw new ApiError(422, "not_a_folder", "That isn't a folder.");
      }
      const found = await this.looker.list(r.abs);
      // In a shared folder that left its place since the check, every folder lists as empty too.
      if (this.isShared && found.length === 0) await this.checkRoot();
      const dirents = found.filter((e) => !isGuardPath(e.path));
      const rows = await Promise.all(
        dirents.map(async (d): Promise<FileEntry & { sort: number }> => {
          if (d.kind === "link") {
            const info = await this.follow(d, "read", { n: 0 }).then(
              (to) => to.entry,
              (e) => {
                if (this.isShared && noAnswer(e)) throw e;
                return e instanceof ApiError
                  ? { kind: "file" as const, size: null, modifiedAt: "" }
                  : undefined;
              },
            );
            const kind: FileEntry["kind"] = info
              ? info.kind === "dir"
                ? "folder"
                : "file"
              : "broken";
            return {
              name: d.name,
              kind,
              isLink: true,
              ...(d.linkTarget !== null && !this.inOtherProject(this.target(d))
                ? { linkTarget: d.linkTarget }
                : {}),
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
        ...this.linked(r.abs),
        entries: rows.slice(0, MAX_LIST_ENTRIES).map(({ sort: _sort, ...e }) => e),
        total: rows.length,
      };
    } catch (e) {
      throw this.failure(e);
    }
  }

  /** What the browser shows for a path. Reads at most one cap's worth of a file. */
  async open(segments: string[]): Promise<OpenFile> {
    try {
      await this.checkRoot();
      const r = await this.resolve(segments, "read");
      if (!r.entry) throw notFound();
      const size = r.entry.size ?? 0;
      const base = {
        path: segments.join("/"),
        ...(r.linkTarget !== undefined ? { linkTarget: r.linkTarget } : {}),
        size,
        modifiedAt: r.entry.modifiedAt || epoch(),
        ...this.linked(r.abs),
        // A generated file is in the agent's own folder, so never a linked one.
        ...(this.isGenerated(r.abs) ? { readOnly: "generated" as const } : {}),
      };
      if (r.entry.kind === "dir") return { ...base, view: { kind: "folder" } };
      if (r.entry.kind !== "file") return { ...base, view: { kind: "file", tooLarge: false } };
      return { ...base, view: await fileView(contentAt(this.reader, r.abs, size)) };
    } catch (e) {
      throw this.failure(e);
    }
  }

  /** A file for download or inline preview, streamed from the drive. */
  async raw(segments: string[]): Promise<RawFile> {
    try {
      await this.checkRoot();
      const r = await this.resolve(segments, "read");
      if (!r.entry) throw notFound();
      if (r.entry.kind === "dir") throw notAFile();
      if (r.entry.kind !== "file")
        throw new ApiError(422, "not_a_regular_file", "Only regular files can be downloaded.");
      const content = contentAt(this.reader, r.abs, r.entry.size ?? 0);
      return await rawFile(content, segments.at(-1) ?? "");
    } catch (e) {
      throw this.failure(e);
    }
  }

  /** A new file's folder must exist already (the browser never creates one by saving); the root always does. */
  private async requireFolder(abs: string): Promise<void> {
    const folder = path.posix.dirname(abs);
    if (folder === this.root) return;
    if ((await this.looker.stat(folder))?.kind !== "dir")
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
      const r = await this.resolve(segments, "write");
      this.refuseGenerated(segments, r.abs);
      if (r.brokenLink) throw new ApiError(422, "fs_error", "The link's target is missing");
      if (r.entry && r.entry.kind !== "file") throw notRegularFile();
      checkDriveName(r.abs);
      if (!r.entry) await this.requireFolder(r.abs);
      // The conditional write is the lock: a writer that got in since the read makes it fail with 412.
      const cur = await this.writer.read(r.abs);
      const current = cur ? fileHash(cur.body) : null;
      if (current !== baseHash) throw this.changed(current);
      try {
        await this.writer.write(r.abs, content, cur ? { ifMatch: cur.etag } : { ifNoneMatch: "*" });
      } catch (e) {
        if (e instanceof DriveError && e.status === 412)
          throw this.changed(await this.currentHash(r.abs));
        throw e;
      }
      const written = await this.written(r.abs);
      return {
        hash: fileHash(content),
        size: content.length,
        modifiedAt: written?.modifiedAt || new Date().toISOString(),
      };
    } catch (e) {
      throw this.failure(e);
    }
  }

  private changed(currentHash: string | null) {
    return new ApiError(409, "changed_on_disk", "This file changed on disk since you opened it.", {
      currentHash,
    });
  }

  private async currentHash(abs: string): Promise<string | null> {
    const cur = await this.writer.read(abs);
    return cur ? fileHash(cur.body) : null;
  }

  /**
   * Puts a file's bytes (a stream, so a big one is never held) at the path. One already there is an `exists`
   * answer unless `replace` says so. A stream over the drive's limit is cut off here with the drive's too-large
   * answer; the drive's name rules answer for themselves. A body that fails is the failure, not the drive's.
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
      const r = await this.resolve(segments, "write");
      this.refuseGenerated(segments, r.abs);
      if (r.brokenLink) throw new ApiError(422, "fs_error", "The link's target is missing");
      if (r.entry?.kind === "dir")
        throw new ApiError(422, "not_a_regular_file", "That's a folder, not a file.");
      if (r.entry && !o.replace) throw new ApiError(409, "exists", `${segments.at(-1)} exists.`);
      checkDriveName(r.abs);
      if (!r.entry) await this.requireFolder(r.abs);
      let sent = Buffer.isBuffer(body) ? body.length : 0;
      const count = (bytes: number) => {
        sent = bytes;
      };
      let broken: { error: unknown } | undefined;
      // By hand: a `try` around a `for await` would also catch what a lost drive throws into the stream.
      async function* heard(from: AsyncIterable<Buffer>): AsyncIterable<Buffer> {
        const it = from[Symbol.asyncIterator]();
        for (;;) {
          const next = await it.next().catch((error: unknown) => {
            broken = { error };
            throw error;
          });
          if (next.done) return;
          yield next.value;
        }
      }
      await this.writer
        .write(
          r.abs,
          Buffer.isBuffer(body)
            ? body
            : Readable.from(capped(heard(body), MAX_UPLOAD_BYTES, count)),
          r.entry && o.replace ? {} : { ifNoneMatch: "*" },
        )
        .catch((e) => {
          if (broken) throw broken.error;
          if (e instanceof DriveError && e.status === 412)
            throw new ApiError(409, "exists", `${segments.at(-1)} exists.`);
          throw e;
        });
      const written = await this.written(r.abs);
      return {
        path: segments.join("/"),
        size: written?.size ?? sent,
        modifiedAt: written?.modifiedAt || new Date().toISOString(),
      };
    } catch (e) {
      throw this.failure(e);
    }
  }

  /**
   * Makes a folder. The drive has no plain folder create, so the folder is made as an anchor that keeps the history
   * of the place it is in: on in a shared folder, off in an agent's folder.
   */
  async mkdir(segments: string[]): Promise<{ path: string }> {
    try {
      await this.checkRoot();
      if (segments.length === 0) throw new ApiError(400, "invalid_path", INVALID_PATH);
      this.refuseGenerated(segments);
      const r = await this.resolve(segments, "write");
      checkDriveName(r.abs);
      if (r.entry || r.brokenLink) throw new ApiError(409, "exists", `${segments.at(-1)} exists.`);
      await this.requireFolder(r.abs);
      await this.writer.setAnchor(r.abs, this.isShared ? "on" : "off");
      return { path: segments.join("/") };
    } catch (e) {
      throw this.failure(e);
    }
  }

  /**
   * Deletes a file, a link (as a link, never what it points at) or a folder with everything in it. A file's or a
   * folder's answer carries its undo: `at`, the moment before it, is what `undoRemove` restores to, accepted until
   * `undoUntil`. A link's has none: the drive keeps no history of a link, so it can't be brought back.
   */
  async remove(segments: string[]): Promise<{ undo: { at: Date; undoUntil: Date } | null }> {
    try {
      await this.checkRoot();
      if (segments.length === 0) throw new ApiError(400, "invalid_path", INVALID_PATH);
      this.refuseGenerated(segments);
      const r = await this.resolve(segments, "write", { followLast: false });
      this.refuseGenerated(segments, r.abs);
      if (!r.entry) throw notFound();
      const now = Date.now();
      await removeEntry(this.writer, r.entry);
      if (r.entry.kind === "link") return { undo: null };
      return { undo: { at: new Date(now - 1), undoUntil: new Date(now + UNDO_WINDOW_MS) } };
    } catch (e) {
      throw this.failure(e);
    }
  }

  /** Brings back what `remove` deleted, as it was at `at`: only where the drive keeps history, in a shared folder. */
  async undoRemove(segments: string[], at: Date): Promise<void> {
    try {
      await this.checkRoot({ sure: true });
      if (segments.length === 0) throw new ApiError(400, "invalid_path", INVALID_PATH);
      const now = Date.now();
      if (at.getTime() > now || now - at.getTime() > UNDO_WINDOW_MS)
        throw new ApiError(410, "undo_expired", "It can't be undone any more.");
      const r = await this.resolve(segments, "write", { followLast: false });
      if (r.entry) throw new ApiError(409, "exists", `${segments.at(-1)} exists.`);
      await this.writer.restore(r.abs, at);
    } catch (e) {
      throw this.failure(e);
    }
  }
}
