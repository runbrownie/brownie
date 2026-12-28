# Projects PR 4: projects on an agent — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** People choose an agent's projects in Configure and in New agent, and see them in Agent details.

**Architecture:** `ProjectService` gets one operation that changes all of an agent's projects as a single queue job, all or none. Configure's save runs it after every check and before it writes a file. New agent creates the agent first, then adds its projects one by one. On the web one Projects field serves both forms. It reads what is assigned from the projects list, and keeps only what the person added and removed.

**Tech Stack:** Fastify, zod 4, drizzle, React 19, TanStack Router and Query, vitest, Testing Library.

**Spec:** `docs/superpowers/specs/2026-12-26-projects-design.md` §6.2, with §2 and §5. **Design:** the approved UI design, section 5, in `docs/designs/projects.md` once PR 3's Task 11 is in; where it and §6.2 differ, §6.2 wins. **Index:** `docs/superpowers/plans/2026-12-26-projects.md`.

## Global Constraints

The index's Global Constraints apply in full. Branch `feat/projects-4-on-an-agent`, based on `feat/projects-3-pages`. The project lead merges PR 3's later commits in before Task 4 starts, because Task 4 builds on PR 3's Tasks 10 and 11.
- **Not here:** archive, restore, delete, and Projects in a profile. A profile says nothing about projects.
- **A change of projects is sent as what was added and removed,** never as the whole list. So it never undoes what somebody else changed meanwhile, and never touches a project the page didn't show.
- **Nothing on screen is optimistic about access.** What is saved comes from the server's answer.
- **The app never shows less access than an agent has.**
- **Nothing waits for the lists' queue inside a database transaction,** and nothing in the queue may take an agent's config lock. The save holds that lock while it waits for the queue, so the other way round would lock both up.
- Project names are untrusted text: `visibleControls` on the web, `inline` in a tool's answer.
- Everything works at 390px, at 200% text, in dark mode and by keyboard alone.
- Copy is quoted from the spec, word for word.

## Review Focus

1. **Somebody adds the agent to a project while its Configure page is open, and the person there then saves another change.** The new project stays. Tasks 1 and 4.
2. **The save removes one project and adds another, and the second fails.** Both are as before, on the drive too, and nothing else of the save is stored. Tasks 1 and 2.
3. **The agent is archived while the save waits for the drive.** Its files and identity aren't written. Task 2.
4. **The drive doesn't answer while a new agent's five projects are added.** The answer comes after one failed project, not five. Task 3.
5. **The sheet is closed before the new agent's answer arrives, and some projects failed.** The toast still says which. Task 6.

---

### Task 1: Changing an agent's projects in one step

**Files:** modify `apps/server/src/projects/project-service.ts`, `project-errors.ts`, `project-service.db.test.ts`, `apps/server/src/drive/projects.int.test.ts` and `apps/server/src/agents/start.test.ts`.

**Consumes:** `AclSync.exclusive`, `ProjectLists.write`, `ProjectNotes`, the private `#live`, `#assignable`, `#read`, `#told`, `#changed` and `#acted`.

**Produces:**

```ts
export type ProjectChange = { add: string[]; remove: string[] };       // project ids
// ProjectService. All of it or none. The projects that changed, as they are now; `undefined` when that read failed.
changeForAgent(by: Actor, agentId: string, change: ProjectChange): Promise<Project[] | undefined>;

// project-errors.ts: what Configure's save says when this fails.
export function saveFailed(folder: string, err: unknown): unknown;
```

| Failed with | Status, code | Message |
|---|---|---|
| `FolderBlockedError` | 409 `project_blocked` | `Couldn't save. ${needsRepair(folder)}` |
| any other drive error | 503 `project_drive_failed` | Couldn't save. Try again. |
| an id of no live project, in either list | 404 `project_not_found` | Project not found. |
| an agent that can't be assigned, when something is added | as `addAgents` | as `addAgents` |

One `exclusive` job:
1. Read every project with `#live`, and the agent with `#assignable` if anything is added. Drop what is already so: an add that is assigned, a removal that isn't. If nothing is left, the job ends without a write.
2. For each project to add that is `blocked`, write its list as it is, as `#add` does. It throws while the folder is still blocked.
3. For each project to remove, `lists.write(id, { without: [agentId] })`.
4. Save all of it in one short transaction: delete the removed rows, keeping what they held, and insert the added ones.
5. For each project to add, `lists.write(id)`.
6. If step 5 fails, one transaction takes the added rows out and puts the removed ones back with their old `added_by` and time. Then throw: `exclusive` writes every list it touched from the database. If that transaction fails too, log its error and the drive's, and throw.

