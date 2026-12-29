import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import Fastify from "fastify";
import { describe, expect, onTestFinished, test } from "vitest";
import {
  type CallOptions,
  DRIVE_OUTSIDE_FOLDER,
  DRIVE_TOO_LARGE,
  type DriveClient,
  DriveError,
  httpDriveClient,
  noAnswer,
} from "./client.ts";

const meta = (name: string) => ({
  path: `/d/${name}`,
  name,
  kind: "file",
  size_bytes: 1,
  etag: '"e"',
  modified_at: "2026-01-01T00:00:00Z",
  can_write: true,
});
const jsonRes = (v: unknown, status = 200) =>
  new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });

describe("httpDriveClient with an injected fetch", () => {
  test("a 413 answer rejects with DriveError 413 and the too-large message", async () => {
    const drive = httpDriveClient({
      url: "http://drive",
      token: async () => "t",
      fetch: async () => new Response("", { status: 413 }),
    });
    const err = await drive.write("/d/big", Buffer.from("x")).catch((e) => e);
    expect(err).toBeInstanceOf(DriveError);
    expect(err).toMatchObject({ status: 413, code: "too_large", message: DRIVE_TOO_LARGE });
  });

  test("a connection the drive drops during a write is a drive error, never a bare TypeError", async () => {
    const drive = httpDriveClient({
      url: "http://drive",
      token: async () => "t",
      fetch: async () => {
        throw new TypeError("fetch failed", { cause: new Error("other side closed") });
      },
    });
    const err = await drive.write("/d/big", Buffer.from("x")).catch((e) => e);
    expect(err).toBeInstanceOf(DriveError);
    expect(err).toMatchObject({ status: 502, code: "connection_lost" });
  });

  test.each([
    ["+02:00 offset", "2026-01-01T02:00:00+02:00", "2026-01-01T00:00:00.000Z"],
    ["microseconds", "2026-01-01T00:00:00.123456Z", "2026-01-01T00:00:00.123Z"],
  ])("a modified time with %s reads as ISO in UTC", async (_, raw, iso) => {
    const drive = httpDriveClient({
      url: "http://drive",
      token: async () => "t",
      fetch: async () => jsonRes({ ...meta("a"), modified_at: raw }),
    });
    expect((await drive.stat("/d/a"))?.modifiedAt).toBe(iso);
  });

  test("list follows next_cursor across three pages", async () => {
    const cursors: (string | null)[] = [];
    const pages: Record<string, unknown> = {
      "": { entries: [meta("a")], next_cursor: "c1" },
      c1: { entries: [meta("b")], next_cursor: "c2" },
      c2: { entries: [meta("c")], next_cursor: null },
    };
    const drive = httpDriveClient({
      url: "http://drive",
      token: async () => "t",
      fetch: async (input) => {
        const cursor = new URL(String(input)).searchParams.get("cursor");
        cursors.push(cursor);
        return jsonRes(pages[cursor ?? ""]);
      },
    });
    const entries = await drive.list("/d");
    expect(entries.map((e) => e.name)).toEqual(["a", "b", "c"]);
    expect(cursors).toEqual([null, "c1", "c2"]);
  });

  test("copy sends the source percent-encoded per segment", async () => {
    let header: string | null = null;
    const drive = httpDriveClient({
      url: "http://drive",
      token: async () => "t",
      fetch: async (_input, init) => {
        header = new Headers(init?.headers).get("x-mindmount-copy-source");
        return jsonRes(meta("b"));
      },
    });
    await drive.copy("/d/a b/é.txt", "/d/b");
    expect(header).toBe("/d/a%20b/%C3%A9.txt");
  });

  test("removing a folder that isn't there is success, and any other refusal rejects", async () => {
    let answer = jsonRes({ code: "not_found", message: "not found" }, 404);
    const drive = httpDriveClient({
      url: "http://drive",
      token: async () => "t",
      fetch: async () => answer,
    });
    await expect(drive.removeFolder("/d/gone")).resolves.toBeUndefined();
    answer = jsonRes({ code: "forbidden", message: "no" }, 403);
    await expect(drive.removeFolder("/d/theirs")).rejects.toMatchObject({ status: 403 });
  });

  /** Answers every call with `answer()`, and keeps what was asked. */
  const asking = (answer: () => Response) => {
    const asked: unknown[] = [];
    const drive = httpDriveClient({
      url: "http://drive",
      token: async () => "t",
      fetch: async (input, init) => {
        asked.push([init?.method, String(input), JSON.parse(String(init?.body))]);
        return answer();
      },
    });
    return { drive, asked };
  };

  test("a purge asks for everything at the path, or for what came before a change", async () => {
    const { drive, asked } = asking(() => jsonRes({ versions: 2, bytes: 10 }));
    await drive.purge("/d/a");
    await drive.purge("/d/a", { before: 1234 });
    const url = "http://drive/v1/history/purge";
    expect(asked).toEqual([
      ["POST", url, { path: "/d/a" }],
      ["POST", url, { path: "/d/a", before: "1234" }],
    ]);
  });

  test("a purge or a folder's removal over the drive's limit is `too_large`", async () => {
    const { drive } = asking(() => jsonRes({ code: "too_large", message: "too many" }, 413));
    await expect(drive.purge("/d/a")).rejects.toMatchObject({ code: "too_large" });
    await expect(drive.removeFolder("/d/a")).rejects.toMatchObject({ code: "too_large" });
  });

  test("a purge of a path the drive doesn't know is success, and any other refusal rejects", async () => {
    let answer = jsonRes({ code: "not_found", message: "not found" }, 404);
    const { drive } = asking(() => answer);
    await expect(drive.purge("/d/gone")).resolves.toBeUndefined();
    answer = jsonRes({ code: "forbidden", message: "no" }, 403);
    await expect(drive.purge("/d/theirs")).rejects.toMatchObject({ status: 403 });
  });

  /** A drive that answers each call with the next of `answers`, and keeps what was asked. */
  const scripted = (...answers: (() => Response)[]) => {
    const sent: { url: string; body?: unknown }[] = [];
    const drive = httpDriveClient({
      url: "http://drive",
      token: async () => "t",
      fetch: async (input, init) => {
        sent.push({
          url: String(input),
          ...(init?.body ? { body: JSON.parse(`${init.body}`) } : {}),
        });
        return (answers[sent.length - 1] as () => Response)();
      },
    });
    return { drive, sent };
  };
  const version = (change_id: number, more: object = {}) => ({
    change_id,
    kind: "save",
    op: "write",
    path: "/d/a",
    actor: "u1",
    principal: "u1",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T02:00:30.123456+02:00",
    size_bytes: 3,
    has_content: true,
    content_hash: "h",
    ...more,
  });

  test("versions follows next_cursor, and gives each the time of its last save", async () => {
    const deleted = { kind: "delete", size_bytes: null, has_content: false, content_hash: null };
    const { drive, sent } = scripted(
      () => jsonRes({ node_id: "n", versions: [version(9, deleted)], next_cursor: 9 }),
      () => jsonRes({ node_id: "n", versions: [version(4)], next_cursor: null }),
    );
    const at = "2026-01-01T00:00:30.123Z";
    const rest = { path: "/d/a", actor: "u1", at };
    expect(await drive.versions("/d/a")).toEqual([
      { ...rest, id: 9, kind: "delete", size: null, hash: null, hasContent: false },
      { ...rest, id: 4, kind: "save", size: 3, hash: "h", hasContent: true },
    ]);
    expect(sent.map((s) => s.url)).toEqual([
      "http://drive/v1/versions?path=%2Fd%2Fa",
      "http://drive/v1/versions?path=%2Fd%2Fa&cursor=9",
    ]);
  });

  test.each([
    [404, "not_found"],
    [409, "is_a_directory"],
  ])("versions where no file is (%i %s) is undefined", async (status, code) => {
    const { drive } = scripted(() => jsonRes({ code, message: "no" }, status));
    expect(await drive.versions("/d/a")).toBeUndefined();
  });

  test("any other refusal of versions rejects", async () => {
    const { drive } = scripted(() => jsonRes({ code: "forbidden", message: "no" }, 403));
    await expect(drive.versions("/d/a")).rejects.toMatchObject({ status: 403 });
  });

  test("changes asks for one page of 1,000 rows, and says where the next begins, also after an empty one", async () => {
    const row = {
      id: 12,
      op: "restore",
      operation_id: "o1",
      node_id: "n1",
      path: "/d/a",
      old_path: null,
      content_hash: "h",
      context: { source_change_id: 4, source_node_id: "n1" },
      actor: "u1",
      principal: "u1",
      redacted: false,
      created_at: "2026-01-01T00:00:00.123456Z",
    };
    const bare = { ...row, id: 11, op: "move", path: null, old_path: "/d/b", content_hash: null };
    const { drive, sent } = scripted(
      () => jsonRes({ changes: [], next_cursor: 40 }),
      () => jsonRes({ changes: [row, { ...bare, context: null }], next_cursor: null }),
    );
    expect(await drive.changes("/d")).toEqual({ changes: [], next: 40 });
    const since = new Date("2026-01-01T00:00:00Z");
    const shared = { operation: "o1", fileId: "n1", actor: "u1", at: "2026-01-01T00:00:00.123Z" };
    expect(await drive.changes("/d", { recursive: true, op: "delete", since, cursor: 40 })).toEqual(
      {
        changes: [
          {
            ...shared,
            id: 12,
            op: "restore",
            path: "/d/a",
            oldPath: null,
            hash: "h",
            restoredFrom: 4,
          },
          {
            ...shared,
            id: 11,
            op: "move",
            path: null,
            oldPath: "/d/b",
            hash: null,
            restoredFrom: null,
          },
        ],
      },
    );
    expect(sent.map((s) => s.url)).toEqual([
      "http://drive/v1/changes?path=%2Fd&limit=1000",
      "http://drive/v1/changes?path=%2Fd&limit=1000&recursive=true&op=delete&since=2026-01-01T00%3A00%3A00.000Z&cursor=40",
    ]);
  });

  test("a read at a change asks for it, and one where no file was then is undefined", async () => {
    const { drive, sent } = scripted(
      () => new Response("old"),
      () => jsonRes({ code: "not_found", message: "no history" }, 404),
    );
    expect((await drive.read("/d/a", { at: 7 }))?.body.toString()).toBe("old");
    expect(await drive.readStream("/d/a", { at: 7 })).toBeUndefined();
    expect(sent.map((s) => s.url)).toEqual([
      "http://drive/v1/files/d/a?at=7",
      "http://drive/v1/files/d/a?at=7",
    ]);
  });

  test("a restore sends the moment or the change, where to, and what it is refused on", async () => {
    const { drive, sent } = scripted(...Array.from({ length: 4 }, () => () => jsonRes({})));
    await drive.restore("/d/a", new Date("2026-01-01T00:00:00Z"));
    await drive.restore("/d/a", 7, { to: "/d/b", overwrite: true });
    await drive.restore("/d/a", 7, { overwrite: true, ifMatch: '"n:2"' });
    await drive.restore("/d/a", 7, { ifUnchangedSince: 8 });
    expect(sent.map((s) => s.body)).toEqual([
      { path: "/d/a", at: "2026-01-01T00:00:00.000Z" },
      { path: "/d/a", at: "7", to: "/d/b", overwrite: true },
      { path: "/d/a", at: "7", overwrite: true, if_match: '"n:2"' },
      { path: "/d/a", at: "7", if_unchanged_since: 8 },
    ]);
  });

  test("a glob asks for up to 1,000 files, and says whether these are all", async () => {
    let answer = jsonRes({ paths: ["/d/a", "/d/b/c"], complete: false, truncated_reason: "limit" });
    const { drive, asked } = asking(() => answer);
    expect(await drive.glob("/d", "**")).toEqual({ paths: ["/d/a", "/d/b/c"], complete: false });
    expect(asked).toEqual([
      ["POST", "http://drive/v1/glob", { path: "/d", pattern: "**", limit: 1000 }],
    ]);
    answer = jsonRes({ code: "not_found", message: "not found" }, 404);
    expect(await drive.glob("/d/gone", "**")).toEqual({ paths: [], complete: true });
  });

  test("a 404 on stat and list cancels the response body", async () => {
    let cancelled = 0;
    const notFound = () =>
      ({
        status: 404,
        ok: false,
        body: { cancel: async () => void cancelled++ },
      }) as unknown as Response;
    const drive = httpDriveClient({
      url: "http://drive",
      token: async () => "t",
      fetch: async () => notFound(),
    });
    expect(await drive.stat("/d/x")).toBeUndefined();
    expect(await drive.list("/d/x")).toEqual([]);
    expect(await drive.read("/d/x")).toBeUndefined();
    expect(await drive.readStream("/d/x")).toBeUndefined();
    await drive.remove("/d/x");
    expect(cancelled).toBe(5);
  });
});

