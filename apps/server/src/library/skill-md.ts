import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { cutGraphemes } from "@brownie/shared";
import YAML, { parse } from "yaml";
import type { DriveClient } from "../drive/client.ts";

const MAX_BYTES = 64 * 1024;
/** A description is cut to this many graphemes (spec §5.3). */
const DESCRIPTION_MAX = 200;

/** One command hook a skill declares in its frontmatter (spec §5.3, R12). */
export interface HookDecl {
  event: string;
  /** "" when the hook has no matcher. */
  matcher: string;
  command: string;
}

export interface SkillMd {
  name?: string;
  description?: string;
  hooks: HookDecl[];
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function hooksOf(raw: unknown): HookDecl[] {
  if (!isRecord(raw)) return [];
  const out: HookDecl[] = [];
  for (const [event, groups] of Object.entries(raw)) {
    if (!Array.isArray(groups)) continue;
    for (const g of groups) {
      if (!isRecord(g) || !Array.isArray(g.hooks)) continue;
      const matcher = typeof g.matcher === "string" ? g.matcher : "";
      for (const h of g.hooks) {
        if (isRecord(h) && h.type === "command" && typeof h.command === "string") {
          out.push({ event, matcher, command: h.command });
        }
      }
    }
  }
  return out;
}

/** The YAML frontmatter of a markdown file's text; undefined when it has none or it doesn't parse to a map. */
export function parseFrontmatter(text: string): Record<string, unknown> | undefined {
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return undefined;
  try {
    const fm: unknown = parse(m[1] as string);
    return isRecord(fm) ? fm : undefined;
  } catch {
    return undefined;
  }
}

/** A YAML error's first line, without the trailing colon its code frame leaves on it. */
const firstLine = (message: string): string =>
  (message.split("\n")[0] ?? "").trimEnd().replace(/:$/, "").trimEnd();

/**
 * The top-level frontmatter keys of a SKILL.md's text, in file order, as display text: a scalar is `String(v)`, a map or
 * list its YAML. `error` is set when there is a `---` block that doesn't parse to a map; no block gives no rows.
 */
export function frontmatterRows(text: string): {
  rows: { key: string; value: string }[];
  error: string | null;
} {
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return { rows: [], error: null };
  let fm: unknown;
  try {
    fm = parse(m[1] as string);
  } catch (e) {
    return { rows: [], error: e instanceof Error ? firstLine(e.message) : "Invalid" };
  }
  if (!isRecord(fm)) return { rows: [], error: "The frontmatter isn't a set of keys and values." };
  const rows = Object.entries(fm).map(([key, v]) => ({
    key,
    value: typeof v === "object" && v !== null ? YAML.stringify(v).trimEnd() : String(v),
  }));
  return { rows, error: null };
}

/** The frontmatter of a SKILL.md's text. Malformed or missing frontmatter gives no name, description or hooks. */
export function parseSkillMd(text: string): SkillMd {
  const fm = parseFrontmatter(text);
  if (!fm) return { hooks: [] };
  const out: SkillMd = { hooks: hooksOf(fm.hooks) };
  if (typeof fm.name === "string") out.name = fm.name;
  if (typeof fm.description === "string") {
    out.description = cutGraphemes(fm.description.replace(/\s+/g, " ").trim(), DESCRIPTION_MAX);
  }
  return out;
}

/**
 * Reads `<dir>/SKILL.md` without following a link at the file itself (`dir` may be one), at most 64 KB.
 * Null when it is absent, a link, not a regular file or unreadable.
 */
export async function readSkillMd(dir: string): Promise<SkillMd | null> {
  let fh: Awaited<ReturnType<typeof open>> | undefined;
  try {
    fh = await open(path.join(dir, "SKILL.md"), constants.O_RDONLY | constants.O_NOFOLLOW);
    if (!(await fh.stat()).isFile()) return null;
    const buf = Buffer.alloc(MAX_BYTES);
    const { bytesRead } = await fh.read(buf, 0, MAX_BYTES, 0);
    return parseSkillMd(buf.subarray(0, bytesRead).toString("utf8"));
  } catch {
    return null;
  } finally {
    await fh?.close();
  }
}

/**
 * `readSkillMd` for a skill folder on the drive: `<dir>/SKILL.md` at most 64 KB. Null when it is absent, a link or
 * unreadable (a link is a `link` entry on the drive and is never followed).
 */
export async function readDriveSkillMd(drive: DriveClient, dir: string): Promise<SkillMd | null> {
  try {
    const file = `${dir}/SKILL.md`;
    if ((await drive.stat(file))?.kind !== "file") return null;
    const s = await drive.readStream(file);
    if (!s) return null;
    const chunks: Buffer[] = [];
    let n = 0;
    for await (const c of s.body as AsyncIterable<Buffer | string>) {
      const b = Buffer.from(c);
      chunks.push(b);
      n += b.length;
      if (n >= MAX_BYTES) {
        (s.body as { destroy?: () => void }).destroy?.();
        break;
      }
    }
    return parseSkillMd(Buffer.concat(chunks).subarray(0, MAX_BYTES).toString("utf8"));
  } catch {
    return null;
  }
}
