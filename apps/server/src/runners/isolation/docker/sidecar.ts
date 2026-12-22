import { setTimeout as sleep } from "node:timers/promises";
import { AgentStartError } from "../../../agents/errors.ts";
import { MOUNT_FAILED } from "../../../drive/mount-config.ts";
import type { ContainerCreateOptions, DockerClient } from "../../../runtime/docker/client.ts";
import { withTimeout } from "../../../with-timeout.ts";
import {
  hashOf,
  LABEL_SERVER,
  LABEL_SPEC_HASH,
  LABEL_WORKLOAD_OF,
  ROOT_EXEC_ENV,
  type WorkloadNames,
} from "./container-spec.ts";
import { DRIVE_RELAY_PORT } from "./relay.ts";

/** The mount's token file, in the sidecar's tmpfs: never on a disk, and empty again after a restart. */
export const MOUNT_TOKEN_FILE = "/run/mm/token";
/** Brownie's mount tuning in the sidecar (spec §7.6), written from the container's env before the mount starts. */
export const MOUNT_CONFIG_FILE = "/etc/brownie-mount.toml";
/**
 * The share folder inside the sidecar, and the mount point in it. Under `/mnt` because the AppArmor profile that
 * Ubuntu 25.04 and later ship for `/usr/bin/fusermount3` lets it mount only under `$HOME`, `/mnt`, `/media`, `/tmp`
 * and `/run/user/<uid>`, and that profile applies to the helper inside the container too.
 */
const SIDECAR_SHARE = "/mnt/shared";
const SIDECAR_MOUNT_POINT = `${SIDECAR_SHARE}/fs`;
/**
 * The mount's status file. It is there as soon as the mount is, token or not: the mount answers only when it says
 * `reachable: yes` (with no token, after a restart, it says `reachable: no` and why).
 */
export const MOUNT_STATUS_FILE = `${SIDECAR_MOUNT_POINT}/.mindmount/status`;
/** The drive as the sidecar reaches it: the relay, on the runner's drive network (spec §7.1). */
export const DRIVE_ADDRESS = `http://drive:${DRIVE_RELAY_PORT}`;
/** How long a start waits for the mount's status file (spec §7.5). */
export const MOUNT_READY_MS = 15_000;
/** The sidecar flushes on SIGTERM; it gets this long (spec §7.5). */
export const SIDECAR_STOP_SECONDS = 30;
const POLL_MS = 100;
const EXEC_BOUND_MS = 10_000;
const LOG_TAIL_LINES = 30;

/** The token goes in over the exec's stdin, never on a command line (spec §7.5). */
export const WRITE_TOKEN_CMD = ["/bin/sh", "-c", `/bin/cat > ${MOUNT_TOKEN_FILE}`];
export const STATUS_CHECK_CMD = ["/usr/bin/grep", "-qx", "reachable: yes", MOUNT_STATUS_FILE];
/** Writes the tuning file from `BROWNIE_MOUNT_CONFIG`, then becomes the mount: `$@` is the mount command. */
const WRITE_CONFIG_THEN_MOUNT = `umask 077 && printf '%s' "$BROWNIE_MOUNT_CONFIG" > ${MOUNT_CONFIG_FILE} && exec "$@"`;

export interface SidecarInputs {
  imageId: string;
  names: WorkloadNames;
  /** The agent's uid and gid as the runner's host sees them (mapped through the agent container's user namespace). */
  uid: number;
  gid: number;
  /** `mountConfigToml()`. */
  configToml: string;
}

/**
 * The drive's mount for one workload (spec §7.5): `/dev/fuse`, `SYS_ADMIN` and AppArmor unconfined, the share folder at
 * `/mnt/shared` with `rshared` (Binds, so the daemon creates it), restarted unless stopped, on the drive network. The
 * mount shows every file as the agent's host ids, and reads its token from the tmpfs.
 */
export function sidecarSpec(i: SidecarInputs): ContainerCreateOptions {
  return {
    Image: i.imageId,
    User: "0:0",
    Entrypoint: ["/bin/sh", "-c", WRITE_CONFIG_THEN_MOUNT, "sh"],
    Cmd: [
      "/usr/local/bin/mindmount",
      "mount",
      SIDECAR_MOUNT_POINT,
      "--server",
      DRIVE_ADDRESS,
      "--uid",
      String(i.uid),
      "--gid",
      String(i.gid),
      "--token-file",
      MOUNT_TOKEN_FILE,
      "--config",
      MOUNT_CONFIG_FILE,
    ],
    Env: [...ROOT_EXEC_ENV, `BROWNIE_MOUNT_CONFIG=${i.configToml}`],
    HostConfig: {
      Devices: [
        { PathOnHost: "/dev/fuse", PathInContainer: "/dev/fuse", CgroupPermissions: "rwm" },
      ],
      CapAdd: ["SYS_ADMIN"],
      SecurityOpt: ["apparmor:unconfined"],
      Binds: [`${i.names.share}:${SIDECAR_SHARE}:rshared`],
      Tmpfs: { "/run/mm": "rw,nosuid,nodev,noexec,mode=0700" },
      NetworkMode: i.names.driveNetwork,
      RestartPolicy: { Name: "unless-stopped" },
    },
  };
}

