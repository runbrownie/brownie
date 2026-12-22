import { isBrowserOf, LABEL_BROWSER_OF } from "../../../browser/spec.ts";
import type { DockerClient } from "../../../runtime/docker/client.ts";
import { withTimeout } from "../../../with-timeout.ts";
import type { BrowserOwner } from "../../types.ts";
import {
  LABEL_AGENT_ID,
  LABEL_SERVER,
  LABEL_WORKLOAD_OF,
  type WorkloadNames,
} from "./container-spec.ts";

/** A measure that takes longer than this is reported as not measured (T-11 spec §6.6). */
export const USAGE_BUDGET_MS = 1000;

export type VolumeUsage = { bytes: number } | { bytes: null } | null;

/**
 * The workload's volumes (spec §8.1): the home at `/home/agent` and the downloads, plus the Docker data when Docker
 * inside is on. Each is labelled with the server and the owner. Creating an existing one keeps it, contents and all,
 * so a hibernated agent wakes to its home.
 */
export async function ensureVolumes(
  docker: DockerClient,
  i: { names: WorkloadNames; serverId: string; ownerId: string; dockerInside: boolean },
): Promise<void> {
  const labels = { [LABEL_SERVER]: i.serverId, [LABEL_WORKLOAD_OF]: i.ownerId };
  await docker.volumeCreate(i.names.home, labels);
  await docker.volumeCreate(i.names.downloads, labels);
  if (i.dockerInside) await docker.volumeCreate(i.names.docker, labels);
}

/** A listing that hasn't answered within this long fails (the reconcile then removes nothing). */
const LIST_BOUND_MS = 10_000;

/**
 * The owners (agent ids, `io.brownie.workload-of`) of this server's workload pieces beside the agent container: its
 * sidecars and its volumes (spec §6.5), found by `io.brownie.server=<serverId>`, so another server's are never
 * named. A browser container or profile (`io.brownie.browser-of`, which carries the server label too) is left out:
 * the browser's own reconcile handles it, and a running browser never reads as a running workload. Throws
 * when either listing fails, bounded: a partial listing must remove nothing. An owner whose sidecar runs is reported
 * as running, so a reconcile stops it.
 *
 * Share folders carry no label and aren't listed: `removeRest` deletes the volumes last, after the share cleanup, so
 * a share folder whose cleanup failed always has its owner's volumes beside it, and listing those runs the cleanup
 * again. A folder scan would also have to run on the runner's machine (an SSH runner's share root isn't the
 * server's), and a ref names its owner only through the database.
 */
export async function listPieceOwners(
  docker: DockerClient,
  serverId: string,
): Promise<{ ownerId: string; running: boolean }[]> {
  const ours = `${LABEL_SERVER}=${serverId}`;
  const [containers, volumes] = await withTimeout(
    Promise.all([docker.listByLabel(ours), docker.listVolumesByLabel(ours)]),
    LIST_BOUND_MS,
    `Listing the workloads' sidecars and volumes didn't finish within ${LIST_BOUND_MS / 1000} s.`,
  );
  const owners = new Map<string, boolean>();
  // A sidecar carries the owner but no agent id (the agent container, listed on its own, carries both), nor is it a
  // browser.
  for (const c of containers) {
    const owner = c.labels[LABEL_WORKLOAD_OF];
    if (owner && !(LABEL_AGENT_ID in c.labels) && !(LABEL_BROWSER_OF in c.labels))
      owners.set(owner, c.running || owners.get(owner) === true);
  }
  for (const v of volumes) {
    const owner = v.labels[LABEL_WORKLOAD_OF];
    if (owner && !(LABEL_BROWSER_OF in v.labels) && !owners.has(owner)) owners.set(owner, false);
  }
  return [...owners].map(([ownerId, running]) => ({ ownerId, running }));
}

/** A container remove that hasn't answered within this long fails the removal (the caller retries). */
export const REMOVE_BOUND_MS = 30_000;

/** The workload's volumes, by name. */
export const volumesOf = (names: WorkloadNames) => [names.home, names.downloads, names.docker];

/**
 * A browser container on the volume, of this server and this runner (`isBrowserOf`), running or stopped, is
 * force-removed, bounded. Another runner's or server's is left (and then holds the volume).
 */
async function removeBrowserContainers(
  docker: DockerClient,
  volume: string,
  ours: BrowserOwner,
): Promise<void> {
  for (const c of await docker.listByVolume(volume))
    if (isBrowserOf(c.labels, ours))
      await withTimeout(
        docker.remove(c.id, { force: true }),
        REMOVE_BOUND_MS,
        `Removing the browser container ${c.id} didn't finish within ${REMOVE_BOUND_MS / 1000} s.`,
      );
}

/**
 * The browsers of a workload's owner and its sessions on this daemon (runners spec §11), at terminate and move: each
 * profile volume of the owner (labelled `browser-of`) of this server and this runner, and the browser containers on
 * them, force-removed, running or stopped, so the workload's network is free to go. Returns the profile volumes, which
 * `removeVolumes` deletes with the home. Another runner's or server's of the same name is never touched.
 */
export async function removeBrowsers(
  docker: DockerClient,
  i: BrowserOwner & { ownerId: string },
): Promise<string[]> {
  const profiles = (await docker.listVolumesByLabel(`${LABEL_WORKLOAD_OF}=${i.ownerId}`))
    .filter((v) => v.labels[LABEL_WORKLOAD_OF] === i.ownerId && isBrowserOf(v.labels, i))
    .map((v) => v.name);
  for (const p of profiles) await removeBrowserContainers(docker, p, i);
  return profiles;
}

/**
 * Deletes the workload's volumes and `extra` (its browser profiles), a missing one included (terminate and move, spec
 * §8.1). A browser container of the owner or of a session (of this server and this runner, by its labels), running or
 * stopped, holds the home and downloads volumes: it is force-removed first, or the daemon refuses the volume as in
 * use. Any other container holding one is left, and the removal fails.
 */
export async function removeVolumes(
  docker: DockerClient,
  names: WorkloadNames,
  ours: BrowserOwner,
  extra: string[] = [],
): Promise<void> {
  for (const v of [...volumesOf(names), ...extra]) {
    await removeBrowserContainers(docker, v, ours);
    await docker.volumeRemove(v);
  }
}

/**
 * The bytes a workload's volume holds, from the daemon's disk usage (spec §8.1: measured through the Docker API, no
 * helper container). Null when there is no such volume; `bytes: null` when it wasn't measured within the budget or the
 * daemon failed.
 */
export async function volumeUsage(
  docker: DockerClient,
  name: string,
  log: { warn: (o: object, msg: string) => void },
): Promise<VolumeUsage> {
  try {
    if (!(await docker.volumeInspect(name))) return null;
    const sizes = await withTimeout(docker.volumeSizes(), USAGE_BUDGET_MS, "measuring timed out");
    const bytes = sizes.get(name);
    return { bytes: bytes ?? null };
  } catch (err) {
    log.warn({ err, volume: name }, "measuring a volume failed");
    return { bytes: null };
  }
}
