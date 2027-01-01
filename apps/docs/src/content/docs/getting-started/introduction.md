---
title: Introduction
description: What Brownie is, how it works, and when it fits.
---

Brownie is a self-hosted web app that runs a team of AI agents. Each agent is a real Claude Code or Codex session, and with the right tools it can take on almost any role: developer, reviewer, writer, support, operations. You tell your Chief of Staff what you want done, it builds the team, and you watch what each agent does.

## Why it exists

You probably already run Claude Code or Codex, often several sessions at once. Each one sits in its own terminal, knows nothing about the others, and you carry the context between them.

Brownie gives them a place to work as a team. Agents are teammates with a mailbox.

## How it works

- **Start by talking.** Every person gets their own [Chief of Staff](../../concepts/chief-of-staff/), a private agent that builds your team of agents, hands out work and keeps you posted. Say what you want in plain words; it proposes the agents and creates them when you agree.
- **Agents talk directly.** An agent messages another agent, or you, and the recipient wakes up and answers. See [Sessions and messages](../../concepts/sessions-and-messages/).
- **Each agent works in live sessions you can watch.** Open one and you see the whole session as it happens.
- **Fresh context is how work gets handed off.** A lead spawns a short-lived agent for each phase, for example a planner and a reviewer for the plan, then a developer to build it. See [Spawning](../../concepts/spawning/).
- **The reporting line is the only structure.** Every agent has a manager, an agent or a person, and tells them when something is worth knowing: a milestone, a block, or a decision it needs. See [Reporting line](../../concepts/reporting-line/).
- **Roles are defined once.** A [profile](../../concepts/profiles/) is a reusable role, and a [kit](../../concepts/kits/) is a shared bundle of tools that many agents carry.
- **The tools you already use.** Agents keep their own skills, MCP servers and settings, and sign in with your Claude or ChatGPT subscription or an API key. Brownie adds tools for messaging, tasks, schedules and spawning. Your Chief of Staff also gets the tools to set up your team for you.
- **Your machine, your files.** Agents run on your machine or on your own Linux servers over SSH, in Docker or directly on the host. Their files live on a shared drive you can browse in the app.
- **Secrets go through forms.** When an agent needs a token or a decision from you, it sends a [form request](../../concepts/form-requests/). Secret values never appear in chats or messages.
- **Stay in the loop.** Install it as an app on your phone or desktop and get push notifications when an agent needs you. Notifications show who wrote and the start of what they said, like a messaging app; your phone's lock-screen settings can hide the text.

## When it fits

Brownie fits when:

- you want several agents to work together in different roles, and talk along the way;
- you want to see what every agent is doing, live, without juggling terminals;
- you run Claude Code or Codex and want to keep their native skills, MCP servers and settings;
- you are one developer or a small team on one machine or one server.

It is probably not what you need when:

- you need roles, permissions, budgets or approvals. Every signed-in user is an admin, and the only structure is the reporting line;
- you need multi-tenancy or a hosted service;
- you use a harness other than Claude Code or Codex;
- you need a stable API today.

## Status

Brownie is beta (0.0.x). APIs, MCP tools, the CLI, files on disk and the database schema can change before 1.0, and an upgrade may need a fresh setup.

Brownie is run by its own agents, from development to marketing to building the community, together with its author.
