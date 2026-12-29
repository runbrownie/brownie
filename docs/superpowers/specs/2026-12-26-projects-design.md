---
type: Design
title: "Projects"
description: "T-24. Groups of agents with a shared folder on the drive: who gets access and how it is enforced, what each of the six PRs ships, archive and delete, and how earlier versions are read."
tags: [design, projects, drive, acl, files, requests, T-24]
---

# Projects (T-24)

Status: draft, waiting for Or's decision. The designer's review (D) and the CPO's rulings on it are folded in.

Evidence for everything about mindmount is in [the checks](2026-12-26-projects-checks.md). Screens, layout and copy follow the approved UI design and the CPO's rulings; this spec doesn't repeat them. Code references are to `origin/main` at 7a26572b.

**Markers:** (Or), (CPO) and (P, the owner-proxy) decided it. (D) comes from the design review. (TL) is the tech lead's call.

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
- An archived agent keeps its assignments, isn't counted, and has no access once it has stopped (§2.3). Only spawned agents can be terminated (`packages/db/src/schema/agents.ts:158-161`) and they are never assigned, so "a terminated agent is removed" needs no code.
- **While a person is disabled** (CTO), their Chief of Staff and what it spawned, at any depth, are on no list on the drive: no project, not Everyone, not their own folders, no skill and no account. Persistent agents that it created keep theirs. Disabling always succeeds at once; the lists are written right after and retried if they fail, and a restart in between gives no access back. Enabling puts them back. PR 2 builds this.
- **A spawned agent's agent** is the first persistent agent above it in `reports_to`, passing through sessions and other spawned agents. It is worked out each time, never stored.
- Sessions use their owner's drive subject (`apps/server/src/drive/acl-sync.ts:80-81`), so they need no entry.

### 2.2 On the drive

- `/shared` has an empty list. It joins `ADMIN_ONLY_ROOTS` (`apps/server/src/drive/layout.ts:58`). With an agent's own token, writing a file directly in it, moving a file or folder there and making a link there are all refused, and so is moving, renaming or deleting a project's folder or Everyone as a whole (tested on the real drive, §2.3).
- `/shared/everyone` lists every live agent, as `/team` does now (`acl-sync.ts:231-238`).
- `/shared/<folder>` lists the subjects of §2.1 by name. An archived project's list is empty.
- History is on for Everyone and every project, for mindmount's default of 30 days.
- Permissions go on folders only, never on a single file, so one list decides who can open a project's files.

Lists name agents, rather than putting project groups in tokens, because a token lasts an hour (`apps/server/src/drive/tokens.ts:6`) and removal must be immediate (P).

**Accepted limit:** mindmount allows 1,000 entries per list, so more than 1,000 live agents, spawned ones included, breaks Everyone, as it would `/team` today (`acl-sync.ts:228-230`).

### 2.3 Writing the lists safely

Today a failed write after an org change is logged and left until the next boot (`acl-sync.ts:47-73`). That isn't enough here.

**Order**
- **Taking access away** (remove an agent, archive): write the shorter list, then save. If the drive refuses, the action fails and nothing changes. If the save fails, the list is written again from the database.
- **Giving access** (add, restore): save, then write the list. If the drive refuses, the action reports the failure and the save is undone. If the project is already known to be blocked (below), an add first writes the list without the new agents, and saves nothing if that fails.
- **Creating:** make the folder with an empty list, its closed folder (below) and history on, save the project with the folder's id, then write its list. If the save fails, the empty folder stays, and the next project with that name can use it. A folder that holds anything besides its closed folder, or that belongs to another project, counts as taken.

**One queue, and one lock order.** The drive write and the save run in one `AclSync` job, so another sync can't put a removed agent back between the two (P). Inside a job, rows are locked in the order project, then request. Nothing waits for the queue while it holds a row lock or an open transaction, because Postgres can't see that deadlock.

**A write that times out.** The drive client has no timeout (`apps/server/src/drive/client.ts:146`). Every drive call made inside the queue gets 10 s; the upload of a changed skill file gets 1 s more per MB. A timed-out write can still land later, over a newer one (tested). So its folder is marked unsettled: once a write of it succeeds, the list is written again from the database 60 s later. If a write times out again, this starts over. The folder is settled after that second success. Every list goes to the folder's place in `/shared`, so that is where a lost write lands: until the folder is settled, each run of its job also looks at what is there. When a folder settles, Everyone's and every project's list is written once more, in case the lost write reached a folder that is somewhere else by then.

**Retries.** Every list whose write failed is retried from the database until it works. One timer serves them all: the wait between passes grows from 1 s to a minute, and is 1 s again once a pass succeeds with anything. A pass ends at the first timeout or lost connection, so a drive that hangs doesn't hold up a removal. This lives in memory, because boot writes every list (`apps/server/src/app.ts:439`), and writes each again a minute later (see Boot). After an org change each kind of list is its own job, so one that fails skips no other.

