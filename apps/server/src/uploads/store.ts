import { createHash } from "node:crypto";
import { type DriveClient, DriveError, isOutsideFolder } from "../drive/client.ts";
import { agentFolder, agentFolderOf } from "../drive/layout.ts";
import { type Refusal, type Sniffed, Sniffer } from "./sniff.ts";

/** The drive's per-file limit (runners spec §7.1): an upload is a file on the drive, so the drive's limit is its cap. */
export const MAX_UPLOAD_BYTES = 72 * 1024 * 1024;
const STORED = /^[A-Za-z0-9._-]+$/;

export class UploadTooLargeError extends Error {
  constructor(readonly limit: number) {
    super(`The file is larger than ${Math.round(limit / 1024 / 1024)} MB.`);
    this.name = "UploadTooLargeError";
  }
}
export class UploadExistsError extends Error {
  constructor(path: string) {
    super(`${path} already exists.`);
    this.name = "UploadExistsError";
  }
}

/** An upload's folder on the drive: the workspace owner's `uploads/`. */
export const uploadsFolder = (ownerRef: string) => `${agentFolder(ownerRef)}/uploads`;
/** An upload's drive path. */
export const uploadPath = (ownerRef: string, stored: string) =>
  `${uploadsFolder(ownerRef)}/${stored}`;

function checkStored(name: string): void {
  if (!STORED.test(name) || name.includes("..") || name.startsWith("."))
    throw new Error(`${name} isn't a stored upload name.`);
}

export type Written = { path: string; bytes: number; sha256: string; sniffed: Sniffed };

/**
 * Uploads on the drive (runners spec §7.7): `/agents/<owner ref>/uploads/<stored>`, written, read and deleted with a
 * token for the agent's folder. A name never clashes silently (`If-None-Match`), and the agent's ACL keeps other agents
 * out. The file is counted, hashed and sniffed as it streams in, and written once complete.
 */
export class UploadStore {
  constructor(private readonly drive: DriveClient) {}

  /** The drive with a token for the agent's folder that `path` is in. */
  private inFolderOf(path: string): DriveClient {
    return this.drive.within([agentFolderOf(path)]);
  }

  /**
   * Streams `source` (over `limit` throws `UploadTooLargeError`), then writes it as `<owner's uploads>/<storedName>`. A
   * refused type returns the refusal and nothing is written. A name that exists throws `UploadExistsError`; the drive's
   * own size limit surfaces as its `DriveError` (413).
   */
  async write(
    ownerRef: string,
    source: AsyncIterable<Buffer | Uint8Array>,
    o: { storedName: string; limit?: number },
  ): Promise<Written | Refusal> {
    checkStored(o.storedName);
    const limit = o.limit ?? MAX_UPLOAD_BYTES;
    const sniffer = new Sniffer();
    const hash = createHash("sha256");
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of source) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buf.length;
      if (bytes > limit) throw new UploadTooLargeError(limit);
      sniffer.push(buf);
      hash.update(buf);
      chunks.push(buf);
    }
    const sniffed = sniffer.finish();
    if ("status" in sniffed) return sniffed;
    const path = uploadPath(ownerRef, o.storedName);
    try {
      await this.inFolderOf(path).write(path, Buffer.concat(chunks), { ifNoneMatch: "*" });
    } catch (err) {
      if (err instanceof DriveError && err.status === 412) throw new UploadExistsError(path);
      throw err;
    }
    return { path, bytes, sha256: hash.digest("hex"), sniffed };
  }

  /** The file's bytes if it is in the agent's folder and still of `expected` size and sha256; else undefined. */
  async read(
    path: string,
    expected: { bytes: number; sha256: string },
  ): Promise<Buffer | undefined> {
    const f = await this.inFolderOf(path)
      .read(path)
      .catch((err: unknown) => {
        if (isOutsideFolder(err)) return undefined;
        throw err;
      });
    if (!f || f.body.length !== expected.bytes) return undefined;
    if (createHash("sha256").update(f.body).digest("hex") !== expected.sha256) return undefined;
    return f.body;
  }

  /** Deletes the file; missing is fine. */
  async remove(path: string): Promise<void> {
    await this.inFolderOf(path).remove(path);
  }

  /**
   * Housekeeping (review M2): files in the owner's `uploads/` that no row references: an upload's file older than
   * `orphanBefore` whose id isn't in `known`. Names Brownie didn't make are left alone. Returns how many were deleted.
   */
  async sweepFiles(
    ownerRef: string,
    o: { known: Set<string>; orphanBefore: Date },
  ): Promise<number> {
    let n = 0;
    const folder = uploadsFolder(ownerRef);
    const drive = this.inFolderOf(folder);
    for (const e of await drive.list(folder)) {
      if (e.kind !== "file") continue;
      const id = /^\d{8}-([0-9a-f-]{36})-/.exec(e.name)?.[1];
      if (!id || o.known.has(id)) continue;
      if (new Date(e.modifiedAt) >= o.orphanBefore) continue;
      await drive.remove(e.path);
      n++;
    }
    return n;
  }
}
