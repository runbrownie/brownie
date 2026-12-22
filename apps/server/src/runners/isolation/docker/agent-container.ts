import type { HarnessId } from "@brownie/shared";
import type { RuntimeLog } from "../../../agents/agent-runtime.ts";
import { AgentStartError } from "../../../agents/errors.ts";
import type {
  ContainerCreateOptions,
  ContainerInfo,
  DockerClient,
} from "../../../runtime/docker/client.ts";
import { sid6 } from "../../../settings/team-settings.ts";
import { withTimeout } from "../../../with-timeout.ts";
import {
  AGENT_USER,
  containerSpec,
  type DockerInsideMode,
  LABEL_AGENT_ID,
  LABEL_IMAGE,
  LABEL_IMAGE_ID,
  LABEL_SERVER,
  LABEL_SPEC_HASH,
  ROOT_EXEC_ENV,
  type SpecInputs,
  specHash,
  type WorkloadNames,
  workloadNames,
} from "./container-spec.ts";
import { MOUNT_READY_MS } from "./sidecar.ts";

/** Spec §5/§11 timings. */
export const STOP_T_SECONDS = 5;
/** A container stop that hasn't answered by then is reported as failed (it never hangs a job). */
export const STOP_BOUND_MS = STOP_T_SECONDS * 1000 + 10_000;
export const READY_POLL_MS = 200;
export const READY_TIMEOUT_MS = 30_000;
/**
 * How long an `on` start waits for its daemon to answer or the failed marker, once the agent answers: the start's
 * mount wait. Past it, Docker inside reads as unknown (couldn't check), never as failed; the start goes on.
 */
export const DOCKER_INSIDE_WAIT_MS = MOUNT_READY_MS;
/** The image label of an image that carries Docker Engine (T-11 spec §6.7; PR 2 writes it). */
export const DOCKER_ENGINE_LABEL = "io.brownie.docker-engine";
/** Written by the entrypoint when dockerd doesn't come up; the container starts all the same (T-11 proxy C1). */
export const DOCKER_FAILED_MARKER = "/run/brownie/docker-failed";
/**
 * The container has no entrypoint work to wait for (spec §8.2): it is ready once an exec as the agent answers. Every
 * binary is named by absolute path and the PATH is the system's.
 */
export const ANSWER_CHECK = { cmd: ["/usr/bin/true"], user: AGENT_USER, env: ROOT_EXEC_ENV };
/**
 * Docker inside's answer, as the agent (spec §8.3): its daemon answers on the socket the entrypoint gave the agent's
 * group, or the entrypoint marked it failed (`/run/brownie` is a tmpfs, so a marker never outlives a stop; a stale
 * socket left by an earlier start answers nothing).
 */
export const DOCKER_INSIDE_ANSWER_CHECK = {
  cmd: [
    "/bin/sh",
    "-c",
    `/usr/bin/test -e ${DOCKER_FAILED_MARKER} || /usr/bin/env -u DOCKER_HOST -u DOCKER_CONTEXT /usr/bin/docker -H unix:///var/run/docker.sock version >/dev/null 2>&1`,
  ],
  user: AGENT_USER,
  env: ROOT_EXEC_ENV,
};
const LOG_TAIL_LINES = 50;
const LOGS_BOUND_MS = 5_000;
const LIST_BOUND_MS = 10_000;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The image went missing after the pull check (removed meanwhile): the next wake must check and pull again. */
export class ImageMissingError extends AgentStartError {
  constructor(readonly image: string) {
    super(`The image ${image} isn't available locally.`);
    this.name = "ImageMissingError";
  }
}

/**
 * Spec §8.2: the agent container. `Init` is unset (the entrypoint is tini), the pid namespace is Docker's default, the
 * network is the workload's own, and the only mounts are the workload's volumes and its share folder. `Image` is the
 * image id that was hashed (a tag retagged meanwhile can't swap it). Everything but the name and the labels comes from
 * `containerSpec`, which is what the spec hash covers.
 */
