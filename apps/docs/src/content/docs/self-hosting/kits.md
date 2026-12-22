---
title: Kits
---

A kit is a shared, ordered bundle of capabilities: MCP servers, skills, env, secrets and projects (no persona, permissions or run settings). Unlike a profile, a kit is live: agents carry it by name in `kits:` in their `agent.yaml`, and editing the kit changes every agent that carries it. A kit is a folder under `${BROWNIE_HOME}/kits/<name>/`; the folder name is the kit's permanent name (to fix a typo, create a new kit, reassign, delete the old one) and `display_name` is the editable label.

```
kit.yaml          description, display_name, env, secrets (an `ENV: key` map of grants), projects
mcp.json          optional, MCP servers
skills/<name>/    optional, skills (SKILL.md)
```

- **The `default` kit** is built in, always first, and ships empty. It can't be deleted or removed from an agent; humans edit it.
- **One merge rule.** An agent's effective MCP servers, skills, env, secrets and projects are the `default` kit, then its kits in order, then the agent's own, and the last layer wins per key. Configure shows each value's source and marks a collision as information.
- **Secrets are granted, not set as variables.** A kit's `secrets` grant each agent a secret under a name; the agent doesn't see it in its environment and uses it with `bwn run -- <command>`. An MCP server in `mcp.json` can still reference one as a whole env value, `GH_TOKEN: "${GH_TOKEN}"`; a remote server can't carry a secret in its headers. See [Secrets](../secrets/).
- **Kit edits restart carriers.** Changing a kit, or the order of an agent's kits, restarts every agent that carries it when idle, with a notice listing what changed (the one restart rule below).
- **Spawning.** A kit's secrets are granted to every agent that carries it and, through a profile's `kits:`, to the agents spawned from that profile, even when the spawner lacks them. Only secrets cross: a kit's projects are not passed to spawned agents (they get their spawner's projects).
- **Who can change them.** A kit carried by an agent or profile on a Host runner is human-only to change; a Chief of Staff, acting for its owner, counts as human here. Other kits can be edited by humans and by Chiefs of Staff.
- **Where.** The Kits page (`g x`), the Kits section of an agent's or profile's Configure, `/api/kits` (`GET/POST`, `GET/DELETE /api/kits/:name`, `PUT /api/kits/:name/files` with `{ files: { <file>: { content, baseHash } } }`, which writes every file or none), and the Chief of Staff tools `list_kits`, `get_kit`, `create_kit`, `write_kit_file` and `delete_kit` (refused while a kit is carried; never `default`). The other org tools are `list_profiles`, `get_profile`, `create_profile`, `write_profile_file`, `delete_profile`, `get_agent`, `create_agent`, `update_agent`, `write_agent_file`, `list_org_resources`, `create_project`, `update_project`, `delete_project`, `get_team_settings`, `update_team_settings`, `delete_credential`, `add_skill_source`, `update_skill_source`, `remove_skill_source`, `rename_secret` and `delete_secret`.
