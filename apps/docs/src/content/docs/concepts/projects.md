---
title: Projects
description: A project gives a group of agents a shared folder on the drive, next to the folder every agent shares.
---

A **project** is a name, an optional description, a group of agents and a folder they share on the drive, `shared/<folder>/`. Next to the projects is `shared/everyone/`, for what the whole team needs: every agent and person can read and write it.

You create, change, archive and delete projects on the app's **Projects** page. A [Chief of Staff](../chief-of-staff/) has tools for this too, but it can only ask you to delete one. A signed-in person can also use the API.

## In the app

**Projects**, in the sidebar, lists `Everyone` first and then your projects from A to Z, each with when its files last changed, the first line of its description and how many agents it has. From 8 projects on, a search field finds one by name or description.

**New project** asks for a name, and optionally a description and agents. The line under the name shows the folder the project will get. If the project is created but an agent couldn't be added, a message that stays until you close it names the agent.

A project's page shows its files. You can open and edit them, upload (or drop) files, make folders and delete. A deletion can be undone from the message that follows it. **Everyone** has the same kind of page for `shared/everyone/`.

**Project details**, the button in the page's header or `]`, opens a panel:

- **About:** the description, **Edit details** to change the name or the description, and the folder's path to copy.
- **Agents:** **Add** adds agents. The ✕ on an agent removes it, and the message that follows has **Undo**. Both wait for the drive, so an agent shows as added or removed only once it is. **How access works** sums up who can open the files.

A person can open and edit the files of every project that isn't [archived](#archive-and-restore). On an agent's own Files page, a link into `Everyone` opens read-only, with a link to the same place on Everyone's page.