Once step 4 has committed, `#changed` is called with all the ids after the job, also when the change then fails, before the error is thrown. A failed removal list or transaction calls nothing. After a success, and only for what changed: one `#changed` with all the ids, a `removed` note for each project taken away, then an `added` note for each new one, then a Chief of Staff's actions. `#changed` takes a list of ids from now on.

**Two rulings:**
- **Removing an agent that has access another way is a success.** A Chief of Staff and a spawned agent have no assignment of their own, so there is nothing to remove, and `removeAgent` and `changeForAgent` answer as if there had been. This is what the code does today; it gets a test.
- **A spawned agent starts with its agent's projects.** `start.test.ts` has this for a session, not for a spawned agent.

- [ ] **Step 1: Write the failing tests,** with the fake drive:
  - add two and remove one: the three lists, the rows, one `changed` with three ids, one note for each project, the removal's first;
  - the order on the drive: the removed project's list is written before any row changes, the added one's after;
  - the first removal's list fails; the second add's list fails; the transaction fails: each time the rows are as before with their `added_by` and time, every list matches them, and there is no note and no action; a failed add's list gives one `changed` with all the ids, with the rows already back, and the other two give none;
  - the undo fails too: `changed` is called, and the lists match the rows as they are;
  - an add of a blocked project is refused before any row changes, and an add whose folder has been repaired since goes through; a removal from a blocked project is refused, and the message has no "may still have access";
  - an add that is there already and a removal that isn't there: nothing is written, no note, and the answer has no projects;
  - an unknown id, an id that isn't a uuid and an archived project's, in each list: 404, and nothing changes;
  - a project that somebody else adds the agent to between the page's read and this call stays;
  - a Chief of Staff and a spawned agent: removing succeeds through `removeAgent`, `changeForAgent` and `remove_from_project`, and their access is unchanged; adding is still `project_agent_kind`;
  - `start.test.ts`: "a spawned agent reads about its agent's projects", spawned by the agent and by its session. Its "Shared files" part has `the project Brownie` and equals its agent's, but for the paths. A persistent agent that reports to the same agent reads of no project.
  - `projects.int.test.ts`, on the real drive: one call takes an agent from project A to project B. Its token gets 404 in A and can write in B, and so does its spawned agent's.
- [ ] **Step 2: Run** `pnpm vitest run apps/server/src/projects/project-service.db.test.ts apps/server/src/agents/start.test.ts`. Expected: the tests of `changeForAgent` FAIL; those of the two rulings may pass at once. For each of these, break the code it guards once, and see it fail.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them, the real-drive test on your own ports, and the server's typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): change an agent's projects in one step`.

### Task 2: Configure saves projects first

**Files:** modify `packages/shared/src/agents.ts` and its test, `apps/server/src/agents/config-service.ts`, `config-service.configure.db.test.ts`, `apps/server/src/app.ts` (the new dependency) and `apps/server/src/routes/agents.config.test.ts`.

**Consumes:** `changeForAgent` (Task 1).

**Produces:**

```ts
// configureAgentBodySchema gains:
projects: z.strictObject({ add: z.array(z.string()).max(100), remove: z.array(z.string()).max(100) }).optional()
// An id in both lists is refused (400). A body counts as a change when one of the lists has an id.

