import type { Duplex } from "node:stream";
import type { AgentRuntimeSpec, Transport } from "@brownie/harness";
import type { HarnessId, IsolationCapabilities } from "@brownie/shared";
import type { DockerClient } from "../runtime/docker/client.ts";
import type { EnsureResult } from "./isolation/docker/agent-container.ts";
import type { DockerInsideMode } from "./isolation/docker/container-spec.ts";
import type { VolumeUsage } from "./isolation/docker/volumes.ts";

export type ConnectionState =
  | { state: "ready" }
  | { state: "unreachable"; reason: string }
  | { state: "unavailable"; reason: string };
export type RunResult = { code: number | null; stdout: string; stderr: string; timedOut?: true };
export type ServerEndpoint =
  | { kind: "unix"; path: string }
  /** `url`: a typed server address as typed (its scheme and path), which an agent uses instead of `http://host:port`. */
  | { kind: "tcp"; host: string; port: number; url?: string };
export type WorkloadRef = {
  ownerId: string;
  ownerRef: string;
  /**
   * A workload `list` returned: `stop` and `remove` act on exactly that one, found by its own id (Docker: the container,
   * whatever its name), as boot's leftover pass does. Absent, the owner's workload is looked up as usual.
   */
  listedId?: string;
};
export type WorkloadSpec = WorkloadRef & {
  /** The process starting in the workload (B1: a session runs in its owner's workload). */
  agentId: string;
  image?: string;
  dockerInside: DockerInsideMode;
  env: Record<string, string>;
  driveToken: string;
};
/** `home` is the runner user's home (Docker `/home/agent`, Host the host user's): what a rule's `~/` means there. */
export type WorkloadPaths = {
  cwd: string;
  driveRoot: string;
  bwn: string;
  home: string;
  /** Only an SSH Host's: the SSH user's real home (the one `.brownie/homes` lives in), which `home` is not. */
  realHome?: string;
};
export type Workload = WorkloadRef & {
  cwd: string;
  driveRoot: string;
  home: string;
  containerId?: string;
  /** Docker: what ensuring the container found (created or kept, its image, harness versions, Docker inside). */
  container?: EnsureResult;
};
/** What a stop or remove did, recorded as the agent's `cleanup` event; undefined when it did nothing. */
export type StopResult =
  | { killedProcesses?: number; container?: "stopped" | "removed" }
  | undefined;
/**
 * A harness process's tree as the journal keeps it (pids with start times, spec §12; an SSH Host's with their names
 * too): what a later reap may signal.
 */
export type ProcessTree = {
  proc: { pid: number; start: string; comm?: string };
  descendants: { pid: number; start: string; comm?: string }[];
};
/**
 * A workload `list` returned. `listedId` names what was listed of it (Docker: its agent container); absent, only the
 * leftover pieces of a removal that stopped part-way were (Docker: a sidecar or a volume), and `remove` takes them.
 */
export type WorkloadInfo = WorkloadRef & { running: boolean; complete: true };
export type RunnerCheck = {
  id: string;
  /** The check's name (design C4): it leads the row; `title` is the name only when the row passed. */
  name: string;
  status: "ok" | "warning" | "failed";
  title: string;
  fix?: string;
  command?: string;
  /** Text after the command, on the same line ("(again after each reboot)"). */
  commandNote?: string;
  /** A docs link after the fix (the hardening page, how to install Sysbox). */
  link?: { text: string; url: string };
};
/** What reaching Brownie from a runner found (runners spec §9.3): the right server, another one, or none. */
export type ServerProbe = "match" | "different" | "unreachable";
export type ProbeResult = { ok: true; version: string } | { ok: false; reason: string };

/** The server and the runner a browser container or profile volume belongs to (its labels, spec §11). */
export type BrowserOwner = { serverId: string; runnerId: string };
/** Where a browser container runs on its runner (spec §11): the network it joins, and whether 9410 is published. */
export type BrowserPlacement = { network: string; publish: boolean };
/**
 * A browser's forwarder as the server reaches it (spec §11): its address as the runner's machine sees it (the
 * container's address on its network and 9410, or 127.0.0.1 and the published port), and a new stream to it through
 * the runner's Connection.
 */
export type ForwarderAddress = { host: string; port: number; connect(): Promise<Duplex> };

/**
 * The built-in browser for a runner's agents (spec §11): its container and volumes live on this runner's own Docker,
 * and the server reaches its forwarder through this runner's Connection. The browser's state machine (the lazy start,
 * the holds, the graceful close) is `BrowserManager`'s; this is what differs per runner.
 */
