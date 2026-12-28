# Projects PR 1: access on the drive — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The drive enforces who can open each project's folder, and every live agent uses `shared/everyone/` in place of `/team`.

**Architecture:** `AclSync` (`apps/server/src/drive/acl-sync.ts`) stays the only writer of lists, with its one serial queue. It gains lists for projects, a retry for every failed job, a second write a minute after a timed-out one, and a lookup that finds a moved folder by its id. No project can be created yet: tests insert the rows.

**Tech Stack:** TypeScript, drizzle, Fastify, vitest with `createTestDb`, `makeTestApp` and `createFakeDrive`.

**Spec:** `docs/superpowers/specs/2026-12-26-projects-design.md` §2, §3, §4. Index: `docs/superpowers/plans/2026-12-26-projects.md`.

## Global Constraints

The index's Global Constraints apply in full. Branch `spec/projects`.
- **Safe to merge alone:** after boot every live agent can use Everyone, no text points at a folder that isn't there, and `/team` is neither read nor written.
- Every drive call made inside the queue is limited to 10 s, the upload of a changed skill file to 10 s plus 1 s per MB. A retry waits 1, 2, 4… up to 60 s.
- Nothing waits for the queue while it holds a row lock or an open transaction. A job never calls another `AclSync` method: it would wait for itself.
- mindmount allows 1,000 entries per list. Don't work around it; keep the comment that says so.

## Review Focus

1. **The drive hangs instead of refusing.** Ending an agent must still stop it at once. Task 5.
2. **A slow old write lands after a newer one.** The folder must end with the newer list. Task 4.
3. **A spawned agent of a session of an assigned agent** must have the project, and lose it with that agent. Task 3.
4. **One project's folder can't be written at boot.** Brownie must start, and the other projects must get their lists. Task 4.
5. **A folder isn't at its place and something else is there.** Nothing may be moved or overwritten, nobody may stay on the wrong list, and a removal must fail. Task 4.

---

### Task 1: The name rules

**Files:** create `packages/shared/src/project-names.ts` and `project-names.test.ts`; export it from `packages/shared/src/index.ts`.

**Produces:** the functions in the index. No Node API: the web app uses them too (count bytes with `TextEncoder`).

The rules (§3.1), which the signatures don't determine:
- `projectNameKey`: `cleanProjectName`, then drop every `\p{Default_Ignorable_Code_Point}`, then NFKC, `toLowerCase()`, NFKC again, runs of white space to one space, trim.
- `projectNameProblem`, in this order: `empty`; `long` (more than 40 code points); `invisible` (any `\p{Cc}`, `\p{Cf}`, `\p{Co}`, `\p{Cs}`, `\p{Zl}`, `\p{Zp}`, `\p{Default_Ignorable_Code_Point}` or U+2800, after taking out U+200C, U+200D, U+FE0E and U+FE0F; an unassigned code point is accepted); `no_letters` (the key has no `\p{L}` or `\p{N}`); `everyone` (the key is `everyone`).
- `projectFolderOf`: from the key; each run of characters other than `\p{L}\p{N}\p{M}` becomes `-`; none at the ends; cut between graphemes (`Intl.Segmenter`) at 200 bytes, then the suffix.
- `typedNameMatches`: both sides without default-ignorable characters, then as `cleanProjectName` (NFC, any run of white space one space, trimmed), compared exactly.

- [ ] **Step 1: Write the failing tests.**

