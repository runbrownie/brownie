# Projects PR 6: earlier versions and deleted files — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** People see and restore a file's earlier versions, and find and restore deleted files, in a project and in Everyone.

**Architecture:** The drive already keeps versions and a change log. One server class, `FolderHistory`, reads both for one shared folder, and is the only place that knows which part of them belongs to it. The web gets two views of the file browser, kept in the URL: a file's versions, and the folder's deleted files. Nothing new is stored.

**Tech Stack:** Fastify, zod 4, mindmount 0.0.2-rc.1, React 19, TanStack Router and Query, vitest, Testing Library.

**Spec:** `docs/superpowers/specs/2026-12-26-projects-design.md` §8, with §6.1 and §7. **Checks:** `…-projects-checks.md`, checks 1-3; the part of check 2 about files replaced by a rename is out of date (§11 of the spec). **Design:** section 6 of the approved UI design, in `docs/designs/projects.md`; where it and §8 differ, §8 wins. **Index:** `docs/superpowers/plans/2026-12-26-projects.md`.

## Global Constraints

The index's Global Constraints apply in full. Branch `feat/projects-6-history`, based on `feat/projects-5-archive-delete`. The project lead merges the lower branches in. Task 1 starts once PR 5's Tasks 1-3 are in, Task 5 once PR 5's Task 8 is.
- **Projects and Everyone only.** An agent's own Files page and a skill's have neither view, and look as before.
- **People only.** No agent's token, tool or note gives history. This PR adds no scope to an agent's token.
- **History follows the file,** as mindmount does it: also through a rename, and through a save that replaces the file by renaming another over it. Nothing here pieces it together by path.
- **Nothing from before the folder's newest `purge`** is ever shown or restored, names included.
- **Every restore counts as a change:** it runs in `ProjectWrites.during`, carries the person's name on the drive, and is refused for an archived, blocked, unreachable or partly deleted project with the errors the other changes have.
- `.brownie` is never shown, counted or restored.
- File names and stored contents are untrusted: names through `visibleControls`, contents only in the viewers that exist.
- Times are absolute, in the viewer's zone. The number of days comes from one constant, `HISTORY_DAYS = 30`.
- Everything works at 390px, at 200% text, in dark mode and by keyboard alone.
- Copy is quoted from this plan and the spec, word for word.

## Review Focus

1. **A new project reuses a deleted one's folder name.** No old name, version or delete shows, in either view or through a changed URL. Tasks 2, 3 and 4.
2. **Two unrelated changes share one of the drive's operations:** a program saves one file while another file is really deleted. The real delete is listed. Task 3.
3. **An agent cleared a folder of 2,500 files, and one file of it was deleted a week earlier.** One row, and a restore brings each back as it was just before its own delete. Tasks 3 and 4.
4. **Opening either view with unsaved text in the editor.** Nothing is lost without a question. Tasks 5 and 6.
5. **A file was moved in from somewhere else.** Its versions start when it came into this folder. Task 2.

---

### Task 1: What the drive answers

**Files:** modify `apps/server/src/drive/client.ts`, `client.test.ts`, `client.int.test.ts` and `testing/fake-drive.ts`.

**Produces:**

```ts
export type DriveVersion = {
  id: number;                                   // the change that made it
  path: string;                                 // where the file was then
  kind: "save" | "create" | "restore" | "move" | "delete" | "baseline";
  actor: string; at: string;                    // its last merged save, ISO in UTC
  size: number | null; hasContent: boolean;
  hash: string | null;                          // of the content: a move has that of the version before it, a delete none
};
export type DriveChange = {
  id: number; op: string; operation: string; fileId: string;
  path: string | null; oldPath: string | null; actor: string; at: string;
  hash: string | null; restoredFrom: number | null;   // context.source_change_id
};
// DriveClient gains
/** The versions of the file now at the path, newest first, all pages. Undefined: no file is there. */
versions(path: string): Promise<DriveVersion[] | undefined>;
/** One page of up to 1,000 rows of the log, newest first. `next` is absent on the last one. A page can be empty and have a `next`. */
changes(path: string, o?: { recursive?: boolean; op?: string; since?: Date; cursor?: number }): Promise<{ changes: DriveChange[]; next?: number }>;
/** `at`: the file that was at the path right after that change. */
read(path: string, o?: { at?: number }): …;   readStream(path: string, o?: { at?: number }): …;
/** `ifMatch`: the file there has this etag. `ifUnchangedSince`: nothing changed at that path after this change. Either is refused with 412 `stale`. */
restore(path: string, at: Date | number, o?: { to?: string; overwrite?: boolean; ifMatch?: string; ifUnchangedSince?: number }): Promise<void>;
```