export interface RunnerBrowser {
  /** This runner's Docker Engine, where the browser's container and volumes are made. Throws when it has none. */
  docker(): DockerClient;
  /**
   * The server and this runner: every browser container and profile volume made here carries both as labels
   * (`io.brownie.server`, `io.brownie.runner`), and every remove and listing matches both, so a cleanup for a former
   * runner, or another server on the same Docker, never touches a browser that has the same name.
   */
  identity(): Promise<BrowserOwner>;
  /**
   * Runs `start` (the browser container's create, join and start) with the network it runs on made and held: a Docker
   * agent's own network, made with its /28 first when the agent is stopped, in the owner's container chain, so no stop
   * frees it before the browser runs (spec §11); or this machine's Host browsers' network.
   */
  ensure<T>(
    owner: WorkloadRef,
    signal: AbortSignal,
    start: (placement: BrowserPlacement) => Promise<T>,
  ): Promise<T>;
  /**
   * The owner's browser stopped (a sleep, a remove, an exit): a Docker agent's network and its /28 go when neither the
   * agent's container nor any of its browsers runs (spec §11). Never throws: a failure is logged, and the next stop or
   * reconcile frees them.
   */
  stopped(owner: WorkloadRef): Promise<void>;
  /** A running browser container's forwarder; undefined when it has no address (not running). */
  forwarder(containerId: string): Promise<ForwarderAddress | undefined>;
  /**
   * Whether the browser can run here (spec §11, `browserSupport`): this runner's Docker is asked (a rootless one
   * can't), and this machine's Host also refuses a server running as root. Throws when the Docker doesn't answer.
   */
  support(): Promise<BrowserSupport>;
}

/** Where the built-in browser can't run: a rootless Docker, or (this machine's Host) a server running as root. */
export type BrowserSupport = { ok: true } | { ok: false; reason: "rootless" | "root" };

/** How the server reaches a runner's machine. One per runner, kept open while the server runs. */
export interface RunnerConnection {
  readonly kind: "this_machine" | "ssh";
  /** Reachability, published as the runner's status; "unreachable" makes waking fail. */
  readonly state: ConnectionState;
  onState(fn: (s: ConnectionState) => void): () => void;
  /**
   * A process on the machine as the connection's user: a byte pipe (the harness `Transport`). `ref` names an SSH
   * process's pid file (`~/.brownie/run/<ref>.pid`); this machine has no pid file and ignores it.
   */
  spawn(cmd: string[], o: { env: Record<string, string>; cwd: string; ref?: string }): Transport;
  /** A short command, collected (probes, checks, reap). Bounded by a timeout. */
  run(cmd: string[], o?: { stdin?: string; timeoutMs?: number }): Promise<RunResult>;
  /**
   * A file of the machine itself, as text (`/proc/net/route`, a container's `/proc/<pid>/uid_map`): this machine
   * reads it directly, an SSH machine with `/bin/cat` through `run`. Throws when it can't be read.
   */
  readFile(path: string): Promise<string>;
  /** The machine's Docker Engine API (dockerode), or undefined when it has none or the user can't reach it. */
  docker(): DockerClient | undefined;
  /** A TCP stream to an address as the machine sees it (browser CDP). */
  connectTcp(host: string, port: number): Promise<Duplex>;
  /** Where the runner's agents reach the agent listener: a socket path or address on that machine. */
  serverEndpoint(): ServerEndpoint;
  close(): Promise<void>;
}

/** What the Isolation can do, read by callers instead of kind checks (shared with the web's runner payloads). */
export type { IsolationCapabilities };

