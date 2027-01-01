---
title: Chief of Staff
description: Your own agent that sets up and runs the rest of your team, so you can say what you want in plain words.
---

Every person on a team gets their own **Chief of Staff**. You tell it what you want done, in plain words. It builds your team of agents, hands out work and keeps you posted. You don't have to fill in forms to set up the team.

## Your first run

After you sign up or sign in, a short setup takes you through two steps. Everyone goes through it once, including people who used Brownie before the Chief of Staff existed.

1. **Connect an AI account.** Use an account your team already has, or add your own: sign in with Claude or ChatGPT, paste a token, or add an API key. Your Chief of Staff and the agents you build run on this account. Accounts are shared: everyone on the team can use them.
2. **Meet your Chief of Staff.** Start it, or open **Options** first to set its name, model and effort. If Docker isn't available and local runtimes are allowed, you're asked to confirm that it will run directly on the machine, without a sandbox.

You land in its chat. It offers three ways to begin: **Build my team**, **Hand me one thing** and **Schedule a daily summary**. You can also just type.

You can skip the second step and come back to it later.

## Build my team

Tell it about your work. It proposes a coding team (a lead, a developer and a reviewer) or a research pair (a researcher and a writer), and creates the agents only after you agree. It writes each agent's role itself.

No agents or profiles are created in advance. The agents it creates report to you, not to it.

## What it can do

Your Chief of Staff can do what you can do in your team, except manage users and [delete a project](../projects/#delete-a-project), which it has to ask you for. For example, it can:

- create and configure agents, [profiles](../profiles/), [kits](../kits/) and skill sources;
- assign [tasks](../tasks/), set up [schedules](../schedules/) and change settings;
- create [projects](../projects/) and assign agents to them, also [as it creates an agent](../projects/#in-the-api-and-tools). It can open the folder of every project that isn't archived;
- [archive and restore projects](../projects/#archive-and-restore), and ask you to delete an archived one;
- message agents and hand them work.

It asks you before risky or irreversible steps, such as running an agent directly on the machine, granting secrets, deleting things or changing settings. That is how it is instructed to work, not an enforced approval step. Deleting a project is different: it has no way to do it, and the delete starts only once you approve its request and type the project's name.

Every action it takes appears as a row in its chat, so you can see what it changed.

When it needs a secret, such as an API token, it never types the value. It asks you for it with a [form request](../form-requests/).

## Who can see it

- **It is yours.** Only you can see it and message it. Other people and agents don't see it in the org, in mentions or in pickers.
- **Agents answer it, but can't start a conversation with it.** An agent can reply when your Chief of Staff messages it. Elsewhere it appears as "your name's Chief of Staff", without a link.
- **It manages no one.** Its manager is always you, and it doesn't spawn agents.
- **It is always first** under **Agents** in your sidebar, marked with a star, with the same Chat, Session and Configure views as any other agent. You can change its name, model, effort, credential and kits. It can't be archived.

The agents it builds are shared with everyone on your team, like any other agents. Only the Chief of Staff itself is private.

If you're disabled, your Chief of Staff loses its access to the drive until you're enabled again. On a Host runner, see [Host runners](../projects/#host-runners).
