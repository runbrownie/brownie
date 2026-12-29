import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

/**
 * A fake `mindmount` for a Host runner in tests (no FUSE here): `mindmount mount <point> …` makes the mount point's
 * `.mindmount/status`, as a ready mount does, then serves until SIGTERM, or until its test is over: the test process or
 * the process that started it is gone, or this binary is (the test removed its scratch folder). The parent alone isn't
 * enough: over SSH it is a shell on the host that waits for the mount, so each would keep the other alive. The mount
 * point stays a plain folder, and ending takes `.mindmount` with it, as an unmount leaves the folder it covered: a
 * status file left behind would make the next start look ready before its process had done anything.
 */
export function fakeMindmount(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, "mindmount");
  writeFileSync(
    bin,
    `#!/bin/sh
mp="$2"
state="$(dirname "$0")/$(printf %s "$mp" | sha1sum | cut -c1-40).state"
unmounted() { rm -rf "$mp/.mindmount"; echo unmounted > "$state"; }
parent=$PPID
trap 'unmounted; exit 0' TERM
# The status file says "ready", so it comes last: a start may stop this process the moment it sees it.
echo mounted > "$state"
mkdir -p "$mp/.mindmount"
echo ok > "$mp/.mindmount/status"
while kill -0 "$parent" 2>/dev/null && kill -0 ${process.pid} 2>/dev/null && [ -e "$0" ]; do sleep 0.2; done
[ ! -e "$0" ] || unmounted
`,
    { mode: 0o755 },
  );
  return bin;
}

/**
 * A fake `fusermount3` for the fake mindmount (`bin` is the path `fakeMindmount` returned): `fusermount3 -uz <point>`
 * marks the mount point unmounted (`fakeMountState`), as a lazy unmount detaches a real one. Pass it as HostIsolation's
 * `fusermountBin`.
 */
export function fakeFusermount(bin: string): string {
  const fm = path.join(path.dirname(bin), "fusermount3");
  writeFileSync(
    fm,
    `#!/bin/sh
mp="$2"
rm -rf "$mp/.mindmount"
echo unmounted > "$(dirname "$0")/$(printf %s "$mp" | sha1sum | cut -c1-40).state"
`,
    { mode: 0o755 },
  );
  return fm;
}

/**
 * What a real mount's device and an unmount tell the Host runner, for the fake (no FUSE here): the fake writes
 * `mounted` or `unmounted` beside its binary, outside the mount point, so a stopped fake counts as unmounted, as a real
 * unmount leaves an empty folder. `bin` is the path `fakeMindmount` returned. Pass it as HostIsolation's `mountState`.
 */
export function fakeMountState(
  bin: string,
): (mountPoint: string) => Promise<"mounted" | "unmounted" | undefined> {
  const dir = path.dirname(bin);
  return async (mountPoint) => {
    const key = createHash("sha1").update(mountPoint).digest("hex");
    const text = await readFile(path.join(dir, `${key}.state`), "utf8").catch(() => "");
    return text.trim() === "mounted"
      ? "mounted"
      : text.trim() === "unmounted"
        ? "unmounted"
        : undefined;
  };
}
