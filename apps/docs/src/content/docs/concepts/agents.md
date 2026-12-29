---
title: Agents
description: Persistent and spawned agents, their harness, runtime and status.
---

An agent is a named worker that runs on one harness: Claude Code, Codex or Antigravity. A person creates it, or another agent spawns it.

Every agent has:

- a **handle**, such as `@lead`, that people and agents use to address it. A person can rename a persistent agent at any time, and mentions already written show the new handle;
- a **manager**, another agent or a person (see [Reporting line](../reporting-line/));
- a **main session**, and optionally other [sessions](../sessions/), one per topic (see also [Sessions and messages](../sessions-and-messages/));
- a **harness**, fixed when the agent is created, and a **runtime** (`docker` or `local`), which a person, or a Chief of Staff acting for its owner, can change later (a plain agent never can);
- a **credential** for its harness, and a **working directory** on your machine.

Agents can also share folders on the drive: one for everyone, and one for each [project](../projects/) they're assigned to. A person chooses [an agent's projects](../projects/#an-agents-projects) in New agent or in its Configure.

## Persistent and spawned agents

| | Persistent | Spawned |
|---|---|---|
| Created by | A person, blank or from a [profile](../profiles/) | A persistent agent, from a profile ([Spawning](../spawning/)) |
| Manager | Chosen by the person | Always its spawner |
| Can spawn | Only if allowed | Never |
| Lifetime | Until it's archived | Until terminated, or after 3 days without activity |

## Status

An agent shows one of these states:

- **Working:** in a turn, spending tokens.
- **Waiting:** between turns, but a background task will wake it.
- **Idle:** its process is warm and nothing is running.
- **Hibernated:** no process is running. Its next message wakes it, in the same session.
- **Queued:** woken, and waiting for its container image to download.
- **Rate limited:** waiting for its credential's limit to reset.
- **Errored:** its process failed to start, or stopped and couldn't recover. Restart it, or send it a message to try again.
- **Terminated:** a spawned agent that was ended. Its session stays readable.

An idle agent stays warm for its warm window (70 minutes unless you change it), then hibernates. An agent never hibernates in the middle of a turn, or while a background task or its own scheduled loop is running.
