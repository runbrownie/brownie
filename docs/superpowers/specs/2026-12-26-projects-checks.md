---
type: Findings
title: "Projects: the four checks"
description: "T-24. What the pinned mindmount can do for Projects, tested before the spec: who saved a version, listing deleted files, deleting a project for good, and how fast access stops on a running mount."
tags: [findings, projects, mindmount, drive, T-24]
---

# Projects: the four checks (T-24)

Run by the T-24 tech lead on 2026-12-26, before any design depended on them.

| Check | Result |
|---|---|
| 1. Who saved a version | **Pass.** An `act` claim names the person; agents show as their own subject |
| 2. Listing deleted files, a folder as one row | **Pass, with work on our side:** group by missing folder, and leave out files that were only replaced |
| 3. Deleting a project for good | **Pass** for content and versions. File names stay in mindmount's audit log, which only an admin token can read |
| 4. How fast access stops on a running mount | **Pass.** At once on the drive, within 0.2 s on the mount. Only parts of an open file already read stay readable, from memory |
| Permissions on a single file | **Confirmed:** lost when a program saves by replacing the file |
| Two agents saving one file | **Confirmed:** the later save fails with `ESTALE` |

**The finding that shapes the build:** a save-by-replace gives the file a new id, and mindmount's version list for that file then starts over. History has to follow the replaced files too (see check 2).

**Settled by mindmount 0.0.2-rc.1:** a file that is saved by replacing it keeps its id and its versions, so there are no replaced files to follow.

## Setup

- `mindmount-server` and `mindmount` `0.0.1-rc.1` (source: tag `v0.0.1-rc.1`, `f4a353a`), Postgres 18 and RustFS 1.0.4, with the images, database roles and config of `docker-compose.dev.yml` and `compose/mindmount/`.
- Tokens had the claims of `apps/server/src/drive/issuer.ts`, plus `act` where noted.
- Three FUSE mounts, `a1`, `a2` and `a3`, with the product's mount config. `a1` and `a2` were assigned to the projects, `a3` was not.
- `/shared` had an empty ACL, `/shared/everyone` listed all three, and each project folder listed its own agents. History was on for Everyone and the projects.
- Not covered: a real agent, SSH runners, and macOS's NFS mount.

**The project folder itself is safe on a mount.** An assigned agent's `mv`, rename, `rm -rf` and `chmod` of the folder were refused with "Permission denied". It can delete the files inside.

**Host runners** don't keep agents apart, because agents there run as the same user (`apps/docs/src/content/docs/self-hosting/ssh-runners.md`). Projects can't change that.

**The layout works.** `a3` lists only `everyone` in `shared/`. No agent can write in `shared/` itself. For a hidden project and for a name that doesn't exist, `a3`'s token got the same status and the same message from `stat`, `list`, `tree`, reads, writes, deletes and moves.

## Check 1: who saved a version

| Who changed the file | `principal` | `actor` |
|---|---|---|
| Agent, through its mount | `a1.g0` | `a1.g0` |
| The same agent after a move | `a1.g1` | `a1.g1` |
| Server token with `act: {"sub": "person:usr_1"}` | `brownie` | `person:usr_1` |
| Server token without `act` | `brownie` | `brownie` |

- `act` works for saves, restores, moves and deletes, and the token keeps its admin rights.
- An agent's subject is `<principal id>.g<n>` (`apps/server/src/drive/tokens.ts`), so removing `.g<n>` gives the agent, before and after a move. A session uses its owner's subject, so its saves show as the owner's.
- A restore's audit row holds `source_change_id`, which is enough for "Restored from 22 Dec, 09:14".
- Agents can't read history: their tokens lack `fs:history` and `fs:versions` (403).
- **Saves can merge.** mindmount's guide says saves by the same principal and actor in the same clock minute become one version. Saves by different people did not merge.

`DriveClaims` has no `act` today, so the issuer needs it.

