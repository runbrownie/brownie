---
title: Codex
---

Codex is the second harness, chosen when an agent or profile is created. Install `codex` on the host (needed for Codex agents on a Host runner and the model list) and set `BROWNIE_CODEX_BIN` if it isn't on your PATH. Docker agents run the Codex pinned in the base image, with its code-mode host binary beside it.

- **Docker or a Host runner.** Docker is the default. A Codex agent on a Host runner runs directly on your machine with full access: no approval prompts, no sandbox. Forbidden commands are a guard against mistakes, not a boundary. Only a human can choose it, after ticking an acknowledgement (a Chief of Staff acting for its owner can too, passing the acknowledgement id), and it still needs `BROWNIE_ALLOW_HOST_RUNNERS=true`. Agents on a Host runner may also see the host user's `~/.agents/skills` and `/etc/codex/skills`; no config key excludes them.
- **Credentials.** Codex agents sign in with a ChatGPT account, or an OpenAI API key, which suits large fleets. The ChatGPT device sign-in is a beta: turn on device authorization first, in ChatGPT → Settings → Security. Brownie keeps one `auth.json` per ChatGPT account and shares it with every Codex agent that uses it; if Codex rejects it twice in a row, the agent shows "Sign in again".
