import type { DriveClient, DriveEntry } from "../client.ts";

/**
 * A real drive as if `root` were all of it: a test starts Brownie on it (`AclSync.syncAll`), or moves `/shared` itself,
 * without touching what else is on that drive. An agent's own calls aren't changed by it: they go to `root` + the path.
 */
export function driveInFolder(drive: DriveClient, root: string): DriveClient {
  const inside = (p: string) => p === root || p.startsWith(`${root}/`);
  const to = (p: string) => (p === "/" ? root : `${root}${p}`);
  const back = (p: string) => p.slice(root.length) || "/";
  const entry = (e: DriveEntry): DriveEntry => ({
    ...e,
    path: back(e.path),
    linkTarget: e.linkTarget && inside(e.linkTarget) ? back(e.linkTarget) : e.linkTarget,
  });
  return {
    as: (principalId) => driveInFolder(drive.as(principalId), root),
    // `stat`, `list` and `lastChange` stay this client's own.
    within(folders) {
      return {
        ...driveInFolder(drive.within(folders.map(to)), root),
        stat: (p) => this.stat(p),
        list: (p) => this.list(p),
        lastChange: (p, ops, o) => this.lastChange(p, ops, o),
      };
    },
    async stat(p) {
      const e = await drive.stat(to(p));
      return e && entry(e);
    },
    list: async (p) => (await drive.list(to(p))).map(entry),
    find: async (ids) =>
      new Map(
        [...(await drive.find(ids))].flatMap(([id, e]) =>
          inside(e.path) ? [[id, entry(e)] as const] : [],
        ),
      ),
    lastChange: (p, ops, o) => drive.lastChange(to(p), ops, o),
    read: (p) => drive.read(to(p)),
    readStream: (p) => drive.readStream(to(p)),
    write: (p, body, o) => drive.write(to(p), body, o),
    copy: (a, b, o) => drive.copy(to(a), to(b), o),
    move: (a, b) => drive.move(to(a), to(b)),
    remove: (p) => drive.remove(to(p)),
    removeFolder: (p) => drive.removeFolder(to(p)),
    link: (p, target) => drive.link(to(p), to(target)),
    unlink: (p) => drive.unlink(to(p)),
    setAcl: (p, entries) => drive.setAcl(to(p), entries),
    removeAcl: (p) => drive.removeAcl(to(p)),
    setAnchor: (p, history) => drive.setAnchor(to(p), history),
    restore: (p, at) => drive.restore(to(p), at),
  };
}
