import { z } from "zod";

/** How many days the drive keeps earlier versions and deleted files. */
export const HISTORY_DAYS = 30;

/** Who made a change: a principal's ref, Brownie, or somebody the app no longer knows. */
export const changedBySchema = z.union([
  z.object({ ref: z.string() }),
  z.literal("brownie"),
  z.literal("unknown"),
]);
export type ChangedBy = z.infer<typeof changedBySchema>;

export const fileVersionSchema = z.object({
  id: z.number().int(),
  at: z.iso.datetime(),
  by: changedBySchema,
  size: z.number().int().nullable(),
  /** When the version it was restored from was made. */
  restoredFrom: z.iso.datetime().nullable(),
});
export type FileVersion = z.infer<typeof fileVersionSchema>;

/** Newest first; the first is the file as it is. */
export const fileVersionsSchema = z.object({ versions: z.array(fileVersionSchema) });
export type FileVersions = z.infer<typeof fileVersionsSchema>;

export const restoreVersionSchema = z.object({
  path: z.string().min(1),
  version: z.number().int(),
});
export type RestoreVersion = z.infer<typeof restoreVersionSchema>;

/** `before`: the version that Undo restores. */
export const restoredVersionSchema = z.object({ before: z.number().int() });
export type RestoredVersion = z.infer<typeof restoredVersionSchema>;

/** `folder`: files that were in a folder that is gone, all of them in one row for the highest such folder. */
const deletedKind = z.enum(["file", "folder"]);
export const deletedEntrySchema = z.object({
  kind: deletedKind,
  path: z.string(),
  /** Of a folder: how many this answer found. */
  files: z.number().int(),
  /** Of the newest delete, which a restore names. */
  id: z.number().int(),
  /** When and by whom: the newest delete. */
  at: z.iso.datetime(),
  by: changedBySchema,
});
export type DeletedEntry = z.infer<typeof deletedEntrySchema>;

export const deletedFilesSchema = z.object({
  /** Newest first. */
  entries: z.array(deletedEntrySchema),
  /** How far back this answer looked. */
  since: z.iso.datetime(),
  /** What the next answer, further back, starts from. Absent: this one covers all the days. */
  next: z.string().optional(),
});
export type DeletedFiles = z.infer<typeof deletedFilesSchema>;

/**
 * One row of the deleted files. `id`: the row's. Several files can have been deleted at one path, and only that one comes
 * back; of a folder, only what was deleted up to then.
 */
export const restoreDeletedSchema = z.object({
  kind: deletedKind,
  path: z.string().min(1),
  id: z.number().int(),
});
export type RestoreDeleted = z.infer<typeof restoreDeletedSchema>;

export const restoredSchema = z.object({
  /** Where it is now. */
  path: z.string(),
  /** Something else has its name, so it got another one. */
  renamed: z.boolean(),
  /** All files of the folder that this restore knows, with those that were back already. 1 for a file. */
  files: z.number().int(),
  /** How many of `files` couldn't be restored. All of them: nothing is back. */
  failed: z.number().int(),
});
export type Restored = z.infer<typeof restoredSchema>;

/**
 * Joins two answers, `b` the one further back: a folder in both is one row, with both counts and the newer id, time and
 * name.
 * A file in both is its newer delete.
 */
export function joinDeleted(a: DeletedFiles, b: DeletedFiles): DeletedFiles {
  const rows = new Map<string, DeletedEntry>();
  for (const e of [...a.entries, ...b.entries]) {
    // A file and a folder can have had the same name.
    const key = `${e.kind} ${e.path}`;
    const other = rows.get(key);
    const newer = other && other.id >= e.id ? other : e;
    const files = other && e.kind === "folder" ? other.files + e.files : e.files;
    rows.set(key, { ...newer, files });
  }
  const entries = [...rows.values()].sort((x, y) => y.id - x.id);
  return { ...b, entries };
}
