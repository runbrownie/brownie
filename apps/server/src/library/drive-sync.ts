/**
 * Moving skill folders onto the drive (runners spec §7.4, §7.6): a GitHub skill is written once from a temporary
 * checkout, and a folder or host skill is mirrored from the server's disk. Nothing here follows a link: a link,
 * a device or a socket in a source is left out, and a name the mount rejects is left out too (the drive would refuse it).
 */
import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { type DriveClient, DriveError } from "../drive/client.ts";
import { LIBRARY } from "../drive/layout.ts";
import { checkDriveName } from "../drive/names.ts";
import { listFiles } from "../drive/trees.ts";

/** The pseudo source id the host skills folder (`~/.claude/skills`) is mirrored under. */
export const HOST_SOURCE = "host";

/** A source's folder on the drive: `/library/<source id>`. */
export const sourceFolder = (sourceId: string) => `${LIBRARY}/${sourceId}`;

/** What a GitHub source's install records, beside its skills: the commit written, and each executable's hash. */
const INSTALL_FILE = ".brownie-install.json";
export type Install = { commit: string; exec: Record<string, string> };

export async function readInstall(drive: DriveClient, sourceId: string): Promise<Install | null> {
  const f = await drive.read(`${sourceFolder(sourceId)}/${INSTALL_FILE}`).catch(() => undefined);
  if (!f) return null;
  try {
    const v = JSON.parse(f.body.toString("utf8")) as Partial<Install>;
    return typeof v.commit === "string" ? { commit: v.commit, exec: v.exec ?? {} } : null;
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

export type LocalFile = { rel: string; abs: string; executable: boolean };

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
      else if (e.isFile())
        out.push({ rel: r, abs: a, executable: ((await lstat(a)).mode & 0o111) !== 0 });
      else if (strict) throw new Error(`${r} is not a file or folder.`);
    }
  };
  await walk(dir, "");
  return out;
}

const hash = (b: Buffer) => createHash("sha256").update(b).digest("hex");

const refused = (e: unknown) => e instanceof DriveError && (e.status === 400 || e.status === 413);

/**
 * Writes the local folder's files to `folder` on the drive and returns the executables' hashes by relative path. A file
 * the drive refuses (a rejected name, too large) is left out; `strict` makes a link or special file an error instead.
 */
export async function writeLocalFolder(
  drive: DriveClient,
  dir: string,
  folder: string,
  strict = false,
): Promise<{ written: Set<string>; exec: Record<string, string> }> {
  const written = new Set<string>();
  const exec: Record<string, string> = {};
  for (const f of await localFiles(dir, strict)) {
    try {
      checkDriveName(f.rel);
    } catch {
      continue;
    }
    const body = await readFile(f.abs);
    try {
      await drive.write(`${folder}/${f.rel}`, body);
    } catch (e) {
      if (refused(e)) continue;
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

/** A cheap fingerprint of a local folder (names, sizes, mtimes), so an unchanged one isn't written again. */
export async function folderSignature(dir: string): Promise<string> {
  const parts: string[] = [];
  for (const f of await localFiles(dir).catch(() => [])) {
    const st = await lstat(f.abs).catch(() => undefined);
    if (st) parts.push(`${f.rel}\0${st.size}\0${Math.trunc(st.mtimeMs)}`);
  }
  return createHash("sha256").update(parts.join("\n")).digest("hex");
}
