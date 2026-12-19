/**
 * What the Library shows of one skill folder's contents (spec §9.1): a walk that decides which files are shown,
 * folder listings, single files and raw streams, all read from the skill's folder on the drive. Skill content is
 * untrusted, so nothing here follows a link: a link is a `link` entry on the drive, and every path segment is checked
 * to be a real file or folder.
 */
import type { Readable } from "node:stream";
import type { FileEntry, FolderListing, OpenFile } from "@brownie/shared";
import type { DriveClient, DriveEntry } from "../drive/client.ts";
import { ApiError } from "../errors.ts";
import { parseDrivePath } from "../files/drive-files.ts";
import { fileHash } from "../profiles/profile-index.ts";
import { type ImageMime, isSvg, sniffType } from "../uploads/sniff.ts";

export const TEXT_CAP = 256 * 1024;
export const SHOWN_FILE_CAP = 2000;
export const TOTAL_COUNT_CAP = 100_000;

/** Enough of a file's start to read an image's size from its header. */
const SNIFF_BYTES = 512 * 1024;

/** Shown file paths, the folders holding them (`""` included), and how many files the skill has (to the count cap). */
export type SkillWalk = { shown: Set<string>; folders: Set<string>; total: number };

export type RawSkillFile = {
  stream?: Readable;
  size: number;
  name: string;
  image?: ImageMime;
  svg: boolean;
};

const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const isGit = (name: string) => name.toLowerCase() === ".git";
const notFound = () => new ApiError(404, "path_not_found", "That path isn't in this skill.");

/**
 * The skill's regular files: the first 2,000 (sorted, `.git` and links left out) are shown, the rest only counted.
 * Cap semantics: the walk stops after TOTAL_COUNT_CAP entries looked at, folders and links included, so `total` is
 * a lower bound ("100,000+") once a tree is that big. Only the listing is capped: a file past the first 2,000 can
 * still be opened by its address (`resolveSkillPath` doesn't consult the walk), by design.
 */
export async function walkSkill(drive: DriveClient, dir: string): Promise<SkillWalk> {
  const walk: SkillWalk = { shown: new Set(), folders: new Set([""]), total: 0 };
  // Every entry looked at (folders too) counts toward the cap, so a tree of empty folders can't be walked unbounded.
  let visited = 0;
  const visit = async (abs: string, rel: string): Promise<void> => {
    const entries = await drive.list(abs).catch(() => [] as DriveEntry[]);
    for (const e of entries.sort((a, b) => byName(a.name, b.name))) {
      if (walk.total >= TOTAL_COUNT_CAP || visited >= TOTAL_COUNT_CAP) return;
      visited++;
      if (isGit(e.name)) continue;
      const r = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.kind === "dir") await visit(`${abs}/${e.name}`, r);
      else if (e.kind === "file") {
        walk.total++;
        if (walk.shown.size < SHOWN_FILE_CAP) {
          walk.shown.add(r);
          const parts = r.split("/");
          for (let n = 1; n < parts.length; n++) walk.folders.add(parts.slice(0, n).join("/"));
        }
      }
    }
  };
  await visit(dir, "");
  return walk;
}

/**
 * Checks every segment of `rel` (a missing one, a link or `.git` is a 404) and returns the drive path with the last
 * segment's entry. "" is the skill folder itself.
 */
async function resolveSkillPath(drive: DriveClient, dir: string, rel: string) {
  const segments = parseDrivePath(rel);
  if (segments.some(isGit)) throw notFound();
  let cur = dir;
  let st = await drive.stat(cur);
  if (st?.kind !== "dir") throw notFound();
  for (const part of segments) {
    cur = `${cur}/${part}`;
    st = await drive.stat(cur);
    if (!st || st.kind === "link") throw notFound();
  }
  return { segments, abs: cur, stat: st as DriveEntry };
}

