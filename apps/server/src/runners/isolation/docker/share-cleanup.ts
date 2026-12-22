import type { ContainerCreateOptions, DockerClient } from "../../../runtime/docker/client.ts";
import { LABEL_SERVER, ROOT_EXEC_ENV, type WorkloadNames } from "./container-spec.ts";

/** The cleanup runs to its end, bounded so a stuck daemon can't hold the workspace forever. */
export const SHARE_CLEANUP_BUDGET_MS = 60_000;
/** A ref names one folder under the share parent: nothing that could climb out of it. */
const SAFE_REF = /^[a-z0-9][a-z0-9-]*$/;

/**
 * The cleanup helper's script (spec §7.5, check 3), `$1` the ref: lazily unmount every mount at or under
 * `/share/$1`, deepest first (a sidecar killed hard leaves a dead FUSE mount), then delete the folder without ever
 * crossing into another file system, so a mount the unmount missed is never deleted through.
 */
export const SHARE_CLEANUP = [
  "set -eu",
  'case "$1" in ""|*/*|.|..) exit 2 ;; esac',
  'd="/share/$1"',
  `/usr/bin/awk -v d="$d" '$5 == d || index($5, d "/") == 1 { print $5 }' /proc/self/mountinfo | /usr/bin/sort -r | while read -r m; do /usr/bin/umount -l -c "$m"; done`,
  '/bin/rm -rf --one-file-system -- "$d"',
].join("\n");

/**
 * The helper's create options: root in the mount image with only `SYS_ADMIN` (the unmount) and `DAC_OVERRIDE` (the
 * folders belong to other uids), AppArmor unconfined, no network, the fixed root PATH, and only the server's share
 * parent bound, `rshared` so it sees the mounts under it.
 */
export function cleanupSpec(i: {
  imageId: string;
  names: Pick<WorkloadNames, "shareParent">;
  ref: string;
  serverId: string;
}): ContainerCreateOptions {
  return {
    Image: i.imageId,
    User: "0:0",
    Entrypoint: ["/bin/sh", "-c", SHARE_CLEANUP, "sh"],
    Cmd: [i.ref],
    Env: [...ROOT_EXEC_ENV],
    Labels: { [LABEL_SERVER]: i.serverId },
    HostConfig: {
      CapDrop: ["ALL"],
      CapAdd: ["SYS_ADMIN", "DAC_OVERRIDE"],
      SecurityOpt: ["apparmor:unconfined"],
      NetworkMode: "none",
      Binds: [`${i.names.shareParent}:/share:rshared`],
    },
  };
}

/**
 * Deletes a workload's share folder through the helper (spec §7.5): after its sidecar stopped, or after one was
 * killed hard. Throws when the helper fails, so the caller can retry: the folder may still hold a live mount.
 */
export async function cleanupShare(
  docker: DockerClient,
  i: { imageId: string; names: WorkloadNames; ref: string; serverId: string },
): Promise<void> {
  if (!SAFE_REF.test(i.ref)) throw new Error(`The ref ${i.ref} can't name a share folder.`);
  const r = await docker.runToExit(cleanupSpec(i), SHARE_CLEANUP_BUDGET_MS);
  if (r === "timeout" || r.code !== 0)
    throw new Error(
      `Cleaning up the share folder of ${i.ref} failed (${r === "timeout" ? "timed out" : `exit ${r.code}`}).`,
    );
}
