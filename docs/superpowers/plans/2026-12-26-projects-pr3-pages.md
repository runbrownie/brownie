# Projects PR 3: the Projects pages — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** People see every project in the app, open and change its files, create projects, and add and remove agents. The Projects page replaces Team files.

**Architecture:** On the server, `DriveFiles` gets a shared root: a project's folder or Everyone's, checked by its stored id before every read and change. One set of routes serves both. On the web, a project is a third kind of `FileRoot`, so the existing file browser shows it. Around it are a list page, a lead row, a details panel and a create sheet.

**Tech Stack:** Fastify, zod 4, React 19, TanStack Router and Query, vitest, Testing Library.

**Spec:** `docs/superpowers/specs/2026-12-26-projects-design.md` §6.1, with §2.3 and §2.4. **Design:** the approved UI design, sections 1-4, 8, 11 and 12, with the CPO's rulings on top; Task 11 puts it in `docs/designs/projects.md`. **Index:** `docs/superpowers/plans/2026-12-26-projects.md`.

## Global Constraints

The index's Global Constraints apply in full. Branch `feat/projects-3-pages`, based on `feat/projects-2-people-agents`.
- **Needs the drive client's `within(folders)`** (`fix/drive-token-paths`, its own PR on main). Main is merged up through PRs 1 and 2 before Task 1 starts; `as` and `within` work in either order.
- **Not here:** archive, restore, delete, History, Deleted files, a row's ⋯ on the list, and anything on an agent's pages. A menu never shows an item that isn't built yet.
- **Nothing on screen is optimistic about access.** A row changes only after the server has answered.
- **The page never looks empty when its files can't be shown.**
- The create and edit forms check a name with `packages/shared/src/project-names.ts` (`projectNameProblem`, `cleanProjectName`, `projectNameKey`), as the server does. White space becomes one space and the ends are trimmed before the preview and the save, without a message. After a save the form shows the saved name. Tests in Tasks 8 and 9: a double, a no-break and a full-width space.
- `.brownie` never appears in a listing, a tree, a count or an error.
- Names, descriptions and paths are untrusted text: `visibleControls` and the existing untrusted-text components, tab titles and toasts included.
- "By" lines use `AttributedSender`'s rule: to anyone but its owner, a Chief of Staff is "Or's Chief of Staff".
- `/files` and `/api/team-files` go, without a redirect. The words "Team files" leave the app, DESIGN.md and the docs.
- Every new screen works at 390px, at 200% text, in dark mode and by keyboard alone.
- Copy is quoted from the design and its rulings, word for word.

## Review Focus

1. **A project's folder is away while someone uploads.** The upload is refused, and no new folder appears at the project's place. Task 1.
2. **Someone opens `/projects/<id>` of a project that doesn't exist.** The page says so, with a way back to Projects, and never shows an empty folder. Tasks 2 and 6.
3. **A removal takes 9 s, and the person closes the panel meanwhile.** The outcome still reaches them: the toast with Undo, or the failure as a toast that stays. Task 10.
4. **Two people edit the same project's name.** The second save wins, and the first one's page shows it without a reload. Tasks 4 and 9.
5. **A project has a 40-character name without spaces, or one in Arabic.** The header, the rows, the panel and the toasts neither break nor scroll sideways at 390px. Tasks 5, 6 and 9.

---

### Task 1: A shared folder as a file root

**Files:** modify `apps/server/src/files/drive-files.ts`, `apps/server/src/drive/acl-sync.ts` and `apps/server/src/files/drive-files.paths.test.ts`; create `apps/server/src/files/drive-files.shared.test.ts`.

**Consumes:** `DriveClient.within(folders)` and the `outside_folder` error, `AclSync.blocked(id)` (PR 2), `guardOf`, `isGuardPath`, `noAnswer`, `needsRepair` (PR 2).

**Produces:**

```ts
export type FileRootSpec =
  | { kind: "agent"; path: string }
  | { kind: "shared"; path: string; /** the stored id; null: not known yet */ folderId: string | null;
      blocked(): boolean; /** the folder isn't at its place */ away(): void };
class DriveFiles { constructor(drive: DriveClient, root: FileRootSpec, writer?: DriveClient) }

// AclSync: queues the job that puts this folder back, unless one is waiting already. `id`: a project's or "everyone".
putBack(id: string): void;
```