/** The client over a real connection to a server that does what `handle` says. */
async function over(handle: RequestListener, timeoutMs?: number) {
  const server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  onTestFinished(close);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { drive: httpDriveClient({ url, token: async () => "t", timeoutMs }), close };
}

describe("a drive that doesn't answer", () => {
  test.each<[string, RequestListener]>([
    ["never answers", () => {}],
    [
      "stops in the middle of its answer",
      (_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.write("{");
      },
    ],
  ])("a call to a drive that %s fails with a timeout", async (_, handle) => {
    const { drive } = await over(handle, 20);
    for (const call of [drive.setAcl("/d", []), drive.find(["x"]), drive.read("/d/f")]) {
      const err = await call.catch((e) => e);
      expect(err).toMatchObject({ status: 504, code: "timeout" });
      expect(noAnswer(err)).toBe(true);
    }
  });

  test("a write's own limit takes the place of the client's", async () => {
    const { drive } = await over((req, res) => {
      req.resume();
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      }, 200);
    }, 50);
    const body = Buffer.from("x");
    await expect(drive.write("/d/f", body)).rejects.toMatchObject({ code: "timeout" });
    await expect(drive.write("/d/f", body, { timeoutMs: 5000 })).resolves.toBeDefined();
  });

  test("a removal ends at its own limit, and with the signal's reason once that aborts", async () => {
    const { drive } = await over(() => {});
    const calls: ((o: CallOptions) => Promise<void>)[] = [
      (o) => drive.purge("/d", o),
      (o) => drive.removeFolder("/d", o),
      (o) => drive.remove("/d/f", o),
      (o) => drive.unlink("/d/l", o),
      (o) => drive.move("/d", "/e", o),
    ];
    for (const call of calls) {
      await expect(call({ timeoutMs: 20 })).rejects.toMatchObject({ code: "timeout" });
      const stop = new AbortController();
      const ended = call({ signal: stop.signal });
      stop.abort(new Error("stopping"));
      await expect(ended).rejects.toThrow("stopping");
    }
  });

  test.each<[string, RequestListener]>([
    ["before its answer", (req) => req.socket.destroy()],
    [
      "in the middle of its answer",
      (_req, res) => {
        res.writeHead(200, { "content-type": "application/json", "content-length": "100" });
        res.write("{", () => res.destroy());
      },
    ],
  ])("a connection dropped %s is a lost connection", async (_, handle) => {
    const { drive } = await over(handle);
    const err = await drive.setAcl("/d", []).catch((e) => e);
    expect(err).toMatchObject({ status: 502, code: "connection_lost" });
    expect(noAnswer(err)).toBe(true);
  });

  test.each<[string, RequestListener, string]>([
    [
      "hangs",
      (_req, res) => {
        res.writeHead(500, { "content-type": "application/json" });
        res.write("{");
      },
      "timeout",
    ],
    [
      "is cut off",
      (_req, res) => {
        res.writeHead(500, { "content-type": "application/json", "content-length": "100" });
        res.write("{", () => res.destroy());
      },
      "connection_lost",
    ],
  ])("an error whose body %s is no answer", async (_, handle, code) => {
    const { drive } = await over(handle, 200);
    const err = await drive.setAcl("/d", []).catch((e) => e);
    expect(err).toMatchObject({ code });
    expect(noAnswer(err)).toBe(true);
  });

  test("a refused connection is a lost connection, and a refusal the drive answers isn't", async () => {
    const { drive, close } = await over((_req, res) => {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: "unavailable", message: "later" }));
    }, 5000);
    const refusal = await drive.setAcl("/d", []).catch((e) => e);
    expect(refusal).toMatchObject({ status: 503, code: "unavailable" });
    expect(noAnswer(refusal)).toBe(false);
    await close();
    expect(await drive.setAcl("/d", []).catch((e) => e)).toMatchObject({ code: "connection_lost" });
  });
});

