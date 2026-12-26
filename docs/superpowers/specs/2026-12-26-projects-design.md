---
type: Design
title: "Projects"
description: "T-24. Groups of agents with a shared folder on the drive: who gets access and how it is enforced, what each of the six PRs ships, archive and delete, and how earlier versions are read."
tags: [design, projects, drive, acl, files, requests, T-24]
---

# Projects (T-24)

Status: draft, waiting for the designer's review and Or's decision.

Evidence for everything about mindmount is in [the checks](2026-12-26-projects-checks.md). Screens, layout and copy follow the approved UI design and the CPO's rulings; this spec doesn't repeat them. Code references are to `origin/main` at 7a26572b.

**Markers:** (Or), (CPO) and (P, the owner-proxy) decided it. (TL) is the tech lead's call.

## 1. Intent

Different agents work on different things. Today they all share one `/team` folder, which the instructions never mention. A project gives a group of agents a folder of their own, and `shared/everyone/` is for what everyone needs.

**Goals**
- An agent reads and writes its projects' folders and Everyone, and can't tell that another project exists.
- Removing an agent or archiving a project stops access on the drive, at once.
- The app never shows less access than an agent really has (CPO).
- People can see and restore earlier versions and deleted files.

**Non-goals:** view-only access, permissions inside a project, limiting which people see a project, linking tasks, secrets or kits, and comparing versions.

**Anti-goals:** access enforced only in the UI or the tools; moving files from `/team`; any support for the old routes.

**The limit: Host runners.** This spec claims isolation for Docker runners only. Agents on a Host runner run as the same user and can open each other's files (`apps/docs/src/content/docs/self-hosting/ssh-runners.md`), including projects they aren't assigned to. That includes a Chief of Staff on a Host runner, which can open every project. We document it and show it on the project (§6), and don't refuse Host agents (CTO, CPO).

## 2. Access

### 2.1 Who gets what

| Who | Everyone | A live project | An archived project |
|---|---|---|---|
| Assigned agent | read and write | read and write | none |
| Its spawned agents and sessions | the same as their agent | the same | none |
| Chief of Staff, its spawned agents and sessions (CPO) | read and write | read and write, every project | none; it can restore it |
| Manager of an assigned agent | read and write | none, unless assigned | none |
| Other agents | read and write | none | none |
| People, through the app | read and write | read and write | read only |

- Only persistent agents that aren't a Chief of Staff can be assigned. A persistent agent that a Chief of Staff creates is a normal agent and needs assigning (CPO).
- An archived agent keeps its assignments, has no access and isn't counted. Only spawned agents can be terminated (`packages/db/src/schema/agents.ts:158-161`) and they are never assigned, so "a terminated agent is removed" needs no code.
- **A spawned agent's agent** is the first persistent agent above it in `reports_to`, passing through sessions and other spawned agents. It is worked out each time, never stored.
- Sessions use their owner's drive subject (`apps/server/src/drive/acl-sync.ts:80-81`), so they need no entry.

### 2.2 On the drive

- `/shared` has an empty list. It joins `ADMIN_ONLY_ROOTS` (`apps/server/src/drive/layout.ts:58`), so no agent can write in it.
- `/shared/everyone` lists every live agent, as `/team` does now (`acl-sync.ts:231-238`).
- `/shared/<folder>` lists the subjects of §2.1 by name. An archived project's list is empty.
- History is on for Everyone and every project, for mindmount's default of 30 days.
- Permissions go on folders only, never on a single file, because a save-by-replace drops a file's own.

Lists name agents, rather than putting project groups in tokens, because a token lasts an hour (`apps/server/src/drive/tokens.ts:6`) and removal must be immediate (P).

**Accepted limit:** mindmount allows 1,000 entries per list, so more than 1,000 live agents, spawned ones included, breaks Everyone, as it would `/team` today (`acl-sync.ts:228-230`).

### 2.3 Writing the lists safely

Today a failed write after an org change is logged and left until the next boot (`acl-sync.ts:47-73`). That isn't enough here.

