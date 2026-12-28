---
title: Projects
description: A project gives a group of agents a shared folder on the drive, next to the folder every agent shares.
---

A **project** is a name, an optional description, a group of agents and a folder they share on the drive, `shared/<folder>/`. Next to the projects is `shared/everyone/`, for what the whole team needs: every agent and person can read and write it.

You create and change projects on the app's **Projects** page. A [Chief of Staff](../chief-of-staff/) can do the same with its tools, and a signed-in person can use the API.

## In the app

**Projects**, in the sidebar, lists `Everyone` first and then your projects from A to Z, each with when its files last changed, the first line of its description and how many agents it has. From 8 projects on, a search field finds one by name or description.

**New project** asks for a name, and optionally a description and agents. The line under the name shows the folder the project will get. If the project is created but an agent couldn't be added, a message that stays until you close it names the agent.

A project's page shows its files. You can open and edit them, upload (or drop) files, make folders and delete. A deletion can be undone from the message that follows it. **Everyone** has the same kind of page for `shared/everyone/`.

**Project details**, the button in the page's header or `]`, opens a panel:

- **About:** the description, **Edit details** to change the name or the description, and the folder's path to copy.
- **Agents:** **Add** adds agents. The ✕ on an agent removes it, and the message that follows has **Undo**. Both wait for the drive, so an agent shows as added or removed only once it is. **How access works** sums up who can open the files.

A person can open and edit the files of every project. On an agent's own Files page, a link into `Everyone` opens read-only, with a link to the same place on Everyone's page.

If a page says **Can't show the files right now**, Brownie can't reach the folder, or the folder [needs repair](#when-a-projects-folder-needs-repair). While it can't be reached, the page looks again about once a minute, and changes to the files are refused.

The app has no way to archive or delete a project, or to see earlier versions of a file.

## Who can open one

| Who | A project's folder |
|---|---|
| An agent assigned to the project | Read and write |
| Its [sessions](../sessions/) and [spawned agents](../spawning/) | The same as their agent |
| A Chief of Staff | Read and write, every project |
| The manager of an assigned agent | None, unless it is assigned too |
| Any other agent | None |

Only persistent agents can be assigned, and a Chief of Staff isn't one of them, because it can already open every project. A persistent agent that a Chief of Staff creates is a normal agent and needs assigning. An archived agent stays assigned, and has no access once it has stopped.

Apart from an agent's managers, an agent that isn't assigned isn't told that the project exists. While an agent is being added, it can already see the project's name and description. If adding it then fails, it may have seen them.

An agent's managers can read its instructions and sessions. So they can see the names and descriptions of its projects, and anything from the files that shows up in a session. They can't open the project's folder unless they're assigned too.

### Host runners

This separation is for agents on a Docker runner.

Agents on a Host runner run as the same user, so they can open each other's files, including projects they aren't assigned to. To keep projects apart, use a Docker runner.

This includes a Chief of Staff on a Host runner, which can open every project.

On an SSH Docker runner with Docker inside turned on, we haven't verified this yet.

A project's details panel, the Projects field in Configure and New agent, the API and the Chief of Staff's tools say when an agent with access to a project runs on a Host runner.

## Creating and changing projects

A Chief of Staff has `create_project`, `update_project`, `add_to_project` and `remove_from_project`. Every agent has `list_projects`, which lists its own projects with each one's folder; a Chief of Staff gets every project.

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

A new project's folder starts with a `README.md` holding its name and description. An agent that can't be assigned refuses the whole request. If adding the agents fails after the project is saved, the project stays and the answer names them.

Removing an agent stops its access. What it wrote in the folder stays.

## An agent's projects

Besides a project's own page, a person chooses an agent's projects in two places. Both show **Projects** only when there is a project.

- **New agent:** nothing is picked to begin with.
- The agent's **Configure**, under Identity: add and remove projects, or make one with **New project…** in the list. The change is saved with the page's **Save**. It doesn't restart the agent, which gets a note about its projects.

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
- Two projects can't have the same name. Letter case doesn't count.
- `Everyone` is taken.

A description can have up to 300 characters.

The folder is made from the name once: in lowercase, keeping letters, numbers and their marks, with `-` for everything else. Width and compatibility forms are folded first, so a full-width letter becomes an ordinary one. "Q3/Q4 launch" gets `shared/q3-q4-launch/`. If that folder is taken, it gets `-2`, and so on. Renaming a project doesn't change its folder.

## What agents are told

- **Instructions.** An agent's instructions have a "Shared files" section with the `shared/everyone/` folder and its projects: the folder's full path on its runner, the name and the description. It lists at most 25 projects, then points to `list_projects` for the rest. A description is marked as information, not instructions. The section is written when the agent starts.
- **Notes.** An agent gets a note when it is added to a project or removed from one, and when one of its projects is renamed or gets a new description. Its sessions and spawned agents get the note too. A note never wakes a sleeping agent: it reads it with its next message.

## When a project's folder needs repair

"The folder shared/brownie needs repair on the drive. The server log says what's wrong." means that Brownie can't give the project's folder the access it should have. Brownie tries to close the project to its agents until then. Adding or removing an agent fails, and so does any change to the files from the app. The project's page shows **Can't show the files right now** with that line, Project details says "Until then, these agents may not have access.", and the Projects field of an agent on the project warns that the agent may not have access. If a removal says the agent may still have access, Brownie couldn't confirm that the folder is closed.

The server log says what to fix. Once it is fixed, access comes back by itself. Archiving or terminating an agent still stops its access in the meantime.

## When a person is disabled

While a person is disabled, their Chief of Staff loses its access to the drive, until the person is enabled again. That covers projects, `shared/everyone/` and their own folders. Persistent agents that the Chief of Staff created keep their access. On a Host runner, see [Host runners](#host-runners).
