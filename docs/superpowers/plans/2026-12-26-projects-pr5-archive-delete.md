# Projects PR 5: archive, restore, delete — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** People archive, restore and delete a project. A Chief of Staff archives and restores, and asks its person to delete.

**Architecture:** Archive and restore are two more `ProjectService` jobs in the lists' queue. A delete is marked in the database by a queue job and then runs on the server, outside the queue and outside the request, in steps that can all be repeated. The request to delete is a third kind of the existing form request, and approving it starts the same delete. The web follows a delete through the project's own state, so every device and every reload shows the same.

**Tech Stack:** Fastify, zod 4, drizzle, mindmount 0.0.2-rc.1, React 19, TanStack Router and Query, vitest, Testing Library.

**Spec:** `docs/superpowers/specs/2026-12-26-projects-design.md` §7, with §2.3, §3 and §5. **Checks:** `…-projects-checks.md`, check 3. **Design:** sections 2.1, 7, 9, 10.2, 10.3 and 12.4-12.9 of the approved UI design, in `docs/designs/projects.md`; where it and §7 differ, §7 wins. **Index:** `docs/superpowers/plans/2026-12-26-projects.md`.

## Global Constraints

The index's Global Constraints apply in full. Branch `feat/projects-5-archive-delete`, based on `feat/projects-4-on-an-agent`. The project lead merges the lower branches in. Tasks 1-6 are server work and need nothing from PR 4's web tasks; Task 7 starts once the lead says those are in.
- **Not here:** versions, Deleted files, and their buttons.
- **Archiving cuts off everybody but people:** the assigned agents, what they spawned, running or not, and every Chief of Staff. People can still open and download the files.
- **Nothing waits for the queue inside a transaction or while it holds a row lock.** Rows are locked in the order project, then request.
- **`delete_started_at` is never cleared.** Once it is set, restore is refused.
- **No text says that history is gone.** It says "all their earlier versions" are deleted, and the docs say what stays.
- **Nothing on screen is optimistic about access.**
- Project names are untrusted text: `visibleControls` on the web, `inline` for agents.
- Everything works at 390px, at 200% text, in dark mode and by keyboard alone.
- Copy is quoted from this plan and the spec, word for word.

## Review Focus

1. **A large upload is running while its project is archived and deleted.** The delete waits for it, and a new project with the same folder never shows the file. Tasks 2, 3 and 4.
2. **The drive stops answering halfway through a delete, and the late call lands afterwards.** The project's row stays until no such call can land any more. Task 3.
3. **The server restarts during a delete that a request approved.** The project says it was partly deleted, the card is open again, and either one finishes it. Tasks 3 and 5.
4. **Somebody restores the project while another person has the delete dialog or the card open.** Nothing is deleted, and both learn why. Tasks 3, 5, 9 and 10.
5. **A person with unsaved text in a project's file when it is archived or deleted.** The text stays on screen and can be copied out. Task 8.

---

### Task 1: Archive and restore

**Files:** modify `packages/shared/src/projects.ts` and its test, `apps/server/src/projects/project-service.ts`, `project-errors.ts`, `project-notes.ts` and their tests, `apps/server/src/agents/notices.ts`, `apps/server/src/routes/projects.ts` and its test.

**Produces:**

```ts
// projectSchema gains
archived: z.object({ at: z.string(), by: z.string().nullable() }).nullable()       // by: a principal's ref
deletion: z.discriminatedUnion("state", [
  z.object({ state: z.literal("running"), startedAt: z.string(), by: z.string().nullable() }),
  z.object({ state: z.literal("stopped") }),
]).nullable()
// projectsSchema gains; `projects` stays the live ones, so no reader of it changes
archived: z.array(projectSchema)                                                   // newest archive first

// ProjectService
archive(by: Actor, id: string): Promise<Project>;
restore(by: Actor, id: string): Promise<Project>;
archivedByName(name: string): Promise<Project>;        // 404 as byName; a live one is project_not_archived
// ProjectNotes
archived(by: Actor, project: ProjectTold, agentIds: string[]): Promise<void>;
restored(by: Actor, project: ProjectTold, agentIds: string[]): Promise<void>;

// POST /api/projects/:id/archive and /restore answer 200 with the project
```

- `get(id)` answers archived projects too. `list().projects`, `byName`, `folders`, `ofAgent` and every change but `restore` stay with live ones. An archived project's `agents` are the assigned ones that would have access again.
- `deletion` is `stopped` while `delete_started_at` is set and no delete of the project runs in this process. Until Task 3 it can only be `null` or `stopped`: `ProjectService` takes `deleting: (id: string) => { startedAt: Date; by: string } | undefined`, and `app.ts` passes one that answers `undefined`.

**Archive,** one `exclusive` job: the live row; `lists.write(id, { empty: true })`; then save `archived_at` and `archived_by` where `archived_at` is still null. If the save fails, `exclusive` writes the list again. A project that is archived already is a success that changes nothing: no note, no action.