`versions` and `changes` are looking: `within` hands them to the client it came from, as it does `stat` and `list`.

**Facts to pin on the real drive.** Later tasks rest on them. If one is otherwise, stop and tell the project lead before building on it.
- `restore(path, id - 1)`, with `id` a delete's change, brings back exactly what that delete removed.
- `read` at a version's `id` gives that version's last content, also when saves were merged into it.
- `restore` with `to` and `overwrite` onto the file's present path adds a version and keeps the file's id. Onto a taken path without `overwrite` it is a 409.
- A restore into a folder that is gone makes the folder, and the agents of the project can open the file.
- A save by rename leaves one `write` on the file, and for the temporary file a `create` and a `delete`. Record whether these rows share an operation, and which of them has the content's hash.
- A file renamed, moved to another folder of the same project, or moved with its folder, through the API and through a mount: `versions` still has everything from before.
- A file moved in from another folder: which `path` its older versions have, and that `kind: "move"` marks the arrival.

- [ ] **Step 1: Write the failing tests:** the client's requests, paging and empty pages in `client.test.ts`; the facts above in `client.int.test.ts`, the save by rename through a real mount as the existing mount tests do it. The fake drive answers all of this the same way, and `fake-drive.test.ts` checks it against the same cases.
- [ ] **Step 2: Run** them on your own ports. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them, `drive:types --check` and the server's typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): read versions and changes from the drive`.

### Task 2: A file's versions