export const REST_NOT_SAVED = "Couldn't save everything. The projects were saved; the rest wasn't.";
// configureAgentResponseSchema:
saved: { projects: boolean, identity: boolean, files: boolean }
projects?: Project[]                   // those that changed, as they are now
failed?: "identity" | "rest"
message?: IDENTITY_NOT_SAVED | REST_NOT_SAVED
```

- `ConfigService` takes `projects: Pick<ProjectService, "changeForAgent">`. In `configureAt`, under the lock: every check as today (the version, `planUpdate`, `checkFiles`), then `changeForAgent`, then the files, then identity.
- Its failure is the save's: it throws, and nothing was stored.
- **Once projects are saved the answer is always 200.** The wait can be long, so the agent is read again after it, with `assertConfigurable`. A failure there, or of the files, or of identity when no files were part of the save, is `failed: "rest"` with `REST_NOT_SAVED`, and is logged. When the files saved and identity failed, it stays `failed: "identity"` with `IDENTITY_NOT_SAVED`, because "the rest wasn't" would be untrue.
- `saved.projects` is true when projects were part of the save and it got past them.
- Projects restart nothing: `restart` is as if they weren't in the body.
- `configureIdentity` (the `update_agent` tool) never sends projects. A Chief of Staff uses `add_to_project` and `remove_from_project`.

- [ ] **Step 1: Write the failing tests:**
  - a body with projects alone; with both lists empty and nothing else (400); with one id in both (400); 101 ids (400);
  - projects, files and identity in one save: all three stored, and the drive's lists are written before the first file (record the order of the calls);
  - a stale identity version, a taken handle, an invalid `agent.yaml` and an old file hash: each refuses the save, and `changeForAgent` is never called;
  - `changeForAgent` throws `project_blocked`: 409 with the message above; files and identity are untouched;
  - the files' write fails after the projects: 200, `failed: "rest"`, `saved` is `{ projects: true, identity: false, files: false }`; the same for identity without files; identity after files is `failed: "identity"` with `saved.projects` true;
  - the agent is archived while `changeForAgent` waits: `failed: "rest"`, and its files and row are untouched;
  - projects alone: no restart is requested, `restart.self` is false;
  - an archived, a spawned and a session's agent: refused as today, before the projects;
  - an existing save without `projects` answers as before, with `saved.projects` false.
- [ ] **Step 2: Run** `pnpm vitest run packages/shared/src/agents.test.ts apps/server/src/agents/config-service.configure.db.test.ts apps/server/src/routes/agents.config.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** them with the other `config-service.*` tests, and both packages' typecheck. Expected: PASS. The web's own fixtures of this response get `projects: false`.
- [ ] **Step 5: Commit** `feat(server): Configure saves an agent's projects first`.

### Task 3: A new agent with projects

**Files:** modify `packages/shared/src/agents.ts`, `packages/shared/src/org-tools.ts` and their tests, `apps/server/src/projects/project-service.ts` and its test, `apps/server/src/routes/agents.ts` and `agents.test.ts`, `apps/server/src/mcp/tools/org-tools.ts` and its test.

**Produces:**

```ts
// createAgentBodySchema gains:
projects: z.array(z.string()).max(100).optional()                       // project ids
// POST /api/agents answers this from now on:
export const createdAgentSchema = agentResponseSchema.extend({
  notAdded: z.array(z.object({ id: z.string(), name: z.string() })),    // projects it couldn't be added to
});
// createAgentToolSchema gains `projects`: names, as add_to_project takes one.

// ProjectService
/** Refuses the first id of no live project. */
named(ids: string[]): Promise<{ id: string; name: string }[]>;
/** Adds an agent that was just created to each. Never throws: the answer is those it couldn't be added to. */
addNewAgent(by: Actor, agentId: string, to: { id: string; name: string }[]): Promise<{ id: string; name: string }[]>;
/** `addNewAgent` after reading the new agent's row; a row that can't be read leaves every project not added. */
addCreatedAgent(by: Actor, read: () => Promise<{ id: string } | undefined>, to: { id: string; name: string }[]): Promise<{ id: string; name: string }[]>;
```

- The route reads the projects with `named` before it creates the agent, so an unknown id refuses the request and makes nothing. `AgentService.create` never sees them.
- `addNewAgent` runs `addAgents` for each, in order. After a `project_drive_failed` it stops, and the rest count as not added: each try could wait for the drive's whole limit. After any other failure it goes on. Every failure is logged.
- **The tool:** `create_agent` with `projects` resolves every name first. A Chief of Staff whose owner is disabled may create agents, but not assign them (`add_to_project` is held back from it too), so with a project named the tool refuses before it creates: "create_agent with projects isn't available to this agent." Without projects it works as today.
- The tool's result gains `projects`, the names it was added to, when any were asked for. For the others a warning: "@dev was created, but couldn't be added to Brownie and mindmount. Add it with add_to_project." The names go through `inline` and `shortList`.

- [ ] **Step 1: Write the failing tests:**
  - an agent with two projects: both lists on the drive have it, `notAdded` is empty, and its first start reads of both;
  - an unknown id, in the route and in the tool: 404, no agent, no folder on the drive, and the handle is still free;
  - one of three is blocked: the agent exists, the other two have it, `notAdded` names the blocked one;
  - the drive stops answering at the first of five: one try, and `notAdded` has all five in order;
  - the same id twice is one add;
  - the tool with an enabled and a disabled owner, with and without projects; its warning with one, two and five failed projects; a project name with a mention in it;
  - a body without `projects`: `notAdded` is empty.
