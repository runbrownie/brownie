import type { Db } from "@brownie/db";
import { KIT_FILES } from "@brownie/shared";
import { ConfigDocuments } from "../../config-docs/documents.ts";
import { kitFolder } from "../../drive/layout.ts";
import { driveOfHome } from "../../drive/testing/home-drive.ts";

/**
 * A kit as a test seeds it, past the index's checks (a state no write through it would make): its documents
 * (`kit.yaml`, `mcp.json`; `null` deletes one) in the database, and any other path (`skills/…`) as a file of its tree
 * on the drive under `/kits/<name>/` (the one of `brownieHome`). No row is written: the index's next read parses it.
 */
export async function writeKitFiles(
  db: Db,
  brownieHome: string,
  name: string,
  files: Record<string, string | null>,
): Promise<void> {
  const docs: Record<string, string | null> = {};
  for (const [rel, content] of Object.entries(files)) {
    if ((KIT_FILES as readonly string[]).includes(rel)) docs[rel] = content;
    else if (content !== null) {
      await driveOfHome(brownieHome).write(`${kitFolder(name)}/${rel}`, Buffer.from(content));
    }
  }
  if (Object.keys(docs).length)
    await new ConfigDocuments(db).write({ kind: "kit", id: name }, docs);
}

/** A kit document's stored text and hash; null when absent. */
export async function kitDoc(
  db: Db,
  name: string,
  file: string,
): Promise<{ content: string; hash: string } | null> {
  return (await new ConfigDocuments(db).read({ kind: "kit", id: name })).get(file) ?? null;
}