**Files:** create `apps/server/src/files/folder-history.ts` and its test, `packages/shared/src/file-history.ts` and its test; modify `apps/server/src/routes/project-files.ts` and its test, `files/drive-files.ts` (what the two share: finding a path, and what to show for a file's bytes).

**Produces:**

```ts
// file-history.ts
export const HISTORY_DAYS = 30;
/** Who made a change: a principal's ref, Brownie, or somebody the app no longer knows. */
export const changedBySchema = z.union([z.object({ ref: z.string() }), z.literal("brownie"), z.literal("unknown")]);
export const fileVersionSchema = z.object({
  id: z.number().int(), at: z.iso.datetime(), by: changedBySchema, size: z.number().int().nullable(),
  restoredFrom: z.iso.datetime().nullable(),          // when the version it was restored from was made
});
export const fileVersionsSchema = z.object({ versions: z.array(fileVersionSchema) });   // newest first; the first is the file as it is
export const restoredVersionSchema = z.object({ before: z.number().int() });            // the version Undo restores

// FolderHistory, for one FileRootSpec of kind "shared"
/** The id of the newest `purge` on the folder's own path; 0 without one. The one place that knows this rule. */
cutoff(): Promise<number>;
versions(segments: string[]): Promise<FileVersion[]>;
openVersion(segments: string[], id: number): Promise<OpenFile>;
rawVersion(segments: string[], id: number): Promise<RawFile>;
restoreVersion(segments: string[], id: number): Promise<{ before: number }>;

// GET  /api/projects/:id/versions/*                       the list
// GET  /api/projects/:id/versions/*?version=ID&as=file|raw[&download=1]
// POST /api/projects/:id/versions/restore { path, version }
```

**What is a version of this file here:**
- newer than the cutoff;
- made while the file was inside this folder, and not at a path of the guard;
- not a `delete`;
- not a `move` when the version just before it, in the file's whole history, was also inside this folder and has the same content, because a rename changes no content. Any other `move` stays, so the newest entry is always the file as it is.

`openVersion`, `rawVersion` and `restoreVersion` take only an id that is in this list, else 404 `version_not_found`, "That version isn't kept any more." They read at the path the file had then, with a token for this folder.

Before a version is read or restored, one helper checks that its old path is still the file's own. If not, the answer is 404 `version_not_found`.
- What is read has the version's `hash`, else the same 404.
- After a restore, the file's hash is compared with the version's. If it differs and the old path isn't the version's own any more, the content from before goes back, it is logged, and the answer is the same 404.

- `restoreVersion` restores it onto the file's present path, and answers which version was the present one before.
- If the version has the content the file has now, `restoreVersion` answers success without calling the drive, and `before` is the present version. The present version is one case of that, and so is Undo after it. The content is compared in the same look that gives the `if_match` tag.
- It overwrites on purpose, but `before` must hold exactly what it replaced. It sends `if_match` with the etag of the present file, taken in the same look. On a 412 it looks again and retries, up to three attempts in all. After that it is 409 `version_conflict`, "Couldn't restore that version. The file was changed meanwhile. Try again."
- `by`: the actor without its `.g<n>`. `brownie` is Brownie. A principal the app has no row for is `unknown`.
- `restoredFrom` comes from the log's `restore` rows of the file. Without one it is null, and the version shows as any other.
- What to show for a version's bytes is what `DriveFiles.open` decides for a file: text, image, too large or a download.

- [ ] **Step 1: Write the failing tests:** three saves by a person, an agent before and after a move to another runner, and Brownie; a rename in between, a move to another folder of the project, and a move of the folder it is in: every earlier version stays, and each opens and restores (CPO); a save by rename; a file with versions from before it came into the folder; one with versions from another folder in between, with and without a save afterwards: the newest entry is the file as it is; a file deleted, restored and saved again; a purge between two versions, also with an id from before it in the URL; an id of another file; an old path that is no longer the file's own: opening, downloading, restoring and Undo; restoring, and restoring `before` again; restoring a version with equal content and then Undo: both succeed and the list doesn't change; a save that lands between the look and the restore, which Undo brings back; text, markdown, an image, an empty file and one over the limit; a link inside the folder, and one that leads outside (refused as `open` does); a folder and a missing path; an archived project lists and opens and refuses a restore; a blocked, an unreachable and a partly deleted one refuse all; Everyone.
- [ ] **Step 2: Run** the changed test files. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them, with the typecheck of shared and server. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): a file's earlier versions`.

### Task 3: The list of deleted files

**Files:** modify `folder-history.ts`, `file-history.ts`, `routes/project-files.ts` and their tests, `apps/server/src/drive/projects.int.test.ts`.

**Produces:**

```ts
export const deletedEntrySchema = z.object({
  kind: z.enum(["file", "folder"]),
  path: z.string(),
  files: z.number().int(),                              // of a folder: how many this answer found
  id: z.number().int(),                                 // of the newest delete; Restore sends it
  at: z.iso.datetime(), by: changedBySchema,            // the newest delete
});
export const deletedFilesSchema = z.object({
  entries: z.array(deletedEntrySchema),                 // newest first
  since: z.iso.datetime(),                              // how far back this answer looked
  next: z.string().optional(),                          // absent: it covers all the days
});
/** Joins two answers: a folder in both is one row, with both counts and the newer id, time and name; a file in both is its newer delete, with that one's id. */
export function joinDeleted(a: DeletedFiles, b: DeletedFiles): DeletedFiles;
// GET /api/projects/:id/deleted?before=NEXT
```

