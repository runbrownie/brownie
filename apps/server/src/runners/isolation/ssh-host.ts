import { createHash, randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { AgentRuntimeSpec, Transport } from "@brownie/harness";
import type { HarnessId, IsolationCapabilities } from "@brownie/shared";
import { AgentStartError } from "../../agents/errors.ts";
import type { EventStore } from "../../agents/event-store.ts";
import {
  hostMountPoint,
  hostTokenFile,
  MOUNT_FAILED,
  mountConfigToml,
} from "../../drive/mount-config.ts";
import type { DriveTokens } from "../../drive/tokens.ts";
import { ProcessJournal } from "../../runtime/local/journal.ts";
import type { WorkspaceHosts } from "../../runtime/workspace-host.ts";
import {
  fuseMountsCheck,
  glibcCheck,
  harnessChecks,
  mindmountCheck,
  nodeCheck,
  serverAddressCheck,
  sshChecks,
} from "../checks.ts";
import { SESSION_LEADER_OF, type SshConnection, type SshTransport } from "../connection/ssh.ts";
import type {
  ProbeResult,
  ProcessTree,
  RunnerCheck,
  RunnerConnection,
  RunnerIsolation,
  RunResult,
  ServerProbe,
  StopResult,
  Workload,
  WorkloadInfo,
  WorkloadPaths,
  WorkloadRef,
  WorkloadSpec,
} from "../types.ts";
import {
  allowlistedEnv,
  FUSERMOUNT3,
  hasProcess,
  journaledOwners,
  journalOf,
  MOUNT_READY_MS,
  MOUNT_STOP_MS,
  mindmountCacheDir,
  mountArgs,
  mountFailure,
  mountStatusFile,
  othersLiveIn,
  ownerDriveToken,
  probeServerOver,
  TOKEN_ROTATE_MS,
  tokenTempFile,
  WRITE_PRIVATE_FILE,
  waitForMountStatus,
  withExactEnv,
} from "./host-shared.ts";

/** Paths on the SSH host: always POSIX, whatever this server runs on. */
const posix = path.posix;
/** A ref that can name a folder or a file on the host: no separator, no dot, nothing a shell reads. */
const PLAIN_REF = /^[A-Za-z0-9_-]+$/;
/** How often a start looks for the mount's status file (each look is one short exec). */
const STATUS_POLL_MS = 200;
/** A short step's bound on the host (a folder made, a file written). */
const STEP_MS = 10_000;
/** How long a snapshot waits for a spawned process's pid file (its start is a round trip or two behind the spawn). */
const PID_WAIT_MS = 10_000;
/** How often it looks again meanwhile. */
const PID_POLL_MS = 100;

/**
 * The credential helper in an SSH Host agent's own `~/.gitconfig` (runners spec §10.4): `bwn` on the agent's PATH, the
 * same helper the image's `/etc/gitconfig` names on Docker.
 */
export const AGENT_GITCONFIG = "[credential]\n\thelper = !bwn git-credential\n";

/**
 * Makes the agent's home (`$1`, `~/.brownie/homes/<ref>`) 0700 under a `homes` folder the user owns (never a link), and
 * writes its `.gitconfig` from stdin when it has none (one the agent changed is kept).
 */
const HOME_PREPARE = [
  "umask 077",
  'h="$1"; p="$(/usr/bin/dirname "$h")"',
  '/bin/mkdir -p "$p" || exit 1',
  'if [ -L "$p" ] || [ ! -d "$p" ] || [ ! -O "$p" ]; then echo "$p is not a folder of the user" >&2; exit 1; fi',
  'if [ -L "$h" ]; then echo "$h is a link" >&2; exit 1; fi',
  '/bin/mkdir -p "$h" && /bin/chmod 700 "$h" || exit 1',
  'if [ -e "$h/.gitconfig" ] || [ -L "$h/.gitconfig" ]; then exit 0; fi',
  '/bin/cat > "$h/.gitconfig"',
].join("\n");

/**
 * Readies the mount point (`$1`) with the same rules as This machine's (`HostIsolation.prepareMountPoint`): a mount
 * there (a dead one a crash left, or one not this server's) is lazily unmounted with `$2` (`fusermount3`), never mounted
 * over; a link, a file, a mount still there after the unmount, or a folder with files refuses, its reason on stderr; a
 * missing folder is made, its parents owner-only.
 */
const MOUNT_POINT_PREPARE = [
  "umask 077",
  'm="$1"; f="$2"',
  "mounted() { /usr/bin/awk -v m=\"$m\" '$5 == m { found = 1 } END { exit !found }' /proc/self/mountinfo; }",
  'if mounted; then "$f" -uz "$m" >/dev/null 2>&1 || { echo "$m: unmounting the mount left there failed" >&2; exit 1; }; fi',
  'if mounted; then echo "$m: still mounted after unmounting it" >&2; exit 1; fi',
  'if [ -L "$m" ]; then echo "$m: is a link" >&2; exit 1; fi',
  'if [ -e "$m" ]; then',
  '  [ -d "$m" ] || { echo "$m: not a folder" >&2; exit 1; }',
  '  [ -z "$(/bin/ls -A "$m")" ] || { echo "$m: not empty and not a mount" >&2; exit 1; }',
  'else /bin/mkdir -p "$m" || exit 1; fi',
].join("\n");

/** The backstop after a mount's process ended: a mount still at `$1` is lazily unmounted with `$2`. */
const MOUNT_POINT_UNMOUNT = [
  'm="$1"; f="$2"',
  "if /usr/bin/awk -v m=\"$m\" '$5 == m { found = 1 } END { exit !found }' /proc/self/mountinfo; then",
  '  "$f" -uz "$m"',
  "fi",
].join("\n");

/** A folder made owner-only (`$1`), its missing parents too. */
const PRIVATE_FOLDER = 'umask 077 && /bin/mkdir -p "$1" && /bin/chmod 700 "$1"';

/**
 * Writes this server's `bwn` (stdin) to `$1/bwn` (D88): the folder owner-only (never a link), the bundle to a temp file
 * there under umask 077, its SHA-256 checked against `$2` (a cut-off stdin never lands), then made runnable and moved
 * over the old one atomically, so a start running the old one never sees it missing.
 */
const BWN_WRITE = [
  "umask 077",
  'd="$1"; want="$2"; t="$1/.bwn.$$"',
  '/bin/mkdir -p "$d" || exit 1',
  'if [ -L "$d" ] || [ ! -d "$d" ] || [ ! -O "$d" ]; then echo "$d is not a folder of the user" >&2; exit 1; fi',
  '/bin/chmod 700 "$d" || exit 1',
  '/bin/cat > "$t" || { /bin/rm -f "$t"; exit 1; }',
  'got="$(/usr/bin/sha256sum < "$t")"',
  'if [ "$got" != "$want  -" ]; then /bin/rm -f "$t"; echo "the written bwn does not match" >&2; exit 1; fi',
  '/bin/chmod 755 "$t" && /bin/mv -f "$t" "$d/bwn" || { /bin/rm -f "$t"; exit 1; }',
].join("\n");

/** Prints the file `$1`; exits `NO_FILE` only when there is none, so a read that failed is never taken for that. */
const READ_IF_THERE = 'if [ ! -e "$1" ] && [ ! -L "$1" ]; then exit 3; fi; /bin/cat -- "$1"';
const NO_FILE = 3;

/** A mount's journal entry as `journalMount` writes it: its pid, start time and name. */
type MountJournalEntry = { pid: number; start: string; comm: string };

/** The mount journal's text as an entry, or undefined for anything else (not JSON, a field missing or mistyped). */
function mountJournalEntry(text: string): MountJournalEntry | undefined {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof v !== "object" || v === null) return undefined;
  const { pid, start, comm } = v as Record<string, unknown>;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 1) return undefined;
  if (typeof start !== "string" || start === "" || typeof comm !== "string" || comm === "")
    return undefined;
  return { pid, start, comm };
}

