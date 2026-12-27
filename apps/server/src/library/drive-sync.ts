/**
 * Moving skill folders onto the drive (runners spec §7.4, §7.6): a GitHub skill is written once from a temporary
 * checkout, and a folder or host skill is mirrored from the server's disk. Nothing here follows a link: a link,
 * a device or a socket in a source is left out, and a name the mount rejects is left out too (the drive would refuse it).
 * A file over the drive's size limit is never left out: it refuses its whole skill, so no skill arrives incomplete.
 */
import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { DRIVE_MAX_BYTES, type DriveClient, DriveError } from "../drive/client.ts";
import { LIBRARY } from "../drive/layout.ts";
import { checkDriveName } from "../drive/names.ts";
import { listFiles } from "../drive/trees.ts";
import { ApiError } from "../errors.ts";

/** The pseudo source id the host skills folder (`~/.claude/skills`) is mirrored under. */
export const HOST_SOURCE = "host";

/** A source's folder on the drive: `/library/<source id>`. */
export const sourceFolder = (sourceId: string) => `${LIBRARY}/${sourceId}`;

/** What a GitHub source's install records, beside its skills: the commit written, and each executable's hash. */
const INSTALL_FILE = ".brownie-install.json";
export type Install = {
  commit: string;
  exec: Record<string, string>;
  /** The source's subpath is itself the one skill (its SKILL.md is at the subpath); absent in an older record. */
  one?: boolean;
};

export async function readInstall(drive: DriveClient, sourceId: string): Promise<Install | null> {
  const f = await drive.read(`${sourceFolder(sourceId)}/${INSTALL_FILE}`).catch(() => undefined);
  if (!f) return null;
  try {
    const v = JSON.parse(f.body.toString("utf8")) as Partial<Install>;
    if (typeof v.commit !== "string") return null;
    return {
      commit: v.commit,
      exec: v.exec ?? {},
      ...(typeof v.one === "boolean" ? { one: v.one } : {}),
    };
  } catch {
    return null;
  }
}

export async function writeInstall(
  drive: DriveClient,
  sourceId: string,
  install: Install,
): Promise<void> {
  await drive.write(
    `${sourceFolder(sourceId)}/${INSTALL_FILE}`,
    Buffer.from(JSON.stringify(install)),
  );
}

export type LocalFile = { rel: string; abs: string; executable: boolean; size: number };

/**
 * The regular files under `dir` (`.git` never), by relative path. A link is skipped, or (`strict`) refuses the tree;
 * so is anything that isn't a file or a folder.
 */
export async function localFiles(dir: string, strict = false): Promise<LocalFile[]> {
  const out: LocalFile[] = [];
  const walk = async (abs: string, rel: string): Promise<void> => {
    for (const e of (await readdir(abs, { withFileTypes: true })).sort((a, b) =>
      a.name < b.name ? -1 : 1,
    )) {
      if (e.name === ".git") continue;
      const a = path.join(abs, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(a, r);
      else if (e.isFile()) {
        const st = await lstat(a);
        out.push({ rel: r, abs: a, executable: (st.mode & 0o111) !== 0, size: st.size });
      } else if (strict) throw new Error(`${r} is not a file or folder.`);
    }
  };
  await walk(dir, "");
  return out;
}

const hash = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/** A skill holds a file the drive can't take: its add, update or mirror fails, naming the file. */
export const fileTooLarge = (skill: string, rel: string) =>
  new ApiError(
    400,
    "file_too_large",
    `${skill}/${rel} is over ${DRIVE_MAX_BYTES / 1024 / 1024} MB, the drive's limit.`,
  );

const nameRefused = (e: unknown) => e instanceof DriveError && e.status === 400;
const tooLarge = (e: unknown) => e instanceof DriveError && e.status === 413;

const driveNameOk = (rel: string) => {
  try {
    checkDriveName(rel);
    return true;
  } catch {
    return false;
  }
};

/**
 * The files of skill folder `dir` the drive would be sent: a name it rejects is left out. Throws `fileTooLarge` (naming
 * `skill`) for a file over the drive's limit, so a caller can check every skill before writing any.
 */
export async function filesToWrite(
  dir: string,
  skill: string,
  strict = false,
): Promise<LocalFile[]> {
  const files = (await localFiles(dir, strict)).filter((f) => driveNameOk(f.rel));
  const big = files.find((f) => f.size > DRIVE_MAX_BYTES);
  if (big) throw fileTooLarge(skill, big.rel);
  return files;
}

/**
 * Writes the local folder's files to skill folder `folder` on the drive (its last segment names the skill) and returns
 * the executables' hashes by relative path. A name the drive rejects is left out; a file too large for it refuses the
 * whole folder before anything is written (or, should the drive refuse one the size check let through, fails there).
 * `strict` makes a link or special file an error too.
 */
export async function writeLocalFolder(
  drive: DriveClient,
  dir: string,
  folder: string,
  strict = false,
): Promise<{ written: Set<string>; exec: Record<string, string> }> {
  const skill = path.posix.basename(folder);
  const written = new Set<string>();
  const exec: Record<string, string> = {};
  for (const f of await filesToWrite(dir, skill, strict)) {
    const body = await readFile(f.abs);
    try {
      await drive.write(`${folder}/${f.rel}`, body, { executable: f.executable });
    } catch (e) {
      if (tooLarge(e)) throw fileTooLarge(skill, f.rel);
      if (nameRefused(e)) continue;
      throw e;
    }
    written.add(f.rel);
    if (f.executable) exec[f.rel] = hash(body);
  }
  return { written, exec };
}

/** Makes `folder` on the drive hold exactly the local folder's files: written, then the ones that vanished removed. */
export async function mirrorFolder(drive: DriveClient, dir: string, folder: string): Promise<void> {
  const { written } = await writeLocalFolder(drive, dir, folder);
  for (const rel of await listFiles(drive, folder))
    if (!written.has(rel)) await drive.remove(`${folder}/${rel}`);
}

/** A cheap fingerprint of a local folder (names, sizes, mtimes, modes), so an unchanged one isn't written again. */
export async function folderSignature(dir: string): Promise<string> {
  const parts: string[] = [];
  for (const f of await localFiles(dir).catch(() => [])) {
    const st = await lstat(f.abs).catch(() => undefined);
    if (st) parts.push(`${f.rel}\0${st.size}\0${Math.trunc(st.mtimeMs)}\0${st.mode}`);
  }
  return createHash("sha256").update(parts.join("\n")).digest("hex");
}
