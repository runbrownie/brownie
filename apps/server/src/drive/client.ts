import { Readable } from "node:stream";
import type { components } from "./api-types.ts";

export type DriveEntry = {
  /** The drive's own id: it survives a move and ends with a delete. Null for a folder nobody made as such. */
  id: string | null;
  path: string;
  name: string;
  kind: "file" | "dir" | "link";
  size: number | null;
  etag: string;
  modifiedAt: string;
  canWrite: boolean;
  linkTarget: string | null;
  /** A file only: what a mount shows as `+x`. */
  executable: boolean;
  /** Of a file's content, as in `DriveVersion`; null for anything else. */
  hash: string | null;
};
/** One version of a file. Saves by one principal in a short while can be one version. */
export type DriveVersion = {
  /** The change that made it. */
  id: number;
  /** Where the file was then: `read` takes this path with `id`, also after a rename. */
  path: string;
  kind: "save" | "create" | "restore" | "move" | "delete" | "baseline";
  actor: string;
  /** Its last merged save, ISO in UTC. */
  at: string;
  size: number | null;
  /** Of the content: a move has that of the version before it, a delete none. */
  hash: string | null;
  hasContent: boolean;
};
/** One row of the drive's log. */
export type DriveChange = {
  id: number;
  op: string;
  /** Rows that one call, or one save by rename, wrote share it; so can rows of unrelated changes. */
  operation: string;
  fileId: string;
  path: string | null;
  oldPath: string | null;
  actor: string;
  at: string;
  /**
   * Of the file's content: a delete has what the file had last, a move none. Null for what isn't about a file's content:
   * a folder, a link, a list, history and a purge.
   */
  hash: string | null;
  /** A restore's: the version whose content it wrote. */
  restoredFrom: number | null;
};
export type AclEntry = { principal: `user:${string}` | `group:${string}`; write: boolean };

export const DRIVE_NAME_REFUSED = "The drive doesn't allow this name.";
/** `DRIVE_OUTSIDE_FOLDER` without its advice. */
export const DRIVE_LINK_LEADS_OUT = "A link in this path leads out of the agent's folder.";
export const DRIVE_OUTSIDE_FOLDER = `${DRIVE_LINK_LEADS_OUT} Delete the link and try again.`;
export const DRIVE_TOO_LARGE = "Too large. The limit is 72 MB.";
/** The largest file the drive takes: the mindmount API's request body limit. */
export const DRIVE_MAX_BYTES = 72 * 1024 * 1024;

export class DriveError extends Error {
  readonly folders?: readonly string[];

  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    options?: ErrorOptions & {
      /** `outside_folder`: the folders the client was made for. For the server only, never in a message or an answer. */
      folders?: readonly string[];
    },
  ) {
    super(message, options);
    this.folders = options?.folders;
    this.name = "DriveError";
  }
}

/**
 * The drive didn't answer: the call timed out, or the connection was refused or dropped. It may still carry the call
 * out, now or later.
 */
export const noAnswer = (e: unknown): boolean =>
  e instanceof DriveError && (e.code === "timeout" || e.code === "connection_lost");

/**
 * Whether a change on the drive that failed this way may still be carried out. Only an answer below 500 says that it
 * won't be: a 5xx can come from a proxy, or from a drive that did it.
 */
export const mayLand = (e: unknown): boolean => !(e instanceof DriveError && e.status < 500);

/** Whether a client made for some folders was refused a path that isn't in them. */
export const isOutsideFolder = (e: unknown): boolean =>
  e instanceof DriveError && e.code === "outside_folder";

/** The kinds of change that people make to files: a list, an anchor or a link isn't one. */
export type FileChange = "create" | "write" | "edit" | "move" | "delete" | "restore";

/** `timeoutMs`: this call's own limit, in place of the client's. Once `signal` aborts, the call fails with its reason. */
export type CallOptions = { timeoutMs?: number; signal?: AbortSignal };

export type RestoreOptions = {
  to?: string;
  overwrite?: boolean;
  ifMatch?: string;
  ifUnchangedSince?: number;
};

