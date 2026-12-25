import { describe, expect, test } from "vitest";
import { DRIVE_TOO_LARGE, DriveError, httpDriveClient } from "./client.ts";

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
    expect(err).toMatchObject({ status: 502, code: "drive_error" });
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
