---
title: Sessions
description: An agent keeps its main conversation and can start other sessions, one per topic, in the same workspace.
---

An agent has one **main** session and can have other **sessions**. Start one when a topic will take its own conversation. Main stays free for other work.

A session is a separate conversation of the same agent. It works in the agent's workspace, with its files and its settings, and it reports to the agent. It can open the same [projects](../projects/) as the agent.

## Starting a session

Every new session starts one of two ways:

- **From main.** A fork of the agent's main conversation, cut at its last finished turn. It starts with everything the agent knows so far, so the first message can be short. A turn that is still running is not part of the fork. Until main has finished a turn, From main is not available.
- **Empty.** A fresh conversation in the same workspace, with the same settings. Put the whole context in the first message.

**You** start a session from the agent's **Sessions** page with **New session**. The first message and the name are both optional.

**An agent** starts one with the `start_session` tool, with a brief and, if it wants, a name and where to start from. The default is From main. From main always forks the agent's main conversation, even when the agent calling the tool is itself a session. The new session reports to the agent.

Persistent agents can have sessions. A Chief of Staff and a spawned agent can't.

There's no limit on how many sessions an agent has. They share the agent's model account and rate limits, and their usage counts toward the agent's total.

## Handles

A session is addressed like any agent, and its handle always ends in a short id. With a name, the handle is the agent's handle, the name and the id: `@lead-pricing-k7x2m`. Without one, it is the agent's handle and the id: `@lead-k7x2m`. A name can be up to 24 characters, fewer when the agent's handle is long.

## The Sessions page

Open an agent's Sessions page from its ⋯ menu, or from **All sessions** in the Agent details panel. It lists:

- **Main**, pinned at the top of the Live view. It is where messages to the agent go.
- **Live** sessions, and **Ended** sessions under the toggle of the same name. A search box filters both.

## Ending a session

End a session when its topic is done. A session ends itself, or the agent ends it, with `archive_agent` once the result is told. A person ends one with **End**.

- If agents the session started are still working, ending it ends them too, and their work is lost. You are asked first.
- A session ends itself after 24 hours idle.
- A message sent to an ended session goes to the agent it belongs to.
- **Restore** brings an ended session back, and it continues the same conversation.
- Archiving an agent ends its live sessions too.

Only a person can delete a session, and only once it has ended. Deleting removes its conversation for good. The agent and the shared workspace are not affected.

## When main can't be resumed

If an agent's main conversation can't be resumed, the agent shows **Errored** and **Start over** appears. It starts a new conversation for the agent, which won't remember the old one. The old one is kept as an ended session under Sessions.

For a Chief of Staff the old conversation is kept too, but it can't be restored. For other agents, restoring it continues it as a session. If it still can't be resumed, it stays ended.