/** The CLI bundle as read, with its SHA-256 (hex), read again when the file changes. */
type Bundle = { mtimeMs: number; size: number; text: string; sha256: string };

/** What an SSH Host reads of its Connection beyond `RunnerConnection`: the user's home and ids, its env, the forwards. */
export type SshHostConnection = Omit<RunnerConnection, "spawn"> &
  Pick<SshConnection, "homeDir" | "remoteIds" | "sessionEnv" | "driveLoopbackUrl" | "spawn">;

type SshMount = {
  transport: Transport;
  /** Resolves once the mount process ended (its channel closed). */
  exited: Promise<void>;
  ended: boolean;
  rotate: NodeJS.Timeout;
  mountPoint: string;
  tokenFile: string;
  configFile: string;
  journalFile: string;
  /** The mount process's pid on the host, once journaled. */
  pid?: number;
  /** The last refresh of its token file: the mount's end removes the file only after it. */
  writing?: Promise<void>;
  /** Set once the mount is being ended: every end of it waits for the same one. */
  ending?: Promise<void>;
};

/**
 * Host isolation on an SSH runner (runners spec §5.4, §12, §13): agents run on the remote machine as the SSH user, with
 * no sandbox. Each workspace owner has its own home there, `~/.brownie/homes/<ref>` (removed on terminate and move, kept
 * on stop), and its drive mounted by `mindmount` on a long exec channel at `~/.brownie/drive/<ref>`, reaching the drive
 * through the connection's loopback forward. The harness runs on an exec channel with its pid file; the journal finds it
 * by that file and reaps over the connection. What it shares with This machine's Host is `host-shared.ts`.
 */
