import { z } from "zod";

/** The largest file whose text the workspace browser loads or edits, and the largest a chat preview loads. */
export const MAX_TEXT_BYTES = 1_048_576;

/** One row of a folder listing. A link is listed as what it points at; a broken link has no size. */
export const fileEntrySchema = z.object({
  name: z.string(),
  kind: z.enum(["folder", "file", "broken"]),
  isLink: z.boolean(),
  linkTarget: z.string().optional(),
  size: z.number().int().nonnegative().optional(),
  modifiedAt: z.iso.datetime().optional(),
  /** Set only by the skill root. */
  executable: z.boolean().optional(),
});
export type FileEntry = z.infer<typeof fileEntrySchema>;

export const folderListingSchema = z.object({
  path: z.string(),
  linkTarget: z.string().optional(),
  entries: z.array(fileEntrySchema),
  total: z.number().int().nonnegative(),
});
export type FolderListing = z.infer<typeof folderListingSchema>;

/** What the browser shows for an opened path. A text view carries the hash the next save must present. */
export const fileViewSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("folder") }),
  z.object({ kind: z.literal("text"), content: z.string(), hash: z.string() }),
  z.object({
    kind: z.literal("image"),
    mime: z.string(),
    width: z.number().int().nonnegative(),
    height: z.number().int().nonnegative(),
  }),
  z.object({ kind: z.literal("file"), tooLarge: z.boolean() }),
  /** Skill root only: an SVG, shown as an image from the raw route under a locked-down CSP. */
  z.object({ kind: z.literal("svg") }),
]);
export type FileView = z.infer<typeof fileViewSchema>;

export const openFileSchema = z.object({
  path: z.string(),
  linkTarget: z.string().optional(),
  size: z.number().int().nonnegative(),
  modifiedAt: z.iso.datetime(),
  executable: z.boolean().optional(),
  /** Set when Brownie writes the file ("generated": shown, never saved) or it holds a credential ("credential": never opened). */
  readOnly: z.enum(["generated", "credential"]).optional(),
  view: fileViewSchema,
});
export type OpenFile = z.infer<typeof openFileSchema>;

export const savedFileSchema = z.object({
  hash: z.string(),
  size: z.number().int().nonnegative(),
  modifiedAt: z.iso.datetime(),
});
export type SavedFile = z.infer<typeof savedFileSchema>;

/** A file put into Team files: where it is and what it came to. */
export const uploadedFileSchema = z.object({
  path: z.string(),
  size: z.number().int().nonnegative(),
  modifiedAt: z.iso.datetime(),
});
export type UploadedFile = z.infer<typeof uploadedFileSchema>;

/** A new folder in Team files. */
export const newFolderSchema = z.object({ path: z.string().min(1) });
export type NewFolder = z.infer<typeof newFolderSchema>;

/**
 * A delete in Team files, answered at once. `undo.at` is the moment before it, what the undo restores to; the undo is
 * accepted until `undo.undoUntil`. A link's delete has no undo (null): the drive keeps no history of links.
 */
export const deletedFileSchema = z.object({
  undo: z.object({ undoUntil: z.iso.datetime(), at: z.iso.datetime() }).nullable(),
});
export type DeletedFile = z.infer<typeof deletedFileSchema>;

export const undoDeleteSchema = z.object({ path: z.string().min(1), at: z.iso.datetime() });
export type UndoDelete = z.infer<typeof undoDeleteSchema>;
