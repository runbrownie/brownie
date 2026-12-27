import path from "node:path";
import type { DriveClient } from "./client.ts";
import { checkDriveName } from "./names.ts";

/**
 * Whole folders on the drive (runners spec §7.3): the config trees (skills, profile files, avatars, the Library) move
 * between the server and the drive as lists of files. Paths below a folder are relative, with forward slashes.
 */

/** A file of a tree, as a copy takes it: its path below the folder and its executable flag. */
export type TreeFile = { rel: string; executable: boolean };

const byRel = (a: TreeFile, b: TreeFile) => (a.rel < b.rel ? -1 : 1);

async function treeFiles(drive: DriveClient, folder: string): Promise<TreeFile[]> {
  const out: TreeFile[] = [];
  const walk = async (dir: string, rel: string) => {
    for (const e of await drive.list(dir)) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.kind === "file") out.push({ rel: r, executable: e.executable });
      else if (e.kind === "dir") await walk(e.path, r);
    }
  };
  await walk(folder, "");
  return out.sort(byRel);
}

/** Every file under `folder`, relative to it and sorted. Links are not followed and are not listed. */
export async function listFiles(drive: DriveClient, folder: string): Promise<string[]> {
  return (await treeFiles(drive, folder)).map((f) => f.rel);
}

/** True when anything under `folder` is a link: a tree the server copies never holds one. */
export async function hasLink(drive: DriveClient, folder: string): Promise<boolean> {
  for (const e of await drive.list(folder)) {
    if (e.kind === "link") return true;
    if (e.kind === "dir" && (await hasLink(drive, e.path))) return true;
  }
  return false;
}

/** The files under `folder` with their bytes, by relative path. */
export async function readTree(drive: DriveClient, folder: string): Promise<Map<string, Buffer>> {
  const out = new Map<string, Buffer>();
  for (const rel of await listFiles(drive, folder)) {
    const f = await drive.read(`${folder}/${rel}`);
    if (f) out.set(rel, f.body);
  }
  return out;
}

/** Writes `files` below `folder`. A name the mount would reject refuses the whole write before anything is sent. */
export async function writeTree(
  drive: DriveClient,
  folder: string,
  files: Iterable<[string, Uint8Array]>,
): Promise<void> {
  const list = [...files];
  for (const [rel] of list) checkDriveName(rel);
  for (const [rel, body] of list) await drive.write(`${folder}/${rel}`, Buffer.from(body));
}

/**
 * Writes `files` below `folder` as new files only (`If-None-Match: *`): a file already there fails the write (the
 * drive's `stale`) and is never replaced. Each path is added to `written` once it landed, so a failed create removes
 * only its own files (`removeWritten`).
 */
export async function writeNewTree(
  drive: DriveClient,
  folder: string,
  files: Iterable<[string, Uint8Array]>,
  written: string[],
): Promise<void> {
  const list = [...files];
  for (const [rel] of list) checkDriveName(rel);
  for (const [rel, body] of list) {
    await drive.write(`${folder}/${rel}`, Buffer.from(body), { ifNoneMatch: "*" });
    written.push(rel);
  }
}

/**
 * Undoes `writeNewTree`: removes the files `written` below `folder`, then every folder above them that is left empty,
 * deepest first, `folder` included. Anything someone else put there stays, and so do the folders holding it.
 */
export async function removeWritten(
  drive: DriveClient,
  folder: string,
  written: string[],
): Promise<void> {
  if (!written.length) return;
  for (const rel of written) await drive.remove(`${folder}/${rel}`);
  const dirs = new Set<string>();
  for (const rel of written)
    for (let d = path.posix.dirname(rel); d !== "."; d = path.posix.dirname(d)) dirs.add(d);
  const deepestFirst = [...dirs].sort((a, b) => b.split("/").length - a.split("/").length);
  for (const at of [...deepestFirst.map((d) => `${folder}/${d}`), folder]) {
    const left = await drive.list(at).catch(() => undefined);
    if (left?.length === 0) await drive.removeFolder(at);
  }
}

/** Copies every file under `from` to `to`, one server-side copy per file. `keep` filters by relative path. */
export async function copyTree(
  drive: DriveClient,
  from: string,
  to: string,
  keep: (rel: string) => boolean = () => true,
): Promise<string[]> {
  const copied: string[] = [];
  for (const { rel, executable } of await treeFiles(drive, from)) {
    if (!keep(rel)) continue;
    await drive.copy(`${from}/${rel}`, `${to}/${rel}`, { executable });
    copied.push(rel);
  }
  return copied;
}

/** The names of the folders directly under `folder` (skill folders), sorted. */
export async function folderNames(drive: DriveClient, folder: string): Promise<string[]> {
  return (await drive.list(folder))
    .filter((e) => e.kind === "dir")
    .map((e) => e.name)
    .sort();
}

/** What a validator reads of a folder of trees: the kind of a path inside it and the entries of a folder, by relative path. */
export interface TreeView {
  stat(rel: string): Promise<{ kind: "file" | "dir" | "link" } | undefined>;
  list(rel: string): Promise<{ name: string; kind: "file" | "dir" | "link" }[]>;
}

const join = (folder: string, rel: string) => (rel ? `${folder}/${rel}` : folder);

/** A folder on the drive. */
export function driveTree(drive: DriveClient, folder: string): TreeView {
  return {
    stat: async (rel) => {
      const e = await drive.stat(join(folder, rel));
      return e ? { kind: e.kind } : undefined;
    },
    list: async (rel) =>
      (await drive.list(join(folder, rel))).map((e) => ({ name: e.name, kind: e.kind })),
  };
}

/** The tree a set of file paths would make, for validating a copy before anything is written. */
export function plannedTree(files: string[]): TreeView {
  const under = (rel: string) => files.filter((f) => !rel || f.startsWith(`${rel}/`));
  return {
    stat: async (rel) => {
      if (files.includes(rel)) return { kind: "file" };
      return rel === "" || under(rel).length ? { kind: "dir" } : undefined;
    },
    list: async (rel) => {
      const seen = new Map<string, "file" | "dir">();
      for (const f of under(rel)) {
        const rest = rel ? f.slice(rel.length + 1) : f;
        const [head, ...tail] = rest.split("/");
        seen.set(head as string, tail.length ? "dir" : "file");
      }
      return [...seen].map(([name, kind]) => ({ name, kind }));
    },
  };
}

/**
 * The files of a folder's `skills/` tree a copy takes, relative to the folder (none when there is no `skills/`). A link
 * (or anything that isn't a file or a folder) refuses the whole copy through `notLink`. Hidden entries of `skills/` are
 * skipped, like validation.
 */
export async function planSkillFiles(
  drive: DriveClient,
  folder: string,
  notLink: (rel: string, what: "file" | "folder") => Error,
): Promise<TreeFile[]> {
  const out: TreeFile[] = [];
  const walk = async (rel: string) => {
    for (const e of await drive.list(`${folder}/${rel}`)) {
      const r = `${rel}/${e.name}`;
      if (e.kind === "dir") await walk(r);
      else if (e.kind === "file") out.push({ rel: r, executable: e.executable });
      else throw notLink(r, "file");
    }
  };
  const skills = await drive.stat(`${folder}/skills`);
  if (!skills) return out;
  if (skills.kind !== "dir") throw notLink("skills/", "folder");
  for (const e of await drive.list(`${folder}/skills`)) {
    if (e.name.startsWith(".")) continue;
    if (e.kind !== "dir") throw notLink(`skills/${e.name}`, "folder");
    await walk(`skills/${e.name}`);
  }
  return out.sort(byRel);
}
