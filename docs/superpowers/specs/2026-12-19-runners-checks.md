---
type: Findings
title: "Runners: the must-pass checks"
description: "T-22. Evidence for the must-pass checks of the runners spec (§15), run before any feature code: Claude Code and Codex on the drive, skills with +x, mounting without root and the sidecar, one ChatGPT sign-in refreshed by several agents, Docker-inside isolation from the host, and the hardened container running our usual stacks."
tags: [findings, runners, mindmount, docker, sysbox, hardening, T-22]
---

# Runners: the must-pass checks (T-22)

Spec: `docs/superpowers/specs/2026-12-19-runners-design.md` §15. Run by the T-22 tech lead on 2026-12-19, on the shared Linux host (arm64, Docker 29.10.1 with the containerd snapshotter, Sysbox present, fusermount3 present, no `user_allow_other`). All experiments ran in `tl-runners-*` containers, networks and volumes, and were removed after each check.

| Check | Result |
|---|---|
| 1. Claude Code and Codex with config and transcripts on the drive | **Pass**, with two spec changes for Codex (the API key's provider, the cwd marked untrusted) and one finding for Claude (the cwd's CLAUDE.md) |
| 2. Skills on the drive with +x | **Pass (as expected for rc.1)**; rerun on rc.2: scripts run directly |
| 3. Mounting without root, and the sidecar | **Pass**, with three design findings (now in the spec) |
| 4. Several agents refreshing one ChatGPT sign-in | **Pending:** waits for the credentials |
| 5. A Docker-inside agent can't leave privileged files reachable from the host | **Pass**, on stock storage permissions (now a runner check row) |
| 7. Docker on macOS (spike, evidence on Colima) | **Pass**: all 14 steps on `macos-15-intel` with Colima |
| 6. The hardened container running our usual stacks | **Pass**, with two spec changes |

## Shared setup