export class SshHostIsolation implements RunnerIsolation {
  readonly kind = "host" as const;
  readonly capabilities: IsolationCapabilities = {
    sandboxed: false,
    image: false,
    dockerInside: false,
    browser: false,
    clock: "host",
    home: "owned",
  };
  private readonly journal: Pick<ProcessJournal, "reap" | "snapshot">;
  private readonly mounts = new Map<string, SshMount>();
  private readonly starting = new Map<string, Promise<void>>();
  private readonly ending = new Map<string, Promise<void>>();
  /** The owners whose journaled mount couldn't be checked or stopped: it may still run on the host. */
  private readonly uncheckedMounts = new Set<string>();
  /** The processes spawned here by their ref (the harness's, the mount's), while they run: a snapshot waits on them. */
  private readonly spawned = new Map<string, { t: SshTransport; ended: boolean }>();
  private bundle?: Bundle;
  /** The `bwn` write in flight: starts at the same time share it. */
  private bwnWriting?: Promise<void>;
  readonly snapshot?: (harnessPid: number | undefined, ref: string) => Promise<ProcessTree>;

  constructor(
    private readonly d: {
      connection: SshHostConnection;
      /** The runner's row id: a journal recorded on another runner is never reaped or listed here. */
      runnerId: string;
      /** The runner's name, in the rows' and failures' sentences. */
      machine: string;
      store: Pick<EventStore, "agentByIdSystem" | "listAgents">;
      /** Mints each owner's drive token (spec §7.2). */
      tokens: Pick<DriveTokens, "workload">;
      /** The `mindmount` on the host (on the SSH user's PATH, or a path there). */
      mindmountBin: string;
      /** What the install rows look for: each harness's binary on the host, and the SSH user. */
      installs: { harnesses: readonly { id: HarnessId; bin: string }[]; user: string };
      /** This server's CLI bundle (`BROWNIE_CLI_BUNDLE`), written to the host as its `bwn` before each start (D88). */
      cliBundle: string;
      /** This server's sid6: the host's `bwn` is `~/.brownie/bin/<sid6>/bwn`, so servers sharing a user don't clash. */
      serverSid6: string;
      hosts?: Pick<WorkspaceHosts, "live" | "othersLive">;
      log?: { warn: (o: object, msg: string) => void };
      /** This server's id, for the server-address row; absent (a test), the row isn't run. */
      serverId?: () => Promise<string>;
      /** The snapshots and the verified reap; by default a remote `ProcessJournal` over `connection`. */
      journal?: Pick<ProcessJournal, "reap" | "snapshot">;
      /** Whether harness processes are journaled (default true; off with a test's fake driver). */
      trackProcesses?: boolean;
      /** The `fusermount3` on the host; default `/usr/bin/fusermount3`. */
      fusermountBin?: string;
      /** How long a start waits for the mount's status file; default 15 s. */
      mountReadyMs?: number;
      /** How long a mount being ended has to leave on SIGTERM before SIGKILL; default 30 s. */
      mountStopMs?: number;
      /** How long a snapshot waits for a spawned process's pid file; default 10 s. */
      pidWaitMs?: number;
    },
  ) {
    const journal = d.journal ?? new ProcessJournal({ connection: d.connection, remote: true });
    this.journal = journal;
    if (d.trackProcesses ?? true)
      this.snapshot = async (_pid, ref) => journal.snapshot(await this.pidOf(ref));
  }

  /** The user's home on the host (read at connect). */
  private home(): string {
    return this.d.connection.homeDir();
  }

  /** The owner's home folder on the host: exactly `<home>/.brownie/homes/<ref>`, for a plain ref only. */
  private agentHome(ownerRef: string): string {
    if (!PLAIN_REF.test(ownerRef)) throw new Error(`Not a plain ref: ${JSON.stringify(ownerRef)}`);
    return posix.join(this.home(), ".brownie", "homes", ownerRef);
  }

  /** The run folder on the host where spawned processes' pid files are (`SshConnection.spawn`). */
  private runDir(): string {
    return posix.join(this.home(), ".brownie", "run");
  }

  /** A process on the host with its pid file named by `ref`, tracked until it ends (`pidOf` waits on it). */
  private spawnTracked(
    cmd: string[],
    o: { env: Record<string, string>; cwd: string; ref: string },
  ): SshTransport {
    const t = this.d.connection.spawn(cmd, o);
    const entry = { t, ended: false };
    this.spawned.set(o.ref, entry);
    void t.exit.then(() => {
      entry.ended = true;
      if (this.spawned.get(o.ref) === entry) this.spawned.delete(o.ref);
    });
    return t;
  }

