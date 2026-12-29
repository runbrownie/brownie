import { chmodSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { AgentArchivedError, AgentStartError, AgentTerminatedError } from "../../agents/errors.ts";
import type { EventStore } from "../../agents/event-store.ts";
import { ENV_ALLOWLIST } from "../../agents/runtime-spec.ts";
import { workspaceOwner } from "../../agents/workspace-owner.ts";
import { FUSE_ALLOW_OTHER, fuseAllowOther, MOUNT_FAILED } from "../../drive/mount-config.ts";
import type { DriveTokens } from "../../drive/tokens.ts";
import type { AgentRecord } from "../../principals/principal-store.ts";
import { SYSTEM } from "../../principals/viewer.ts";
import type { WorkspaceHosts } from "../../runtime/workspace-host.ts";
import { listenerUrlOf } from "../server-url.ts";
import type { RunnerConnection, ServerProbe, WorkloadInfo, WorkloadRef } from "../types.ts";

// What This machine's Host (`host.ts`) and an SSH Host (`ssh-host.ts`) share: each piece is written once here, and the
// two differ only in how they reach the machine (this machine's own fs and child processes, or the SSH connection).

/** How long a start waits for the mount's status file (spec §7.5). */
export const MOUNT_READY_MS = 15_000;
/** The token file is rewritten this often, well inside the token's hour (spec §7.2). */
export const TOKEN_ROTATE_MS = 30 * 60_000;
/** SIGTERM flushes the mount; this long before it is killed. */
export const MOUNT_STOP_MS = 30_000;
/** The system's `fusermount3`, by absolute path (the PATH is never searched). */
export const FUSERMOUNT3 = "/usr/bin/fusermount3";

/**
 * mindmount's cache: its default, /var/cache/mindmount, is root's to create, so a Host mount (run as the user) keeps it
 * in the user's own cache, `$XDG_CACHE_HOME/brownie/mindmount` (else `~/.cache/brownie/mindmount`), made 0700.
 */
export function mindmountCacheDir(home: string, xdgCacheHome: string | undefined): string {
  return path.join(xdgCacheHome || path.join(home, ".cache"), "brownie", "mindmount");
}

/**
 * The `mindmount mount` arguments of a Host mount (spec §7.4): the server, the token and config files (never the token
 * itself), the user's own cache, and the uid and gid its files show as.
 */
export function mountArgs(o: {
  mountPoint: string;
  url: string;
  tokenFile: string;
  configFile: string;
  cacheDir: string;
  uid: number;
  gid: number;
}): string[] {
  return [
    "mount",
    o.mountPoint,
    "--server",
    o.url,
    "--token-file",
    o.tokenFile,
    "--config",
    o.configFile,
    "--cache-dir",
    o.cacheDir,
    "--uid",
    String(o.uid),
    "--gid",
    String(o.gid),
  ];
}

/** The mount's status file: there once the mount is ready. */
export const mountStatusFile = (mountPoint: string): string =>
  path.join(mountPoint, ".mindmount", "status");

/**
 * Waits for the mount's status file until `deadlineMs` from now: true once it is there, false when the mount process
 * ended first or the time ran out. Throws when `signal` aborts.
 */
export async function waitForMountStatus(o: {
  signal: AbortSignal;
  /** Whether the mount process still runs. */
  alive: () => boolean;
  /** Whether the status file is there. */
  ready: () => Promise<boolean>;
  deadlineMs: number;
  pollMs: number;
}): Promise<boolean> {
  const deadline = Date.now() + o.deadlineMs;
  for (;;) {
    o.signal.throwIfAborted();
    if (!o.alive()) return false;
    if (await o.ready()) return true;
    if (Date.now() > deadline) return false;
    await sleep(o.pollMs);
  }
}

/**
 * Why a mount didn't come up, from its stderr: `fusermount3` refusing `allow_other` is the one root step (naming the
 * machine, `machine` absent: this machine), anything else the mount's failure with the stderr for the log.
 */
export function mountFailure(stderr: string, machine?: string): AgentStartError {
  const text = stderr.trim();
  if (text.includes("user_allow_other"))
    return new AgentStartError(machine === undefined ? FUSE_ALLOW_OTHER : fuseAllowOther(machine));
  return new AgentStartError(MOUNT_FAILED, undefined, undefined, text.slice(0, 500) || undefined);
}

/**
 * The token file rule: owner-only (0600) from its first byte, and replaced atomically (a temp file renamed over it) so
 * the mount never reads half a token. The token reaches the file through a write or stdin, never a command line.
 * `tmpTag` keeps two writers' temp files apart.
 */
export const tokenTempFile = (file: string, tmpTag: string): string => `${file}.${tmpTag}.tmp`;

/** The token file at 0600 on this machine, replaced atomically (`tokenTempFile`). */
export function writeTokenFileSync(file: string, token: string): void {
  const tmp = tokenTempFile(file, String(process.pid));
  writeFileSync(tmp, token, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

/**
 * The same rule in `/bin/sh` for a file on another machine: stdin goes to the temp file (`$2`) under umask 077 (its
 * folder made owner-only when missing), then the temp file is renamed over the file (`$1`).
 */
export const WRITE_PRIVATE_FILE =
  'umask 077 && /bin/mkdir -p "$(/usr/bin/dirname "$1")" && /bin/cat > "$2" && /bin/chmod 600 "$2" && /bin/mv -f "$2" "$1"';

/**
 * The base env of every Host process: the allowlisted names of `source` (the server's env on this machine, the SSH
 * session's on an SSH Host), with `firstOnPath` (the folder of this machine's `bwn` launcher) first on PATH.
 */
export function allowlistedEnv(
  source: Record<string, string | undefined>,
  firstOnPath?: string,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of ENV_ALLOWLIST) {
    const v = source[k];
    if (v) env[k] = v;
  }
  if (firstOnPath !== undefined) env.PATH = env.PATH ? `${firstOnPath}:${env.PATH}` : firstOnPath;
  return env;
}

/** A command with exactly `env`: the system `env -i` clears whatever the command would inherit, then sets `env`. */
export function withExactEnv(env: Record<string, string>, cmd: string[]): string[] {
  return ["/usr/bin/env", "-i", ...Object.entries(env).map(([k, v]) => `${k}=${v}`), ...cmd];
}

/** The server-address probe (spec §9.3): `curl` through the Connection to the address its agents use. */
export async function probeServerOver(
  connection: Pick<RunnerConnection, "run" | "serverEndpoint">,
  serverId: string,
): Promise<ServerProbe> {
  const endpoint = connection.serverEndpoint();
  const url = `${listenerUrlOf(endpoint)}/api/status`;
  const r = await connection.run(["/usr/bin/curl", "-sS", "--max-time", "10", url], {
    timeoutMs: 15_000,
  });
  if (r.code !== 0 || r.timedOut) return "unreachable";
  try {
    const body = JSON.parse(r.stdout) as { serverId?: unknown };
    if (typeof body.serverId !== "string") return "unreachable";
    return body.serverId === serverId ? "match" : "different";
  } catch {
    return "unreachable";
  }
}

export const hasProcess = (j: AgentRecord["runtimeJournal"] | undefined): boolean =>
  Boolean(j?.proc || j?.descendants?.length);

/**
 * Whether another process of the workspace still runs, so the mount stays: with `agentId` leaving, any other; with
 * none leaving (a reconcile, a move), any at all. Absent counts (a test with no drive), every stop is the last.
 */
export function othersLiveIn(
  hosts: Pick<WorkspaceHosts, "live" | "othersLive"> | undefined,
  owner: WorkloadRef,
  agentId: string | undefined,
): boolean {
  return agentId === undefined
    ? (hosts?.live(owner.ownerId).size ?? 0) > 0
    : (hosts?.othersLive(owner.ownerId, agentId) ?? false);
}

/**
 * The drive generation of a workspace's owner, its row read at each call. Throws for an owner that is archived,
 * terminated or gone: it gets no drive token (its mount's writes stop there, and a start of it fails).
 */
export async function ownerDriveGeneration(
  store: Pick<EventStore, "agentByIdSystem">,
  ownerId: string,
): Promise<number> {
  const owner = await store.agentByIdSystem(ownerId);
  if (!owner) throw new Error(`No agent ${ownerId}: it gets no drive token.`);
  if (owner.terminatedAt) throw new AgentTerminatedError(owner.handle);
  if (owner.archivedAt) throw new AgentArchivedError(owner.handle);
  return owner.driveGeneration;
}

/** A drive token for a workspace's owner, only while it is live (`ownerDriveGeneration`). */
export async function ownerDriveToken(
  store: Pick<EventStore, "agentByIdSystem">,
  tokens: Pick<DriveTokens, "workload">,
  ownerId: string,
): Promise<string> {
  return tokens.workload(ownerId, await ownerDriveGeneration(store, ownerId));
}

/** The agent's `runtime_journal`; a failed read throws (the process did exit, but nothing could be verified or reaped). */
export async function journalOf(
  store: Pick<EventStore, "agentByIdSystem">,
  id: string,
): Promise<AgentRecord["runtimeJournal"] | undefined> {
  try {
    return (await store.agentByIdSystem(id))?.runtimeJournal;
  } catch (err) {
    throw new Error("Reading the runtime journal from the database failed; nothing was reaped", {
      cause: err,
    });
  }
}

/**
 * The workspace owners whose agents' journals still name processes (running as far as the journal knows), of the
 * journals `keep` accepts (all by default).
 */
export async function journaledOwners(
  store: Pick<EventStore, "listAgents">,
  keep: (j: NonNullable<AgentRecord["runtimeJournal"]>) => boolean = () => true,
): Promise<WorkloadInfo[]> {
  const rows = await store.listAgents(SYSTEM);
  const byId = new Map(rows.map((a) => [a.id, a]));
  const owners = new Map<string, WorkloadInfo>();
  for (const a of rows) {
    if (!a.runtimeJournal || !hasProcess(a.runtimeJournal) || !keep(a.runtimeJournal)) continue;
    const owner = byId.get(workspaceOwner(a)) ?? a;
    owners.set(owner.id, {
      ownerId: owner.id,
      ownerRef: owner.ref,
      listedId: owner.id,
      running: true,
      complete: true,
    });
  }
  return [...owners.values()];
}
