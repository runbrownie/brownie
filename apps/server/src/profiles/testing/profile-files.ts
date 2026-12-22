import type { Db } from "@brownie/db";
import { PROFILE_FILES } from "@brownie/shared";
import { ConfigDocuments } from "../../config-docs/documents.ts";
import { profileFolder } from "../../drive/layout.ts";
import { driveOfHome } from "../../drive/testing/home-drive.ts";

/**
 * A profile as a test seeds it, past the index's checks (a state no write through it would make): its documents
 * (`profile.yaml`, `AGENTS.md`, `settings.json`, `codex.toml`, `mcp.json`; `null` deletes one) in the database, and any
 * other path (`skills/…`, `files/…`, `avatar.svg`) as a file of its tree on the drive under `/profiles/<name>/` (the one of `brownieHome`). No
 * row is written: the index's next read parses it.
 */
export async function writeProfileFiles(
  db: Db,
  brownieHome: string,
  name: string,
  files: Record<string, string | null>,
): Promise<void> {
  const docs: Record<string, string | null> = {};
  for (const [rel, content] of Object.entries(files)) {
    if ((PROFILE_FILES as readonly string[]).includes(rel)) docs[rel] = content;
    else if (content !== null) {
      await driveOfHome(brownieHome).write(`${profileFolder(name)}/${rel}`, Buffer.from(content));
    }
  }
  if (Object.keys(docs).length)
    await new ConfigDocuments(db).write({ kind: "profile", id: name }, docs);
}

/** A profile document's stored text and hash; null when absent. */
export async function profileDoc(
  db: Db,
  name: string,
  file: string,
): Promise<{ content: string; hash: string } | null> {
  return (await new ConfigDocuments(db).read({ kind: "profile", id: name })).get(file) ?? null;
}
