import type { AgentRuntimeSpec, Transport } from "@brownie/harness";
import type { HarnessId } from "@brownie/shared";
import type { ContainerManager } from "../../runtime/docker/containers.ts";
import { dockerTransport } from "../../runtime/docker/exec-transport.ts";
import { peekSysbox } from "../../runtime/docker/sysbox.ts";
import type { WorkspaceHosts } from "../../runtime/workspace-host.ts";
import { agentWorkdir, dockerDataDir, toolsDir } from "../../workspace/paths.ts";
import type {
  IsolationCapabilities,
  ProbeResult,
  RunnerCheck,
  RunnerConnection,
  RunnerIsolation,
  StopResult,
  Workload,
  WorkloadInfo,
  WorkloadRef,
  WorkloadSpec,
} from "../types.ts";

/** The container user's home (the entrypoint's privilege drop, images/base/entrypoint.sh). */
const CONTAINER_HOME = "/home/agent";
export const NO_DOCKER_CLIENT = "This runner's Docker Engine isn't reachable.";

/**
 * Docker isolation (spec §5.4, §11): today's Docker runtime. One container per workspace owner (`ContainerManager`),
 * the harness through a hijacked exec (`dockerTransport`), and the workspace's live processes (`WorkspaceHosts`, B1):
 * every container operation of an owner runs in its chain (Q72).
 */
export class DockerIsolation implements RunnerIsolation {
  readonly kind = "docker" as const;

  constructor(
    private readonly d: {
      connection: RunnerConnection;
      /** The one ContainerManager of the server (never a second one). */
      containers: ContainerManager;
      hosts: WorkspaceHosts;
      brownieHome: string;
      /** A workspace owner's ref by its id; undefined for an agent this database doesn't know. */
      refOf: (ownerId: string) => Promise<string | undefined>;
      /** `dockerTransport`'s per-harness and per-agent reads (the comm terminate checks, the home scrub, the owner). */
      transport: Pick<
        Parameters<typeof dockerTransport>[0],
        "commOf" | "homeScrubOf" | "ownerOf"
      > & {
        /** The harness binary inside the container (the adapter's `binary.docker`). */
        binOf: (harnessId: HarnessId) => string;
      };
    },
  ) {}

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

  /**
   * `ContainerManager.ensure` in the owner's container chain (Q72): create or re-create by spec hash, start, ready marker.
   * While another process of the workspace runs, a spec change keeps the running container (Q66).
   */
  async ensure(w: WorkloadSpec, signal: AbortSignal): Promise<Workload> {
    signal.throwIfAborted();
    const { image, mounts } = w;
    if (!image) throw new Error("a Docker workload was ensured without its image");
    if (!mounts) throw new Error("a Docker workload was ensured without its checked mounts");
    const { hosts, containers, brownieHome } = this.d;
    const container = await hosts.containerOp(w.ownerId, () =>
      containers.ensure({
        agentId: w.ownerId,
        ref: w.ownerRef,
        othersLive: hosts.othersLive(w.ownerId, w.agentId),
        image,
        mounts: mounts.mounts,
        mountCheck: mounts.check,
        toolsDir: toolsDir(brownieHome, w.ownerRef),
        dockerInside: w.dockerInside,
        ...(w.dockerInside === "on"
          ? { dockerDataDir: dockerDataDir(brownieHome, w.ownerRef) }
          : {}),
      }),
    );
    const cwd = agentWorkdir(brownieHome, w.ownerRef);
    return {
      ownerId: w.ownerId,
      ownerRef: w.ownerRef,
      cwd,
      driveRoot: cwd,
      home: CONTAINER_HOME,
      containerId: container.containerId,
      container,
    };
  }

  /**
   * The harness through one hijacked exec in the workload's container (spec §11.3, §12.1), as the adapter's in-container
   * binary. A workload with no container fails the start closed, with no exec.
   */
  transport(w: Workload, spec: AgentRuntimeSpec, args: string[]): Transport {
    const docker = this.d.connection.docker();
    if (!docker) throw new Error(NO_DOCKER_CLIENT);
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
   * the owner's container (bounded `stop({t: 5})`, never removed), which kills everything in it, background shells
   * included. While another process of the workspace runs, nothing is stopped (undefined); the stop runs in the owner's
   * chain and is skipped if a sibling acquired between the release and the stop (Q72). Without `agentId` (a
   * reconcile's stop, no process leaving) the container is stopped in the owner's chain only if no process of the
   * workspace is live when it runs (a hibernated owner's session may run in it). A listed one (`listedId`) is stopped
   * by its id. A Docker error throws: the caller makes the agent `stop_failed`, keeping its slot.
   */
  async stop(owner: WorkloadRef, agentId?: string): Promise<StopResult> {
    const { hosts, containers } = this.d;
    const { listedId } = owner;
    const stop = listedId
      ? async () => {
          await containers.stopListed(listedId);
          return true;
        }
      : () => containers.stopIfRunning(owner.ownerId, owner.ownerRef);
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
   * S7 §8 step 4 (termination): stops the owner's container when it runs (bounded `stop({t: 5})`, so its processes
   * get their graceful stop), then removes it, each step bounded; `{ container: "removed" }` when there was one. This is
   * today's termination path, kept as it was: a remove is never a force-remove unless asked. `force` (spec §9.6, the
   * last resort after a failed stop) force-removes it (Docker kills it first), and counts as removed even when none was
   * left. With `agentId` that process leaves the workspace's count, and the container is removed only once no other
   * process runs in it, re-checked in the owner's chain when it runs (Q72); undefined when it was left for them. A
   * listed one (`listedId`, boot's leftover of a terminated agent) is force-removed by its id.
   */
  async remove(
    owner: WorkloadRef,
    o: { agentId?: string; force?: true } = {},
  ): Promise<StopResult> {
    const { hosts, containers } = this.d;
    const { listedId } = owner;
    const remove = async () => {
      if (listedId) {
        await containers.removeListed(listedId);
        return true;
      }
      if (!o.force) return containers.remove(owner.ownerId, owner.ownerRef);
      await containers.forceRemove(owner.ownerId, owner.ownerRef);
      return true;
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
   * Every container labelled with an agent id this database knows (spec §5.7 step 2). A container of another server
   * or of a deleted agent is left out, as boot leaves it alone. Throws when Docker can't be listed (bounded).
   */
  async list(): Promise<WorkloadInfo[]> {
    const listed = await this.d.containers.listOurs();
    const known = await Promise.all(
      listed.map(async (c) => {
        const ownerRef = await this.d.refOf(c.agentId);
        return ownerRef === undefined
          ? []
          : [
              {
                ownerId: c.agentId,
                ownerRef,
                listedId: c.id,
                running: c.running,
                complete: true as const,
              },
            ];
      }),
    );
    return known.flat();
  }

  /** None: the image supplies its own PATH and HOME, where the bundle's `bwn` is already first. */
  baseEnv(): Record<string, string> {
    return {};
  }

  /** The per-runner harness probe is spec §12.3's (PR5): not answered here yet. */
  async probeHarness(_h: HarnessId, _image?: string): Promise<ProbeResult> {
    return { ok: false, reason: "The harness isn't probed on this runner yet." };
  }

  /** The runner page's checks are spec §13.3's (S1, S2, PR8): none for This machine yet. */
  async check(): Promise<RunnerCheck[]> {
    return [];
  }
}
