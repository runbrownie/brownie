---
title: SSH runners
---

An SSH runner runs agents on another Linux machine that Brownie reaches over SSH. Its isolation is chosen when you add it and can't change later:

- **Docker**: agents run in containers on that machine's Docker Engine, as on This machine (Docker).
- **Host**: agents run directly on that machine as the SSH user, with full access and no sandbox. Agents there can also open each other's files. Host is an opt-in: the server needs `BROWNIE_ALLOW_HOST_RUNNERS=true`, and adding one asks you to confirm you understand the risk.

Brownie makes the SSH connections itself. The runner's private key never leaves Brownie's vault and is never written to a file.

## Add an SSH runner

In Settings → Runners, choose Add SSH runner and enter the host, the user and the isolation. The runner's name comes from the host; it can't change later.

1. **The key.** Brownie makes an Ed25519 key for the runner and shows its public key. Add it to `~/.ssh/authorized_keys` for that user on the machine. Making a new key from the runner's page deletes the old one: replace it in `authorized_keys` with the new one.
2. **The host key.** Brownie shows the SHA256 fingerprint of the key the machine offers. Check it on the machine with `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` (or the file for the key type shown) and trust it only when it matches. Brownie connects only to that key from then on. If the machine later offers another key, the runner doesn't connect until you trust the new one from the runner's page.
3. **The server address.** This is how agents on the machine reach Brownie. Set it under More options when you add the runner:
   - **Tunnel over SSH** (the default): agents reach Brownie through the runner's SSH connection, so the machine needs no route to the server.
   - **A typed address**: a host and port, or a URL, that agents on the machine can reach. Brownie checks that its own server answers there. An `http` address is a warning: traffic between agents and Brownie isn't encrypted on the network, so use `https` or the tunnel.

After the connection is made, the runner's checks run. Each row that fails says what to fix, and the runner's page can run them again.

## SSH Docker requirements

- **Docker access for the user.** The SSH user must be able to use Docker without `sudo`: `sudo usermod -aG docker <user>`, then reconnect.
- **`AllowStreamLocalForwarding`.** The drive always goes through the SSH connection, even with a typed server address. Set `AllowStreamLocalForwarding yes` in `/etc/ssh/sshd_config` and reload sshd.
- **`/dev/fuse`.** The drive is mounted with FUSE: `sudo apt install fuse3 && sudo modprobe fuse`.
- **A shared `/`.** The root folder must be a shared mount, so the drive's mount reaches the agent's container: `sudo mount --make-rshared /` (again after each reboot).
- **`MaxSessions`.** Brownie runs at most 8 commands at once on a runner's connection (`BROWNIE_SSH_MAX_SESSIONS`; the rest wait). Keep sshd's `MaxSessions` (10 by default) at or above that number.

## SSH Host requirements

Agents run as the SSH user with full access and no sandbox. Each agent's workspace has its own home at `~/.brownie/homes/<agent ref>` and its drive mounted at `~/.brownie/drive/<agent ref>`.

- **Linux.**
- **glibc 2.35 or later** (`ldd --version`).
- **Node.js 24 or later** on the SSH user's `PATH` (`node --version`). Before each start, Brownie writes its own `bwn` to `~/.brownie/bin` on the machine (when it's missing or differs) and puts it first on the agent's `PATH`, so it always matches the server's version and there is nothing to install. That `bwn` runs on this Node.js.
- **fuse3**, with `user_allow_other` in `/etc/fuse.conf`: `sudo apt install fuse3`, then `echo user_allow_other | sudo tee -a /etc/fuse.conf`.
- **mindmount 0.0.1-rc.1** on the SSH user's `PATH`. See [Install mindmount](/self-hosting/local-runtime/#install-mindmount).
- **Claude Code, Codex or Antigravity** (`claude`, `codex` or `agy`) on the SSH user's `PATH`.

"On the SSH user's `PATH`" means the `PATH` of a non-interactive SSH session. Something only `~/.bashrc` adds (nvm, `~/.local/bin`) isn't on it. Check from another machine with `ssh <user>@<host> 'command -v node mindmount claude codex agy'`: each tool you need should print a path.

The runner's page in Settings → Runners checks each of these.