test("find asks for at most 1000 ids at a time, the drive's limit", async () => {
  const asked: number[] = [];
  const drive = httpDriveClient({
    url: "http://drive",
    token: async () => "t",
    fetch: async (_input, init) => {
      const { node_ids } = JSON.parse(String(init?.body)) as { node_ids: string[] };
      asked.push(node_ids.length);
      return jsonRes({
        entries: node_ids.map((id) => ({ ...meta(id), kind: "dir", node_id: id })),
      });
    },
  });
  const ids = Array.from({ length: 1001 }, (_, i) => `n${i}`);
  expect((await drive.find(ids)).size).toBe(1001);
  expect(asked).toEqual([1000, 1]);
});

describe("the last change", () => {
  /** A drive with these pages of changes for each kind; `asked` has every query. */
  const withChanges = (pages: Record<string, { changes: object[]; next_cursor?: number }[]>) => {
    const asked: Record<string, string>[] = [];
    const drive = httpDriveClient({
      url: "http://drive",
      token: async () => "t",
      fetch: async (input) => {
        const url = new URL(String(input));
        const query = Object.fromEntries(url.searchParams);
        asked.push({ route: url.pathname, ...query });
        return jsonRes(pages[query.op ?? "any"]?.shift() ?? { changes: [], next_cursor: null });
      },
    });
    return { drive, asked };
  };

  test("is the newest of one question per kind, as ISO in UTC", async () => {
    const { drive, asked } = withChanges({
      write: [{ changes: [{ created_at: "2026-01-01T09:00:00.123456Z" }], next_cursor: 7 }],
      delete: [{ changes: [{ created_at: "2026-01-01T12:00:00+02:00" }] }],
    });
    expect(await drive.lastChange("/a b", ["write", "delete", "move"])).toBe(
      "2026-01-01T10:00:00.000Z",
    );
    expect(asked).toEqual(
      ["write", "delete", "move"].map((op) => ({
        route: "/v1/changes",
        path: "/a b",
        recursive: "true",
        limit: "1",
        op,
      })),
    );
  });

  test("is looked for past an empty page that has another after it", async () => {
    const { drive } = withChanges({
      write: [
        { changes: [], next_cursor: 7 },
        { changes: [{ created_at: "2026-01-01T09:00:00Z" }] },
      ],
    });
    expect(await drive.lastChange("/a", ["write"])).toBe("2026-01-01T09:00:00.000Z");
  });

  test("its id is that of the newest one of any kind, past an empty page too", async () => {
    const { drive, asked } = withChanges({
      any: [
        { changes: [], next_cursor: 7 },
        { changes: [{ id: 5 }], next_cursor: 5 },
      ],
    });
    expect(await drive.lastChangeId("/a b")).toBe(5);
    const query = { route: "/v1/changes", path: "/a b", recursive: "true", limit: "1" };
    expect(asked).toEqual([query, { ...query, cursor: "7" }]);
    expect(await drive.lastChangeId("/a b")).toBeUndefined();
  });

  test("is a drive error when one kind's answer is one", async () => {
    const drive = httpDriveClient({
      url: "http://drive",
      token: async () => "t",
      fetch: async (input) =>
        String(input).includes("op=move")
          ? jsonRes({ code: "internal", message: "no" }, 500)
          : jsonRes({ changes: [{ created_at: "2026-01-01T09:00:00Z" }] }),
    });
    await expect(drive.lastChange("/a", ["write", "move"])).rejects.toMatchObject({
      status: 500,
      code: "internal",
    });
  });
});