export interface DriveClient {
  /** The same drive for one principal's action: what it changes there is recorded as theirs. */
  as(principalId: string): DriveClient;
  /** `timeoutMs`: this call's own limit, in place of the client's. */
  stat(path: string, o?: { timeoutMs?: number }): Promise<DriveEntry | undefined>;
  list(path: string): Promise<DriveEntry[]>;
  /** What has these ids now, wherever it is, by id. An id the drive no longer has is left out. */
  find(ids: string[]): Promise<Map<string, DriveEntry>>;
  /**
   * When the newest change of these kinds in the folder was, at any depth, as ISO in UTC. A move counts where it came from
   * and where it went. Once `signal` aborts nothing more is asked, and the call fails with its reason.
   */
  lastChange(
    path: string,
    ops: FileChange[],
    o?: { signal?: AbortSignal },
  ): Promise<string | undefined>;
  /** The id of the newest change of any kind in the folder, at any depth. Ids only grow. */
  lastChangeId(path: string, o?: { signal?: AbortSignal }): Promise<number | undefined>;
  /**
   * The files at any depth that match, up to the drive's 1,000. `complete`: these are all. None for a missing folder.
   */
  glob(path: string, pattern: string): Promise<{ paths: string[]; complete: boolean }>;
  /** The versions of the file now at the path, newest first, all pages. Undefined: no file is there. */
  versions(path: string): Promise<DriveVersion[] | undefined>;
  /**
   * One page of up to 1,000 rows of the log, newest first. `next` is absent on the last one. A page can be empty and have
   * a `next`.
   */
  changes(
    path: string,
    o?: { recursive?: boolean; op?: string; since?: Date; cursor?: number },
  ): Promise<{ changes: DriveChange[]; next?: number }>;
  /**
   * `at`: the file that was at the path right after that change, with the last content of the version it had then.
   * Undefined when none was there. The caller first checks that the path is still the file's own, and then compares
   * `hashStart` with the version's hash.
   */
  read(path: string, o?: { at?: number }): Promise<{ body: Buffer; etag: string } | undefined>;
  readStream(
    path: string,
    o?: { at?: number },
  ): Promise<
    | {
        body: NodeJS.ReadableStream;
        size: number;
        etag: string;
        /** With `at`: how the `DriveVersion.hash` of this content begins (8 digits). */
        hashStart?: string;
      }
    | undefined
  >;
  /** `timeoutMs`: this call's own limit, in place of the client's. */
  write(
    path: string,
    body: Buffer | NodeJS.ReadableStream,
    /** `executable`: without it a new file is not executable and a replaced one keeps its flag. */
    o?: { ifMatch?: string; ifNoneMatch?: "*"; executable?: boolean; timeoutMs?: number },
  ): Promise<{ etag: string }>;
  /**
   * `ifNoneMatch: "*"`: a file already at `to` fails the copy (the drive's `stale`) and is never replaced. The copy
   * doesn't take the source's executable flag: a caller that keeps it passes `executable`.
   */
  copy(from: string, to: string, o?: { ifNoneMatch?: "*"; executable?: boolean }): Promise<void>;
  /** Never replaces anything: a taken `to` fails with 409 `already_exists`. */
  move(from: string, to: string, o?: CallOptions): Promise<void>;
  /** A missing path is success. */
  remove(path: string, o?: CallOptions): Promise<void>;
  /** Deletes the folder and everything in it. A missing folder is success. Over the drive's limit: `too_large`. */
  removeFolder(path: string, o?: CallOptions): Promise<void>;
  /**
   * Removes the past versions at or below the path, also those of files that are gone, and never a file's present one.
   * `before`: only those that a change with a lower id made. A delete adds a version of its own, and no two versions have
   * the same change. A path the drive doesn't know is success. Over the drive's limit: `too_large`.
   */
  purge(path: string, o?: CallOptions & { before?: number }): Promise<void>;
  link(path: string, target: string): Promise<void>;
  unlink(path: string, o?: CallOptions): Promise<void>;
  /** Creates the folder when it's missing. Answers with the id of what the list was written on. */
  setAcl(path: string, entries: AclEntry[]): Promise<{ id: string }>;
  /**
   * What is at the path has its folder's access again. False when it has no list of its own, or nothing is there. A
   * folder loses its id with its list, and an empty one is gone.
   */
  removeAcl(path: string): Promise<boolean>;
  /** Creates the folder when it's missing. */
  setAnchor(path: string, history: "on" | "off"): Promise<void>;
  /**
   * Writes what was at the path at that moment, or right after that change, back as a new version: at `to`, or at the
   * path. A `to` that another file has is refused (409 `already_exists`) without `overwrite`. A folder takes neither,
   * and files made in it since are deleted.
   * One of two checks on where it goes, each made with the restore as one step and refused with 412 `stale`. `ifMatch`:
   * the file there has this etag. `ifUnchangedSince`: nothing changed at that path after this change, whatever is there
   * now; it goes before the 409. The path is checked first, and the content afterwards, as for `read`.
   */
  restore(path: string, at: Date | number, o?: RestoreOptions): Promise<void>;
  /**
   * This drive with a token for `folders` only: any other path is refused (403 `outside_folder`). `stat`, `list`,
   * `find`, `lastChange`, `lastChangeId`, `glob`, `versions` and `changes` are this client's own. `link`'s token also
   * covers its target. It goes together with `as`, in either order.
   */
  within(folders: readonly string[]): DriveClient;
}

