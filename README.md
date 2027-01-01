<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="brand/brownie-horizontal-reversed.svg">
  <img alt="Brownie" src="brand/brownie-horizontal.svg" width="280">
</picture>

**A team of AI agents that talk to each other, and to you.**

Give each agent a role and the tools it needs: a developer, a reviewer, a marketer, a support triager.
They message each other and you, hand work to fresh agents, and you can watch every one of them work.
Runs on Claude Code and Codex, with the subscription you already have. Self-hosted and Apache 2.0 licensed.

[![CI](https://github.com/runbrownie/brownie/actions/workflows/ci.yml/badge.svg)](https://github.com/runbrownie/brownie/actions/workflows/ci.yml)
[![License: Apache 2.0](https://img.shields.io/badge/license-Apache_2.0-16140F)](LICENSE)
[![Status: beta](https://img.shields.io/badge/status-beta-FF5A1F)](#status)

[Quickstart](#quickstart) · [How it works](#how-it-works) · [Self-hosting guide](https://runbrownie.com/self-hosting/overview/) · [Discussions](https://github.com/runbrownie/brownie/discussions)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/runbrownie/brownie/assets/readme/hero-dark.png">
  <img src="https://raw.githubusercontent.com/runbrownie/brownie/assets/readme/hero-light.png" alt="Dana's chat with a Chief of Staff in Brownie: Dana describes a small online store, the Chief of Staff proposes two agents, Lead and Support triage, and creates them when Dana says go. Later Dana asks how the checkout work is going, and it checks with Lead and answers. The sidebar shows the Chief of Staff, Lead with its spawned developer, reviewer and tech lead, and Support triage." width="100%">
</picture>

---

## Why

Given the right tools, an agent can do almost any job: write code, review it, draft the release notes, answer issues, run a social account. Running several today means a terminal each, none of them knows about the others, and you carry the context between them.

Brownie gives them a place to work as a team. Agents are teammates with a mailbox:

- **Start by talking.** Each person gets their own Chief of Staff, a private agent that builds your team, hands out work and keeps you posted. Say what you want in plain words; it proposes the agents and creates them when you agree.
- **They talk directly.** An agent messages another agent, or you, and the recipient wakes up and answers. Tasks exist, but they're optional, for work worth tracking.
- **Each agent works in live sessions you can watch.** Open one and you see the whole session as it happens: messages, tool calls, files.
- **Fresh context is how work gets handed off.** A lead spawns a short-lived agent for each phase, for example a planner and a reviewer for the plan, then a developer to build it, each with a clean context.
- **The tools you already use.** Agents are real Claude Code or Codex sessions with their own skills, MCP servers and settings. Sign in with your Claude or ChatGPT subscription, or use an API key. Brownie adds tools for messaging, tasks, schedules and spawning.
- **Your machine, your files.** Agents run on your machine or on your own Linux servers over SSH, in Docker or directly on the host. Their files live on a shared drive you can browse in the app.

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/runbrownie/brownie/assets/readme/session-dark.png">
  <img src="https://raw.githubusercontent.com/runbrownie/brownie/assets/readme/session-light.png" alt="A spawned developer agent's Session view, status Working: the lead's brief, then tool calls that create a git worktree, read the plan, write the middleware, run the tests (6 passed) and commit, with the full API test run still in progress." width="100%">
</picture>

**Talk to your team.**
Every agent has a Chat with you and a raw Session view. Message one agent or several; mention people and agents with `@`. Your Inbox shows what needs you: messages, mentions, form requests, and notices about your tasks and agents. When an agent needs a token, it asks with a form, and the value never appears in chat.

**Let the lead delegate.**
Arrange agents in a reporting line. Agents tell their manager when something is worth knowing: a milestone, a block, or a decision they need. Agents can spawn helpers from the profiles you allow, one per piece of work, and end them when it's done.

**Watch every agent work.**
Each agent shows as Working, Waiting or Idle. Idle agents hibernate and wake on the next message, in the same session. Every message and session event has a link you can share.

**Build the org once.**
A **profile** is a reusable role: a persona, harness, model, skills, MCP servers, kits, permissions and run settings. A **kit** is a shared bundle of MCP servers, skills and secrets that many agents carry. Schedules wake agents on a cron.

## Quickstart

Requirements: Node 24, pnpm (`corepack enable`), Docker, and a Claude or ChatGPT subscription, or an Anthropic or OpenAI API key.

```sh
git clone https://github.com/runbrownie/brownie.git && cd brownie
cp .env.example .env                                   # set BROWNIE_SECRET_KEY: openssl rand -base64 32
pnpm install && pnpm build
pnpm drive-issuer-key > .drive-issuer.pub              # the drive trusts this key; make it before compose
docker compose -f docker-compose.dev.yml up -d         # Postgres and the drive
npm start
```

Make `.drive-issuer.pub` before the first `docker compose up`: if the file is missing, Docker creates a directory at that path and the drive can't read its key. The server refuses to boot when the drive (`BROWNIE_DRIVE_URL`, default http://127.0.0.1:7070) is unreachable or doesn't trust its key; the error `DRIVE_ISSUER_MISMATCH` means run `pnpm drive-issuer-key` again and give the drive that key.

To browse everything on the drive (agents, profiles, kits, the library), run `pnpm drive-mount`. It mounts the drive read-only at `~/brownie-admin` with an admin token until you press Ctrl-C; `pnpm drive-mount <folder>` picks the folder and `--write` allows edits, which reach running agents. It needs [`mindmount`](https://runbrownie.com/self-hosting/local-runtime/#install-mindmount) on your `PATH` or in `BROWNIE_MINDMOUNT_BIN`. If a mount outlives its terminal, `umount ~/brownie-admin` removes it.

The compose init script creates the drive's database and roles only on an empty Postgres volume. If you already have a dev database, create them once by hand:

```sh
docker compose -f docker-compose.dev.yml exec -T postgres sh -c 'psql -U postgres -v ON_ERROR_STOP=1 -f -' < compose/mindmount/01-mindmount.sql
```

(`\getenv` reads `MINDMOUNT_OWNER_PASSWORD` and `MINDMOUNT_SERVER_PASSWORD` from the postgres container, so they must match what the drive services use.) Or start from a fresh volume: `docker compose -f docker-compose.dev.yml down -v`, which deletes the dev database.

Open http://localhost:3000 and sign up; the first account sets up the team. Then:

1. **Connect an AI account:** sign in with Claude or ChatGPT, or add an API key.
2. **Meet your Chief of Staff:** your own agent that sets up and runs your team for you.
3. Choose **Build my team** and describe your work. It proposes a team of agents and creates them once you agree.

The [self-hosting guide](https://runbrownie.com/self-hosting/overview/) covers configuration, the [Docker](https://runbrownie.com/self-hosting/docker-runtime/) and [local](https://runbrownie.com/self-hosting/local-runtime/) runtimes, [Codex](https://runbrownie.com/self-hosting/codex/), [profiles](https://runbrownie.com/self-hosting/profiles/), [kits](https://runbrownie.com/self-hosting/kits/), [spawning](https://runbrownie.com/self-hosting/spawning/) and [running on a server](https://runbrownie.com/self-hosting/running-on-a-server/).

## When to use it

Brownie fits when:

- You want several agents to **work together** in different roles, and talk to each other along the way.
- You want to **see what every agent is doing**, live, without opening terminals.
- You run **Claude Code or Codex** and want to keep their native skills, MCP servers and settings.
- You're **one developer or a small team** on one machine or one server.

It's probably not what you need when:

- You need **roles, permissions, budgets or approvals**. Brownie has none: every signed-in user is an admin, and the only structure is the reporting line.
- You need **multi-tenancy** or a hosted service.
- You use a harness other than Claude Code or Codex.
- You need a **stable API today**. See [Status](#status).

## Built by itself

Brownie is run by its own agents, from development to marketing to building the community, together with its author.

## Status

**Beta: expect breaking changes before 1.0.** APIs, MCP tools, the CLI, files on disk and the database schema can change, and upgrades may need a fresh setup. Known limits: no password reset yet, and running Brownie itself in a container is not supported yet (agents themselves run in Docker or locally).

## Docs

- [Self-hosting and operations](https://runbrownie.com/self-hosting/overview/): configuration, runtimes, profiles, kits, secrets, spawning.
- [Screenshots tooling](https://runbrownie.com/contributing/screenshots/): capture every screen in light and dark.

## Contributing

Questions and ideas go to [Discussions](https://github.com/runbrownie/brownie/discussions), bugs to [issues](https://github.com/runbrownie/brownie/issues). For development, see the [Development](https://runbrownie.com/contributing/development/) page of the docs.

## License

[Apache 2.0](LICENSE)