describe("a client acting for a person", () => {
  test("asks for that person's token, and leaves the server's client as it was", async () => {
    const sent: (string | null)[] = [];
    const drive = httpDriveClient({
      url: "http://drive",
      token: async ({ act }) => act ?? "server",
      fetch: async (_input, init) => {
        sent.push(new Headers(init?.headers).get("authorization"));
        return jsonRes(meta("a"));
      },
    });
    await drive.as("person-1").write("/d/a", Buffer.from("x"));
    await drive.stat("/d/a");
    expect(sent).toEqual(["Bearer person-1", "Bearer server"]);
  });

  test("acts for the last person named", async () => {
    const sent: (string | null)[] = [];
    const drive = httpDriveClient({
      url: "http://drive",
      token: async ({ act }) => act ?? "server",
      fetch: async (_input, init) => {
        sent.push(new Headers(init?.headers).get("authorization"));
        return jsonRes(meta("a"));
      },
    });
    const first = drive.as("person-1");
    await first.as("person-2").stat("/d/a");
    await first.stat("/d/a");
    expect(sent).toEqual(["Bearer person-2", "Bearer person-1"]);
  });

  test("keeps the call timeout", async () => {
    const { drive } = await over(() => {}, 50);
    await expect(drive.as("person-1").as("person-2").stat("/d")).rejects.toMatchObject({
      code: "timeout",
    });
  });
});