**Ending an agent never waits for the drive** (CPO). Terminate waits for the lists today, before it stops the process (`apps/server/src/spawning/terminate-service.ts:147`). It now queues the writes and goes on, before the stop.

**Archiving an agent** (tech lead): all its list writes, for its own folder, its projects, Everyone, the skills and the accounts, are queued once its process and its drive mount have stopped, or 15 s after the archive is saved, whichever comes first. What it saves in its last seconds, and what its mount sends while it stops, so still arrives. The archive is saved first and signs no new token from then on. It doesn't wait for these writes, and they are retried if they fail. If the server stops in between, its next start writes the lists.

**Moving an agent.** `apps/server/src/runners/move.ts:120-137` saves the new generation, then writes the lists. A drive error there skips the token revocation and the moves of its spawned agents, and the next start doesn't repeat them. This is a bug on `main` today, so PR 1 fixes it in its own commit with its own test (CTO): a failed list goes to the retry, and the rest always runs. Until its lists are written, the moved agent has no access under its new token. Its old token still works, which matters only if the old runner can't be reached and its workload is still running.

**Boot.** A failure on `/shared` or Everyone stops the boot, as `/team` does today, with one exception. If Everyone's folder can't be put at its place (below), that is logged and retried, and Brownie starts without it. A refused list or a drive that doesn't answer still stops the boot. A failure on one project is logged and retried, so one bad project can't keep Brownie down. A write from before the restart may still land after boot's, and Brownie no longer knows of it. So at boot every list starts unsettled: it is written again from the database 60 s after boot wrote it. Boot doesn't wait for this and can't fail because of it. A delete does wait for it, as for any unsettled folder.

`syncTeam` becomes `syncShared`: Everyone and every project. It runs wherever `syncTeam` runs today: create, spawn, terminate, archive, unarchive, move and boot. A project change writes only its own list.

**The folder stays where it is.** Each project's folder and Everyone hold a closed folder, `.brownie`, that only Brownie can open. With it, the drive refuses to let an agent move, rename or delete the folder as a whole. Brownie makes it before the first agent gets access. Agents don't see it, and the app doesn't show it. Brownie never gives a file inside a shared folder a list of its own. Files in a shared folder always have that folder's access: Brownie removes a list that a file there has, after a restore and whenever its job for the folder runs, at boot among others.

mindmount doesn't document this, so tests on the real drive in CI hold it: every route that changes something, the closed folder itself, the folder emptied first, and 200 rewrites of the lists while an agent keeps trying. Every list with agents on it is written right after the closed folder's empty one; if that one fails, so does the list.

**When a folder isn't where it should be.** Brownie stores the drive id of each project's folder and of Everyone. It writes a list with agents on it only at the folder's place, directly in `/shared`, and the list counts only if the drive answers with the stored id.
- **Moved:** Brownie puts the folder back, turns history on, then writes the list.
- **Gone:** Brownie makes it again, with history on. People can restore the files from Deleted files. A folder that belongs to no project and holds nothing but its closed folder is used.
- **Something else is at its place:** the repair is blocked. That folder's list is emptied, so nobody has access through it. If it belongs to another project or Everyone, Brownie puts it back at its own place, if that is free, and writes its list. Everything else stays where it is. The project's own folder is closed too, wherever it is, until Brownie can put it back. The log says what is where. Until a person with admin access to the drive sorts it out, removing an agent fails and says so.

The app has no notice about a moved, deleted or blocked folder and keeps no record of one; the server's log says what happened (CPO). While a project is blocked, the app says that its folder needs repair wherever that matters (§5, §6).

**A deleted project never comes back.** A list job reads the project's row when it runs, and does nothing for a project with no row or with `delete_started_at` set. `delete_started_at` is set in a queue job too, so no earlier write is still on its way when the delete starts, except one that timed out: a delete waits until the folder is settled. PR 5 tests this race.

### 2.4 Not learning that a project exists

- On the drive, a hidden folder and a missing one gave the same answer in every call we tried.
- An agent's managers can read its instructions and sessions. So they can see the names and descriptions of its projects, and anything from the files that shows up in a session. They can't open the project's folder unless they're assigned too. The rules below have this exception.
- For an agent that isn't assigned, every projects and drive tool answers exactly as it does for a project that doesn't exist.
- `list_projects` returns only the agent's own projects. No list, count or note names another one.
- While an agent is being added, it can already see the project's name and description. If adding it then fails, it may have seen them.

## 3. Data

**`projects`**

| Column | Notes |
|---|---|
| `id` | uuid |
| `name` | as typed, in NFC, with its white space as in §3.1, 1-40 characters. The rules are in §3.1 |
| `name_key` | unique; the name in its comparison form (§3.1) |
| `folder` | unique; made from the name once, never changed |
| `folder_id` | unique; the folder's id on the drive (§2.3). Everyone's is kept in the team settings |
| `description` | up to 300 characters |
| `created_by`, `created_at`, `updated_at` | |
| `archived_at`, `archived_by` | null while live |
| `delete_started_at` | set before the first destructive step of a delete (§7) |

