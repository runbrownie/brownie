import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, onTestFinished, test } from "vitest";
import { DRIVE_TOO_LARGE, DriveError, httpDriveClient, noAnswer } from "./client.ts";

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

describe("a client acting for a person", () => {
  test("asks for that person's token, and leaves the server's client as it was", async () => {
    const sent: (string | null)[] = [];
    const drive = httpDriveClient({
      url: "http://drive",
      token: async (act) => act ?? "server",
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
      token: async (act) => act ?? "server",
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
