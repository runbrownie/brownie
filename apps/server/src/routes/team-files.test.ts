import { createHash } from "node:crypto";
import type { DeletedFile, FolderListing, OpenFile } from "@brownie/shared";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { DRIVE_NAME_REFUSED, DRIVE_TOO_LARGE } from "../drive/client.ts";
import { makeTestApp } from "../test/helpers.ts";

let t: Awaited<ReturnType<typeof makeTestApp>>;
let cookie: string;
let kim: string;
const MiB = 1024 * 1024;

beforeAll(async () => {
  t = await makeTestApp();
  cookie = (await t.signUpUser({ handle: "or" })).cookie;
  kim = (await t.signUpUser({ handle: "kim", email: "kim@example.com" })).cookie;
});
afterAll(() => t.close());

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const api = (
  method: string,
  tail: string,
  o: { cookie?: string; type?: string; body?: string | Buffer } = {},
) =>
  t.app.inject({
    method: method as "GET",
    url: `/api/team-files${tail}`,
    headers: {
      cookie: o.cookie ?? cookie,
      ...(o.type ? { "content-type": o.type } : {}),
    },
    ...(o.body !== undefined ? { payload: o.body } : {}),
  });
const upload = (name: string, body: string | Buffer, query = "", c = cookie) =>
  api("PUT", `/${name}${query}`, { cookie: c, type: "application/octet-stream", body });

describe("Team files", () => {
  test("an upload lands in /team on the drive and lists, opens and downloads", async () => {
    const res = await upload("report.txt", "q3 numbers\n");
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ path: "report.txt", size: 11 });
    expect((await t.drive.read("/team/report.txt"))?.body.toString()).toBe("q3 numbers\n");

    const listing = (await api("GET", "?as=list")).json<FolderListing>();
    expect(listing.entries.map((e) => e.name)).toContain("report.txt");
    const opened = (await api("GET", "/report.txt")).json<OpenFile>();
    expect(opened.view).toEqual({
      kind: "text",
      content: "q3 numbers\n",
      hash: sha256("q3 numbers\n"),
    });
    const raw = await api("GET", "/report.txt?as=raw");
    expect(raw.statusCode).toBe(200);
    expect(raw.body).toBe("q3 numbers\n");
    expect(String(raw.headers["content-disposition"])).toMatch(/^attachment/);
  });

  test("any signed-in human can change what another put there", async () => {
    await upload("shared.txt", "one", "", cookie);
    const res = await api("PUT", `/shared.txt?ifMatch=${sha256("one")}`, {
      cookie: kim,
      type: "text/plain",
      body: "two",
    });
    expect(res.statusCode).toBe(200);
    expect((await t.drive.read("/team/shared.txt"))?.body.toString()).toBe("two");
  });

  test("a name that is taken is refused unless the person says replace", async () => {
    await upload("dup.txt", "a");
    const clash = await upload("dup.txt", "b");
    expect(clash.statusCode).toBe(409);
    expect(clash.json().error.code).toBe("exists");
    expect((await t.drive.read("/team/dup.txt"))?.body.toString()).toBe("a");
    expect((await upload("dup.txt", "b", "?replace=1")).statusCode).toBe(201);
    expect((await t.drive.read("/team/dup.txt"))?.body.toString()).toBe("b");
  });

  test("a save against a stale hash is changed_on_disk", async () => {
    await upload("edit.txt", "v1");
    const res = await api("PUT", `/edit.txt?ifMatch=${sha256("old")}`, {
      type: "text/plain",
      body: "v2",
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({ code: "changed_on_disk", currentHash: sha256("v1") });
  });

  test("a new folder takes files, and is anchored with history on", async () => {
    const res = await api("POST", "/folders", {
      type: "application/json",
      body: JSON.stringify({ path: "specs" }),
    });
    expect(res.statusCode).toBe(201);
    expect(t.drive.anchor("/team/specs")).toBe("on");
    expect((await upload("specs/a.txt", "a")).statusCode).toBe(201);
  });

  test("a new folder with a name the drive refuses answers with the name message", async () => {
    const res = await api("POST", "/folders", {
      type: "application/json",
      body: JSON.stringify({ path: ".cache" }),
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toMatchObject({ code: "name_refused", message: DRIVE_NAME_REFUSED });
    expect(await t.drive.stat("/team/.cache")).toBeUndefined();
  });

  test("a team upload over 72 MiB answers with the size message", async () => {
    const res = await upload("huge.bin", Buffer.alloc(73 * MiB, 1));
    expect(res.statusCode).toBe(413);
    expect(res.json().error).toMatchObject({ code: "too_large", message: DRIVE_TOO_LARGE });
    expect(await t.drive.stat("/team/huge.bin")).toBeUndefined();
  });

  test("a team file deleted is back after undo", async () => {
    await upload("undo-me.txt", "precious");
    await wait(10);
    const del = await api("DELETE", "/undo-me.txt");
    expect(del.statusCode).toBe(200);
    const gone = del.json<DeletedFile>();
    expect(new Date(gone.undoUntil).getTime()).toBeGreaterThan(Date.now());
    expect(await t.drive.stat("/team/undo-me.txt")).toBeUndefined();
    expect((await api("GET", "/undo-me.txt")).statusCode).toBe(404);

    const undo = await api("POST", "/undo", {
      type: "application/json",
      body: JSON.stringify({ path: "undo-me.txt", at: gone.at }),
    });
    expect(undo.statusCode).toBe(204);
    expect((await t.drive.read("/team/undo-me.txt"))?.body.toString()).toBe("precious");
  });

  test("an undo for a moment long past is refused", async () => {
    const res = await api("POST", "/undo", {
      type: "application/json",
      body: JSON.stringify({
        path: "undo-me.txt",
        at: new Date(Date.now() - 10 * 60_000).toISOString(),
      }),
    });
    expect(res.statusCode).toBe(410);
  });

  test("the folder is Team files, never anything outside /team", async () => {
    for (const p of ["..%2Fagents", "a%2F..%2F..%2Fagents"]) {
      const res = await api("GET", `/${p}?as=list`);
      expect(res.statusCode).toBe(400);
    }
  });

  test("it needs a session", async () => {
    const res = await t.app.inject({ method: "GET", url: "/api/team-files?as=list" });
    expect(res.statusCode).toBe(401);
  });
});
