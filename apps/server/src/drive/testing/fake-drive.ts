import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import {
  type AclEntry,
  type CallOptions,
  DRIVE_MAX_BYTES,
  DRIVE_NAME_REFUSED,
  DRIVE_OUTSIDE_FOLDER,
  DRIVE_TOO_LARGE,
  type DriveChange,
  type DriveClient,
  type DriveEntry,
  DriveError,
  type DriveVersion,
  type FileChange,
} from "../client.ts";

const MAX_SEGMENT_BYTES = 255;
/** The most paths one `glob` answers. */
const GLOB_MAX = 1000;

type File = {
  id: string;
  version: number;
  body: Buffer;
  modifiedAt: string;
  executable: boolean;
  /** The change that made it what it is, or brought it where it is. */
  last: Pick<Version, "change" | "path" | "actor" | "at">;
};
/**
 * `change`: the id of the change that made it. `at` and `saved`: of that change, and of the last save merged into it.
 * `body`: null for the version that a delete adds.
 */
type Version = {
  change: number;
  kind: DriveVersion["kind"];
  path: string;
  actor: string;
  at: number;
  saved: number;
  body: Buffer | null;
};
/** The clock minute of a time: a save merges into its actor's save version only within the same one. */
const minuteOf = (at: number) => Math.floor(at / 60_000);
/** The most rows one page of `changes` has. */
const CHANGES_MAX = 1000;
/** Only what is equal matters: not the drive's own hash. */
const hashOf = (body: Buffer) => createHash("sha256").update(body).digest("hex");
const iso = (at: number) => new Date(at).toISOString();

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
 * call's own), a call that takes longer fails as the real client's does, and the drive still carries it out later; so
 * does one whose signal aborts. `limit`: the most entries or versions that one `removeFolder` or `purge` removes.
 */