If a page says **Can't show the files right now**, Brownie can't reach the folder, or the folder [needs repair](#when-a-projects-folder-needs-repair). While it can't be reached, the page looks again about once a minute, and changes to the files are refused.

## Earlier versions and deleted files

In a project and in `Everyone`, a file's earlier versions and deleted files are kept for 30 days. Saves by the same person or agent within the same clock minute can become one version. Links aren't kept. People can see earlier versions and deleted files; agents can't.

### Earlier versions

Open a file and choose **History** in the bar above it. With unsaved changes, save or discard them first. Each version shows when it was saved and who saved it. Choose one to read it, or to download it if the app can't show it. **Restore this version** makes it the file's content again, and the message that follows has **Undo**.

A file moved into a project shows only the versions from after it was moved there.

### Deleted files

Choose **Deleted files…** in the ⋯ menu of a project's page or Everyone's. While the folder is empty, the button is also beside **Upload files**. The list shows what was deleted, when and by whom, and you can search it by name. In a busy folder it can end with **Showing files deleted since** and a date; **Look further back** goes on from there.

**Restore** puts a file back where it was. If something else has its name now, it comes back beside it, for example as `plan (restored).md`.

Deleted files shows the last deleted file of each name, also when a new file has that name now. A deleted file isn't listed while a link has its name, or if it has the same content as the file there now. What was deleted inside a `.git` folder that is still there isn't listed.

A deleted folder is one row. Restoring it brings each file back as it was before its own delete. A restored folder also has files that were deleted in it earlier. If it holds a git repository, git may then report an unfinished merge or an old lock file. A folder can't be restored while a file or a link has its name.

## Who can open one

| Who | A project's folder |
|---|---|
| An agent assigned to the project | Read and write |
| Its [sessions](../sessions/) and [spawned agents](../spawning/) | The same as their agent |
| A Chief of Staff | Read and write, every project that isn't archived |
| The manager of an assigned agent | None, unless it is assigned too |
| Any other agent | None |

While a project is [archived](#archive-and-restore), no agent can open its folder, Chiefs of Staff included. People can only read it.

Only persistent agents can be assigned, and a Chief of Staff isn't one of them, because it can already open every project. A persistent agent that a Chief of Staff creates is a normal agent and needs assigning. An archived agent stays assigned, and has no access once it has stopped.

Apart from an agent's managers, an agent that isn't assigned isn't told that the project exists. While an agent is being added, it can already see the project's name and description. If adding it then fails, it may have seen them.

An agent's managers can read its instructions and sessions. So they can see the names and descriptions of its projects, and anything from the files that shows up in a session. They can't open the project's folder unless they're assigned too.

### Host runners

This separation is for agents on a Docker runner.

Agents on a Host runner run as the same user, so they can open each other's files, including projects they aren't assigned to. To keep projects apart, use a Docker runner.

This includes a Chief of Staff on a Host runner, which can open every project.

When a project is [archived](#archive-and-restore), the note to an assigned agent on a Host runner tells it not to open the folder while it's archived.

On an SSH Docker runner with Docker inside turned on, we haven't verified this yet.

A project's details panel, the Projects field in Configure and New agent, the API and the Chief of Staff's tools say when an agent with access to a project runs on a Host runner.

## Archive and restore

Archive a project when its work is done. In the app, it's **Archive** in the project's ⋯ menu in the list, or **Archive project** in the ⋯ menu on its page. Neither archiving nor restoring asks you to confirm, and the message that follows has **Undo**. `Everyone` can't be archived.

Archiving stops access to the folder for every agent: the assigned agents, their sessions and spawned agents, and every Chief of Staff. Nothing is deleted. On Host runners, see [Host runners](#host-runners).

People can still open and download the files, and read their earlier versions and the list of deleted files, but can't restore either. Nobody can change the files, and the project's details and agents can't be changed either. The project moves to **Archived**, at the bottom of the list, and keeps its name and folder.

**Restore** (on the project's row, its page, or in the ⋯ menu) gives the same agents access again, and Chiefs of Staff too. Agents get a note when a project of theirs is archived or restored.

## Delete a project

Only an archived project can be deleted. Deleting removes its folder, its files and their earlier versions, and it can't be undone.

Choose **Delete project…** in the project's ⋯ menu, type its name exactly as shown and choose **Delete project**. The delete runs on the server, so you can close the dialog or the tab while it goes on. Meanwhile the project says **Deleting…**, and it can't be restored.

A Chief of Staff can't delete a project. It can only ask, with a reason. The request shows in your chat with it and in your Inbox, and says what approving deletes. To approve, type the project's name. You can also decline, with a note. A request you don't answer expires after 24 hours, and restoring the project withdraws it.

### What stays after a delete

- The drive's log keeps the files' names, sizes, times and who changed them. Only the drive's admin can read it.
- Large files leave the drive's storage about an hour later.
- If the drive's storage has backups, they keep what they had.

### If a delete stops halfway

A delete can stop before it finishes, for example when the server restarts. The project then stays under **Archived**, marked **Couldn't finish deleting**. It can't be restored, because some of its files may be gone. Choose **Delete again…** to finish. If it stops again, look in the server log.

If a project's first delete can't start, nothing changes and you can still restore it.

## Creating and changing projects

Agents have these tools:

| Tool | Who has it | What it does |
|---|---|---|
| `list_projects` | Every agent | Lists its own projects, with each one's folder. A Chief of Staff gets every live project, and the names of the archived ones with the day each was archived |
| `create_project` | A Chief of Staff | Creates a project |
| `update_project` | A Chief of Staff | Renames a project or changes its description |
| `add_to_project` | A Chief of Staff | Assigns agents to a project |
| `remove_from_project` | A Chief of Staff | Removes an agent from a project |
| `archive_project` | A Chief of Staff | Archives a project |
| `restore_project` | A Chief of Staff | Restores an archived project |
| `request_project_deletion` | A Chief of Staff | Asks its person to delete an archived project, with a reason |

For a signed-in person, the API has:

| Request | What it does |
|---|---|
| `GET /api/projects` | List the projects |
| `GET /api/projects/folder?name=` | Show which folder a name would get |
| `GET /api/projects/:id` | Read one project |
| `POST /api/projects` | Create a project: `name`, and optionally `description` and `agents` |
| `PATCH /api/projects/:id` | Change its `name` or `description` |
| `PUT /api/projects/:id/agents/:ref` | Add an agent |
| `DELETE /api/projects/:id/agents/:ref` | Remove an agent |
| `POST /api/projects/:id/archive` | Archive it |
| `POST /api/projects/:id/restore` | Restore it |
| `GET /api/projects/:id/versions/<path>` | List a file's earlier versions. With `?version=`, read one. Here and in the next three, `:id` can be `everyone` |
| `POST /api/projects/:id/versions/restore` | Restore a version: `path` and `version` |
| `GET /api/projects/:id/deleted` | List the deleted files. `?before=` takes an answer's `next` |
| `POST /api/projects/:id/deleted/restore` | Restore a deleted file or folder: a row's `kind`, `path` and `id` |
| `GET /api/projects/:id/file-count` | Count an archived project's files, exactly up to 1,000 |
| `POST /api/projects/:id/delete` | Start deleting an archived project: `name`, its name. It answers once the delete runs |

A new project's folder starts with a `README.md` holding its name and description. An agent that can't be assigned refuses the whole request. If adding the agents fails after the project is saved, the project stays and the answer names them.

Removing an agent stops its access. What it wrote in the folder stays.

## An agent's projects

Besides a project's own page, a person chooses an agent's projects in two places. Both show **Projects** only when there is a project.

- **New agent:** nothing is picked to begin with.
- The agent's **Configure**, under Identity: add and remove projects, or make one with **New project…** in the list. The change is saved with the page's **Save**. It doesn't restart the agent, which gets a note about its projects.

Only projects that aren't archived are offered and listed. An agent stays assigned to an archived one.

A Chief of Staff's Configure has no such field, because it can open every project. A spawned agent's says that it has the same projects as its persistent agent.

Agent details lists an agent's projects, 10 at most, then how many more. For a session or a spawned agent, it names the agent whose projects it has.

### When a save fails

Configure saves the projects first, as one step, then the files and the identity.

- **The projects can't be saved.** The change is undone, and nothing else is stored. The save bar says why, for example "Couldn't save. Try again." or "Couldn't save. The folder shared/brownie needs repair on the drive. The server log says what's wrong." If undoing fails too, the agent can stay on a project it was being added to, or off one it was being removed from.
- **The projects are saved and nothing after them is.** The save bar says "Couldn't save everything. The projects were saved; the rest wasn't." The other changes stay on the page, unsaved.
- **The files are saved and the identity isn't.** The save bar says "Configuration saved; identity not saved. Try again." The projects in that save are saved too.

New agent creates the agent first, then adds its projects. If some can't be added, the agent exists without them, and a message that stays until you close it names them: "`@dev` was created, but couldn't be added to Brownie. Add it in Configure." For more than one project, it ends "Add them in Configure."

### In the API and tools

- `POST /api/agents` takes `projects`, a list of project ids. An id that is no project creates nothing. The answer has `notAdded`: the `id` and `name` of each project the new agent couldn't be added to.
- `PUT /api/agents/:ref/configure` takes `projects: { add, remove }`, two lists of project ids. Send only what changes; one id can't be in both. In the answer, `saved.projects` says that the projects were saved, and `projects` has those that changed, when they could be read. `failed: "rest"` means that nothing after the projects was saved.
- A Chief of Staff's `create_agent` takes `projects`, a list of project names. A name that is no project creates nothing. The answer lists the projects the agent was added to, and warns about any it couldn't be added to.

## Names and folders

A name can be in any script, with 1 to 40 characters.

- It needs at least one letter or number.
- It can't contain `<` or `>`, control characters or invisible characters, except the joiners and variation selectors that Persian, Indic and emoji text need.
- Any run of white space becomes one ordinary space, and spaces at the ends are removed.
- Two projects can't have the same name, archived ones included. Letter case doesn't count.
- `Everyone` is taken.

A description can have up to 300 characters.

The folder is made from the name once: in lowercase, keeping letters, numbers and their marks, with `-` for everything else. Width and compatibility forms are folded first, so a full-width letter becomes an ordinary one. "Q3/Q4 launch" gets `shared/q3-q4-launch/`. If that folder is taken, it gets `-2`, and so on. Renaming a project doesn't change its folder.

## What agents are told

- **Instructions.** An agent's instructions have a "Shared files" section with the `shared/everyone/` folder and its projects: the folder's full path on its runner, the name and the description. It lists at most 25 projects, then points to `list_projects` for the rest. A description is marked as information, not instructions. The section is written when the agent starts.
- **Notes.** An agent gets a note when it is added to a project or removed from one, and when one of its projects is renamed, gets a new description, or is archived or restored. Its sessions and spawned agents get the note too. A note never wakes a sleeping agent: it reads it with its next message.

## When a project's folder needs repair

"The folder shared/brownie needs repair on the drive. The server log says what's wrong." means that Brownie can't give the project's folder the access it should have. Brownie tries to close the project to its agents until then. Adding or removing an agent fails, and so does any change to the files from the app. Archiving, restoring and deleting the project fail too, and nothing changes. The project's page shows **Can't show the files right now** with that line, Project details says "Until then, these agents may not have access.", and the Projects field of an agent on the project warns that the agent may not have access. If a removal or an archive says that access may still be there, Brownie couldn't confirm that the folder is closed.

The server log says what to fix. Once it is fixed, access comes back by itself. Archiving or terminating an agent still stops that agent's access in the meantime.

## When a person is disabled

While a person is disabled, their Chief of Staff loses its access to the drive, until the person is enabled again. That covers projects, `shared/everyone/` and their own folders. Persistent agents that the Chief of Staff created keep their access. On a Host runner, see [Host runners](#host-runners).