**One answer** reads the folder's whole log, newest first, from `before` back, at most 50,000 rows, not past `HISTORY_DAYS` and not past the cutoff:
1. It ends only between two operations: the rows of the last one are left for the next answer. An operation that alone is longer than the limit is read to its end. To find where an operation ends, the log is read 1,000 rows past the limit, because rows of others can be between its own.
2. **Keep** the deletes of files. Drop the guard's paths and the folder itself.
   - **Each file's own newest row decides** (project lead), by the row's `fileId`. **Only rows about a file's content count, which are the rows with a hash, and moves.** Every other row is passed over, whatever its kind: a folder's, a link's, a list's, history on or off. If the file's newest row is a delete, it counts as deleted at that path, whatever has or had the name since: a `plan.md` that was deleted is listed also when there is a new `plan.md`. A file that was deleted, restored and then renamed, or whose folder was renamed, was never lost and isn't listed. The same goes for one that was restored under another name: it is still the same file.
   - One answer sees only its own rows, so such a file can still be listed when the move and the delete are in two answers. That is accepted: Task 4 reads the path's whole log, and answers a restore with 404 `nothing_deleted`.
3. **Drop a save's temporary file:** a delete in the same operation and the same folder as a `write` whose content hash is the one the deleted file last had. Nothing else hides a delete: unrelated changes can share an operation. If Task 1 found that the rows don't look like this, the project lead rules first.
4. **Drop what exists now, and find the folders:** walk down from the folder with `list`, only into folders that a deleted path goes through, four at a time. A path that goes through a missing folder belongs to that folder's row, the highest one. Any other path has **one row** (project lead, CPO), by what has its name now:
   - nothing or a folder: the newest delete at the path;
   - a file: the newest delete whose content differs from that file's, by the hash that `list` gives, with no request for each file. A file without a hash to compare is listed. So a build that writes the same files again adds no rows;
   - a link: none, until the link is gone.
5. **`.git`** (CPO): nothing that was deleted in a `.git` folder that is there is listed, neither files nor folders. A deleted folder with a `.git` in it is one row, and comes back whole.

- The log is read with the client that has the 10 s limit for each call. A drive that doesn't answer is `files_unreachable`, as for a listing.
- **After a folder was made again** the log goes on, and what was deleted before is listed (CTO, CPO).

- [ ] **Step 1: Write the failing tests:** a file, two files in one missing folder, a folder in a missing folder, a file in a folder that still exists; a path that was deleted, made and deleted again; one that exists again; a deleted `plan.md` and a new one; v1 deleted, v2 written, deleted and written again: v1 is listed; a removed folder built again with the same content (no rows) and with changed content (those rows); a file without a hash; what was deleted in a `.git` folder that is there, and in one that is gone; a save's temporary file, alone and in one operation with a real delete, and one whose content equals another file's; a file that has another path now isn't listed, also when it was deleted and restored before; a file deleted, and then at the same name a folder, a folder with its own list and history, or a link made and deleted: each time the file is listed, but not while the link is there; a deleted `plan.md` after a new `plan.md` was made and renamed; a folder with its own list, and another file, moved to the name and from it; two files deleted at one path; a limit that falls inside an operation; `.brownie`, and a delete of the whole folder; a purge in the middle; a delete 31 days old; 120 rows with a limit of 50, with an operation across each border and a folder in three answers; empty pages; `joinDeleted`; a name with `/`-like and control characters; Everyone, an archived project, and the three states that refuse. On the real drive: `rm -r` of a folder with 1,100 files through a mount is one row; a program's save by rename lists nothing; **the project's folder deleted and made again still lists its files; a deleted project's folder name used again lists nothing** (CPO, CTO).
- [ ] **Step 2: Run** the changed test files. Expected: FAIL.
- [ ] **Step 3: Implement.** The limits are constructor options, so the tests can make them small.
- [ ] **Step 4: Run** them, with the typecheck of shared and server. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): list a folder's deleted files`.

### Task 4: Restoring deleted files

**Files:** modify `folder-history.ts`, `file-history.ts`, `routes/project-files.ts`, `projects.int.test.ts` and tests.