- **Taking access away** (remove an agent, archive a project): write the shorter list first, then save.
  - If the drive refuses, the action fails and nothing changes.
  - If the save fails, the list is written again from the database, with retries.
- **Giving access** (add, restore, create): save first, then write the list. If the drive refuses, the action reports the failure and the save is undone. If the undo fails too, a retry finishes from the database.
- **One queue.** The drive write and the save run in one `AclSync` job (P). The queue runs one job at a time (`acl-sync.ts:158`), so another sync can't put a removed agent back between the two.
- **A timeout.** The drive client has none (`apps/server/src/drive/client.ts:146`). ACL calls get 10 s, so a hung drive can't block the queue. After a timeout the result is unknown, so the list is written again from the database.
- **Ending or moving an agent never waits for this** (CPO). Every shared list whose write failed is retried with growing waits, up to a minute apart, until it works. The retry is its own step, not another call at the end of `syncAfterOrgChange`, where one failure skips the rest. It lives in memory, because boot already writes every list (`apps/server/src/app.ts:439`).

**When a project's folder isn't where it should be.** On a Docker runner an agent can't move or delete the folder itself (tested on a mount). A Host runner doesn't guarantee that, and a moved folder keeps the list it had, so later removals wouldn't reach it. So each project stores its folder's drive id, and every list write and every boot looks it up first:
- **Moved:** write the right list where the folder is now, move it back, and log it.
- **Gone:** make it again with the right list, and log it. People can restore its files from Deleted files.
- **Files moved out one by one** take the permissions of their new place, as any file an assigned agent copies would. That is allowed.
- **People can see that it happened** (CPO): a notice on the project's page, and on Everyone's, with the time Brownie noticed. For a folder that was gone, the row on the Projects list says so too. Dismissing it clears it for everyone, the log keeps the event, and a new event brings it back.

**A deleted project never comes back.** List writes read the project's row inside the queue job, and skip a project that has no row or has `delete_started_at` set. `delete_started_at` is set in a queue job too, so no earlier write is still on its way when the delete starts. PR 5 tests this race.

`syncTeam` becomes `syncShared`: Everyone and every project. It runs wherever `syncTeam` runs today: create, spawn, terminate, archive, unarchive, move and boot. A project change writes only its own list.

### 2.4 Not learning that a project exists

- On the drive, a hidden folder and a missing one gave the same answer in every call we tried.
- For an agent that isn't assigned, every tool answers exactly as it does for a project that doesn't exist.
- `list_projects` returns only the agent's own projects. No list, count or note names another one.

## 3. Data

**`projects`**

| Column | Notes |
|---|---|
| `id` | uuid |
| `name` | unique ignoring case, live and archived; "Everyone" is refused |
| `folder` | unique; made from the name once, never changed |
| `folder_id` | the folder's id on the drive (§2.3) |
| `folder_event`, `folder_event_at` | `moved` or `deleted`, for the notice of §2.3; null once dismissed. Everyone's is kept in the team settings |
| `description` | up to 300 characters |
| `created_by`, `created_at`, `updated_at` | |
| `archived_at`, `archived_by` | null while live |
| `delete_started_at` | set before the first destructive step of a delete (§6) |

**`project_agents`:** `project_id`, `agent_id`, `added_by`, `added_at`; primary key on the first two, and rows go with their project.

**`form_requests`** gains the kind `delete_project`, `project_id` (null once the project is gone) and `project_name` (for the entry that stays in chat). Today's checks allow only `form` and `access` (`agents.ts:455`).

## 4. PR 1: access on the drive

**Ships:** the tables; `/shared` and its lists; `shared/everyone/` in place of `/team`; §2.3 in full; `act` in the issuer's claims, so files people save in Everyone carry their name from the first day.

- **Safe to merge alone** (CTO). The Team files page keeps its route and points at Everyone, with its folder text changed to `shared/everyone`. Every live agent can use Everyone after boot. Instructions don't mention a shared folder today, so nothing points at a missing one. No project can be created yet.
- **`/team` is left where it is,** with its last list. Nothing reads or updates it; the PR says it can be deleted.
- **Who saved** (check 1). `DriveClaims` (`apps/server/src/drive/issuer.ts:5-9`) gains an optional `act`: the principal id of the person, or of the Chief of Staff whose action it was. An agent's own saves show as `<id>.g<n>`; removing the suffix gives the agent. `brownie` alone means Brownie.
- **A moved or missing project folder** is put right as in §2.3.

