import { randomUUID } from "node:crypto";
import {
  type AclEntry,
  DRIVE_MAX_BYTES,
  DRIVE_NAME_REFUSED,
  DRIVE_OUTSIDE_FOLDER,
  DRIVE_TOO_LARGE,
  type DriveClient,
  type DriveEntry,
  DriveError,
  type FileChange,
} from "../client.ts";

const MAX_SEGMENT_BYTES = 255;

type File = { id: string; version: number; body: Buffer; modifiedAt: string; executable: boolean };
type Version = { at: number; body: Buffer | null };

/** A folder a token can name: from the root, without an empty or dot segment or a slash at the end. */
const isFolderPath = (p: string) =>
  p === "/" ||
  (p.startsWith("/") &&
    !p
      .slice(1)
      .split("/")
      .some((s) => ["", ".", ".."].includes(s)));

const notFound = () => new DriveError(404, "not_found", "not found");
const outside = (folders: readonly string[]) =>
  new DriveError(403, "outside_folder", DRIVE_OUTSIDE_FOLDER, { folders });
const badFolder = () => new DriveError(401, "unauthenticated", "token has an invalid paths claim");
const alreadyExists = () => new DriveError(409, "already_exists", "already exists");
const invalid = (message: string) => new DriveError(400, "invalid_request", message);
const parent = (p: string) => p.slice(0, p.lastIndexOf("/")) || "/";
const under = (p: string, dir: string) => p.startsWith(dir === "/" ? "/" : `${dir}/`);

function checkName(p: string) {
  if (!p.startsWith("/") || p.includes("\0"))
    throw new DriveError(400, "name_refused", DRIVE_NAME_REFUSED);
  for (const seg of p.split("/").slice(1)) {
    if (seg === "" || seg === "." || seg === ".." || Buffer.byteLength(seg) > MAX_SEGMENT_BYTES)
      throw new DriveError(400, "name_refused", DRIVE_NAME_REFUSED);
  }
}

const readAll = async (body: Buffer | NodeJS.ReadableStream) => {
  if (Buffer.isBuffer(body)) return body;
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const c of body as AsyncIterable<Buffer | string>) {
    const b = Buffer.from(c);
    total += b.length;
    if (total > DRIVE_MAX_BYTES) {
      (body as { destroy?: () => void }).destroy?.();
      throw new DriveError(413, "too_large", DRIVE_TOO_LARGE);
    }
    chunks.push(b);
  }
  return Buffer.concat(chunks);
};

/**
 * An in-memory drive that holds the same contract as the real one (see drive-contract.ts). With `timeoutMs` (or a
 * write's own), a call that takes longer fails as the real client's does, and the drive still carries it out later.
 */