**Produces:**

```ts
export const restoredSchema = z.object({
  path: z.string(),                                     // where it is now
  renamed: z.boolean(),                                 // the name was taken
  files: z.number().int(),                              // all files of the folder that this restore knows, with those already back; 1 for a file
  failed: z.number().int(),                             // how many of them couldn't be restored; all of them: nothing is back
});
restoreDeleted(segments: string[], row: { kind: "file" | "folder"; id: number }): Promise<Restored>;
// POST /api/projects/:id/deleted/restore { path, kind, id }
```

- **`kind` says which one the person chose:** a file and a folder with the same path can both be deleted, and only that one is restored.
- **A file's `id` is that of its delete, from the row.** Exactly that delete's file is restored, and only if the delete is found at the path by the rules of Task 3. So pressing a row twice never brings another file of the same name.
- **A folder's `id` is that of its newest delete, from the row** (project lead). Only deletes up to that id count, so an old row never brings back what was deleted later, also not when it fills a folder that is there. A file that was restored and deleted again in the folder since then stays away too. Restoring again after some files failed works with the same id.
- **The old path first:** a path that people aren't shown, one with a link or a file above its last name, and one in a `.git` folder that is there get the same 404 as one where nothing was deleted, whatever is there. So does a file while a link has its name.
- It reads the path's own log to its end, with every rule of Task 3 (each file's own newest row decides, by `fileId`, and only rows with a hash and moves count), whatever the page had loaded. Nothing there to restore: 404 `nothing_deleted`, "It was already restored, or it isn't kept any more."
- **Already restored:** before a restore, the deleted file's id is looked up with `find`, because a file restored under another name keeps its id, and the old path's log doesn't show it. If the file exists anywhere, the answer is the same 404, and never says where the file is. In a folder, the files that exist are skipped; if none is left, it is the same 404.
- **Each restore sends `if_unchanged_since`:** the id of the path's newest log row of any kind, read in the same look, not the delete's id: something else may have been at the path since. A folder that only a file in it made has no row of its own: while it is there the drive answers 409, and once it is gone the restore works.
- **On a 412 or a 409 it looks again,** `find` included. A file that is back at its own path is already restored. At its own path a file gets three tries, then it is 409 `version_conflict`, "Couldn't restore that file. Something at its place keeps changing. Try again."; in a folder it counts as failed. At a "(restored)" name, a 412 leads to the next name.
- **After a restore** the file's hash is compared with the deleted one's. If it differs and the old path isn't the file's own any more, it is logged, and it isn't a success: 404 `nothing_deleted` for a file, and one more that failed for a folder. If a file that was there was written over, its content goes back, as after a version's restore. If the old path still is the file's own, the other content is a later save.
- **A file** comes back as it was just before its delete.
- **A folder:** each file as it was just before its own newest delete, four at a time. A file whose place is taken meanwhile is left alone. If some fail, the rest are restored all the same, and the answer counts them; the row then stays, and restoring again brings the others. If every file fails, the answer is a 200 with `renamed` false, `path` the folder's old path, and `files` and `failed` both the number of all its files. A file that exists outside the folder now doesn't count.
- **A taken name:** "plan (restored).md", then "plan (restored 2).md" and so on, before the last extension; a folder "drafts (restored)". A name that gets too long for the drive is shortened before " (restored)", between whole characters. After 100 taken names it is 409 `version_conflict`: for a file with the same words as after three tries, for a folder "Couldn't restore that folder. Try again."
  - A folder counts as taken when another folder has its name. A folder that holds a file that was deleted in this one is where an earlier restore put it, at its own name or a "(restored)" one: the rest go there too.
  - While a file or a link has the folder's name, nothing is restored: 409 `exists`, "Couldn't restore that folder. A file or a link has its name now. Delete that first, then try again." Only if files were deleted under that path in this folder, else it is the 404.
