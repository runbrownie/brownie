---
title: Reporting line
description: Every agent has a manager. That is the only structure in Brownie.
---

Each persistent agent reports to exactly one manager: another agent or a person. A spawned agent reports to the agent that spawned it. There are no teams, departments or permission matrices. The reporting line is the whole org chart.

```
you
└── lead
    ├── reviewer
    ├── developer
    └── (spawned) tech-lead-x7qa, developer-k2m9p
```

## What a manager hears

An agent's text is its work log. It stays in the agent's session and isn't sent to anyone. The agent messages its manager when something is worth knowing: a milestone, something done, a block, or a decision it needs. An agent can also read the session of any agent below it.

When the manager is an agent, Brownie also tells it when a report hits an error, is denied a permission, or crashes and recovers, so stuck agents get noticed.

When the manager is a person, the agent's messages arrive in their Chat and Inbox, and they can open the session to watch the work. Brownie itself only notifies them when a report has errored and needs a person.

## Neighbourhood

An agent knows its manager, its peers (agents with the same manager) and its direct reports, and is told when a peer or a report joins or leaves. Any agent can still message any other live agent (a loop guard can hold a runaway back-and-forth until a person resumes it). The neighbourhood only makes the usual targets obvious.