## Check 2: deleted files

- `GET /v1/changes?path=…&recursive=true&op=delete` lists every delete with its path, time and actor.
- A deleted file came back with its history, and a deleted folder came back whole in one call.
- **After the project's folder itself was deleted and made again,** all four of its files could be restored into the new folder: small ones, one of 400 KB, and one that was deleted earlier. An agent that isn't assigned still got 404. The log has no `purge` row then, so the cutoff for a reused name (check 3) doesn't hide them.
- A taken name is refused with 409. `to` restores the file beside it.

**A folder as one row** can't use mindmount's operation id:
- `rm -r` of 15 files was one operation, but `rm -r` of 2,500 files was four (815, 1,000, 605 and 80);
- two unrelated `rm`s close together shared one operation.

So we use the fallback in ruling 8: group by the missing folder.

**A restored file's delete stays in the log.** The list must check what exists now.

**A save-by-replace looks like a delete.** For `echo … > .t && mv .t plan.md` over an existing file:
- the log has a `delete` of `plan.md` and a `move` onto it, in the same operation;
- the file has a new id, and `GET /v1/versions` for it no longer shows the earlier versions.

Nothing is lost: every earlier version could still be opened and restored.

**How to read a file's whole history** (tested):
1. Take the version list of the file now at the path. mindmount follows renames there, leaves out expired versions and merges saves.
2. In the path's change log, find the operation that moved this file onto the path. If the same operation deleted another file there, that file was replaced: add its version list, and repeat from it.

The raw change log alone isn't enough: it stops at a rename, and it lists merged saves as separate rows that open the same content.

**Deleted files** must leave out deletes that were replaces, and paths that exist now.

**Speed,** with 50,000 changes in one project:

| Read | Time (3 runs) |
|---|---|
| One page of 1,000 deletes | 79-108 ms |
| All 25,149 deletes, in 26 pages | 1.3-1.4 s |
| Deletes of a quiet project beside it | 5-8 ms |
| The whole history of a file replaced 150 times | 0.3-0.8 s |

## Check 3: deleting for good

Purge keeps a version only while its file exists, so the folder is deleted before the last purge. The order that removed everything:

1. `POST /v1/history/purge` on the folder. This also reaches old versions of files that were moved in from elsewhere.
2. `POST /v1/delete-folder`.
3. `POST /v1/history/purge` again.

The test project had small files, 6 MB files, several versions, files deleted earlier, a file moved in and a file moved out.

| Stored content | Before | After step 3 |
|---|---|---|
| Rows in `versions` | 10 | 0 |
| Rows in `nodes` | 4 | 0 |
| Rows in `folder_versions` | 1 | 0 |
| Marked text in a full `pg_dump` | present | only in the file moved out to Everyone, which now belongs there |

- Afterwards, reading or restoring any of the deleted files at an earlier moment gave 404.
- **Large files** (over 256 KiB) are objects in S3. mindmount queues them and deletes them after a fixed grace of one hour. With the grace ended early in the test database, the worker removed all 12 of one project's object files. The other project's were left for the real hour. After it, none of the 24 object files that were there before the hour was left, and their queue rows were gone.

**What stays or limits it:**
- **The audit log.** `changes` keeps one row per change with the path, size, content hash, time and who, and never the content. The pinned version has no way to remove these rows. Only an admin token can read them once the folder is gone.
- **A reused folder name.** The log still lists the old project's changes under that path. A purge leaves a `purge` row on the folder's own path, so History and Deleted files can ignore everything up to the newest one. A folder used for the first time has no such row.
- **Counting files:** one `POST /v1/glob` with `**` took 13-15 ms on a folder of 1,500 files. It returns at most 1,000 paths and says when there are more.
- **100,000 is the limit** for one delete and one purge (from the source, not tested). A larger project needs several calls.
- **A late upload.** An upload that started before the delete and ended after it was accepted. It made the folder again, with nobody listed. When a new project was given the same folder, its agent could read that file. Brownie must wait for its own writes before it deletes.