**Restore,** one `exclusive` job:
1. The archived row. A live one is a success that changes nothing. With `delete_started_at` it is refused.
2. If the folder is known to be `blocked`, write its (empty) list first, as an add does. This throws while it is still blocked.
3. Clear `archived_at` and `archived_by`, then `lists.write(id)`.
4. If that fails, put both back as they were, `#changed`, and throw. If putting them back fails too: log it, `#changed`, and throw, as `#add` does.

After the job: `#changed`, the notes, then a Chief of Staff's action (`project_archived`, `project_restored`; Task 6 adds the verbs, so until then this call is left out).

| Refused with | Status, code | Message |
|---|---|---|
| the folder is blocked, archive | 409 `project_blocked` with `stillHasAccess` | Couldn't archive Brownie, so its agents may still have access. REASON |
| the same, with no assigned agents or `stillHasAccess` false | the same | Couldn't archive Brownie. REASON |
| the folder is blocked, restore | 409 `project_blocked` | Couldn't restore Brownie. REASON |
| another drive error | 503 `project_drive_failed` | Couldn't archive Brownie. Try again. / Couldn't restore Brownie. Try again. |
| restore while a delete runs | 409 `project_deleting` | Brownie is already being deleted. |
| restore after a delete stopped | 409 `project_partly_deleted` | Brownie was partly deleted, so it can't be restored. Delete it again to finish. |
| `archivedByName` finds a live project | 409 `project_not_archived` | Brownie isn't archived. Archive it first. |

REASON is `needsRepair(folder)`.

**Notes,** to the assigned agents and those along with them, each with the full path as `added` has it:
- Archived: "The project Brownie was archived by @or. You can't read or write PATH/ now." On a Host runner: "The project Brownie was archived by @or. Don't open PATH/ while it's archived."
- Restored: "The project Brownie was restored by @or. You can read and write PATH/ again."

- [ ] **Step 1: Write the failing tests,** with the fake drive:
  - archive: the list is emptied before the row changes; then nobody is on it, with an assigned agent, its spawned agent, a session and two Chiefs of Staff in the test; the rows in `project_agents` stay;
  - restore: the same subjects are back; an agent that was archived meanwhile isn't, and one unarchived meanwhile is;
  - each failure in the table, with the row, the lists and the notes as before; a failed undo of a restore calls `changed` and the lists match the rows;
  - an archive and a removal of an agent at once; two archives at once: one note;
  - `get`, `list`, `byName`, `ofAgent`, `folders` and `archivedByName` with a live, an archived and a partly deleted project;
  - `create` with an archived project's name is still refused, and says so;
  - the notes for a Docker and a Host agent, its session and its spawned agent; no agent assigned: no note; a name with a mention in it;
  - an archived project isn't in an agent's instructions or its `list_projects`.
- [ ] **Step 2: Run** `pnpm vitest run packages/shared/src/projects.test.ts apps/server/src/projects apps/server/src/routes/projects.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** The web's fixtures of a project get `archived: null, deletion: null`.
- [ ] **Step 4: Run** them, with the typecheck of shared, server and web. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): archive and restore a project`.

### Task 2: An archived project's files don't change

**Files:** create `apps/server/src/projects/project-writes.ts` and its test; modify `apps/server/src/routes/project-files.ts` and its test, `project-service.ts` (`folder`, and the README of `create`), `project-errors.ts`.

**Produces:**

```ts
/** The changes Brownie makes in projects' folders, counted, so that a delete can wait for them. */
export class ProjectWrites {
  constructor(d: { now?: () => number; settleMs?: number });                        // settleMs: 60_000
  /** Counts `fn` until it settles. One that ends without a clear answer may still land for `settleMs`. */
  during<T>(projectId: string, fn: () => Promise<T>): Promise<T>;
  /** Until nothing runs and nothing can still land. Rejects with the signal's reason. */
  quiet(projectId: string, signal: AbortSignal): Promise<void>;
}
// ProjectService.folder's answer gains `archived: boolean`. It refuses a project whose delete has started.
```

- Every change of `project-files.ts` (save, upload, new folder, delete, undo) runs in `during`, and **reads the project inside it**. So a change is either counted before the archive is saved, or sees the archive and is refused. It is refused before an upload's body is read, and the connection closes as for other refused uploads.
- An archived project refuses every change with 409 `project_archived`: "This project is archived. Restore it to change its files." List, open, raw and download work.
- Once `delete_started_at` is set, every call answers 409 `project_partly_deleted` or `project_deleting`, reads too, with the messages of Task 1.
- Everyone is neither counted nor refused.
- A change that started before the archive may finish after it. That is fine: the delete waits for it.

- [ ] **Step 1: Write the failing tests:** each change on a live, an archived and a partly deleted project, and each read; an upload whose body is still arriving when the project is archived finishes with 201, and `quiet` resolves only then; a change that starts after the archive's save is refused, and the fake drive saw no call; a change that ends with the drive's `timeout`, `connection_lost` or another 5xx keeps `quiet` waiting for a minute (fake timers), one that ends with a refusal doesn't; `quiet` with an aborted signal; the README of a new project counts.
- [ ] **Step 2: Run** `pnpm vitest run apps/server/src/projects/project-writes.test.ts apps/server/src/routes/project-files.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them and the server's typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): an archived project's files are read-only`.