- **Two files that were deleted at one path** come back one after the other, each by its own row. A folder's restore brings the older one only to its own path, and never into a "(restored)" folder.
- An answer that the drive didn't give is `files_unreachable`. Trying again is safe: what is back already is skipped. A folder's restore then starts no further file, and answers once those that run have ended.
- **A 5xx of the drive for one file of a folder:** the others are restored, and the answer is that error instead of a count, because the change may still land and a delete of the project has to wait for it. Trying again restores what is missing, with no second copy.

- [ ] **Step 1: Write the failing tests:** a file, in a folder that exists and in a missing one; a folder whose files went on different days, one of them changed in between; a taken name for a file without an extension, `.env`, `a.tar.gz` and a folder, once and twice; a file deleted, and then at the same name a folder, a folder with its own list and history, or a link made and deleted: each time the file comes back; a file and a folder deleted at one path, each restored by its `kind`; a change at the path after the look; a name of 255 bytes; one of twelve fails, then again, also with a 5xx; a deleted `plan.md` comes back beside a new one; one row pressed twice, also at once; two deletes at one path, one after the other; a link at the name; the `.git` cases; a folder whose name a file has: refused, then restored once that file is deleted, and that file comes back beside it; each path that isn't the folder's own: the same 404; the comparison after a restore, for a file and in a folder; all names taken; a folder of more than 1,000 files; a file restored under a taken name and then again, the same for a folder, and two at once: each leaves one copy, also on the real drive (if two at once still make two copies under different names there, tell the project lead before building around it); a path from before the cutoff, with `..`, and inside `.brownie`; the drive's log names the person; each state that refuses, and that a running restore holds up a delete of the project. On the real drive: a whole project folder deleted and made again gets its files back, each agent of the project reads them, and one that isn't assigned gets a 404. **A file with versions from before it came into the folder, then deleted** (CTO), once without a save here and once after one: its row has the path, the time and the name of the delete in this folder, the restore brings the content it had here last, and its versions afterwards, by the list and by an older id in the URL, hold nothing from before it came into the folder.
- [ ] **Step 2: Run** the changed test files. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them and the typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): restore deleted files`.

### Task 5: Versions on screen

**Files:** create `apps/web/src/features/files/versions-pane.tsx`, `version-list.tsx`, `changed-by.tsx`, `history-api.ts` and tests; modify `features/files/root.tsx`, `file-strip.tsx`, `file-browser.tsx`, `open-file.tsx` (what it shares), `features/projects/project-root.ts`, `routes/_app/projects.$id.$.tsx`.

**Produces:**

```ts
// FileRoot gains; only a project and Everyone have it
history?: {
  versions(path: string): Promise<FileVersion[]>;
  openVersion(path: string, id: number): Promise<OpenFile>;
  rawVersionPath(path: string, id: number, download?: boolean): string;
  restoreVersion(path: string, id: number): Promise<{ before: number }>;
  deleted(next?: string): Promise<DeletedFiles>;
  /** Sends the row's path, kind and id. The answer has `path`, `renamed`, `files` and `failed`. */
  restoreDeleted(row: DeletedEntry): Promise<Restored>;
  /** Why nothing can be restored now: the project is archived. */
  held?: string;
};
// The route's search: { details?: "agents"; view?: "versions" | "deleted"; version?: number }. Anything else is dropped.
/** A person, an agent, "Or's Chief of Staff", "Brownie" or "Unknown". */
export function ChangedBy(p: { by: ChangedBy }): ReactNode;
```

- **History,** a ghost button with the `History` glyph in the strip of an open file, beside Download and Delete; its label is hidden below `md`. With unsaved changes it is held, and says "Save or discard your changes to see earlier versions."
- **Versions mode** keeps the strip, with **← Back to file** at its right. Escape does the same. The list is beside the look when the pane has 40rem, else the narrow layout: the list, then the look under "← Versions", with **Restore this version** at the bottom, 40px, above the safe area. `version` in the URL says which one shows, so Back goes from the look to the list.
- **The list:** "Earlier versions", newest first, 56px rows: the time, who (an agent by its name, with the handle in the tooltip and for a screen reader), "Restored from 22 Dec, 09:14" in muted ink, the size at the right. The first is "Now · current" and can't be restored. The newest earlier one is selected on open. Up and Down move the selection. Below: "Earlier versions are kept for 30 days."
- **The look** has "22 Dec, 09:14 · saved by Dev @dev · 3.2 KB", then the viewers a read-only root has: markdown Rendered with Source beside it, text, an image. Else "This version can't be shown here. Download it." with **Download this version**. Failed: "Couldn't load this version." with Retry.
- **Restore this version:** "Restoring…" with a spinner. Then the file, with the restored text, and a toast "Restored the 22 Dec, 09:14 version · Undo". Undo restores `before`. A failed Undo says so in a toast that stays until closed: "Couldn't undo the restore of plan.md. Open History to try again.", or when refused "Couldn't undo the restore of plan.md. <reason>". A failure is a crimson line above the button: "Couldn't restore that version. Try again.", or the server's reason when the files can't be reached or changed. After a change made meanwhile, the list is read again.
- **States:** none earlier: "No earlier versions. Each save from now on is kept." Loading: still rows. Failed: "Couldn't load versions" with Retry. A version that expired meanwhile: "That version isn't kept any more.", and the list is read again.
- **An archived project:** everything but the restore, which is held with "Restore the project to change its files." beside it.
- **Focus:** the selected row on open; the file's name after a restore; History on leaving.
- A save by somebody else while the mode is open adds its row at the next Refresh or `projects_changed`, and never moves the selection.

- [ ] **Step 1: Write the failing tests:** each of the above, wide and narrow; a reload and Back on each URL; `view=versions` on a folder, a missing file, an agent's page and a skill's (ignored); an unsaved draft, by the button and by a typed URL; a long version line at 390px and 200% text; a private Chief of Staff's name; the root without `history` draws as before.
- [ ] **Step 2: Run** `pnpm vitest run apps/web/src/features/files apps/web/src/features/projects`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them and the web's typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): a file's earlier versions`.