  /**
   * The pid this server's process of `ref` wrote to its pid file (`~/.brownie/run/<ref>.pid`). Only once the spawn
   * removed any stale file (`pidFileOwned`), and only a pid that leads its own session, as the spawn's does: a file
   * a reboot or a dead wrapper left never names someone else's process here. The process writes it a round trip after
   * the spawn returns, so this waits for it (`pidWaitMs`), giving up once the process ended.
   */
  private async pidOf(ref: string): Promise<number> {
    if (!PLAIN_REF.test(ref)) throw new Error(`Not a plain ref: ${JSON.stringify(ref)}`);
    const missing = () => new Error(`no pid file for ${ref} on the runner`);
    const entry = this.spawned.get(ref);
    if (!entry) throw missing();
    const deadline = Date.now() + (this.d.pidWaitMs ?? PID_WAIT_MS);
    const timer = new AbortController();
    const owned = await Promise.race([
      entry.t.pidFileOwned,
      sleep(deadline - Date.now(), false, { signal: timer.signal }).catch(() => false),
    ]).finally(() => timer.abort());
    if (!owned) throw missing();
    const file = posix.join(this.runDir(), `${ref}.pid`);
    for (;;) {
      const r = await this.d.connection
        .run(["/bin/sh", "-c", SESSION_LEADER_OF, "sh", file], { timeoutMs: STEP_MS })
        .catch(() => undefined);
      const pid = Number(r?.stdout.trim());
      if (r?.code === 0 && Number.isSafeInteger(pid) && pid > 1) return pid;
      if (entry.ended || Date.now() > deadline) throw missing();
      await sleep(PID_POLL_MS);
    }
  }

  /** The folder of this server's `bwn` on the host: `~/.brownie/bin/<sid6>`, first on every agent process's PATH. */
  private bwnDir(): string {
    if (!PLAIN_REF.test(this.d.serverSid6))
      throw new Error(`Not a plain sid: ${JSON.stringify(this.d.serverSid6)}`);
    return posix.join(this.home(), ".brownie", "bin", this.d.serverSid6);
  }

  paths(ownerRef: string): WorkloadPaths {
    const driveRoot = hostMountPoint(ownerRef, this.home());
    return {
      cwd: posix.join(driveRoot, "agents", ownerRef),
      driveRoot,
      bwn: posix.join(this.bwnDir(), "bwn"),
      // The HOME the agent's process runs with (`transport`, `runAsAgent`): its own home, not the SSH user's.
      home: this.agentHome(ownerRef),
      realHome: this.home(),
    };
  }

  /** The SSH session's allowlisted names (read at connect), with this server's `bwn` folder first on PATH. */
  baseEnv(): Record<string, string> {
    return allowlistedEnv(this.d.connection.sessionEnv(), this.bwnDir());
  }

  /** The CLI bundle and its SHA-256, read again only when the file changed (a rebuild). */
  private async readBundle(): Promise<Bundle> {
    const s = await stat(this.d.cliBundle);
    const b = this.bundle;
    if (b && b.mtimeMs === s.mtimeMs && b.size === s.size) return b;
    const text = await readFile(this.d.cliBundle, "utf8");
    // Hashed as it goes over the wire (stdin is text): the host's sha256sum of what it got must match.
    const sha256 = createHash("sha256").update(text, "utf8").digest("hex");
    this.bundle = { mtimeMs: s.mtimeMs, size: s.size, text, sha256 };
    return this.bundle;
  }

  /**
   * D88: this server's `bwn` on the host, so the agent's `bwn` is always this server's version and there's nothing to
   * install. Kept when the host's file already has the bundle's SHA-256; otherwise written through stdin (never a
   * command line) and moved into place.
   */
  private ensureBwn(): Promise<void> {
    if (!this.bwnWriting)
      this.bwnWriting = this.writeBwn().finally(() => {
        this.bwnWriting = undefined;
      });
    return this.bwnWriting;
  }

  private async writeBwn(): Promise<void> {
    const bundle = await this.readBundle();
    const dir = this.bwnDir();
    const there = await this.d.connection
      .run(["/usr/bin/sha256sum", "--", posix.join(dir, "bwn")], { timeoutMs: STEP_MS })
      .catch(() => undefined);
    if (there?.code === 0 && there.stdout.split(/\s/)[0] === bundle.sha256) return;
    const r = await this.d.connection.run(["/bin/sh", "-c", BWN_WRITE, "sh", dir, bundle.sha256], {
      timeoutMs: 60_000,
      stdin: bundle.text,
    });
    if (r.code !== 0)
      throw new Error(
        `Brownie couldn't set up ${this.d.machine} for this agent: ${r.stderr.trim() || "the write failed"}.`,
      );
  }