**Errors,** for shared roots only:

| Code | Status | When | Message |
|---|---|---|---|
| `files_unreachable` | 503 | the folder at the path isn't the stored one, or is missing, or the drive didn't answer | The files here can't be reached right now. Try again in a few minutes. |
| `files_blocked` | 409 | `blocked()` | `needsRepair(folder)` |

- `checkRoot` looks up the root and compares its id. It runs before every read and every change: list, open, raw, save, upload, new folder, delete and undo. `files_blocked` is checked first.
- A folder that isn't at its place calls `away()`, which is `putBack`. A drive that doesn't answer doesn't.
- A call that gets no answer later in the same request is `files_unreachable` too. Other drive errors stay as they are today.
- **Opening and saving in an agent's folder uses a token for that folder,** and in a shared folder one for the shared folder. `DriveFiles` makes both clients in its constructor: for opening, `within([root])`, or `within([root, EVERYONE])` for an agent's root; for changes, `within([root])`, from `writer` when given.
- `driveFailure` turns `outside_folder` into 403 `link_outside` with today's `OUTSIDE_MESSAGE`.
- `isEveryone` becomes `isShared`: history on for new folders, no generated files, no links that leave the root. An agent's root still reads into Everyone (Task 3) and never into a project.

- [ ] **Step 1: Write the failing tests,** with the fake drive, for a project's root and for Everyone:
  - for each of the eight operations: the folder is elsewhere, is gone, is another folder with the same path, is blocked, the drive hangs. Each gives the code above; afterwards the drive has no new folder and no new file;
  - `putBack` runs one job for ten requests, and the folder is back after it;
  - `.brownie` isn't listed, can't be opened by its path (404), and is refused as the name of an upload, a new folder and a save (`name_refused`). The same name deeper in the project is allowed;
  - a project's root doesn't follow a link to an agent's folder, to Everyone or to another project;
  - which folders each operation's token covers: for an agent's root, reads have two and changes one; for a shared root, always one;
  - a drive's refusal with `outside_folder` is 403 `link_outside`, for open, raw, save, upload, new folder, delete and undo;
  - the existing agent-root tests pass unchanged.