### Task 6: Deleted files on screen

**Files:** create `apps/web/src/features/files/deleted-files.tsx` and its test; modify `file-browser.tsx`, `empty-root.tsx`, `features/projects/project-menu.tsx` and tests.

- **Where:** **Deleted files…** in the page's ⋯, also on Everyone's and an archived project's. An empty project and an empty Everyone show it beside **Upload files** as a ghost, always, also when nothing was deleted. At 390px side by side if they fit, else stacked, 40px high. An empty archived project has no buttons.
- **The view** takes the file pane's place; the tree stays. Heading "Deleted files", **← Back to files**, a search by name, then rows grouped by day, 56px: the glyph, the name (a folder's with "/"), the folder it was in, "12 files" for a folder, "Deleted 09:14 by @dev", and a ghost **Restore**, 40px on touch. 50 rows, then "Show 50 more". A row's key is its kind and path. At 390px "by" goes to a second line, and Restore stays at the right.
- **Restore:** the row says "Restoring…", with the time that has passed after 10 s, and stays until it is done. Several can run at once. Then the row leaves, with "Restored plan.md · Open", or "Restored as plan (restored).md because plan.md exists · Open". A failure stays in the row: "Couldn't restore. Try again.", or the server's reason. For a folder with some left: "Couldn't restore 3 of its 12 files. Try again." Both numbers come from the answer (`failed` and `files`), never from the row. When every file failed (`failed` equals `files`): "Couldn't restore that folder. Try again.", with no "Open". A restore that was cut off has no numbers. Once the list is read again: "Couldn't restore that folder. Try again." while it has the folder's row, else "Couldn't restore the whole folder. Try again." with "Open"; for a file "Couldn't restore. Try again." While a folder's row stays, listed rows below its path whose id isn't newer are hidden, except in a search. After `nothing_deleted` the row stays without Restore.
- **A restore that fails after the view was left** says so in a toast that stays until closed: "Couldn't restore <name>. Try again.", or "Couldn't restore <name>. <reason>" with the server's reason (a reason that already starts with "Couldn't restore" is shown alone). A folder with some left: "Couldn't restore N of the M files in <folder>. Try again." The toast has **Deleted files**, which opens the view.
- **The end of the list:** "Deleted files are kept for 30 days." While `next` is there, above it: "Showing files deleted since 14 Dec." and a ghost **Look further back**. While it looks, "Looking…" with a spinner, and the list stays usable. A batch without a row still moves the date. Failed: "Couldn't look further back. Try again.", with the list and the date as they were. A search without a match says "No matches since 14 Dec." then, else "No deleted files match “plan”."
- **Empty:** "Nothing deleted in the last 30 days." **Failed:** "Couldn't load deleted files" with Retry.
- **An archived project:** Restore is held, with "Restore the project to change its files." once above the list.
- **Focus:** the heading on open; on leaving, the button or ⋯ it came from; after a restore the next row's Restore, else the one before, else the heading.
- With unsaved text in the editor, opening the view asks first, as leaving the page does.
- Undo in the toast of a delete works as before, and the row then leaves this list at its next read.

