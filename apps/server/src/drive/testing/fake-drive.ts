import { randomUUID } from "node:crypto";
import {
  type AclEntry,
  DRIVE_NAME_REFUSED,
  DRIVE_TOO_LARGE,
  type DriveClient,
  type DriveEntry,
  DriveError,
} from "../client.ts";

const MAX_BYTES = 72 * 1024 * 1024;
const MAX_SEGMENT_BYTES = 255;

type File = { id: string; version: number; body: Buffer; modifiedAt: string };
type Version = { at: number; body: Buffer | null };

const notFound = () => new DriveError(404, "not_found", "not found");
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
    if (total > MAX_BYTES) {
      (body as { destroy?: () => void }).destroy?.();
      throw new DriveError(413, "too_large", DRIVE_TOO_LARGE);
    }
    chunks.push(b);
  }
  return Buffer.concat(chunks);
};

/**
 * An in-memory drive that holds the same contract as the real one (see drive-contract.ts). `missingFolder: "404"`
 * answers a delete of a missing folder as the real drive does (404, `DriveError`); by default it is a no-op.
 */
export function createFakeDrive(o: { missingFolder?: "404" } = {}): DriveClient & {
  acl(path: string): AclEntry[] | undefined;
  anchor(path: string): "on" | "off" | undefined;
  files(): Map<string, Buffer>;
} {
  const files = new Map<string, File>();
  const links = new Map<string, string>();
  const dirs = new Set<string>(["/"]);
  const acls = new Map<string, AclEntry[]>();
  const anchors = new Map<string, "on" | "off">();
  const versions = new Map<string, Version[]>();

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
  const entry = (p: string): DriveEntry | undefined => {
    const f = files.get(p);
    if (f)
      return {
        path: p,
        name: p.slice(p.lastIndexOf("/") + 1),
        kind: "file",
        size: f.body.length,
        etag: etagOf(f),
        modifiedAt: f.modifiedAt,
        canWrite: true,
        linkTarget: null,
      };
    const l = links.get(p);
    if (l !== undefined)
      return {
        path: p,
        name: p.slice(p.lastIndexOf("/") + 1),
        kind: "link",
        size: null,
        etag: `"link:${p}"`,
        modifiedAt: "",
        canWrite: true,
        linkTarget: l,
      };
    if (p !== "/" && dirExists(p))
      return {
        path: p,
        name: p.slice(p.lastIndexOf("/") + 1),
        kind: "dir",
        size: null,
        etag: "",
        modifiedAt: "",
        canWrite: true,
        linkTarget: null,
      };
    return undefined;
  };
  const put = (p: string, body: Buffer, o?: { ifMatch?: string; ifNoneMatch?: "*" }) => {
    checkName(p);
    if (body.length > MAX_BYTES) throw new DriveError(413, "too_large", DRIVE_TOO_LARGE);
    const cur = files.get(p);
    if (o?.ifNoneMatch === "*" && cur) throw new DriveError(412, "stale", "file already exists");
    if (o?.ifMatch && (!cur || etagOf(cur) !== o.ifMatch))
      throw new DriveError(412, "stale", "version conflict");
    const f: File = cur
      ? { ...cur, version: cur.version + 1, body, modifiedAt: new Date().toISOString() }
      : { id: randomUUID(), version: 1, body, modifiedAt: new Date().toISOString() };
    files.set(p, f);
    mkdirs(p);
    record(p, body);
    return etagOf(f);
  };

  return {
    async stat(p) {
      return entry(p);
    },
    async list(p) {
      const names = new Set<string>();
      for (const k of [...files.keys(), ...links.keys(), ...dirs])
        if (k !== p && under(k, p))
          names.add(`${p === "/" ? "" : p}/${k.slice(p === "/" ? 1 : p.length + 1).split("/")[0]}`);
      return [...names].sort().flatMap((n) => entry(n) ?? []);
    },
    async read(p) {
      const f = files.get(p);
      return f ? { body: f.body, etag: etagOf(f) } : undefined;
    },
    async readStream(p) {
      const f = files.get(p);
      if (!f) return undefined;
      const { Readable } = await import("node:stream");
      return { body: Readable.from([f.body]), size: f.body.length, etag: etagOf(f) };
    },
    // As the real drive: a write to a link writes its target, and the link stays.
    async write(p, body, o) {
      const bytes = await readAll(body);
      let to = p;
      for (let hops = 0; links.has(to) && hops < 16; hops++) to = links.get(to) as string;
      return { etag: put(to, bytes, o) };
    },
    async copy(from, to, o) {
      const f = files.get(from);
      if (!f) throw notFound();
      put(to, Buffer.from(f.body), o);
    },
    async move(from, to) {
      checkName(to);
      const f = files.get(from);
      if (f) {
        files.delete(from);
        record(from, null);
        files.set(to, f);
        mkdirs(to);
        record(to, f.body);
        return;
      }
      const e = entry(from);
      if (!e) throw notFound();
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
      for (const m of [links, acls, anchors] as Map<string, unknown>[])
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
      if (e.kind === "dir") dirs.add(to);
      mkdirs(to);
    },
    async remove(p) {
      if (!files.delete(p)) return;
      record(p, null);
      // The file's own list goes with it.
      acls.delete(p);
    },
    async removeFolder(p) {
      if (o.missingFolder === "404" && entry(p)?.kind !== "dir") throw notFound();
      for (const k of [...files.keys()]) {
        if (under(k, p)) {
          files.delete(k);
          record(k, null);
        }
      }
      for (const k of [...links.keys()]) if (under(k, p)) links.delete(k);
      for (const k of [...dirs]) if (k === p || under(k, p)) dirs.delete(k);
      // The folder's own anchors and ACLs go with it.
      for (const m of [acls, anchors] as Map<string, unknown>[])
        for (const k of [...m.keys()]) if (k === p || under(k, p)) m.delete(k);
    },
    async link(p, target) {
      checkName(p);
      if (!entry(target)) throw notFound();
      links.set(p, target);
      mkdirs(p);
    },
    async unlink(p) {
      if (!links.delete(p)) throw notFound();
    },
    async setAcl(p, entries) {
      checkName(p);
      // A file carries its own list; any other missing path becomes a folder.
      if (!files.has(p)) dirs.add(p);
      mkdirs(p);
      acls.set(p, entries);
    },
    async setAnchor(p, h) {
      checkName(p);
      dirs.add(p);
      mkdirs(p);
      anchors.set(p, h);
    },
    // A file comes back as it was at `at`; a folder with every file under it that existed then. A link has no history.
    async restore(p, at) {
      const then = (k: string) =>
        (versions.get(k) ?? []).filter((v) => v.at <= at.getTime()).at(-1);
      const paths = [...versions.keys()].filter((k) => k === p || under(k, p));
      const back = paths.flatMap((k) => {
        const body = then(k)?.body;
        return body ? [[k, body] as const] : [];
      });
      if (back.length === 0) throw notFound();
      for (const [k, body] of back) put(k, Buffer.from(body));
    },
    acl: (p) => acls.get(p),
    anchor: (p) => anchors.get(p),
    files: () => new Map([...files].map(([k, v]) => [k, v.body])),
  };
}
