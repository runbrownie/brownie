import { readlink, rename, symlink, unlink } from "node:fs/promises";
import path from "node:path";
import { runtimeDir, runtimeRootPath } from "../../runtime-dir.ts";

/**
 * The folder of this server's Host `bwn` launcher: `<runtime folder>/bin/<sid6>` (the runtime folder is
 * `$XDG_RUNTIME_DIR/brownie` or `os.tmpdir()/brownie-<uid>`, shared by every server of the user, so each has its own).
 */
export const hostBwnDir = (sid6: string): string => path.join(runtimeRootPath(), "bin", sid6);

/**
 * Writes this server's Host `bwn` launcher, `hostBwnDir(sid6)/bwn`: a link to the CLI bundle, first on a Host agent's
 * PATH. Cheap and idempotent, so it runs at boot and before every Host start (a temp cleaner may have removed it): the
 * folders are checked (`runtimeDir`), a link already pointing at the bundle is kept, and any other is re-pointed
 * atomically (a link to a temp name, then a rename), so a concurrent start never sees it missing. Returns its folder.
 */
export async function writeHostBwn(cliBundle: string, sid6: string): Promise<string> {
  const dir = await runtimeDir("bin", sid6);
  const bin = path.join(dir, "bwn");
  if ((await readlink(bin).catch(() => undefined)) === cliBundle) return dir;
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