### Task 3: Deleting for good

**Files:** create `apps/server/src/projects/project-delete.ts` and its test; modify `apps/server/src/drive/client.ts`, `client.test.ts` and `testing/fake-drive.ts`, `drive/acl-sync.ts` and its test (`whenSettled`), `routes/projects.ts`, `project-errors.ts`, `apps/server/src/app.ts`.

**Produces:**

```ts
// DriveClient gains. Like `removeFolder`, `purge` takes `o?: { timeoutMs?: number; signal?: AbortSignal }`, new there too.
/** Removes the past versions at or below the path; `before`: only those of a change with a lower id. Over the drive's limit: `too_large`. */
purge(path: string, o?: { before?: number; timeoutMs?: number; signal?: AbortSignal }): Promise<void>;   // POST /v1/history/purge, `before` as a string of digits
/** The id of the newest change of any kind in the folder, at any depth. */
lastChangeId(path: string, o?: { signal?: AbortSignal }): Promise<number | undefined>;                 // GET /v1/changes, recursive, without `op`
/** The files at any depth, up to the drive's 1,000. */
glob(path: string, pattern: string): Promise<{ paths: string[]; complete: boolean }>;                  // POST /v1/glob; a missing folder is empty

// AclSync
whenSettled(projectId: string, o?: { signal?: AbortSignal }): Promise<void>;       // new: throws FolderBlockedError while the project is blocked

// packages/shared/src/projects.ts
export const fileCountSchema = z.object({ files: z.number().int(), more: z.boolean() });   // more: over 1,000

// project-delete.ts
export class ProjectDelete {
  /** Answers once the delete is marked and running. */
  start(by: Actor, id: string, typedName: string, o?: { requestId?: string }): Promise<Project>;
  running(id: string): { startedAt: Date; by: string } | undefined;                // ProjectService's `deleting`
  countFiles(id: string): Promise<FileCount>;                                      // an archived project's, without `.brownie`
  /** The app's close: aborts what runs and waits for it to stop. */
  stop(): Promise<void>;
}
// POST /api/projects/:id/delete { name } answers 202 with the project
// GET  /api/projects/:id/file-count
```

**Start,** one `exclusive` job, in this order. Nothing is marked if a step fails.

| Check | Status, code | Message |
|---|---|---|
| no project | 404 `project_not_found` | Project not found. |
| live | 409 `project_not_archived` | Brownie isn't archived. Archive it first. |
| a delete of it runs | 409 `project_deleting` | Brownie is already being deleted. |
| `!typedNameMatches(typed, name)` | 422 `project_name_mismatch` | Type the project's name exactly as shown. |

1. Not marked yet: `lists.write(id)`, which has the folder at its place with nobody on its list, or throws. Marked by an earlier try: a `stat` of the place, which proves that the drive answers. `FolderBlockedError` gives 409 `project_blocked`, "Couldn't delete Brownie. REASON"; another drive error gives 503, "Couldn't delete Brownie. Try again."
2. Count the files. On a repeated delete the count is unknown, because some may be gone.
3. One transaction: lock the project's row, check again that it is archived and has this name, lock the request if there is one (Task 5), save `delete_started_at` if it is null.
4. Enter it in the map of running deletes, `#changed`, and start the run without waiting for it. Once the app is closing, nothing more is marked.

**The run,** outside the queue. No lock and no transaction is held while it waits or calls the drive. Its calls to change things go through `drive.as(<the person>).within([place])`, 2 minutes each. Looking uses the client with the 10 s limit.
1. `writes.quiet(id)`, then `acl.whenSettled(id)`, together at most 5 minutes. After that it stops, as for any failure.
2. A **pass** over the folder:
   - The run finds the folder by its id and makes sure it's at its place. Nothing has the id any more: go on if nothing is at the place (if it was there a moment before, the pass is tried again), or if a folder is there that no project and not Everyone has (a late write can have made it, and this place belongs to the project until its row is gone). Anything else is a failure, logged with what is where, and is not tried again. Before a folder of nobody's is purged, one warning names the project's and the folder's ids.
   - Another project's folder or Everyone's anywhere inside it is a failure.
   - `purge`, look the folder up by its id again, `removeFolder`, `purge`.
   - Look again: nothing is at the place, and nothing has the stored id. Otherwise the pass failed.
3. A call that got no clear answer may still land: any failure except a drive refusal with a status under 500, and an abort too. The pass is tried again after 1, 2, 4 and 8 s. Once one works, wait a minute and make one more pass. Which projects have such a call is kept until a delete of them ends well, also when this run stops.
4. In an `exclusive` job, one transaction: lock the project's row, settle the requests (Task 5), delete the row. Its assignments go with it.
5. Take it out of the map, then `#changed`. This happens after a failure too, and then the project reads `stopped`. A failure is logged once with the project's id and the step.