/**
 * Makes the workload's sidecar exist with this spec and run: a running one of the same spec is kept (its mount is
 * live), a stopped one is started, and one whose spec differs is stopped gracefully and recreated. Returns its id.
 * While another process of the workspace runs (`othersLive`), a running sidecar whose spec differs is kept as it is,
 * like the agent container's (Q66): the first start with no other process recreates it.
 */
export async function ensureSidecar(
  docker: DockerClient,
  i: SidecarInputs & {
    serverId: string;
    ownerId: string;
    othersLive?: boolean;
    log?: { info: (o: object, msg: string) => void };
  },
): Promise<string> {
  const spec = sidecarSpec(i);
  const hash = hashOf(spec);
  const name = i.names.mount;
  const existing = await docker.findContainer(name);
  if (existing && existing.labels[LABEL_WORKLOAD_OF] !== i.ownerId)
    throw new AgentStartError(`A container named ${name} exists that Brownie didn't create.`);
  if (existing && existing.labels[LABEL_SPEC_HASH] === hash) {
    if (!existing.running) await docker.start(existing.id);
    return existing.id;
  }
  if (existing?.running && i.othersLive) {
    i.log?.info(
      { container: existing.id },
      "drive mount spec changed; another process of the workspace runs, so the running mount is kept",
    );
    return existing.id;
  }
  if (existing) {
    await docker.stop(existing.id, SIDECAR_STOP_SECONDS);
    await docker.remove(existing.id);
  }
  const id = await docker.create({
    name,
    ...spec,
    Labels: {
      [LABEL_SERVER]: i.serverId,
      [LABEL_WORKLOAD_OF]: i.ownerId,
      [LABEL_SPEC_HASH]: hash,
    },
  });
  await docker.start(id);
  return id;
}

/** Writes the token into the sidecar's tmpfs through an exec with stdin, as root with the fixed root PATH. */
export async function writeMountToken(
  docker: DockerClient,
  sidecarId: string,
  token: string,
): Promise<void> {
  const r = await withTimeout(
    docker.execRun(sidecarId, {
      cmd: WRITE_TOKEN_CMD,
      stdin: token,
      user: "0",
      env: ROOT_EXEC_ENV,
    }),
    EXEC_BOUND_MS,
    "writing the drive token timed out",
  );
  if (r.code !== 0) throw new Error(`Writing the drive token into ${sidecarId} failed.`);
}

/** Whether the mount answers: its status file says it reaches the drive (a missing token says it doesn't). */
export async function mountAnswers(docker: DockerClient, sidecarId: string): Promise<boolean> {
  try {
    const r = await withTimeout(
      docker.execRun(sidecarId, { cmd: STATUS_CHECK_CMD, user: "0", env: ROOT_EXEC_ENV }),
      EXEC_BOUND_MS,
      "the mount's status check timed out",
    );
    return r.code === 0;
  } catch {
    return false; // not running (restarting), or the daemon didn't answer
  }
}

/**
 * Waits for the mount's status file to say it reaches the drive (spec §7.5, bounded). A sidecar that exits or never
 * reports ready fails the start with `MOUNT_FAILED`, its last log lines as the detail.
 */
export async function waitMounted(
  docker: DockerClient,
  sidecarId: string,
  name: string,
  timeoutMs: number = MOUNT_READY_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await mountAnswers(docker, sidecarId)) return;
    const c = await docker.findContainer(name).catch(() => undefined);
    if (!c?.running || Date.now() >= deadline) break;
    await sleep(POLL_MS);
  }
  throw await mountFailed(docker, sidecarId);
}

/** `MOUNT_FAILED` with the sidecar's last log lines as the detail (what its mount said before it stopped). */
export async function mountFailed(
  docker: DockerClient,
  sidecarId: string,
): Promise<AgentStartError> {
  const logs = await withTimeout(docker.logsTail(sidecarId, LOG_TAIL_LINES), 5_000, "timed out")
    .then((l) => l.trim())
    .catch(() => "");
  return new AgentStartError(MOUNT_FAILED, undefined, undefined, logs.slice(-2000) || undefined);
}
