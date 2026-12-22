import { DRIVE_NAME_REFUSED, DriveError } from "./client.ts";

/**
 * The names the drive's mount rejects, so the API and the mounts agree. Copied from `DEFAULT_REJECTED_NAMES` in
 * crates/mindmount-mount/src/names.rs at mindmount tag 0.0.1-rc.1. Glob patterns matched against one name.
 */
export const DRIVE_REJECTED_NAMES: readonly string[] = [
  "__pycache__",
  ".tox",
  ".mypy_cache",
  ".pytest_cache",
  ".cache",
  "*.swp",
  "*.swo",
  "*~",
  ".#*",
  "4913",
];

const toRegExp = (glob: string) =>
  new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")}$`);
const rejected = DRIVE_REJECTED_NAMES.map(toRegExp);

/** Throws DRIVE_NAME_REFUSED when any segment of the path is a rejected name. */
export function checkDriveName(path: string): void {
  for (const segment of path.split("/"))
    if (segment && rejected.some((re) => re.test(segment)))
      throw new DriveError(400, "name_refused", DRIVE_NAME_REFUSED);
}
