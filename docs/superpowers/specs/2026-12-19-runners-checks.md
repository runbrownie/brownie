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
| 1. Claude Code and Codex with config and transcripts on the drive | **Pending:** waits for the credentials (Or's OK) |
| 2. Skills on the drive with +x | **Pass (as expected for rc.1)** |
| 3. Mounting without root, and the sidecar | **Pass**, with three design findings (now in the spec) |
| 4. Several agents refreshing one ChatGPT sign-in | **Pending:** waits for the credentials |
| 5. A Docker-inside agent can't leave privileged files reachable from the host | **Pass**, on stock storage permissions (now a runner check row) |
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

- **The sidecar:** `/dev/fuse`, `SYS_ADMIN`, `apparmor:unconfined`, the share folder bound at `/shared` with `rshared`, `mount /shared/fs --uid 1000 --gid 1000 --token-file /run/mm/token`. The token was written into its tmpfs over an exec with stdin.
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

Pending: waits for Or's OK on a fresh device-code sign-in made for the test.

## Check 5: a Docker-inside agent can't leave privileged files reachable from the host

A Docker-inside agent can't leave privileged files reachable from the host. **Pass** on this host; it relies on the stock permissions of Docker's storage roots, so the runner checks it (the row "Docker's storage is private").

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