- [ ] **Step 2: Run** `pnpm vitest run apps/server/src/files`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it, with the server's typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): a project's folder as a file root`.

### Task 2: The routes

**Files:** create `apps/server/src/routes/project-files.ts` and `project-files.test.ts` (from `team-files.ts` and its test, which are deleted); modify `app.ts`, `apps/server/src/drive/client.ts` (and the fake drive), `packages/shared/src/projects.ts`.

**Produces,** for any signed-in person; `:id` is a project's id or `everyone`:

| Route | Answer |
|---|---|
| `GET /api/projects/:id/files/*?as=list\|file\|raw` | as `/api/team-files` today |
| `PUT /api/projects/:id/files/*` | save (`ifMatch`) or upload (`replace`), as today |
| `DELETE /api/projects/:id/files/*` | as today |
| `POST /api/projects/:id/folders`, `POST /api/projects/:id/undo` | as today |
| `GET /api/projects/last-changes` | `{ changes: Record<string, string> }`: ISO times by project id, `everyone` included; an unknown one is left out |

```ts
// DriveClient gains: the newest change of these kinds in the folder, at any depth
lastChange(path: string, ops: ("create" | "write" | "edit" | "move" | "delete" | "restore")[]): Promise<string | undefined>;
```

- Left over from PR 2, in this task, each with a test: `notAdded` names only agents that really aren't on the project, also after an undo that failed; a description with nothing visible left in it is saved as none; `projects_changed` for a project that becomes blocked during a failed add is sent once the rows are settled; Everyone becoming blocked.
- An unknown project is 404 `project_not_found`, "Project not found.", before anything is asked of the drive.
- `lastChange` asks `GET /v1/changes` once per kind with `recursive=true&limit=1` and takes the newest. So rewriting a project's list never counts as a change. Four projects at a time. One that fails or takes more than 5 s is left out.
- `lastChange` on a limited client does as `stat` and `list` do.
- Saves go through `drive.as(<person>)`.

- [ ] **Step 1: Write the failing tests:** the tests of `team-files.test.ts`, run for a project and for Everyone; an unknown id; no session gives 401 and an agent's token is refused; `last-changes` with one slow project answers without it; a rewritten list doesn't change the time. In `apps/server/src/drive/projects.int.test.ts` (real drive): a save, a delete and a move change the time, and a list write doesn't.
- [ ] **Step 2: Run** `DATABASE_URL=… pnpm vitest run apps/server/src/routes/project-files.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement,** and delete `routes/team-files.ts`.
- [ ] **Step 4: Run** it, with the server's typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): a project's files in the API`. The web still calls the old routes until Task 4, so Tasks 2-4 are pushed together.

### Task 3: An agent's link into Everyone is read-only

**Files:** `packages/shared/src/files.ts` (`openFileSchema.readOnly`, `folderListingSchema`), `apps/server/src/files/drive-files.ts`, `apps/web/src/features/files/file-browser.tsx:242`, `read-only-text-file.tsx`, `generated-note.tsx`, `path-strip.tsx`, and their tests.

**Produces:** `readOnly: "generated" | "credential" | "link"` on an open file, and `readOnly?: "link"` on a listing. Both answers also get `everyonePath?: string`, the path inside Everyone.
- The server sets `link` when the path resolves outside the agent's own folder. "generated" and "credential" win over it.
- The web shows such a file as a skill's file: `ReadOnlyTextFile`, no save bar, no leave guard, markdown Rendered first, with the Rendered/Source memory of read-only files, not the one of editable files. `EditablePane` holds no draft for it.
- Under the file's strip, muted: "This file is in Everyone. Open it there to change it." Under a folder's heading: "This folder is in Everyone. Open it there to change it." "Open it there" is an underlined link to `/projects/everyone/<everyonePath>`.
- A link's target shows as `shared/everyone/…`, without the leading slash, wherever a person sees it. The API's answer stays the drive's path.
- A refused link (`link_outside`) shows its target too, in the same form as an allowed one, except when the target is in a project: then nothing about the target is shown or answered.

- [ ] **Step 1: Write the failing tests:** server: a file and a folder through a link, a file below a linked folder, a link that stays inside the agent's folder (still editable), a generated file reached through a link, a link into a project (no target, in the listing neither). Web: the note and its link; no save bar; Rendered first even when the last editable file was left on Source; a draft of another file isn't lost; the target's form.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them, with both typechecks. Expected: PASS.
- [ ] **Step 5: Commit** `feat(files): what an agent's link into Everyone opens is read-only`.

### Task 4: Projects in the app: routes, navigation, live refresh

**Files:**
- Create `apps/web/src/features/projects/api.ts`, `project-root.ts`, and `apps/web/src/routes/_app/projects.index.tsx`, `projects.$id.index.tsx`, `projects.$id.$.tsx`.
- Delete `routes/_app/files.index.tsx`, `files.$.tsx`, `features/files/team-root.ts`, `team-files-page.tsx`, `team-files-loader.ts`; rename `team-files-actions.tsx` to `file-actions.tsx` and `team-upload.ts` to `upload.ts`, which takes the root's base path.
- Modify `components/app-sidebar.tsx:108`, `features/palette/rank.ts:123`, `features/shortcuts/shortcuts-sheet.tsx:17`, `routes/_app.tsx:166`, and the tests that name Team files.

**Produces:**

```ts
export const projectsKey = ["projects"] as const;
export const projectsOptions;                      // GET /api/projects
export const projectOptions: (id: string) => …;    // GET /api/projects/:id
export const lastChangesOptions;                   // GET /api/projects/last-changes
export function projectRoot(p: { id: string; label: string }): EditableRoot;   // stable per id and label; key ["project-files", id]
```

- Sidebar: "Projects", lucide `Folders`, in Team files' place, also among the phone's three. `g f` opens it. Palette: "Go to Projects" and "New project" (Task 8 makes the second work, and adds it).
- `projects_changed` refetches `["projects"]`. It also refetches `["project-files", id]` of the ids in it, so a page that couldn't show its files tries again.
- Tab titles: "Projects", "Brownie · Projects", "plan.md · Brownie".
- Everyone's page is complete after this task: the header with Upload, New folder and Refresh, and the lead row "← Projects", "Every agent and person can read and write these files." and `shared/everyone` in mono with a copy button. Below 24rem of row the sentence goes; the path and its copy button stay.

- **Links that waited for these pages** (designer), each with a test:
  - in a Chief of Staff's action rows, a project's name links to `/projects/<id>`. A project that no longer exists keeps the muted gone style, without a link;
  - the org toasts for project actions get **Open**, to the same page;
  - a fold of only project rows ("and N more") links to `/projects`, instead of expanding in place;
  - a row that changes access ("Added @dev to Brownie", "Removed @dev from Brownie") ends with DESIGN.md's ghost link, to the project's page with the details panel open on Agents. The address that opens it comes with the panel, so this one link is added in Task 10.

- [ ] **Step 1: Write the failing tests:** the sidebar, palette and `g f`; Everyone's page lists, opens, saves, uploads, makes a folder, deletes and undoes (from `team-files.test.tsx`); its lead row at 23 and 25rem; each title; `projects_changed` refetches the open page only.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement.** Then `grep -rniE "team[- ]?files|teamFiles|team-root" apps packages` finds nothing.
- [ ] **Step 4: Run** them, with the web's typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): Projects takes the place of Team files`.

### Task 5: The list

**Files:** create `apps/web/src/features/projects/projects-page.tsx`, `project-row.tsx` and `projects-page.test.tsx`.

Design section 2, without the ⋯ and the Archived group (PR 5).
- **Header:** the title "Projects" and the primary **New project**, 40px high on touch. Task 8 makes it open the sheet; until then it isn't rendered.
- **Everyone** first, always: "Every agent and person. For what the whole team needs." Then the projects A-Z by name.
- **A row** is one link: a 16px `Folder` glyph, the name, the last change at the right ("Changed 24 Dec", with the year when it isn't this one), on Everyone's row too. Second line, muted, one line: the description's first line, " · " and "6 agents" ("1 agent", "No agents"). Without a description, only the count.
- **The last change** comes from its own query into a place that is always reserved. While it loads, if it fails or if it's unknown, the place is empty.
- **Search** shows from 8 projects in total, whatever the filter leaves: name and description, filters while typing, Esc clears. Everyone is never filtered out. No match: "No projects match “mob”."
- **None yet:** "No projects yet. A project is a group of agents with a shared folder." and a ghost **New project**.
- Skeletons at the real height. A failure: "Couldn't load projects · Retry".
- Nothing here says that a project's files can't be reached or need repair.

- [ ] **Step 1: Write the failing tests:** each point above; the page renders while `last-changes` never answers, and nothing moves when it does; 7 and 8 projects; the search field stays when only one project, or none, matches; a name of 40 characters without a space; a name with a direction-changing character sent by an old server is shown as a visible token.
- [ ] **Step 2: Run** `pnpm vitest run apps/web/src/features/projects/projects-page.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it, with the web's typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): the list of projects`.

### Task 6: A project's page

**Files:** create `apps/web/src/features/projects/project-page.tsx`, `project-lead.tsx`, `project-menu.tsx` and `project-page.test.tsx`; modify `features/files/empty-root.tsx`.

- **Header:** the name as the title (`titleFromData`), Upload, New folder, Refresh, the **Project details** toggle and ⋯. Under 36rem of header, Upload and New folder move into ⋯; the toggle stays.
- **⋯:** Edit details…, Copy folder path. On Everyone only Copy folder path. It copies `shared/brownie`.
- **Lead row,** 40px, under the header: "← Projects", the description in muted 13px on one line with the full text as its tooltip, and a ghost **6 agents** with the `Users` glyph. The description shortens first and goes below 20rem of row. Without one: a ghost **Add a description**, which opens Edit details.
- The breadcrumb starts with the project's name.
- **Empty:** heading "No files yet", then "Drop files here, or ask an agent in this project to add them. Agents find this folder at shared/brownie." On touch "Upload files" replaces "Drop files here". Everyone: "Drop files here to share them with every agent. Agents find this folder at shared/everyone." One outline **Upload files**. A folder with only `.brownie` is empty.
- **No such project:** `FileBrowser`'s `gone` with "Project not found." and **Back to projects**, through `ResourceNotFound`, as `routes/_app/kits.$name.tsx:35` does. PR 5 adds the words for a deleted one.

- [ ] **Step 1: Write the failing tests:** each point; the header at 35 and 37rem; both empty states; an unknown id; a rename by someone else changes the title, the breadcrumb and the tab without closing an open file or losing its draft.
- [ ] **Step 2: Run** `pnpm vitest run apps/web/src/features/projects/project-page.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it, with the web's typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): a project's page`.

### Task 7: When the files can't be shown

**Files:** create `apps/web/src/features/files/files-unavailable.tsx` and its test; modify `file-browser.tsx`, `changes.tsx`, `pending-rows.tsx`, `new-folder-row.tsx`, `use-file-draft.ts`, `components/save-bar.tsx` (only if its error can't wrap).

One component for both codes, as the spec's table and list in §6.1 say. In addition:
- It replaces the tree and the pane on any path of the project, unless the open file holds a draft: then the editor stays, and the save bar says what failed.
  - Above the file strip, one notice row shows the block's line at once, with the alert icon for "needs repair" only, and not crimson. So the person knows before they press Save.
  - The tree's folders show their "Couldn't load · Retry" meanwhile.
  - Once the draft is discarded or saved, the notice goes. If the files still can't be shown, the block takes over.
- When the block replaces a listing or a tree that held focus, focus goes to its heading (`tabIndex=-1`). Focus elsewhere stays where it is.
- "Retry" and the check once a minute run the same query. The check runs only while the page is visible, and once at once when it becomes visible again.
- **A refused change** shows what failed and then the server's message: "Couldn't save.", "Couldn't upload plan.md.", "Couldn't upload 3 files.", "Couldn't create the folder.", "Couldn't delete plan.md.", and for an Undo of a delete "Couldn't restore plan.md." Files dropped together and refused for this reason share one row with one **Dismiss**, its only control. Files refused for another reason, such as a taken name, keep their own rows.
- After such a refusal the page's query runs again, so the block appears.
- The path in the message is mono on the page and in the save bar, plain in a toast, and breaks anywhere.

- [ ] **Step 1: Write the failing tests:** both states on a project and on Everyone; the server's code decides, not the text; Retry that fails moves no focus and keeps its width; Retry that works moves focus to the first row and says "The files are back." once; the minute check with a hidden tab (`vi.useFakeTimers`); no Upload, New folder or ink edge on a drag; each refused change with its words; three files give one row, and a fourth with a taken name its own; a draft survives, with the notice above it before any save, and the block after Discard; focus in the listing and in the tree goes to the block's heading, and focus in the header stays; no tree and no "No files yet" in either state.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them, with `file-browser.test.tsx` and the web's typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): the page says when a project's files can't be shown`.

### Task 8: New project

**Files:** create `apps/web/src/features/projects/new-project-sheet.tsx`, `project-fields.tsx` (name, folder line and description, also for Task 9), `agents-picker.tsx` (also for Task 10) and their tests; modify `projects-page.tsx` (its New project buttons), `features/sheets/sheet-store.ts` (`{ kind: "new-project" }`), `sheet-bodies.ts`, `features/palette/rank.ts`, `components/ui/toaster.tsx`.

**Produces:**

```ts
export function ProjectFields(p: { value: { name: string; description: string }; onChange(v): void; errors: { name?: ReactNode; description?: string }; folder?: string /* fixed: Edit details */ }): ReactNode;
export function AgentsPicker(p: { picked: readonly string[]; adding?: ReadonlySet<string>; failed?: ReadonlyMap<string, string> /* by ref: the server's words */; onPick(ref: string): void; label: string; trigger: ReactElement }): ReactNode; // on PickAddMany
// toaster: durationMs may be Infinity; such a toast has a Close button
```

Design section 3, with these changes:
- **The folder line** shows the server's preview (`GET /api/projects/folder?name=`), 250 ms after the last key. While it's on its way the last answer stays, muted at once, without a fade. The line is the Name field's description (`aria-describedby`), never a live region. An older answer never replaces a newer one. If the preview fails, the line is "Folder shared/… · set when you create it, never changes."
- **Errors** show when a field is left and on submit, never while typing, in the server's words. "There's already an archived project called Brownie." gets its **Open it** link in PR 5.
- **Agents:** `AgentsPicker` with live persistent agents, without Chiefs of Staff. The picked ones are removable chips. An agent on a Host runner has `FullAccessBadge` in the picker.
- **The Host line,** once a picked agent is on Host: "@dev runs on a Host runner: other agents on that machine can open this project's files too." Several: "Some of these agents run on a Host runner: other agents on those machines can open this project's files too."
- **The draft** survives closing the sheet, as New task's does.
- **After:** the project's page, without a toast. With `notAdded`: the toast that stays, "Brownie was created, but @dev and @penny couldn't be added. Add them in Project details." (`shortList`), whose "Project details" link opens the panel. A result that arrives after the sheet was closed is a toast, as in New task.

- [ ] **Step 1: Write the failing tests:** each error in its place; the preview's order, failure and clash ("brownie-2"); the Host lines for one and several; create with and without `notAdded`; a failed create keeps everything typed; double submit makes one project; the palette and the list's **New project** buttons open it; the folder line describes the Name field and isn't a live region.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them, with the toaster's and sheet host's tests and the web's typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): New project`.