export function createFakeDrive(o: { timeoutMs?: number } = {}): DriveClient & {
  acl(path: string): AclEntry[] | undefined;
  /** Every list, by the path that carries it. */
  acls(): Map<string, AclEntry[]>;
  anchor(path: string): "on" | "off" | undefined;
  files(): Map<string, Buffer>;
  /** Who the last change at `path` was made as (`as`); undefined for the server's own. */
  changedBy(path: string): string | undefined;
  /** Makes the next call of `method` (on `path`, if given) that isn't held yet wait; the answer lets it go on. */
  hold(method: keyof DriveClient, path?: string): () => void;
  /** Makes every call from now on wait, as with a drive that doesn't answer; the answer lets them all go on. */
  holdAll(): () => void;
  /** How many calls of `method` wait in a `hold` now, those that timed out included. */
  waiting(method: keyof DriveClient): number;
} {
  const files = new Map<string, File>();
  const links = new Map<string, string>();
  const dirs = new Set<string>(["/"]);
  const acls = new Map<string, AclEntry[]>();
  const anchors = new Map<string, "on" | "off">();
  const versions = new Map<string, Version[]>();
  // The ids of the folders made as such (a list or an anchor) and of the links. A file's is its own.
  const ids = new Map<string, string>();
  const identify = (p: string): string => {
    const id = files.get(p)?.id ?? ids.get(p) ?? randomUUID();
    if (!files.has(p)) ids.set(p, id);
    return id;
  };

  /** What a link stands for, as the real drive takes it when it writes a file or a list. */
  const followed = (p: string): string => {
    let to = p;
    for (let hops = 0; links.has(to) && hops < 16; hops++) to = links.get(to) as string;
    return to;
  };

  /** The path once the links above its last part are followed, as the real drive takes every path. */
  const at = (p: string): string => {
    let out = "";
    for (const seg of p.split("/").slice(1)) out = `${followed(out)}/${seg}`;
    return out;
  };
  const noFileAbove = (p: string) => {
    for (let d = parent(p); d !== "/"; d = parent(d))
      if (files.has(d)) throw new DriveError(409, "not_a_directory", "a path component is a file");
  };

  const etagOf = (f: File) => `"${f.id}:${f.version}"`;
  const mkdirs = (p: string) => {
    for (let d = parent(p); d !== "/" && !dirs.has(d); d = parent(d)) dirs.add(d);
  };
  const dirExists = (p: string) =>
    dirs.has(p) ||
    [...files.keys(), ...links.keys(), ...dirs].some((k) => under(k, p)) ||
    [...acls.keys(), ...anchors.keys()].some((k) => k === p || under(k, p));
  const history = (p: string): "on" | "off" => {
    for (let d = p; ; d = parent(d)) {
      const a = anchors.get(d);
      if (a) return a;
      if (d === "/") return "off";
    }
  };
  const record = (p: string, body: Buffer | null) => {
    if (history(p) === "off") return;
    const list = versions.get(p) ?? [];
    list.push({ at: Date.now(), body });
    versions.set(p, list);
  };
  /** Every change of a file, oldest first; a move has both its paths. */
  const log: { op: FileChange; paths: string[]; at: string }[] = [];
  const logged = (op: FileChange, ...paths: string[]) =>
    log.push({ op, paths, at: new Date().toISOString() });
  const entry = (p: string): DriveEntry | undefined => {
    const f = files.get(p);
    if (f)
      return {
        id: f.id,
        path: p,
        name: p.slice(p.lastIndexOf("/") + 1),
        kind: "file",
        size: f.body.length,
        etag: etagOf(f),
        modifiedAt: f.modifiedAt,
        canWrite: true,
        linkTarget: null,
        executable: f.executable,
      };
    const l = links.get(p);
    if (l !== undefined)
      return {
        id: ids.get(p) ?? null,
        path: p,
        name: p.slice(p.lastIndexOf("/") + 1),
        kind: "link",
        size: null,
        etag: `"link:${p}"`,
        modifiedAt: "",
        canWrite: true,
        linkTarget: l,
        executable: false,
      };
    if (p !== "/" && dirExists(p))
      return {
        id: ids.get(p) ?? null,
        path: p,
        name: p.slice(p.lastIndexOf("/") + 1),
        kind: "dir",
        size: null,
        etag: "",
        modifiedAt: "",
        canWrite: true,
        linkTarget: null,
        executable: false,
      };
    return undefined;
  };
  const put = (
    p: string,
    body: Buffer,
    o?: { ifMatch?: string; ifNoneMatch?: "*"; executable?: boolean },
    op?: FileChange,
  ) => {
    checkName(p);
    if (body.length > DRIVE_MAX_BYTES) throw new DriveError(413, "too_large", DRIVE_TOO_LARGE);
    noFileAbove(p);
    const cur = files.get(p);
    if (o?.ifNoneMatch === "*" && cur) throw new DriveError(412, "stale", "file already exists");
    if (o?.ifMatch && (!cur || etagOf(cur) !== o.ifMatch))
      throw new DriveError(412, "stale", "version conflict");
    const f: File = {
      ...(cur ? { id: cur.id, version: cur.version + 1 } : { id: randomUUID(), version: 1 }),
      body,
      modifiedAt: new Date().toISOString(),
      executable: o?.executable ?? cur?.executable ?? false,
    };
    files.set(p, f);
    mkdirs(p);
    record(p, body);
    logged(op ?? (cur ? "write" : "create"), p);
    return etagOf(f);
  };

  const actors = new Map<string, string>();
  // `as` and `within` are added below, over the finished drive.
  const client: Omit<DriveClient, "as" | "within"> = {
    // As the real drive: the entry has the path that was asked for.
    async stat(p) {
      const e = entry(at(p));
      return e && { ...e, path: p };
    },
    async list(asked) {
      const p = followed(at(asked));
      if (files.has(p)) throw new DriveError(409, "not_a_directory", "a path component is a file");
      const names = new Set<string>();
      for (const k of [...files.keys(), ...links.keys(), ...dirs])
        if (k !== p && under(k, p))
          names.add(`${p === "/" ? "" : p}/${k.slice(p === "/" ? 1 : p.length + 1).split("/")[0]}`);
      return [...names].sort().flatMap((n) => {
        const e = entry(n);
        return e ? [{ ...e, path: `${asked === "/" ? "" : asked}/${e.name}` }] : [];
      });
    },
    async find(wanted) {
      const out = new Map<string, DriveEntry>();
      for (const p of [...files.keys(), ...ids.keys()]) {
        const e = entry(p);
        if (e?.id && wanted.includes(e.id)) out.set(e.id, e);
      }
      return out;
    },
    async lastChange(asked, ops) {
      const p = at(asked);
      return log.findLast(
        (c) => ops.includes(c.op) && c.paths.some((path) => path === p || under(path, p)),
      )?.at;
    },
    async read(p) {
      const f = files.get(at(p));
      return f ? { body: f.body, etag: etagOf(f) } : undefined;
    },
    async readStream(p) {
      const f = files.get(at(p));
      if (!f) return undefined;
      const { Readable } = await import("node:stream");
      return { body: Readable.from([f.body]), size: f.body.length, etag: etagOf(f) };
    },
    // As the real drive: a write to a link writes its target, and the link stays.
    async write(p, body, o) {
      const bytes = await readAll(body);
      return { etag: put(followed(at(p)), bytes, o) };
    },
    async copy(from, to, o) {
      const f = files.get(at(from));
      if (!f) throw notFound();
      put(at(to), Buffer.from(f.body), o);
    },
    async move(askedFrom, askedTo) {
      checkName(askedTo);
      const [from, to] = [at(askedFrom), at(askedTo)];
      if (!entry(from)) throw notFound();
      if (entry(to)) throw alreadyExists();
      logged("move", from, to);
      const f = files.get(from);
      if (f) {
        files.delete(from);
        record(from, null);
        files.set(to, f);
        mkdirs(to);
        record(to, f.body);
        // The file's own list goes with it.
        const list = acls.get(from);
        if (acls.delete(from) && list) acls.set(to, list);
        return;
      }
      const isDir = !links.has(from);
      // A link or a folder: the folder with everything under it, its anchors and ACLs included.
      const moved = (k: string) => `${to}${k.slice(from.length)}`;
      const inside = (k: string) => k === from || under(k, from);
      for (const [k, v] of [...files]) {
        if (!inside(k)) continue;
        files.delete(k);
        record(k, null);
        files.set(moved(k), v);
        record(moved(k), v.body);
      }
      for (const m of [links, acls, anchors, ids] as Map<string, unknown>[])
        for (const [k, v] of [...m])
          if (inside(k)) {
            m.delete(k);
            m.set(moved(k), v);
          }
      for (const k of [...dirs])
        if (inside(k)) {
          dirs.delete(k);
          dirs.add(moved(k));
        }
      if (isDir) dirs.add(to);
      mkdirs(to);
    },
    async remove(asked) {
      const p = at(asked);
      if (!files.delete(p)) return;
      record(p, null);
      logged("delete", p);
      // The file's own list goes with it.
      acls.delete(p);
    },
    async removeFolder(asked) {
      const p = at(asked);
      for (const k of [...files.keys()]) {
        if (under(k, p)) {
          files.delete(k);
          record(k, null);
          logged("delete", k);
        }
      }
      for (const k of [...links.keys()]) if (under(k, p)) links.delete(k);
      for (const k of [...ids.keys()]) if (k === p || under(k, p)) ids.delete(k);
      for (const k of [...dirs]) if (k === p || under(k, p)) dirs.delete(k);
      // The folder's own anchors and ACLs go with it.
      for (const m of [acls, anchors] as Map<string, unknown>[])
        for (const k of [...m.keys()]) if (k === p || under(k, p)) m.delete(k);
    },
    async link(asked, target) {
      checkName(asked);
      const p = at(asked);
      if (!entry(target)) throw notFound();
      links.set(p, target);
      identify(p);
      mkdirs(p);
    },
    async unlink(asked) {
      const p = at(asked);
      if (!links.delete(p)) throw notFound();
      ids.delete(p);
    },
    async setAcl(path, entries) {
      // The root takes a list too; it has no name to check.
      if (path !== "/") checkName(path);
      const p = followed(at(path));
      noFileAbove(p);
      // A file carries its own list; any other missing path becomes a folder.
      if (!files.has(p)) dirs.add(p);
      mkdirs(p);
      acls.set(p, entries);
      return { id: identify(p) };
    },
    // As the real drive: a folder that was only made for its list is a folder nobody made again.
    async removeAcl(path) {
      checkName(path);
      const p = followed(at(path));
      if (!acls.delete(p)) return false;
      if (!files.has(p) && !anchors.has(p)) {
        ids.delete(p);
        dirs.delete(p);
      }
      return true;
    },
    // As the real drive: on a link it goes to what that links to, and a file has none.
    async setAnchor(path, h) {
      checkName(path);
      const p = followed(at(path));
      noFileAbove(p);
      if (files.has(p)) throw new DriveError(400, "invalid_request", "path is not a folder");
      dirs.add(p);
      mkdirs(p);
      anchors.set(p, h);
      identify(p);
    },
    // A file comes back as it was at `at`; a folder with every file under it that existed then. A link has no history.
    async restore(asked, when) {
      const p = followed(at(asked));
      const then = (k: string) =>
        (versions.get(k) ?? []).filter((v) => v.at <= when.getTime()).at(-1);
      const paths = [...versions.keys()].filter((k) => k === p || under(k, p));
      const back = paths.flatMap((k) => {
        const body = then(k)?.body;
        return body ? [[k, body] as const] : [];
      });
      if (back.length === 0) throw notFound();
      for (const [k, body] of back) put(k, Buffer.from(body), undefined, "restore");
    },
  };

  const holds = new Map<string, { path?: string; released: Promise<void> }[]>();
  const waiting = new Map<string, number>();
  let down: Promise<void> | undefined;
  const timed = <T>(call: Promise<T>, ms: number): Promise<T> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new DriveError(504, "timeout", "The drive didn't answer in time.")),
        ms,
      );
      call.then(resolve, reject).finally(() => clearTimeout(timer));
    });
  const held = Object.fromEntries(
    Object.entries(client).map(([method, fn]) => [
      method,
      (...args: unknown[]) => {
        const run = async () => {
          const list = holds.get(method) ?? [];
          const i = list.findIndex((h) => h.path === undefined || h.path === args[0]);
          const released = i < 0 ? down : list.splice(i, 1)[0]?.released;
          if (released) {
            waiting.set(method, (waiting.get(method) ?? 0) + 1);
            await released;
            waiting.set(method, (waiting.get(method) ?? 0) - 1);
          }
          return (fn as (...a: unknown[]) => Promise<unknown>)(...args);
        };
        const own = method === "write" ? (args[2] as { timeoutMs?: number })?.timeoutMs : undefined;
        const timeoutMs = own ?? o.timeoutMs;
        return timeoutMs === undefined ? run() : timed(run(), timeoutMs);
      },
    ]),
  ) as unknown as Omit<DriveClient, "as" | "within">;

  /** Which argument of a call that changes something is the path it changes. */
  const changes = {
    write: 0,
    copy: 1,
    move: 1,
    remove: 0,
    removeFolder: 0,
    link: 0,
    unlink: 0,
    setAcl: 0,
    removeAcl: 0,
    setAnchor: 0,
    restore: 0,
  } as const;
  /** The drive's calls made as `actor`, each through `self` as it is now, so a test's spy on it still sees them. */
  const calls = (actor: string | undefined): DriveClient => {
    const client = { ...self, as: calls } as DriveClient;
    const wrapped = client as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    for (const [method, i] of Object.entries(changes))
      wrapped[method] = async (...args) => {
        const fn = (self as unknown as typeof wrapped)[method] as (typeof wrapped)[string];
        const out = await fn(...args);
        if (actor === undefined) actors.delete(args[i] as string);
        else actors.set(args[i] as string, actor);
        return out;
      };
    return client;
  };

  /**
   * `drive` with a token for `folders` only. As the real drive: a path is covered as it was asked for and as it is after
   * its links.
   */
  const limit = (drive: DriveClient, folders: readonly string[]): DriveClient => {
    if (folders.length === 0) throw new Error("no folders");
    const own = [...folders];
    /** `p` after every link on the way, and after the one at `p` itself unless `atLink`. */
    const resolved = (p: string, atLink = false, hops = 0): string => {
      if (p === "/") return p;
      const dir = resolved(parent(p), false, hops);
      const real = `${dir === "/" ? "" : dir}/${p.slice(p.lastIndexOf("/") + 1)}`;
      const target = atLink ? undefined : links.get(real);
      if (target === undefined) return real;
      if (hops === 16) throw outside(own);
      return resolved(target, false, hops + 1);
    };
    const covered = (p: string, paths: string[]) => {
      if (!paths.every(isFolderPath)) throw badFolder();
      if (!paths.some((f) => p === f || p.startsWith(`${f}/`))) throw outside(own);
    };
    const check = (p: string, paths = own) => {
      checkName(p);
      for (const path of [p, followed(at(p)), resolved(p)]) covered(path, paths);
    };
    /** For a call on the entry itself, which may be a link. */
    const checkEntry = (p: string, paths = own) => {
      checkName(p);
      for (const path of [p, at(p), resolved(p, true)]) covered(path, paths);
    };
    const taken = (p: string) => entry(resolved(p, true)) !== undefined;
    const refuseLink = (p: string) => {
      if (links.has(resolved(p, true))) throw invalid("path is a link");
    };
    return {
      as: (principalId) => limit(drive.as(principalId), own),
      stat: (p) => drive.stat(p),
      list: (p) => drive.list(p),
      find: (ids) => drive.find(ids),
      lastChange: (p, ops, o) => drive.lastChange(p, ops, o),
      async read(p) {
        check(p);
        return drive.read(p);
      },
      async readStream(p) {
        check(p);
        return drive.readStream(p);
      },
      async write(p, body, o) {
        check(p);
        return drive.write(p, body, o);
      },
      async copy(from, to, o) {
        check(from);
        check(to);
        return drive.copy(from, to, o);
      },
      async move(from, to) {
        checkEntry(from);
        checkEntry(to);
        if (taken(to)) throw alreadyExists();
        return drive.move(from, to);
      },
      async remove(p) {
        checkEntry(p);
        refuseLink(p);
        return drive.remove(p);
      },
      async removeFolder(p) {
        checkEntry(p);
        refuseLink(p);
        return drive.removeFolder(p);
      },
      async link(p, target) {
        const paths = [...own, target];
        checkEntry(p, paths);
        check(target, paths);
        if (taken(p)) throw alreadyExists();
        if (under(resolved(p, true), resolved(target)))
          throw invalid("a link cannot target one of its own ancestors");
        return drive.link(p, target);
      },
      async unlink(p) {
        checkEntry(p);
        return drive.unlink(p);
      },
      async setAcl(p, entries) {
        check(p);
        return drive.setAcl(p, entries);
      },
      async removeAcl(p) {
        check(p);
        return drive.removeAcl(p);
      },
      async setAnchor(p, h) {
        check(p);
        return drive.setAnchor(p, h);
      },
      async restore(p, when) {
        check(p);
        return drive.restore(p, when);
      },
      within() {
        throw new Error("already limited");
      },
    };
  };

  const self = {
    ...held,
    as: (principalId: string) => calls(principalId),
    // Over this object's methods, also when one was replaced.
    within(folders: readonly string[]) {
      return limit(this as DriveClient, folders);
    },
    changedBy: (p: string) => actors.get(p),
    hold(method: keyof DriveClient, path?: string) {
      let release = () => {};
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      holds.set(method, [...(holds.get(method) ?? []), { path, released }]);
      return release;
    },
    holdAll() {
      let release = () => {};
      down = new Promise<void>((resolve) => {
        release = () => {
          down = undefined;
          resolve();
        };
      });
      return release;
    },
    waiting: (method) => waiting.get(method) ?? 0,
    acl: (p) => acls.get(p),
    acls: () => new Map(acls),
    anchor: (p) => anchors.get(p),
    files: () => new Map([...files].map(([k, v]) => [k, v.body])),
  } as ReturnType<typeof createFakeDrive>;
  return self;
}

/**
 * Makes `link`, whose target `<via>/<below>` goes through the link `via` to `to`. A link's target must be there when
 * the link is made, so `via` is a folder until then. Only the fake keeps such a target: mindmount stores the direct one.
 */
export async function linkThrough(
  drive: DriveClient,
  o: { via: string; to: string; link: string; below: string },
): Promise<void> {
  await drive.write(`${o.via}/${o.below}`, Buffer.from(""));
  await drive.link(o.link, `${o.via}/${o.below}`);
  await drive.removeFolder(o.via);
  await drive.link(o.via, o.to);
}
