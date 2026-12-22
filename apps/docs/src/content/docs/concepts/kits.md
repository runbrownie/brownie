---
title: Kits
description: Shared, live bundles of MCP servers, skills and secrets.
---

A kit is a shared bundle of capabilities: MCP servers, skills, environment variables and secrets. A kit's secrets are granted to agents, not put in their environment: agents use them with `bwn run` (see [Secrets](../../self-hosting/secrets/)). It holds no persona, permissions or run settings.

- **Kits are live.** Agents carry kits by name, and editing a kit changes every agent that carries it. That differs from a [profile](../profiles/), which is copied once.
- **Layers.** An agent's effective tools are the built-in `default` kit, then its kits in order, then its own settings. The last layer wins for each key, and the Configure page shows where every value comes from.
- **Changes apply safely.** An agent restarts to pick up a kit change only when it is idle, never in the middle of a turn.

Use a kit for anything several agents share: a GitHub token, a set of MCP servers, a team's skills. See [Kits](../../self-hosting/kits/) in the self-hosting guide for the file layout.