**Over the drive's limit of 100,000** (`too_large`):
- A purge of everything is split by change id: `purgeBefore(from, to)` tries the purge with `before: to`, and on `too_large` does `purgeBefore(from, middle)` and then `purgeBefore(middle, to)`. It starts with 0 and the folder's `lastChangeId` plus 1, and ends with one purge without `before`. Not by time: a delete adds a version of its own, which counts, and a folder's removal adds them all at almost the same moment. Each version has its own change id, so a single id that is still too large is a failure.
- A folder is emptied from below: each folder in it, `.brownie` included, by the same function, then its files one by one, then itself. The folder's id is checked again before each subfolder, before the files and before the last removal.

**No row, no folder:** a delete that finds nothing on the drive still ends well.

- [ ] **Step 1: Write the failing tests.** `client.test.ts`: the two new calls, their bodies, `too_large`, a missing folder. `acl-sync.db.test.ts`: `whenSettled` throws for a blocked project, also when it becomes blocked while it waits, and rejects on an aborted signal. `project-delete.db.test.ts`, with the fake drive and fake timers, which gains versions, a limit for one call and calls that land late:
  - the order of the calls, their `act`, and that no transaction is open during any of them;
  - each refusal of the table, with nothing marked; the name with other white space, in another Unicode form and in another case;
  - the drive fails at each step in turn: the project reads `stopped`, restore is refused, and a second `start` ends well;
  - an unanswered `removeFolder` that lands 30 s later: the row is there until a pass a minute after the first good one;
  - the same, but the run stops, and the next `start` waits that minute too;
  - a running upload holds the run; an upload that lands during the pass is gone afterwards;
  - an unsettled list holds it; after 5 minutes the run stops;
  - something else is at the place, when marking and when repeating;
  - 250 files with a limit of 100, in one folder and in nested ones, with 250 versions;
  - more files than the limit, all deleted at the same moment, and more versions than that made at the same moment;
  - two starts at once: one runs, the other is `project_deleting`;
  - `stop()` during a pass: it resolves, and the project reads `stopped` after a new start of the app;
  - boot with a marked project: it reads `stopped`, nobody is on its list, and its folder isn't made again;
  - afterwards: the name and the folder can be used again, and `blocked(id)` is false;
  - `countFiles`: none, 3 with `.brownie` beside them, 1,000 and 1,001; for a live project 409 `project_not_archived`; the drive doesn't answer or stops early: 503 `project_drive_failed`, "Couldn't count the project's files. Try again."
- [ ] **Step 2: Run** the four test files. Expected: FAIL.
- [ ] **Step 3: Implement.** `drive:types --check` must stay green: both calls are in the pinned types.
- [ ] **Step 4: Run** them and the server's typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): delete an archived project for good`.

### Task 4: Proof on the real drive

**Files:** modify `apps/server/src/drive/projects.int.test.ts`, `client.int.test.ts` and `apps/server/src/runtime/docker/archive-saves.int.test.ts`.

If an answer differs, stop and ask the tech lead.

- [ ] **Step 1: Write the tests:**
  - **Archive on a running mount** (CTO): an assigned agent, its spawned agent and a Chief of Staff each have the project open in a real mount. After the archive each fails to list, read and write by the exact path, also in a folder it was already in. After the restore all three work again, without a remount.
  - An archived project's files: a person lists and opens them, and the drive's list of the folder is empty.
  - **A reused folder** (CTO): a project with small files, 6 MB files, several versions and a file deleted earlier is deleted. A new project gets the same folder. Its agent finds none of the old files, a read of each old path at an earlier time is a 404, and `purge` with `dry_run` right before it finds no versions.
  - **An upload that started before the delete:** its last bytes arrive after the delete was asked for. The delete waits, and neither the old folder nor the new project has the file.
  - An upload by an assigned agent that started before the archive and ends after the delete is refused, and makes no folder.
  - The log names the person for the folder's delete, and has one `purge` row on the folder's path after its last change. PR 6 needs that row.
  - `glob` counts files at any depth and no folders; 1,001 files give `complete: false`.
- [ ] **Step 2: Run** them on your own ports, one file at a time. Expected: PASS. For the reused folder and the upload, take out the code that each guards once, and see it fail.
- [ ] **Step 3: Commit** `test(server): archive and delete on the real drive`.

### Task 5: A request to delete

**Files:** create `packages/shared/src/delete-requests.ts` and its test, and a generated migration; modify `packages/db/src/schema/agents.ts`, `packages/shared/src/access-requests.ts` (the kinds), `form-requests.ts`, `messaging.ts`, `chat.ts`, `apps/server/src/forms/form-service.ts`, `form-view.ts` and tests, `inbox/inbox-store.ts`, `agents/chat-store.ts`, `agents/notices.ts`, `routes/form-requests.ts` and its test, `projects/project-service.ts` (`restore`), `projects/project-delete.ts`, `app.ts`.

**The table:** `kind` gains `delete_project`; `project_id` (uuid, null, `on delete set null`), `project_name` (text, null), `approving_since` (timestamptz, null).
- The shape of a `delete_project` row: `project_name` set, no `capability`, no `title`, no `fields`, never `provided`. The other kinds have none of the three columns.
- `approving_since` only on an open `delete_project` row.
- One open request per agent and project: a partial unique index, like `form_requests_open_access_idx`.

