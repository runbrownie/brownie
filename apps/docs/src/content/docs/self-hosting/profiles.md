---
title: Profiles
---

A profile's name is its permanent name; `display_name` is the editable label.

Its config documents are stored in Postgres, and its files on the drive, under `profiles/<name>/`:

```
profile.yaml      description (required, one line, 1-200 characters), display_name, runtime, image, permission_mode, model, effort, kits, skills, secrets (an `ENV: key` map of grants: agents use them with `bwn run`, they are not set in the environment), env, warm_window_minutes
AGENTS.md         the persona
settings.json     optional, Claude Code settings (permissions, hooks, ...; never env)
mcp.json          optional, MCP servers
skills/<name>/    optional, on the drive, skills only agents from this profile have (SKILL.md)
files/            optional, on the drive, copied into the agent's drive folder
avatar.svg        optional, on the drive, the avatar copied into each agent at create
```

A profile is a starting point: creating or spawning an agent copies it into the agent's own config and drive folder, and editing a profile later changes no existing agent. The required description is what a spawner reads when it picks a profile for `spawn_agent`. `may_spawn` is never part of a profile; it is set per agent. A profile may name an optional `credential` (of its own harness), which an agent spawned from it uses.

Settings apply as written: profiles and agent config are authored by Brownie's operators. Brownie owns `permissions.defaultMode`, keeps Claude's default `autoMode` rules (`$defaults`, so autoMode lists extend the defaults and can't replace them), and writes `claudeMdExcludes`.
