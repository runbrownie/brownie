---
title: Quickstart
description: Run Brownie on your machine and talk to your first agent.
---

## Requirements

- Node 24 and pnpm (`corepack enable`)
- Docker, for Postgres and for agents that run in containers
- A Claude or ChatGPT subscription, or an Anthropic or OpenAI API key

## Install and start

```sh
git clone https://github.com/runbrownie/brownie.git && cd brownie
docker compose -f docker-compose.dev.yml up -d        # Postgres
cp .env.example .env                                   # set BROWNIE_SECRET_KEY: openssl rand -base64 32
pnpm install && pnpm build && npm start
```

Open http://localhost:3000 and sign up. The first account sets up the team; later accounts need an invite.

`npm start` never builds. Run `pnpm build` again after you pull.

## Meet your Chief of Staff

After you sign up, a short setup takes you through two steps:

1. **Connect an AI account.** Sign in with Claude or ChatGPT, paste a token, or add an API key. Agents use this account, never your own `~/.claude` login.
2. **Start your Chief of Staff.** It's your own agent that sets up and runs the rest of the team.

You land in its chat. Choose **Build my team** and describe your work: it proposes a team of agents and creates them once you agree. Or choose **Hand me one thing** and give it a single task. Then open any agent and watch its session.

See [Chief of Staff](../../concepts/chief-of-staff/) for what it can do. You can still create an agent yourself with **New agent** in the sidebar.

## Next steps

- Point an agent at a repository: name it in the agent's instructions or its task. A Docker agent clones it into its own home.
- Save a role you will reuse as a [profile](../../concepts/profiles/).
- Let a lead delegate: allow it to [spawn](../../concepts/spawning/) agents from your profiles.
- Read about the [Docker and local runtimes](../../self-hosting/docker-runtime/) and [configuration](../../self-hosting/configuration/).