**Produces:**

```ts
// delete-requests.ts
export const requestProjectDeletionArgsSchema: z.strictObject({ project: projectArg, reason: collapsed });
export const deleteOutcomeSchema = z.enum(["approved", "restored", "deleted"]);
// formRequestViewSchema gains; null for the other kinds
deleting: z.object({
  projectId: z.string().nullable(),                                  // null once the project is gone
  name: z.string(),
  outcome: deleteOutcomeSchema.nullable(),                           // approved; or why it was withdrawn
  files: fileCountSchema.nullable(),                                 // with `approved`, when it is known
}).nullable()

// FormService
requestDeletion(caller: AgentRecord, project: { id: string; name: string }, reason: string): Promise<{ id: string; addressee: string }>;
approveDeletion(user, id: string, typedName: string): Promise<FormRequestView & { agentRef: string }>;
/** In the delete's first transaction, with the project's row locked. Refuses one that isn't open. */
startApproving(tx: Exec, id: string, projectId: string): Promise<void>;
/** The delete stopped, or the server started: open again; withdrawn if its agent has ended meanwhile. */
clearApproving(projectId?: string): Promise<void>;
/** In the delete's last transaction. Answers what to run after the commit. */
settleDeleted(tx: Exec, projectId: string, o: { requestId?: string; by: string; files: FileCount | null }): Promise<() => Promise<void>>;
/** After a restore's list is written, in the same queue job. */
withdrawRestored(projectId: string, by: Actor): Promise<void>;
// POST /api/form-requests/:id/approve takes an optional { name }, required for this kind (422 project_name_mismatch without it)
```

- **Asking** follows `requestAccess`: the caller's row locked, the overdue one settled, the open cap, `firstHumanUp`, the Inbox item. The project's row is locked `for share` first and must be archived with no delete started. Else the tool's errors are `project_not_archived`, `project_deleting` and `project_partly_deleted`. A second request while one is open: "You already asked to delete Brownie; wait for the answer (request ID)."
- **`overdue` is false while `approving_since` is set.** It is the one rule that the sweep, the views, the Inbox and the routes share. `withdrawFor`, `decline` and `lockOpen` leave such a request alone; a decline or a second approval answers 409 `project_deleting`.
- **Approving** calls `ProjectDelete.start` with the request's id. If the project is live, the request is withdrawn as `restored` and the answer is 409 `not_open`. The one that approves is always the addressee.
- **When the delete ends:** the request it came from becomes `answered` with the outcome `approved`; the project's other open requests become `withdrawn` with `deleted`, resolved by the person who deleted it.
- **Restoring** withdraws after the list is written, not in the restore's transaction: a restore whose list fails is undone, and the requests must still be open then. A failure to withdraw is logged and the restore stands. The approval's own check covers that and a crash in between, and the next archive withdraws what is still open, as `restored`, in its queue job before the archive is saved; a failure there is logged too. §7 of the spec changes with this commit.
- `clearApproving()` runs at boot, before the routes answer. When a delete that a request started stops, it is tried until it works or the app stops, after 1, 2, 4 and then every 8 s. Until then the project reads as `running`, and a second delete, an approval and a decline answer `project_deleting`. After a start that failed, the tries run outside the queue.
- The card's `running` and `stopped` come from the project's `deletion`, so nothing of them is stored on the request.

**Notices to the asking agent,** each once, delivered like an access request's:
- approved: "@or approved your request: the project Brownie is deleted." It goes out once the delete has ended well, never at the click. A delete that stops sends nothing.
- declined: "@or declined your request to delete the project Brownie. It's still archived. Restore it if it's still needed." and the person's note as today
- expired: "Your request to delete the project Brownie expired after 24 hours with no answer. You can ask again. It's still archived. Restore it if it's still needed."
- In both, the two sentences about the archive are left out unless the project is still archived and no delete of it has started. "You can ask again." is left out under the same condition.
- withdrawn: "The project Brownie was restored by @or, so your request to delete it was withdrawn." / "The project Brownie was deleted by @or, so your request to delete it was withdrawn." None to the one who restored it itself. When it isn't known who did it, "by @or" is left out.

**Push and Inbox:** the push says "Needs approval to delete a project", and the Inbox row "Asked to delete a project". Neither has the name or the reason. Resolved, the row reads "Approved · Delete Brownie · 11:53", and the same with Declined, Expired and Withdrawn.

