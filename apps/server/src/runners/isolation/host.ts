import { type ChildProcess, execFile, spawn } from "node:child_process";
import { chmodSync, renameSync, writeFileSync } from "node:fs";
import { access, mkdir, readdir, readFile, rm, rmdir, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { AgentRuntimeSpec, Transport } from "@brownie/harness";
import type { HarnessId } from "@brownie/shared";
import { AgentStartError } from "../../agents/errors.ts";
import type { EventStore } from "../../agents/event-store.ts";
import { ENV_ALLOWLIST } from "../../agents/runtime-spec.ts";
import { workspaceOwner } from "../../agents/workspace-owner.ts";
import {
  FUSE_ALLOW_OTHER,
  hostMountPoint,
  hostTokenFile,
  MOUNT_FAILED,
  mountConfigToml,
} from "../../drive/mount-config.ts";
import type { DriveTokens } from "../../drive/tokens.ts";
import type { AgentRecord } from "../../principals/principal-store.ts";
import { SYSTEM } from "../../principals/viewer.ts";
import { ProcessJournal } from "../../runtime/local/journal.ts";
import type { WorkspaceHosts } from "../../runtime/workspace-host.ts";
import type {
  IsolationCapabilities,
  ProbeResult,
  ProcessTree,
  RunnerCheck,
  RunnerConnection,
  RunnerIsolation,
  StopResult,
  Workload,
  WorkloadInfo,
  WorkloadPaths,
  WorkloadRef,
  WorkloadSpec,
} from "../types.ts";
import { ROOT_EXEC_ENV } from "./docker/container-spec.ts";

/** The system's `fusermount3`, by absolute path (the PATH is never searched). */
const FUSERMOUNT3 = "/usr/bin/fusermount3";
/** How long a start waits for the mount's status file (spec §7.5). */
const MOUNT_READY_MS = 15_000;
/** The token file is rewritten this often, well inside the token's hour (spec §7.2). */
const TOKEN_ROTATE_MS = 30 * 60_000;
/** SIGTERM flushes the mount; this long before it is killed. */
const MOUNT_STOP_MS = 30_000;

/** What a Host runner needs to mount the drive: its address, the token minting and the binary. */
export interface HostDrive {
  url: string;
  tokens: Pick<DriveTokens, "workload">;
  /** `BROWNIE_MINDMOUNT_BIN`. */
  mindmountBin: string;
}

type HostMount = {
  child: ChildProcess;
  exited: Promise<void>;
  rotate: NodeJS.Timeout;
  tokenFile: string;
  pidFile: string;
};

const hasProcess = (j: AgentRecord["runtimeJournal"] | undefined) =>
  Boolean(j?.proc || j?.descendants?.length);

/**
 * Host isolation (spec §5.4, §12.1): the harness runs as the Connection's user, as today's local runtime. Its
 * processes are found again through the process journal (`runtime_journal`), reaped over the Connection.
 */
export class HostIsolation implements RunnerIsolation {
  readonly kind = "host" as const;
  /** This machine's Host: the host user's own home, its own zone, the browser on the host. */
  readonly capabilities: IsolationCapabilities = {
    sandboxed: false,
    image: false,
    dockerInside: false,
    browser: true,
    clock: "host",
    home: "user",
  };
  private readonly journal: Pick<ProcessJournal, "reap" | "snapshot">;
  private readonly mounts = new Map<string, HostMount>();
  private readonly starting = new Map<string, Promise<void>>();
  readonly snapshot?: (harnessPid: number) => Promise<ProcessTree>;

  constructor(
    private readonly d: {
      connection: RunnerConnection;
      store: Pick<EventStore, "agentByIdSystem" | "listAgents">;
      /** The folder holding the Host `bwn` launcher (`writeHostBwn`), first on every Host process's PATH. */
      bwnDir: string;
      /** The snapshots and the verified reap; by default a `ProcessJournal` whose `ps` runs over `connection`. */
      journal?: Pick<ProcessJournal, "reap" | "snapshot">;
      /** The server's env, whose allowlisted names start every harness process (`baseEnv`); default `process.env`. */
      serverEnv?: NodeJS.ProcessEnv;
      /**
       * Whether the harness processes are snapshotted into the journal (default true). Off with a test's fake driver:
       * a fake process's pid isn't ours, and must never be journaled or signalled.
       */
      trackProcesses?: boolean;
      /** The drive mount (spec §7.4): a `mindmount mount` child of the server, and the workload's cwd inside it. */
      drive: HostDrive;
      /** The host user's home, where the mount point is; default `os.homedir()`. */
      home?: string;
      /** The `fusermount3` that unmounts a dead mount at the mount point; default `/usr/bin/fusermount3`. */
      fusermountBin?: string;
      /** `fs.stat`, for the mount point's check; a test makes a dead mount with it. */
      stat?: typeof stat;
      /**
       * Whether the mount point holds a live mount or was unmounted, when the caller knows (default: a live mount is on
       * another device than its parent folder, and anything else must be an empty folder). A test with a fake mindmount
       * has no device to look at: `mounted` leaves it to the mount, `unmounted` counts as an empty folder.
       */
      mountState?: (mountPoint: string) => Promise<"mounted" | "unmounted" | undefined>;
      /** How long a start waits for the mount's status file; default 15 s. */
      mountReadyMs?: number;
      /**
       * The live processes of each workspace (the runtime counts them in and out): the mount ends only when the last
       * one leaves. Absent (a test with no drive), every stop is the last.
       */
      hosts?: Pick<WorkspaceHosts, "live" | "othersLive">;
    },
  ) {
    const journal = d.journal ?? new ProcessJournal({ connection: d.connection });
    this.journal = journal;
    if (d.trackProcesses ?? true) this.snapshot = (pid) => journal.snapshot(pid);
  }

  /** The owner's mount point (`hostMountPoint`) is the drive root, and its own folder there the cwd. */
  paths(ownerRef: string): WorkloadPaths {
    const driveRoot = hostMountPoint(ownerRef, this.d.home ?? os.homedir());
    return {
      cwd: path.join(driveRoot, "agents", ownerRef),
      driveRoot,
      bwn: path.join(this.d.bwnDir, "bwn"),
    };
  }

  /**
   * Mounts the drive for the owner (once; a live mount is kept and its token file rewritten) and returns the workload
   * at `paths`: the cwd is the owner's folder on the mounted drive.
   */
  async ensure(w: WorkloadSpec, signal: AbortSignal): Promise<Workload> {
    signal.throwIfAborted();
    const home = this.d.home ?? os.homedir();
    const { cwd, driveRoot } = this.paths(w.ownerRef);
    const key = w.ownerRef;
    let pending = this.starting.get(key);
    if (!pending) {
      pending = this.mount(w, this.d.drive, driveRoot, signal).finally(() =>
        this.starting.delete(key),
      );
      this.starting.set(key, pending);
    }
    await pending;
    await mkdir(cwd, { recursive: true });
    return { ownerId: w.ownerId, ownerRef: w.ownerRef, cwd, driveRoot, home };
  }

  private async tokenFor(ownerId: string, drive: HostDrive): Promise<string> {
    const generation = (await this.d.store.agentByIdSystem(ownerId))?.driveGeneration ?? 0;
    return drive.tokens.workload(ownerId, generation);
  }

  private async mount(
    w: WorkloadSpec,
    drive: HostDrive,
    mountPoint: string,
    signal: AbortSignal,
  ): Promise<void> {
    const env = this.d.serverEnv ?? process.env;
    const tokenFile = hostTokenFile(w.ownerRef, env, this.d.home);
    const live = this.mounts.get(w.ownerRef);
    if (live && live.child.exitCode === null && live.child.signalCode === null) {
      writeTokenFileSync(tokenFile, await this.tokenFor(w.ownerId, drive));
      return;
    }
    const runDir = path.dirname(tokenFile);
    const pidFile = path.join(runDir, `${w.ownerRef}.mount.json`);
    await mkdir(runDir, { recursive: true, mode: 0o700 });
    // A mount a crashed server left (its journal entry is still here) is reaped before the next one starts.
    const stale = await readFile(pidFile, "utf8").then(
      (t) => JSON.parse(t) as { pid: number; start: string },
      () => undefined,
    );
    if (stale) await this.journal.reap({ proc: stale, descendants: [] });
    await this.prepareMountPoint(mountPoint);
    const configFile = path.join(runDir, `${w.ownerRef}.mount.toml`);
    await writeFile(configFile, mountConfigToml(), { mode: 0o600 });
    writeTokenFileSync(tokenFile, await this.tokenFor(w.ownerId, drive));
    // mindmount's default cache, /var/cache/mindmount, is root's to create: the host user's own cache holds it.
    const cacheDir = path.join(
      env.XDG_CACHE_HOME || path.join(this.d.home ?? os.homedir(), ".cache"),
      "brownie",
      "mindmount",
    );
    await mkdir(cacheDir, { recursive: true, mode: 0o700 });

    const args = [
      "mount",
      mountPoint,
      "--server",
      drive.url,
      "--token-file",
      tokenFile,
      "--config",
      configFile,
      "--cache-dir",
      cacheDir,
      "--uid",
      String(process.getuid?.() ?? 0),
      "--gid",
      String(process.getgid?.() ?? 0),
    ];
    const child = spawn(drive.mindmountBin, args, { stdio: ["ignore", "ignore", "pipe"], env });
    let stderr = "";
    child.stderr?.on("data", (b: Buffer) => {
      if (stderr.length < 4096) stderr += b.toString();
    });
    const exited = new Promise<void>((resolve) => {
      child.once("error", (e) => {
        stderr += e.message;
        resolve();
      });
      child.once("exit", () => resolve());
    });
    const rotate = setInterval(() => {
      this.tokenFor(w.ownerId, drive).then(
        (t) => writeTokenFileSync(tokenFile, t),
        () => {}, // the next tick tries again; the token in the file still has the rest of its hour
      );
    }, TOKEN_ROTATE_MS);
    rotate.unref();
    const m: HostMount = { child, exited, rotate, tokenFile, pidFile };
    this.mounts.set(w.ownerRef, m);
    void exited.then(() => {
      if (this.mounts.get(w.ownerRef) === m) this.mounts.delete(w.ownerRef);
      clearInterval(rotate);
    });
    if (child.pid !== undefined) {
      try {
        // The process journal: `stop` reaps what a crash left, by pid and start time.
        await writeFile(pidFile, JSON.stringify((await this.journal.snapshot(child.pid)).proc), {
          mode: 0o600,
        });
      } catch {
        // Not journaled (no `ps` here): the child is still tracked in memory and stopped by `stop`.
      }
    }

    const status = path.join(mountPoint, ".mindmount", "status");
    const deadline = Date.now() + (this.d.mountReadyMs ?? MOUNT_READY_MS);
    try {
      for (;;) {
        signal.throwIfAborted();
        if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) break;
        if (
          await access(status).then(
            () => true,
            () => false,
          )
        )
          return;
        if (Date.now() > deadline) break;
        await sleep(50);
      }
    } catch (err) {
      await this.endMount(w.ownerRef, m);
      await this.removeFailedMountFiles(configFile, mountPoint);
      throw err;
    }
    await this.endMount(w.ownerRef, m);
    await this.removeFailedMountFiles(configFile, mountPoint);
    const text = stderr.trim();
    throw text.includes("user_allow_other")
      ? new AgentStartError(FUSE_ALLOW_OTHER)
      : new AgentStartError(MOUNT_FAILED, undefined, undefined, text.slice(0, 500) || undefined);
  }

  /**
   * Before mounting: a dead FUSE mount (`stat` fails with ENOTCONN, a crashed mount's leftover) is lazily unmounted; a
   * missing folder is made. Anything but a live mount or an empty folder fails the start, and the reason goes to the
   * log (`detail`), not the user's message. Files are never mounted over, moved or copied.
   */
  private async prepareMountPoint(mountPoint: string): Promise<void> {
    const statOf = this.d.stat ?? stat;
    const refuse = (reason: string) =>
      new AgentStartError(MOUNT_FAILED, undefined, undefined, `${mountPoint}: ${reason}`);
    const look = () => statOf(mountPoint).catch((e: NodeJS.ErrnoException) => e);
    let st = await look();
    if (st instanceof Error && st.code === "ENOTCONN") {
      await new Promise<void>((resolve, reject) =>
        execFile(
          this.d.fusermountBin ?? FUSERMOUNT3,
          ["-uz", mountPoint],
          { env: Object.fromEntries(ROOT_EXEC_ENV.map((e) => e.split("=") as [string, string])) },
          (err) =>
            err ? reject(refuse(`unmounting the dead mount failed: ${err.message}`)) : resolve(),
        ),
      );
      st = await look();
    }
    if (st instanceof Error) {
      if (st.code !== "ENOENT") throw refuse(`can't be read: ${st.message}`);
      await mkdir(mountPoint, { recursive: true });
      return;
    }
    if (!st.isDirectory()) throw refuse("not a folder");
    // A live mount is on another device than its parent: left to mindmount. A plain folder must be empty.
    if (await this.d.mountState?.(mountPoint)) return;
    const parent = await statOf(path.dirname(mountPoint)).catch(() => undefined);
    if (parent && parent.dev !== st.dev) return;
    if ((await readdir(mountPoint)).length > 0) throw refuse("not empty and not a mount");
  }

  /**
   * A start that failed leaves neither the mount config nor the mount point folder. The folder goes only if it is empty
   * (never recursive: a live mount would make it non-empty or the removal fail, and its contents are never touched).
   */
  private async removeFailedMountFiles(configFile: string, mountPoint: string): Promise<void> {
    await rm(configFile, { force: true });
    await rmdir(mountPoint).catch(() => {});
  }

  /** The server is closing: every mount this Host holds ends (the agents' own stops don't end one a clean exit leaves). */
  async close(): Promise<void> {
    await Promise.all([...this.mounts].map(([ownerRef, m]) => this.endMount(ownerRef, m)));
  }

  /** SIGTERM and wait (30 s, then SIGKILL); the token file and the journal entry go with it. */
  private async stopMount(ownerRef: string): Promise<void> {
    const m = this.mounts.get(ownerRef);
    if (m) await this.endMount(ownerRef, m);
  }

  private async endMount(ownerRef: string, m: HostMount): Promise<void> {
    if (this.mounts.get(ownerRef) === m) this.mounts.delete(ownerRef);
    clearInterval(m.rotate);
    if (m.child.exitCode === null && m.child.signalCode === null) {
      m.child.kill("SIGTERM");
      const done = await Promise.race([
        m.exited.then(() => true),
        sleep(MOUNT_STOP_MS).then(() => false),
      ]);
      if (!done) {
        m.child.kill("SIGKILL");
        await m.exited;
      }
    }
    await Promise.all([rm(m.tokenFile, { force: true }), rm(m.pidFile, { force: true })]);
  }

  /** The server's allowlisted names, with the folder holding the Host `bwn` launcher first on PATH. */
  baseEnv(): Record<string, string> {
    const serverEnv = this.d.serverEnv ?? process.env;
    const env: Record<string, string> = {};
    for (const k of ENV_ALLOWLIST) {
      const v = serverEnv[k];
      if (v) env[k] = v;
    }
    const bin = this.d.bwnDir;
    env.PATH = env.PATH ? `${bin}:${env.PATH}` : bin;
    return env;
  }

  /** The harness spawned on the Connection (today's `localTransport`): detached, with exactly the spec's env. */
  transport(_w: Workload, spec: AgentRuntimeSpec, args: string[]): Transport {
    return this.d.connection.spawn([spec.bin, ...args], { env: spec.env, cwd: spec.cwd });
  }

  /**
   * Spec §9.2 step 1, §12: reaps the processes the agent's `runtime_journal` names now, each only while its start time
   * still matches. `agentId` is the process that left; absent, the owner's own. The mount ends with the last process
   * of the workspace. Undefined when nothing was signalled.
   */
  async stop(owner: WorkloadRef, agentId?: string): Promise<StopResult> {
    // The mount is the workspace's: the last process out ends it, whether the owner's or a session's (the runtime
    // counts a process out after its stop). With no process leaving (a reconcile, a move), only an empty workspace's.
    const hosts = this.d.hosts;
    const othersLive =
      agentId === undefined
        ? (hosts?.live(owner.ownerId).size ?? 0) > 0
        : (hosts?.othersLive(owner.ownerId, agentId) ?? false);
    if (!othersLive) await this.stopMount(owner.ownerRef);
    let j: AgentRecord["runtimeJournal"] | undefined;
    try {
      j = (await this.d.store.agentByIdSystem(agentId ?? owner.ownerId))?.runtimeJournal;
    } catch (err) {
      // The process did exit: what failed is the DB read, so nothing could be verified or reaped.
      throw new Error("Reading the runtime journal from the database failed; nothing was reaped", {
        cause: err,
      });
    }
    if (!j || !hasProcess(j)) return undefined;
    const killedProcesses = await this.journal.reap(j);
    return killedProcesses ? { killedProcesses } : undefined;
  }

  /**
   * The host user's home is never touched: removing a Host workload only stops it (the reap). There is nothing
   * stronger than the reap, so a forced remove (after a failed stop) removes nothing.
   */
  async remove(
    owner: WorkloadRef,
    o: { agentId?: string; force?: true } = {},
  ): Promise<StopResult> {
    if (o.force) return undefined;
    return this.stop(owner, o.agentId);
  }

  /** The workspace owners whose agents' journals still name processes (running as far as the journal knows). */
  async list(): Promise<WorkloadInfo[]> {
    const rows = await this.d.store.listAgents(SYSTEM);
    const byId = new Map(rows.map((a) => [a.id, a]));
    const owners = new Map<string, WorkloadInfo>();
    for (const a of rows) {
      if (!hasProcess(a.runtimeJournal)) continue;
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

  /** The per-runner harness probe is spec §12.3's (PR5): not answered here yet. */
  async probeHarness(_h: HarnessId, _image?: string): Promise<ProbeResult> {
    return { ok: false, reason: "The harness isn't probed on this runner yet." };
  }

  /** The runner page's checks are spec §13.3's (S1, PR8): none for This machine yet. */
  async check(): Promise<RunnerCheck[]> {
    return [];
  }
}

/** The token file at 0600, replaced atomically so the mount never reads half a token. */
function writeTokenFileSync(file: string, token: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, token, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}