export function createOptions(
  i: SpecInputs & {
    name: string;
    image: string;
    agentId: string;
    serverId: string;
    specHash: string;
  },
): ContainerCreateOptions {
  return {
    name: i.name,
    ...containerSpec(i),
    Labels: {
      [LABEL_SERVER]: i.serverId,
      [LABEL_AGENT_ID]: i.agentId,
      [LABEL_SPEC_HASH]: i.specHash,
      [LABEL_IMAGE_ID]: i.imageId,
      [LABEL_IMAGE]: i.image,
    },
  };
}

export interface DockerInsideProbe {
  engine: boolean;
  failed: boolean;
  unknown?: true;
}

export interface EnsureResult {
  containerId: string;
  action: "created" | "recreated" | "started";
  imageId: string;
  /** The image reference the container was created from (its `LABEL_IMAGE`); the running container's own when one is kept. */
  image?: string;
  /** A re-create only: the image reference the replaced container was created from (its `LABEL_IMAGE`), when it had one. */
  previousImage?: string;
  /** Each harness's version from its adapter's `imageLabel`; absent when the image doesn't carry the label. */
  harnessVersions: Partial<Record<HarnessId, string>>;
  /**
   * An `on` start only: whether the image carries the Docker Engine label, and whether dockerd failed to start (the
   * entrypoint's marker, final once seen). `unknown` when neither the daemon nor the marker answered within the wait:
   * Docker inside couldn't be checked, which is never a failure.
   */
  dockerInside?: DockerInsideProbe;
}

/**
 * One container per workspace owner, found by name and labels (no DB column), named and labelled for this server
 * (spec §6.5): `<prefix>-<sid6>-<ref>`, with `io.brownie.server`.
 */
export class ContainerManager {
  private readonly docker: DockerClient;
  private readonly log: RuntimeLog;
  private readonly imageLabels: () => Record<HarnessId, string>;
  private readonly serverId: () => Promise<string>;
  private readonly prefix: string | undefined;
  private readonly shareRoot: string | undefined;
  private readonly dockerInsideWaitMs: number;

  constructor(d: {
    docker: DockerClient;
    log: RuntimeLog;
    /** Every adapter's `binary.imageLabel` by harness id, read per `ensure` (the registry is built after this). */
    imageLabels: () => Record<HarnessId, string>;
    /** The server id (`team_settings.server_id`): its first 6 hex characters name everything, and it labels it all. */
    serverId: () => Promise<string>;
    /** `brownie` in production; a test's own prefix keeps what it creates apart from a live server's. */
    prefix?: string;
    /** The share folders' parent on the runner; `/var/lib/docker/brownie-share` in production. */
    shareRoot?: string;
    /** How long an `on` start waits for its daemon; `DOCKER_INSIDE_WAIT_MS` (the mount wait) by default. */
    dockerInsideWaitMs?: number;
  }) {
    this.imageLabels = d.imageLabels;
    this.docker = d.docker;
    this.log = d.log;
    this.serverId = d.serverId;
    this.prefix = d.prefix;
    this.shareRoot = d.shareRoot;
    this.dockerInsideWaitMs = d.dockerInsideWaitMs ?? DOCKER_INSIDE_WAIT_MS;
  }

  /** Everything this server names for the owner's workload (containers, volumes, share folder, drive network). */
  async names(ref: string): Promise<WorkloadNames> {
    return workloadNames({
      sid6: sid6(await this.serverId()),
      ref,
      ...(this.prefix ? { prefix: this.prefix } : {}),
      ...(this.shareRoot ? { shareRoot: this.shareRoot } : {}),
    });
  }

  /** The name prefix and server id, for what the isolation creates beside the agent container. */
  async identity(): Promise<{ serverId: string; sid6: string; prefix: string }> {
    const serverId = await this.serverId();
    return { serverId, sid6: sid6(serverId), prefix: this.prefix ?? "brownie" };
  }

  /**
   * The numeric `uid:gid` every Docker exec runs as: the agent's own ids from the first process (spec §8.2). Numeric
   * on purpose, so no name lookup inside the image decides it.
   */
  execUser(): string {
    return AGENT_USER;
  }

  /** Pulls only when the image is missing locally, never to update a present tag (spec §11.2). */
  async ensureImage(ref: string, signal: AbortSignal): Promise<void> {
    if ((await this.docker.imageId(ref)) !== undefined) return;
    this.log.info({ image: ref }, "pulling image");
    await this.docker.pull(ref, signal);
  }