  private async step(script: string, args: string[], stdin?: string): Promise<RunResult> {
    return this.d.connection.run(["/bin/sh", "-c", script, "sh", ...args], {
      timeoutMs: STEP_MS,
      ...(stdin !== undefined ? { stdin } : {}),
    });
  }

  /**
   * A file written owner-only on the host through stdin, replacing the old one atomically (the token file rule). Each
   * write has its own temp file: a rotation and a start writing the token at once never cut each other's short.
   */
  private async writePrivate(file: string, text: string): Promise<void> {
    const tmp = tokenTempFile(file, `ssh-${randomUUID()}`);
    const r = await this.step(WRITE_PRIVATE_FILE, [file, tmp], text);
    if (r.code !== 0)
      throw new AgentStartError(MOUNT_FAILED, undefined, undefined, `${file}: ${r.stderr.trim()}`);
  }

  async ensure(w: WorkloadSpec, signal: AbortSignal): Promise<Workload> {
    signal.throwIfAborted();
    const home = this.agentHome(w.ownerRef);
    const made = await this.step(HOME_PREPARE, [home], AGENT_GITCONFIG);
    if (made.code !== 0) throw new Error(`The home wasn't made: ${made.stderr.trim()}`);
    await this.ensureBwn();
    const { cwd, driveRoot } = this.paths(w.ownerRef);
    const key = w.ownerRef;
    let pending = this.starting.get(key);
    if (!pending) {
      pending = this.mount(w, driveRoot, signal).finally(() => this.starting.delete(key));
      this.starting.set(key, pending);
    }
    await pending;
    const r = await this.d.connection.run(["/bin/mkdir", "-p", "--", cwd], { timeoutMs: STEP_MS });
    if (r.code !== 0) throw new Error(`The working folder wasn't made: ${r.stderr.trim()}`);
    return { ownerId: w.ownerId, ownerRef: w.ownerRef, cwd, driveRoot, home };
  }

  private async tokenFor(ownerId: string): Promise<string> {
    return ownerDriveToken(this.d.store, this.d.tokens, ownerId);
  }

  private async mount(w: WorkloadSpec, mountPoint: string, signal: AbortSignal): Promise<void> {
    try {
      await this.mountOnce(w, mountPoint, signal);
    } catch (err) {
      if (err instanceof AgentStartError && err.detail)
        this.d.log?.warn({ ref: w.ownerRef, detail: err.detail }, "the drive mount failed");
      throw err;
    }
  }

  private async mountOnce(w: WorkloadSpec, mountPoint: string, signal: AbortSignal): Promise<void> {
    const ref = w.ownerRef;
    // A reap that failed is tried again below, where its failure is this start's.
    for (let e = this.ending.get(ref); e; e = this.ending.get(ref)) await e.catch(() => undefined);
    signal.throwIfAborted();
    const c = this.d.connection;
    const home = this.home();
    const env = c.sessionEnv();
    const tokenFile = hostTokenFile(ref, env, home);
    const live = this.mounts.get(ref);
    if (live && !live.ended) {
      await this.writePrivate(tokenFile, await this.tokenFor(w.ownerId));
      return;
    }
    const runDir = posix.dirname(tokenFile);
    const journalFile = this.mountJournalFile(ref);
    // A mount a crashed server left (its journal entry is still on the host) is reaped before the next one starts, and
    // nothing is started beside one that may still run: the new mount's entry would replace its own.
    await this.endOrphanMount(ref).catch((err: unknown) => {
      const why = err instanceof Error ? err.message : String(err);
      throw new AgentStartError(MOUNT_FAILED, undefined, undefined, why);
    });
    const fusermount = this.d.fusermountBin ?? FUSERMOUNT3;
    const prepared = await this.step(MOUNT_POINT_PREPARE, [mountPoint, fusermount]);
    if (prepared.code !== 0)
      throw new AgentStartError(MOUNT_FAILED, undefined, undefined, prepared.stderr.trim());
    const configFile = posix.join(runDir, `${ref}.mount.toml`);
    await this.writePrivate(configFile, mountConfigToml());
    await this.writePrivate(tokenFile, await this.tokenFor(w.ownerId));
    const cacheDir = mindmountCacheDir(home, env.XDG_CACHE_HOME);
    const cache = await this.step(PRIVATE_FOLDER, [cacheDir]);
    if (cache.code !== 0)
      throw new AgentStartError(MOUNT_FAILED, undefined, undefined, cache.stderr.trim());

    const args = mountArgs({
      mountPoint,
      url: c.driveLoopbackUrl(),
      tokenFile,
      configFile,
      cacheDir,
      ...c.remoteIds(),
    });
    const transport = this.spawnTracked([this.d.mindmountBin, ...args], {
      env: { ...this.baseEnv(), HOME: home },
      cwd: home,
      ref: `${ref}-mount`,
    });
    let stderr = "";
    const stderrRead = (async () => {
      for await (const line of transport.stderr) if (stderr.length < 4096) stderr += `${line}\n`;
    })();
    const rotate = setInterval(() => {
      this.tokenFor(w.ownerId)
        .then((t) => {
          if (this.mounts.get(ref) !== m) return; // it ended, its file with it
          m.writing = this.writePrivate(tokenFile, t);
          return m.writing;
        })
        .catch(() => {}); // the next tick tries again (an ended owner is refused); the token there has the rest of its hour
    }, TOKEN_ROTATE_MS);
    rotate.unref();
    const m: SshMount = {
      transport,
      exited: transport.exit.then(() => {}),
      ended: false,
      rotate,
      mountPoint,
      tokenFile,
      configFile,
      journalFile,
    };
    this.mounts.set(ref, m);
    void m.exited.then(() => {
      m.ended = true;
      if (this.mounts.get(ref) === m) this.mounts.delete(ref);
      clearInterval(rotate);
    });

    const status = mountStatusFile(mountPoint);
    try {
      const ready = await waitForMountStatus({
        signal,
        alive: () => !m.ended,
        ready: () =>
          c
            .run(["/usr/bin/test", "-e", status], { timeoutMs: STEP_MS })
            .then((r) => r.code === 0)
            .catch(() => false),
        deadlineMs: this.d.mountReadyMs ?? MOUNT_READY_MS,
        pollMs: STATUS_POLL_MS,
      });
      if (ready) {
        await this.journalMount(ref, m);
        return;
      }
    } catch (err) {
      await this.endMount(ref, m);
      await this.removeFailedMountFiles(configFile, mountPoint);
      throw err;
    }
    await this.endMount(ref, m);
    await this.removeFailedMountFiles(configFile, mountPoint);
    await stderrRead;
    throw mountFailure(stderr, this.d.machine);
  }