- `public.ecr.aws/docker/library/postgres:17`, RustFS `1.0.4` (pinned digest, as mindmount's compose), `ghcr.io/mindmount-ai/mindmount-server:0.0.1-rc.1`, and the mount image `ghcr.io/mindmount-ai/mindmount:0.0.1-rc.1`. Both mindmount tags exist on ghcr.
- **The production role setup of spec §7.1 works as designed:**
  - an init script creates `mindmount_owner` (the database owner), `mindmount_app` (NOLOGIN) and `mindmount_server LOGIN IN ROLE mindmount_app`;
  - `migrate` runs as the owner ("migrations applied"), and the migration's `IF NOT EXISTS` keeps the pre-made group;
  - `serve` connects as `mindmount_server`.
- **Issuers need a config file.** `MINDMOUNT_AUTH__ISSUERS__0__…` fails with "invalid type: found map, expected a sequence for key AUTH.ISSUERS". A TOML file with `[[auth.issuers]]` and `public_key_file` works. Spec §7.1 and §7.2 now say so.
- Tokens were minted with `mindmount-server token mint` (tenant `brownie`). The admin token has `fs:admin`; agent tokens have `fs:read fs:write`, `sub` = the agent.
- The drive layout and ACLs of spec §7.3 were seeded through the API:
  - three agents, one a manager of another;
  - `/team` with `tenant:*=rw` and history on;
  - a Library skill readable by one agent;
  - a server link to the skill in that agent's config folder;
  - a read-only generated `settings.json`;
  - an account file readable by two agents.

## Check 1: Claude Code and Codex with config and transcripts on the drive

Both harnesses ran in the hardened agent container with the sidecar mount. `CLAUDE_CONFIG_DIR` and `CODEX_HOME` sat in `/agents/c1/…` on the drive (history off), with the server's generated files read-only and skills as server links into `/library`. The cwd was a git repo on the home volume. That repo carried a hostile project config: `.codex/config.toml` and `.claude/settings*.json`, setting an env marker and hooks.

**Codex** (CLI 0.172.0, `app-server` as Brownie runs it; gpt-6-luna, low effort; an API key Or approved):

| Step | Result |
|---|---|
| The API key in env (`OPENAI_API_KEY` or `CODEX_API_KEY`), no `auth.json` | **failed:** app-server ignores both; 401 "Missing bearer" |
| The same key through a provider in the generated `config.toml` that names the env var (`env_key = "OPENAI_API_KEY"`) | ok; the key is only in the process env, and no `auth.json` is written |
| A project `.codex/config.toml` in the cwd, with no trust entry | **loaded** (its `shell_environment_policy.set` reached the shell) |
| The same with `[projects."<cwd>"] trust_level = "untrusted"` in the generated `config.toml` | ignored, also after resume (the `-c` form of that entry didn't take effect) |
| Notes inline in `CODEX_HOME/AGENTS.md`; the cwd's `AGENTS.md` | both in context |
| Skills at `CODEX_HOME/skills/<name>` (a server link) | listed and used |
| A tool loop (writes and appends in the cwd) | ok |
| Resume in a new process after SIGKILL | ok; recalled a fact from turn 1 |
| Resume with another cwd (a move) | ok, with nothing renamed: Codex isn't keyed by cwd |
| `thread/fork` with `lastTurnId` | ok; a new rollout keeps the history |
| Two app-servers in two `CODEX_HOME`s of one mount at once | ok |
| Codex's SQLite state (WAL) on the mount | works |

Cost: 9 turns, 246k input tokens (147k cached), 1.8k output, 0.6k reasoning.

**Claude Code** (2.1.331; Haiku 5.5; the spike OAuth token Or approved; `--setting-sources user --strict-mcp-config`):

| Step | Result |
|---|---|
| One turn: notes through the generated `CLAUDE.md`'s `@` import, skills through the link | ok |
| The project's hooks (`SessionStart`, `PreToolUse`) and env in `.claude/settings*.json` | not run, not set |
| The cwd's `CLAUDE.md` | **not loaded** under `--setting-sources user` (see the finding) |
| A note written to the drive `AGENTS.md` in session 1, read in a new session 2 | in context |
| A 13-turn tool loop (Write, Edit ×9, Bash): shell snapshots and checkpoints on the drive | ok |
| SIGKILL mid-turn, then `--resume` | ok; recalled the fact, and saw the tool output written before the kill |
| `--resume <id> --fork-session` from a cut copy written through the drive API (as `snapshot` will) | ok; the fork had only the history up to the cut |
| Two processes in two config folders of one mount at once | ok |
| **The move:** `projects/-home-agent-proj` renamed to `projects/-srv-hostcwd` through the API, then resume and fork from that cwd | ok; the JSONL's old `cwd` fields didn't stop either |

Cost: 26 completed turns plus one killed, about $0.036 at list price.

**The mount:** the mount logged no error from Claude. Codex logged 5, all its own attempt to rewrite the read-only `config.toml` (rename over it, refused with 403). Codex carried on each time.

**Findings:**
1. **Codex's API key** needs the env-named provider (spec §10.2).
2. **Codex's project trust** must be written explicitly for the cwd (spec §7.6).
3. **Claude and the cwd's `CLAUDE.md`:** `--setting-sources user` also leaves out the cwd's `CLAUDE.md`, while Codex still reads the cwd's `AGENTS.md`. The cwd is the home, so this matters only for a repo's own instructions. It goes to the CPO.
4. **Watch item: the refused `config.toml` rewrite.** Codex tries to rewrite its read-only `config.toml` at every start, and whatever it meant to save is lost. Nothing visible came of it. If it ever matters (a model migration notice, a retry loop, a warning in the stream), it becomes a mindmount or Brownie item.

## Check 2: skills on the drive with +x

On a mount, a skill reached through its server link and a script the agent wrote in its own folder:

| Action | Result |
|---|---|
| `./run.sh` | `Permission denied`, exit 126 |
| `chmod +x run.sh` | exit 0, mode unchanged (`-r--r--r--`): chmod is accepted and ignored |
| `sh run.sh` | runs (`hello-from-skill`) |
| an own `own.sh`: `chmod +x` then `./own.sh` | exit 126; `sh own.sh` runs |
| `python3 run.py` on the drive, in the base image | runs (check 6's container) |

**Result: pass as expected for rc.1.** Skills run scripts through their interpreter until mindmount ships exec bits; this check runs again then.

**Rerun on 0.0.2-rc.1 (2026-12-27, arm64), Host runner with the server in a container:**

| Action | Result |
|---|---|
| `./run.sh` in a library skill, through its server link | runs (`hello-from-skill`), mode `-r-xr-xr-x` |
| an own script: `chmod +x`, then run it directly | runs |

**Result: pass.** mindmount keeps the executable bit, so scripts no longer need their interpreter.

## Check 3: mounting without root, and the sidecar

### 3.1 This machine, as the unprivileged host user

`mindmount mount /tmp/tl-runners/m-host --token-file …` as uid 1000 fails:

```
fusermount3: option allow_other only allowed if 'user_allow_other' is set in /etc/fuse.conf
```

rc.1 always mounts with `allow_other` (`crates/mindmount-mount/src/runner.rs:271`). As expected: the one documented root step (CPO clarification 1).

### 3.2 A host with `user_allow_other` set (emulated)

A container stands in for that host, made from the mount image: Debian, fuse3, `user_allow_other` in /etc/fuse.conf, `/dev/fuse` and the system `fusermount3` helper. A plain user (uid 1000) runs `mindmount mount ~/brownie/a1`:

- It mounts: `fuse.mindmount (rw,nosuid,nodev,…,default_permissions,allow_other)`.
- **ACL filtering** (agent a1's token): a1 sees only its own folder under `agents/`. The other agent's folder and the manager's are hidden, and `library/` shows only the skill a1 has.
- **The skill link** in a1's config folder reads as `../../../../library/src1/hello` and resolves inside the root mount.
- **The generated `settings.json`** is `-r--r--r--`, and writing it gives `Permission denied`.
- **The account file** reads for a1.
- **Read-only files and links can't be removed or replaced:**
  - `rm settings.json` and `rm auth.json` (the link) returned 0 through the mount, but the server refused both (`403 no write access`; `400 path is a link; use DELETE /v1/links`), as `/.mindmount/errors` and `GET /v1/stat` show. Both reappeared in the listing.
  - `mv -f new.json settings.json` and `mv -f t.json auth.json` failed outright.
  - The security holds. rc.1's misleading `rm` exit code goes to the mindmount asks (spec §18, item 8).

### 3.3 The sidecar with a hardened agent container

- **The sidecar:** `/dev/fuse`, `SYS_ADMIN`, `apparmor:unconfined`, the share folder bound at `/shared` with `rshared`, `mount /shared/fs --uid 1000 --gid 1000 --token-file /run/mm/token`. (The product now uses `/mnt/shared` and `/mnt/shared/fs`: Ubuntu 25.04 and later confine `fusermount3` with an AppArmor profile that allows FUSE mounts only under `$HOME`, `/mnt`, `/media`, `/tmp` and `/run/user`, and this check ran on an older host.) The token was written into its tmpfs over an exec with stdin.
- **The agent:** the base image as `--user 1000:1000 --cap-drop ALL --security-opt no-new-privileges:true --read-only --tmpfs /tmp`, with a home volume.
  - The agent's capability sets are all zero: `CapInh/CapPrm/CapEff/CapBnd/CapAmb 0000000000000000`.
  - `/etc` is read-only.
  - On the drive it reads, writes, appends (`>>`) and renames.
- **Mount ready: 0.42-0.44 s** from the sidecar's start to its status file, over 4 starts. This is the mount start on wake (spec §7.5, **P**).
- **Finding 1, the bind:**
  - A bind of the share's `fs` folder, taken after the sidecar mounted, binds the FUSE mount itself. After `docker restart` of the sidecar, the agent kept the dead mount: `Transport endpoint is not connected`.
  - Binding the **share folder** (the parent) with `rslave` and reading the drive at `<bind>/fs` works: after a sidecar restart the agent saw the new mount with no restart of its own.
  - The spec now binds the parent at `/home/agent/.drive`, with `~/brownie` a link to `.drive/fs`.
- **Finding 2, the share folder:** passing it as `HostConfig.Binds` with `:rshared` makes the daemon create a missing folder (root-owned), with the propagation applied. The host's `/` is `shared` (systemd default).
- **Finding 3, cleanup:**
  - A sidecar killed hard (`docker rm -f`) leaves a dead FUSE mount on the host, because AutoUnmount doesn't run. A graceful stop (30 s) detaches cleanly.
  - Removing the folder needs a helper with `SYS_ADMIN` (lazy `umount -l -c`, deepest first) and `DAC_OVERRIDE` (the folders belong to other uids). It also needs `apparmor:unconfined`, network none, and the share parent bound `rshared`. A helper with every capability dropped can't do it.
  - The spec now stops sidecars gracefully and uses that helper.

### 3.4 The sidecar into a Docker-inside (Sysbox) agent

- **With `--uid 1000`:** the drive shows `nobody:nogroup`, and both the container's root and its agent get `Permission denied`. Sysbox gives the container a user namespace (`uid_map 0 165536 65536`), so host uid 1000 isn't the container's 1000.
- **With the sidecar's `--uid/--gid` set to the mapped ids** (165536 + 1000 = 166536): the agent sees its files as `agent:agent`, and appends and renames work. The new mount arrived in the running container through the parent bind.
- **Spec change (§7.5):** the start creates the agent container first, reads its `uid_map`/`gid_map` (the identity for a plain container), then starts the sidecar with the mapped agent ids.

**Result: pass.** 3.1 fails only for `user_allow_other`; 3.2, 3.3 and 3.4 work, with the findings above now in the spec.

## Check 4: one ChatGPT sign-in refreshed by several agents

**Fail on the drive, so the server owns the refresh** (source and a stand-in token service, not live; Codex 0.172.0, mindmount rc.1). There was no ChatGPT account for the test. No real credentials or paid usage were involved.

| Question | Result |
|---|---|
| Does Codex keep `CODEX_HOME/auth.json` as a link when it saves a refresh? | Yes. It resolves the link and saves at the target, under a lock beside the target that every linked home shares. |
| Does Codex re-read the file before refreshing? | Yes. If another agent already refreshed, it adopts that result and sends nothing. |
| Two agents refreshing at the same moment | One wins and saves; the other is refused and saves nothing, then adopts the winner's tokens from the file. If the token service revoked the whole token family on reuse, both would lose the sign-in. Which it does can't be seen without a live account. |
| The links on the drive after one refresh | **Deleted.** Codex saves by renaming a new file over the account file, and mindmount rc.1 deletes every link to a file that is renamed over. A write in place, including through the drive API, keeps them. |

**Resolution** (CPO clarification 28, D53): the server refreshes each sign-in well before Codex would. It writes the result into the account file in place, and re-creates a missing link at each start (spec §10.3). Keeping a file's links, ACL and history when another file is renamed over it is a mindmount item.

## Check 5: a Docker-inside agent can't leave privileged files reachable from the host

A Docker-inside agent can't leave privileged files reachable from the host. **Pass** on this host; it relies on the stock permissions of Docker's storage roots, so the runner checks it (the row "Docker's storage is private").

## Check 7: Docker on macOS (spike, evidence on Colima)

This was a GitHub Actions run on `macos-15-intel`, on a branch that is never merged: https://github.com/usebrownie/brownie/actions/runs/50476948771.
- **The machine:** Colima 0.10.3 on Virtualization.framework, with an Ubuntu 24.04 VM (kernel 6.8) and Docker 29.5.2. Lima, Colima and the Docker CLI came from pinned release binaries, because Homebrew no longer builds them for Intel Macs.
- **The setup:**
  - the drive stack runs in the VM and is published on the Mac's `127.0.0.1`;
  - a stub stands in for Brownie's listener and the model API, bound to the Mac's `127.0.0.1`;
  - no real credentials were used.

| Step | Result |
|---|---|
| The drive through the relay: `drive:7070` → `host.docker.internal:<port>` over TCP | ok |
| The sidecar mount, its share folder inside the VM (`/var/lib/brownie-share/…`, created by the daemon) | ok, ready in 3.97 s (0.4-0.7 s on Linux) |
| Propagation into the running hardened agent container (parent bind, `rslave`): read, write, append, seen through the API | ok |
| A graceful sidecar restart: the running agent sees the new mount without restarting | ok |
| The home volume across a re-created container | ok |
| The agent reaches the listener at `brownie:7000` → `host.docker.internal:<port>`, bound to the Mac's loopback | ok |
| The agent can't reach `drive:7070`, and has no direct egress (internal network) | ok |
| One Claude Code turn (2.1.331) against the stub model API through the relay, with `CLAUDE_CONFIG_DIR` on the drive; the transcript appears on the drive | ok |
| The cleanup helper (lazy unmount, then delete) | ok |

**Findings:**
- `host.docker.internal` resolves natively on Colima (to 192.168.5.2). It also reaches services bound only to the Mac's loopback, so the listener keeps binding `127.0.0.1` on macOS.
- Nothing in the run needed a Mac-specific branch beyond the relay's TCP targets.
- **Not covered:** Docker Desktop (this is evidence on Colima only), the browser's loopback-published port (PR7), and Apple-silicon Macs.

## Check 6: the hardened container running our usual stacks

In the plain hardened container (spec §8.2: uid 1000, no capabilities, no-new-privileges, read-only root, tmpfs `/tmp`, tools in the home through `MISE_*`, `npm_config_*`, `PNPM_HOME`, `PIP_CACHE_DIR` and `PATH` pointing under `/home/agent`):

| Stack | Result |
|---|---|
| Node 24 (`node -e`) | ok |
| pnpm 12 with `typescript@5`, `tsc`, run | ok (`ts ok 42`) |
| Python 3.12: `python3 -m venv`, `pip install requests` | ok (`requests 2.34.2`) |
| mise: `mise use -g jq@1.7.1` into the home | ok (installed in 440 ms; `jq-1.7.1`) |
| git: `git clone --depth 1 https://…` (public) | ok |
| running a script from `/tmp` | **failed** (`Permission denied`): Docker's `--tmpfs` defaults to `noexec` |

In a Docker-inside container (Sysbox; the root entrypoint starts `/usr/bin/dockerd`, then the agent through `setpriv` as uid 1000):

| Setting | Result |
|---|---|
| no-new-privileges + inner `docker run` (busybox from public.ecr.aws) as the agent | ok |
| a read-only root (`--read-only`, tmpfs `/run`, `/var/run`) | **failed:** inner runc `mkdir /sys/fs/cgroup/docker: read-only file system`, because Sysbox mounts the cgroup tree read-only with it |

**Result: pass, with two spec changes:**
1. `/tmp` is mounted `rw,nosuid,nodev,exec` (§8.2).
2. Docker-inside containers keep no-new-privileges and a writable root filesystem (§8.3).

## For mindmount (to the CPO)

From these checks, added to spec §18:
- `allow_other` should be optional (3.1).
- A refused delete through the mount returns success, and the file reappears (3.2).
- A killed mount leaves a dead mount that needs a privileged lazy unmount (3.3; mindmount's own `cleanup-share.sh` says so).

Check 1's measurements, and which rc.1 gaps block transcripts on the drive, follow after check 1 (CPO).