### Task 9: The details panel: where it sits, and About

**Files:** create `apps/web/src/features/projects/use-project-panel.ts`, `project-details.tsx`, `project-about.tsx` and their tests; modify `use-drill.ts` (its measuring becomes a function both use), `shortcuts-sheet.tsx`.

**Produces:**

```ts
type PanelMode = "column" | "overlay" | "drawer";
export function useProjectPanel(area: RefObject<HTMLElement | null>): { open: boolean; mode: PanelMode; toggle(from: HTMLElement | null): void; openAt(section: "about" | "agents", from: HTMLElement | null): void; close(): void };
```

- **Column or overlay:** the spec's rules in §6.1. `area` holds the files and the panel, and is measured as `useDrill` measures: a column while its content width less 20rem is at least 46rem. Below `md` a drawer, 90% high.
- Closed by default. Only the column remembers that it was open. An overlay stays one until it closes.
- `]` toggles it, and Esc closes the overlay and the drawer. The sheet of shortcuts gains "Project details" and "Go to Projects".
- **About:** the description ("No description."), a ghost **Edit details**, "Folder" with `shared/brownie` in mono and "Copy path", and "Created by Or · 10 Dec". When the name and the folder don't match any more: "The folder keeps its first name, so paths agents wrote down still work."
- **Edit details** is `ProjectFields` in place, with Save and Cancel. With the focus inside the panel the first Esc only cancels the form, and focus goes to **Edit details**; a second one closes an overlay or a drawer. With the focus in the files, Esc closes an overlay and keeps the typed text. In the drawer, Save and Cancel stay above the phone's keyboard. Saving closes it, without a toast. A failure stays above the buttons, with what was typed.