| Input | Problem | Folder |
|---|---|---|
| `" Brownie "` | none | `brownie` |
| `"Q3/Q4 launch"` | none | `q3-q4-launch` |
| `"Проект Ёлка"` | none | `проект-ёлка` |
| `"हिन्दी परियोजना"` | none | `हिन्दी-परियोजना` |
| `"❤️ Launch"` | none | `launch` |
| `"می\u200cخواهم"` | none | `میخواهم` |
| `"../../agents"` | none | `agents` |
| `".hidden"` | none | `hidden` |
| `"🚀"`, `"."`, `".."`, `"---"`, `"\u0301"` | `no_letters` | |
| `""`, `"  "` | `empty` | |
| `"x".repeat(41)` | `long` | |
| `"Brow\u200bnie"`, `"Brownie\u202e"`, `"\u3164"`, `"a\u00adb"`, `"a\tb"`, `"\u2800"`, `"Brow\u2800nie"` | `invisible` | |
| `"EVERYONE"`, `"Ｅveryone"` | `everyone` | |

  And:
  - `projectNameKey` is the same for `"Café"`, `"Cafe\u0301"`, `"CAFÉ"` and `"Ｃafé"`;
  - `projectFolderOf("ﷺ".repeat(40), 2)` ends in `-2` and is at most 202 bytes;
  - `projectNameKey` is the same with and without the joiner in `"می\u200cخواهم"`;
  - `typedNameMatches` ignores that joiner too; `typedNameMatches("Cafe\u0301", "Café")` and `typedNameMatches("❤ Launch", "❤️ Launch")` are true, `typedNameMatches("brownie", "Brownie")` is false.
- [ ] **Step 2: Run** `pnpm vitest run packages/shared/src/project-names.test.ts`. Expected: FAIL, the module isn't there.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the test again, and `pnpm --filter @brownie/shared exec tsc --noEmit`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(shared): the rules for project names and folders`.

### Task 2: The tables

**Files:** create `packages/db/src/schema/projects.ts` and `projects.check.test.ts`; modify `packages/db/src/schema/index.ts` and `packages/db/src/schema/team.ts`; generate `packages/db/migrations/0015_*.sql` with `pnpm --filter @brownie/db generate`.

**Produces:**
- `projects`: `id` uuid primary key, default random; `name` text; `name_key` text, unique; `folder` text, unique; `folder_id` uuid null, unique; `description` text, default `''`; `created_by` text null, references `principals`; `created_at`, `updated_at`; `archived_at` null, `archived_by` text null, references `principals`; `delete_started_at` null.
- Checks: `char_length(name)` 1 to 40; `char_length(description)` at most 300; `folder <> 'everyone'`; `delete_started_at` only with `archived_at`.
- `project_agents`: `project_id` (on delete cascade), `agent_id` (references `agents`), `added_by` text null, `added_at`; primary key on the first two; an index on `agent_id`.
- `team_settings`: `everyone_folder_id` uuid null.

Nullable `*_by` means Brownie. `form_requests` waits for PR 5.

- [ ] **Step 1: Write the failing tests:** a second project with the same `name_key` or `folder_id` is refused; so are a folder `everyone`, a 301-character description, and a `delete_started_at` on a live project; deleting a project deletes its `project_agents` rows.
- [ ] **Step 2: Run** `DATABASE_URL=… pnpm vitest run packages/db/src/schema/projects.check.test.ts`. Expected: FAIL.
- [ ] **Step 3: Write the schema and generate the migration.** Read the SQL: it only adds.
- [ ] **Step 4: Run** the test, and `pnpm --filter @brownie/db exec tsc --noEmit`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(db): projects and their agents`.

### Task 3: Who gets a project's folder

**Files:** create `apps/server/src/drive/project-subjects.ts` and `project-subjects.db.test.ts`.

**Produces:** `projectSubjects(db: Pick<Db, "execute">, projectId: string, o?: { without?: string[] }): Promise<{ id: string; generation: number }[]>`, ordered by id.

The query: the roots are the project's assigned agents (minus `without`) and every Chief of Staff, each only while live. From a root, go down `reports_to` through agents whose `kind` isn't `persistent`, to a depth of 32. Return the live ones that aren't sessions. A session stays on the path, because it can spawn, but gets no entry of its own: it uses its owner's subject (`acl-sync.ts:80-81`).

- [ ] **Step 1: Write the failing tests** (rows through `insertAgent` in `apps/server/src/agents/testing/rows.ts`):
  - an assigned agent, its spawned agent, that one's spawned agent, and one spawned by its session are all in;
  - the assigned agent's manager, its persistent report, and an unassigned agent are not;
  - a Chief of Staff and its spawned agent are in, though nobody assigned them; a persistent agent that reports to a Chief of Staff is not;
  - an archived assigned agent and its spawned agents are not, though the row stays;
  - `without: [a]` leaves out `a` and everything it spawned;
  - `generation` is the agent's current one.
- [ ] **Step 2: Run** the file. Expected: FAIL.
- [ ] **Step 3: Implement** as one recursive query, as `#below` is (`acl-sync.ts`).
- [ ] **Step 4: Run** it. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): who gets a project's folder`.