describe("a client for given folders", () => {
  /** Answers every call, and keeps the folders of each token sent (`undefined`: the whole drive). */
  const recording = (
    answer = () => jsonRes({ ...meta("a"), entries: [], changes: [], versions: [] }),
  ) => {
    const sent: unknown[] = [];
    const drive = httpDriveClient({
      url: "http://drive",
      token: async ({ paths }) => JSON.stringify({ paths }),
      fetch: async (_input, init) => {
        const bearer = new Headers(init?.headers).get("authorization") as string;
        sent.push(JSON.parse(bearer.slice("Bearer ".length)).paths);
        return answer();
      },
    });
    return { drive, sent };
  };
  const body = Buffer.from("x");
  const own = ["/a", "/b"];

  test.each<[string, (d: DriveClient) => Promise<unknown>, string[] | undefined]>([
    ["stat", (d) => d.stat("/a/f"), undefined],
    ["list", (d) => d.list("/a"), undefined],
    ["find", (d) => d.find(["x"]), undefined],
    ["lastChange", (d) => d.lastChange("/a", ["write"]), undefined],
    ["lastChangeId", (d) => d.lastChangeId("/a"), undefined],
    ["glob", (d) => d.glob("/a", "**"), undefined],
    ["read", (d) => d.read("/a/f"), own],
    ["readStream", (d) => d.readStream("/a/f"), own],
    ["write", (d) => d.write("/a/f", body), own],
    ["copy", (d) => d.copy("/a/f", "/a/g"), own],
    ["move", (d) => d.move("/a/f", "/a/g"), own],
    ["remove", (d) => d.remove("/a/f"), own],
    ["removeFolder", (d) => d.removeFolder("/a/d"), own],
    ["purge", (d) => d.purge("/a/d"), own],
    ["link", (d) => d.link("/a/l", "/library/x"), [...own, "/library/x"]],
    ["unlink", (d) => d.unlink("/a/l"), own],
    ["setAcl", (d) => d.setAcl("/a/d", []), own],
    ["setAnchor", (d) => d.setAnchor("/a/d", "on"), own],
    ["restore", (d) => d.restore("/a/f", new Date(0)), own],
    ["read at a change", (d) => d.read("/a/f", { at: 7 }), own],
    ["versions", (d) => d.versions("/a/f"), undefined],
    ["changes", (d) => d.changes("/a"), undefined],
  ])("%s sends the token for its folders, or the drive's for a look", async (_, call, paths) => {
    const { drive, sent } = recording();
    await call(drive.within(own));
    await call(drive);
    expect(sent).toEqual([paths, undefined]);
  });

  test("a look uses the drive's own method, also one replaced later", async () => {
    const { drive } = recording();
    const a = drive.within(["/a"]);
    drive.stat = async () => undefined;
    drive.list = async () => [];
    expect(await a.stat("/a/f")).toBeUndefined();
    expect(await a.list("/a")).toEqual([]);
  });

  test("a 403 says that a link leads out, and stays the drive's own answer without folders", async () => {
    const { drive } = recording(() => jsonRes({ code: "forbidden", message: "no" }, 403));
    await expect(drive.within(["/a"]).write("/a/f", body)).rejects.toMatchObject({
      status: 403,
      code: "outside_folder",
      message: DRIVE_OUTSIDE_FOLDER,
      folders: ["/a"],
    });
    await expect(drive.write("/a/f", body)).rejects.toMatchObject({
      status: 403,
      code: "forbidden",
      message: "no",
      folders: undefined,
    });
  });

  test("the drive's own answer to a refusal is the error's cause, for the log only", async () => {
    const { drive } = recording(() => jsonRes({ code: "forbidden", message: "its own text" }, 403));
    const err = await drive
      .within(["/a"])
      .write("/a/f", body)
      .catch((e: unknown) => e);
    expect(err).toMatchObject({
      message: DRIVE_OUTSIDE_FOLDER,
      cause: { status: 403, code: "forbidden", message: "its own text" },
    });
    expect(JSON.stringify(err)).not.toContain("its own text");
    // As the server's logger writes it.
    const lines: string[] = [];
    Fastify({ logger: { stream: { write: (l: string) => void lines.push(l) } } }).log.warn(
      { err },
      "start.outside_folder",
    );
    expect(lines.join("")).toContain("its own text");
  });

  describe("a write whose connection the drive closes", () => {
    const CLOSED = {
      status: 502,
      code: "connection_lost",
      message: "The connection to the drive failed.",
    };
    const OUTSIDE = {
      status: 403,
      code: "outside_folder",
      message: DRIVE_OUTSIDE_FOLDER,
      folders: ["/a"],
    };
    /** Fails every write with `failure`, answers every other call with `read`, and keeps what was sent. */
    const closing = (read: () => Response, failure: Error = new TypeError("fetch failed")) => {
      const sent: string[] = [];
      const drive = httpDriveClient({
        url: "http://drive",
        token: async ({ paths }) => JSON.stringify(paths ?? "all"),
        fetch: async (input, init) => {
          const token = new Headers(init?.headers).get("authorization")?.slice("Bearer ".length);
          sent.push(`${init?.method} ${new URL(String(input)).pathname} ${token}`);
          if (init?.method === "PUT") throw failure;
          return read();
        },
      });
      return { drive, sent };
    };
    const forbidden = () => jsonRes({ code: "forbidden", message: "no" }, 403);

    test.each<[string, () => Response, object]>([
      ["refused: the path is outside the folder", forbidden, OUTSIDE],
      ["a file: the connection closed", () => new Response("content"), CLOSED],
      ["no file: the connection closed", () => jsonRes({ code: "not_found" }, 404), CLOSED],
      ["a drive error: the connection closed", () => new Response("", { status: 500 }), CLOSED],
      [
        "a failure: the connection closed",
        () => {
          throw new TypeError("fetch failed");
        },
        CLOSED,
      ],
    ])("one read answers with %s, and the write isn't sent again", async (_, read, error) => {
      const { drive, sent } = closing(read);
      await expect(drive.within(["/a"]).write("/a/f", body)).rejects.toMatchObject(error);
      expect(sent).toEqual(['PUT /v1/files/a/f ["/a"]', 'GET /v1/files/a/f ["/a"]']);
    });

    test("the read's content is dropped", async () => {
      let cancelled = false;
      const content = new ReadableStream({
        cancel() {
          cancelled = true;
        },
      });
      const { drive } = closing(() => new Response(content));
      await expect(drive.within(["/a"]).write("/a/f", body)).rejects.toMatchObject(CLOSED);
      await expect.poll(() => cancelled).toBe(true);
    });

    test("a client without folders makes no other call", async () => {
      const { drive, sent } = closing(forbidden);
      await expect(drive.write("/a/f", body)).rejects.toMatchObject(CLOSED);
      expect(sent).toEqual(['PUT /v1/files/a/f "all"']);
    });

    test("a body that fails with its own error makes no other call", async () => {
      const own = new DriveError(413, "too_large", DRIVE_TOO_LARGE);
      const { drive, sent } = closing(forbidden, new TypeError("fetch failed", { cause: own }));
      await expect(drive.within(["/a"]).write("/a/f", body)).rejects.toBe(own);
      expect(sent).toEqual(['PUT /v1/files/a/f ["/a"]']);
    });
  });
});

