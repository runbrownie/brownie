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
    // `stat`, `list`, `lastChange`, `lastChangeId`, `glob`, `versions` and `changes` stay this client's own.
    within(folders) {
      return {
        ...driveInFolder(drive.within(folders.map(to)), root),
        stat: (p) => this.stat(p),
        list: (p) => this.list(p),
        lastChange: (p, ops, o) => this.lastChange(p, ops, o),
        lastChangeId: (p, o) => this.lastChangeId(p, o),
        glob: (p, pattern) => this.glob(p, pattern),
        versions: (p) => this.versions(p),
        changes: (p, o) => this.changes(p, o),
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
    lastChangeId: (p, o) => drive.lastChangeId(to(p), o),
    glob: async (p, pattern) => {
      const { paths, complete } = await drive.glob(to(p), pattern);
      return { paths: paths.map(back), complete };
    },
    async versions(p) {
      return (await drive.versions(to(p)))?.map((v) => ({ ...v, path: back(v.path) }));
    },
    async changes(p, o) {
      const { changes, ...page } = await drive.changes(to(p), o);
      const seen = (path: string | null) => (path === null ? null : back(path));
      return {
        ...page,
        changes: changes.map((c) => ({ ...c, path: seen(c.path), oldPath: seen(c.oldPath) })),
      };
    },
    read: (p, o) => drive.read(to(p), o),
    readStream: (p, o) => drive.readStream(to(p), o),
    write: (p, body, o) => drive.write(to(p), body, o),
    copy: (a, b, o) => drive.copy(to(a), to(b), o),
    move: (a, b, o) => drive.move(to(a), to(b), o),
    remove: (p, o) => drive.remove(to(p), o),
    removeFolder: (p, o) => drive.removeFolder(to(p), o),
    purge: (p, o) => drive.purge(to(p), o),
    link: (p, target) => drive.link(to(p), to(target)),
    unlink: (p, o) => drive.unlink(to(p), o),
    setAcl: (p, entries) => drive.setAcl(to(p), entries),
    removeAcl: (p) => drive.removeAcl(to(p)),
    setAnchor: (p, history) => drive.setAnchor(to(p), history),
    restore: (p, at, o) => drive.restore(to(p), at, o?.to ? { ...o, to: to(o.to) } : o),
  };
}