export function createFakeDrive(o: { timeoutMs?: number; limit?: number } = {}): DriveClient & {
  acl(path: string): AclEntry[] | undefined;
  /** Every list, by the path that carries it. */
  acls(): Map<string, AclEntry[]>;
  anchor(path: string): "on" | "off" | undefined;
  files(): Map<string, Buffer>;
  /** How many past versions the files that are or were at this path or below it have, with those that deletes added. */
  pastVersions(path: string): number;
  /**
   * A save of the file at the path by renaming a temporary file over it, as a program does it through a mount: the file
   * stays the same one with a new content, and the temporary (`tmp`, in the file's folder) is made and then deleted.
   */
  saveByRename(path: string, body: Buffer, o?: { tmp?: string; by?: string }): void;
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
  /** A file's versions, oldest first, by its id: they follow it through every move. */
  const versions = new Map<string, Version[]>();
  /** The entries last set on each id that had a list. A removal keeps them. */
  const lastEntries = new Map<string, AclEntry[]>();
  /** What a deleted file's access was: its own list, else the folder above that had one. */
  const gone = new Map<string, { own?: AclEntry[]; carrier?: string }>();
  /** Who the call that runs is made as (`as`). */
  const acting = new AsyncLocalStorage<string>();
  const actorNow = () => acting.getStore() ?? "brownie";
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
  /** Whether what is at the path has history. */
  const keeps = (p: string): boolean => {
    for (let d = p; ; d = parent(d)) {
      const a = anchors.get(d);
      if (a) return a === "on";
      if (d === "/") return false;
    }
  };
  const most = o.limit ?? Number.POSITIVE_INFINITY;
  const tooLarge = () => new DriveError(413, "too_large", DRIVE_TOO_LARGE);
  const at_ = (path: string, dir: string) => path === dir || under(path, dir);
  /** Where each file is now, by its id. */
  const places = () => new Map([...files].map(([path, f]) => [f.id, path]));
  /**
   * Every version at the path or below it, or of a file that is there now, that isn't a file's present one, those that
   * deletes added included.
   */
  const past = (p: string, before = Number.POSITIVE_INFINITY) => {
    const now = places();
    return [...versions].flatMap(([id, list]) => {
      const path = now.get(id);
      const there = path !== undefined && at_(path, p);
      return (path === undefined ? list : list.slice(0, -1)).filter(
        (v) => v.change < before && (there || at_(v.path, p)),
      );
    });
  };
  /** The id of the newest change. As on the real drive, no two versions have the same one. */
  let lastId = 0;
  const record = (
    id: string,
    kind: Version["kind"],
    path: string,
    body: Buffer | null,
    change: number,
  ) => {
    const list = versions.get(id) ?? [];
    const actor = actorNow();
    const now = Date.now();
    const prev = list.at(-1);
    if (
      kind === "save" &&
      prev?.kind === "save" &&
      prev.actor === actor &&
      prev.path === path &&
      minuteOf(prev.saved) === minuteOf(now)
    ) {
      prev.body = body;
      prev.saved = now;
    } else list.push({ change, kind, path, actor, at: now, saved: now, body });
    versions.set(id, list);
  };
  /**
   * Every change of a file, a link, a list and history, of a folder that somebody made as such, and every purge, oldest
   * first. As on the real drive, only a row about a file's content has a hash.
   */
  const log: (Omit<DriveChange, "at" | "path"> & { at: number; path: string })[] = [];
  const logged = (row: Pick<(typeof log)[number], "op" | "path"> & Partial<(typeof log)[number]>) =>
    log.push({
      id: row.id ?? ++lastId,
      operation: randomUUID(),
      oldPath: null,
      actor: actorNow(),
      at: Date.now(),
      hash: null,
      restoredFrom: null,
      ...row,
      fileId: row.fileId ?? "",
    });
  /** The newest change of these kinds, or of any, at the path or below it. */
  const newest = (p: string, ops?: FileChange[]) =>
    log.findLast(
      (c) =>
        (!ops || (ops as string[]).includes(c.op)) &&
        [c.path, c.oldPath].some((path) => path !== null && at_(path, p)),
    );
  /** The file that was at the path then (a change's id, or a time), and the version it had. */
  const fileAt = (p: string, moment: number | Date) => {
    for (const [id, list] of versions) {
      const version = list.findLast((v) =>
        typeof moment === "number" ? v.change <= moment : v.at <= moment.getTime(),
      );
      if (version?.body && version.path === p) return { id, version, body: version.body };
    }
    return undefined;
  };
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
        hash: hashOf(f.body),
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
        hash: null,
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
        hash: null,
      };
    return undefined;
  };
  const put = (
    p: string,
    body: Buffer,
    o?: { ifMatch?: string; ifNoneMatch?: "*"; executable?: boolean },
    /** A restore, of this version; `id` is the one a file that isn't there gets. */
    restored?: { id: string; from: number },
    /** Of a change that is more than this one row. */
    operation = randomUUID() as string,
  ) => {
    checkName(p);
    if (body.length > DRIVE_MAX_BYTES) throw new DriveError(413, "too_large", DRIVE_TOO_LARGE);
    noFileAbove(p);
    const cur = files.get(p);
    if (o?.ifNoneMatch === "*" && cur) throw new DriveError(412, "stale", "file already exists");
    if (o?.ifMatch && (!cur || etagOf(cur) !== o.ifMatch))
      throw new DriveError(412, "stale", "version conflict");
    const id = cur?.id ?? restored?.id ?? randomUUID();
    const now = Date.now();
    const change = ++lastId;
    const f: File = {
      id,
      version: (cur?.version ?? versions.get(id)?.length ?? 0) + 1,
      body,
      modifiedAt: iso(now),
      executable: o?.executable ?? cur?.executable ?? false,
      last: { change, path: p, actor: actorNow(), at: now },
    };
    files.set(p, f);
    mkdirs(p);
    if (keeps(p)) record(id, restored ? "restore" : cur ? "save" : "create", p, body, change);
    logged({
      id: change,
      operation,
      at: now,
      op: restored ? "restore" : cur ? "write" : "create",
      fileId: id,
      path: p,
      hash: hashOf(body),
      restoredFrom: restored?.from ?? null,
    });
    return etagOf(f);
  };
  /** The nearest folder above the path that has a list. */
  const carrierAbove = (p: string): string | undefined => {
    for (let d = parent(p); ; d = parent(d)) {
      if (acls.has(d)) return d;
      if (d === "/") return undefined;
    }
  };
  /**
   * The list a deleted file gets as its own when it comes back to `dest`, as on the real drive: the one it had, else
   * none at another path than `from`, its own. At its own path it gets the last list of the folder that gave it access,
   * unless that folder still does or the one there now grants nothing more.
   */
  const listOnReturn = (id: string, from: string, dest: string): AclEntry[] | undefined => {
    const was = gone.get(id);
    if (!was || was.own) return was?.own;
    if (dest !== from) return undefined;
    const above = carrierAbove(dest);
    if (above === undefined || identify(above) === was.carrier) return undefined;
    const last = (was.carrier !== undefined && lastEntries.get(was.carrier)) || [];
    const covered = (acls.get(above) as AclEntry[]).every((now) =>
      last.some((then) => then.principal === now.principal && (then.write || !now.write)),
    );
    return covered ? undefined : last;
  };
  /** Takes the file at the path away, with its own list. */
  const deleted = (p: string, operation = randomUUID()) => {
    const f = files.get(p);
    if (!f) return;
    const above = carrierAbove(p);
    gone.set(f.id, {
      own: acls.get(p),
      carrier: above === undefined ? undefined : identify(above),
    });
    files.delete(p);
    acls.delete(p);
    const change = ++lastId;
    if (keeps(p)) record(f.id, "delete", p, null, change);
    logged({ id: change, operation, op: "delete", fileId: f.id, path: p, hash: hashOf(f.body) });
  };
  const movedFile = (f: File, from: string, to: string, operation: string) => {
    const change = ++lastId;
    files.delete(from);
    files.set(to, f);
    mkdirs(to);
    f.last = { change, path: to, actor: actorNow(), at: Date.now() };
    // As the real drive: also one that leaves a folder with history for one without.
    if (keeps(from) || keeps(to)) record(f.id, "move", to, f.body, change);
    logged({ id: change, operation, op: "move", fileId: f.id, path: to, oldPath: from });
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
      const found = newest(at(asked), ops);
      return found && iso(found.at);
    },
    async lastChangeId(asked) {
      return newest(at(asked))?.id;
    },
    async versions(p) {
      const f = files.get(at(p));
      if (!f) return undefined;
      return (versions.get(f.id) ?? []).toReversed().map((v) => ({
        id: v.change,
        path: v.path,
        kind: v.kind,
        actor: v.actor,
        at: iso(v.saved),
        size: v.body?.length ?? null,
        hash: v.body && hashOf(v.body),
        hasContent: v.body !== null,
      }));
    },
    // Without `recursive`, only the rows of the path itself.
    async changes(asked, { recursive, op, since, cursor } = {}) {
      const p = followed(at(asked));
      noFileAbove(p);
      const there = (path: string | null) =>
        path !== null && (recursive ? at_(path, p) : path === p);
      const found = log
        .filter(
          (c) =>
            (there(c.path) || there(c.oldPath)) &&
            (op === undefined || c.op === op) &&
            (since === undefined || c.at >= since.getTime()) &&
            (cursor === undefined || c.id < cursor),
        )
        .sort((a, b) => b.id - a.id);
      const page = found.slice(0, CHANGES_MAX).map((c) => ({ ...c, at: iso(c.at) }));
      const next = found.length > CHANGES_MAX ? page.at(-1)?.id : undefined;
      return next === undefined ? { changes: page } : { changes: page, next };
    },
    async read(p, o) {
      if (o?.at === undefined) {
        const f = files.get(at(p));
        return f ? { body: f.body, etag: etagOf(f) } : undefined;
      }
      const path = followed(at(p));
      noFileAbove(path);
      const then = fileAt(path, o.at);
      const etag = then && `"${then.id}:c${then.version.change}:${hashOf(then.body).slice(0, 8)}"`;
      return then && { body: then.body, etag: etag as string };
    },
    async readStream(p, o) {
      const found = await client.read(p, o);
      if (!found) return undefined;
      const { Readable } = await import("node:stream");
      return {
        body: Readable.from([found.body]),
        size: found.body.length,
        etag: found.etag,
        ...(o?.at === undefined ? {} : { hashStart: hashOf(found.body).slice(0, 8) }),
      };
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
      const operation = randomUUID();
      const f = files.get(from);
      if (f) {
        // The file's own list goes with it.
        const list = acls.get(from);
        if (acls.delete(from) && list) acls.set(to, list);
        movedFile(f, from, to, operation);
        return;
      }
      const isDir = !links.has(from);
      // A link or a folder: the folder with everything under it, its anchors and ACLs included.
      const moved = (k: string) => `${to}${k.slice(from.length)}`;
      const inside = (k: string) => k === from || under(k, from);
      const rows = new Set([...ids.keys(), ...files.keys()].filter(inside));
      for (const k of rows) {
        const file = files.get(k);
        if (file) movedFile(file, k, moved(k), operation);
        else logged({ op: "move", fileId: ids.get(k), path: moved(k), oldPath: k, operation });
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
      // A folder without anything in it, which only the fake has.
      if (rows.size === 0) logged({ op: "move", path: to, oldPath: from, operation });
    },
    async remove(asked) {
      deleted(at(asked));
    },
    async removeFolder(asked) {
      const p = at(asked);
      const all = new Set([...files.keys(), ...links.keys(), ...dirs, ...ids.keys()]);
      if ([...all].filter((k) => k === p || under(k, p)).length > most) throw tooLarge();
      const operation = randomUUID();
      // A file or a link at the path itself isn't a folder: it has no row.
      const inside = files.has(p) || links.has(p) ? under : at_;
      for (const k of new Set([...ids.keys(), ...files.keys()].filter((k) => inside(k, p)))) {
        const op = links.has(k) ? "unlink" : "delete";
        if (files.has(k)) deleted(k, operation);
        else logged({ op, operation, fileId: ids.get(k), path: k });
      }
      for (const k of [...links.keys()]) if (under(k, p)) links.delete(k);
      for (const k of [...ids.keys()]) if (k === p || under(k, p)) ids.delete(k);
      for (const k of [...dirs]) if (k === p || under(k, p)) dirs.delete(k);
      // The folder's own anchors and ACLs go with it.
      for (const m of [acls, anchors] as Map<string, unknown>[])
        for (const k of [...m.keys()]) if (k === p || under(k, p)) m.delete(k);
    },
    // As the real drive: all of it or nothing, and never a file's present version.
    async purge(asked, { before } = {}) {
      const p = at(asked);
      const gone = new Set(past(p, before));
      if (gone.size > most) throw tooLarge();
      for (const [k, list] of [...versions]) {
        const left = list.filter((v) => !gone.has(v));
        if (left.length > 0) versions.set(k, left);
        else versions.delete(k);
      }
      logged({ op: "purge", path: p });
    },
    async glob(asked, pattern) {
      if (pattern !== "**") throw invalid("the fake only knows **");
      const p = at(asked);
      const all = [...files.keys()].filter((k) => under(k, p)).sort();
      return {
        paths: all.slice(0, GLOB_MAX).map((k) => `${asked}${k.slice(p.length)}`),
        complete: all.length <= GLOB_MAX,
      };
    },
    async link(asked, target) {
      checkName(asked);
      const p = at(asked);
      if (!entry(target)) throw notFound();
      const operation = randomUUID();
      const to = followed(at(target));
      if (!files.has(to) && !ids.has(to))
        logged({ op: "policy", operation, fileId: identify(to), path: to });
      links.set(p, target);
      logged({ op: "link", operation, fileId: identify(p), path: p });
      mkdirs(p);
    },
    async unlink(asked) {
      const p = at(asked);
      if (!links.delete(p)) throw notFound();
      logged({ op: "unlink", fileId: ids.get(p), path: p });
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
      const operation = randomUUID();
      const isNew = !files.has(p) && !ids.has(p);
      const id = identify(p);
      lastEntries.set(id, entries);
      if (isNew) logged({ op: "policy", operation, fileId: id, path: p });
      logged({ op: "acl", operation, fileId: id, path: p });
      return { id };
    },
    // As the real drive: a folder that was only made for its list is a folder nobody made again.
    async removeAcl(path) {
      checkName(path);
      const p = followed(at(path));
      if (!acls.delete(p)) return false;
      const row = { operation: randomUUID(), fileId: identify(p), path: p };
      logged({ op: "acl", ...row });
      if (!files.has(p) && !anchors.has(p)) {
        logged({ op: "policy", ...row });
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
      logged({ op: "policy", fileId: identify(p), path: p });
      // As the real drive: what a file is when its history is turned on is its first version.
      for (const [k, { id, body, last }] of files)
        if (under(k, p) && keeps(k) && !versions.get(id)?.length)
          versions.set(id, [{ ...last, kind: "baseline", saved: last.at, body }]);
    },
    // A file comes back as it was then; a folder with what was at each path under it then, and nothing at the other
    // paths. A link has no history.
    async restore(asked, moment, { to, overwrite, ifMatch, ifUnchangedSince } = {}) {
      if (ifMatch !== undefined && ifUnchangedSince !== undefined)
        throw invalid("give if_match or if_unchanged_since, not both");
      const p = followed(at(asked));
      const refuseChanged = (path: string, last = newest(path)) => {
        if (ifUnchangedSince !== undefined && (last?.id ?? 0) > ifUnchangedSince)
          throw new DriveError(412, "stale", `${path} changed after change ${ifUnchangedSince}`);
      };
      noFileAbove(p);
      const file = fileAt(p, moment);
      if (file) {
        const dest = to === undefined ? p : followed(at(to));
        const cur = files.get(dest);
        // As the real drive: only a row of the path itself counts, not one of what is below it.
        refuseChanged(
          dest,
          log.findLast((c) => c.path === dest || c.oldPath === dest),
        );
        if (ifMatch !== undefined && (!cur || etagOf(cur) !== ifMatch))
          throw new DriveError(412, "stale", "file changed since it was read");
        if (!cur && dirExists(dest))
          throw new DriveError(409, "is_a_directory", "path is a folder");
        if (cur && cur.id !== file.id && !overwrite) throw alreadyExists();
        const source = { from: file.version.change };
        // As the real drive: the same content again is a row of the log, and no version.
        if (cur?.body.equals(file.body)) {
          logged({
            op: "restore",
            fileId: cur.id,
            path: dest,
            hash: hashOf(file.body),
            restoredFrom: source.from,
          });
          return;
        }
        // A file that is still somewhere else stays: what is written here is another one.
        const id = places().has(file.id) ? randomUUID() : file.id;
        const own = !cur && id === file.id ? listOnReturn(id, p, dest) : undefined;
        put(dest, Buffer.from(file.body), undefined, { ...source, id });
        if (own) {
          acls.set(dest, own);
          lastEntries.set(id, own);
          logged({ op: "acl", fileId: id, path: dest });
        }
        return;
      }
      const back = [...versions].flatMap(([id, list]) => {
        const version = list.findLast((v) =>
          typeof moment === "number" ? v.change <= moment : v.at <= moment.getTime(),
        );
        return version?.body && under(version.path, p)
          ? [{ id, path: version.path, body: version.body, from: version.change }]
          : [];
      });
      if (back.length === 0) throw notFound();
      if (to !== undefined || overwrite || ifMatch !== undefined)
        throw invalid("to, overwrite and if_match are for a file; a folder restore takes none");
      refuseChanged(p);
      const operation = randomUUID();
      const paths = new Set(back.map((b) => b.path));
      for (const [path, f] of [...files])
        if (under(path, p) && !paths.has(path) && versions.has(f.id)) deleted(path, operation);
      // A file at the path is written over. Without one, the file of then comes back, or a new one if that is elsewhere.
      for (const { id, path, body, from } of back) {
        if (files.get(path)?.body.equals(body)) continue;
        const own = places().has(id) ? randomUUID() : id;
        put(path, Buffer.from(body), undefined, { id: own, from }, operation);
      }
    },
  };

  const holds = new Map<string, { path?: string; released: Promise<void> }[]>();
  const waiting = new Map<string, number>();
  let down: Promise<void> | undefined;
  const ended = <T>(call: Promise<T>, { timeoutMs, signal }: CallOptions): Promise<T> =>
    new Promise((resolve, reject) => {
      const abort = () => reject(signal?.reason);
      const timer =
        timeoutMs === undefined
          ? undefined
          : setTimeout(
              () => reject(new DriveError(504, "timeout", "The drive didn't answer in time.")),
              timeoutMs,
            );
      signal?.addEventListener("abort", abort);
      call.then(resolve, reject).finally(() => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
      });
    });
  /** Which argument of a call has its own limit and signal. */
  const options: Partial<Record<string, number>> = {
    write: 2,
    move: 2,
    remove: 1,
    removeFolder: 1,
    unlink: 1,
    purge: 1,
  };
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
        const own = args[options[method] ?? args.length] as CallOptions | undefined;
        if (own?.signal?.aborted) return Promise.reject(own.signal.reason);
        const timeoutMs = own?.timeoutMs ?? o.timeoutMs;
        return ended(run(), { timeoutMs, signal: own?.signal });
      },
    ]),
  ) as unknown as Omit<DriveClient, "as" | "within">;

  /** Which argument of a call that changes something is the path it changes. */
  const changing = {
    write: 0,
    copy: 1,
    move: 1,
    remove: 0,
    removeFolder: 0,
    purge: 0,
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
    for (const [method, i] of Object.entries(changing))
      wrapped[method] = async (...args) => {
        const fn = (self as unknown as typeof wrapped)[method] as (typeof wrapped)[string];
        const out = await acting.run(actor ?? "brownie", () => fn(...args));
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
      lastChangeId: (p, o) => drive.lastChangeId(p, o),
      glob: (p, pattern) => drive.glob(p, pattern),
      versions: (p) => drive.versions(p),
      changes: (p, o) => drive.changes(p, o),
      async read(p, o) {
        check(p);
        return drive.read(p, o);
      },
      async readStream(p, o) {
        check(p);
        return drive.readStream(p, o);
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
      async move(from, to, o) {
        checkEntry(from);
        checkEntry(to);
        if (taken(to)) throw alreadyExists();
        return drive.move(from, to, o);
      },
      async remove(p, o) {
        checkEntry(p);
        refuseLink(p);
        return drive.remove(p, o);
      },
      async removeFolder(p, o) {
        checkEntry(p);
        refuseLink(p);
        return drive.removeFolder(p, o);
      },
      async purge(p, o) {
        check(p);
        return drive.purge(p, o);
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
      async unlink(p, o) {
        checkEntry(p);
        return drive.unlink(p, o);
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
      async restore(p, moment, o) {
        check(p);
        if (o?.to !== undefined) check(o.to);
        return drive.restore(p, moment, o);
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
    pastVersions: (p) => past(p).length,
    saveByRename(p, body, { tmp = `.${randomUUID().slice(0, 8)}.tmp`, by } = {}) {
      const target = at(p);
      if (!files.has(target)) throw notFound();
      const temporary = `${parent(target)}/${tmp}`;
      acting.run(by ?? "brownie", () => {
        put(temporary, Buffer.from(body));
        const operation = randomUUID();
        put(target, Buffer.from(body), undefined, undefined, operation);
        deleted(temporary, operation);
      });
      if (by === undefined) actors.delete(p);
      else actors.set(p, by);
    },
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
