/**
 * The agent's own skills at a start (spec §6.4, runners spec §7.6). A skill in the agent's own folder
 * (`/agents/<ref>/skills/<name>`) is agent-writable, so the start reads its frontmatter through the drive and fails
 * closed on what would run code outside the agent's permissions, rather than rewrite the agent's files.
 */
import type { DriveClient } from "../drive/client.ts";
import type { LinkedSkill } from "../harnesses/types.ts";
import { parseFrontmatter } from "../library/skill-md.ts";
import { WorkspaceError } from "./safe-fs.ts";

/** Larger than any real frontmatter; a bigger file can't be checked, so it fails. */
const MAX_BYTES = 256 * 1024;

const OPENING = /^---[ \t]*\r?\n/;
const EMPTY_BLOCK = /^---[ \t]*\r?\n---[ \t]*(?:\r?\n|$)/;

/**
 * The top-level frontmatter keys of a markdown file on the drive. A missing file or one with no frontmatter has none.
 * A file that opens a `---` block that doesn't parse to a map fails the start: Claude Code may read what this parser
 * can't, so the file can't be vouched for. A BOM and leading blank lines are tolerated, as they may be by Claude Code.
 */
async function frontmatterKeys(
  drive: DriveClient,
  file: string,
  label: string,
): Promise<Set<string>> {
  const entry = await drive.stat(file);
  if (entry?.kind !== "file") return new Set();
  if ((entry.size ?? 0) > MAX_BYTES)
    throw new WorkspaceError(`${label} is larger than 256 KB, so it can't be checked; shrink it.`);
  const read = await drive.read(file);
  if (!read) return new Set();
  if (read.body.length > MAX_BYTES)
    throw new WorkspaceError(`${label} is larger than 256 KB, so it can't be checked; shrink it.`);
  const text = read.body
    .toString("utf8")
    .replace(/^\uFEFF/, "")
    .replace(/^(?:[ \t]*\r?\n)+/, "");
  if (!OPENING.test(text) || EMPTY_BLOCK.test(text)) return new Set();
  const fm = parseFrontmatter(text);
  if (!fm)
    throw new WorkspaceError(
      `${label} has frontmatter that can't be read, so it can't be checked; fix or remove it.`,
    );
  return new Set(Object.keys(fm));
}

/**
 * R12: a skill's frontmatter can declare `hooks`, which Claude Code runs outside the agent's permissions. The Library's
 * and the kits' skills are admin-only on the drive and registered by humans (shown under "Runs code"); the agent's own
 * skills sit in its writable folder, so one of them declaring hooks fails the start.
 */
export async function checkOwnSkillHooks(drive: DriveClient, skills: LinkedSkill[]): Promise<void> {
  for (const s of skills) {
    if (!s.own) continue;
    const label = `skills/${s.name}`;
    const keys = await frontmatterKeys(drive, `${s.dir}/SKILL.md`, label);
    if (keys.has("hooks"))
      throw new WorkspaceError(`${label} declares hooks, which agents can't set; remove them.`);
  }
}