- [ ] **Step 2: Run** the changed test files. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** The web's `createAgent` takes the new answer; its form doesn't send projects yet.
- [ ] **Step 4: Run** them, with the typecheck of shared, server and web. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): a new agent can start in projects`.

### Task 4: The Projects field

**Files:** create `apps/web/src/features/projects/projects-field.tsx`, `projects-picker.tsx`, `picked-chips.tsx`, `agent-projects.ts` and tests; modify `features/projects/new-project-sheet.tsx` (its chips and its Host line come from the shared parts).

**Consumes:** `projectsOptions`, `PickAddMany`, `FieldShell`, `shortList`, `useAssignable`'s Host rule (`unsandboxed`), and the warning line that PR 3's Task 10 draws above the Agents list. If that line is still private to its file, move it to one of its own and use it in all three places.

**Produces:**

```ts
// agent-projects.ts: no React in the first three
export type ProjectEdit = { added: readonly string[]; removed: readonly string[] };
export const NO_PROJECT_EDIT: ProjectEdit;
/** The ids of the live projects the agent is assigned to, in the list's order. */
export function projectsOf(list: Projects, agentRef: string): string[];
/** What the field shows, and what a save sends. An id that is no live project is in neither. */
export function resolveEdit(list: Projects, saved: readonly string[], e: ProjectEdit):
  { value: string[]; change: { add: string[]; remove: string[] } };
/** The edit after the field went from `value` to `next`. */
export function editTo(e: ProjectEdit, value: readonly string[], next: readonly string[], saved: readonly string[]): ProjectEdit;

// projects-field.tsx
export function ProjectsField(p: {
  value: readonly string[]; onChange(next: string[]): void;
  /** Without it, the lines say "This agent". */ handle?: string;
  /** It runs, or will run, on a Host runner. */ host: boolean;
  error?: string; disabled?: boolean;
  /** Configure only: the picker's last row, New project…. */ onNewProject?(): void;
}): ReactNode;
```

- **Drawn only when a live project exists.** While the list loads, nothing is drawn. If it can't be loaded, the label with "Couldn't load the list." and Retry.
- **A group** labelled "Projects", with the muted "Optional" in New agent only. Chips below the label row: a 14px `Folder` glyph, the name, and a ✕ named "Remove Brownie". Removing one moves the focus to the next chip's ✕, else the previous one's, else **Add**: `PickedChips` does what New project's Agents field does today.
- **Add** is the ghost button in the label row, named "Add projects". Its popover stays open after a pick. An option is the name, with `shared/brownie` in mono and muted under it; the search finds both. Empty: "No projects to add." or "No project matches."
- **Notes,** in this order under the chips. Each has the warning icon and wraps; if one shows, the help line doesn't:
  1. for picked projects that are `blocked`: "The folder shared/brownie needs repair on the drive. Until then, @dev may not have access." Two: "The folders shared/brownie and shared/mindmount need repair on the drive. Until then, …" More: "The folders shared/brownie, shared/mindmount and 3 more need repair on the drive. Until then, …";
  2. with `host` and a project picked: "@dev runs on a Host runner: other agents on that machine can open these projects' files too."
- **Help:** "@dev can read and write these projects' folders and Everyone. People and Chiefs of Staff can open every project." Without a handle, "This agent can …".
- An `error` is the field's note, above the two lines, and takes the help's place as well.

- [ ] **Step 1: Write the failing tests:**
  - `resolveEdit`: add, remove, add then remove again (no change), a project that somebody else added meanwhile (shown, not sent), one that somebody else removed after I removed it (not sent), one that is gone from the list;
  - the field: no project, a failed list with Retry, none picked, three picked; a pick, the popover still open, a chip removed with the focus on each of the three targets;
  - every note's text for one, two, three and five blocked projects, with and without a handle, both notes together with their order, icons and `aria-describedby`; no note for a blocked project that isn't picked, and no Host note with none picked;
  - a 40-character name without spaces at 320px, a name with a bidi control character;
  - New project's tests pass unchanged.
- [ ] **Step 2: Run** `pnpm vitest run apps/web/src/features/projects`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it, with the web's typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): a field for an agent's projects`.

### Task 5: Projects in Configure

