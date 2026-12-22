import type { DriveClient, DriveEntry } from "./client.ts";

/** A drive path as a runner shows it: the drive is mounted at `driveRoot` there. */
export const onRunner = (driveRoot: string, drivePath: string) =>
  `${driveRoot.replace(/\/$/, "")}${drivePath}`;

/** Deletes one entry, whatever it is: a link as a link (never what it points at), a folder with everything in it. */
export async function removeEntry(drive: DriveClient, e: DriveEntry): Promise<void> {
  if (e.kind === "link") await drive.unlink(e.path);
  else if (e.kind === "dir") await drive.removeFolder(e.path);
  else await drive.remove(e.path);
}

/** Empties `folder` but for the names in `keep`. A missing folder is empty. */
export async function emptyFolder(
  drive: DriveClient,
  folder: string,
  keep: readonly string[] = [],
): Promise<void> {
  for (const e of await drive.list(folder)) if (!keep.includes(e.name)) await removeEntry(drive, e);
}

/**
 * Makes `folder` hold exactly one server link per wanted name, to its target, besides the names in `keep` (runners spec
 * §7.3: skills are links, never copies). Anything else there (a file, a folder, a link the agent made) is deleted, and
 * a wanted name that isn't already the right link is replaced.
 */
export async function syncLinks(
  drive: DriveClient,
  folder: string,
  wanted: readonly { name: string; target: string }[],
  keep: readonly string[] = [],
): Promise<void> {
  const want = new Map(wanted.map((w) => [w.name, w.target]));
  const have = new Map<string, DriveEntry>();
  for (const e of await drive.list(folder)) {
    if (keep.includes(e.name)) continue;
    const target = want.get(e.name);
    if (target !== undefined && e.kind === "link" && e.linkTarget === target) have.set(e.name, e);
    else await removeEntry(drive, e);
  }
  for (const [name, target] of want)
    if (!have.has(name)) await drive.link(`${folder}/${name}`, target);
}