### 3.1 Names and folders

Any script works, for the name and the folder (CPO). Tested from the server, through a mount, to an agent in a Docker container (see the checks). The drive compares names byte by byte and changes nothing, so Brownie owns the one stored form. One module in `packages/shared` holds these rules, for REST, the tools and the app. It is built in PR 1 with its tests.

- **Refused in a name:** control, direction-changing and invisible characters, and the empty Braille cell (U+2800), which looks like a space. Characters that Unicode hasn't assigned yet are accepted. The exceptions are the joiners that Persian, Indic and emoji text need, and the emoji variation selectors: they are kept as typed and ignored in every comparison.
- **White space:** any run of it (double, no-break, full-width or other Unicode spaces, tabs, line breaks) is saved as one ordinary space, and the ends are trimmed, with no message (CPO, TL). This comes before every other rule, and also applies to a name given to find or confirm a project.
- **A name reads the same to agents:** a name is refused if cleaning it for agents (`inline`) would change it, with "The name can't contain < or >." After the white space rule, that is only < and > (CPO, TL).
- **At least one letter or number,** or "Use letters or numbers in the name." So a folder name is never empty, `.` or `..`.
- **The comparison form,** `name_key`: without invisible characters, in NFKC, in lowercase. Code computes it, not Postgres, so letter case means the same everywhere. "Café" in either encoding, "CAFÉ" and "Ｃafé" are one name. "Everyone" is refused in this form.
- **The folder:** from the comparison form, keeping letters, numbers and their marks (Hindi vowels, accents). Every run of anything else becomes `-`, with none at the ends. A clash adds `-2`.
- **Length:** the drive and Linux allow 255 bytes in one part of a path. The folder is cut at 200 bytes, between whole characters, before the suffix. 40 characters can be more than that.
- **The typed name** is compared in NFC without the invisible characters. Letter case must match; white space is treated as above.
- **A slash is allowed in a name** ("Q3/Q4 launch"): the folder gets `-` (TL).
- **Not covered:** letters that look alike in two scripts, such as Latin and Cyrillic "a". The folder's path is shown on the project's page.

**`project_agents`:** `project_id`, `agent_id`, `added_by`, `added_at`; primary key on the first two, and rows go with their project.

**`form_requests`** gains the kind `delete_project`, `project_id` (null once the project is gone) and `project_name` (for the entry that stays in chat). It also gains `approving_since` (§7). Today's checks allow only `form` and `access` (`packages/db/src/schema/agents.ts:455`).

## 4. PR 1: access on the drive

**Ships:** the tables; the name rules (§3.1); `/shared` and its lists; `shared/everyone/` in place of `/team`; §2.3 in full; `act` in the issuer's claims, so files people save in Everyone carry their name from the first day.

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

**The boundary test,** from inside a real Docker agent container, on this machine and over an SSH Docker runner, with and without Docker inside: the agent can read no drive token, and can't reach the drive's API. It passes today, except over SSH with Docker inside, which wasn't tested (see the checks). PR 1 ships it. The parts that need Sysbox run by hand, because CI has none. SSH with Docker inside is a manual check for Or; until it passes, the docs don't claim isolation there (CTO). All of the isolation above rests on this.

**The name test** (CTO), against real mindmount and from inside a Docker agent: folders in ten scripts and shapes are created, listed, read and written, through paths that the agent read from a file. PR 2 repeats it with the real instructions and notes. A Host runner on macOS is a manual check for Or: its mount is another kind, and we have no Mac here.

**Tests with the fake drive:** the drive refusing or hanging on a removal; the save failing after the drive write; a sync racing a removal; a timed-out write that lands late; an ended agent's retry; a move whose list write fails; one bad project at boot.

## 5. PR 2: projects for people and agents

**Ships:** REST, the tools, instructions, notes and the starter README.