- [ ] **Step 1: Write the failing tests:** the table's checks; asking for a live, an archived, a partly deleted and an unknown project, twice, at the cap, and after an expired one; approving with the right and a wrong name, as somebody else (404), twice at once, and after a restore; decline, expiry, the sweep and the agent's end, each before, while and after `approving_since` is set; a delete that stops, with the request inside and past its 24 hours; its agent ended meanwhile; a restart in the middle; a person deletes from the page while two agents have asked; a restore whose list fails leaves the request open, and one that works withdraws it; the view of each state, also after the project is gone; the notices, once each, with a name that has a mention in it; no approved notice while the delete runs or after it stopped; declined and expired for an archived, a restored and a partly deleted project; that push texts have no name.
- [ ] **Step 2: Run** the changed test files. Expected: FAIL.
- [ ] **Step 3: Generate the migration** with the repo's script, read it, and implement.
- [ ] **Step 4: Run** them, the other `forms` and `inbox` tests, and the typecheck of db, shared, server and web. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): an agent can ask to delete a project`.

### Task 6: The Chief of Staff's tools

**Files:** modify `packages/shared/src/org-tools.ts`, `chat-actions.ts`, `apps/server/src/mcp/tools/org-tools.ts`, `list-projects.ts`, `chief-of-staff/org-actions.ts`, `workspace/chief-of-staff-section.ts`, `agents/chat-store.ts`, `projects/project-service.ts` (its actions), `apps/web/src/features/chat/action-copy.ts`, and their tests.

- **Tools,** all three in `OWNER_GATED_TOOLS`: `archive_project(project)`, `restore_project(project)` and `request_project_deletion(project, reason)`. Descriptions: "Archive a project: its agents and Chiefs of Staff can't open its files until it is restored. Nothing is deleted." / "Restore an archived project: the same agents can open its files again." / "Ask your person to delete an archived project for good. They approve it from chat or the Inbox. You get a notice with the answer, and can keep working."
- `request_project_deletion` answers "Asked Or to delete the project Brownie (request ID). You get a notice with the answer; you can keep working."
- `list_projects` gives a Chief of Staff whose owner is enabled an `archived` list: the name and the day. No other agent's answer changes.
- **Action lines:** `project_archived` ("Archived project", icon `Archive`) and `project_restored` ("Restored project", `ArchiveRestore`), with the failed forms "archive project" and "restore project". A refused `restore_project` names the archived project. The request has no line: its card is in the same chat.
- **A project's name in a line** links to its page while the project exists, archived or not, because an archived project has a page now. Once its delete has started or it is gone, the name has the style of something that no longer exists.
- **Instructions** (`chief-of-staff-section.ts`): "You can create projects, assign agents to them, and archive and restore them. Archiving stops a project's agents from opening its files until it's restored, so archive one only when your person wants it closed or deleted. To delete one, archive it and ask with `request_project_deletion`; your person approves. Suggest folders by domain, and create them only if your person agrees."

- [ ] **Step 1: Write the failing tests:** each tool's success and every refusal, with an enabled and a disabled owner; a plain agent has none of them; the lines and their links for a live, an archived, a partly deleted and a deleted project; `list_projects` for a Chief of Staff, an assigned agent and an unassigned one; the instructions.
- [ ] **Step 2: Run** the changed test files. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them, with the typecheck of shared, server and web. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): a Chief of Staff archives, restores and asks to delete`.

### Task 7: The list, with Archived

**Files:** create `apps/web/src/features/projects/archive.ts`, `project-row-menu.tsx`, `archived-projects.tsx` and tests; modify `api.ts`, `projects-page.tsx`, `project-row.tsx`, the command palette's project entries if it lists them, and tests.

**Produces:**

```ts
/** Archive and restore, from a row, a page or a toast's Undo. One at a time for each project. */
export function useArchive(): {
  pending(id: string): "archive" | "restore" | undefined;
  archive(p: Project, o?: { after?: () => void }): void;
  restore(p: Project, o?: { after?: () => void }): void;
};
```

- **⋯ on a row** (hover, focus, always on touch): **Archive** on a live row; on an archived one **Restore** and **Delete project…**. None on Everyone's. The row is still one link; ⋯ sits beside it, never inside it.
- **Archived · N:** a muted sub-header, then rows in muted ink, never opacity. Line 2 is "Archived 20 Dec · 6 agents". A ghost **Restore** at the end, 40px on touch. Five rows, then a ghost "Show all N". Newest archive first. The search counts and filters archived projects too, and drops an empty group's header. With projects only in Archived, the "No projects yet" line isn't shown.
- **Waiting for the server:** the row says "Archiving…" or "Restoring…" in place of its time, ⋯ and Restore are held, and after 10 s the time that has passed shows.
- **Toasts:** "Archived Brownie. Its 6 agents can't open it now. · Undo", for one "Its agent can't open it now.", for none "Archived Brownie · Undo". "Restored Brownie. Its 6 agents can open it again. · Undo", with the same two short forms. Undo does the opposite.
- **Failures:** a toast with the server's message. It stays until closed when the message says that access may remain.
- **Focus** goes to the row in its new group, "Show all" opened if it hides there.
- **A delete:** a running one shows "Deleting…" with no Restore and no ⋯. A stopped one shows "Couldn't finish deleting" and a ghost **Delete again…**, and no Restore.

- [ ] **Step 1: Write the failing tests:** each state of a row; the group with 0, 1, 5 and 6; search over both groups; the toasts with 0, 1 and 6 agents, their Undo, and a failed Undo; a blocked archive's toast stays; two rows at once; focus after archive, restore and a failure; `projects_changed` moves a row that somebody else archived, with no toast; a long name at 390px and 200% text; Everyone has no ⋯.
- [ ] **Step 2: Run** `pnpm vitest run apps/web/src/features/projects`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** Delete project… and Delete again… open Task 9's dialog; until then they aren't drawn.
- [ ] **Step 4: Run** them and the web's typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): archived projects in the list`.