  /** The process journal for the mount: `stop` after a crash reaps it by pid, start time and name. Best effort. */
  private async journalMount(ref: string, m: SshMount): Promise<void> {
    try {
      const { proc } = await this.journal.snapshot(await this.pidOf(`${ref}-mount`));
      m.pid = proc.pid;
      await this.writePrivate(m.journalFile, JSON.stringify(proc));
    } catch {
      // Not journaled: the mount is still tracked here and ended by `stop`.
    }
  }

  /** The mount's process journal on the host: `~/.brownie/run/<ref>.mount.json`. */
  private mountJournalFile(ownerRef: string): string {
    return posix.join(this.runDir(), `${ownerRef}.mount.json`);
  }

  /**
   * A mount no live mount here holds (a crashed or restarted server's, or one a drop left): its journal entry, when
   * there and well formed, is reaped (pid, start time and name must match), its mount point is unmounted, and only then
   * the entry goes. A malformed entry is never reaped, and goes too. An unmount that failed keeps the entry, for the
   * next start or stop to try again. Throws, keeping the entry, when it can't tell whether the mount still runs: the
   * entry couldn't be read, or its process couldn't be checked or stopped.
   */
  private async reapOrphanMount(ownerRef: string): Promise<void> {
    try {
      await this.reapJournaledMount(ownerRef);
      this.uncheckedMounts.delete(ownerRef);
    } catch (err) {
      this.uncheckedMounts.add(ownerRef);
      throw err;
    }
  }

  private async reapJournaledMount(ownerRef: string): Promise<void> {
    const c = this.d.connection;
    const journalFile = this.mountJournalFile(ownerRef);
    const read = await this.step(READ_IF_THERE, [journalFile]);
    if (read.code === NO_FILE) return;
    if (read.code !== 0)
      throw new Error(
        `The mount's journal on ${this.d.machine} couldn't be read: ${read.stderr.trim() || "no answer"}`,
      );
    const entry = mountJournalEntry(read.stdout);
    if (entry) {
      await this.journal.reap({ proc: entry, descendants: [] });
      const fusermount = this.d.fusermountBin ?? FUSERMOUNT3;
      const { driveRoot } = this.paths(ownerRef);
      const unmounted = await this.step(MOUNT_POINT_UNMOUNT, [driveRoot, fusermount]).catch(
        () => undefined,
      );
      if (unmounted?.code !== 0) return;
    }
    await c
      .run(["/bin/rm", "-f", "--", journalFile], { timeoutMs: STEP_MS })
      .catch(() => undefined);
  }