## Check 4: how fast access stops

Five trials. A program on `a1`'s running mount listed, read, created and overwrote files about every 40 ms while `a1` was taken off the folder's ACL. Times count from the answer to `PUT /v1/acl`, which took 7-20 ms.

| On the running mount | Last success |
|---|---|
| Listing the folder | before the answer |
| Overwriting a file | before the answer |
| Reading a file | up to 131 ms after |
| Creating a file, as the program sees it | up to 188 ms after, but see below |
| Any write accepted by the drive | before the answer |

- **A create can look successful and not be.** The mount answers before it saves, so for a moment a program sees success for a file the drive refuses.
- **After that,** every call answers "No such file or directory", as if the folder had never existed.

Files opened before the cut, used several seconds later:

| Open file | Result |
|---|---|
| Small, read or not read before | `No such file or directory` |
| Large, a part already read | still readable from memory |
| Large, a new part | `Input/output error` |
| Written to | the write is accepted, `close` fails, and the drive's copy is unchanged |

Access given back arrived in 92, 130 and 941 ms.

**The last write to finish wins.** A permission write that was sent first but finished last replaced the newer list. So after a timeout, Brownie has to check the list again later.

**A folder's id is stable.** Every folder with its own list has an id. It stayed the same after the folder was moved away and back, `POST /v1/lookup` found the folder at its new place, and it returned nothing once the folder was deleted. The moved folder kept its own list, and a new list written at its old path didn't reach it.

mindmount's guide says a mount that lost its change feed falls back to checking every second. That case wasn't tested.

## The boundary: a Docker agent has only its mount

Everything above assumes an agent can't get a drive token or call the drive's API itself. Tested from inside a real agent container (the published base image, made by the product's own `DockerIsolation`), on this machine and on an SSH Docker runner. The SSH runner was the Sysbox stand-in on this host, not a remote machine.

| From inside the agent, as the agent | This machine | SSH Docker |
|---|---|---|
| A drive token in any file it can read under `/home`, `/tmp`, `/run`, `/etc`, `/var`, `/mnt`, `/opt`, `/srv` or `/root`, or in the environment or command line of a process it can see | none | none |
| The drive's API at the address of the runner, the relay, the mount's container or their gateways, or by name | no answer | no answer |

Each run had controls: the search found a token planted in the agent's home, the mount's container held a token, and the mount could reach the drive at that moment.

**With Docker inside,** where an agent can become root in its container, the same test passed on this machine with the probes run as root. That mode wasn't tested over SSH, because the stand-in can't run Sysbox inside itself.

## Folder names in any script

Ten names went from the server's own drive client, through a mount, to the agent in a Docker container: Russian, Japanese, Arabic, Hindi, Persian with a joiner, Korean, accented Latin, Turkish "İ", 30 characters outside the basic plane, and a name that grows when it is normalised. The spec's folder rule (§3.1) made the folder names.

- **All ten worked:** the agent listed them, read each path from a file on the drive, read the README there and wrote a file, which the server read back. Taking the agent off one folder closed it.
- **The drive compares bytes.** The same visible name in the other Unicode form (NFD) answered "No such file or directory". So Brownie must always write one form.
- **255 bytes is the limit** for one part of a path. A longer one answered "File name too long".
- **A stray `mkdir` stays local.** The agent could "make" the NFD folder in a parent it can't write to. It existed only in that agent's own mount: the server didn't have it, and a file written in it was discarded.
- **Not tested:** a Host runner on macOS.

## The two facts in the brief

- **Permissions belong on folders.** A file readable only by `a1` became readable by `a2` after `a1` saved it with `mv`: the new file takes the folder's ACL.
- **Two agents saving one file.** The later save failed with `ESTALE`: `mv` printed "Stale file handle", and an append was listed in `/.mindmount/errors`. The first agent's content stayed.
