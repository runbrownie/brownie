import { type ChildProcess, execFile, spawn } from "node:child_process";
import { chmodSync, renameSync, type Stats, writeFileSync } from "node:fs";
import { access, lstat, mkdir, readdir, readFile, rm, rmdir, writeFile } from "node:fs/promises";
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
import { fuseMountsCheck, harnessChecks, mindmountCheck, serverAddressCheck } from "../checks.ts";
import { listenerUrlOf } from "../server-url.ts";
import type {
  BrowserSupport,
  IsolationCapabilities,
  ProbeResult,
  ProcessTree,
  RunnerBrowser,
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
import { ROOT_EXEC_ENV } from "./docker/container-spec.ts";

/** The system's `fusermount3`, by absolute path (the PATH is never searched). */
const FUSERMOUNT3 = "/usr/bin/fusermount3";
/** How long a start waits for the mount's status file (spec §7.5). */
const MOUNT_READY_MS = 15_000;
/** The token file is rewritten this often, well inside the token's hour (spec §7.2). */
const TOKEN_ROTATE_MS = 30 * 60_000;
/** SIGTERM flushes the mount; this long before it is killed. */
const MOUNT_STOP_MS = 30_000;
/** How long `fusermount3` may take before the start gives up on it. */
const FUSERMOUNT_MS = 10_000;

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
  /** Set once the mount is being ended: every end of it waits for the same one. */
  ending?: Promise<void>;
};

const hasProcess = (j: AgentRecord["runtimeJournal"] | undefined) =>
  Boolean(j?.proc || j?.descendants?.length);

/**
 * Host isolation (spec §5.4, §12.1): the harness runs as the Connection's user, as today's local runtime. Its
 * processes are found again through the process journal (`runtime_journal`), reaped over the Connection.
 */
export class HostIsolation implements RunnerIsolation {
  readonly kind = "host" as const;
  /** This machine's Host: the host user's own home, its own zone, the browser on the host. An SSH Host has none. */
  readonly capabilities: IsolationCapabilities;
  /** This machine's Host keeps today's browser container (runners spec §11); an SSH Host has no browser. */
  readonly browser?: RunnerBrowser;
  readonly browserSupport?: () => Promise<BrowserSupport>;
  private readonly journal: Pick<ProcessJournal, "reap" | "snapshot">;
  private readonly mounts = new Map<string, HostMount>();
  private readonly starting = new Map<string, Promise<void>>();
  /** The mounts being ended, by owner: a start for the owner waits for its last mount to be gone. */
  private readonly ending = new Map<string, Promise<void>>();
  readonly snapshot?: (harnessPid: number) => Promise<ProcessTree>;

  constructor(
    private readonly d: {
      connection: RunnerConnection;
      store: Pick<EventStore, "agentByIdSystem" | "listAgents">;
      /** The folder holding the Host `bwn` launcher (`writeHostBwn`), first on every Host process's PATH. */
      bwnDir: string;
      /** Writes the launcher again when it is missing or re-pointed (`writeHostBwn`): run before every start. */
      ensureBwn?: () => Promise<unknown>;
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
      /** The `fusermount3` that unmounts a dead or leftover mount at the mount point; default `/usr/bin/fusermount3`. */
      fusermountBin?: string;
      /** `fs.lstat`, for the mount point's check; a test makes a dead mount with it. */
      lstat?: typeof lstat;
      /**
       * Whether the mount point holds a live mount or was unmounted, when the caller knows (default: a live mount is on
       * another device than its parent folder, and anything else must be an empty folder). A test with a fake mindmount
       * has no device to look at: `mounted` is a live mount (lazily unmounted, as one on another device is), `unmounted`
       * counts as an empty folder whatever the fake left in it.
       */
      mountState?: (mountPoint: string) => Promise<"mounted" | "unmounted" | undefined>;
      /** How long a start waits for the mount's status file; default 15 s. */
      mountReadyMs?: number;
      /**
       * The live processes of each workspace (the runtime counts them in and out): the mount ends only when the last
       * one leaves. Absent (a test with no drive), every stop is the last.
       */
      hosts?: Pick<WorkspaceHosts, "live" | "othersLive">;
      /** The server log: a failed mount's reason (the error's `detail`) is written there. */
      log?: { warn: (o: object, msg: string) => void };
      /** This server's id, for the server-address row; absent (a test), the row isn't run. */
      serverId?: () => Promise<string>;
      /** The browser on this machine's Docker (`hostRunnerBrowser`); only ever used on this machine. */
      browser?: RunnerBrowser;
      /** The runner's name in the install rows' sentences; default "This machine". */
      machine?: string;
      /**
       * What the install rows look for (runners spec §13.3): each harness's binary, and the user agents run as. Absent
       * (a test), those rows aren't run.
       */
      installs?: { harnesses: readonly { id: HarnessId; bin: string }[]; user: string };
    },
  ) {
    if (d.browser && d.connection.kind === "this_machine") {
      const browser = d.browser;
      this.browser = browser;
      // This machine's checks as today: the server not root, its Docker not rootless (runners spec §11).
      this.browserSupport = () => browser.support();
    }
    this.capabilities = {
      sandboxed: false,
      image: false,
      dockerInside: false,
      browser: this.browser !== undefined,
      clock: "host",
      home: "user",
    };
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
    await this.d.ensureBwn?.();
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
    try {
      await this.mountOnce(w, drive, mountPoint, signal);
    } catch (err) {
      if (err instanceof AgentStartError && err.detail)
        this.d.log?.warn({ ref: w.ownerRef, detail: err.detail }, "the drive mount failed");
      throw err;
    }
  }