**Files:** modify in `apps/web/src/features/config/`: `use-config-draft.ts`, `identity-section.tsx`, `scope.tsx`, `config-page.tsx`, `outcome.ts`, `sections.ts`, `messages.ts`, `api.ts` and their tests; `features/sheets/sheet-store.ts`, `sheet-bodies.tsx` and `features/projects/new-project-sheet.tsx`; the config route's loader.

**Consumes:** Tasks 2 and 4.

**Produces:** on `AgentConfigDraft`, `projects: { value: string[]; changed: boolean; set(next: string[]): void }`, from `resolveEdit` over the `projectsOptions` cache; the child sheet `{ kind: "add-project" }`, which delivers the new project's id.

- **Where:** directly after Manager. The loader starts loading the projects list and doesn't wait for it, and a failure doesn't fail the page.
- **Read-only pages:** a spawned agent has the label "Projects" with "Same projects as @dev." Here `@dev` is the persistent agent above it and a link to it (`rootAgent`, Task 7; build it here if this comes first). An archived agent has no field, because it has no access. A Chief of Staff has one muted line under the label: "Chiefs of Staff can open every project." All of them only when a live project exists. A chip made by New project… gets the arrival tint.
- **Host:** `host` is true when the saved runner or the one in the draft is a Host runner.
- **The save** sends `change` with the rest, in the one request. The page is dirty, Identity gets its mark, the leave guard and ⌘S work, and Discard drops the edit. "Save as profile" doesn't mention unsaved projects, because a profile has none: its `setConfigDirty` leaves them out.
- **After it:** the answer's `projects` replace those in the `projectsOptions` cache in the same tick as the edit goes, so no old chip shows in between. Without them, the edit stays shown until the list has been fetched again. Projects are always refetched. What was picked while the save ran stays an edit.
- **`failed: "rest"`:** the bar shows `REST_NOT_SAVED`. The projects count as saved, and the rest is still an edit.
- **A refusal** with one of the codes of Task 1, or `agent_archived`, shows the server's message in the bar; for `project_not_found` and `agent_archived`, "Couldn't save. " goes before it, and the projects are refetched. Nothing leaves the draft.
- **The consequence:** "@dev gets a note about its projects." After a restart line it is a second sentence. With projects alone, the restart line isn't there. The same line follows "Saved.", with the handle the save left.
- **New project…** opens the New project sheet over the page. When it is created, the sheet closes, the project is picked in the field, and the focus goes to its chip. It doesn't open the project's page. Agents who couldn't be added are named in the toast, as today. A result that arrives after the sheet was closed is the toast as today, and picks nothing.

- [ ] **Step 1: Write the failing tests:**
  - the field's place, and each of the three read-only forms, with and without a live project;
  - the request's body for: projects alone, with a file, with a rename; an unchanged field sends no `projects`;
  - `projects_changed` while the page is dirty: the other person's project appears, and isn't sent;
  - success, `failed: "rest"`, `failed: "identity"`, `project_blocked`, `project_drive_failed`, `project_not_found`: the bar's text, what is still marked as changed, and what the next save sends;
  - a pick while the save runs is still an edit after it;
  - the consequence before and after, for: projects alone on a running and on a sleeping agent; with a file; with a colour alone; with a rename;
  - a draft that moves the agent to a Host runner, and one that moves it from Host to Docker, both show the Host note;
  - New project…: created and picked, closed without a result, a late result, and New project from the sidebar still opens the new project's page.
- [ ] **Step 2: Run** `pnpm vitest run apps/web/src/features/config apps/web/src/features/projects/new-project-sheet.test.tsx apps/web/src/features/sheets`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it, with `apps/web/src/test/agent-config-page.test.tsx` and the web's typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): an agent's projects in Configure`.

### Task 6: Projects in New agent

**Files:** modify in `apps/web/src/features/agents/`: `agent-form-state.ts`, `use-create-agent-state.ts`, `create-agent-form.tsx`, `new-agent-sheet.tsx`, `api.ts` and their tests.

**Consumes:** Tasks 3 and 4.

- `CreateAgentForm.Projects`, after `.Manager` and before `.More`. Nothing is preselected, a profile doesn't fill it, and there is no New project… row.
- `CreateDraft` gains `projects: string[]`. A draft kept from before has none. A picked project that is no longer live isn't shown or sent.
- `host` follows the runner the form shows; `handle` is the one it would create, or none.
- An error on `projects` lands on the field. `project_not_found` says "Project not found." there, and the list is refetched.
- **Some couldn't be added:** the sheet closes and the agent's chat opens as usual, with a toast that stays until it is closed: "@dev was created, but couldn't be added to Brownie and mindmount. Add them in Configure." With one project: "Add it in Configure." (CPO). Three or more: "Brownie, mindmount and 3 more". Its action **Configure** opens the agent's Configure at Identity.
- If the sheet was closed before the answer, this toast comes in place of "Created @dev". After a sign-out there is none.
- The projects are refetched after every create that asked for some.

- [ ] **Step 1: Write the failing tests:** each point; the body with none and with two projects; the Host note when the runner changes, before and after there is a handle; the toast with one, two and five failed projects and a name with a control character; its action; both late cases; a draft from before this field.
- [ ] **Step 2: Run** `pnpm vitest run apps/web/src/features/agents`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it, with the web's typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): projects in New agent`.

