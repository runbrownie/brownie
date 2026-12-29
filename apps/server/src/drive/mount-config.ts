import os from "node:os";
import path from "node:path";
import { DRIVE_REJECTED_NAMES } from "./names.ts";

/**
 * The mindmount release Brownie is pinned to (spec §3): the sidecar's image and a Host runner's `mindmount`.
 * When it's raised, `checkDriveVersion` needs a route or field that is new in that version.
 */
export const MINDMOUNT_VERSION = "0.0.2-rc.1";
/** The mount image a Docker runner's sidecar and share cleanup run (spec §7.5), pinned. */
export const MOUNT_IMAGE = `ghcr.io/mindmount-ai/mindmount:${MINDMOUNT_VERSION}`;
/** The start failure when the drive's mount doesn't come up (spec §7.4, §7.5). */
export const MOUNT_FAILED = "The drive couldn't be mounted.";
/**
 * The start failure when `fusermount3` refuses `allow_other` (mindmount always mounts with it): one root step, on the machine
 * named (an SSH Host's, design C6).
 */
export const fuseAllowOther = (machine: string): string =>
  `To mount the drive, ${machine} needs \`user_allow_other\` in /etc/fuse.conf (one root step).`;
/** `fuseAllowOther` on this machine. */
export const FUSE_ALLOW_OTHER = fuseAllowOther("this machine");

/**
 * Brownie's mount tuning (spec §7.6). `rejected_names` is the mount's defaults, written from the same constant the API checks
 * with; `immediate_claim_names` is `*.lock` alone. Both are final: in check 1 neither harness created a name the mount
 * refused, and neither took a lock outside `*.lock`.
 */
export function mountConfigToml(): string {
  const list = (names: readonly string[]) => `[${names.map((n) => JSON.stringify(n)).join(", ")}]`;
  return `rejected_names = ${list(DRIVE_REJECTED_NAMES)}\nimmediate_claim_names = ${list(["*.lock"])}\n`;
}

/** Where a Host runner mounts the drive for a workspace owner: `~/.brownie/drive/<ref>`, beside `~/.brownie/run`
 * (not `~/brownie`, where `git clone …/brownie` lands: D54).
 */
export const hostMountPoint = (ownerRef: string, home: string = os.homedir()) =>
  path.join(home, ".brownie", "drive", ownerRef);

/** The mount's token file: `$XDG_RUNTIME_DIR/brownie/<ref>.token`, else `~/.brownie/run/<ref>.token`. */
export function hostTokenFile(
  ownerRef: string,
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string {
  const dir = env.XDG_RUNTIME_DIR
    ? path.join(env.XDG_RUNTIME_DIR, "brownie")
    : path.join(home, ".brownie", "run");
  return path.join(dir, `${ownerRef}.token`);
}
