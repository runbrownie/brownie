import { Readable } from "node:stream";
import type { components } from "./api-types.ts";

export type DriveEntry = {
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
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** `outside_folder`: the folders the client was made for. For the server only, never in a message or an answer. */
    readonly folders?: readonly string[],
    /** `outside_folder`: the drive's own answer. For the server's log only, as `folders`. */
    cause?: DriveError,
  ) {
    super(message, cause && { cause });
    this.name = "DriveError";
  }
}

/** Whether a client made for some folders was refused a path that isn't in them. */
export const isOutsideFolder = (e: unknown): boolean =>
  e instanceof DriveError && e.code === "outside_folder";

export interface DriveClient {
  stat(path: string): Promise<DriveEntry | undefined>;
  list(path: string): Promise<DriveEntry[]>;
  read(path: string): Promise<{ body: Buffer; etag: string } | undefined>;
  readStream(
    path: string,
  ): Promise<{ body: NodeJS.ReadableStream; size: number; etag: string } | undefined>;
  write(
    path: string,
    body: Buffer | NodeJS.ReadableStream,
    /** `executable`: without it a new file is not executable and a replaced one keeps its flag. */
    o?: { ifMatch?: string; ifNoneMatch?: "*"; executable?: boolean },
  ): Promise<{ etag: string }>;
  /**
   * `ifNoneMatch: "*"`: a file already at `to` fails the copy (the drive's `stale`) and is never replaced. The copy
   * doesn't take the source's executable flag: a caller that keeps it passes `executable`.
   */
  copy(from: string, to: string, o?: { ifNoneMatch?: "*"; executable?: boolean }): Promise<void>;
  move(from: string, to: string): Promise<void>;
  /** A missing path is success. */
  remove(path: string): Promise<void>;
  /** Deletes the folder and everything in it. A missing folder is success. */
  removeFolder(path: string): Promise<void>;
  link(path: string, target: string): Promise<void>;
  unlink(path: string): Promise<void>;
  /** Creates the folder when it's missing. */
  setAcl(path: string, entries: AclEntry[]): Promise<void>;
  /** Creates the folder when it's missing. */
  setAnchor(path: string, history: "on" | "off"): Promise<void>;
  restore(path: string, at: Date): Promise<void>;
  /**
   * This drive with a token for `folders` only: any other path is refused (403 `outside_folder`). `stat` and `list`
   * are this client's own. `link`'s token also covers its target.
   */
  within(folders: readonly string[]): DriveClient;
}

type EntryMeta = components["schemas"]["EntryMeta"];

const toEntry = (m: EntryMeta): DriveEntry => ({
  path: m.path,
  name: m.name,
  kind: m.kind,
  size: m.size_bytes ?? null,
  etag: m.etag ?? "",
  // The drive's own form may carry an offset or microseconds: the API's is always ISO in UTC, to the millisecond.
  modifiedAt: m.modified_at ? new Date(m.modified_at).toISOString() : "",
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
  } catch {
    // not JSON: the status alone says it
  }
  if (code === "invalid_path")
    return new DriveError(res.status, "name_refused", DRIVE_NAME_REFUSED);
  if (res.status === 403) {
    const own = new DriveError(403, "forbidden", message || "Forbidden");
    return folders
      ? new DriveError(403, "outside_folder", DRIVE_OUTSIDE_FOLDER, folders, own)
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

const DRIVE_CLOSED = "The drive closed the connection during the write.";

/**
 * A write whose request failed before an answer: the body's own error (a stream that refused to go on, e.g. over a
 * cap) is the failure; anything else (the drive closed the connection mid-stream) is a drive error, never a 500.
 */
function sendFailure(e: unknown): unknown {
  for (let c: unknown = e; c instanceof Error; c = c.cause) if (c instanceof DriveError) return c;
  if (e instanceof TypeError) return new DriveError(502, "drive_error", DRIVE_CLOSED);
  return e;
}

type HttpDriveOptions = {
  url: string;
  /** The server's token, for `paths` only when given. */
  token: (paths?: readonly string[]) => Promise<string>;
  fetch?: typeof fetch;
};

export function httpDriveClient(o: HttpDriveOptions): DriveClient {
  return driveClient(o);
}

function driveClient(
  o: HttpDriveOptions,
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
    } = {},
  ): Promise<Response> => {
    const { alsoCovers } = init;
    const paths = limited && [...limited.folders, ...(alsoCovers ? [alsoCovers] : [])];
    const headers: Record<string, string> = {
      authorization: `Bearer ${await o.token(paths)}`,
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
    return doFetch(`${base}${pathAndQuery}`, {
      method,
      headers,
      body,
      duplex: "half",
    } as RequestInit);
  };
  const query = (p: string, extra: Record<string, string> = {}) =>
    `?${new URLSearchParams({ path: p, ...extra }).toString()}`;
  const ok = async (res: Response) => {
    if (!res.ok) throw await failure(res, limited?.folders);
    return res;
  };
  /** A 404 is an answer, not a failure: free the connection by cancelling the unread body. */
  const missing = (res: Response) => {
    void res.body?.cancel().catch(() => {});
  };
  const json = async <T>(res: Response) => (await ok(res)).json() as Promise<T>;
  const file = (p: string) => `/v1/files${encodePath(p)}`;
  /** The drive may close a long write before its answer is read: a read of the path says whether it's refused. */
  const closedWrite = async (p: string, closed: DriveError): Promise<DriveError> => {
    try {
      const found = await client.readStream(p);
      (found?.body as Readable | undefined)?.destroy();
    } catch (e) {
      if (e instanceof DriveError && e.code === "outside_folder") return e;
    }
    return closed;
  };

  const client: DriveClient = {
    async stat(p) {
      if (limited) return limited.outer.stat(p);
      const res = await call("GET", `/v1/stat${query(p)}`);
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
    async read(p) {
      const res = await call("GET", file(p));
      if (res.status === 404) {
        missing(res);
        return undefined;
      }
      await ok(res);
      return { body: Buffer.from(await res.arrayBuffer()), etag: res.headers.get("etag") ?? "" };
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
      const res = await call("PUT", file(p), { body, headers }).catch(async (e: unknown) => {
        const err = sendFailure(e);
        if (limited && err instanceof DriveError && err.message === DRIVE_CLOSED)
          throw await closedWrite(p, err);
        throw err;
      });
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
      await ok(await call("PUT", "/v1/acl", { json: { path: p, entries: mapped } }));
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
      return driveClient(o, { folders: [...folders], outer: client });
    },
  };
  return client;
}