  /** Pulls `ref` whether or not it is present: how a moving tag (`:main`) is brought up to date. */
  async pullLatest(ref: string, signal: AbortSignal): Promise<void> {
    await this.docker.pull(ref, signal);
  }

  /** Stops the agent's container when it runs (bounded). True when it was running. */
  async stopIfRunning(agentId: string, ref: string): Promise<boolean> {
    const c = await this.ours(agentId, ref);
    if (!c?.running) return false;
    await this.boundedStop(c.id);
    return true;
  }

  /**
   * Makes the agent's container exist with the current spec, running and ready. The volumes must exist (the isolation
   * creates them first). With `drive`, the share folder is bound at `/home/agent/.drive` (spec §7.5).
   */
  async ensure(i: {
    agentId: string;
    ref: string;
    image: string;
    names: WorkloadNames;
    drive: boolean;
    dockerInside?: DockerInsideMode;
    /**
     * Another process of the workspace runs in the container (B1, tech-lead ruling Q66): a spec change doesn't re-create
     * a running container under it. This start uses the container as it is; the first start with no other process
     * re-creates it.
     */
    othersLive?: boolean;
  }): Promise<EnsureResult> {
    const dockerInside = i.dockerInside ?? "off";
    const imageId = await this.docker.imageId(i.image);
    if (imageId === undefined) throw new ImageMissingError(i.image);

    const inputs: SpecInputs = { imageId, names: i.names, dockerInside, drive: i.drive };
    const hash = specHash(inputs);
    const name = i.names.container;
    let existing = await this.ours(i.agentId, i.ref);
    let action: EnsureResult["action"] = "started";
    // What the container actually runs: the new image's, unless a running container is kept across a spec change.
    let runImageId = imageId;
    let runImage = i.image;
    let previousImage: string | undefined;
    if (existing && existing.labels[LABEL_SPEC_HASH] !== hash && i.othersLive && existing.running) {
      this.log.info(
        { container: existing.id, ref: i.ref },
        "container spec changed; another process of the workspace runs, so the running container is kept",
      );
      runImageId = existing.labels[LABEL_IMAGE_ID] ?? imageId;
      runImage = existing.labels[LABEL_IMAGE] ?? i.image;
    } else if (existing && existing.labels[LABEL_SPEC_HASH] !== hash) {
      this.log.info({ container: existing.id, ref: i.ref }, "re-creating container (spec changed)");
      previousImage = existing.labels[LABEL_IMAGE];
      await this.boundedStop(existing.id);
      await this.docker.remove(existing.id);
      existing = undefined;
      action = "recreated";
    }

    let id: string;
    let running: boolean;
    if (existing) {
      id = existing.id;
      running = existing.running;
    } else {
      id = await this.docker.create(
        createOptions({
          ...inputs,
          name,
          image: i.image,
          agentId: i.agentId,
          serverId: await this.serverId(),
          specHash: hash,
        }),
      );
      running = false;
      if (action !== "recreated") action = "created";
      this.log.info({ container: id, ref: i.ref, imageId }, `container ${action}`);
    }

    if (!running) {
      // A stop took the container off its network and removed it (runners spec §9.4); the caller made it again.
      if (existing && !(i.names.network in (await this.docker.containerNetworks(id))))
        await this.docker.networkConnect(id, i.names.network);
      await this.docker.start(id);
    }
    await this.waitReady(id, name, { check: ANSWER_CHECK, timeoutMs: READY_TIMEOUT_MS });

    const harnessVersions: Partial<Record<HarnessId, string>> = {};
    for (const [harness, label] of Object.entries(this.imageLabels()) as [HarnessId, string][]) {
      const version = await this.docker.imageLabel(runImageId, label);
      if (version) harnessVersions[harness] = version;
    }
    const dockerInsideProbe =
      dockerInside === "on" ? await this.dockerInsideProbe(runImageId, id) : undefined;
    return {
      containerId: id,
      action,
      imageId: runImageId,
      image: runImage,
      ...(action === "recreated" && previousImage ? { previousImage } : {}),
      harnessVersions,
      ...(dockerInsideProbe ? { dockerInside: dockerInsideProbe } : {}),
    };
  }

