import { constants, lstatSync, type Stats } from "node:fs";
import { chmod, lstat, mkdir, open } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * The server's private runtime folder: run state that must never be another user's to read or swap (browser tokens,
 * proxy passwords, a private Codex home, staged checkouts, the drive socket). `$XDG_RUNTIME_DIR/brownie` when that
 * folder is usable (absolute, ours, private), else `<os.tmpdir()>/brownie-<uid>`. In a shared temp folder anyone can
 * create that name first, so every folder is checked before use (`ensurePrivateDir`).
 */
export function runtimeRootPath(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_RUNTIME_DIR;
  if (xdg && path.isAbsolute(xdg) && xdgUsable(xdg)) return path.join(xdg, "brownie");
  return path.join(os.tmpdir(), `brownie-${process.getuid?.() ?? "user"}`);
}

/** A folder `ensurePrivateDir` refuses: a link, not a folder, or another user's. Never used, never changed. */
export class RuntimeDirError extends Error {
  constructor(dir: string, problem: string) {
    super(`The runtime folder ${dir} ${problem}, so Brownie won't use it.`);
    this.name = "RuntimeDirError";
  }
}

const ownUid = () => process.getuid?.() ?? -1;

function problemOf(st: Stats, uid: number): string | undefined {
  if (st.isSymbolicLink()) return "is a link";
  if (!st.isDirectory()) return "isn't a folder";
  if (uid >= 0 && st.uid !== uid) return "belongs to another user";
  return undefined;
}

function xdgUsable(dir: string): boolean {
  try {
    const st = lstatSync(dir);
    return !problemOf(st, ownUid()) && (st.mode & 0o077) === 0;
  } catch {
    return false;
  }
}

/**
 * Makes `dir` (0700) when missing, its missing parents included, then checks it with `lstat`: a link, a file or a
 * folder of another user fails closed (`RuntimeDirError`); a folder of ours that others may enter is made 0700.
 * `uid` is for tests (the owner to expect).
 */
export async function ensurePrivateDir(dir: string, o: { uid?: number } = {}): Promise<string> {
  try {
    await mkdir(dir, { mode: 0o700 });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      await mkdir(path.dirname(dir), { recursive: true, mode: 0o700 });
      return ensurePrivateDir(dir, o);
    }
    if (code !== "EEXIST") throw err;
  }
  const st = await lstat(dir);
  const problem = problemOf(st, o.uid ?? ownUid());
  if (problem) throw new RuntimeDirError(dir, problem);
  if ((st.mode & 0o077) !== 0) await chmod(dir, 0o700);
  return dir;
}

/** The runtime root, checked, and the folders `sub` below it, each checked: the path of the last. */
export async function runtimeDir(...sub: string[]): Promise<string> {
  let dir = await ensurePrivateDir(runtimeRootPath());
  for (const s of sub) dir = await ensurePrivateDir(path.join(dir, s));
  return dir;
}

/**
 * Writes a secret into a new file (0600): never through a link, never into a file that is already there (`O_NOFOLLOW`,
 * `O_EXCL`). A leftover of that name fails the write (`EEXIST`).
 */
export async function writeSecretFile(file: string, data: string | Buffer): Promise<void> {
  const fh = await open(
    file,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await fh.writeFile(data);
  } finally {
    await fh.close();
  }
}