- [ ] **Step 1: Write the failing tests:** the four widths of the spec, with the sidebar open and collapsed and a 20px root size; opening the panel never changes the mode; an overlay stays one when the window grows; focus on open and close, from the toggle and from "6 agents"; `aria-expanded` and `aria-controls`; About's points; a rename to other letter case; the name's errors; Esc once and twice with the form open, in each mode; a rename by someone else while the form is open keeps what was typed.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them, with `file-browser.test.tsx` and the web's typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): Project details, and editing a project`.

### Task 10: The details panel: agents

**Files:** create `apps/web/src/features/projects/project-agents.tsx` and its test; modify `features/config/pick-add.tsx` (options that are being added).

- **"Agents · 6"** with a ghost **Add** in the label row: `AgentsPicker`, whose popover stays open. A picked option shows "Adding…" with a spinner until the server answers, then "Added". The label row stays visible while the rows scroll.
- **A failed add** shows the server's message on the option, a crimson line under the name; picking it again retries. If the popover has closed, the message is a crimson line with the alert icon under the "Agents · 6" row, until the next add. If the panel is gone too, it's a toast that stays. The polite region outside the popover, which says "Added", says it as well.
- **Order under Add:** the repair line while `blocked` ("The folder shared/brownie needs repair on the drive. Until then, these agents may not have access."), the Host line while `hostAccess`, then the rows. Both lines have the warning icon and ink text.
- **A row:** the avatar with its badge, the name, then the handle and " · with 2 sessions and 1 spawned agent" when it has live ones, and `FullAccessBadge` on Host. A ✕ named "Remove @dev from Brownie", with the tooltip "Stops its access now. What it wrote stays." For an agent on a Host runner the tooltip is "Tells it not to open these files any more. What it wrote stays.", because its access can't be stopped there.
- **Removing:** the ✕ becomes a spinner, and the row stays. After 10 s the time shows (`Elapsed`). Then the row leaves, with "Removed @dev from Brownie · Undo". Focus goes to the next ✕, else the previous, else Add.
- **A failure** is the server's message, in the row, crimson with the alert icon, wrapping. When the row or the panel is gone by then, it's a toast that stays, on any page of the app; so is the success with its Undo. A failed Undo says "Couldn't add @dev. Try again."
- **`/projects/<id>?details=agents`** opens the panel on Agents, once, and then leaves the address. The ghost link of an "Added …" or "Removed …" row in a chat (Task 4) goes there. Tests: it opens in each mode with focus on the "Agents" heading; Back doesn't open it again; a project that no longer exists has no such link.
- Adding and removing different agents can overlap. The control of one agent is held while its own change runs.
- **None:** "No agents yet. Only people and Chiefs of Staff can open the files."
- **How access works,** closed, three lines: "People and Chiefs of Staff can open and edit every project." · "An assigned agent's spawned agents and sessions have the same access as it does, and follow it." · "An agent's manager can't open the files, unless it is assigned too. It can still read its reports' sessions." (CPO, clarification 29)