- **A disabled person's Chief of Staff** loses the drive (§2.1), in a commit of its own.
- **REST:** list, read, create, rename and describe, add and remove agents. Any signed-in person may use all of it.
- **A new project whose agents couldn't be added stays** (P, CPO). It is saved first, without agents, and then gets them. The answer names who wasn't added: "Brownie was created, but @dev and @penny couldn't be added. Add them in Project details." With more than two: "@dev, @penny and 3 more". The Chief of Staff's tool says the same. If the project itself fails: "Couldn't create the project. Try again."
- **A blocked project** (§2.3) has its own error code and one text everywhere (CPO): "The folder shared/brownie needs repair on the drive. The server log says what's wrong." It follows what failed: "Couldn't add @dev." or "Couldn't remove @dev." A removal says "Couldn't remove @dev, so it may still have access." only when Brownie couldn't confirm that the folder is closed. A drive that doesn't answer keeps "Try again."
- **Every read of a project says whether it is blocked,** and so does the list for Everyone. `projects_changed` goes out when that starts and ends.
- **The Host limit shows from the start:** the API and the Chief of Staff's tools say when an agent with access runs on a Host runner, so assigning before PR 3's screens isn't silent. Until PR 3, a Chief of Staff can create a project that people can't see in the app; PR 3 follows directly.
- **Tools for every agent:** `list_projects`, with name, description and full path.
- **Tools for a Chief of Staff:** create, update, add and remove agents. Its actions show as action lines through `TOOL_ACTIONS` (`apps/server/src/chief-of-staff/org-actions.ts:134`). A failure is returned as a failure (CPO). Its instructions say what these tools do, without the sentence about sizes (CPO).
- **Names and folders** follow §3.1, for REST and the tools, on create and on rename.
- **A folder preview:** the server answers which folder a name would get, because only it knows which folders exist on the drive (D). Creating may still give another one if someone else was faster; the answer to the create is what counts.
- **A live event,** `projects_changed`, goes to every signed-in person on every change to a project, as `tasks_changed` does (`packages/shared/src/ws.ts:124`). It carries project ids only.
- **Instructions:** a "Shared files" block in `buildInstructions` (`apps/server/src/workspace/instructions.ts:326`), after the org section. Paths are the agent's real ones, through `onRunner` (`apps/server/src/drive/folders.ts:4`). The list is capped at 25, like the org lists (`instructions.ts:31`). The text says "Don't open the folders of projects you aren't assigned to", because "can't" isn't true on a Host runner (CPO). Descriptions are quoted with `quoteDescription`, whose 200-character cut becomes an argument, 300 here.
- **Notes:** added, removed, renamed and re-described. They name who made the change by mention, as other notices do, which already hides a private Chief of Staff from agents that can't see it.
- **Notes never wake a sleeping agent** (CPO). They use the runtime's passive rule (`apps/server/src/agents/agent-runtime.ts:435`), so a sleeping agent reads the note with its next message.
- **Names and descriptions are untrusted text** in notes, instructions, the README and tool answers: always one line, and never able to look like a message. A mention in a description is saved without its label, which could be a private Chief of Staff's handle.
- **README:** written once at creation with the creator's `act`. If that write fails, the project still exists, without a README.

## 6. PR 3 and PR 4: the screens

Each PR ships its own part of the DESIGN.md changes. PR 3 also puts the approved design in `docs/designs/projects.md`, with every later ruling applied, so its copy table no longer holds replaced text.

### 6.1 PR 3: the Projects pages

`/projects`, a project's page and Everyone, replacing `/files`, Team files and `/api/team-files`. They follow sections 2, 3, 4 and 8 of the UI design, without archive, delete, History and Deleted files, which arrive with their own PRs.

The file pages never show `.brownie`, and refuse it as a name at the top of a project or Everyone.

**Routes and files**
- A project's page is `/projects/<id>`, so an old link never opens a new project that reused the name (CPO). Everyone is `/projects/everyone`. Tab titles: "Projects", "Brownie · Projects", "plan.md · Brownie".
- The file browser's server side stays `DriveFiles` (`apps/server/src/files/drive-files.ts`), rooted at the project's folder. Its Team files cases (`drive-files.ts:164`, `:181`) become "a shared root".
- Opening and saving in an agent's folder uses a token for that folder.
- An agent's folder may still link into Everyone, and never into a project. What is opened through such a link is read-only (D, CPO): the viewer a skill uses, with a muted note, "This file is in Everyone. Open it there to change it." or "This folder is in Everyone. Open it there to change it." "Open it there" links to the same path on Everyone's page. Links that stay inside the agent's own folder stay editable.
- People see one form of a path, without a leading slash: `shared/everyone/…`, also in a link's target.

**The list never waits for the drive** (D). Rows come from the database. The last change of every project comes from one separate call and fills a reserved place, so nothing moves. The server reads each project's newest file change, a few at a time. An unknown time shows nothing.

**Adding and removing agents waits for the server** (D, CTO, CPO; it replaces the instant change in the approved design). The drive can take up to 10 s and can refuse, and the screen mustn't say that access is gone before it is.
- **Remove:** a spinner in place of the ✕, and the row stays. Then the row leaves, with the toast and its Undo. On failure the row stays, with "Couldn't remove @dev. Try again." in it. The ✕ says "Stops its access now. What it wrote stays."; on a Host runner, "Tells it not to open these files any more. What it wrote stays."
- **Add:** the picked option shows that it is being added. On failure, "Couldn't add @dev. Try again." on that option, and picking it again retries. Once the picker is closed, it's a line under "Agents · 6" until the next add.
- An Undo that fails uses the words of the action it tried.
- After 10 s, a pending control shows the time that has passed.
- After a removal, focus goes to the next row's ✕, else the previous one, else Add.