### Task 8: An archived project's page

**Files:** create `apps/web/src/features/projects/archived-lead.tsx` and its test; modify `project-page.tsx`, `project-files.tsx`, `project-menu.tsx`, `project-details.tsx`, `project-root.ts`, `features/files/root.ts`, `file-browser.tsx`, `empty-root.tsx` and tests.

- **The lead row** becomes the notice, in the shape of `SessionEndedNotice`: "Archived 20 Dec, 14:02 by Or. Its 6 agents can't open the files now. The files stay, read-only." and a ghost **Restore**, with "← Projects" before it. One agent: "Its agent can't open the files now." None: that sentence is left out. "By" follows the attributed-sender rule.
- **Files:** a root can say `readOnly: "archived"`. Files open in the viewer that a skill uses, with the muted note "This project is archived. Restore it to change its files." No Upload, New folder, delete, rename or drop. Download and Copy folder path stay. The empty root has the same sentence and no buttons.
- **⋯:** a live project gains **Archive project** as its last item; an archived one has Refresh and Copy folder path, then **Restore** and **Delete project…**. Everyone has neither.
- **The panel** is read-only: no Edit details, no Add, no ✕, and above the agents the muted line "Will have access again when it's restored."
- **Archived while somebody edits:** a refused save has the code `project_archived`. The save bar says "Couldn't save. This project was archived." and the text stays, can be selected and copied, and survives the page turning into the archived one, until the person discards it. An upload or a drop shows "Couldn't upload plan.md." and the archived sentence. Text typed in Project details stays too.
- **Restore** from the page keeps the open file, which becomes editable without a reload. Focus goes to the lead row's agents button.
- **A delete:** running, the notice says "Deleting…" and the body "Its files are being deleted." with no tree. Stopped: "Brownie was partly deleted, so it can't be restored. Delete it again to finish." and **Delete project…**. In both, no file request is made, but a dirty editor stays.
- **Gone while open:** "This project was deleted." with **Back to projects**. A page that never saw the project says "Project not found.", as now.

- [ ] **Step 1: Write the failing tests:** each of the above, with 0, 1 and 6 agents; an unsaved draft through archive, restore and delete; that a deleting project's page asks for no files; the notice at 390px and 200% text; keyboard order.
- [ ] **Step 2: Run** `pnpm vitest run apps/web/src/features/projects apps/web/src/features/files`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them and the web's typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): an archived project's page`.

### Task 9: The delete dialog

**Files:** create `apps/web/src/components/typed-confirm.tsx`, `apps/web/src/features/projects/delete-project-dialog.tsx`, `delete-watch.tsx` and tests; modify `components/confirm-dialog.tsx` (only what the two share), `api.ts`, `project-row-menu.tsx`, `project-menu.tsx`, `archived-lead.tsx`, the app shell (`_app.tsx`).

**Produces:**

```ts
/** The field, its prompt and its note line. The dialog and the request card use the same one. */
export function TypedName(p: { name: string; value: string; onChange(v: string): void; disabled?: boolean; inputRef?: Ref<HTMLInputElement> }): ReactNode;
/** The confirm dialog with that field, and its action held until the name matches. */
export function TypedConfirm(p: ConfirmDialogProps & { name: string }): ReactNode;
/** "its 214 files", as one sentence. The dialog and the card read the same count. */
export function useFileCount(id: string, enabled: boolean): FileCount | undefined;
/** Follows the deletes that this tab started, and says how each ended. In the app shell. */
export function DeleteWatch(): ReactNode;
```

- **Title** "Delete “Brownie” for good?" **Body** "This deletes the folder shared/brownie, its 214 files and all their earlier versions. It can't be undone." One file: "its 1 file and all its earlier versions". Over 1,000: "its more than 1,000 files and all their earlier versions". None, or not known: "This deletes the folder shared/brownie, its files and all their earlier versions." The count never holds up the dialog.
- **Field:** "Type “Brownie” to confirm." with the name in medium weight, and the note "Type the project's name exactly as shown." No autocapitalize, autocorrect, spellcheck or autocomplete. It has the focus on open.
- **Delete project** is destructive and held (`aria-disabled`, focusable, described by the note) until `typedNameMatches`. Enter submits only then.
- **Deleting…** with a spinner, and after 10 s the time that has passed. Unlike other confirms it can be closed then, by Escape and by a button that reads **Close**. The delete goes on.
- **Its end** is read from the project: gone is "Deleted Brownie", a toast without Undo, and a page that shows that project goes to `/projects`. Stopped: in the open dialog, "Couldn't delete the project. Try again." above the buttons with the typed name kept; with the dialog closed, a toast that stays until closed, "Couldn't finish deleting Brownie."
- **A refusal** shows the server's message in the same place. `project_deleting` holds the button. If the project was restored meanwhile, the dialog says "Brownie was restored, so it can't be deleted now." and has only Close.
- Below `md` it is the drawer that ConfirmDialog uses, and the field stays above the keyboard.

- [ ] **Step 1: Write the failing tests:** each text of the count; held and free, by typing, pasting, white space, case and an accent in another Unicode form; a name with quotes in it and one with 40 wide characters at 390px; Enter while held; closing while it runs, then each end; the same from the row, from the page and after "Delete again…"; two deletes at once; a reload while one runs shows its state and no toast; another person's delete makes no toast; ConfirmDialog's own tests still pass.
- [ ] **Step 2: Run** `pnpm vitest run apps/web/src/components apps/web/src/features/projects`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them and the web's typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): delete an archived project`.