**Tests against real mindmount** (the CI job with `BROWNIE_DRIVE_TESTS`), each trying to list, read, write and reach the folder by its exact path:
- an unassigned agent;
- the manager of an assigned agent;
- a spawned agent, and one spawned by a session, before and after its agent is removed;
- an agent moved to another runner, with both its old and new token;
- a Chief of Staff's spawned agent, and a persistent agent the Chief created.

**The boundary test,** from inside a real Docker agent container, on this machine and over an SSH Docker runner, with and without Docker inside: the agent can read no drive token, and can't reach the drive's API. It passed without Docker inside (see the checks); PR 1 ships it, with the SSH half run by hand because CI has no Sysbox. All of the isolation above rests on this.

**Tests with the fake drive:** the drive refusing or hanging on a removal; the save failing after the drive write; a sync racing a removal; an ended agent's retry.

## 5. PR 2: projects for people and agents

**Ships:** REST, the tools, instructions, notes and the starter README.

- **REST:** list, read, create, rename and describe, add and remove agents. Any signed-in person may use all of it.
- **Tools for every agent:** `list_projects`, with name, description and full path.
- **Tools for a Chief of Staff:** create, update, add and remove agents. Its actions show as action lines through `TOOL_ACTIONS` (`apps/server/src/chief-of-staff/org-actions.ts:134`). A failure is returned as a failure (CPO).
- **Folder names:** the name in lowercase, with every run of other characters turned into `-`. A clash adds `-2`. `everyone` is reserved.
- **Instructions:** a "Shared files" block in `buildInstructions` (`apps/server/src/workspace/instructions.ts:326`), after the org section. Paths are the agent's real ones, through `onRunner` (`apps/server/src/drive/folders.ts:4`). The list is capped at 25, like the org lists (`instructions.ts:31`). The text says "Don't open the folders of projects you aren't assigned to", because "can't" isn't true on a Host runner (CPO). Descriptions are quoted with `quoteDescription`, whose 200-character cut becomes an argument, 300 here.
- **Notes:** added, removed, renamed and re-described. They name who made the change by mention, as other notices do, which already hides a private Chief of Staff from agents that can't see it.
- **Notes never wake a sleeping agent** (CPO). They use the runtime's passive rule (`apps/server/src/agents/agent-runtime.ts:435`), so a sleeping agent reads the note with its next message.
- **README:** written once at creation with the creator's `act`. If that write fails, the project still exists, without a README.

## 6. PR 3 and PR 4: the screens

**PR 3, the Projects pages:** `/projects`, a project's page and Everyone, replacing `/files`, Team files and `/api/team-files`. They follow sections 2, 3, 4 and 8 of the UI design, without archive, delete, History and Deleted files, which arrive with their own PRs.
- The file browser's server side stays `DriveFiles` (`apps/server/src/files/drive-files.ts`), rooted at the project's folder. Its Team files cases (`drive-files.ts:164`, `:181`) become "a shared root".
- **The Host line** (CPO): a muted line under the Agents list when any agent that can open the project is on a Host runner, Chiefs of Staff and spawned agents included: "Some agents with access run on a Host runner. Other agents on that machine can open these files too." It names nobody, because a Chief of Staff is private to its owner.
- An agent's folder may still link into Everyone to read, and never into a project.

**PR 4, projects on an agent:** the Projects field in Configure and New agent, and the section in Agent details.
- The field sends only live projects. The server changes only live assignments, so archived ones are never dropped (CPO).
- If a removal fails on the drive, the whole save fails and nothing is stored (CPO).

Each PR ships its own part of the DESIGN.md changes.

## 7. PR 5: archive, restore, delete

**Archive and restore** follow §2.3. Archiving empties the folder's list, Chiefs of Staff included, and the server refuses every change to the project's files, whoever asks. Restoring gives the same agents access again.

