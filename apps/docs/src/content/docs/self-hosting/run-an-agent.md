---
title: Run an agent
---

After you sign in, onboarding asks you to connect an AI account and offers to start your [Chief of Staff](../../concepts/chief-of-staff/), which can create and configure agents for you. To set one up by hand instead:

1. Start Postgres and the server: `docker compose -f docker-compose.dev.yml up -d`, then `pnpm dev` (or the [quickstart](../installation/)), and sign up (the first sign-up bootstraps the team; later ones need an invite). Docker must be running on the machine that runs the server.
2. In **Settings**, add a credential: Credentials → Add credential → Sign in with Claude (needs python3 on the server); pasting a token still works. Agents never use your own `~/.claude` login; each runs with its own config dir, with the credential named in its `agent.yaml`. Every agent names its own credential; with exactly one credential, creating an agent fills it in.
3. Create an agent in two fields: a handle and its manager (New agent in the sidebar). Harness, handle and manager are on the main form; runtime, credential and everything else are under More options. A blank agent gets its role in Configure.
4. Optional: start from a profile instead. Create one in the UI (see "Profiles") or with **Save as profile** on any agent's Configure page, then pick it in From profile. The profile is copied into the agent's own configuration (see "Agent configuration"). Send the agent a message.

An agent that is idle is hibernated: its process is stopped (a Docker agent's container is stopped, not removed), and the next message wakes it with the same session. An agent stays warm for its warm window (`warm_window_minutes` in its `agent.yaml`; an agent that omits it follows the team's warm window, set in Settings → Team and 70 unless changed) after it becomes idle, and it never hibernates while it is mid-turn, has a background task running or has a cron of its own scheduled.