type EntryMeta = components["schemas"]["EntryMeta"];

/** The drive's own form may carry an offset or microseconds: the API's is always ISO in UTC, to the millisecond. */
const isoTime = (raw: string) => new Date(raw).toISOString();

const toEntry = (m: EntryMeta): DriveEntry => ({
  id: m.node_id ?? null,
  path: m.path,
  name: m.name,
  kind: m.kind,
  size: m.size_bytes ?? null,
  etag: m.etag ?? "",
  modifiedAt: m.modified_at ? isoTime(m.modified_at) : "",
  canWrite: m.can_write,
  linkTarget: m.link_target ?? null,
  executable: m.executable === true,
  hash: m.content_hash ?? null,
});

/** `/a b/c` → `/a%20b/c`: each segment encoded, the slashes kept. */
const encodePath = (p: string) =>
  p
    .split("/")
    .map((s) => encodeURIComponent(s))
    .join("/");

/** The etag of a version is `"<file>:c<change>:<start of the content's hash>"`. */
const hashStart = (etag: string) => /:c\d+:([0-9a-f]{8})"$/.exec(etag)?.[1];

async function failure(res: Response, folders?: readonly string[]): Promise<DriveError> {
  let code = "";
  let message = "";
  try {
    const body = (await res.json()) as { code?: string; message?: string };
    code = body.code ?? "";
    message = body.message ?? "";
  } catch (e) {
    const cut = callFailure(e);
    if (noAnswer(cut)) throw cut;
    // not JSON: the status alone says it
  }
  if (code === "invalid_path")
    return new DriveError(res.status, "name_refused", DRIVE_NAME_REFUSED);
  if (res.status === 403) {
    const own = new DriveError(403, "forbidden", message || "Forbidden");
    return folders
      ? new DriveError(403, "outside_folder", DRIVE_OUTSIDE_FOLDER, { folders, cause: own })
      : own;
  }
  if (res.status === 412) return new DriveError(412, "stale", message || "The file changed.");
  if (res.status === 413 || code === "too_large")
    return new DriveError(413, "too_large", DRIVE_TOO_LARGE);
  return new DriveError(
    res.status,
    code || "drive_error",
    message || `The drive answered ${res.status}.`,
  );
}

/**
 * A call that failed before its answer was complete. A body's own error (a stream that refused to go on, e.g. over a
 * cap) is the failure; a timeout and a refused or dropped connection are drive errors (`noAnswer`), never a bare one.
 */
export function callFailure(e: unknown): unknown {
  for (let c: unknown = e; c instanceof Error; c = c.cause) if (c instanceof DriveError) return c;
  if (e instanceof Error && e.name === "TimeoutError")
    return new DriveError(504, "timeout", "The drive didn't answer in time.", { cause: e });
  // `fetch` reports every network failure as a TypeError, in the request ("fetch failed") and in the body ("terminated").
  if (e instanceof TypeError)
    return new DriveError(502, "connection_lost", "The connection to the drive failed.", {
      cause: e,
    });
  return e;
}
const failed = (e: unknown): never => {
  throw callFailure(e);
};

const toVersion = (v: components["schemas"]["VersionEntry"]): DriveVersion => ({
  id: v.change_id,
  path: v.path,
  kind: v.kind,
  actor: v.actor,
  at: isoTime(v.updated_at),
  size: v.size_bytes ?? null,
  hash: v.content_hash ?? null,
  hasContent: v.has_content,
});

const toChange = (c: components["schemas"]["ChangeEntry"]): DriveChange => ({
  id: c.id,
  op: c.op,
  operation: c.operation_id,
  fileId: c.node_id,
  path: c.path ?? null,
  oldPath: c.old_path ?? null,
  actor: c.actor,
  at: isoTime(c.created_at),
  hash: c.content_hash ?? null,
  restoredFrom: (c.context as { source_change_id?: number } | null)?.source_change_id ?? null,
});

