import { mkdirSync, writeFileSync } from "node:fs";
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
parent=$PPID
trap 'exit 0' TERM
while kill -0 "$parent" 2>/dev/null; do sleep 0.2; done
`,
    { mode: 0o755 },
  );
  return bin;
}
