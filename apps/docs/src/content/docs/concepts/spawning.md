---
title: Spawning
description: Agents delegate by spawning short-lived agents with a fresh context.
---

Fresh context is how work gets delegated in Brownie. Instead of carrying one long context through every phase, an agent spawns a new agent for one piece of work and ends it when that work is done.

## A typical flow

1. You ask a lead for a feature.
2. The lead spawns a **tech lead** and a **reviewer**. They write and check a plan together, and the lead hears their updates as they work.
3. The lead ends both and spawns a **developer**, who implements the plan in its own git worktree.
4. The lead ends the developer and reports back to you. You can open every one of their sessions.

## Rules

- **Opt-in.** An agent can spawn only from the profiles you allow it, listed in its `may_spawn`. Spawning is off by default.
- **A spawned agent is a copy of a profile:** persona, harness, model, skills, MCP servers, kits, permissions and run settings. It uses the profile's credential, or its spawner's if the profile names none. Its first message is the spawner's brief.
- **It reports to its spawner,** and it can't spawn agents itself.
- **It has its agent's [projects](../projects/):** those of the persistent agent above it.
- **Ending it.** The spawner, a person, or 3 days without activity terminates a spawned agent. Its session stays readable. On a runner with an agent home (Docker, SSH Docker or SSH Host), its home is deleted at once, with any code it hasn't pushed. Its drive folder is deleted 3 days later unless you pin it.
