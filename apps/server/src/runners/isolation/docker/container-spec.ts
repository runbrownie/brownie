import { createHash } from "node:crypto";
import type { ContainerCreateOptions } from "../../../runtime/docker/client.ts";
import { DOCKER_INSIDE_RUNTIME } from "../../../runtime/docker/sysbox.ts";

export const SECURITY_OPT = ["no-new-privileges:true"];
/**
 * The agent container's tmpfs (spec §8.2). `/tmp` allows exec (Docker's default is `noexec`, which breaks scripts and
 * test runners there); `/run/brownie` holds nothing to run and is root's, 0755, in every mode: only Docker inside's root
 * entrypoint writes there (its markers), and nothing running as the agent does.
 */
export const TMPFS: Record<string, string> = {
  "/tmp": "rw,nosuid,nodev,exec,size=1g",
  "/run/brownie": "rw,nosuid,nodev,noexec,size=16m,mode=0755",
};

/** The label on everything Brownie creates on a runner: the server it belongs to (spec §6.5). */
export const LABEL_SERVER = "io.brownie.server";
/**
 * The runner a browser container or profile volume belongs to (runners spec §11): with `LABEL_SERVER`, what every
 * browser remove and listing filters on, so a cleanup for a former runner on the same Docker never touches another's.
 */
export const LABEL_RUNNER = "io.brownie.runner";
export const LABEL_AGENT_ID = "io.brownie.agent-id";
/** A sidecar's and a volume's owner: the agent whose workload they belong to (never `LABEL_AGENT_ID`, which lists). */
export const LABEL_WORKLOAD_OF = "io.brownie.workload-of";
export const LABEL_SPEC_HASH = "io.brownie.spec-hash";
export const LABEL_IMAGE_ID = "io.brownie.image-id";
/** The image reference the agent asked for; the container runs the image by id. */
export const LABEL_IMAGE = "io.brownie.image";

/**
 * Every exec Brownie runs as root names its binary by absolute path and brings its own PATH. The image's PATH
 * starts with tool folders the agent can write, so a name looked up there could be the agent's file.
 */
export const ROOT_EXEC_ENV = ["PATH=/usr/sbin:/usr/bin:/sbin:/bin"];
/** The base image's mise shims (images/base/Dockerfile step 7): its system Node, Python and pnpm, all root-owned. */
export const IMAGE_MISE_SHIMS = "/usr/local/share/mise/shims";
/**
 * The PATH of a command Brownie runs as the agent (uid 1000), in its workload or in a throwaway: the image's root-owned
 * mise shims ahead of the system folders, so the image's `bwn` (`#!/usr/bin/env node`) finds the image's Node. Never
 * the image's own PATH, whose first folders are in the agent's home. Root execs keep `ROOT_EXEC_ENV`, with nothing
 * from mise.
 */
export const AGENT_SYSTEM_PATH = `PATH=${IMAGE_MISE_SHIMS}:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`;

/** The agent's ids inside its container, from the first process (spec §8.2): no remap. */
export const AGENT_UID = 1000;
export const AGENT_GID = 1000;
export const AGENT_USER = `${AGENT_UID}:${AGENT_GID}`;
/** The home volume's mount point, and the workload's cwd (spec §8.1). */
export const AGENT_HOME = "/home/agent";
export const DOWNLOADS_TARGET = "/home/agent/downloads";
/** Where the share folder (the parent of the drive's mount) is bound in the agent container (spec §7.5). */
export const DRIVE_BIND_TARGET = "/home/agent/.drive";
/** The workload's drive root: a link in the home to `.drive/fs` (spec §7.3). */
export const DRIVE_ROOT = "/home/agent/brownie";
/** The image's `bwn` (images/base/Dockerfile, spec §12.4): every agent process runs this one. */
export const IMAGE_BWN = "/usr/local/bin/bwn";
/** Where the inner Docker keeps its state (spec §8.1): the Docker data volume. */
export const DOCKER_DATA_TARGET = "/var/lib/docker";
/** Docker inside's root entrypoint (spec §8.3): dockerd, the socket's group, then the drop to the agent. */
export const DOCKER_INSIDE_ENTRYPOINT = "/usr/local/bin/brownie-entrypoint";
const KEEP_ALIVE = ["/usr/bin/sleep", "infinity"];
/** The share folders' parent on a runner (spec §7.5); `<root>/<sid6>/<ref>` is one workload's. */
export const SHARE_ROOT = "/var/lib/docker/brownie-share";

/**
 * A container's Docker inside mode (T-11 spec §6.7): `on` runs under Sysbox with the data volume; `unavailable:*` runs
 * the default runtime with no data volume, and says why in `BROWNIE_DOCKER_INSIDE`; `off` is an agent without Docker
 * inside.
 */
export type DockerInsideMode = "off" | "on" | "unavailable:no_sysbox" | "unavailable:unknown";

/**
 * Everything Brownie names on a runner for one workload (spec Global names). `prefix` is `brownie` in production; a
 * test passes its own, so what it creates can never be taken for a live server's.
 */
export interface WorkloadNames {
  container: string;
  mount: string;
  home: string;
  docker: string;
  downloads: string;
  /** The browser's profile volume. */
  browser: string;
  /** The share folder on the runner, `<shareRoot>/<sid6>/<ref>`. */
  share: string;
  /** Its parent, `<shareRoot>/<sid6>`: what the cleanup helper binds. */
  shareParent: string;
  driveNetwork: string;
  /** The workload's own network (runners spec §9.4): the agent, its browser and the relay, on the owner's /28. */
  network: string;
}