describe("a client for given folders and a person", () => {
  const both: [string, (d: DriveClient) => DriveClient][] = [
    ["as, then within", (d) => d.as("person-1").within(["/a"])],
    ["within, then as", (d) => d.within(["/a"]).as("person-1")],
    ["another person before", (d) => d.as("person-2").within(["/a"]).as("person-1")],
  ];

  test.each(both)("%s: one token has both, and a look the person only", async (_, client) => {
    const sent: unknown[] = [];
    const drive = httpDriveClient({
      url: "http://drive",
      token: async (o) => JSON.stringify(o),
      fetch: async (_input, init) => {
        const bearer = new Headers(init?.headers).get("authorization") as string;
        sent.push(JSON.parse(bearer.slice("Bearer ".length)));
        return jsonRes({ ...meta("a"), entries: [] });
      },
    });
    const d = client(drive);
    await d.write("/a/f", Buffer.from("x"));
    await d.link("/a/l", "/library/x");
    for (const look of [d.stat("/a/f"), d.list("/a"), d.find(["x"])]) await look;
    await drive.write("/a/f", Buffer.from("x"));
    const act = "person-1";
    expect(sent).toEqual([
      { act, paths: ["/a"] },
      { act, paths: ["/a", "/library/x"] },
      { act },
      { act },
      { act },
      {},
    ]);
    expect(() => d.within(["/a"])).toThrow("already limited");
  });

  test.each(both)("%s: the client's timeout and a write's own are kept", async (_, client) => {
    const { drive } = await over((req, res) => {
      req.resume();
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      }, 200);
    }, 50);
    const [d, body] = [client(drive), Buffer.from("x")];
    for (const call of [d.write("/a/f", body), d.setAcl("/a", []), d.stat("/a")])
      await expect(call).rejects.toMatchObject({ code: "timeout" });
    await expect(d.write("/a/f", body, { timeoutMs: 5000 })).resolves.toBeDefined();
  });
});

test("the read after a write whose connection closed has the write's own limit", async () => {
  const { drive } = await over((req) => {
    if (req.method === "PUT") req.socket.destroy();
  });
  await expect(
    drive.within(["/a"]).write("/a/f", Buffer.from("x"), { timeoutMs: 50 }),
  ).rejects.toMatchObject({ code: "connection_lost" });
});