  /**
   * T-11 §6.7: an `on` container's Docker state once the agent answers. The engine label says the image can run
   * dockerd; only then is its daemon waited for, as the agent, until it answers on the socket or the entrypoint's failed
   * marker is there, bounded by `DOCKER_INSIDE_WAIT_MS`. The marker (one exec as root) is final. A wait that runs out,
   * or a marker check that doesn't answer, is unknown: Docker inside couldn't be checked, and the start goes on.
   */
  private async dockerInsideProbe(imageId: string, id: string): Promise<DockerInsideProbe> {
    const engine = Boolean(await this.docker.imageLabel(imageId, DOCKER_ENGINE_LABEL));
    if (!engine) return { engine, failed: false };
    const unknown = { engine, failed: false, unknown: true } as const;
    if (!(await this.answers(id, DOCKER_INSIDE_ANSWER_CHECK, this.dockerInsideWaitMs)))
      return unknown;
    try {
      const r = await withTimeout(
        this.docker.execRun(id, {
          cmd: ["/usr/bin/test", "-f", DOCKER_FAILED_MARKER],
          user: "root",
          env: ROOT_EXEC_ENV,
        }),
        READY_TIMEOUT_MS,
        "the Docker inside check timed out",
      );
      return { engine, failed: r.code === 0 };
    } catch (err) {
      this.log.warn({ container: id, err }, "the Docker inside check didn't answer");
      return unknown;
    }
  }