- [ ] **Step 1: Write the failing tests:** each of the above; a folder in two batches; the date over a batch with nothing; two restores at once, one failing; a file's row whose name a new file has, restored with its id; a folder's row, restored with its id; the older file's row after the newer one was restored; restore of a row that somebody else restored; days around midnight and a change of summer time; a name with control characters; reload, Back and a direct link; focus from both ways in.
- [ ] **Step 2: Run** the changed test files. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them and the web's typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): find and restore deleted files`.

### Task 7: Docs, DESIGN.md and the running app

**Files:** modify `DESIGN.md` (section 6 of docs/designs/projects.md, Empty root, and the toasts), the docs' Projects page, and `docs/superpowers/specs/2026-12-26-projects-checks.md` (one line that check 2's replaced files are settled by mindmount 0.0.2-rc.1).

- **The docs say:** where History and Deleted files are; that versions are kept for 30 days, and saves by the same person or agent within a minute can become one; "Deleted files shows the last deleted file of each name, also when a new file has that name now." (CPO); that agents can't see either; that links aren't kept; that restoring a folder brings each file back as it was before its own delete; "A restored folder also has files that were deleted in it earlier." and "If it holds a git repository, git may then report an unfinished merge or an old lock file." (project lead); that an archived project's versions can be read but not restored; and, in these words, "A file moved into a project shows only the versions from after it was moved there." (CPO).
- [ ] **Step 1: Write the texts,** and check each against the code.
- [ ] **Step 2: Check in the running app** with a real drive on your own ports: saves by a person, by an agent's mount and by a program that replaces the file; restore and Undo; `rm -r` of 2,500 files, then its restore; the drive stopped in the middle, then again; a project deleted and its name used again; an archived project; everything at 390px, dark, 200% text and by keyboard.
- [ ] **Step 3: Screenshots** of every new state at 1440 and 390px, light and dark, to /tmp, for the design review.
- [ ] **Step 4: Run** the docs' checks and every test file this PR changed. Expected: PASS.
- [ ] **Step 5: Commit** `docs: earlier versions and deleted files`.

---

## The PR

- Draft, base `feat/projects-5-archive-delete`, opened after Task 2. The project lead reads the title and the text first, and says when to push.
- **Known limits:** links have no history; a restore of a very large folder takes as long as its files, one by one; a file's versions from before it came into the folder aren't shown. A deleted file isn't listed while a link has its name. A restored folder also has files that were deleted in it earlier. If it holds a git repository, git may then report an unfinished merge or an old lock file.
- Done when every task is reviewed, a whole-branch review is clean, CI is green, and the designer has seen the screenshots.
