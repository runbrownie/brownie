import path from "node:path";
import type { DriveClient } from "../client.ts";
import { createFakeDrive } from "./fake-drive.ts";

const drives = new Map<string, ReturnType<typeof createFakeDrive>>();

/**
 * The fake drive of a test's `BROWNIE_HOME`: the same one for every helper that is given the same home, so a store, an
 * index and an app built over one home share their trees without passing the drive around.
 */
export function driveOfHome(home: string): DriveClient & ReturnType<typeof createFakeDrive> {
  const key = path.resolve(home);
  let d = drives.get(key);
  if (!d) {
    d = createFakeDrive();
    drives.set(key, d);
  }
  return d;
}

/**
 * A file a start generated in a process's config folder, read back by the folder's path as the runner shows it
 * (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`): `<driveRoot>/agents/<owner ref>/<config folder>`. The drive is whichever test
 * home's fake drive holds it (refs are unique per test), so a test's fake harness can read what its start wrote on
 * any runner. Undefined when none does.
 */
export function generatedFile(configDir: string, name: string): string | undefined {
  const folder = path.posix.basename(configDir);
  const owner = path.posix.basename(path.posix.dirname(configDir));
  const file = `/agents/${owner}/${folder}/${name}`;
  for (const d of [...drives.values()].reverse()) {
    const body = d.files().get(file);
    if (body) return body.toString("utf8");
  }
  return undefined;
}
