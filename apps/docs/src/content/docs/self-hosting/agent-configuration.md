---
title: Agent configuration
---

An agent's config is a set of documents stored in Postgres:

```
agent.yaml        the agent's settings
persona.md        the persona
settings.json     optional, Claude Code settings (Claude Code agents)
codex.toml        optional, Codex settings (Codex agents)
antigravity.json  optional, Antigravity deny rules (Antigravity agents)
mcp.json          optional, MCP servers
```

Its files are in its own folder on the drive, `agents/<ref>/`: its notes (`AGENTS.md`), the files it shares, its own `skills/<name>/` and its harness's config and session files.

Files it shares with other agents are under `shared/` on the drive: `shared/everyone/`, and one folder for each of its [projects](../../concepts/projects/). Projects aren't part of an agent's config documents.

- **Config is outside the agent.** The documents are never in the agent's files. The agent can't change its persona or config; humans change it in Configure, and Chiefs of Staff with the `write_agent_file` org tool.
- **No Brownie defaults for run settings.** An unset `model` or `effort` is the harness's own default, an unset `image` is `BROWNIE_DEFAULT_IMAGE`, and every persistent agent names its `credential` in `agent.yaml`. A Chief of Staff can change an existing agent's credential; the agent restarts when idle. Only the warm window and the loop guard are team settings (Settings → Team); an agent can override the warm window.
- **Runtime is chosen at creation, and changed later only by a person or a Chief of Staff.** `runtime` in `agent.yaml` is resolved when the agent is created (the pick, else the profile's, else docker). A person, or a Chief of Staff acting for its owner, can change it later; a plain agent never can.
- **Harness is fixed at creation.** The harness (Claude Code, Codex or Antigravity) is chosen when the agent or profile is created and can't change afterwards. `harness:` is a required key in `agent.yaml` and `profile.yaml`. Create needs the harness's CLI on the host (`claude` on PATH or `BROWNIE_CLAUDE_BIN`, `codex` on PATH or `BROWNIE_CODEX_BIN`, `agy` on PATH or `BROWNIE_AGY_BIN`), even when every agent runs in Docker.
- **One restart rule.** Any change to a live agent's effective config (its files, a kit it carries, a secret it uses, a team setting it follows) restarts it when it is idle, never mid-turn, on the same session, with a notice listing what changed. If a turn is cut off anyway (Restart now, a crash, shutdown), the next start resumes the session with a fixed notice: "You were restarted mid-turn; your last turn was cut off. Before repeating any action, check whether it already took effect, then continue."