  /** A start that failed leaves no config, and the mount point only if it isn't empty (never recursive). */
  private async removeFailedMountFiles(configFile: string, mountPoint: string): Promise<void> {
    const c = this.d.connection;
    await c.run(["/bin/rm", "-f", "--", configFile], { timeoutMs: STEP_MS }).catch(() => undefined);
    await c.run(["/bin/rmdir", "--", mountPoint], { timeoutMs: STEP_MS }).catch(() => undefined);
  }

  /**
   * Not known while the machine can't be reached (a dropped connection leaves the mount running there), nor for a mount
   * that couldn't be checked.
   */
  async mountEnded({ ownerRef }: WorkloadRef): Promise<boolean> {
    // An end that failed is in `uncheckedMounts`.
    await this.ending.get(ownerRef)?.catch(() => undefined);
    return (
      !this.mounts.has(ownerRef) &&
      !this.uncheckedMounts.has(ownerRef) &&
      this.d.connection.state.state === "ready"
    );
  }

  /** Ends the owner's mount: the live one this isolation holds, else one being ended, else an orphan's journal entry. */
  private async stopMount(ownerRef: string): Promise<void> {
    const m = this.mounts.get(ownerRef);
    if (m) return this.endMount(ownerRef, m);
    await this.endOrphanMount(ownerRef);
  }

  /**
   * One reap of an owner's orphan mount at a time, held in `ending`: a second stop joins it and a start waits for it,
   * so a reap still going never unmounts the mount that start makes.
   */
  private endOrphanMount(ownerRef: string): Promise<void> {
    return this.ending.get(ownerRef) ?? this.track(ownerRef, this.reapOrphanMount(ownerRef));
  }

  /** `end` as the owner's mount being ended, until it settles: a start for the owner waits for it. */
  private track(ownerRef: string, end: Promise<void>): Promise<void> {
    const ending = end.finally(() => {
      if (this.ending.get(ownerRef) === ending) this.ending.delete(ownerRef);
    });
    this.ending.set(ownerRef, ending);
    return ending;
  }

  private endMount(ownerRef: string, m: SshMount): Promise<void> {
    m.ending ??= this.track(ownerRef, this.endOnce(ownerRef, m));
    return m.ending;
  }

  /**
   * SIGTERM to the mount's process group and wait (30 s, then SIGKILL); `fusermount3 -uz` as a backstop; then its token
   * and config files and its journal entry go. Never throws: a dropped connection has ended the mount's channel already.
   */
  private async endOnce(ownerRef: string, m: SshMount): Promise<void> {
    if (this.mounts.get(ownerRef) === m) this.mounts.delete(ownerRef);
    clearInterval(m.rotate);
    const c = this.d.connection;
    if (!m.ended) {
      await m.transport.terminate().catch(() => false);
      const done = await Promise.race([
        m.exited.then(() => true),
        sleep(this.d.mountStopMs ?? MOUNT_STOP_MS).then(() => false),
      ]);
      if (!done) {
        await m.transport.forceKill().catch(() => undefined);
        await m.exited;
      }
    }
    const fusermount = this.d.fusermountBin ?? FUSERMOUNT3;
    await this.step(MOUNT_POINT_UNMOUNT, [m.mountPoint, fusermount]).catch(() => undefined);
    await m.writing?.catch(() => undefined);
    if (!this.mounts.has(ownerRef))
      await c
        .run(["/bin/rm", "-f", "--", m.tokenFile, m.configFile], { timeoutMs: STEP_MS })
        .catch(() => undefined);
    const journaled = await c
      .run(["/bin/cat", "--", m.journalFile], { timeoutMs: STEP_MS })
      .then((r) => (r.code === 0 ? (JSON.parse(r.stdout) as { pid?: number }).pid : undefined))
      .catch(() => undefined);
    if (journaled !== undefined && journaled === m.pid)
      await c
        .run(["/bin/rm", "-f", "--", m.journalFile], { timeoutMs: STEP_MS })
        .catch(() => undefined);
  }

  transport(w: Workload, spec: AgentRuntimeSpec, args: string[]): Transport {
    // The harness the host has on the SSH user's PATH (its row checks it), with the agent's own home as HOME.
    const bin = this.d.installs.harnesses.find((h) => h.id === spec.harness.id)?.bin ?? spec.bin;
    return this.spawnTracked([bin, ...args], {
      env: { ...spec.env, HOME: w.home },
      cwd: spec.cwd,
      ref: spec.ref,
    });
  }