- [ ] **Step 1: Write the failing tests:** each point; the row is there until the answer, and never comes back after leaving; success and failure after the panel closed and after leaving the page; an add that fails with the popover open, closed, and with the panel gone, and its retry; both error codes of a removal with their words; Undo; two removals at once; `projects_changed` during a removal; 320px wide with a 40-character handle.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them, with `pick-add.test.tsx`, the skills section's tests and the web's typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): adding and removing a project's agents`.

### Task 11: DESIGN.md, the docs, and the running app

**Files:** `DESIGN.md` (the Navigation, File browser, Empty root and Toasts parts, and a new "Projects" part); create `docs/designs/projects.md`; `apps/docs/src/content/docs/concepts/projects.md` and every page that names Team files.

- **DESIGN.md:** the design's section 12.1-12.4 and 12.9, with the rulings: no pixel value for the panel, no archive or History yet, the block for files that can't be shown, the read-only link, a toast that stays with its Close; in the Multi-pick Combobox, an option being added ("Adding…" with a spinner, then "Added") and a failure on the option.
- **`docs/designs/projects.md`:** the approved design with every ruling worked into its text and its copy table. No replaced string, no internal path, no agent names or handles, no note about who asked what.
- **The docs page** gains how people use projects in the app, and its paragraph on repair names the page's words.
- **A screenshot pass** for the design review, light and dark, at 1280 and 390px. The panel also at 1440 (column) and 1024 (overlay on a narrower page). Files go to /tmp and onto the PR.
  - **The list:** loading, failed, none, 3 and 8 projects, a search that matches and one that doesn't.
  - **Pages:** Everyone; a project with files, empty, and without a description; the header under 36rem with ⋯ open; project not found. At 390px a 40-character name without spaces and an Arabic one; one page at 200% text.
  - **Files:** both states of files that can't be shown; a draft kept in that state; three refused uploads in one row; a read-only file and folder through an agent's link; a refused link with its target.
  - **New project:** errors, the Host line, a folder clash (`brownie-2`), and the toast that stays after "created, but @dev couldn't be added".
  - **The panel:** column, overlay and drawer; rows with the Host badge and the sessions note; How access works open; the repair and Host lines together; the picker with Adding… and Added; an add failure; a removal pending with its time, and a failed one; Edit details with a name error.

- [ ] **Step 1: Write them,** and build the docs. Expected: no broken link.
- [ ] **Step 2: Run the app** on your own ports with a real drive and check by hand: save, conflict, Undo after a delete, dropping files, a 20 MB upload, focus order with the keyboard alone, names in a screen reader's tree, touch areas of 40px at 390px, 200% text. Then move a project's folder away as the drive's admin, and watch the page say so and recover. Note what you checked in the PR.
- [ ] **Step 3: Take the screenshots.**
- [ ] **Step 4: Commit** `docs: the Projects pages`.

## The PR

Its body names what isn't there yet: archiving, deleting, earlier versions, and projects on an agent's pages. It links the screenshots and lists what was checked by hand.
