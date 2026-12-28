import type { AgentRuntimeSpec, Transport } from "@brownie/harness";
import type { HarnessId } from "@brownie/shared";
import { AgentStartError } from "../../agents/errors.ts";
import { DockerRunnerBrowser } from "../../browser/runner-browser.ts";
import { isBrowserOf } from "../../browser/spec.ts";
import { MOUNT_FAILED, mountConfigToml } from "../../drive/mount-config.ts";
import type { DriveTokens } from "../../drive/tokens.ts";
import type { DockerClient } from "../../runtime/docker/client.ts";
import { dockerTransport } from "../../runtime/docker/exec-transport.ts";
import { peekSysbox } from "../../runtime/docker/sysbox.ts";
import type { WorkspaceHosts } from "../../runtime/workspace-host.ts";
import { withTimeout } from "../../with-timeout.ts";
import {
  fuseCheck,
  lanCheck,
  serverAddressCheck,
  sharedRootCheck,
  storagePrivateCheck,
  sysboxCheck,
} from "../checks.ts";
import type {
  BrowserOwner,
  BrowserSupport,
  IsolationCapabilities,
  ProbeResult,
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
import type { ContainerManager } from "./docker/agent-container.ts";
import {
  AGENT_GID,
  AGENT_HOME,
  AGENT_SYSTEM_PATH,
  AGENT_UID,
  AGENT_USER,
  DRIVE_ROOT,
  IMAGE_BWN,
  LABEL_SERVER,
  LABEL_WORKLOAD_OF,
  mapThrough,
  ROOT_EXEC_ENV,
  type WorkloadNames,
} from "./docker/container-spec.ts";
import { NO_DOCKER_CLIENT } from "./docker/lazy-docker.ts";
import {
  ensureWorkloadNetwork,
  removeWorkloadNetwork,
  type WorkloadSubnets,
} from "./docker/networks.ts";
import { joinRelay, leaveRelay, type RelayInputs } from "./docker/relay.ts";
import { defaultGateway, probeLan, probeServerThroughRelay } from "./docker/server-probe.ts";
import { cleanupShare } from "./docker/share-cleanup.ts";
import {
  ensureSidecar,
  MOUNT_READY_MS,
  mountAnswers,
  mountFailed,
  SIDECAR_STOP_SECONDS,
  waitMounted,
  writeMountToken,
} from "./docker/sidecar.ts";
import { probeStorage } from "./docker/storage-probe.ts";
import {
  ensureVolumes,
  listPieceOwners,
  REMOVE_BOUND_MS,
  removeBrowsers,
  removeVolumes,
  type VolumeUsage,
  volumesOf,
  volumeUsage,
} from "./docker/volumes.ts";

/** The token is rewritten this often while the workload is awake, well inside its hour (spec §7.2). */
export const TOKEN_ROTATE_MS = 30 * 60_000;
/** How often an awake workload's mount is checked; a failed check gets the token written again (spec §7.5). */
export const MOUNT_HEALTH_MS = 10_000;
/** A sidecar stop that hasn't answered within its grace and this much more is reported as failed. */
const SIDECAR_STOP_BOUND_MS = SIDECAR_STOP_SECONDS * 1000 + 10_000;
/** The image's coreutils `timeout`, by absolute path: it bounds an exec Docker itself can't kill (`runAsAgent`). */
const TIMEOUT_BIN = "/usr/bin/timeout";
/** The link from the home to the drive (spec §7.3), made as the agent: relative, so it resolves in the home. */
export const DRIVE_LINK_CMD = ["/bin/ln", "-sfn", ".drive/fs", DRIVE_ROOT];

/** What a Docker runner needs to mount the drive in its workloads (spec §7.5, §9.2). */
export interface DockerDrive {
  tokens: Pick<DriveTokens, "workload">;
  /**
   * The owner's drive generation, the subject of its workload token (spec §6.6), from its row at each call. Throws for
   * an owner that gets no token: archived, terminated or gone (`ownerDriveGeneration`).
   */
  generationOf: (ownerId: string) => Promise<number>;
  /** The mount image (`ghcr.io/mindmount-ai/mindmount:<pinned>`): the sidecar and the cleanup helper. */
  mountImage: string;
}

/** The relay's ends (spec §9.2): the sockets it binds, where its agent half forwards, and the uid:gid it runs as. */
export type RelayEnds = Pick<
  RelayInputs,
  "driveSocket" | "agentSocket" | "serverUid" | "serverGid" | "agentUpstream" | "socketIdentity"
>;

/** The runner's relay (spec §9.2), as `joinRelay` takes it: how agents reach Brownie, and sidecars the drive. */
export interface DockerRelay {
  image: string;
  /** The drive's port on this machine, which the relay reaches over TCP on macOS. */
  drivePort: number;
  /** Read at each ensure: the listener's port is known once it is bound. */
  agentPort: () => number;
  /**
   * Read at each ensure: this machine's are fixed; an SSH runner's are the tunnel's, new at each connect. Throws while
   * they can't be had (an SSH runner not connected, or its tunnel refused).
   */
  ends: () => RelayEnds;
}

/**
 * The runner's own check rows around the Docker rows (spec §13.3): an SSH runner's connection, Linux, Docker and SSH
 * forwarding come before them, its plain-http row after. `before` also says which Docker rows can run after its rows
 * (`rest`): all of them; only those that need no Docker Engine (`run`), when the Docker row failed; or none (not
 * connected, not Linux), and then nothing comes after either.
 */
export interface RunnerChecksAround {
  before(): Promise<{ rows: RunnerCheck[]; rest: "all" | "no_docker" | "none" }>;
  after?(): RunnerCheck[];
}

type Awake = {
  ownerId: string;
  sidecarId: string;
  rotate: NodeJS.Timeout;
  health: NodeJS.Timeout;
};

/**
 * Docker isolation (spec §5.4, §7.5, §8): one workload per workspace owner, made of its volumes (home, downloads, and
 * Docker data when inside), its container (`ContainerManager`) and the drive's mount sidecar. The harness runs
 * through a hijacked exec (`dockerTransport`), and every container operation of an owner runs in its chain
 * (`WorkspaceHosts`, Q72).
 */
export class DockerIsolation implements RunnerIsolation {
  readonly kind = "docker" as const;
  private readonly awake = new Map<string, Awake>();
  /** Unsubscribes the Connection's state listener (`dispose`). */
  private readonly unwatchConnection: () => void;
  /**
   * The tail of each kind of probe: the server-address and LAN probes share one probe network ("network"), and the
   * storage probe's container has one name ("storage"), so each kind runs one at a time.
   */
  private readonly probes = new Map<"network" | "storage", Promise<unknown>>();
  /**
   * The agents' browser on this runner's own Docker (spec §11): a sibling container on the agent's own network, its
   * forwarder reached through the Connection at the container's address (on macOS, at its port published on 127.0.0.1).
   */
  readonly browser: RunnerBrowser;

  constructor(
    private readonly d: {
      connection: RunnerConnection;
      /**
       * The runner's one ContainerManager, on its Docker Engine (an SSH runner's through `lazyDocker`, so it follows
       * each reconnect): it names and labels the workloads.
       */
      containers: ContainerManager;
      hosts: WorkspaceHosts;
      /** Each workload's /28 for its own network (spec §9.4): the database's ledger in production. */
      subnets: WorkloadSubnets;
      /** A workspace owner's ref by its id; undefined for an agent this database doesn't know. */
      refOf: (ownerId: string) => Promise<string | undefined>;
      /** This runner's id (its row's): the runner label of its browsers (spec §11), read when first needed. */
      runnerId: () => Promise<string>;
      /**
       * `dockerTransport`'s per-harness and per-agent reads (the comm terminate checks, the home scrub, its notice and a
       * joined start's refusal, the owner).
       */
      transport: Pick<
        Parameters<typeof dockerTransport>[0],
        "commOf" | "homeScrubOf" | "homeScrubbed" | "customizationRefusal" | "ownerOf"
      > & {
        /** The harness binary inside the container (the adapter's `binary.docker`). */
        binOf: (harnessId: HarnessId) => string;
      };
      /**
       * The drive mount (spec §7.5). Absent (a test whose drive is a fake, with no server to mount), the workload is
       * its volumes and container alone, with no share folder. It needs the relay, whose drive half the sidecar reaches.
       */
      drive?: DockerDrive;
      /**
       * The relay (spec §9.2): each workload's network is joined at its ensure, and left before the network is
       * removed. Absent (a test with no server to reach), the workload has no way to Brownie.
       */
      relay?: DockerRelay;
      log?: { warn: (o: object, msg: string) => void; info?: (o: object, msg: string) => void };
      /** How long a start waits for the mount's status file; default 15 s. */
      mountReadyMs?: number;
      /** The image the runner checks' probe containers run (the server's default agent image). */
      checkImage?: string;
      /** The machine as the check rows name it; default "This machine". */
      machine?: string;
      /**
       * The platform Docker runs on as the server sees it: on macOS Docker runs in a VM (spec §9.4); default
       * `process.platform` (this machine's). An SSH runner's is always Linux.
       */
      platform?: NodeJS.Platform;
      /** The runner's own rows around the Docker rows (an SSH runner's); none on this machine. */
      checks?: RunnerChecksAround;
    },
  ) {
    this.browser = new DockerRunnerBrowser({
      connection: d.connection,
      publish: (d.platform ?? process.platform) === "darwin",
      identity: () => this.browserOwner(),
      hold: (owner, signal, start) => this.holdForBrowser(owner, signal, start),
      release: (owner) => this.d.hosts.containerOp(owner.ownerId, () => this.releaseNetwork(owner)),
    });
    // A Connection that becomes ready again (an SSH runner's reconnect) has new tunnel sockets: the relay follows.
    let ready = d.connection.state.state === "ready";
    this.unwatchConnection = d.connection.onState((s) => {
      const was = ready;
      ready = s.state === "ready";
      if (ready && !was) void this.reconnected();
    });
  }

  /**
   * The Connection is ready again (spec §9.2, §13.4): an SSH runner's reconnect made the tunnel's sockets anew, so the
   * relay's binds of the old ones are stale. For each workload awake here, in its owner's chain, the relay is ensured
   * again (a new spec hash: it is recreated, and listens again on every agent network the old one was on) and joins the
   * workload's network, its listener there made again. Nothing awake, nothing is done: the next start ensures it. A
   * failure is logged; the mount's checks and the next start try again.
   */
  async reconnected(): Promise<void> {
    const relay = this.d.relay;
    if (!relay) return;
    for (const [ownerRef, a] of [...this.awake]) {
      await this.d.hosts
        .containerOp(a.ownerId, async () => {
          if (this.awake.get(ownerRef) !== a) return; // stopped meanwhile
          const names = await this.d.containers.names(ownerRef);
          await this.joinRelay(relay, names.network, AbortSignal.timeout(5 * 60_000));
        })
        .catch((err: unknown) =>
          this.d.log?.warn(
            { err, ref: ownerRef },
            "joining the relay again after a reconnect failed",
          ),
        );
    }
  }

  /**
   * The owner's browser starts on the workload's own network (spec §9.4, §11). In the owner's container chain, as the
   * agent's start makes it: the network on its /28 (made first when the agent is stopped, the same name, so the
   * browser's spec doesn't change), then `start`, which runs the browser container. No stop or reconcile can free the
   * network between the two. The relay isn't joined: the browser needs only egress, and the agent's own start joins it.
   * A `start` that fails gives the network back when nothing else runs on it.
   */
  private async holdForBrowser<T>(
    owner: WorkloadRef,
    signal: AbortSignal,
    start: (network: string) => Promise<T>,
  ): Promise<T> {
    const docker = this.docker();
    const names = await this.d.containers.names(owner.ownerRef);
    const { serverId, sid6 } = await this.d.containers.identity();
    return this.d.hosts.containerOp(owner.ownerId, async () => {
      signal.throwIfAborted();
      await ensureWorkloadNetwork(docker, this.d.subnets, {
        ownerId: owner.ownerId,
        sid6,
        ref: owner.ownerRef,
        name: names.network,
        labels: { [LABEL_SERVER]: serverId, [LABEL_WORKLOAD_OF]: owner.ownerId },
      });
      try {
        return await start(names.network);
      } catch (err) {
        await this.releaseNetwork(owner);
        throw err;
      }
    });
  }

  /** The server and this runner: the labels of this runner's browsers. */
  private async browserOwner(): Promise<BrowserOwner> {
    const [{ serverId }, runnerId] = await Promise.all([
      this.d.containers.identity(),
      this.d.runnerId(),
    ]);
    return { serverId, runnerId };
  }

  /**
   * Whether this runner's Docker can run the browser (spec §11): its daemon is asked, and a rootless one can't. The
   * browser runs as the agent's ids here, so the server's own user doesn't matter. Throws when the Docker doesn't
   * answer.
   */
  browserSupport(): Promise<BrowserSupport> {
    return this.browser.support();
  }

  /** Docker inside follows the Connection's Sysbox reading (peeked: never a daemon call). */
  get capabilities(): IsolationCapabilities {
    const docker = this.d.connection.docker();
    return {
      sandboxed: true,
      image: true,
      dockerInside: docker !== undefined && peekSysbox(docker) === "present",
      browser: true,
      clock: "utc",
      home: "owned",
    };
  }

  private docker(): DockerClient {
    const docker = this.d.connection.docker();
    if (!docker) throw new Error(NO_DOCKER_CLIENT);
    return docker;
  }

  /** The check-and-pull before a start (spec §11.2), on this runner's own Docker. */
  ensureImage(ref: string, signal: AbortSignal): Promise<void> {
    return this.d.containers.ensureImage(ref, signal);
  }

  /** The owner's workload volume on this runner's own Docker (spec §8.1); unmeasured when the runner has no Docker. */
  async volumeUsage(ownerRef: string): Promise<VolumeUsage> {
    const docker = this.d.connection.docker();
    if (!docker) return { bytes: null };
    const { docker: volume } = await this.d.containers.names(ownerRef);
    return volumeUsage(docker, volume, this.d.log ?? { warn: () => {} });
  }

  /** Every agent works in its home, `/home/agent`, sees the drive at `/home/agent/brownie` (spec §7.3) and runs the
   *  image's `bwn` (spec §12.4). */
  paths(_ownerRef: string): WorkloadPaths {
    return { cwd: AGENT_HOME, driveRoot: DRIVE_ROOT, bwn: IMAGE_BWN, home: AGENT_HOME };
  }

  /**
   * The workload, in the owner's container chain (Q72), in the order of spec §7.5: the volumes; the workload's own
   * network on its /28 (spec §9.4; a full pool fails the start with `AGENT_SUBNETS_FULL`); the relay on that network as
   * `brownie:7000` (spec §9.2); the agent container (created or re-created by spec hash, started, answering); then, with
   * the drive, the agent's ids read through the container's `uid_map`/`gid_map`, the sidecar with those ids, the token
   * written into the sidecar,
   * the mount's status waited for (15 s), and the `~/brownie` link made as the agent. While another process of the
   * workspace runs, a spec change keeps the running container (Q66).
   */
  async ensure(w: WorkloadSpec, signal: AbortSignal): Promise<Workload> {
    signal.throwIfAborted();
    const { image } = w;
    if (!image) throw new Error("a Docker workload was ensured without its image");
    const { hosts, containers } = this.d;
    const docker = this.docker();
    const names = await containers.names(w.ownerRef);
    const { serverId, sid6 } = await containers.identity();
    const drive = this.d.drive;
    const container = await hosts.containerOp(w.ownerId, async () => {
      await ensureVolumes(docker, {
        names,
        serverId,
        ownerId: w.ownerId,
        dockerInside: w.dockerInside === "on",
      });
      await ensureWorkloadNetwork(docker, this.d.subnets, {
        ownerId: w.ownerId,
        sid6,
        ref: w.ownerRef,
        name: names.network,
        labels: { [LABEL_SERVER]: serverId, [LABEL_WORKLOAD_OF]: w.ownerId },
      });
      // The relay answers on the workload's network as `brownie:7000` before the agent's first process runs.
      if (this.d.relay) await this.joinRelay(this.d.relay, names.network, signal);
      const c = await containers.ensure({
        agentId: w.ownerId,
        ref: w.ownerRef,
        image,
        names,
        drive: drive !== undefined,
        othersLive: hosts.othersLive(w.ownerId, w.agentId),
        dockerInside: w.dockerInside,
      });
      if (drive) await this.mountDrive(docker, drive, w, names, c.containerId, signal);
      return c;
    });
    return {
      ownerId: w.ownerId,
      ownerRef: w.ownerRef,
      cwd: AGENT_HOME,
      driveRoot: DRIVE_ROOT,
      home: AGENT_HOME,
      containerId: container.containerId,
      container,
    };
  }

  /** Spec §7.5 steps 3-7, once the agent container runs. */
  private async mountDrive(
    docker: DockerClient,
    drive: DockerDrive,
    w: WorkloadSpec,
    names: WorkloadNames,
    containerId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const { serverId } = await this.d.containers.identity();
    if (!this.d.relay) throw new Error("a Docker workload mounts the drive without the relay");
    // The agent's 1000 as the host sees it: the same under runc, shifted under Sysbox's user namespace (check 3.4).
    const { uid, gid } = await this.agentIds(docker, containerId);
    await this.d.containers.ensureImage(drive.mountImage, signal);
    const mountImageId = await docker.imageId(drive.mountImage);
    if (!mountImageId) throw new Error(`The mount image ${drive.mountImage} isn't available.`);
    const sidecarId = await ensureSidecar(docker, {
      imageId: mountImageId,
      names,
      uid,
      gid,
      configToml: mountConfigToml(),
      serverId,
      ownerId: w.ownerId,
      othersLive: this.d.hosts.othersLive(w.ownerId, w.agentId),
      log: { info: (o, msg) => this.d.log?.info?.(o, msg) },
    });
    // The generation is read once: every token this workload gets names the subject it started with, so a move's bump
    // is never minted into a workload left on the old runner (spec §6.6).
    const generation = await drive.generationOf(w.ownerId);
    // A token write that fails at the start is a sidecar whose mount stopped (it exited, or restarts): the start fails
    // with what the mount said, as when it never reports ready.
    await writeMountToken(docker, sidecarId, drive.tokens.workload(w.ownerId, generation)).catch(
      async (err: unknown) => {
        this.d.log?.warn({ err, container: sidecarId }, "writing the drive token failed");
        throw await mountFailed(docker, sidecarId);
      },
    );
    await waitMounted(docker, sidecarId, names.mount, this.d.mountReadyMs ?? MOUNT_READY_MS);
    this.keepAwake(drive, w, sidecarId, generation);
    const link = await docker.execRun(containerId, {
      cmd: DRIVE_LINK_CMD,
      user: AGENT_USER,
      env: ROOT_EXEC_ENV,
    });
    if (link.code !== 0)
      throw new AgentStartError(MOUNT_FAILED, undefined, undefined, "linking ~/brownie failed");
  }

  private async agentIds(
    docker: DockerClient,
    containerId: string,
  ): Promise<{ uid: number; gid: number }> {
    if ((this.d.platform ?? process.platform) !== "darwin") {
      const pid = await docker.containerPid(containerId);
      if (pid > 0 && (await this.sharesUserNamespace(pid)))
        return { uid: AGENT_UID, gid: AGENT_GID };
    }
    const maps = await this.idMaps(docker, containerId);
    return { uid: mapThrough(maps.uidMap, AGENT_UID), gid: mapThrough(maps.gidMap, AGENT_GID) };
  }

  /**
   * Whether the container runs in the user namespace the daemon's own processes are in (an unprivileged LXC, plain runc
   * inside it). Its maps read from in there show the parent namespace's ids, which aren't the agent's: its ids are its own.
   * A link that can't be read, or reads empty, is "no": the maps decide then, identity is never guessed.
   */
  private async sharesUserNamespace(pid: number): Promise<boolean> {
    const link = async (path: string) => {
      const r = await this.d.connection.run(["/usr/bin/readlink", path]).catch(() => undefined);
      return r && r.code === 0 ? r.stdout.trim() : "";
    };
    const target = await link(`/proc/${pid}/ns/user`);
    return target !== "" && target === (await link("/proc/self/ns/user"));
  }

  /**
   * The agent container's user namespace maps, read on the machine at `/proc/<pid>/uid_map` and `gid_map` (this
   * machine directly, SSH with `/bin/cat`): never by a command inside the container, where the agent may be root (Docker
   * inside) and could change what it prints. On macOS the daemon's `/proc` is in Docker's VM and there is no Docker
   * inside, so the maps are read in the container there.
   */
  private async idMaps(
    docker: DockerClient,
    containerId: string,
  ): Promise<{ uidMap: string; gidMap: string }> {
    if ((this.d.platform ?? process.platform) === "darwin")
      return docker.idMapsInContainer(containerId);
    const pid = await docker.containerPid(containerId);
    if (pid <= 0) throw new Error(`The container ${containerId} isn't running.`);
    const { connection } = this.d;
    return {
      uidMap: await connection.readFile(`/proc/${pid}/uid_map`),
      gidMap: await connection.readFile(`/proc/${pid}/gid_map`),
    };
  }

  /** What the relay is made and run with (spec §9.2), for the network it joins. */
  private async relayInputs(relay: DockerRelay): Promise<RelayInputs> {
    const [{ serverId, sid6, prefix }, chainKey] = await Promise.all([
      this.d.containers.identity(),
      this.d.runnerId(),
    ]);
    return {
      sid6,
      prefix,
      serverId,
      chainKey,
      image: relay.image,
      drivePort: relay.drivePort,
      ...relay.ends(),
      agentPort: relay.agentPort(),
      ...(this.d.platform ? { platform: this.d.platform } : {}),
      ...(this.d.log ? { log: this.d.log } : {}),
    };
  }

  /** The relay joins the workload's network (spec §9.2), the relay itself ensured first. */
  private async joinRelay(relay: DockerRelay, network: string, signal: AbortSignal): Promise<void> {
    await joinRelay(this.docker(), { ...(await this.relayInputs(relay)), network, signal });
  }

  /**
   * While the workload is awake: the token is rewritten every 30 min, and the mount is checked every few seconds. A
   * failed check (a restarted sidecar has an empty tmpfs, so its mount has no token) gets the token written again.
   * Every token is minted for `generation`, the one the workload started with, and only while its owner is live.
   */
  private keepAwake(
    drive: DockerDrive,
    w: WorkloadRef,
    sidecarId: string,
    generation: number,
  ): void {
    this.sleep(w.ownerRef);
    // The Connection's client at each tick (an SSH runner's reconnect replaces it); none while it is unreachable, and
    // the tick is skipped: the reconnect's relay and the next check take over.
    const write = async (docker: DockerClient) => {
      try {
        await drive.generationOf(w.ownerId); // only whether the owner still gets one: it may have moved on since
        if (this.awake.get(w.ownerRef) !== awake) return; // stopped or moved away meanwhile
        await writeMountToken(docker, sidecarId, drive.tokens.workload(w.ownerId, generation));
      } catch (err) {
        // The next check tries again; the token in the sidecar still has the rest of its hour.
        this.d.log?.warn({ err, ref: w.ownerRef }, "writing the drive token failed");
      }
    };
    let checking = false;
    const rotate = setInterval(() => {
      const docker = this.d.connection.docker();
      if (docker) void write(docker);
    }, TOKEN_ROTATE_MS);
    const health = setInterval(() => {
      const docker = this.d.connection.docker();
      if (checking || !docker) return;
      checking = true;
      void mountAnswers(docker, sidecarId)
        .then((ok) => (ok ? undefined : write(docker)))
        .finally(() => {
          checking = false;
        });
    }, MOUNT_HEALTH_MS);
    rotate.unref();
    health.unref();
    const awake: Awake = { ownerId: w.ownerId, sidecarId, rotate, health };
    this.awake.set(w.ownerRef, awake);
  }

  /**
   * The workload moved to another runner while this one couldn't be reached (spec §6.6): its token writes and checks
   * stop, with no call to the runner. Its reconcile removes the workload when the runner is back.
   */
  forget(owner: WorkloadRef): void {
    this.sleep(owner.ownerRef);
  }

  /**
   * The registry dropped or rebuilt this runner: no workload gets token writes or mount checks any more, and a
   * reconnect of its Connection is no longer followed.
   */
  dispose(): void {
    this.unwatchConnection();
    for (const ownerRef of [...this.awake.keys()]) this.sleep(ownerRef);
  }

  /** The workload went to sleep: no more token writes or checks. */
  private sleep(ownerRef: string): void {
    const a = this.awake.get(ownerRef);
    if (!a) return;
    clearInterval(a.rotate);
    clearInterval(a.health);
    this.awake.delete(ownerRef);
  }

  /** The workload's sidecar, only when it is this owner's (its label says so). */
  private async sidecarOf(docker: DockerClient, owner: WorkloadRef, names: WorkloadNames) {
    const c = await docker.findContainer(names.mount);
    return c && c.labels[LABEL_WORKLOAD_OF] === owner.ownerId ? c : undefined;
  }

  /** The sidecar stops gracefully (SIGTERM, 30 s), so the mount flushes and detaches (spec §7.5). */
  private async stopSidecar(owner: WorkloadRef): Promise<boolean> {
    this.sleep(owner.ownerRef);
    if (!this.d.drive) return false;
    const docker = this.docker();
    const c = await this.sidecarOf(docker, owner, await this.d.containers.names(owner.ownerRef));
    if (!c?.running) return false;
    await withTimeout(
      docker.stop(c.id, SIDECAR_STOP_SECONDS),
      SIDECAR_STOP_BOUND_MS,
      `Stopping the drive's mount ${c.id} didn't finish within ${SIDECAR_STOP_BOUND_MS / 1000} s.`,
    );
    return true;
  }

  /**
   * Everything of the workload beside its container (spec §8.1, §7.5, §9.4, §11): the sidecar (stopped gracefully first,
   * then removed, bounded), the share folder through the cleanup helper, the browsers of the owner and its sessions
   * (their containers, so the network is left free), the workload's network (its /28 freed), then the volumes, the
   * browser profiles included (with any browser container that holds them). The volumes go last, so a cleanup that failed finds them on the next try and runs again. With no
   * sidecar and no volume, nothing of the workload was ever here: no helper runs (nor its image is pulled).
   */
  private async removeRest(owner: WorkloadRef): Promise<void> {
    const docker = this.docker();
    const names = await this.d.containers.names(owner.ownerRef);
    this.sleep(owner.ownerRef);
    if (this.d.drive) {
      const c = await this.sidecarOf(docker, owner, names);
      if (c) {
        if (c.running)
          await withTimeout(
            docker.stop(c.id, SIDECAR_STOP_SECONDS),
            SIDECAR_STOP_BOUND_MS,
            "stopping the drive's mount timed out",
          ).catch((err: unknown) =>
            // Removed by force below; the cleanup unmounts what a hard kill leaves.
            this.d.log?.warn({ err, ref: owner.ownerRef }, "stopping the drive's mount failed"),
          );
        await withTimeout(
          docker.remove(c.id, { force: true }),
          REMOVE_BOUND_MS,
          `Removing the drive's mount ${c.id} didn't finish within ${REMOVE_BOUND_MS / 1000} s.`,
        );
      }
      const volumes = await Promise.all(volumesOf(names).map((v) => docker.volumeInspect(v)));
      if (c || volumes.some(Boolean)) {
        const { serverId } = await this.d.containers.identity();
        const image = this.d.drive.mountImage;
        await this.d.containers.ensureImage(image, AbortSignal.timeout(5 * 60_000));
        const imageId = await docker.imageId(image);
        if (!imageId) throw new Error(`The mount image ${image} isn't available.`);
        await cleanupShare(docker, { imageId, names, ref: owner.ownerRef, serverId });
      }
    }
    const ours = await this.browserOwner();
    const profiles = await removeBrowsers(docker, { ...ours, ownerId: owner.ownerId });
    await this.removeNetwork(owner, names);
    await removeVolumes(docker, names, ours, profiles);
  }

  /**
   * The workload's network is removed and its /28 freed (spec §9.4), once nothing of it runs: the relay leaves it first
   * (Docker refuses to remove a network the relay is still on), each step bounded.
   */
  private async removeNetwork(owner: WorkloadRef, names: WorkloadNames): Promise<void> {
    const docker = this.docker();
    const [relayOf, chainKey] = await Promise.all([
      this.d.containers.identity(),
      this.d.runnerId(),
    ]);
    await withTimeout(
      leaveRelay(docker, { ...relayOf, chainKey, network: names.network }),
      REMOVE_BOUND_MS,
      `The relay didn't leave the network ${names.network} within ${REMOVE_BOUND_MS / 1000} s.`,
    );
    await withTimeout(
      removeWorkloadNetwork(docker, this.d.subnets, {
        ownerId: owner.ownerId,
        name: names.network,
      }),
      REMOVE_BOUND_MS,
      `Removing the network ${names.network} didn't finish within ${REMOVE_BOUND_MS / 1000} s.`,
    );
  }

  /**
   * The workload's network and /28 go back to the pool (spec §9.4, §11) once neither the agent's container nor any
   * browser of the workload runs, read from Docker when it runs: the agent's container by its name and label, the
   * browsers by theirs (`browser-of`, mounting the workload's home: the owner's and its sessions'). Then the agent's
   * container and each stopped browser leave the network (their next start connects them to the network made again,
   * same name), and the network goes as at a removal. The one place a network is freed short of a removal: the agent's
   * stop, the browser's sleep, remove or exit, and the reconcile all come here. Runs in the owner's container chain (the
   * caller's), so a start of the agent or of a browser never interleaves with it. A failure is logged, never thrown:
   * the owner keeps its /28 until the next stop or reconcile frees it, and its next start uses it.
   */
  private async releaseNetwork(owner: WorkloadRef): Promise<void> {
    try {
      const docker = this.docker();
      const names = await this.d.containers.names(owner.ownerRef);
      if (await this.d.containers.isRunning(owner.ownerId, owner.ownerRef)) return;
      const ours = await this.browserOwner();
      const browsers = (
        await withTimeout(
          docker.listByVolume(names.home),
          REMOVE_BOUND_MS,
          `Listing the browsers of ${owner.ownerRef} didn't finish within ${REMOVE_BOUND_MS / 1000} s.`,
        )
      ).filter((c) => isBrowserOf(c.labels, ours));
      if (browsers.some((c) => c.running)) return;
      const leave = async (what: string, p: Promise<void>) =>
        withTimeout(
          p,
          REMOVE_BOUND_MS,
          `The ${what} didn't leave the network ${names.network} within ${REMOVE_BOUND_MS / 1000} s.`,
        );
      await leave(
        "container",
        this.d.containers.leaveNetwork(
          owner.ownerId,
          owner.ownerRef,
          names.network,
          owner.listedId,
        ),
      );
      for (const c of browsers)
        await leave("browser", docker.networkDisconnect(c.id, names.network));
      await this.removeNetwork(owner, names);
    } catch (err) {
      this.d.log?.warn({ err, ref: owner.ownerRef }, "freeing a stopped workload's network failed");
    }
  }

  /**
   * Reconcile's part for a workload it lists as not running (spec §9.4, §11): one stopped by something else than
   * Brownie (out of memory, a daemon restart, a reboot) gives its network and /28 back unless a browser of it runs. In
   * the owner's chain, and only when no process of the workspace is live when it runs: a start in between keeps both.
   */
  async freeStopped(owner: WorkloadRef): Promise<void> {
    const { hosts } = this.d;
    await hosts.containerOp(owner.ownerId, async () => {
      if (hosts.live(owner.ownerId).size > 0) return;
      await this.releaseNetwork(owner);
    });
  }

  /**
   * The harness through one hijacked exec in the workload's container (spec §11.3, §12.1), as the adapter's in-container
   * binary. A workload with no container fails the start closed, with no exec.
   */
  transport(w: Workload, spec: AgentRuntimeSpec, args: string[]): Transport {
    const docker = this.docker();
    const { binOf, ...reads } = this.d.transport;
    return dockerTransport({
      docker,
      containers: this.d.containers,
      hosts: this.d.hosts,
      ...reads,
    })(
      spec,
      args,
      w.containerId ? { containerId: w.containerId, bin: binOf(spec.harness.id) } : undefined,
    );
  }

  /**
   * Spec §9.2 step 1, §9.6, §11.3: with `agentId`, that process leaves its workspace's count, and the last one out stops
   * the owner's container (bounded `stop({t: 5})`), which kills everything in it, background shells included, then its
   * sidecar (30 s grace), then frees its network and /28 unless its browser runs (spec §9.4, §11; the next `ensure`
   * allocates them again under the same network name). Volumes are kept. A hibernate, an archive, a move and a reconcile's stop all stop here. While another process of the workspace runs, nothing is stopped
   * (undefined); the stop runs in the owner's chain and is skipped if a sibling acquired between the release and the
   * stop (Q72). Without `agentId` (a reconcile's stop, no process leaving) the workload is stopped in the owner's chain
   * only if no process of the workspace is live when it runs. A listed one (`listedId`) is stopped by its id. A Docker
   * error throws: the caller makes the agent `stop_failed`, keeping its slot.
   */
  async stop(owner: WorkloadRef, agentId?: string): Promise<StopResult> {
    const { hosts, containers } = this.d;
    const { listedId } = owner;
    const stop = async () => {
      // First: a stop that fails (the caller makes the agent stop_failed) never leaves the token writes running.
      this.sleep(owner.ownerRef);
      let stopped: boolean;
      if (listedId) {
        await containers.stopListed(listedId);
        stopped = true;
      } else stopped = await containers.stopIfRunning(owner.ownerId, owner.ownerRef);
      // A leftover sidecar that ran with no agent container counts as the workload stopped.
      const sidecarStopped = await this.stopSidecar(owner);
      // The agent's container is stopped: its network and /28 go back to the pool unless its browser still runs
      // (a takeover, an open handoff request), whose own stop frees them then (spec §9.4, §11).
      await this.releaseNetwork(owner);
      return stopped || sidecarStopped;
    };
    let stopped: boolean | undefined;
    if (agentId === undefined)
      stopped = await hosts.containerOp(owner.ownerId, async () =>
        hosts.live(owner.ownerId).size > 0 ? false : stop(),
      );
    else {
      if (hosts.release(owner.ownerId, agentId) > 0) return undefined;
      // Outside the workspace lock: the stop re-checks the count when it runs, so a sibling's start in between keeps it.
      stopped = await hosts.containerStop(owner.ownerId, agentId, stop);
    }
    return stopped ? { container: "stopped" } : undefined;
  }

  /**
   * Terminate or move (spec §8.1): stops the owner's container when it runs (bounded `stop({t: 5})`), removes it, then
   * removes the sidecar, the volumes and the share folder; `{ container: "removed" }` when there was a container. A
   * remove is never a force-remove unless asked. `force` (spec §9.6, the last resort after a failed stop)
   * force-removes the container (Docker kills it first), and counts as removed even when none was left. With `agentId`
   * that process leaves the workspace's count, and the workload is removed only once no other process runs in it,
   * re-checked in the owner's chain when it runs (Q72); undefined when it was left for them. A listed one (`listedId`,
   * boot's leftover of a terminated agent) is force-removed by its id.
   */
  async remove(
    owner: WorkloadRef,
    o: { agentId?: string; force?: true } = {},
  ): Promise<StopResult> {
    const { hosts, containers } = this.d;
    const { listedId } = owner;
    const remove = async () => {
      this.sleep(owner.ownerRef);
      let removed: boolean;
      if (listedId) {
        await containers.removeListed(listedId);
        removed = true;
      } else if (!o.force) removed = await containers.remove(owner.ownerId, owner.ownerRef);
      else {
        await containers.forceRemove(owner.ownerId, owner.ownerRef);
        removed = true;
      }
      await this.removeRest(owner);
      return removed;
    };
    let removed: boolean | undefined;
    if (o.agentId === undefined) removed = await hosts.containerOp(owner.ownerId, remove);
    else {
      if (hosts.release(owner.ownerId, o.agentId) > 0) return undefined;
      removed = await hosts.containerStop(owner.ownerId, o.agentId, remove);
    }
    return removed ? { container: "removed" } : undefined;
  }

  /**
   * This server's workloads (label `io.brownie.server`) whose owner this database knows (spec §6.5): each agent
   * container, by its id; and each owner with no agent container left but a sidecar or a volume of its workload (a
   * removal that failed after the container went), with no `listedId` (running when its sidecar runs), so a reconcile or a terminate
   * sweep removes the rest again (`remove` with `force` finds no container and goes on to the sidecar, the share folder
   * and the volumes). Anything of another server or of a deleted agent is left out, as boot leaves it alone. Throws
   * when any of the listings fails (bounded): a partial listing names nothing.
   */
  async list(): Promise<WorkloadInfo[]> {
    const { serverId } = await this.d.containers.identity();
    const [containers, pieceOwners] = await Promise.all([
      // Each inside an async function: an argument that throws at once must not leave the other's rejection unhandled.
      (async () => this.d.containers.listOurs())(),
      (async () => listPieceOwners(this.docker(), serverId))(),
    ]);
    const withContainer = new Set(containers.map((c) => c.agentId));
    const listed: { ownerId: string; listedId?: string; running: boolean }[] = [
      ...containers.map((c) => ({ ownerId: c.agentId, listedId: c.id, running: c.running })),
      ...pieceOwners
        .filter((o) => !withContainer.has(o.ownerId))
        .map((o) => ({ ownerId: o.ownerId, running: o.running })),
    ];
    const known = await Promise.all(
      listed.map(async (w): Promise<WorkloadInfo[]> => {
        const ownerRef = await this.d.refOf(w.ownerId);
        return ownerRef === undefined ? [] : [{ ...w, ownerRef, complete: true }];
      }),
    );
    return known.flat();
  }

  /**
   * A short exec as the agent (uid 1000) in the workload's container, with the agent's system PATH and the given env
   * over it, bounded by `timeoutMs`. Docker can't kill an exec, so the command runs under the image's
   * `/usr/bin/timeout`, which kills it at the same bound: one that outlasts it never stays running in the container.
   */
  async runAsAgent(
    w: Workload,
    cmd: string[],
    o: { env: Record<string, string>; timeoutMs: number },
  ): Promise<RunResult> {
    if (!w.containerId) throw new Error("a Docker workload ran a command without its container");
    const exec = this.docker().execRun(w.containerId, {
      cmd: [TIMEOUT_BIN, "-s", "KILL", `${Math.ceil(o.timeoutMs / 1000)}s`, ...cmd],
      user: AGENT_USER,
      env: [
        AGENT_SYSTEM_PATH,
        `HOME=${w.home}`,
        ...Object.entries(o.env).map(([k, v]) => `${k}=${v}`),
      ],
    });
    const timedOut = Symbol("timeout");
    const r = await Promise.race([
      exec,
      new Promise<typeof timedOut>((resolve) =>
        setTimeout(() => resolve(timedOut), o.timeoutMs).unref(),
      ),
    ]);
    if (r === timedOut) {
      void exec.catch(() => undefined);
      return { code: null, stdout: "", stderr: "", timedOut: true };
    }
    return { code: r.code, stdout: r.stdout, stderr: "" };
  }

  /** The server-address probe (spec §9.3): a throwaway container on the probe network, through the relay. */
  async probeServer(o: { serverId: string; image: string }): Promise<ServerProbe> {
    const run = async () => {
      const { sid6, prefix } = await this.d.containers.identity();
      const relay = this.d.relay;
      return probeServerThroughRelay(this.docker(), {
        serverId: o.serverId,
        sid6,
        prefix,
        image: o.image,
        subnets: this.d.subnets,
        relay: relay ? await this.relayInputs(relay) : undefined,
        ensureImage: (image, signal) => this.d.containers.ensureImage(image, signal),
        ...(this.d.log ? { log: this.d.log } : {}),
      });
    };
    return this.inProbeChain("network", run);
  }

  /** Runs `run` after every probe of its kind before it (`probes`). */
  private inProbeChain<T>(kind: "network" | "storage", run: () => Promise<T>): Promise<T> {
    const result = (this.probes.get(kind) ?? Promise.resolve()).then(run);
    this.probes.set(
      kind,
      result.catch(() => undefined),
    );
    return result;
  }

  /** None: the image supplies its own PATH and HOME, where the baked `bwn` is already on PATH. */
  baseEnv(): Record<string, string> {
    return {};
  }

  /** The per-runner harness probe is spec §12.3's (PR5): not answered here yet. */
  async probeHarness(_h: HarnessId, _image?: string): Promise<ProbeResult> {
    return { ok: false, reason: "The harness isn't probed on this runner yet." };
  }

  /** The machine's default-route gateway, from its `/proc/net/route`; undefined with none, or a table it can't read. */
  private async hostGateway(): Promise<string | undefined> {
    try {
      return defaultGateway(await this.d.connection.readFile("/proc/net/route"));
    } catch (err) {
      this.d.log?.warn({ err }, "reading the route table for the LAN probe failed");
      return undefined;
    }
  }

  /**
   * The runner page's rows, in spec §13.3's order: the runner's own rows first (an SSH runner's connection, Linux,
   * Docker and SSH forwarding; `checks.before`), then FUSE, the shared root, private storage, Sysbox, the server address
   * and the LAN, then its own last rows (an SSH runner's plain http). Nothing runs after a `before` that says none (not
   * connected, not Linux); after a failed Docker row only the rows that need no Docker Engine run (FUSE and the shared
   * root, through `run`). On macOS Docker runs in a VM the Mac's users can't reach: the FUSE, shared root and storage
   * rows describe that VM, so they aren't run, and the LAN row is always the Mac warning (spec §9.4).
   */
  async check(): Promise<RunnerCheck[]> {
    const before = this.d.checks
      ? await this.d.checks.before()
      : { rows: [], rest: "all" as const };
    if (before.rest === "none") return before.rows;
    const { connection } = this.d;
    const machine = this.d.machine ?? "This machine";
    const darwin = (this.d.platform ?? process.platform) === "darwin";
    const withDocker = before.rest === "all";
    const docker = withDocker ? this.docker() : undefined;
    const { serverId, sid6, prefix } = await this.d.containers.identity();
    const image = async () => {
      if (!this.d.checkImage) throw new Error("the runner checks have no probe image");
      return this.d.checkImage;
    };
    const ensureImage = (ref: string, signal: AbortSignal) =>
      this.d.containers.ensureImage(ref, signal);
    const log = this.d.log ? { log: this.d.log } : {};
    const rows = await Promise.all([
      darwin ? undefined : fuseCheck(connection, machine),
      darwin ? undefined : sharedRootCheck(connection, machine),
      darwin || !docker
        ? undefined
        : storagePrivateCheck(
            () =>
              this.inProbeChain("storage", async () =>
                probeStorage(docker, connection, {
                  serverId,
                  sid6,
                  prefix,
                  image: await image(),
                  ensureImage,
                }),
              ),
            machine,
          ),
      docker ? sysboxCheck(docker) : undefined,
      docker
        ? serverAddressCheck({ isolation: this }, { serverId, image: this.d.checkImage ?? "" })
        : undefined,
      docker
        ? lanCheck(
            () =>
              this.inProbeChain("network", async () =>
                probeLan(docker, {
                  serverId,
                  sid6,
                  prefix,
                  image: await image(),
                  subnets: this.d.subnets,
                  hostGateway: await this.hostGateway(),
                  ensureImage,
                  ...log,
                }),
              ),
            { darwin },
          )
        : undefined,
    ]);
    return [
      ...before.rows,
      ...rows.filter((r): r is RunnerCheck => r !== undefined),
      ...(this.d.checks?.after?.() ?? []),
    ];
  }
}
