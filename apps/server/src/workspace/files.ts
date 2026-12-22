import { randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { SafeFs } from "./safe-fs.ts";

/** Atomic write of one file: a temp file beside it, then a rename. It follows whatever `file` names; callers
 *  decide whether that may be a link (agent workdirs go through `SafeFs`). */
export async function writeAtomic(
  file: string,
  data: string | Buffer,
  mode?: number,
): Promise<void> {
  const tmp = `${file}.tmp-${randomUUID()}`;
  await mkdir(path.dirname(file), { recursive: true });
  try {
    await writeFile(tmp, data);
    if (mode !== undefined) await chmod(tmp, mode);
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

async function walk(root: string, rel = ""): Promise<string[]> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await readdir(path.join(root, rel), { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const e of entries) {
    const r = path.join(rel, e.name);
    if (e.isDirectory()) out.push(...(await walk(root, r)));
    else out.push(r);
  }
  return out;
}

/** A profile's `files/` tree, each file at the same path under the workdir's root. */
export async function profileTargets(dir: string): Promise<{ from: string; to: string }[]> {
  return (await walk(path.join(dir, "files"))).map((r) => ({
    from: path.join(dir, "files", r),
    to: r,
  }));
}

/** Writes targets into the workdir through `SafeFs`. A source symlink stays a link. */
export async function writeTargets(
  workdir: string,
  targets: { from: string; to: string }[],
): Promise<void> {
  const safe = new SafeFs(workdir);
  for (const t of targets) {
    // The source is Brownie-owned or the human's profile dir (trusted); only the workdir side is guarded.
    const st = await lstat(t.from);
    if (st.isSymbolicLink()) await safe.link(t.to, await readlink(t.from));
    else await safe.writeFile(t.to, await readFile(t.from), st.mode & 0o777);
  }
}
