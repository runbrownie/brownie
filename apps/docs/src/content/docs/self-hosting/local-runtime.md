---
title: Host runners
---

`runner: this-machine-host` (This machine (Host)) runs Claude Code directly on your machine as you, with no sandbox, in auto permission mode. It is an opt-in: set `BROWNIE_ALLOW_HOST_RUNNERS=true`. While it is off, This machine (Host) is unavailable ("Host runners are turned off on this server."), its agents show why instead of starting, and the profile validator warns about `runner: this-machine-host`. Only the person who runs the server can change it; no API or UI session can.

- The drive is mounted at `~/.brownie/drive/<agent ref>`, and the agent works in its folder there. If that folder has files in it, the agent doesn't start: move them out first. A dead mount a crashed server left there is unmounted for you.
- `HOME` is yours, so your host git config and credential helpers apply (only the commit name and email are the agent's).
- Push over HTTPS with a token: create a secret (for example "GH_TOKEN token") in Settings → Secrets, then assign it in the agent's `secrets:` as `secrets: { GH_TOKEN: <key> }`. `SSH_AUTH_SOCK` is not passed to agents, so SSH remotes won't authenticate.
- Set `BROWNIE_CLAUDE_BIN` if `claude` isn't on your PATH. Creating an agent needs the harness's CLI on the host (`claude` on PATH or `BROWNIE_CLAUDE_BIN`), even for a Docker-only setup.

## Install mindmount

A Host agent's drive is mounted on this machine by `mindmount` 0.0.3-rc.1, the version of the drive server in `docker-compose.dev.yml`. Download the release for your machine from GitHub, check it against the release's checksums, and unpack it:

```sh
v=0.0.3-rc.1
arch=$(uname -m)   # x86_64 or aarch64
curl -fsSLO "https://github.com/mindmount-ai/mindmount/releases/download/v$v/mindmount-$arch-unknown-linux-gnu.tar.gz"
curl -fsSLO "https://github.com/mindmount-ai/mindmount/releases/download/v$v/SHA256SUMS"
sha256sum --ignore-missing -c SHA256SUMS
tar -xzf "mindmount-$arch-unknown-linux-gnu.tar.gz"
"./mindmount-$arch-unknown-linux-gnu/mindmount" --version   # mindmount 0.0.3-rc.1 (commit …)
```

Then either put the binary on your `PATH` (for example `sudo install -m 0755 "mindmount-$arch-unknown-linux-gnu/mindmount" /usr/local/bin/mindmount`) or point `BROWNIE_MINDMOUNT_BIN` at it, and restart the server. The mount also needs FUSE: `fusermount3` (`sudo apt install fuse3`) and `user_allow_other` in `/etc/fuse.conf` (`echo user_allow_other | sudo tee -a /etc/fuse.conf`). Settings → Runners → This machine (Host) checks all three.

On a Mac, use the release's `apple-darwin` build for your chip. It mounts through a local NFS server, so FUSE isn't needed.

**Upgrading.** Update Brownie before the drive server, or both together. Then install the new `mindmount` on this machine and on every SSH Host machine. Until a machine has it, its runner shows "mindmount 0.0.3-rc.1 isn't installed." and starts no agents. With a drive server older than 0.0.2-rc.1, Brownie refuses to start: "The drive server at … is too old. Brownie needs mindmount 0.0.2-rc.1 or later."
