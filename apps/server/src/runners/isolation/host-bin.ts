import { rename, symlink, unlink } from "node:fs/promises";
import path from "node:path";
import { runtimeDir } from "../../runtime-dir.ts";

/**
 * Writes the Host `bwn` launcher at boot: `<runtime folder>/bin/bwn` (the server's private folder, `os.tmpdir()/brownie-<uid>`
 * or `$XDG_RUNTIME_DIR/brownie`), a link to the CLI bundle, first on a Host agent's PATH. An existing link is re-pointed
 * atomically (a link to a temp name, then a rename), so a concurrent start never sees it missing. Returns its folder.
 */
export async function writeHostBwn(cliBundle: string): Promise<string> {
  const dir = await runtimeDir("bin");
  const bin = path.join(dir, "bwn");
  const tmp = path.join(dir, `.bwn.${process.pid}.${Date.now()}`);
  await symlink(cliBundle, tmp);
  try {
    await rename(tmp, bin);
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
  return dir;
}