  /** Polls `check` until it exits 0 (true) or `timeoutMs` passes (false); each exec is bounded by the time left. */
  private async answers(
    id: string,
    check: { cmd: string[]; user: string; env: string[] },
    timeoutMs: number,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const left = Math.max(0, deadline - Date.now());
      const ok = await withTimeout(this.docker.execRun(id, check), left, "timed out").then(
        (r) => r.code === 0,
        () => false,
      );
      if (ok) return true;
      if (Date.now() >= deadline) return false;
      await sleep(READY_POLL_MS);
    }
  }

  /** Stops (never removes: unarchive must keep working) the agent's container. A missing or stopped one is fine. */
  async stop(agentId: string, ref: string): Promise<void> {
    await this.stopIfRunning(agentId, ref);
  }

  /**
   * The last resort when a stop failed twice (spec §9.6, Restart of a `stop_failed` agent): force-remove the agent's
   * container (Docker kills it first). Bounded like a stop. A missing container is fine.
   */
  async forceRemove(agentId: string, ref: string): Promise<boolean> {
    const c = await this.ours(agentId, ref);
    if (!c) return false;
    await withTimeout(
      this.docker.remove(c.id, { force: true }),
      STOP_BOUND_MS,
      `Removing container ${c.id} didn't finish within ${STOP_BOUND_MS / 1000} s.`,
    );
    this.log.warn({ container: c.id, ref }, "container removed after its stop failed");
    return true;
  }

  /**
   * Termination (S7 §8 step 4): stop the agent's container when it runs, then remove it (archive and hibernate only
   * stop it). Each step is bounded like a stop. A missing container is fine; false when there was none.
   */
  async remove(agentId: string, ref: string): Promise<boolean> {
    const c = await this.ours(agentId, ref);
    if (!c) return false;
    if (c.running) await this.boundedStop(c.id);
    await withTimeout(
      this.docker.remove(c.id),
      STOP_BOUND_MS,
      `Removing container ${c.id} didn't finish within ${STOP_BOUND_MS / 1000} s.`,
    );
    this.log.info({ container: c.id, ref }, "container removed (agent terminated)");
    return true;
  }

  /**
   * Removes a container `listOurs` returned, running or stopped (S7 §8 step 5, §12: a terminated agent's leftover),
   * by id and with force (Docker kills it first). Bounded like a stop.
   */
  async removeListed(id: string): Promise<void> {
    await withTimeout(
      this.docker.remove(id, { force: true }),
      STOP_BOUND_MS,
      `Removing container ${id} didn't finish within ${STOP_BOUND_MS / 1000} s.`,
    );
  }

  /**
   * Takes the agent's stopped container off a network (`id`: a listed one's, else found by name): its network is about
   * to be removed, and `ensure` connects it again before its next start. No container, or one not on it, is fine.
   */
  async leaveNetwork(agentId: string, ref: string, network: string, id?: string): Promise<void> {
    const target = id ?? (await this.ours(agentId, ref))?.id;
    if (target) await this.docker.networkDisconnect(target, network);
  }

  async isRunning(agentId: string, ref: string): Promise<boolean> {
    return (await this.ours(agentId, ref))?.running ?? false;
  }

  /**
   * The agent's container by name, only when its agent-id label says it is this agent's: Brownie never starts,
   * stops or removes a container it didn't create.
   */
  private async ours(agentId: string, ref: string): Promise<ContainerInfo | undefined> {
    const name = (await this.names(ref)).container;
    const c = await this.docker.findContainer(name);
    if (c && c.labels[LABEL_AGENT_ID] !== agentId)
      throw new AgentStartError(`A container named ${name} exists that Brownie didn't create.`);
    return c;
  }

  /** Every container labelled with an agent id (spec §5.7 step 2), bounded so a hung daemon can't hold up boot. */
  async listOurs(): Promise<{ id: string; agentId: string; running: boolean }[]> {
    const listed = await withTimeout(
      this.docker.listByLabel(`${LABEL_SERVER}=${await this.serverId()}`),
      LIST_BOUND_MS,
      `Listing containers didn't finish within ${LIST_BOUND_MS / 1000} s.`,
    );
    // This server's agent containers only: its sidecars and helpers carry the server label but no agent id.
    return listed.flatMap((c) => {
      const agentId = c.labels[LABEL_AGENT_ID];
      return agentId ? [{ id: c.id, agentId, running: c.running }] : [];
    });
  }

  /**
   * Stops a container `listOurs` returned (boot, spec §5.7 step 2), by id: its label already says it is ours, so it
   * needn't be found again by name. Bounded, never removed.
   */
  async stopListed(id: string): Promise<void> {
    await this.boundedStop(id);
  }

  /** `container.stop({t: 5})`, bounded so a Docker daemon that never answers can't hang the caller. */
  private async boundedStop(id: string): Promise<void> {
    await withTimeout(
      this.docker.stop(id, STOP_T_SECONDS),
      STOP_BOUND_MS,
      `Stopping container ${id} didn't finish within ${STOP_BOUND_MS / 1000} s.`,
    );
  }

  /** Polls the answer check (an exec as the agent); fails with the last 50 log lines on timeout or exit. */
  private async waitReady(
    id: string,
    name: string,
    o: { check: { cmd: string[]; user: string; env: string[] }; timeoutMs: number },
  ): Promise<void> {
    const { timeoutMs } = o;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const left = () => Math.max(0, deadline - Date.now());
      try {
        // Each call is bounded by the time left, so one exec the daemon never answers can't outlast the deadline.
        const r = await withTimeout(
          this.docker.execRun(id, o.check),
          left(),
          "ready check timed out",
        );
        if (r.code === 0) return;
      } catch {
        // An exec fails once the container has exited (checked below) or when the deadline passes.
      }
      const state = await withTimeout(
        this.docker.findContainer(name),
        left(),
        "inspect timed out",
      ).then(
        (c) => (c?.running ? "running" : "exited"),
        () => "unknown", // no answer in time: the deadline check below decides
      );
      if (state === "exited")
        return this.failStart(id, "The agent's container exited before it was ready.");
      if (Date.now() >= deadline)
        return this.failStart(
          id,
          `The agent's container wasn't ready within ${timeoutMs / 1000} s.`,
        );
      await sleep(READY_POLL_MS);
    }
  }

  private async failStart(id: string, why: string): Promise<never> {
    let logs: string;
    try {
      logs = (
        await withTimeout(this.docker.logsTail(id, LOG_TAIL_LINES), LOGS_BOUND_MS, "timed out")
      ).trimEnd();
    } catch (err) {
      logs = `(container logs unavailable: ${(err as Error).message})`;
    }
    try {
      await this.boundedStop(id); // don't leave a half-started container running
    } catch (err) {
      this.log.warn({ container: id, err }, "stopping a container that failed to start failed");
    }
    throw new AgentStartError(logs ? `${why}\n${logs}` : why);
  }
}