/** A folder's rows: only folders holding shown files and only shown files; folders first, then by name. */
export async function listSkillFolder(
  drive: DriveClient,
  dir: string,
  rel: string,
  walk: SkillWalk,
): Promise<FolderListing> {
  const { segments, abs, stat } = await resolveSkillPath(drive, dir, rel);
  if (stat.kind !== "dir") throw new ApiError(422, "not_a_folder", "That isn't a folder.");
  const dirents = await drive.list(abs);
  const rows: FileEntry[] = [];
  for (const d of dirents) {
    if (isGit(d.name) || d.kind === "link") continue;
    const r = [...segments, d.name].join("/");
    const kind = d.kind === "dir" ? "folder" : "file";
    if (kind === "folder" ? !walk.folders.has(r) : !walk.shown.has(r)) continue;
    rows.push({
      name: d.name,
      kind,
      isLink: false,
      size: d.size ?? 0,
      modifiedAt: d.modifiedAt || new Date(0).toISOString(),
      // The drive's API carries no mode: executable shows only on a mount.
      executable: false,
    });
  }
  rows.sort(
    (a, b) => Number(b.kind === "folder") - Number(a.kind === "folder") || byName(a.name, b.name),
  );
  return { path: segments.join("/"), entries: rows, total: rows.length };
}

/** The first `bytes` bytes of a file (fewer when it is shorter); the rest is never read. */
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

const notRegular = () =>
  new ApiError(422, "not_a_regular_file", "Only regular files can be shown.");

/** What the browser shows for a path in the skill. Reads at most one cap's worth. */
export async function openSkillFile(
  drive: DriveClient,
  dir: string,
  rel: string,
): Promise<OpenFile> {
  const { segments, abs, stat } = await resolveSkillPath(drive, dir, rel);
  const size = stat.size ?? 0;
  const base = {
    path: segments.join("/"),
    size,
    modifiedAt: stat.modifiedAt || new Date(0).toISOString(),
    executable: false,
  };
  if (stat.kind === "dir") return { ...base, view: { kind: "folder" } };
  if (stat.kind !== "file") throw notRegular();
  const head = await readHead(drive, abs, Math.min(size, SNIFF_BYTES));
  const sniffed = sniffType(head);
  if ("kind" in sniffed && sniffed.kind === "image")
    return {
      ...base,
      view: { kind: "image", mime: sniffed.mime, width: sniffed.width, height: sniffed.height },
    };
  if (size > TEXT_CAP) return { ...base, view: { kind: "file", tooLarge: true } };
  if (isSvg(head)) return { ...base, view: { kind: "svg" } };
  if (!head.includes(0)) {
    try {
      const content = new TextDecoder("utf-8", { fatal: true }).decode(head);
      return { ...base, view: { kind: "text", content, hash: fileHash(head) } };
    } catch {
      // not UTF-8: a download
    }
  }
  return { ...base, view: { kind: "file", tooLarge: false } };
}

/** A file to stream from the drive; a folder is `not_a_file`. */
export async function rawSkillFile(
  drive: DriveClient,
  dir: string,
  rel: string,
): Promise<RawSkillFile> {
  const { segments, abs, stat } = await resolveSkillPath(drive, dir, rel);
  if (stat.kind === "dir") throw new ApiError(422, "not_a_file", "That's a folder, not a file.");
  if (stat.kind !== "file") throw notRegular();
  const name = segments.at(-1) ?? "";
  const size = stat.size ?? 0;
  const head = await readHead(drive, abs, Math.min(size, SNIFF_BYTES));
  const sniffed = sniffType(head);
  const image = "kind" in sniffed && sniffed.kind === "image" ? sniffed.mime : undefined;
  const meta = { size, name, svg: isSvg(head), ...(image ? { image } : {}) };
  if (size === 0) return meta;
  const s = await drive.readStream(abs);
  if (!s) throw notFound();
  return { ...meta, stream: s.body as Readable };
}

/** `SKILL.md`'s text cut to 256 KB (on a character boundary, `cut` says it was); empty when it can't be read. */
export async function readSkillMdText(
  drive: DriveClient,
  dir: string,
): Promise<{ text: string; cut: boolean }> {
  const file = `${dir}/SKILL.md`;
  if ((await drive.stat(file).catch(() => undefined))?.kind !== "file")
    return { text: "", cut: false };
  const buf = await readHead(drive, file, TEXT_CAP + 1).catch(() => null);
  if (!buf) return { text: "", cut: false };
  const decoded = new TextDecoder().decode(buf.subarray(0, TEXT_CAP));
  // Invalid bytes decode to 3-byte U+FFFD, so the text can outgrow the buffer: one cut, on a character boundary.
  const { read } = new TextEncoder().encodeInto(decoded, new Uint8Array(TEXT_CAP));
  const text = decoded.slice(0, read);
  return { text, cut: buf.length > TEXT_CAP };
}