**Column or overlay** (D, CPO; it replaces ruling 14's 1320px). `useDrill` measures the browser without its padding (`apps/web/src/features/files/use-drill.ts`), so at 1320px with the sidebar open the files would still drop to the drill layout.
- The details panel is a column only while the files keep at least 46rem beside it. Otherwise it is an overlay.
- The measurement is of the area that holds both, so opening the panel can't change the answer.
- A panel that opened as an overlay stays one until it closes, as Agent details does (`useAgentDetailsPanel`, `apps/web/src/features/session/agent-details.tsx:1036`).
- Tests: 1320 and 1360px with the sidebar open, 1180px with it collapsed, and 1440px with a 20px root size.
- Below `md` it is a bottom drawer. Above, it follows the width, on touch too (CPO).
- Only the column remembers that it was open. Focus goes to the panel's heading on open, and back to the control that opened it on close. "6 agents" and the toggle carry `aria-expanded` and `aria-controls`.

**The Host line** (CPO). Shown when any agent that can open the project is on a Host runner, Chiefs of Staff and spawned agents included: "Some agents with access run on a Host runner. Other agents on that machine can open these files too." It names nobody, because a Chief of Staff is private to its owner.
- It sits directly under Add, above the rows, with the warning icon and ink text.
- An assigned agent on a Host runner carries the existing badge (`FullAccessBadge`, `apps/web/src/features/agents/sandbox-risk.tsx:143`), in its row and in the picker.
- The New project sheet, once a picked agent is on Host: "@dev runs on a Host runner: other agents on that machine can open this project's files too." With several: "Some of these agents run on a Host runner: other agents on those machines can open this project's files too."
- Never on Everyone, which every agent can open anyway.

**When the files can't be shown** (CPO, D). Two states of one component, on a project's page and on Everyone's. The reason comes from the server's code.

| | Can't be reached: the folder isn't at its place, or the drive doesn't answer | Needs repair: the project is blocked (§2.3) |
|---|---|---|
| Heading | Can't show the files right now | the same, with the alert icon |
| Line | "Brownie can't reach this folder and keeps trying. Try again in a few minutes.", muted | "The folder shared/brownie needs repair on the drive. The server log says what's wrong.", in ink |
| A change that was refused | what failed, then "The files here can't be reached right now. Try again in a few minutes." | what failed, then the line above |

- **The block** is centred in the listing pane, like the one for a deleted workspace, with an outline **Retry** and no tree beside it. It isn't crimson. The page never looks empty instead. Retry says "Retrying…" and keeps its width; one that fails leaves the block as it was and moves no focus.
- **The header** keeps Refresh and ⋯, and drops Upload and New folder. Dropping files is refused.
- **It checks again about once a minute,** without a spinner, and not while the tab is hidden. When the files are back, the listing replaces the block, focus on Retry moves to the first row, and a live region says "The files are back." once.
- **Every change is refused in both states,** by the server too: save, upload, new folder, rename, delete, restore and undo. Without that, an upload would make a new folder at the project's place. The message shows where that action shows its result, and wraps: the save bar keeps the draft ("Couldn't save."), an upload uses its row ("Couldn't upload 3 files."), a new name its note line, and delete and rename a toast.
- A request that finds the folder away from its place queues the project's list job, which puts it back.
- **A failed removal** shows in the agent's row, crimson with the alert icon, and wraps. Without a row it is a toast that stays until closed. A long folder name breaks anywhere, so a phone never scrolls sideways.
- **While a project is blocked,** the details panel says above the agents: "The folder shared/brownie needs repair on the drive. Until then, these agents may not have access." The Projects list shows nothing about either state.
- The words "Your files are safe" and "restore" never appear here, but for a failed Undo of a delete ("Couldn't restore plan.md." and the reason) and a failed restore from History or Deleted files (what wasn't restored and why).

**A new project without some of its agents** (CPO): its page opens with a toast that stays until closed, in the words of §5; "Project details" opens the panel.

**Changes by someone else** (D): the list, the page and the panel refresh on `projects_changed`.

**Smaller points** (D)
- **Agents picker:** the existing `PickAddMany` (`apps/web/src/features/config/pick-add.tsx`), with a ghost **Add** in the label row, not a new Select-shaped field. So DESIGN.md needs no new pattern.
- **One lead row** under the header: "← Projects", the description, "6 agents". The description is what shortens. Upload and New folder move into ⋯ when the header is under 36rem.
- **"By" lines** follow the attributed-sender rule: to anyone but its owner, a Chief of Staff is "Or's Chief of Staff".
- **Names and descriptions** go through the untrusted-text rendering everywhere, tab titles and toasts included.
- **Archived rows** use muted ink, never opacity. Search counts archived projects towards its 8.
- **Shortcuts sheet:** "Go to Projects" and "Project details".

### 6.2 PR 4: projects on an agent

The Projects field in Configure and New agent, and the section in Agent details.
- The field sends only live projects. The server changes only live assignments, so archived ones are never dropped (CPO). It sends what was added and removed, never the whole list, so a save doesn't undo what somebody else changed meanwhile. Agent details lists live projects only, 10 at most, then "and N more" linking to Configure (D).
- **Projects are saved first, as one step.** Configure writes files, then identity, and can end half saved (`apps/server/src/agents/config-service.ts:704-784`). So after all checks, and before any file is written:
  1. shorten the list of every project removed;
  2. save the assignments;
  3. write the list of every project added.
- If any of these fails, the assignments go back, every list is written from the database, and the whole save fails with nothing stored (CPO).
- If files or identity fail afterwards, the save bar says "Couldn't save everything. The projects were saved; the rest wasn't." (D, CPO). The Projects field is no longer marked as changed; the rest is. If the files were saved too and only identity failed, it says what it says today: "Configuration saved; identity not saved. Try again."
- The save bar's consequence line is "@dev gets a note about its projects." (CPO).
- New agent creates the agent, then adds its projects. If some fail, the agent exists without those, its page opens as usual, and a message that stays until dismissed names them: "@dev was created, but couldn't be added to Brownie and mindmount. Add them in Configure.", with Configure as a link. With one project it ends "Add it in Configure." (CPO). A Chief of Staff's tool returns the same: created, with the projects that failed (CPO). The message is a toast without a timeout, which DESIGN.md gains (D).
- **On a Host runner,** with a project picked, the field's note says "@dev runs on a Host runner: other agents on that machine can open these projects' files too." It says "This agent" before there is a handle. In New agent it follows the chosen runner (CPO).
- **A blocked project,** in the Projects field's note: "The folder shared/brownie needs repair on the drive. Until then, @dev may not have access." Two: "The folders shared/brownie and shared/mindmount need repair on the drive. Until then, …" More: "shared/brownie, shared/mindmount and 3 more". With the Host note, both show, this one first, each with its warning icon, and the help text gives way. DESIGN.md's rule of one note changes with it (D). Agent details shows nothing.
- A list of failed projects is shortened the same way: "Brownie, mindmount and 3 more".
- **New project… in New agent** would stack two sheets, which DESIGN.md rules out. It is offered in Configure only (CPO).

## 7. PR 5: archive, restore, delete

**Archive and restore** follow §2.3. Archiving empties the folder's list, Chiefs of Staff included, and the server refuses every change to the project's files, whoever asks. Restoring gives the same agents access again.
- **On screen, both wait for the server,** like removing an agent (§6.1). The row or the page shows the pending word. Success brings the toast with its Undo. Failure brings a toast, because the menu is gone: "Couldn't archive Brownie. Try again."
- **A project archived while someone edits a file** (D): the save is refused with the code `project_archived`. The save bar says "Couldn't save. This project was archived." and the text stays, so it can be copied out. The page becomes the archived one. An upload or a drop there is refused the same way.
- After archiving from a row, focus goes to the row in its new group.

The file count leaves out `.brownie`, and a delete removes it with the folder. A folder that holds nothing else counts as empty.

**An empty archived project** has no buttons: "This project is archived. Restore it to change its files." (CPO)

**When the project's folder is blocked** (§2.3), archiving, restoring and deleting fail as a removal does, and nothing changes: "Couldn't archive Brownie, so its agents may still have access." (without the second part when they have none, or when the folder is closed), "Couldn't restore Brownie." or "Couldn't delete Brownie.", and then the reason (§5). A delete that is waiting for the folder to settle fails too, instead of waiting for ever. A delete that can't put the folder at its place isn't marked as started. A folder is deleted only when the id at its place is the stored one. If that call gets no answer, the project's row stays until the delete has been repeated and a late one can no longer land, so it can't hit a new project with the same name.

**Proof on the drive** (CTO): on a running mount, archiving cuts an assigned agent, its spawned agent and a Chief of Staff, and restoring brings all three back.

**PR 5 also ships** the notes for archived and restored (on a Host runner: "The project Brownie was archived by @or. Don't open <path>/ while it's archived.", CPO), the Chief of Staff's tools to archive, restore and ask for deletion, with their action lines, and its instructions for them.

**Changes in flight.** An upload that started before a delete can land after it, and the next project with that folder would show the file (tested). So the server counts its own writes to each project. An archived project refuses new ones, and a delete waits for the ones already running. A stalled upload ends by itself after 30 s without data (`apps/server/src/uploads/body-stream.ts:2`).

**Delete for good.** Archived projects only. One delete per project runs at a time.
1. **In a queue job:** find the folder by its id and put it back if it was moved. Count its files, which also proves the drive answers. Then, with the row locked, check that the project is archived and that the typed name matches exactly, and save `delete_started_at`.
2. **Wait** for writes in flight and for an unsettled list.
3. **With no lock and no transaction open:** purge the folder's history, delete the folder, purge again (check 3). Check that nothing is left at the path or under the folder's id.
4. **In one short transaction:** settle the requests and remove the project's row.

- Every step can be repeated. If one fails, the project stays in Archived and can be deleted again (CPO).
- **Once `delete_started_at` is set, restore is refused** (P): files or versions may already be gone. It is never cleared. The project then offers only **Delete project…**, and its page shows no files (CPO). If step 1 fails, nothing was marked and restore still works.
- mindmount removes at most 100,000 files or versions per call, so larger projects take several.
- **It runs on the server, not in the request** (TL). Step 1 answers whether the delete started. Steps 2-4 can take minutes, and go on when the dialog or the tab closes. The outcome arrives with `projects_changed`.
- **Every read of a project says where its delete is:** not started, running, or stopped. A restart turns running into stopped.
- **What stays:** file names, sizes, times and who changed them, in mindmount's log, which only an admin token can read. Large files leave S3 about an hour later. No text says "history is gone" (CPO).

**The file count** in the dialog and the card (D): a read of its own, so a slow drive doesn't hold the page. It is one `glob` call, exact up to 1,000 and "more than 1,000 files" above (tested: about 15 ms). mindmount returns no more than that per call, so the design's 10,000 isn't cheap. It refreshes when the card gets focus. While it loads, or if it fails, the sentence leaves the number out, and Delete project still works.

**What a delete looks like** (D, CPO)

| Where | Running | Stopped halfway |
|---|---|---|
| Projects row | "Deleting…", no Restore, no ⋯ | "Couldn't finish deleting" and **Delete again…**, which opens the same dialog |
| Project page | the notice says "Deleting…", with "Its files are being deleted." in place of the tree and the files | "Brownie was partly deleted, so it can't be restored. Delete it again to finish." and **Delete project…**; no tree and no files |
| Dialog | "Deleting…", with the time after 10 s; closing it leaves the delete running, and the outcome comes as a toast | the error above the buttons |
| A second person | "Brownie is already being deleted." | can delete it again |
| Afterwards | an open page says "This project was deleted", with **Back to projects**, through the browser's `gone` (`apps/web/src/features/files/file-browser.tsx:50`) | |

**The typed name** (D): no autocapitalize, autocorrect, spellcheck or autocomplete, or iOS changes the first letter. It is compared as in §3.1 with the project's current name, by the server too. The name to type is in curly quotes and medium weight; people type it without the quotes (CPO). Focus goes to the field in the dialog; Enter submits only when it matches.

**Tests for a reused folder name** (CTO), against real mindmount: delete a project, create one with the same folder, and check that its agent finds none of the old files, that no old version is left on the drive, and that an upload started before the delete doesn't appear.

**The request.** A Chief of Staff asks with a reason, for an archived project only; for a live one the tool answers "Archive it first". It uses the existing request service, expiry and Inbox.
- Approving takes the typed name and runs the delete above. `approving_since` is saved with `delete_started_at`. While it is set, the request can't expire, be declined or be withdrawn.
- If the delete fails, `approving_since` is cleared and the request is open again. Boot clears any that a crash left.
- **The card while the delete runs** (D): the field and both buttons give way to "Deleting… · started 11:53 by Or", on every device, after a reload and in the Inbox. If the delete stops, the card is open again with "Couldn't delete Brownie. Try again." above its buttons.
- In step 4 the request being approved becomes approved, and the project's other open requests are withdrawn.
- Restoring a project withdraws its open requests once its list is written, in the same queue job, because a restore whose list fails is undone. If the server stops in between, approving finds the project live, deletes nothing and withdraws the request (TL). Archiving it again withdraws what is still open from before.

## 8. PR 6: earlier versions and deleted files

**A file's history** is the version list of the file now at the path. mindmount follows renames, merges saves and drops expired versions. A file that a program saves by renaming a new one over it keeps its id, its versions and its own list, and the change log has one `write` for it (tested through agents' mounts on mindmount 0.0.2-rc.1). Only versions from while the file was in this folder are listed (TL).

**The cutoff.** A new project may reuse a deleted one's folder name. Both lists and every restore ignore everything up to the newest `purge` row on the folder's own path. One function owns this rule (P). Tests check that a reused name shows nothing of the old project in Deleted files, in a file's versions or after a late upload, file names included (CPO, CTO). *For Or: the alternative is never reusing a folder name.*

Deleted files never lists `.brownie`, also when a whole folder was deleted. It also leaves out the delete of the project's folder itself. After Brownie made a deleted folder again, its files can be restored into it (tested, see the checks); a test holds that.

**From an empty project or Everyone** (D): beside **Upload files**, a ghost **Deleted files…** opens the same view as the item in ⋯. It is always there. At 390px the two sit side by side if they fit, else stacked, 40px high. Focus goes to the view's heading, and Back to files returns it to the button. DESIGN.md's Empty root changes with it.

Restoring is refused while the files can't be reached or the project is blocked (§6.1).

**Deleted files** come from the log's deletes within 30 days and after the cutoff, without files that exist now, wherever they are, and without the temporary file of a save (a program writes one beside the file, then renames it over).
- **A deleted file is listed also when a new file or a folder has its name now** (TL, CPO). It isn't listed if its content is the same as that of the file there now, so a build that writes the same files again adds no rows. While a link has its name, it isn't listed.
- **One row for each path:** the newest delete, or the newest whose content differs from the file there now.
- **`.git`:** what was deleted in a `.git` folder that is there isn't listed (CPO). A deleted folder with a `.git` in it is listed, and comes back whole.
- **A file's row carries the id of its delete,** and Restore sends it. Exactly that file is restored, so pressing twice never brings another one of the same name. A folder's row carries the id of its newest delete: what was deleted later doesn't come back with it (TL).
- **A folder is one row:** deletes are grouped by the highest folder that no longer exists. The row shows the latest delete's time and who.
- **Restoring a folder** restores each of its files as it was just before its own delete, since they may have gone at different times.
- **A taken name** is restored beside it as "plan (restored).md". A folder whose name a file or a link has is refused until that one is deleted: "Couldn't restore that folder. A file or a link has its name now. Delete that first, then try again."
- **Long logs.** Such a temporary file adds its own delete to the log, so a cap on log rows could hide a real one. The server reads up to 50,000 log rows at a time, newest first, and returns mindmount's cursor when there is more.
  - Until the list covers all 30 days, it ends with "Showing files deleted since 14 Dec." and a ghost button **Look further back**, in place of "Deleted files are kept for 30 days." The date is how far back the view really got. A search with no match says "No matches since 14 Dec." (CPO).
  - While it looks: "Looking…" with a spinner, and the list stays usable. The first load keeps the skeleton. A batch with nothing in it still moves the date back. If it fails: "Couldn't look further back. Try again.", with the list and date unchanged (CPO).
  - A batch never ends inside an operation, or a save's temporary file would look deleted.
  - A folder whose deletes span two batches stays one row.
- Restoring a folder reads that folder's own log to its end, so it never brings back only part of it.

**On screen** (D)
- Versions and Deleted files are in the URL (`?view=versions`, `?view=deleted`), so Back, reload and links work.
- The version list sits beside the text only when the pane has 40rem; below that it is the narrow layout, whatever the window's size.
- Opening Versions puts focus on the selected version. The list works with the arrow keys. After a restore, focus goes to the file's name; leaving returns it to History.
- Restoring a folder can take long: its row shows "Restoring…", with the time after 10 s, and stays until it is done.
- If "plan (restored).md" is taken too, the next is "plan (restored 2).md".

People only: agents' tokens can't read history. An archived project's versions can be viewed, not restored.

## 9. Approaches considered

| Question | Chosen | Not chosen, and why |
|---|---|---|
| Who is in a project, on the drive | each agent listed on the folder | groups in tokens: a removed agent keeps access for up to an hour |
| The drive is down on a removal | the action fails | save now and retry: the app would say "removed" while the agent still reads |
| Deleting a large project | in the background, with its state on every screen | inside the request: it can take minutes, and a closed tab would lose the outcome |
| A stopped delete's request | open again, one approval at a time | hold the request's row lock during the purge: it can take minutes |
| Failed list writes | retry in memory | a table of pending writes: the database already says what the lists should be |
| A delete that stops halfway | stays archived, restore refused, delete again | allow restore: it returns a project with files missing |
| Folder names in other scripts | kept, in one stored form | folders in plain a-z: a project named "Проект" would need a made-up folder name |
| Reused folder names | allowed, with a cutoff | never reuse: keeps every dead name, and people get `brownie-2` for no visible reason |
| History after a save by rename | rely on mindmount 0.0.2-rc.1, which keeps the file's id and versions | follow replaced files ourselves: a workaround the drive no longer needs |

## 10. Docs

- New `apps/docs/src/content/docs/concepts/projects.md`, started in PR 2 and extended with each PR.
- Links or a line in agents, chief-of-staff, spawning, sessions, self-hosting/agent-configuration and limitations, plus the README's line about the shared drive.
- `AGENTS.md` lists `/team/` as a drive root today. PR 1 changes it.

## 11. Requests for mindmount

It doesn't block this work. The CTO passes it to Or.
- A way to remove a deleted folder's rows from the change log.

A file replaced by a rename now keeps its history and its own permissions (mindmount 0.0.2-rc.1).

## 12. Open questions

For Or, in the decision issue: reusing a deleted project's folder name (§8).
