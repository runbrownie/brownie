/** Lines the Files page says about the disk. */
export const WORKSPACE_GONE = "This workspace was deleted. Your edits are kept.";
export const NOT_TEXT_ANY_MORE = "This file isn't text on disk any more. Your edits are kept.";

/** Why a save was refused: what happened to the project meanwhile. */
export const PROJECT_WAS_ARCHIVED = "This project was archived.";
export const PROJECT_WAS_DELETED = "This project was deleted.";

/** What a change to a shared folder can answer (docs/designs/runners.md G1, G3). */
export const TOO_LARGE = "Too large. The limit is 72 MB.";
export const NAME_REFUSED = "The drive doesn't allow this name.";
/** The drive's own limit on one file, mirrored here so a file it would refuse is never sent. */
export const MAX_UPLOAD_BYTES = 72 * 1024 * 1024;