### Task 4: The lists, the queue and its retries

**Files:**
- Modify: `apps/server/src/drive/layout.ts`, `client.ts`, `acl-sync.ts`, `testing/fake-drive.ts`, `testing/drive-contract.ts`, `apps/server/src/app.ts:425-439`.
- Test: `acl-sync.db.test.ts`, `client.test.ts`, `layout.test.ts`, `fake-drive.test.ts`; new `apps/server/src/drive/acl-sync.projects.db.test.ts`.

**Consumes:** `projectSubjects` (Task 3).

**Produces:** `SHARED`, `EVERYONE`, `projectFolder`, `DriveEntry.id`, `find`, `AclSync.attempt`, `exclusive`, `whenSettled`, `stop`, `ProjectLists` (all in the index). `SHARED` joins `ADMIN_ONLY_ROOTS`. `syncTeam` and `syncAfterOrgChange` stay for now, so every commit compiles: `syncTeam` runs the `shared` job, and `syncAfterOrgChange` gives `attempt` one job for each kind of list, so one that fails skips no other. Task 5 deletes the second, Task 6 the first.

**Client**
- `httpDriveClient` takes `timeoutMs?: number`. With it, every call ends with `AbortSignal.timeout`, as `DriveError(504, "timeout", "The drive didn't answer in time.")`. `app.ts` gives `AclSync` its own client with `timeoutMs: 10_000`; every other caller keeps the one without.
- A refused or dropped connection is `DriveError(502, "connection_lost", …)`, for every caller. `noAnswer(err)` is true for it and for a timeout, also when they hit the body of an error.
- `find(ids)` is one `POST /v1/lookup { node_ids: ids }` (at most 1,000 ids per call, mindmount's limit), by id; an id that is gone is left out.
- `setAcl` answers with the id of the folder it wrote on, so a write that reached another folder is noticed.

**`attempt(jobs)`** runs each job in the queue on its own. A failure is logged with `Writing the drive's lists failed` and goes into one set of failed jobs. A success takes its job out. Once the drive doesn't answer, the jobs left go into the set untried.

**Retries:** one timer for the whole set. The wait between passes is 1, 2, 4… up to 60 s, and goes back to 1 s once a pass succeeds with anything. A pass ends at the first timeout or lost connection; any other error skips only that job. A job that failed goes to the end, so it can't keep the others from their turn. `stop()` clears every timer, and the app's close calls it.

**The `shared` job** writes Everyone, then each project. A project that fails goes to its own retry, and the rest go on, unless the drive didn't answer: then the rest go to the retry too. Only Everyone's failure fails the job.

**`syncAll`** writes the admin-only roots and Everyone first, and a failure there stops the boot, as `/team` does today, with one exception: Everyone's folder isn't at its place, because the drive refuses to move it there, something else is there, or the list was written on another folder. That has its own error type, is logged and retried, its list is emptied where it is (a refusal of that is logged and retried too), and the boot goes on with the projects, the agents, skills and accounts. A refused list or lookup, a timeout and a lost connection still stop it. Projects don't stop it, also when one hangs. A write from before the restart may still land, so every list starts unsettled at boot, a project's whose delete has started too: each is written again 60 s after its first write. Boot doesn't wait for that. Once one of these gets no answer, the others that are due go to the retry.

**The `project` job:**
1. Read the row. No row, or `delete_started_at` set while the folder is unsettled: nobody stays on the list of what is at the place, as when it is blocked (3). `delete_started_at` set and the folder settled: do nothing.
2. Look at the place. If a folder (not a link) with the stored id is there, write the list. A list with agents on it comes right after the empty list of the guard, `.brownie` in the folder (`guardOf` in `layout.ts`); if that write fails, or a link is there, the list isn't written and the job fails. It counts only if the answer has the stored id. On any other id: log it, put the `shared` job into the queue at once, and fail the job.
3. If it isn't there, look the id up with `find([folder_id])`, then look at the place again.
   - **Somewhere else, and nothing at its place:** move it back, check the id at its place, turn history on (tried again until it works, also after a restart), write the list.
   - **Gone, and nothing or an empty folder of nobody's at its place:** write an empty list there, then look inside, hidden and nested entries included; only an empty `.brownie` folder doesn't count. Write the guard, check that the id is nobody else's and at the place, turn history on, store the id, write the list. Only a lookup that answered counts as gone.
   - **Anything else at its place:** blocked. No list is written on a link. If the project's own list is unsettled while one is there, a late write may go to what it links to: until the list is settled, the `shared` job runs at each retry of this one, and what it writes doesn't shorten the wait for the next retry. Anything else has its list emptied, every time, another project's folder and Everyone's too. The job of such a folder goes into the retry set, so it gets its own list again once it is at its own place. All of it stays where it is, and the job is retried.
4. A job that couldn't put the folder at its place empties that folder's list where it is, after its tries. It looks the id up again and writes only if a folder (not a link) with that id is at the path. If the answer has another id: log it, and put the `shared` job into the queue, as in 2. If the drive refuses, that is logged, the job fails as before and its retry tries again. If the drive doesn't answer, the job ends at once with that error; when the path is another shared folder's place, that one's list is unsettled and its job retried. The job that later has the folder at its place writes the right list.
5. The list is empty for an archived project, else `projectSubjects`.

A refused call is tried up to three times in one job. A blocked folder, a list that reached another folder, a timeout and a lost connection end the job at once. No list with agents on it is ever written outside `/shared` for a project or Everyone.

**Blocked** has its own error type, `FolderBlockedError`, with `place` (the expected path) and `stillHasAccess` (true only if the project's folder was found and this job couldn't confirm that its list is empty). The log gets one error for each situation in each run of the server: the project's name and id (or Everyone), the expected path, what is there with its id and its owner's name and id, where the folder is with its id, and that agents can't be removed until this is sorted out. When the folder's list was emptied, it also says that Brownie did so on purpose, and that the agents get access again by themselves once the folder is at its place. A folder that the drive refuses to move back gets a line with this too.

**No file inside a shared folder gets a list of its own.** The `agent` job compares the id of each config folder, and of each folder it walks into, with the stored ids of all projects and Everyone. On a match it writes nothing there, not even history, and puts the `shared` job into the queue. A start (`DrivePrepare`) asks `AclSync.hasSharedFolder` before it writes in the config folder, and before each generated file: on a match the start fails and `shared` is queued.

**The file pages** (`DriveFiles`) don't list or count the guard. Opening it answers as for nothing there, and its name is refused for a save, an upload, a new folder, a delete and an undo.

**`create`** uses an empty folder of nobody's, in the same order as a gone one. A folder that holds something, somebody's folder, a file or a link is `taken`, and its list isn't touched: it looks inside before it writes the empty list, and again after. A create or a save that fails leaves the empty folder.

**Who has which skill or account** is read with a limit of 10 s for each drive call, and none for the whole read. The upload of a changed skill file in it gets 10 s plus 1 s per MB, and its error names the file and its size.

A folder that was put back or made again is logged with `log.warn`, with the project and what was done. Any other job that fails is logged at each run. Everyone follows the same steps, with its column in `team_settings`. A null id means first use: make it, and log nothing.

**After a timeout or a lost connection** of any list write in the queue (Everyone, project, agent, skill or account), the list is unsettled. Its job is retried like any failure. 60 s after the first write that works, it is written again from the database, whatever was written in between and whether `exclusive` succeeded or failed. If that write times out too, it starts over. The second success settles it, and puts the `shared` job into the retry set: a late write may have reached another project's folder that has left that path since. A project's goes by its folder, so a late write of a project that is gone can't win over a new one with the same folder. `whenSettled(projectId)` resolves when the folder isn't unsettled.

**`exclusive(fn)`** is one queue job. If `fn` throws, every project it wrote or tried to write is written again from the database straight away, and goes into the retry set if that fails. A project with no row is skipped. When the drive didn't answer, the caller gets its error before that repair, so it waits for one timeout and not two.

**Fake drive:** ids that survive a move and end with a delete; a moved folder keeps its own list; a move to a taken place is refused; a list written on a link goes to its target; `timeoutMs`; `hold(method): () => void`, which makes the next call of that method wait until released. The contract test covers ids, `find` and moves, so the real drive must agree.

- [ ] **Step 1: Write the failing client, layout and fake-drive tests.** Include: a call that never answers rejects with code `timeout` (`timeoutMs: 20`); `find` follows a move and leaves out a deleted folder; a refused and a dropped connection are lost connections.
- [ ] **Step 2: Write the failing list tests:**
  - `/shared` has an empty list; Everyone has every live agent, with history on; a project has exactly `projectSubjects`; an archived one has nobody;
  - boot with one project whose write fails resolves, and the other projects have their lists; boot with Everyone's list refused or timed out rejects;
  - boot with Everyone's folder elsewhere and the move back refused: it resolves, every other list is written, and that folder's is emptied where it is; the same when emptying it is refused, but not when it gets no answer; once the move works, the retry puts it back with the current list, with an agent created in between; until then, ending an agent and changing the org still write the other lists;
  - a folder whose lookup fails or gets no answer isn't taken for gone;
  - a failed project is written again after 1 s, then 2 s (`vi.useFakeTimers`), and never after `stop()`;
  - an archived agent whose project write failed is off the list after the retry;
  - a write held past its timeout, released after a newer list was written: the folder ends with the newer list after the second write 60 s later, and `whenSettled` resolves only then;
  - `exclusive` adds an agent and its write times out; the row is undone and the repair write succeeds; then the first write lands: after the 60 s write, the agent is off the list;
  - with a hung drive and 20 projects to retry, a removal through `exclusive` fails within about two timeouts;
  - an `exclusive` callback writes a shorter list and then throws: the agent is back on the list with nothing else called;
  - a sync queued while `exclusive` takes an agent off and saves it can't put the agent back;
  - a folder that is elsewhere: back at its place, right list, one log line;
  - something else at its place (a folder with contents, hidden or nested ones too, a file, a link, another project's folder, Everyone's), with the folder elsewhere and with it gone: everything stays, nobody is on the list of what is there, before anyone looks inside, nor on the folder's own, and nothing is written on a link; once that is away, the retry works;
  - a removal then fails with `FolderBlockedError`, with the right `place` and `stillHasAccess` (the folder elsewhere, gone, at another project's place, at Everyone's; true only when emptying its list failed);
  - emptying the folder's own list: refused, without an answer, a link or another folder at its path by then or right before the write; a folder that got another one's list and then went elsewhere has nobody on it;
  - the log names both sides once, and again after a restart;
  - another project's folder or Everyone's at its place has its list emptied, goes home by its own job when its place is free, and has its right list there; two at each other's place both stay with nobody on their lists, also after a late write or a restart, until one is away or a person puts both back;
  - something else arrives when the folder is moved back: nobody stays on its list, and it stays;
  - the move back is refused: three tries, then the folder's list is emptied where it is, and a removal through `exclusive` fails; once the drive works, the retry puts the folder back and the agent still has its row and its access;
  - in every test: no list with agents on it is written outside `/shared` for a project or Everyone;
  - right before the write, a link to another project's folder, another project's folder or nothing is at the place: the job fails, and without waiting for a timer every project at its own place has its own list again, and nobody is on the list of a folder at another's place;
  - gone, with an empty folder of nobody's at its place: that one is used, once nobody is on its list and its id is stored;
  - `create`: uses such a folder; anything else is taken, with its list untouched; a failed one leaves its empty folder;
  - in `projects.int.test.ts`, on the real drive: an assigned agent's token can't move its project's folder to a free path in `/shared`, nor write a file or make a link there;
  - the guard: before any agent in each way a folder comes about (created, first boot, made again, put back), with a failure, no answer or a stop at every step and a restart after it; refused, the list isn't written; a folder with only the guard is empty, one with anything in or beside it isn't;
  - history is on after every move back, also when turning it on failed at first;
  - a project's folder or Everyone standing as an agent's config folder, as `rules` and deeper in it: no list on any file in it after a sync, a start and a removal, and it is put back (also in `projects.int.test.ts`, where the removed agent and its manager read nothing);
  - `guard.int.test.ts`, on the real drive: what the guard makes the drive refuse;
  - missing folder: made again, new id, one log line; Everyone the same; first use of Everyone logs nothing;
  - a project with `delete_started_at` whose folder is missing isn't made again.
- [ ] **Step 3: Run** the five files. Expected: FAIL.
- [ ] **Step 4: Implement** the client and the fake drive, then `AclSync`.
- [ ] **Step 5: Run** them again, with `pnpm --filter @brownie/server exec tsc --noEmit`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(server): the drive's lists for Everyone and projects`.

### Task 5: Org changes use the new queue

**Files:** `apps/server/src/drive/acl-sync.ts` (delete `syncAfterOrgChange`), `apps/server/src/agents/agent-service.ts:1534`, `:1653`, `:2006`, `:2306`, `apps/server/src/spawning/spawn-service.ts:362`, `apps/server/src/spawning/terminate-service.ts:147`, and their tests.

**Produces:** the services' `acl` dependency is `Pick<AclSync, "attempt">` (since Task 4). A helper beside `AclSync`: `orgChangeJobs(agentId: string, o?: { reports?: boolean; shared?: boolean }): SyncJob[]`, which gives `agent`, then `reports` and `shared` when asked, then `skills` and `accounts`, as `syncAfterOrgChange` does today.

- Create, spawn, unarchive and a manager change still wait for `attempt`, so a new agent's first start finds its folders.
- **Terminate and archive don't wait** (CPO): terminate `void acl.attempt(…)` before its stop, archive `acl.attemptOnceStopped(…)`, which queues its jobs after its stop or 15 s.

- [ ] **Step 1: Write the failing tests:** with a held drive (`hold("setAcl")`), `terminate` and `archive` resolve and the process is stopped, and releasing the drive brings the lists up to date; a failed `agent` job doesn't stop the `shared` one.
- [ ] **Step 2: Run** the service tests that you changed. Expected: FAIL.
- [ ] **Step 3: Implement.** Existing tests that read lists right after a terminate or an archive wait with `await acl.attempt([])`, which queues behind them.
- [ ] **Step 4: Run** them. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): ending an agent no longer waits for the drive`.

### Task 6: A drive error no longer cuts a runner move short

A bug on `main` today, so it has its own commit and its own test (CTO). `apps/server/src/runners/move.ts:124-129`: when a list write throws, the listener tokens aren't revoked and the spawned agents don't move, and the next start doesn't repeat it, because the runner is already saved.

A second bug on `main`, in the same commit: a move never writes the ChatGPT accounts' lists, so a moved agent loses its account's folder and its old drive token can still open it.

**Files:** `apps/server/src/runners/move.ts:31`, `:124-129`, `apps/server/src/runners/move.test.ts:542-600`.

**Produces:** `MoveDeps.acl` is `Pick<AclSync, "attempt">`. The tokens are revoked right after the generation is saved, before any list is written. The move's jobs are `orgChangeJobs(id, { reports: true, shared: true })`: agent, reports, shared, skills and accounts. `AclSync.syncTeam` is deleted.

- [ ] **Step 1: Write the failing test** `"a drive error during a move still revokes the tokens and moves the spawned agents"`: the drive refuses every `setAcl`; `moveWorkload` resolves, the agent's and its session's tokens are revoked, the spawned agent has the new runner, and the lists name the new generation after the drive works again. And `"a move puts the new generation on the agent's ChatGPT account folder"`: after the move that folder's list has the new generation and no longer the old one.
- [ ] **Step 2: Run** `DATABASE_URL=… pnpm vitest run apps/server/src/runners/move.test.ts`. Expected: FAIL with the drive's error, and with the old generation on the account's folder.
- [ ] **Step 3: Implement.** The test "spawned agents running before a move that fails are woken after it" fails its move through `syncTeam`: make another step of the move fail there (`setRunner`, through the config's read), so it still tests what its name says.
- [ ] **Step 4: Run** it. Expected: PASS.
- [ ] **Step 5: Commit** `fix(server): a drive error no longer cuts a runner move short`.

### Task 7: Everyone in the app, and who saved

**Files:**
- `apps/server/src/drive/issuer.ts:5-9`, `tokens.ts`, `client.ts`; `apps/server/src/routes/team-files.ts:30`; `apps/server/src/files/drive-files.ts:148-190`.
- `apps/web/src/features/files/empty-root.tsx`, `team-root.ts` (its comment).
- `AGENTS.md:7`, `DESIGN.md` (the four places that name the `team` folder).
- Tests: `issuer.test.ts`, `tokens.test.ts`, `client.test.ts`, `routes/team-files.test.ts`, `routes/files.test.ts` and `files.fixtures.ts`, `features/files/team-files.test.tsx`.

**Produces:**
- `DriveClaims.act?: string`, signed as `"act": { "sub": "<principal id>" }`, and left out when absent.
- `DriveTokens.admin(act?: string)`, cached for each `act`, dropping expired ones.
- `DriveClient.as(principalId)`. The fake drive records the actor of each save for the tests.
- The Team files routes save, upload, make folders, delete and undo as the signed-in person. Reads stay as the server.

The page keeps its route, its name and its nav entry until PR 3. Only its folder text changes: "Agents find this folder at `shared/everyone` in their drive." An agent's folder may link into Everyone to read, as it could into `/team`, and never into another folder in `/shared`.

- [ ] **Step 1: Write the failing tests:** the token carries `act` and keeps `fs:admin`; two people's tokens differ and each is cached; an upload by Kim lands in `/shared/everyone` with Kim's id as its actor; an agent's link to `/shared/everyone/x` opens and one to `/shared/p1/x` is refused like any other link outside; the empty page names `shared/everyone`.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement.** Then `grep -rnE '"/team|\bTEAM\b|syncTeam' apps packages AGENTS.md DESIGN.md` finds nothing but the settings and icon routes.
- [ ] **Step 4: Run** them. Expected: PASS.
- [ ] **Step 5: Commit** `feat: Everyone's folder replaces /team, and saves name the person`.

