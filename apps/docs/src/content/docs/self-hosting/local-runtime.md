---
title: Host runners
---

`runner: this-machine-host` (This machine (Host)) runs Claude Code directly on your machine as you, with no sandbox, in auto permission mode. It is an opt-in: set `BROWNIE_ALLOW_HOST_RUNNERS=true`. While it is off, This machine (Host) is unavailable ("Host runners are turned off on this server."), its agents show why instead of starting, and the profile validator warns about `runner: this-machine-host`. Only the person who runs the server can change it; no API or UI session can.

- The drive is mounted at `~/.brownie/drive/<agent ref>`, and the agent works in its folder there. If that folder has files in it, the agent doesn't start: move them out first. A dead mount a crashed server left there is unmounted for you.
- `HOME` is yours, so your host git config and credential helpers apply (only the commit name and email are the agent's).
- Push over HTTPS with a token: create a secret (for example "GH_TOKEN token") in Settings → Secrets, then assign it in the agent's `secrets:` as `secrets: { GH_TOKEN: <key> }`. `SSH_AUTH_SOCK` is not passed to agents, so SSH remotes won't authenticate.
- Set `BROWNIE_CLAUDE_BIN` if `claude` isn't on your PATH. Creating an agent needs the harness's CLI on the host (`claude` on PATH or `BROWNIE_CLAUDE_BIN`), even for a Docker-only setup.