**Proof on the drive** (CTO): on a running mount, archiving cuts an assigned agent, its spawned agent and a Chief of Staff, and restoring brings all three back.

**Delete for good.** Archived projects only. The server compares the typed name exactly. In one request:
1. Lock the project's row. Check that it is archived and the name matches.
2. Count its files. This also proves the drive answers, before anything is marked.
3. Set `delete_started_at`.
4. Purge the folder's history, delete the folder, purge again (check 3).
5. Remove the project's row.

- Every step can be repeated. If one fails, the project stays in Archived and can be deleted again (CPO).
- **Once `delete_started_at` is set, restore is refused** (P): files or versions may already be gone. It is never cleared. The project then offers only **Delete project…**, and its page shows no files (CPO).
- Two deletes of one project can't run at once.
- mindmount removes at most 100,000 files or versions per call, so larger projects take several.
- **What stays:** file names, sizes, times and who changed them, in mindmount's log, which only an admin token can read. Large files leave S3 about an hour later. No text says "history is gone" (CPO).

**The request.** A Chief of Staff asks with a reason, for an archived project only; for a live one the tool answers "Archive it first". It uses the existing request service, expiry and Inbox.
- Approving takes the typed name and runs the delete above. If the delete fails, the request stays open.
- Restoring or deleting the project withdraws its open requests in the same transaction. The project's row is always locked before the request's.

## 8. PR 6: earlier versions and deleted files

**A file's history** follows file ids, because a save-by-replace starts a new one:
1. the version list of the file now at the path (mindmount follows renames, merges saves and drops expired versions);
2. the file it replaced, found where one operation in the path's log both deleted that file and moved this one in; then its versions, and so on.

This is a workaround. A code comment links our mindmount request, that a replaced file should keep its history, so it can be removed later (P).

**The cutoff.** A new project may reuse a deleted one's folder name. Both lists and every restore ignore everything up to the newest `purge` row on the folder's own path. One function owns this rule (P). A test checks that a reused name shows nothing of the old project, its file names included (CPO). *For Or: the alternative is never reusing a folder name.*

**Deleted files** come from the log's deletes within 30 days and after the cutoff, without replaced files and paths that exist now.
- **A folder is one row:** deletes are grouped by the highest folder that no longer exists. The row shows the latest delete's time and who.
- **Restoring a folder** restores each of its files as it was just before its own delete, since they may have gone at different times.
- **A taken name** is restored beside it as "plan (restored).md".
- The server reads the log in pages, up to 20,000 deletes per view.

People only: agents' tokens can't read history. An archived project's versions can be viewed, not restored.

## 9. Approaches considered

| Question | Chosen | Not chosen, and why |
|---|---|---|
| Who is in a project, on the drive | each agent listed on the folder | groups in tokens: a removed agent keeps access for up to an hour |
| The drive is down on a removal | the action fails | save now and retry: the app would say "removed" while the agent still reads |
| Failed list writes | retry in memory | a table of pending writes: the database already says what the lists should be |
| A delete that stops halfway | stays archived, restore refused, delete again | allow restore: it returns a project with files missing |
| Reused folder names | allowed, with a cutoff | never reuse: keeps every dead name, and people get `brownie-2` for no visible reason |
| History after a save-by-replace | follow replaced files ourselves | wait for a mindmount change: PR 6 would wait for a release |

## 10. Docs

- New `apps/docs/src/content/docs/concepts/projects.md`, started in PR 2 and extended with each PR.
- Links or a line in agents, chief-of-staff, spawning, sessions, self-hosting/agent-configuration and limitations, plus the README's line about the shared drive.
- `AGENTS.md` lists `/team/` as a drive root today. PR 1 changes it.

## 11. Requests for mindmount

None blocks this work.
1. A file replaced by a rename keeps its history and its own permissions.
2. A way to remove a deleted folder's rows from the change log.
3. Moving or deleting a folder that has its own permissions needs write access to its parent.

## 12. Open questions

For Or, in the decision issue: reusing a deleted project's folder name (§8).