### Task 7: Projects in Agent details

**Files:** modify `apps/web/src/features/session/agent-details.tsx`; create `apps/web/src/features/session/agent-projects-section.tsx` and its test; add `rootAgent` to `features/projects/agent-projects.ts`.

**Produces:**

```ts
/** The persistent agent a session or a spawned agent belongs to, up through `reportsTo`. A persistent agent is its own.
 *  Undefined while an agent on the way isn't known. */
export function rootAgent(agents: ReadonlyMap<string, AgentSummary>, agent: AgentSummary): AgentSummary | undefined;
```

- **Projects,** directly after Org. Link rows, one line each (on touch 40px, with no gap between them): a 14px `Folder` glyph and the name, truncated at its end, with the full name in its title. A row opens the project's files. By name, 10 at most, then "and N more", a link to Configure's Identity, or plain text for someone who can't configure the agent.
- **A session or a spawned agent:** one row, "Same as @dev", the handle a link to that agent, when it has a project.
- **No section** for an agent without projects, a Chief of Staff and what belongs to it, an ended agent, and while the list loads or when it was never loaded. A later read that fails keeps the projects already read, because a missing section reads as no projects. Everyone isn't listed. Nothing about repair or Host.
- The list is read when the panel is open, and follows `projects_changed`.

- [ ] **Step 1: Write the failing tests:** each point; 10 and 11 projects; a spawned agent of a session; one whose parent isn't in the list; a removal elsewhere takes the row away; 320px with a 40-character name.
- [ ] **Step 2: Run** the new test file. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** it with the session feature's details tests and the web's typecheck. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): an agent's projects in its details`.

### Task 8: DESIGN.md, the docs, and the running app

**Files:** `DESIGN.md`, `docs/designs/projects.md`, `apps/docs/src/content/docs/concepts/projects.md`, `agents.md` and `chief-of-staff.md`.

- **DESIGN.md:** in Forms, Projects after the manager in the create order ("a chip field, drawn only when a project exists") and in Configure, saved with the page's save bar and without a restart. In Inputs, the one exception to one note per field: Projects can show its repair line and its Host line together, the repair line first, and the help gives way. In Agent details, the Projects section.
- **`docs/designs/projects.md`:** section 5 as built.
- **The docs:** where people choose an agent's projects; that Configure saves projects first, and what it means if the rest then fails; `projects` in the `POST /api/agents` and `PUT /api/agents/:ref/configure` requests; `projects` in `create_agent`. What Host doesn't protect stays as it is.
- **A screenshot pass,** light and dark, at 1280 and 390px: the field with none, one and eight projects; its picker; both notes together; the save bar before, after, and with `REST_NOT_SAVED`; the three read-only forms; New agent with the field and its Host note; the toast; Agent details with 11 projects and for a spawned agent. One page at 200% text.

- [ ] **Step 1: Write them,** and build the docs. Expected: no broken link.
- [ ] **Step 2: Run the app** on your own ports with a real drive, and check by hand: add and remove projects in one save, and see both lists on the drive; stop the drive and save, then see that nothing was stored; New project… from Configure; create an agent with a project whose folder needs repair; the whole field by keyboard; touch areas of 40px at 390px. Note what you checked in the PR.
- [ ] **Step 3: Take the screenshots.** They go to /tmp and onto the PR.
- [ ] **Step 4: Commit** `docs: an agent's projects`.

## The PR

Its body says what a save does when a part of it fails, links the screenshots, and lists what was checked by hand. Archiving and deleting a project aren't there yet.