  /**
   * Reaps what the agent's journal names, only for a journal recorded on this runner, each process only while its start
   * time and name match. `agentId` is the process that left; the mount ends with the last process of the workspace.
   */
  async stop(owner: WorkloadRef, agentId?: string): Promise<StopResult> {
    // Read first, as This machine's Host does: a later start's process is never reaped by a slow stop.
    const journal = journalOf(this.d.store, agentId ?? owner.ownerId);
    journal.catch(() => {}); // thrown below, once the mount has ended
    // A mount that can't be checked fails the stop, once the agent's processes are reaped all the same.
    let unchecked: { err: unknown } | undefined;
    if (!othersLiveIn(this.d.hosts, owner, agentId))
      await this.stopMount(owner.ownerRef).catch((err: unknown) => {
        unchecked = { err };
      });
    const j = await journal;
    const killedProcesses =
      j && hasProcess(j) && j.runnerId === this.d.runnerId ? await this.journal.reap(j) : 0;
    if (unchecked) throw unchecked.err;
    return killedProcesses ? { killedProcesses } : undefined;
  }

  /**
   * Terminate and move: the stop, then (the last process of the workspace out) the owner's home on the host, its mount
   * point folder (only when empty) and its run files. A forced remove is the stop alone: there is nothing stronger than
   * the reap, so it removes and reports nothing, and throws when the reap can't be seen done.
   */
  async remove(
    owner: WorkloadRef,
    o: { agentId?: string; force?: true } = {},
  ): Promise<StopResult> {
    if (o.force) {
      await this.stop(owner, o.agentId);
      return undefined;
    }
    const home = this.agentHome(owner.ownerRef);
    const done = await this.stop(owner, o.agentId);
    if (othersLiveIn(this.d.hosts, owner, o.agentId)) return done;
    const c = this.d.connection;
    // One exact path, by argv: never a pattern, and never across into a mount inside it.
    const r = await c.run(["/bin/rm", "-rf", "--one-file-system", "--", home], {
      timeoutMs: 120_000,
    });
    if (r.code !== 0)
      throw new Error(`The home on ${this.d.machine} wasn't removed: ${r.stderr.trim()}`);
    const { driveRoot } = this.paths(owner.ownerRef);
    await c.run(["/bin/rmdir", "--", driveRoot], { timeoutMs: STEP_MS }).catch(() => undefined);
    const tokenFile = hostTokenFile(owner.ownerRef, c.sessionEnv(), this.home());
    const runDir = posix.dirname(tokenFile);
    // The mount's journal entry is the stop's to remove (once its mount is reaped and unmounted), never this.
    await c
      .run(["/bin/rm", "-f", "--", tokenFile, posix.join(runDir, `${owner.ownerRef}.mount.toml`)], {
        timeoutMs: STEP_MS,
      })
      .catch(() => undefined);
    return done;
  }

  /** The workspace owners whose journals, recorded on this runner, still name processes. */
  async list(): Promise<WorkloadInfo[]> {
    return journaledOwners(this.d.store, (j) => j.runnerId === this.d.runnerId);
  }

  /** A short command as the agent: `env -i` with the base env, the agent's home and `o.env`, through the connection. */
  async runAsAgent(
    w: Workload,
    cmd: string[],
    o: { env: Record<string, string>; timeoutMs: number },
  ): Promise<RunResult> {
    return this.d.connection.run(withExactEnv({ ...this.baseEnv(), HOME: w.home, ...o.env }, cmd), {
      timeoutMs: o.timeoutMs,
    });
  }

  async probeServer(o: { serverId: string }): Promise<ServerProbe> {
    return probeServerOver(this.d.connection, o.serverId);
  }

  async probeHarness(_h: HarnessId, _image?: string): Promise<ProbeResult> {
    return { ok: false, reason: "The harness isn't probed on this runner yet." };
  }

  /**
   * The runner page's rows (runners spec §13.3, Host): the connection and Linux, then FUSE mounts, mindmount at the pin,
   * Node.js for this server's `bwn` (D88), one row per harness, glibc, and the server address. Not connected or not Linux,
   * nothing else runs.
   */
  async check(): Promise<RunnerCheck[]> {
    const c = this.d.connection;
    const shared = await sshChecks(c);
    if (shared.some((r) => r.status === "failed")) return shared;
    const { machine, installs } = this.d;
    const rows = [
      ...shared,
      await fuseMountsCheck(c, this.d.fusermountBin ?? FUSERMOUNT3, machine),
      await mindmountCheck(c, this.d.mindmountBin),
      await nodeCheck(c, machine),
      ...(await harnessChecks(c, installs.harnesses, installs.user)),
      await glibcCheck(c, machine),
    ];
    if (this.d.serverId)
      rows.push(
        await serverAddressCheck(
          { isolation: this },
          { serverId: await this.d.serverId(), image: "" },
        ),
      );
    return rows;
  }

  /**
   * The registry dropped the runner or the server shuts down: every mount this isolation holds is ended. The registry
   * waits for it before it closes the connection, so each mount is told to stop while the connection still carries it.
   */
  async dispose(): Promise<void> {
    await Promise.all([...this.mounts].map(([ownerRef, m]) => this.endMount(ownerRef, m)));
  }
}