/** How agents are isolated on a Connection. Owns every workload operation. */
export interface RunnerIsolation {
  readonly kind: "host" | "docker";
  readonly capabilities: IsolationCapabilities;
  /**
   * Whether this runner's agents can have the built-in browser (spec §11): absent where the Isolation has none
   * (`capabilities.browser` false).
   */
  browserSupport?(): Promise<BrowserSupport>;
  /**
   * Where an owner's workload works and sees the drive, known before `ensure` (the start writes the instructions and
   * config with these paths first): the same values `ensure` returns as `cwd` and `driveRoot`. `bwn` is the absolute
   * `bwn` its processes run (spec §12.4: the image's, or the host's launcher).
   */
  paths(ownerRef: string): WorkloadPaths;
  /**
   * The check-and-pull before a start (spec §11.2): pulls the image on this runner's own Docker only when it is missing
   * there. Absent where the runner takes no image to pull.
   */
  ensureImage?(ref: string, signal: AbortSignal): Promise<void>;
  /**
   * The bytes the owner's workload volume holds on this runner's own Docker (spec §8.1); null when it has none. Absent
   * where the workload has no volume.
   */
  volumeUsage?(ownerRef: string): Promise<VolumeUsage>;
  /** Home, network, drive mount and container (or folder and mount process); idempotent; ready to exec. */
  ensure(w: WorkloadSpec, signal: AbortSignal): Promise<Workload>;
  /** The harness process in a ready workload (Docker: hijacked exec; Host: a spawned process). */
  transport(w: Workload, spec: AgentRuntimeSpec, args: string[]): Transport;
  /**
   * The workload stops: every process in it ends, the mount detaches. The home is kept. With `agentId`, that process
   * left: Host reaps its journal; Docker counts it out of the workspace, and only the last one out stops the container.
   */
  stop(owner: WorkloadRef, agentId?: string): Promise<StopResult>;
  /**
   * After a `stop`: whether the owner's drive mount has ended here, once an end that is under way is over. False when it
   * still runs or that isn't known. Absent where `stop` itself answers only then (Docker).
   */
  mountEnded?(owner: WorkloadRef): Promise<boolean>;
  /**
   * Terminate or move: stop, then delete what Brownie made for the workload (an owned home, Docker-inside data,
   * browser profile, share folder, network); a "user" home is never touched. With `agentId`, that process left, and
   * only the last one out removes it (B1), as for `stop`. `force` is the last resort after a stop that failed: Docker
   * force-removes the container, which ends every process in it; an isolation with nothing stronger than its stop
   * returns undefined (nothing removed).
   */
  remove(owner: WorkloadRef, o?: { agentId?: string; force?: true }): Promise<StopResult>;
  /**
   * The workload moved to another runner while this one couldn't be reached (spec §6.6): whatever the server still
   * does for it here (Docker: its token writes) stops, with no call to the runner. Absent where nothing runs for it.
   */
  forget?(owner: WorkloadRef): void;
  /**
   * The registry dropped or rebuilt the runner, or the server shuts down: whatever the isolation keeps running in this
   * process (Docker: its token writes and mount checks, its Connection listener; SSH Host: its mounts) stops. The
   * registry waits for it before it closes the runner's Connection. Absent where nothing runs.
   */
  dispose?(): void | Promise<void>;
  /**
   * A workload the reconcile lists as not running, stopped by something else than Brownie (a crash, a daemon restart, a
   * reboot), gives back what it holds only while it runs (Docker: its network and /28, spec §9.4). Absent where it holds
   * nothing such.
   */
  freeStopped?(owner: WorkloadRef): Promise<void>;
  /**
   * The harness process's tree right now, for the journal, so `stop` can reap what a dead process left (Host, spec
   * §12). `harnessPid` is the local process's pid (undefined for a process on another machine); `ref` the spec's ref,
   * which names an SSH process's pid file. Undefined when there is no tree to take (a local process with no pid).
   * Absent where stopping the workload ends every process in it (Docker), and where the processes aren't Brownie's to
   * track (a test's fake driver).
   */
  snapshot?(harnessPid: number | undefined, ref: string): Promise<ProcessTree | undefined>;
  /**
   * This server's workloads as the runner has them (boot and reconnect reconcile, the terminate sweep), a workload a
   * removal left part of included. Throws unless the listing is complete.
   */
  list(): Promise<WorkloadInfo[]>;
  /**
   * A short command as the agent, in a ready workload, with `env` over the workload's fixed system PATH: the start's
   * server-address check (`bwn status --server-id`). A command that outlasts `timeoutMs` ends with `timedOut`.
   */
  runAsAgent(
    w: Workload,
    cmd: string[],
    o: { env: Record<string, string>; timeoutMs: number },
  ): Promise<RunResult>;
  /**
   * Whether the Brownie server with this id answers where this runner's agents reach it (runners spec §9.3), asked
   * the way an agent would: Docker, from a throwaway container on a probe network through the relay (`image` is
   * the one it runs); Host, with `curl` through the Connection. Throws when the probe itself couldn't run.
   */
  probeServer(o: { serverId: string; image: string }): Promise<ServerProbe>;
  /** The harness binary's version on this runner. */
  probeHarness(h: HarnessId, image?: string): Promise<ProbeResult>;
  /**
   * The env a harness process starts from, before what Brownie sets for the agent (`buildAgentEnv` keeps only the
   * allowlisted names): Host, the server's own allowlisted names with the `bwn` folder first on PATH; Docker, none
   * (the image supplies its own).
   */
  baseEnv(): Record<string, string>;
  /** The built-in browser for an agent of this runner; present iff capabilities.browser. */
  readonly browser?: RunnerBrowser;
  /** The add/check list for the runner page. */
  check(): Promise<RunnerCheck[]>;
}

export interface Runner {
  readonly id: string;
  readonly name: string;
  readonly connection: RunnerConnection;
  readonly isolation: RunnerIsolation;
}
