import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

/**
 * A fake `mindmount` for a Host runner in tests (no FUSE here): `mindmount mount <point> …` makes the mount point's
 * `.mindmount/status`, as a ready mount does, then serves until SIGTERM, or until the process that started it is gone
 * (a test app closed without stopping its agents). The mount point stays a plain folder.
 */
export function fakeMindmount(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, "mindmount");
  writeFileSync(
    bin,
    `#!/bin/sh
mp="$2"
mkdir -p "$mp/.mindmount"
echo ok > "$mp/.mindmount/status"
state="$(dirname "$0")/$(printf %s "$mp" | sha1sum | cut -c1-40).state"
echo mounted > "$state"
parent=$PPID
trap 'echo unmounted > "$state"; exit 0' TERM
while kill -0 "$parent" 2>/dev/null; do sleep 0.2; done
echo unmounted > "$state"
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
