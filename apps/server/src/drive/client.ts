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

/** Whether a client made for some folders was refused a path that isn't in them. */
export const isOutsideFolder = (e: unknown): boolean =>
  e instanceof DriveError && e.code === "outside_folder";

/** The kinds of change that people make to files: a list, an anchor or a link isn't one. */
export type FileChange = "create" | "write" | "edit" | "move" | "delete" | "restore";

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
  read(path: string): Promise<{ body: Buffer; etag: string } | undefined>;
  readStream(
    path: string,
  ): Promise<{ body: NodeJS.ReadableStream; size: number; etag: string } | undefined>;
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
  move(from: string, to: string): Promise<void>;
  /** A missing path is success. */
  remove(path: string): Promise<void>;
  /** Deletes the folder and everything in it. A missing folder is success. */
  removeFolder(path: string): Promise<void>;
  link(path: string, target: string): Promise<void>;
  unlink(path: string): Promise<void>;
  /** Creates the folder when it's missing. Answers with the id of what the list was written on. */
  setAcl(path: string, entries: AclEntry[]): Promise<{ id: string }>;
  /**
   * What is at the path has its folder's access again. False when it has no list of its own, or nothing is there. A
   * folder loses its id with its list, and an empty one is gone.
   */
  removeAcl(path: string): Promise<boolean>;
  /** Creates the folder when it's missing. */
  setAnchor(path: string, history: "on" | "off"): Promise<void>;
  restore(path: string, at: Date): Promise<void>;
  /**
   * This drive with a token for `folders` only: any other path is refused (403 `outside_folder`). `stat`, `list`,
   * `find` and `lastChange` are this client's own. `link`'s token also covers its target. It goes together with `as`, in
   * either order.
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
});

/** `/a b/c` → `/a%20b/c`: each segment encoded, the slashes kept. */
const encodePath = (p: string) =>
  p
    .split("/")
    .map((s) => encodeURIComponent(s))
    .join("/");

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

/** The most ids the drive looks up in one call. */
const LOOKUP_MAX = 1000;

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
      timeoutMs?: number;
      /** What the token covers besides the client's folders. */
      alsoCovers?: string;
      /** Ends the call before its time limit does. */
      signal?: AbortSignal;
    } = {},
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
      const newest = async (op: FileChange): Promise<string | undefined> => {
        let cursor: number | null | undefined;
        do {
          signal?.throwIfAborted();
          const o = {
            recursive: "true",
            limit: "1",
            op,
            ...(cursor ? { cursor: `${cursor}` } : {}),
          };
          const res = await call("GET", `/v1/changes${query(p, o)}`, { signal });
          const page = await json<components["schemas"]["ChangesResponse"]>(res);
          const [change] = page.changes;
          if (change) return isoTime(change.created_at);
          // A page can be empty though another follows.
          cursor = page.next_cursor;
        } while (cursor);
        return undefined;
      };
      const times = await Promise.all(ops.map(newest));
      return times
        .filter((time) => time !== undefined)
        .sort()
        .at(-1);
    },
    async read(p) {
      const res = await call("GET", file(p));
      if (res.status === 404) {
        missing(res);
        return undefined;
      }
      await ok(res);
      const body = Buffer.from(await res.arrayBuffer().catch(failed));
      return { body, etag: res.headers.get("etag") ?? "" };
    },
    async readStream(p) {
      const res = await call("GET", file(p));
      if (res.status === 404) {
        missing(res);
        return undefined;
      }
      await ok(res);
      if (!res.body) throw new DriveError(res.status, "drive_error", "The drive sent no body.");
      return {
        body: Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]),
        size: Number(res.headers.get("content-length") ?? 0),
        etag: res.headers.get("etag") ?? "",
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
    async move(from, to) {
      await ok(await call("POST", "/v1/move", { json: { from, to } }));
    },
    async remove(p) {
      const res = await call("DELETE", file(p));
      if (res.status === 404) missing(res);
      else await ok(res);
    },
    async removeFolder(p) {
      const res = await call("POST", "/v1/delete-folder", { json: { path: p } });
      if (res.status === 404) missing(res);
      else await ok(res);
    },
    // The API takes absolute paths; the mount shows the link relative to its folder.
    async link(p, target) {
      await ok(await call("POST", "/v1/links", { json: { path: p, target }, alsoCovers: target }));
    },
    async unlink(p) {
      await ok(await call("DELETE", `/v1/links${query(p)}`));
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
    async restore(p, at) {
      await ok(await call("POST", "/v1/restore", { json: { path: p, at: at.toISOString() } }));
    },
    within(folders) {
      if (limited) throw new Error("already limited");
      if (folders.length === 0) throw new Error("no folders");
      return driveClient(o, act, { folders: [...folders], outer: client });
    },
  };
  return client;
}