### Task 8: Proof on a real drive

**Files:**
- Create: `apps/server/src/drive/projects.int.test.ts`.
- Create from the tech lead's tested files (the CTO hands them over): `apps/server/src/runtime/docker/drive-boundary.int.test.ts`, `project-names.int.test.ts`, `apps/server/src/runners/ssh-drive-boundary.int.test.ts`, `apps/server/src/runners/testing/drive-boundary.ts`.
- Modify: `apps/server/src/runners/move.int.test.ts` (Everyone and `attempt`), `.github/workflows/ci.yml:227` (add the two Docker files to that step).

`projects.int.test.ts` uses `move.int.test.ts`'s setup: real tokens, one client per agent. For each agent below, try to list `/shared`, list the project, read, write and `stat` a file in it by its exact path. "Refused" means the same status and message as for a folder that doesn't exist.

- [ ] **Step 1: Write the tests:**
  - refused: an unassigned agent; the manager of an assigned one; a persistent agent that a Chief of Staff created;
  - allowed, then refused once the agent is taken off (`exclusive` with `write(id, { without: [agent] })`, then the row deleted): the agent, its spawned agent, and one spawned by its session;
  - allowed: a Chief of Staff's spawned agent;
  - after a move to another runner: the new generation's token is allowed, the old one refused;
  - for each of them, `/shared` lists only what it may open.
- [ ] **Step 2: Run** `BROWNIE_DRIVE_TESTS=1 BROWNIE_DRIVE_URL=… BROWNIE_SECRET_KEY=… DATABASE_URL=… pnpm vitest run apps/server/src/drive/projects.int.test.ts apps/server/src/runners/move.int.test.ts`. Expected: PASS.
- [ ] **Step 3: Run the two Docker tests** with `BROWNIE_DOCKER_TESTS=1`, your own prefix and images. Expected: PASS, and `mount | grep brownie-share` shows nothing of yours afterwards.
- [ ] **Step 4: Run the SSH test by hand** where Sysbox is there, and put the result in the PR. CI has none. SSH with Docker inside stays a manual check for Or: say so in the PR.
- [ ] **Step 5: Commit** `test(server): projects are kept apart on a real drive`.

## The PR

Say in its body: `/team` stays on the drive and can be deleted by hand; nothing in the app names projects yet; what was tested by hand; and that Task 6 fixes a bug on `main`.
