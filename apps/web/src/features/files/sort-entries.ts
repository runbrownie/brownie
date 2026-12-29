import type { FileEntry } from "@brownie/shared";

/** 0 regular folders, 1 dot folders, 2 everything else. */
const rank = (e: FileEntry): number => (e.kind === "folder" ? (e.name.startsWith(".") ? 1 : 0) : 2);

/** The one order of a listing (the agent's root, a project's, every folder): regular folders, then dot folders, then
 *  files. Within each group the server's order stands. */
export function sortEntries(entries: readonly FileEntry[]): FileEntry[] {
  return [...entries].sort((a, b) => rank(a) - rank(b));
}