### Task 10: The request card

**Files:** create `apps/web/src/features/forms/delete-request.tsx` and its test; modify `form-request.tsx`, `request-shell.tsx`, `api.ts`, `features/chat/form-entry.tsx`, `features/inbox/form-row.ts`, `packages/shared/src/notification-copy.ts` and tests.

**Consumes:** `TypedName`, `useFileCount`, `projectOptions`, `DeclineRow`, `NotOpenLine`, `useApprove`.

- **The speaker line:** "asked to delete a project".
- **The open card,** in the shell of the access request: `h3` "Delete the project “Brownie”"; the reason as untrusted text; "Approving deletes" over "The folder shared/brownie", "214 files and all their earlier versions" (without a number while it isn't known) and "It can't be undone."; "Archived 20 Dec by @penny." in muted ink; the typed name; **Delete project**, destructive and held until the name matches; **Decline**; "Open until 3 Jan, 09:00". No shortcut sends it. At 390px the buttons stack.
- **Focus** as the access card: none in a chat, the heading in the Inbox on a fine pointer. The count is read again when focus enters the card.
- **While the delete runs,** the field and both buttons give way to "Deleting… · started 11:53 by Or", on every device and after a reload. It comes from the project's `deletion`.
- **Stopped:** the card is open again, with "Couldn't delete Brownie. Try again." above the buttons (`role="alert"` only right after a click).
- **Its entries:** "Approved · Delete Brownie · 11:53" with "Brownie and its 214 files are deleted.", or "Brownie is deleted." without a number; "Declined · Delete Brownie · 11:53" with the note; "Expired · Delete Brownie"; "Withdrawn · Delete Brownie" with "Brownie was restored, so it can't be deleted now." or "Brownie was already deleted by Or." Only Approved has a check. If focus was inside, it moves to the entry.
- **Push:** "@penny · Needs approval to delete a project". Several requests of one agent: as today.

- [ ] **Step 1: Write the failing tests:** each state in the chat and in the Inbox; approve, a wrong name refused by the server, decline with a note; the card open on two devices while one approves; a restore while the name is typed; the running state after a reload; the end while focus is inside; a form and an access request look as before; the push texts.
- [ ] **Step 2: Run** `pnpm vitest run apps/web/src/features/forms apps/web/src/features/inbox apps/web/src/features/chat packages/shared/src/notification-copy.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them and the typecheck of shared and web. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): approve a request to delete a project`.

### Task 11: Docs, DESIGN.md and the running app

**Files:** modify `DESIGN.md`, the docs' Projects page, the Chief of Staff's docs page, and the table of the agents' tools in the docs.

- **DESIGN.md:** the design's 12.4 (Archive, Restore, Delete project…), 12.7, 12.8 and 12.9, as built: a row's ⋯, the Archived group, the typed confirm that can be closed while it runs.
- **Docs, Projects page:** what archiving stops and for whom; that people can still read; that a restore gives the same agents access again; how to delete, and that a Chief of Staff can only ask. **What stays after a delete:** the drive's log keeps the files' names, sizes, times and who changed them, and only the drive's admin can read it; large files leave the storage about an hour later. A delete that stopped halfway, and what to do. If the drive's storage has backups, they keep what they had.

- [ ] **Step 1: Write the texts,** and check each against the code.
- [ ] **Step 2: Check in the running app,** with a real drive on your own ports: archive and restore from a row and a page with a running agent's mount; an edit open during the archive; a delete with 3 and with 1,500 files; a delete closed while it runs; the drive stopped in the middle, then Delete again; the server restarted in the middle; the card in chat and Inbox, with a second browser open; everything at 390px, dark, 200% text and by keyboard.
- [ ] **Step 3: Screenshots** of every new state at 1440 and 390px, light and dark, to /tmp, for the design review.
- [ ] **Step 4: Run** the docs' checks and every test file this PR changed. Expected: PASS.
- [ ] **Step 5: Commit** `docs: archive, restore and delete a project`.

---

## The PR

- Draft, base `feat/projects-4-on-an-agent`, opened after Task 2. The project lead reads the title and the text first, and says when to push.
- **The text says** what changes for people, agents and Chiefs of Staff; what a delete removes and what stays; that a delete runs on the server and what happens when it stops; the migration.
- **Known limits:** a change that began before an archive may finish after it; a delete of more than 100,000 files or versions was tested with a small limit, not with that many files.
- Done when every task is reviewed, a whole-branch review is clean, CI is green, and the designer has seen the screenshots.