export function workloadNames(i: {
  sid6: string;
  ref: string;
  prefix?: string;
  shareRoot?: string;
}): WorkloadNames {
  const base = `${i.prefix ?? "brownie"}-${i.sid6}`;
  const shareParent = `${i.shareRoot ?? SHARE_ROOT}/${i.sid6}`;
  return {
    container: `${base}-${i.ref}`,
    mount: `${base}-mount-${i.ref}`,
    home: `${base}-home-${i.ref}`,
    docker: `${base}-docker-${i.ref}`,
    downloads: `${base}-downloads-${i.ref}`,
    browser: `${base}-browser-${i.ref}`,
    share: `${shareParent}/${i.ref}`,
    shareParent,
    driveNetwork: `${base}-drive`,
    network: `${base}-net-${i.ref}`,
  };
}

export interface SpecInputs {
  imageId: string;
  names: Pick<WorkloadNames, "home" | "downloads" | "docker" | "share" | "network">;
  /** Absent is `off`. */
  dockerInside?: DockerInsideMode;
  /** Whether the share folder is bound (the workload mounts the drive). */
  drive: boolean;
}

/**
 * Everything in a container's create options that decides what runs and how (spec §8.2, §8.3): the image by id, the
 * user and entrypoint, `Env` and the `HostConfig` with the workload's network, the volumes sorted by target, the share
 * folder's bind and the hardening. A plain agent runs as 1000 from its first process with no capabilities, no new privileges and a read-only
 * root. Docker inside runs under Sysbox (its root is an unprivileged user on the host) with a root entrypoint that drops
 * to the agent with `setpriv`: it keeps no-new-privileges, but keeps its namespaced capabilities for dockerd and a
 * writable root (read-only, Sysbox mounts the cgroup tree read-only and inner containers can't start).
 * `createOptions` adds only the name and the labels (identity, not behaviour), so the spec hash, taken over this
 * object, changes whenever any option a container runs with changes.
 */
export function containerSpec(i: SpecInputs): ContainerCreateOptions {
  const mode = i.dockerInside ?? "off";
  const on = mode === "on";
  const mounts = [
    { Type: "volume" as const, Source: i.names.home, Target: AGENT_HOME, ReadOnly: false },
    {
      Type: "volume" as const,
      Source: i.names.downloads,
      Target: DOWNLOADS_TARGET,
      ReadOnly: false,
    },
    ...(on
      ? [
          {
            Type: "volume" as const,
            Source: i.names.docker,
            Target: DOCKER_DATA_TARGET,
            ReadOnly: false,
          },
        ]
      : []),
  ].sort((a, b) => (a.Target < b.Target ? -1 : a.Target > b.Target ? 1 : 0));
  return {
    Image: i.imageId,
    // Docker inside keeps a root entrypoint under Sysbox (its root is an unprivileged user on the host), which drops to
    // the agent; everything else runs as the agent from the first process.
    User: on ? "0:0" : AGENT_USER,
    Entrypoint: on
      ? ["/usr/bin/tini", "--", DOCKER_INSIDE_ENTRYPOINT, ...KEEP_ALIVE]
      : ["/usr/bin/tini", "--", ...KEEP_ALIVE],
    Env: on ? ["BROWNIE_DOCKER_INSIDE=1"] : mode === "off" ? [] : [`BROWNIE_DOCKER_INSIDE=${mode}`],
    HostConfig: {
      ...(on ? { Runtime: DOCKER_INSIDE_RUNTIME } : {}),
      // The workload's own network, shared with no other agent (spec §9.4).
      NetworkMode: i.names.network,
      Mounts: mounts,
      // Binds, not Mounts: the daemon creates a missing share folder (root-owned), which the Mounts API refuses.
      ...(i.drive ? { Binds: [`${i.names.share}:${DRIVE_BIND_TARGET}:rslave`] } : {}),
      Tmpfs: { ...TMPFS },
      ...(on ? {} : { CapDrop: ["ALL"] }),
      SecurityOpt: [...SECURITY_OPT],
      ReadonlyRootfs: !on,
    },
  };
}

/** JSON with object keys sorted at every level, so the hash doesn't depend on key order. */
export function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

/** sha256 of a create options object, by `stableJson`. */
export function hashOf(spec: unknown): string {
  return createHash("sha256").update(stableJson(spec)).digest("hex");
}

/**
 * sha256 over the create options derived from the image id, the volumes, the share folder and the Docker inside mode.
 * Only these inputs are read, so nothing else a caller passes (secrets, the credential, a handle) can re-create a
 * container.
 */
export function specHash(i: SpecInputs): string {
  return hashOf(containerSpec(i));
}

/**
 * The host id a container id maps to, through its user namespace map (`uid_map`/`gid_map`: lines of "inside outside
 * count"). A plain container's map is the identity. Throws when the id isn't mapped.
 */
export function mapThrough(map: string, id: number): number {
  for (const line of map.split("\n")) {
    const [inside, outside, count] = line.trim().split(/\s+/).map(Number);
    if (inside === undefined || outside === undefined || count === undefined) continue;
    if ([inside, outside, count].some((n) => !Number.isInteger(n))) continue;
    if (id >= inside && id < inside + count) return outside + (id - inside);
  }
  throw new Error(`The id ${id} isn't mapped in the container's user namespace.`);
}