  private async mountOnce(
    w: WorkloadSpec,
    drive: HostDrive,
    mountPoint: string,
    signal: AbortSignal,
  ): Promise<void> {
    // The owner's last mount is still ending (a stop): it is gone, with its files, before the next one starts.
    for (let e = this.ending.get(w.ownerRef); e; e = this.ending.get(w.ownerRef)) await e;
    signal.throwIfAborted();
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
   * Before mounting (this Host holds no live mount for the owner): a dead FUSE mount (`lstat` fails with ENOTCONN, a
   * crashed mount's leftover) and a live one that isn't this Host's (another device than its parent folder) are lazily
   * unmounted, never mounted over; a missing folder is made, its parents `~/.brownie` and `~/.brownie/drive` private.
   * A link, a file, a mount still there after the unmount, or a folder with files fails the start, and the reason goes
   * to the log (`detail`), not the user's message. Links are never followed; files are never mounted over, moved or
   * copied.
   */
  private async prepareMountPoint(mountPoint: string): Promise<void> {
    const lstatOf = this.d.lstat ?? lstat;
    const refuse = (reason: string) =>
      new AgentStartError(MOUNT_FAILED, undefined, undefined, `${mountPoint}: ${reason}`);
    const look = () => lstatOf(mountPoint).catch((e: NodeJS.ErrnoException) => e);
    const unmount = (what: string) =>
      new Promise<void>((resolve, reject) =>
        execFile(
          this.d.fusermountBin ?? FUSERMOUNT3,
          ["-uz", mountPoint],
          {
            env: Object.fromEntries(ROOT_EXEC_ENV.map((e) => e.split("=") as [string, string])),
            timeout: FUSERMOUNT_MS,
          },
          (err) =>
            err ? reject(refuse(`unmounting the ${what} failed: ${err.message}`)) : resolve(),
        ),
      );
    /** Whether a live mount is at the mount point: the caller's answer, else another device than the parent's. */
    const mounted = async (st: Stats) => {
      const state = await this.d.mountState?.(mountPoint);
      if (state) return state === "mounted";
      const parent = await lstatOf(path.dirname(mountPoint)).catch(() => undefined);
      return parent !== undefined && parent.dev !== st.dev;
    };
    let st = await look();
    if (st instanceof Error && st.code === "ENOTCONN") {
      await unmount("dead mount");
      st = await look();
    }
    if (st instanceof Error) {
      if (st.code !== "ENOENT") throw refuse(`can't be read: ${st.message}`);
      // `~/.brownie` and `~/.brownie/drive` too, when missing: each made 0700.
      await mkdir(mountPoint, { recursive: true, mode: 0o700 });
      return;
    }
    if (st.isSymbolicLink()) throw refuse("is a link");
    if (!st.isDirectory()) throw refuse("not a folder");
    if (await mounted(st)) {
      // Not this Host's (it holds none for the owner): a mount a crashed server left, or one mounted by hand.
      await unmount("mount left there");
      st = await look();
      if (st instanceof Error) throw refuse(`can't be read: ${st.message}`);
      if (await mounted(st)) throw refuse("still mounted after unmounting it");
    }
    if (st.isSymbolicLink()) throw refuse("is a link");
    if (!st.isDirectory()) throw refuse("not a folder");
    if ((await this.d.mountState?.(mountPoint)) === "unmounted") return;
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

  /**
   * The server is closing: every mount this Host holds ends (the agents' own stops don't end one a clean exit leaves),
   * the ones still starting once they are up.
   */
  async close(): Promise<void> {
    await Promise.allSettled([...this.starting.values()]);
    await Promise.all([...this.mounts].map(([ownerRef, m]) => this.endMount(ownerRef, m)));
    await Promise.allSettled([...this.ending.values()]);
  }

  /** SIGTERM and wait (30 s, then SIGKILL); the token file and the journal entry go with it. */
  private async stopMount(ownerRef: string): Promise<void> {
    const m = this.mounts.get(ownerRef);
    if (m) await this.endMount(ownerRef, m);
  }

  /** Ends `m` once, however many ask; a start for the owner waits for it (`ending`). */
  private endMount(ownerRef: string, m: HostMount): Promise<void> {
    if (!m.ending) {
      const ending = this.endOnce(ownerRef, m).finally(() => {
        if (this.ending.get(ownerRef) === ending) this.ending.delete(ownerRef);
      });
      m.ending = ending;
      this.ending.set(ownerRef, ending);
    }
    return m.ending;
  }

  private async endOnce(ownerRef: string, m: HostMount): Promise<void> {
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
    // Only this mount's own files: a newer mount of the owner (none starts while this one ends) keeps its own.
    if (!this.mounts.has(ownerRef)) await rm(m.tokenFile, { force: true });
    const journaled = await readFile(m.pidFile, "utf8").then(
      (t) => (JSON.parse(t) as { pid?: number }).pid,
      () => undefined,
    );
    if (journaled !== undefined && journaled === m.child.pid) await rm(m.pidFile, { force: true });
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

  /**
   * A short command as the Connection's user (the agent's own user on a Host runner), with the environment a Host agent
   * gets: the system `env -i` clears the server's own, then sets the base env (the allowlisted names, the `bwn` folder
   * first on PATH, so the launcher finds its `node` as the agent's does), the workload's HOME and `o.env`.
   */
  async runAsAgent(
    w: Workload,
    cmd: string[],
    o: { env: Record<string, string>; timeoutMs: number },
  ): Promise<RunResult> {
    const env = Object.entries({ ...this.baseEnv(), HOME: w.home, ...o.env }).map(
      ([k, v]) => `${k}=${v}`,
    );
    return this.d.connection.run(["/usr/bin/env", "-i", ...env, ...cmd], {
      timeoutMs: o.timeoutMs,
    });
  }

  /** The server-address probe (spec §9.3): `curl` through the Connection to the address its agents use. */
  async probeServer(o: { serverId: string }): Promise<ServerProbe> {
    const endpoint = this.d.connection.serverEndpoint();
    const url = `${listenerUrlOf(endpoint)}/api/status`;
    const r = await this.d.connection.run(["/usr/bin/curl", "-sS", "--max-time", "10", url], {
      timeoutMs: 15_000,
    });
    if (r.code !== 0 || r.timedOut) return "unreachable";
    try {
      const body = JSON.parse(r.stdout) as { serverId?: unknown };
      if (typeof body.serverId !== "string") return "unreachable";
      return body.serverId === o.serverId ? "match" : "different";
    } catch {
      return "unreachable";
    }
  }

  /** The per-runner harness probe is spec §12.3's (PR5): not answered here yet. */
  async probeHarness(_h: HarnessId, _image?: string): Promise<ProbeResult> {
    return { ok: false, reason: "The harness isn't probed on this runner yet." };
  }

  /**
   * The runner page's rows (spec §13.3): FUSE mounts, mindmount at the pinned version and one row per harness, then
   * the server address (spec §9.3). This machine writes its own `bwn` launcher and is the server's own machine, so
   * `bwn` and glibc are an SSH Host's rows (S3).
   */
  async check(): Promise<RunnerCheck[]> {
    const rows: RunnerCheck[] = [];
    if (this.d.installs) {
      const c = this.d.connection;
      rows.push(
        await fuseMountsCheck(c, this.d.fusermountBin ?? FUSERMOUNT3, this.d.machine),
        await mindmountCheck(c, this.d.drive.mindmountBin),
        ...(await harnessChecks(c, this.d.installs.harnesses, this.d.installs.user)),
      );
    }
    if (this.d.serverId)
      rows.push(
        await serverAddressCheck(
          { isolation: this },
          { serverId: await this.d.serverId(), image: "" },
        ),
      );
    return rows;
  }
}

/** The token file at 0600, replaced atomically so the mount never reads half a token. */
function writeTokenFileSync(file: string, token: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, token, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}