/** The most rows of the log the drive answers in one page. */
const CHANGES_MAX = 1000;
/** The most ids the drive looks up in one call. */
const LOOKUP_MAX = 1000;
/** The most paths it answers for one glob. */
const GLOB_MAX = 1000;

type HttpDriveOptions = {
  url: string;
  /** The server's token. `act`: the principal the call is made for (`as`). `paths`: the only folders it is for (`within`). */
  token: (o: { act?: string; paths?: readonly string[] }) => Promise<string>;
  fetch?: typeof fetch;
  /** Ends every call that takes longer, its answer's body included, with a `timeout` error. None when absent. */
  timeoutMs?: number;
};

export function httpDriveClient(o: HttpDriveOptions): DriveClient {
  return driveClient(o);
}

function driveClient(
  o: HttpDriveOptions,
  act?: string,
  limited?: { folders: readonly string[]; outer: DriveClient },
): DriveClient {
  const base = o.url.replace(/\/$/, "");
  const doFetch = o.fetch ?? fetch;

  const call = async (
    method: string,
    pathAndQuery: string,
    init: {
      json?: unknown;
      body?: Buffer | NodeJS.ReadableStream;
      headers?: Record<string, string>;
      /** What the token covers besides the client's folders. */
      alsoCovers?: string;
    } & CallOptions = {},
  ): Promise<Response> => {
    const { alsoCovers } = init;
    const paths = limited && [...limited.folders, ...(alsoCovers ? [alsoCovers] : [])];
    const headers: Record<string, string> = {
      authorization: `Bearer ${await o.token({ act, paths })}`,
      ...init.headers,
    };
    let body: RequestInit["body"];
    if (init.json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(init.json);
    } else if (init.body) {
      headers["content-type"] = "application/octet-stream";
      body = Buffer.isBuffer(init.body)
        ? new Uint8Array(init.body)
        : (Readable.from(init.body) as unknown as RequestInit["body"]);
    }
    const timeoutMs = init.timeoutMs ?? o.timeoutMs;
    const signals = [
      init.signal,
      timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs),
    ].filter((s) => s !== undefined);
    return doFetch(`${base}${pathAndQuery}`, {
      method,
      headers,
      body,
      duplex: "half",
      ...(signals.length === 0 ? {} : { signal: AbortSignal.any(signals) }),
    } as RequestInit).catch(failed);
  };
  const query = (p: string, extra: Record<string, string> = {}) =>
    `?${new URLSearchParams({ path: p, ...extra }).toString()}`;
  const ok = async (res: Response) => {
    if (!res.ok) throw await failure(res, limited?.folders);
    return res;
  };
  /** For an answer whose body isn't read (a 404 is one, not a failure): cancelling the body frees the connection. */
  const missing = (res: Response) => {
    void res.body?.cancel().catch(() => {});
  };
  const json = async <T>(res: Response) => (await ok(res)).json().catch(failed) as Promise<T>;
  const file = (p: string) => `/v1/files${encodePath(p)}`;
  const fileAt = (p: string, at?: number) => `${file(p)}${at === undefined ? "" : `?at=${at}`}`;
  /** The newest change in the folder, at any depth: of this kind, or of any. */
  const newestChange = async (
    p: string,
    { op, signal }: { op?: FileChange; signal?: AbortSignal },
  ): Promise<components["schemas"]["ChangeEntry"] | undefined> => {
    let cursor: number | null | undefined;
    do {
      signal?.throwIfAborted();
      const o = {
        recursive: "true",
        limit: "1",
        ...(op ? { op } : {}),
        ...(cursor ? { cursor: `${cursor}` } : {}),
      };
      const res = await call("GET", `/v1/changes${query(p, o)}`, { signal });
      const page = await json<components["schemas"]["ChangesResponse"]>(res);
      const [change] = page.changes;
      if (change) return change;
      // A page can be empty though another follows.
      cursor = page.next_cursor;
    } while (cursor);
    return undefined;
  };
  /** The drive may close a long write before its answer is read: a read of the path says whether it's refused. */
  const closedWrite = async (
    p: string,
    closed: DriveError,
    timeoutMs?: number,
  ): Promise<DriveError> => {
    try {
      const res = await call("GET", file(p), { timeoutMs });
      if (res.status !== 404) await ok(res);
      missing(res);
    } catch (e) {
      if (e instanceof DriveError && e.code === "outside_folder") return e;
    }
    return closed;
  };

  const client: DriveClient = {
    as: (principalId) =>
      driveClient(
        o,
        principalId,
        limited && { folders: limited.folders, outer: limited.outer.as(principalId) },
      ),
    async stat(p, { timeoutMs } = {}) {
      if (limited) return limited.outer.stat(p, { timeoutMs });
      const res = await call("GET", `/v1/stat${query(p)}`, { timeoutMs });
      if (res.status === 404) {
        missing(res);
        return undefined;
      }
      return toEntry(await json<EntryMeta>(res));
    },
    async list(p) {
      if (limited) return limited.outer.list(p);
      const out: DriveEntry[] = [];
      let cursor: string | null | undefined;
      do {
        const res = await call("GET", `/v1/list${query(p, cursor ? { cursor } : {})}`);
        if (res.status === 404) {
          missing(res);
          return out;
        }
        const page = await json<components["schemas"]["ListResponse"]>(res);
        out.push(...page.entries.map(toEntry));
        cursor = page.next_cursor;
      } while (cursor);
      return out;
    },
    async find(ids) {
      if (limited) return limited.outer.find(ids);
      const out = new Map<string, DriveEntry>();
      for (let i = 0; i < ids.length; i += LOOKUP_MAX) {
        const node_ids = ids.slice(i, i + LOOKUP_MAX);
        const res = await call("POST", "/v1/lookup", { json: { node_ids } });
        for (const m of (await json<components["schemas"]["LookupResponse"]>(res)).entries)
          if (m.node_id) out.set(m.node_id, toEntry(m));
      }
      return out;
    },
    async lastChange(p, ops, { signal } = {}) {
      if (limited) return limited.outer.lastChange(p, ops, { signal });
      const changes = await Promise.all(ops.map((op) => newestChange(p, { op, signal })));
      return changes
        .filter((change) => change !== undefined)
        .map((change) => isoTime(change.created_at))
        .sort()
        .at(-1);
    },
    async lastChangeId(p, { signal } = {}) {
      if (limited) return limited.outer.lastChangeId(p, { signal });
      return (await newestChange(p, { signal }))?.id;
    },
    async glob(p, pattern) {
      if (limited) return limited.outer.glob(p, pattern);
      const res = await call("POST", "/v1/glob", { json: { path: p, pattern, limit: GLOB_MAX } });
      if (res.status === 404) {
        missing(res);
        return { paths: [], complete: true };
      }
      const { paths, complete } = await json<components["schemas"]["GlobResponse"]>(res);
      return { paths, complete };
    },
    async versions(p) {
      if (limited) return limited.outer.versions(p);
      const out: DriveVersion[] = [];
      let cursor: number | null | undefined;
      do {
        const o: Record<string, string> = cursor ? { cursor: `${cursor}` } : {};
        const res = await call("GET", `/v1/versions${query(p, o)}`);
        if (res.status === 404) {
          missing(res);
          return undefined;
        }
        if (res.status === 409) {
          const err = await failure(res);
          if (err.code === "is_a_directory") return undefined;
          throw err;
        }
        const page = await json<components["schemas"]["VersionsResponse"]>(res);
        out.push(...page.versions.map(toVersion));
        cursor = page.next_cursor;
      } while (cursor);
      return out;
    },
    async changes(p, opts = {}) {
      if (limited) return limited.outer.changes(p, opts);
      const { recursive, op, since, cursor } = opts;
      const o = {
        limit: `${CHANGES_MAX}`,
        ...(recursive ? { recursive: "true" } : {}),
        ...(op ? { op } : {}),
        ...(since ? { since: since.toISOString() } : {}),
        ...(cursor === undefined ? {} : { cursor: `${cursor}` }),
      };
      const res = await call("GET", `/v1/changes${query(p, o)}`);
      const page = await json<components["schemas"]["ChangesResponse"]>(res);
      const changes = page.changes.map(toChange);
      return page.next_cursor ? { changes, next: page.next_cursor } : { changes };
    },
    async read(p, { at } = {}) {
      const res = await call("GET", fileAt(p, at));
      if (res.status === 404) {
        missing(res);
        return undefined;
      }
      await ok(res);
      const body = Buffer.from(await res.arrayBuffer().catch(failed));
      return { body, etag: res.headers.get("etag") ?? "" };
    },
    async readStream(p, { at } = {}) {
      const res = await call("GET", fileAt(p, at));
      if (res.status === 404) {
        missing(res);
        return undefined;
      }
      await ok(res);
      if (!res.body) throw new DriveError(res.status, "drive_error", "The drive sent no body.");
      const etag = res.headers.get("etag") ?? "";
      return {
        body: Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]),
        size: Number(res.headers.get("content-length") ?? 0),
        etag,
        ...(at === undefined ? {} : { hashStart: hashStart(etag) }),
      };
    },
    async write(p, body, opts = {}) {
      const headers: Record<string, string> = {};
      if (opts.ifMatch) headers["if-match"] = opts.ifMatch;
      if (opts.ifNoneMatch) headers["if-none-match"] = opts.ifNoneMatch;
      if (opts.executable !== undefined)
        headers["x-mindmount-executable"] = String(opts.executable);
      const { timeoutMs } = opts;
      const res = await call("PUT", file(p), { body, headers, timeoutMs }).catch(
        async (e: unknown) => {
          if (limited && e instanceof DriveError && e.code === "connection_lost")
            throw await closedWrite(p, e, timeoutMs);
          throw e;
        },
      );
      const meta = await json<EntryMeta>(res);
      return { etag: meta.etag ?? "" };
    },
    async copy(from, to, opts = {}) {
      const headers: Record<string, string> = { "x-mindmount-copy-source": encodePath(from) };
      if (opts.ifNoneMatch) headers["if-none-match"] = opts.ifNoneMatch;
      if (opts.executable !== undefined)
        headers["x-mindmount-executable"] = String(opts.executable);
      await ok(await call("PUT", file(to), { headers }));
    },
    async move(from, to, opts) {
      await ok(await call("POST", "/v1/move", { ...opts, json: { from, to } }));
    },
    async remove(p, opts) {
      const res = await call("DELETE", file(p), opts);
      if (res.status === 404) missing(res);
      else await ok(res);
    },
    async removeFolder(p, opts) {
      const res = await call("POST", "/v1/delete-folder", { ...opts, json: { path: p } });
      if (res.status === 404) missing(res);
      else await ok(res);
    },
    async purge(p, { before, ...opts } = {}) {
      const json = { path: p, ...(before === undefined ? {} : { before: `${before}` }) };
      const res = await call("POST", "/v1/history/purge", { ...opts, json });
      if (res.status === 404) missing(res);
      else await ok(res);
    },
    // The API takes absolute paths; the mount shows the link relative to its folder.
    async link(p, target) {
      await ok(await call("POST", "/v1/links", { json: { path: p, target }, alsoCovers: target }));
    },
    async unlink(p, opts) {
      await ok(await call("DELETE", `/v1/links${query(p)}`, opts));
    },
    async setAcl(p, entries) {
      const mapped = entries.map((e) => {
        const [type, ...id] = e.principal.split(":");
        return {
          principal_type: type,
          principal_id: id.join(":"),
          can_read: true,
          can_write: e.write,
        };
      });
      const res = await call("PUT", "/v1/acl", { json: { path: p, entries: mapped } });
      return { id: (await json<components["schemas"]["AclResponse"]>(res)).carrier_id };
    },
    async removeAcl(p) {
      const res = await call("DELETE", `/v1/acl${query(p)}`);
      if (res.ok) return true;
      const err = await failure(res, limited?.folders);
      // The drive has no code of its own for this.
      if (err.status === 400 && err.message === "path is not an ACL carrier") return false;
      throw err;
    },
    async setAnchor(p, history) {
      await ok(await call("PUT", "/v1/anchors", { json: { path: p, history } }));
    },
    async restore(p, at, opts = {}) {
      const moment = typeof at === "number" ? `${at}` : at.toISOString();
      const json = {
        path: p,
        at: moment,
        to: opts.to,
        overwrite: opts.overwrite,
        if_match: opts.ifMatch,
        if_unchanged_since: opts.ifUnchangedSince,
      };
      // `to` has to be in the client's folders too: the drive checks it.
      await ok(await call("POST", "/v1/restore", { json }));
    },
    within(folders) {
      if (limited) throw new Error("already limited");
      if (folders.length === 0) throw new Error("no folders");
      return driveClient(o, act, { folders: [...folders], outer: client });
    },
  };
  return client;
}
