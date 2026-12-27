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

/**
 * Removes the first link among the folders from `top` down to `folder`: the link only, never what it links to. Nothing
 * is below it then, so what is written there next makes real folders. Called right before the server uses `folder`,
 * since every drive call follows a link above its path. A file in a folder's place is left to that call to refuse.
 */
export async function removeLinkedFolder(
  drive: DriveClient,
  top: string,
  folder: string,
): Promise<void> {
  let at = top.slice(0, top.lastIndexOf("/"));
  for (const name of folder.slice(at.length + 1).split("/")) {
    at = `${at}/${name}`;
    const kind = (await drive.stat(at))?.kind;
    if (kind === "link") await drive.unlink(at);
    if (kind !== "dir") return;
  }
}

/**
 * Empties `folder`, in the config folder `top`, but for the names in `keep`. A missing folder is empty, and a link in a
 * folder's place is removed (`removeLinkedFolder`).
 */
export async function emptyFolder(
  drive: DriveClient,
  top: string,
  folder: string,
  keep: readonly string[] = [],
): Promise<void> {
  await removeLinkedFolder(drive, top, folder);
  for (const e of await drive.list(folder)) {
    if (keep.includes(e.name)) continue;
    await removeLinkedFolder(drive, top, folder);
    await removeEntry(drive, e);
  }
}

/**
 * Makes `folder` hold exactly one server link per wanted name, to its target, besides the names in `keep` (runners spec
 * §7.3: skills are links, never copies). Anything else there (a file, a folder, a link the agent made) is deleted, and
 * a wanted name that isn't already the right link is replaced. A link in the place of `folder`, or of one between it
 * and the config folder `top`, is removed (`removeLinkedFolder`).
 */
export async function syncLinks(
  drive: DriveClient,
  top: string,
  folder: string,
  wanted: readonly { name: string; target: string }[],
  keep: readonly string[] = [],
): Promise<void> {
  const want = new Map(wanted.map((w) => [w.name, w.target]));
  const have = new Map<string, DriveEntry>();
  await removeLinkedFolder(drive, top, folder);
  for (const e of await drive.list(folder)) {
    if (keep.includes(e.name)) continue;
    const target = want.get(e.name);
    if (target !== undefined && e.kind === "link" && e.linkTarget === target) have.set(e.name, e);
    else {
      await removeLinkedFolder(drive, top, folder);
      await removeEntry(drive, e);
    }
  }
  for (const [name, target] of want) {
    if (have.has(name)) continue;
    await removeLinkedFolder(drive, top, folder);
    await drive.link(`${folder}/${name}`, target);
  }
}
