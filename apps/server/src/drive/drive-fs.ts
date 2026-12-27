import path from "node:path";
import { UnsafePathError, WorkspaceError } from "../workspace/errors.ts";
import type { DriveClient, DriveEntry } from "./client.ts";
import { removeEntry } from "./folders.ts";

/**
 * The session code's files on the drive (runners spec §7.7), with `SafeFs`'s method names where they overlap: every
 * read, write, move, copy and delete under `root` (an agent's drive folder) goes through the drive API with a token for
 * that folder. A read is `GET /v1/files`, a write `PUT`, a move `POST /v1/move` (server-side and atomic), and a tree
 * copy one server-side copy per file.
 *
 * The agent can write below `root` and can make links there. So, as `SafeFs` does on a local disk, every folder
 * between `root` and the target must be a real folder (a link throws `UnsafePathError`), and a link at the target
 * itself is never followed: it isn't read, written through, moved or copied, and it is deleted as a link.
 */
export class DriveFs {
  /** The drive with a token for `root`: `stat` and `list` are the given drive's own. */
  readonly drive: DriveClient;

  constructor(
    drive: DriveClient,
    readonly root: string,
  ) {
    this.drive = drive.within([root]);
  }

  /** `rel` as a drive path under the root; one that leaves the root throws. */
  abs(rel: string): string {
    const abs = path.posix.resolve(this.root, rel);
    const r = path.posix.relative(this.root, abs);
    if (!r || r.startsWith(".."))
      throw new WorkspaceError(`${rel} isn't a path inside ${this.root}.`);
    return abs;
  }

  /** Each folder between the root (exclusive) and `abs` (exclusive). */
  private chain(abs: string): string[] {
    const out: string[] = [];
    let cur = this.root;
    for (const part of path.posix.relative(this.root, path.posix.dirname(abs)).split("/")) {
      if (!part) continue;
      cur = `${cur}/${part}`;
      out.push(cur);
    }
    return out;
  }

  /** Checks the folders above `abs`: false when one is missing (nothing below it exists); a link or a file throws. */
  private async walk(abs: string): Promise<boolean> {
    for (const dir of this.chain(abs)) {
      const e = await this.drive.stat(dir);
      if (!e) return false;
      if (e.kind === "link") throw new UnsafePathError(dir);
      if (e.kind !== "dir") throw new WorkspaceError(`${dir} isn't a folder; move it away.`);
    }
    return true;
  }

  /** The entry itself (a link as a link) after checking the folders above it; undefined when it or one is missing. */
  async entry(rel: string): Promise<DriveEntry | undefined> {
    const abs = this.abs(rel);
    if (!(await this.walk(abs))) return undefined;
    return this.drive.stat(abs);
  }

  /** The file's text; undefined when it is missing, a link or a folder. */
  async readText(rel: string): Promise<string | undefined> {
    if ((await this.entry(rel))?.kind !== "file") return undefined;
    return (await this.drive.read(this.abs(rel)))?.body.toString("utf8");
  }

  /** Writes the file, creating its folders. A link in its place is replaced, never written through. */
  async writeText(rel: string, text: string | Buffer): Promise<void> {
    const e = await this.entry(rel);
    if (e?.kind === "dir") throw new WorkspaceError(`${this.abs(rel)} is a folder; move it away.`);
    if (e?.kind === "link") await this.drive.unlink(e.path);
    await this.drive.write(this.abs(rel), Buffer.isBuffer(text) ? text : Buffer.from(text));
  }

  /** A real folder's entries (links listed as links, never followed); none when it is missing or isn't a folder. */
  async list(rel: string): Promise<DriveEntry[]> {
    if ((await this.entry(rel))?.kind !== "dir") return [];
    return this.drive.list(this.abs(rel));
  }

  /**
   * Moves the file or folder at `from` to `to`, server-side and atomic. Both paths' folders are checked; a link at
   * `from` is refused, never moved. False when `from` doesn't exist.
   */
  async move(from: string, to: string): Promise<boolean> {
    const e = await this.entry(from);
    if (!e) return false;
    if (e.kind === "link") throw new WorkspaceError(`${e.path} is a link; not moved.`);
    await this.walk(this.abs(to));
    await this.drive.move(this.abs(from), this.abs(to));
    return true;
  }

  /** Copies the files under the folder `from` to `to`, one server-side copy per file. Links are never followed. */
  async copyTree(from: string, to: string): Promise<void> {
    for (const e of await this.list(from)) {
      const src = path.posix.join(from, e.name);
      const dest = path.posix.join(to, e.name);
      if (e.kind === "dir") await this.copyTree(src, dest);
      else if (e.kind === "file") {
        await this.walk(this.abs(dest));
        await this.drive.copy(e.path, this.abs(dest), { executable: e.executable });
      }
    }
  }

  /** Removes one file, or a link as a link. Missing is fine; a folder there fails (`removeTree`). */
  async remove(rel: string): Promise<void> {
    const e = await this.entry(rel);
    if (!e) return;
    if (e.kind === "dir") throw new WorkspaceError(`${e.path} is a folder.`);
    await removeEntry(this.drive, e);
  }

  /** Removes whatever is at `rel`: a folder with everything in it, a link as a link (never what it points at). */
  async removeTree(rel: string): Promise<void> {
    const e = await this.entry(rel);
    if (e) await removeEntry(this.drive, e);
  }

  /**
   * Makes `rel` a server link to `target`, an absolute drive path that must exist. One already pointing there is left
   * alone, another link is replaced, and anything else there fails.
   */
  async link(rel: string, target: string): Promise<void> {
    const e = await this.entry(rel);
    if (e && e.kind !== "link")
      throw new WorkspaceError(`${e.path} exists and isn't a link; move it away.`);
    if (e?.linkTarget === target) return;
    if (e) await this.drive.unlink(e.path);
    await this.drive.link(this.abs(rel), target);
  }

  /**
   * Creates the folder `rel` when it is missing. The drive has no plain folder create: the folder is made as a
   * history-off anchor, so call this only inside a history-off folder (a config folder), where it changes nothing.
   */
  async mkdirOff(rel: string): Promise<void> {
    const e = await this.entry(rel);
    if (e?.kind === "dir") return;
    if (e) throw new WorkspaceError(`${e.path} isn't a folder; move it away.`);
    await this.drive.setAnchor(this.abs(rel), "off");
  }
}
