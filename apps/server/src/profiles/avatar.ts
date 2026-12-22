import { createHash } from "node:crypto";
import type { DriveClient } from "../drive/client.ts";

/** U2 §15.3: an `avatar.svg` larger than this is treated as absent. */
export const MAX_AVATAR_BYTES = 256 * 1024;

const versionOf = (etag: string, size: number) =>
  `${createHash("sha256").update(etag).digest("hex").slice(0, 12)}-${size}`;

/**
 * `"<hash of the etag>-<size>"` of the avatar at `file` on the drive, or null when it is absent, not a regular file (a
 * link is never followed) or too large.
 */
export async function avatarStat(
  drive: DriveClient,
  file: string,
): Promise<{ version: string | null; tooLarge: boolean }> {
  const e = await drive.stat(file);
  if (e?.kind !== "file") return { version: null, tooLarge: false };
  const size = e.size ?? 0;
  if (size > MAX_AVATAR_BYTES) return { version: null, tooLarge: true };
  return { version: versionOf(e.etag, size), tooLarge: false };
}

/** The avatar's bytes; null when `avatarStat` would have no version, or the file grew past the cap before it was read. */
export async function readAvatar(
  drive: DriveClient,
  file: string,
): Promise<{ version: string; body: Buffer } | null> {
  const st = await avatarStat(drive, file);
  if (!st.version) return null;
  const f = await drive.read(file);
  if (!f || f.body.length > MAX_AVATAR_BYTES) return null;
  return { version: versionOf(f.etag, f.body.length), body: f.body };
}
