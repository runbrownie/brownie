import { createHash, randomUUID } from "node:crypto";
import { createServer, type RequestListener, request } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { schema } from "@brownie/db";
import {
  type CreatedProject,
  type DeletedFile,
  type DeletedFiles,
  type FileVersions,
  type FolderListing,
  needsRepair,
  type OpenFile,
} from "@brownie/shared";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { insertAgent } from "../agents/testing/rows.ts";
import {
  DRIVE_NAME_REFUSED,
  DRIVE_TOO_LARGE,
  DriveError,
  httpDriveClient,
} from "../drive/client.ts";
import { EVERYONE, guardOf, projectFolder } from "../drive/layout.ts";
import { createFakeDrive, linkThrough } from "../drive/testing/fake-drive.ts";
import { makeTestApp } from "../test/helpers.ts";
import { testRef } from "../test/principals.ts";
import { UPLOAD_IDLE_MS } from "../uploads/body-stream.ts";

type App = Awaited<ReturnType<typeof makeTestApp>>;
type Asked = { cookie?: string; type?: string; body?: string | Buffer };

let t: App;
let cookie: string;
let kim: string;
let kimId: string;
let projectId: string;
const MiB = 1024 * 1024;

/** A new project's id. */
async function makeProject(app: App, session: string, name: string): Promise<string> {
  const res = await app.app.inject({
    method: "POST",
    url: "/api/projects",
    headers: { cookie: session },
    payload: { name },
  });
  expect(res.statusCode).toBe(201);
  return res.json<CreatedProject>().project.id;
}

beforeAll(async () => {
  t = await makeTestApp();
  cookie = (await t.signUpUser({ handle: "or" })).cookie;
  const signedUp = await t.signUpUser({ handle: "kim", email: "kim@example.com" });
  kim = signedUp.cookie;
  kimId = signedUp.user.id;
  projectId = await makeProject(t, cookie, "Brownie");
});
afterAll(() => t.close());

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const call = (method: string, id: string, tail: string, o: Asked = {}) =>
  t.app.inject({
    method: method as "GET",
    url: `/api/projects/${id}${tail}`,
    headers: {
      cookie: o.cookie ?? cookie,
      ...(o.type ? { "content-type": o.type } : {}),
    },
    ...(o.body !== undefined ? { payload: o.body } : {}),
  });

describe.each<[string, string, () => string]>([
  ["a project", projectFolder("brownie"), () => projectId],
  ["Everyone", EVERYONE, () => "everyone"],
])("the files of %s", (_, folder, id) => {
  const api = (method: string, tail: string, o: Asked = {}) => call(method, id(), tail, o);
  const upload = (name: string, body: string | Buffer, query = "", c = cookie) =>
    api("PUT", `/files/${name}${query}`, { cookie: c, type: "application/octet-stream", body });

  test("an upload lands in its folder on the drive and lists, opens and downloads", async () => {
    const res = await upload("report.txt", "q3 numbers\n");
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ path: "report.txt", size: 11 });
    expect((await t.drive.read(`${folder}/report.txt`))?.body.toString()).toBe("q3 numbers\n");

    const listing = (await api("GET", "/files?as=list")).json<FolderListing>();
    expect(listing.entries.map((e) => e.name)).toContain("report.txt");
    const opened = (await api("GET", "/files/report.txt")).json<OpenFile>();
    expect(opened.view).toEqual({
      kind: "text",
      content: "q3 numbers\n",
      hash: sha256("q3 numbers\n"),
    });
    const raw = await api("GET", "/files/report.txt?as=raw");
    expect(raw.statusCode).toBe(200);
    expect(raw.body).toBe("q3 numbers\n");
    expect(String(raw.headers["content-disposition"])).toMatch(/^attachment/);
  });

  test("any signed-in human can change what another put there", async () => {
    await upload("shared.txt", "one", "", cookie);
    const res = await api("PUT", `/files/shared.txt?ifMatch=${sha256("one")}`, {
      cookie: kim,
      type: "text/plain",
      body: "two",
    });
    expect(res.statusCode).toBe(200);
    expect((await t.drive.read(`${folder}/shared.txt`))?.body.toString()).toBe("two");
  });

  test("a name that is taken is refused unless the person says replace", async () => {
    await upload("dup.txt", "a");
    const clash = await upload("dup.txt", "b");
    expect(clash.statusCode).toBe(409);
    expect(clash.json().error.code).toBe("exists");
    expect((await t.drive.read(`${folder}/dup.txt`))?.body.toString()).toBe("a");
    expect((await upload("dup.txt", "b", "?replace=1")).statusCode).toBe(201);
    expect((await t.drive.read(`${folder}/dup.txt`))?.body.toString()).toBe("b");
  });

  test("a save against a stale hash is changed_on_disk", async () => {
    await upload("edit.txt", "v1");
    const res = await api("PUT", `/files/edit.txt?ifMatch=${sha256("old")}`, {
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
    expect(t.drive.anchor(`${folder}/specs`)).toBe("on");
    expect((await upload("specs/a.txt", "a")).statusCode).toBe(201);
  });

  test("a new folder with a name the drive refuses answers with the name message", async () => {
    const res = await api("POST", "/folders", {
      type: "application/json",
      body: JSON.stringify({ path: ".cache" }),
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toMatchObject({ code: "name_refused", message: DRIVE_NAME_REFUSED });
    expect(await t.drive.stat(`${folder}/.cache`)).toBeUndefined();
  });

  test("an upload over 72 MiB answers with the size message", async () => {
    const res = await upload("huge.bin", Buffer.alloc(73 * MiB, 1));
    expect(res.statusCode).toBe(413);
    expect(res.json().error).toMatchObject({ code: "too_large", message: DRIVE_TOO_LARGE });
    expect(await t.drive.stat(`${folder}/huge.bin`)).toBeUndefined();
  });

  test("a chunked upload over 72 MiB is cut off by the server with the size message, whatever the drive takes", async () => {
    // A drive that takes any size: the server's own count must refuse it.
    const write = vi.spyOn(t.drive, "write").mockImplementation(async (_p, body) => {
      for await (const _ of body as AsyncIterable<Buffer>);
      return { etag: '"e"' };
    });
    try {
      async function* chunks() {
        for (let i = 0; i < 73; i++) yield Buffer.alloc(MiB, 1);
      }
      const res = await t.app.inject({
        method: "PUT",
        url: `/api/projects/${id()}/files/huge-chunked.bin`,
        headers: { cookie, "content-type": "application/octet-stream" },
        payload: Readable.from(chunks()),
      });
      expect(res.statusCode).toBe(413);
      expect(res.json().error).toMatchObject({ code: "too_large", message: DRIVE_TOO_LARGE });
    } finally {
      write.mockRestore();
    }
  });

  describe("over a connection to the drive", () => {
    let close: () => Promise<void>;
    /** Every write goes to this drive with the real client. */
    async function writesTo(handle: RequestListener) {
      const server = createServer(handle);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      close = () =>
        new Promise((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        });
      const { port } = server.address() as AddressInfo;
      const http = httpDriveClient({ url: `http://127.0.0.1:${port}`, token: async () => "t" });
      vi.spyOn(t.drive, "write").mockImplementation((...args) => http.write(...args));
    }
    afterEach(async () => {
      vi.useRealTimers();
      vi.restoreAllMocks();
      await close();
    });
    /** An upload whose body stops after its first bytes. */
    const stopping = () => {
      async function* body() {
        yield Buffer.from("partial");
        await new Promise(() => {});
      }
      return t.app.inject({
        method: "PUT",
        url: `/api/projects/${id()}/files/stopped.txt`,
        headers: { cookie, "content-type": "application/octet-stream" },
        payload: Readable.from(body()),
      });
    };

    test("an upload whose body stops arriving is upload_stalled", async () => {
      let arrived = false;
      await writesTo((req) => {
        req.on("data", () => {
          arrived = true;
        });
        req.on("error", () => {});
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const asked = stopping();
      while (!arrived) await new Promise((r) => setImmediate(r));
      await vi.advanceTimersByTimeAsync(UPLOAD_IDLE_MS);
      const res = await asked;
      expect(res.json().error).toEqual({
        code: "upload_stalled",
        message: "The upload stalled; try again.",
      });
      expect(res.statusCode).toBe(408);
      expect(res.headers.connection).toBe("close");
    });

    test.each<[string, () => ReturnType<typeof upload>]>([
      ["a whole body", () => upload("lost.txt", "whole")],
      ["a body still arriving", stopping],
    ])("a drive that drops the connection during %s is files_unreachable", async (_, send) => {
      await writesTo((req) => {
        req.on("data", () => req.socket.destroy());
        req.on("error", () => {});
      });
      const res = await send();
      expect(res.json().error.code).toBe("files_unreachable");
      expect(res.statusCode).toBe(503);
    });
  });

  test("a deleted file is back after undo", async () => {
    await upload("undo-me.txt", "precious");
    await wait(10);
    const del = await api("DELETE", "/files/undo-me.txt");
    expect(del.statusCode).toBe(200);
    const gone = del.json<DeletedFile>().undo;
    if (!gone) throw new Error("a file's delete has an undo");
    expect(new Date(gone.undoUntil).getTime()).toBeGreaterThan(Date.now());
    expect(await t.drive.stat(`${folder}/undo-me.txt`)).toBeUndefined();
    expect((await api("GET", "/files/undo-me.txt")).statusCode).toBe(404);

    const undo = await api("POST", "/undo", {
      type: "application/json",
      body: JSON.stringify({ path: "undo-me.txt", at: gone.at }),
    });
    expect(undo.statusCode).toBe(204);
    expect((await t.drive.read(`${folder}/undo-me.txt`))?.body.toString()).toBe("precious");
  });

  test("a deleted folder is back with everything in it after undo", async () => {
    await api("POST", "/folders", {
      type: "application/json",
      body: JSON.stringify({ path: "undo-dir" }),
    });
    await upload("undo-dir/a.txt", "A");
    await api("POST", "/folders", {
      type: "application/json",
      body: JSON.stringify({ path: "undo-dir/sub" }),
    });
    await upload("undo-dir/sub/b.txt", "B");
    await wait(10);
    const gone = (await api("DELETE", "/files/undo-dir")).json<DeletedFile>().undo;
    if (!gone) throw new Error("a folder's delete has an undo");
    expect(await t.drive.stat(`${folder}/undo-dir/a.txt`)).toBeUndefined();
    const undo = await api("POST", "/undo", {
      type: "application/json",
      body: JSON.stringify({ path: "undo-dir", at: gone.at }),
    });
    expect(undo.statusCode).toBe(204);
    expect((await t.drive.read(`${folder}/undo-dir/a.txt`))?.body.toString()).toBe("A");
    expect((await t.drive.read(`${folder}/undo-dir/sub/b.txt`))?.body.toString()).toBe("B");
  });

  test("a link's delete removes only the link and offers no undo", async () => {
    await upload("link-target.txt", "kept");
    await t.drive.link(`${folder}/a-link`, `${folder}/link-target.txt`);
    const del = await api("DELETE", "/files/a-link");
    expect(del.statusCode).toBe(200);
    expect(del.json<DeletedFile>()).toEqual({ undo: null });
    expect(await t.drive.stat(`${folder}/a-link`)).toBeUndefined();
    expect((await t.drive.read(`${folder}/link-target.txt`))?.body.toString()).toBe("kept");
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

  test("a path never leaves the folder", async () => {
    for (const p of ["..%2Fagents", "a%2F..%2F..%2Fagents"]) {
      const res = await api("GET", `/files/${p}?as=list`);
      expect(res.statusCode).toBe(400);
    }
  });

  describe("a link out of it into an agent's folder", () => {
    const other = "/agents/someone-else";
    beforeAll(async () => {
      await t.drive.write(`${other}/transcript.md`, Buffer.from("private\n"));
      await t.drive.link(`${folder}/to-agent`, other);
      await t.drive.link(`${folder}/to-agent-file.md`, `${other}/transcript.md`);
      await t.drive.link(`${folder}/to-accounts`, "/accounts");
    });
    const untouched = async () => {
      expect((await t.drive.read(`${other}/transcript.md`))?.body.toString()).toBe("private\n");
      expect((await t.drive.list(other)).map((e) => e.name)).toEqual(["transcript.md"]);
    };

    test.each([
      "to-agent?as=list",
      "to-agent/transcript.md",
      "to-agent-file.md",
      "to-agent-file.md?as=raw",
    ])("%s is refused to read and sends nothing of it", async (tail) => {
      const res = await api("GET", `/files/${tail}`);
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe("link_outside");
      expect(res.body).not.toContain("private");
    });

    test("a save through it is refused", async () => {
      for (const p of ["to-agent-file.md", "to-agent/transcript.md", "to-agent/new.md"]) {
        const res = await api(
          "PUT",
          `/files/${p}?ifMatch=${p.endsWith("new.md") ? "none" : sha256("private\n")}`,
          {
            type: "text/plain",
            body: "overwritten",
          },
        );
        expect(res.statusCode, p).toBe(403);
        expect(res.json().error.code).toBe("link_outside");
      }
      await untouched();
    });

    test("an upload that replaces through it is refused", async () => {
      for (const p of ["to-agent-file.md", "to-agent/transcript.md"]) {
        const res = await upload(p, "overwritten", "?replace=1");
        expect(res.statusCode, p).toBe(403);
        expect(res.json().error.code).toBe("link_outside");
      }
      await untouched();
    });

    test("a delete through it is refused; deleting the link itself leaves its target", async () => {
      const res = await api("DELETE", "/files/to-agent/transcript.md");
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe("link_outside");
      await untouched();
      expect((await api("DELETE", "/files/to-agent")).statusCode).toBe(200);
      expect(await t.drive.stat(`${folder}/to-agent`)).toBeUndefined();
      await untouched();
    });

    test("a link to a server-only root is refused too", async () => {
      const res = await api("GET", "/files/to-accounts?as=list");
      expect(res.statusCode).toBe(403);
    });
  });

  test("a link into another project's folder is refused like any other link out", async () => {
    await t.drive.write(`${projectFolder("p1")}/plan.md`, Buffer.from("private\n"));
    await t.drive.link(`${folder}/to-project`, projectFolder("p1"));
    const res = await api("GET", "/files/to-project/plan.md");
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe("link_outside");
  });

  test("a link whose target goes through another link is checked all the way", async () => {
    const to = projectFolder("p2");
    await t.drive.write(`${to}/plan.md`, Buffer.from("private\n"));
    await linkThrough(t.drive, {
      via: `${folder}/via`,
      to,
      link: `${folder}/two-links.md`,
      below: "plan.md",
    });
    const save = `/files/two-links.md?ifMatch=${sha256("private\n")}`;
    for (const res of [
      await api("GET", "/files/two-links.md?as=list"),
      await api("GET", "/files/two-links.md"),
      await api("GET", "/files/two-links.md?as=raw"),
      await api("PUT", save, { type: "text/plain", body: "x" }),
      await upload("two-links.md", "x", "?replace=1"),
      await api("DELETE", "/files/two-links.md/x"),
    ]) {
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe("link_outside");
      expect(res.body).not.toContain("private");
    }
    const row = (await api("GET", "/files?as=list"))
      .json<FolderListing>()
      .entries.find((e) => e.name === "two-links.md");
    expect(row).toEqual({
      name: "two-links.md",
      kind: "file",
      isLink: true,
      linkTarget: `${folder}/via/plan.md`,
    });
    expect((await api("DELETE", "/files/two-links.md")).json<DeletedFile>()).toEqual({
      undo: null,
    });
    expect((await t.drive.read(`${to}/plan.md`))?.body.toString()).toBe("private\n");
  });

  test("a save, an upload, a new folder, a delete and its undo are made as the signed-in person", async () => {
    const as = (method: string, tail: string, type?: string, body?: string) =>
      api(method, tail, { cookie: kim, type, body });
    expect((await upload("by-kim.txt", "one", "", kim)).statusCode).toBe(201);
    expect(t.drive.changedBy(`${folder}/by-kim.txt`)).toBe(kimId);

    await upload("saved-by-kim.txt", "one");
    expect(t.drive.changedBy(`${folder}/saved-by-kim.txt`)).not.toBe(kimId);
    await as("PUT", `/files/saved-by-kim.txt?ifMatch=${sha256("one")}`, "text/plain", "two");
    expect(t.drive.changedBy(`${folder}/saved-by-kim.txt`)).toBe(kimId);

    await as("POST", "/folders", "application/json", JSON.stringify({ path: "kims" }));
    expect(t.drive.changedBy(`${folder}/kims`)).toBe(kimId);

    await upload("kim-deletes.txt", "x");
    await wait(10);
    const gone = (await as("DELETE", "/files/kim-deletes.txt")).json<DeletedFile>().undo;
    if (!gone) throw new Error("a file's delete has an undo");
    expect(t.drive.changedBy(`${folder}/kim-deletes.txt`)).toBe(kimId);
    await upload("or-deletes.txt", "x");
    await wait(10);
    const orGone = (await api("DELETE", "/files/or-deletes.txt")).json<DeletedFile>().undo;
    if (!orGone) throw new Error("a file's delete has an undo");
    const body = JSON.stringify({ path: "or-deletes.txt", at: orGone.at });
    expect((await as("POST", "/undo", "application/json", body)).statusCode).toBe(204);
    expect(t.drive.changedBy(`${folder}/or-deletes.txt`)).toBe(kimId);
  });

  describe("a file's versions", () => {
    /** `name` with "one" by or and "two" by kim; the ids of both. */
    const twice = async (name: string) => {
      await upload(name, "one");
      await upload(name, "two", "?replace=1", kim);
      const { versions } = (await api("GET", `/versions/${name}`)).json<FileVersions>();
      expect(versions).toHaveLength(2);
      return { versions, first: versions[1]?.id as number, second: versions[0]?.id as number };
    };
    const restore = (path: string, version: number, c = cookie) =>
      api("POST", "/versions/restore", {
        cookie: c,
        type: "application/json",
        body: JSON.stringify({ path, version }),
      });

    test("list who made each, open, and download", async () => {
      const { versions, first } = await twice("v.txt");
      const refs = await t.sql<{ ref: string; handle: string }[]>`
        select ref, handle from principals where handle in ('or', 'kim')`;
      const refOf = (handle: string) => refs.find((r) => r.handle === handle)?.ref;
      expect(versions.map((v) => v.by)).toEqual([{ ref: refOf("kim") }, { ref: refOf("or") }]);

      const opened = await api("GET", `/versions/v.txt?version=${first}`);
      expect(opened.json<OpenFile>().view).toMatchObject({ kind: "text", content: "one" });
      const raw = await api("GET", `/versions/v.txt?version=${first}&as=raw&download=1`);
      expect(raw.body).toBe("one");
      expect(String(raw.headers["content-disposition"])).toMatch(/^attachment.*v\.txt/);
    });

    test("a restore is made as the signed-in person, and its answer is what undoes it", async () => {
      const { first, second } = await twice("back.txt");
      await upload("back.txt", "three", "?replace=1");
      const res = await restore("back.txt", first, kim);
      expect(res.statusCode).toBe(200);
      expect(t.drive.changedBy(`${folder}/back.txt`)).toBe(kimId);
      expect((await t.drive.read(`${folder}/back.txt`))?.body.toString()).toBe("one");
      const { before } = res.json<{ before: number }>();
      expect(before).toBeGreaterThan(second);
      expect((await restore("back.txt", before)).statusCode).toBe(200);
      expect((await t.drive.read(`${folder}/back.txt`))?.body.toString()).toBe("three");
    });

    test("an id that isn't in the list is 404, and one that is no id is 400", async () => {
      await twice("v404.txt");
      const answers = [
        await api("GET", "/versions/v404.txt?version=1"),
        await api("GET", "/versions/v404.txt?version=1&as=raw"),
        await restore("v404.txt", 1),
      ];
      for (const res of answers) {
        expect(res.statusCode).toBe(404);
        expect(res.json().error).toEqual({
          code: "version_not_found",
          message: "That version isn't kept any more.",
        });
      }
      for (const id of ["x", "", "1.5", "2026-01-01T00:00:00Z"])
        expect((await api("GET", `/versions/v404.txt?version=${id}`)).statusCode, id).toBe(400);
    });
  });

  describe("its deleted files", () => {
    const deleted = async (query = "") => {
      const res = await api("GET", `/deleted${query}`);
      expect(res.statusCode).toBe(200);
      return res.json<DeletedFiles>();
    };

    test("list who deleted each, and leave the list with an undo", async () => {
      await upload("list-me.txt", "x");
      const { undo } = (
        await api("DELETE", "/files/list-me.txt", { cookie: kim })
      ).json<DeletedFile>();
      const [row] = (await deleted()).entries;
      const [{ ref } = {}] = await t.sql<{ ref: string }[]>`
        select ref from principals where handle = 'kim'`;
      expect(row).toMatchObject({ path: "list-me.txt", kind: "file", files: 1, by: { ref } });

      const body = JSON.stringify({ path: "list-me.txt", at: undo?.at });
      await api("POST", "/undo", { type: "application/json", body });
      expect((await deleted()).entries.map((e) => e.path)).not.toContain("list-me.txt");
    });

    test("`before` gives those from before that change, and one that is no id is 400", async () => {
      await upload("first.txt", "x");
      await api("DELETE", "/files/first.txt");
      const mark = ((await t.drive.lastChangeId(folder)) as number) + 1;
      await upload("second.txt", "x");
      await api("DELETE", "/files/second.txt");
      const paths = (await deleted(`?before=${mark}`)).entries.map((e) => e.path);
      expect(paths[0]).toBe("first.txt");
      expect(paths).not.toContain("second.txt");
      for (const id of ["x", "", "-1", "1.5", "2026-01-01T00:00:00Z"])
        expect((await api("GET", `/deleted?before=${id}`)).statusCode, id).toBe(400);
    });
  });

  describe("restoring what was deleted", () => {
    const restore = (body: object, c = cookie) =>
      api("POST", "/deleted/restore", {
        cookie: c,
        type: "application/json",
        body: JSON.stringify(body),
      });

    test("brings back a file or a folder, as the signed-in person", async () => {
      for (const path of ["back/a.txt", "back/b.txt"])
        await t.drive.write(`${folder}/${path}`, Buffer.from(path));
      await api("DELETE", "/files/back/a.txt");
      const { entries } = (await api("GET", "/deleted")).json<DeletedFiles>();
      const row = entries.find((e) => e.path === "back/a.txt");
      await api("DELETE", "/files/back");
      const gone = (await api("GET", "/deleted")).json<DeletedFiles>().entries;
      const { path, kind, id } = gone.find((e) => e.path === "back") ?? {};
      const one = await restore(row as object, kim);
      expect(one.statusCode).toBe(200);
      expect(one.json()).toEqual({ path: "back/a.txt", renamed: false, files: 1, failed: 0 });
      expect(t.drive.changedBy(`${folder}/back/a.txt`)).toBe(kimId);
      const rest = await restore({ path, kind, id });
      expect(rest.json()).toEqual({ path: "back", renamed: false, files: 2, failed: 0 });
      expect((await t.drive.read(`${folder}/back/b.txt`))?.body.toString()).toBe("back/b.txt");
      const again = await restore({ path, kind, id });
      expect(again.statusCode).toBe(404);
      expect(again.json().error).toEqual({
        code: "nothing_deleted",
        message: "It was already restored, or it isn't kept any more.",
      });
    });

    test("a path that leads out, no kind, or no id is 400", async () => {
      for (const path of ["", "../a.txt", "back/../../a.txt", "/a.txt", "back//a.txt"])
        for (const kind of ["file", "folder"])
          expect((await restore({ path, kind, id: 1 })).statusCode, path).toBe(400);
      for (const kind of ["file", "folder"])
        expect((await restore({ path: "a.txt", kind })).statusCode).toBe(400);
      for (const kind of [undefined, "link"])
        expect((await restore({ path: "a.txt", kind, id: 1 })).statusCode).toBe(400);
    });

    test("the folder Brownie keeps in it (.brownie) is as one that was never deleted", async () => {
      const never = await restore({ path: "never", kind: "folder", id: 1 });
      expect(never.statusCode).toBe(404);
      for (const path of [".brownie", ".brownie/x"])
        for (const kind of ["file", "folder"])
          expect((await restore({ path, kind, id: 1 })).json(), path).toEqual(never.json());
    });
  });

  test("a path that isn't its own gets one answer from each history route", async () => {
    const other = projectFolder("own-paths");
    await t.drive.setAnchor(other, "on");
    await t.drive.link(`${folder}/elsewhere`, other);
    const post = (tail: string, body: object) =>
      api("POST", tail, { type: "application/json", body: JSON.stringify(body) });
    /** What each route answers for the path; the ids are those of the file at `abs`. */
    const ask = async (path: string, abs: string) => {
      const version = (await t.drive.versions(abs))?.at(-1)?.id ?? 1;
      const id = (await t.drive.changes(folder, { recursive: true, op: "delete" })).changes
        .concat((await t.drive.changes(other, { recursive: true, op: "delete" })).changes)
        .find((c) => c.path === abs)?.id;
      const answers = await Promise.all([
        api("GET", `/versions/${path}`),
        api("GET", `/versions/${path}?version=${version}`),
        api("GET", `/versions/${path}?version=${version}&as=raw`),
        post("/versions/restore", { path, version }),
        post("/deleted/restore", { path, kind: "file", id: id ?? 1 }),
        post("/deleted/restore", { path, kind: "folder", id: Number.MAX_SAFE_INTEGER }),
      ]);
      return answers.map((res) => [res.statusCode, res.json()]);
    };
    for (const [asked, at, file, statuses] of [
      [".brownie", `${folder}/.brownie`, "", [404, 404, 404, 422, 404, 404]],
      [".codex-home", `${folder}/.codex-home`, "/auth.json", [403, 403, 403, 403, 404, 404]],
      ["elsewhere", other, "", [403, 403, 403, 403, 404, 404]],
    ] as const) {
      const name = (n: string) => (file ? `-${n}${file}` : `/${n}`);
      for (const n of ["there", "gone"])
        for (const body of ["one", "two"])
          await t.drive.write(`${at}${name(n)}`, Buffer.from(body));
      await t.drive.remove(`${at}${name("gone")}`);
      const [never, ...others] = await Promise.all(
        ["never", "there", "gone"].map((n) => ask(`${asked}${name(n)}`, `${at}${name(n)}`)),
      );
      expect(
        never?.map(([status]) => status),
        asked,
      ).toEqual(statuses);
      for (const other of others) expect(other, asked).toEqual(never);
    }
    await t.drive.unlink(`${folder}/elsewhere`);
    await t.drive.remove(`${folder}/.brownie/there`);
    await t.drive.removeFolder(`${folder}/.codex-home-there`);
    await t.drive.removeFolder(other);
  });

  describe("the folder Brownie keeps in it (.brownie)", () => {
    const json = (path: string) => ({ type: "application/json", body: JSON.stringify({ path }) });

    test("isn't listed or counted", async () => {
      expect((await t.drive.stat(guardOf(folder)))?.kind).toBe("dir");
      const listing = (await api("GET", "/files?as=list")).json<FolderListing>();
      expect(listing.entries.map((e) => e.name)).not.toContain(".brownie");
      expect(listing.total).toBe((await t.drive.list(folder)).length - 1);
    });

    test.each(["?as=list", "?as=file", "?as=raw"])(
      "opening it, or anything in it, answers like a path that doesn't exist (%s)",
      async (as) => {
        const missing = await api("GET", `/files/nothing-here${as}`);
        expect(missing.statusCode).toBe(404);
        for (const p of [".brownie", ".brownie/x"]) {
          const res = await api("GET", `/files/${p}${as}`);
          expect(res.statusCode, p).toBe(404);
          expect(res.json(), p).toEqual(missing.json());
        }
      },
    );

    test("it has no versions, as a missing path, and none is restored", async () => {
      const missing = await api("GET", "/versions/no-such-thing");
      expect(missing.statusCode).toBe(404);
      for (const p of [".brownie", ".brownie/x"]) {
        for (const tail of ["", "?version=1", "?version=1&as=raw"]) {
          const res = await api("GET", `/versions/${p}${tail}`);
          expect(res.statusCode, p).toBe(404);
          expect(res.json(), p).toEqual(missing.json());
        }
        const res = await api("POST", "/versions/restore", {
          type: "application/json",
          body: JSON.stringify({ path: p, version: 1 }),
        });
        expect(res.statusCode, p).toBe(422);
        expect(res.json().error).toMatchObject({
          code: "name_refused",
          message: DRIVE_NAME_REFUSED,
        });
      }
    });

    test("its name takes no save, upload or new folder", async () => {
      for (const p of [".brownie", ".brownie/x"]) {
        for (const res of [
          await api("PUT", `/files/${p}?ifMatch=none`, { type: "text/plain", body: "x" }),
          await upload(p, "x"),
          await upload(p, "x", "?replace=1"),
          await api("POST", "/folders", json(p)),
        ]) {
          expect(res.statusCode, p).toBe(422);
          expect(res.json().error).toMatchObject({
            code: "name_refused",
            message: DRIVE_NAME_REFUSED,
          });
        }
      }
      expect(await t.drive.list(guardOf(folder))).toEqual([]);
    });

    test("deeper down the name is an ordinary one", async () => {
      await api("POST", "/folders", json("deep"));
      expect((await api("POST", "/folders", json("deep/.brownie"))).statusCode).toBe(201);
      expect((await upload("deep/.brownie/mine.txt", "mine")).statusCode).toBe(201);
      const listing = (await api("GET", "/files/deep?as=list")).json<FolderListing>();
      expect(listing.entries.map((e) => e.name)).toEqual([".brownie"]);
      expect((await api("GET", "/files/deep/.brownie/mine.txt?as=raw")).body).toBe("mine");
    });

    test("an undo after a delete leaves it as it was, and unseen", async () => {
      const before = await t.drive.stat(guardOf(folder));
      await upload("beside-guard.txt", "kept");
      await wait(10);
      const gone = (await api("DELETE", "/files/beside-guard.txt")).json<DeletedFile>().undo;
      if (!gone) throw new Error("a file's delete has an undo");
      const undo = await api("POST", "/undo", {
        type: "application/json",
        body: JSON.stringify({ path: "beside-guard.txt", at: gone.at }),
      });
      expect(undo.statusCode).toBe(204);
      expect(await t.drive.stat(guardOf(folder))).toEqual(before);
      expect(t.drive.acl(guardOf(folder))).toEqual([]);
      const listing = (await api("GET", "/files?as=list")).json<FolderListing>();
      expect(listing.entries.map((e) => e.name)).not.toContain(".brownie");
    });
  });
});

const ROUTES = (id: string) =>
  [
    ["GET", `/api/projects/${id}/files?as=list`],
    ["GET", `/api/projects/${id}/files/a.md`],
    ["PUT", `/api/projects/${id}/files/a.md?ifMatch=none`],
    ["DELETE", `/api/projects/${id}/files/a.md`],
    ["POST", `/api/projects/${id}/folders`],
    ["POST", `/api/projects/${id}/undo`],
    ["GET", `/api/projects/${id}/versions/a.md`],
    ["GET", `/api/projects/${id}/versions/a.md?version=1`],
    ["POST", `/api/projects/${id}/versions/restore`],
    ["GET", `/api/projects/${id}/deleted`],
    ["POST", `/api/projects/${id}/deleted/restore`],
  ] as const;

test.each([...ROUTES("everyone"), ["GET", "/api/projects/last-changes"] as const])(
  "%s %s answers 401 without a session and to an agent's token",
  async (method, url) => {
    const { id } = await t.seedAgent({ handle: `a-${randomUUID().slice(0, 8)}` });
    const { token } = t.app.agentTokens.mint(id);
    for (const headers of [{}, { authorization: `Bearer ${token}` }])
      expect((await t.app.inject({ method, url, headers })).statusCode).toBe(401);
  },
);

test("a project that doesn't exist is 404 on every route, and the drive isn't asked", async () => {
  const looks = [vi.spyOn(t.drive, "stat"), vi.spyOn(t.drive, "list")];
  try {
    for (const id of [randomUUID(), "nonsense"])
      for (const [method, url] of ROUTES(id)) {
        const at = new Date().toISOString();
        const res = await t.app.inject({
          method,
          url,
          headers: { cookie, ...(method === "PUT" ? { "content-type": "text/plain" } : {}) },
          ...(method === "PUT" ? { payload: "x" } : {}),
          ...(method === "POST"
            ? { payload: { path: "a.md", at, version: 1, kind: "file", id: 1 } }
            : {}),
        });
        expect(res.statusCode, `${method} ${url}`).toBe(404);
        expect(res.json().error).toEqual({
          code: "project_not_found",
          message: "Project not found.",
        });
      }
    for (const look of looks) expect(look).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
  }
});

/** Every change of a project's files; `a.md` is there to save and to delete. */
const CHANGES: [string, (id: string) => ReturnType<typeof call>][] = [
  [
    "a save",
    (id) =>
      call("PUT", id, `/files/a.md?ifMatch=${sha256("a")}`, { type: "text/plain", body: "b" }),
  ],
  [
    "an upload",
    (id) => call("PUT", id, "/files/new.txt", { type: "application/octet-stream", body: "b" }),
  ],
  [
    "a new folder",
    (id) => call("POST", id, "/folders", { type: "application/json", body: '{"path":"dir"}' }),
  ],
  ["a delete", (id) => call("DELETE", id, "/files/a.md")],
  [
    "an undo",
    (id) =>
      call("POST", id, "/undo", {
        type: "application/json",
        body: JSON.stringify({ path: "gone.md", at: new Date().toISOString() }),
      }),
  ],
  [
    "a restore of a version",
    (id) =>
      call("POST", id, "/versions/restore", {
        type: "application/json",
        body: '{"path":"a.md","version":1}',
      }),
  ],
  [
    "a restore of a deleted file",
    (id) =>
      call("POST", id, "/deleted/restore", {
        type: "application/json",
        body: '{"path":"gone.md","kind":"file","id":1}',
      }),
  ],
];
const READS: [string, string][] = [
  ["the list", "/files?as=list"],
  ["opening a file", "/files/a.md"],
  ["a file's bytes", "/files/a.md?as=raw"],
  ["a download", "/files/a.md?as=raw&download=1"],
  ["a file's versions", "/versions/a.md"],
  ["the deleted files", "/deleted"],
];

/** A new project with `a.md` in it. */
async function projectWithFile(name: string): Promise<string> {
  const id = await makeProject(t, cookie, name);
  const res = await call("PUT", id, "/files/a.md", {
    type: "application/octet-stream",
    body: "a",
  });
  expect(res.statusCode).toBe(201);
  return id;
}

const archive = async (id: string) =>
  expect((await call("POST", id, "/archive")).statusCode).toBe(200);

/** Whether the project has no change that runs or may still land. */
function watchQuiet(id: string) {
  const state = { quiet: false };
  void t.app.projectWrites.quiet(id, new AbortController().signal).then(() => {
    state.quiet = true;
  });
  return state;
}

describe("an archived project", () => {
  let id: string;
  beforeAll(async () => {
    id = await projectWithFile("Shelved");
    await archive(id);
  });
  afterEach(() => vi.restoreAllMocks());

  test.each(CHANGES)("refuses %s, and the drive isn't asked", async (_, change) => {
    const asked = [
      vi.spyOn(t.drive, "stat"),
      vi.spyOn(t.drive, "list"),
      vi.spyOn(t.drive, "as"),
      vi.spyOn(t.drive, "within"),
    ];
    const res = await change(id);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toEqual({
      code: "project_archived",
      message: "This project is archived. Restore it to change its files.",
    });
    for (const spy of asked) expect(spy).not.toHaveBeenCalled();
  });

  test.each(READS)("still answers %s", async (_, tail) => {
    expect((await call("GET", id, tail)).statusCode).toBe(200);
  });

  test("still opens and downloads a version", async () => {
    const [version] = (await call("GET", id, "/versions/a.md")).json<FileVersions>().versions;
    for (const as of ["file", "raw"]) {
      const res = await call("GET", id, `/versions/a.md?version=${version?.id}&as=${as}`);
      expect(res.statusCode).toBe(200);
    }
  });
});

describe("a project whose delete has started", () => {
  const VERSION: typeof READS = [
    ["opening a version", "/versions/a.md?version=1"],
    ["a version's bytes", "/versions/a.md?version=1&as=raw"],
  ];
  let id: string;
  beforeAll(async () => {
    id = await projectWithFile("Halfway");
    await archive(id);
    await t.sql`update projects set delete_started_at = now() where id = ${id}`;
  });

  test.each([
    ...CHANGES,
    ...[...READS, ...VERSION].map(([what, tail]): (typeof CHANGES)[number] => [
      what,
      (p) => call("GET", p, tail),
    ]),
  ])("refuses %s", async (_, ask) => {
    const res = await ask(id);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toEqual({
      code: "project_partly_deleted",
      message: "Halfway was partly deleted, so it can't be restored. Delete it again to finish.",
    });
  });
});

/** An upload over a real connection, whose body the test sends in parts. */
async function partUpload(id: string, name: string) {
  if (!t.app.server.listening) await t.app.listen({ host: "127.0.0.1", port: 0 });
  const req = request({
    host: "127.0.0.1",
    port: (t.app.server.address() as AddressInfo).port,
    method: "PUT",
    path: `/api/projects/${id}/files/${name}`,
    headers: { cookie, "content-type": "application/octet-stream", "content-length": "6" },
  });
  const answer = new Promise<{ status?: number; connection?: string }>((resolve, reject) => {
    req.on("response", (res) => {
      res.resume();
      resolve({ status: res.statusCode, connection: res.headers.connection });
    });
    req.on("error", reject);
  });
  return { req, answer };
}

test("an archived project answers an upload before its body has arrived, and closes the connection", async () => {
  const id = await makeProject(t, cookie, "Early");
  await archive(id);
  const { req, answer } = await partUpload(id, "big.bin");
  req.write("abc");
  expect(await answer).toEqual({ status: 409, connection: "close" });
  req.destroy();
});

test("an upload that is still arriving when the project is archived finishes, and is waited for until then", async () => {
  const id = await makeProject(t, cookie, "Arriving");
  const write = vi.spyOn(t.drive, "write");
  try {
    const { req, answer } = await partUpload(id, "slow.txt");
    req.write("abc");
    await vi.waitFor(() => expect(write).toHaveBeenCalled());
    await archive(id);
    const state = watchQuiet(id);
    await wait(20);
    expect(state.quiet).toBe(false);
    req.end("def");
    expect((await answer).status).toBe(201);
    await vi.waitFor(() => expect(state.quiet).toBe(true));
  } finally {
    write.mockRestore();
  }
});

test("a change is counted before its project is read", async () => {
  const id = await makeProject(t, cookie, "Counted");
  const read = t.app.projects.folder.bind(t.app.projects);
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const folder = vi.spyOn(t.app.projects, "folder").mockImplementationOnce(async (project) => {
    await held;
    return read(project);
  });
  try {
    const res = call("PUT", id, "/files/a.md?ifMatch=none", { type: "text/plain", body: "x" });
    const status = res.then((r) => r.statusCode);
    await vi.waitFor(() => expect(folder).toHaveBeenCalled());
    const state = watchQuiet(id);
    await wait(20);
    expect(state.quiet).toBe(false);
    release();
    expect(await status).toBe(200);
    await vi.waitFor(() => expect(state.quiet).toBe(true));
  } finally {
    release();
    folder.mockRestore();
  }
});

test.each<[string, (id: string) => Promise<[string, object]>]>([
  [
    "a version",
    async (id) => {
      const { versions } = (await call("GET", id, "/versions/a.md")).json<FileVersions>();
      return ["/versions/restore", { path: "a.md", version: versions[1]?.id }];
    },
  ],
  [
    "a deleted folder",
    async (id) => {
      const [project] = await t.sql<{ folder: string }[]>`
        select folder from projects where id = ${id}`;
      for (const n of [1, 2, 3, 4, 5, 6])
        await t.drive.write(`${projectFolder(project?.folder as string)}/d/${n}`, Buffer.from("x"));
      expect((await call("DELETE", id, "/files/d")).statusCode).toBe(200);
      const [row] = (await call("GET", id, "/deleted")).json<DeletedFiles>().entries;
      return ["/deleted/restore", { path: "d", kind: "folder", id: row?.id }];
    },
  ],
])("a restore of %s is waited for", async (what, prepare) => {
  const id = await projectWithFile(`Restoring ${what}`);
  await call("PUT", id, "/files/a.md?replace=1", {
    cookie: kim,
    type: "application/octet-stream",
    body: "b",
  });
  const [tail, body] = await prepare(id);
  const release = t.drive.hold("restore");
  const res = call("POST", id, tail, {
    type: "application/json",
    body: JSON.stringify(body),
  }).then((r) => r.statusCode);
  try {
    await vi.waitFor(() => expect(t.drive.waiting("restore")).toBe(1));
    const state = watchQuiet(id);
    await wait(20);
    expect(state.quiet).toBe(false);
    release();
    expect(await res).toBe(200);
    await vi.waitFor(() => expect(state.quiet).toBe(true));
  } finally {
    release();
  }
});

test("a folder's restore of which one file ends with the drive's 500 is waited for a minute longer", async () => {
  const id = await makeProject(t, cookie, "Unclear folder");
  for (const n of [1, 2]) await t.drive.write(`/shared/unclear-folder/d/${n}`, Buffer.from("x"));
  await call("DELETE", id, "/files/d");
  const [row] = (await call("GET", id, "/deleted")).json<DeletedFiles>().entries;
  const restore = vi
    .spyOn(t.drive, "restore")
    .mockRejectedValueOnce(new DriveError(500, "internal", "no"));
  try {
    const body = JSON.stringify({ path: "d", kind: "folder", id: row?.id });
    const res = await call("POST", id, "/deleted/restore", { type: "application/json", body });
    expect(res.statusCode).toBe(502);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const state = watchQuiet(id);
    await vi.advanceTimersByTimeAsync(55_000);
    expect(state.quiet).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(state.quiet).toBe(true);
  } finally {
    vi.useRealTimers();
    restore.mockRestore();
  }
});

test("a change in Everyone isn't counted", async () => {
  const during = vi.spyOn(t.app.projectWrites, "during");
  try {
    const res = await call("PUT", "everyone", "/files/uncounted.md?ifMatch=none", {
      type: "text/plain",
      body: "x",
    });
    expect(res.statusCode).toBe(200);
    expect(during).not.toHaveBeenCalled();
  } finally {
    during.mockRestore();
  }
});

test.each([
  ["timeout", 504],
  ["connection_lost", 502],
  ["drive_error", 502],
  ["internal", 500],
])(
  "a save that ends with the drive's %s (%i) is waited for a minute longer",
  async (code, status) => {
    const id = await makeProject(t, cookie, `Unclear ${code}`);
    const write = vi
      .spyOn(t.drive, "write")
      .mockRejectedValueOnce(new DriveError(status, code, "no answer"));
    try {
      const res = await call("PUT", id, "/files/a.md?ifMatch=none", {
        type: "text/plain",
        body: "x",
      });
      expect(res.statusCode).toBe(code === "timeout" || code === "connection_lost" ? 503 : 502);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const state = watchQuiet(id);
      await vi.advanceTimersByTimeAsync(55_000);
      expect(state.quiet).toBe(false);
      await vi.advanceTimersByTimeAsync(5000);
      expect(state.quiet).toBe(true);
    } finally {
      vi.useRealTimers();
      write.mockRestore();
    }
  },
);

test.each([
  ["forbidden", 403, 403],
  ["stale", 412, 409],
])(
  "a save that the drive refuses as %s (%i) leaves nothing to wait for",
  async (code, status, answered) => {
    const id = await makeProject(t, cookie, `Refused ${code}`);
    const write = vi
      .spyOn(t.drive, "write")
      .mockRejectedValueOnce(new DriveError(status, code, "no"));
    try {
      const res = await call("PUT", id, "/files/a.md?ifMatch=none", {
        type: "text/plain",
        body: "x",
      });
      expect(res.statusCode).toBe(answered);
      const state = watchQuiet(id);
      await vi.waitFor(() => expect(state.quiet).toBe(true));
    } finally {
      write.mockRestore();
    }
  },
);

describe.each([
  ["a project", projectFolder("brownie")],
  ["Everyone", EVERYONE],
])("the files of %s while its folder can't be used", (which, folder) => {
  const TIMEOUT = 10_000;
  let own: App;
  let drive: ReturnType<typeof createFakeDrive>;
  let session: string;
  let id: string;

  // Each test moves or replaces the folder, so it has an app of its own.
  beforeEach(async () => {
    drive = createFakeDrive({ timeoutMs: TIMEOUT });
    own = await makeTestApp({ drive });
    session = (await own.signUpUser({ handle: "or" })).cookie;
    id = which === "Everyone" ? "everyone" : await makeProject(own, session, "Brownie");
    // Only its README, which not every folder has.
    await drive.remove(`${folder}/README.md`);
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await own.close();
  });

  const list = () =>
    own.app.inject({
      method: "GET",
      url: `/api/projects/${id}/files?as=list`,
      headers: { cookie: session },
    });
  const names = async () => {
    const res = await list();
    expect(res.statusCode).toBe(200);
    return res.json<FolderListing>().entries.map((e) => e.name);
  };
  const forgetId = () =>
    which === "Everyone"
      ? own.db.update(schema.teamSettings).set({ everyoneFolderId: null })
      : own.db.update(schema.projects).set({ folderId: null });

  /** The first request finds the folder away; the same one works once the job it queued has run. */
  async function refusedThenWorks() {
    const first = await list();
    expect(first.statusCode).toBe(503);
    expect(first.json().error.code).toBe("files_unreachable");
    await own.app.acl.attempt([]);
    return names();
  }

  test.each([
    ["empty", async () => {}],
    ["gone", () => drive.removeFolder(folder)],
  ])("with no stored id and the folder %s, the next request works", async (_, leave) => {
    await forgetId();
    await leave();
    expect(await refusedThenWorks()).toEqual([]);
  });

  test("a folder that was moved away is put back, and the next request works", async () => {
    await drive.write(`${folder}/kept.txt`, Buffer.from("kept"));
    await drive.move(folder, "/agents/someone/moved");
    expect(await refusedThenWorks()).toEqual(["kept.txt"]);
  });

  test("a blocked folder is 409 for a read and a change, until it is repaired", async () => {
    await drive.write(`${folder}/kept.txt`, Buffer.from("kept"));
    await drive.move(folder, "/agents/someone/moved");
    await drive.write(`${folder}/other.md`, Buffer.from("other"));
    await own.app.acl.attempt([{ kind: "shared" }]);

    const upload = await own.app.inject({
      method: "PUT",
      url: `/api/projects/${id}/files/new.txt`,
      headers: { cookie: session, "content-type": "application/octet-stream" },
      payload: "new",
    });
    const undo = await own.app.inject({
      method: "POST",
      url: `/api/projects/${id}/undo`,
      headers: { cookie: session },
      payload: { path: "gone.txt", at: new Date().toISOString() },
    });
    for (const res of [await list(), upload, undo]) {
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toEqual({
        code: "files_blocked",
        message: needsRepair(folder.slice("/shared/".length)),
      });
    }
    expect((await drive.list(folder)).map((e) => e.name)).toEqual(["other.md"]);

    await drive.removeFolder(folder);
    await own.app.acl.attempt([{ kind: "shared" }]);
    expect(await names()).toEqual(["kept.txt"]);
  });

  test("an undo that is the first to find another folder in its place says that it needs repair", async () => {
    await drive.write(`${folder}/kept.txt`, Buffer.from("kept"));
    const deleted = await own.app.inject({
      method: "DELETE",
      url: `/api/projects/${id}/files/kept.txt`,
      headers: { cookie: session },
    });
    expect(deleted.statusCode).toBe(200);
    const at = deleted.json<DeletedFile>().undo?.at;
    await drive.move(folder, "/agents/someone/moved");
    await drive.write(`${folder}/other.md`, Buffer.from("other"));

    const res = await own.app.inject({
      method: "POST",
      url: `/api/projects/${id}/undo`,
      headers: { cookie: session },
      payload: { path: "kept.txt", at },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toEqual({
      code: "files_blocked",
      message: needsRepair(folder.slice("/shared/".length)),
    });
    expect((await drive.list(folder)).map((e) => e.name)).toEqual(["other.md"]);
  });

  test("an undo held up behind the lists' queue is unreachable after 10 s, and the folder is still put back", async () => {
    await drive.write(`${folder}/kept.txt`, Buffer.from("kept"));
    await drive.move(folder, "/agents/someone/moved");
    let release = () => {};
    const held = own.app.acl.exclusive(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const putBack = vi.spyOn(own.app.acl, "putBack");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const answered = vi.fn();
    const asked = own.app
      .inject({
        method: "POST",
        url: `/api/projects/${id}/undo`,
        headers: { cookie: session },
        payload: { path: "gone.txt", at: new Date().toISOString() },
      })
      .then((res) => {
        answered();
        return res;
      });
    while (putBack.mock.calls.length === 0) await new Promise((r) => setImmediate(r));
    await vi.advanceTimersByTimeAsync(TIMEOUT - 1);
    expect(answered).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(answered).toHaveBeenCalled());
    const res = await asked;
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe("files_unreachable");

    vi.useRealTimers();
    release();
    await held;
    await own.app.acl.attempt([]);
    expect(await names()).toEqual(["kept.txt"]);
  });

  test.each(["stat", "list"] as const)(
    "a drive that takes the %s of the folder and never answers is unreachable, and the folder isn't put back",
    async (look) => {
      const putBack = vi.spyOn(own.app.acl, "putBack");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      drive.hold(look, folder);
      const asked = list();
      while (drive.waiting(look) === 0) await new Promise((r) => setImmediate(r));
      await vi.advanceTimersByTimeAsync(TIMEOUT);
      const res = await asked;
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe("files_unreachable");
      expect(putBack).not.toHaveBeenCalled();
    },
  );
});

describe("a client that leaves mid-upload", () => {
  test("is not logged as a server error", async () => {
    const lines: string[] = [];
    const app = await makeTestApp({ logStream: { write: (l: string) => void lines.push(l) } });
    try {
      const session = (await app.signUpUser({ handle: "lee", email: "lee@example.com" })).cookie;
      const id = await makeProject(app, session, "Leaving");
      let arrived = false;
      let cut = false;
      vi.spyOn(app.drive, "write").mockImplementation(async (_path, body) => {
        try {
          for await (const _chunk of body as Readable) arrived = true;
        } catch (e) {
          cut = true;
          throw e;
        }
        return { etag: '"e"' };
      });
      const url = await app.app.listen({ port: 0, host: "127.0.0.1" });
      const client = request(`${url}/api/projects/${id}/files/left.txt`, {
        method: "PUT",
        headers: {
          cookie: session,
          "content-type": "application/octet-stream",
          "content-length": "100",
        },
      });
      client.on("error", () => {});
      client.write("partial");
      await vi.waitFor(() => expect(arrived).toBe(true));
      client.destroy();

      await vi.waitFor(() => expect(cut).toBe(true));
      // The request is answered in the same turn as the write fails.
      await new Promise((r) => setImmediate(r));
      const errors = lines.map((l) => JSON.parse(l)).filter((l) => l.level >= 50);
      expect(errors).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      await app.close();
    }
  });
});

describe("the last changes", () => {
  let own: App;
  let session: string;
  beforeEach(async () => {
    own = await makeTestApp();
    session = (await own.signUpUser({ handle: "or" })).cookie;
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await own.close();
  });
  const ask = () =>
    own.app.inject({
      method: "GET",
      url: "/api/projects/last-changes",
      headers: { cookie: session },
    });
  const changes = async () => {
    const res = await ask();
    expect(res.statusCode).toBe(200);
    return res.json<{ changes: Record<string, string> }>().changes;
  };
  /** Puts a file in the folder, and answers the time it has there. */
  const put = async (folder: string) => {
    await wait(5);
    await own.drive.write(`${folder}/sub/a.md`, Buffer.from("a"));
    return (await own.drive.stat(`${folder}/sub/a.md`))?.modifiedAt as string;
  };
  const waiting = async (n: number) => {
    while (own.drive.waiting("lastChange") < n) await new Promise((r) => setImmediate(r));
  };

  test("each project and Everyone has its newest file change, and one without any is left out", async () => {
    const [a, b] = [await makeProject(own, session, "A"), await makeProject(own, session, "B")];
    const archived = await makeProject(own, session, "C");
    await own.sql`update projects set archived_at = now() where id = ${archived}`;
    const [inA, inB] = [await put(projectFolder("a")), await put(projectFolder("b"))];
    expect(await changes()).toEqual({ [a]: inA, [b]: inB });

    const inEveryone = await put(EVERYONE);
    expect(await changes()).toEqual({ [a]: inA, [b]: inB, everyone: inEveryone });
  });

  test("a list that is written again is no change", async () => {
    const id = await makeProject(own, session, "A");
    await put(projectFolder("a"));
    const before = await changes();
    await wait(5);
    const written = vi.spyOn(own.drive, "setAcl");
    await own.app.acl.attempt([{ kind: "project", projectId: id }]);
    expect(written).toHaveBeenCalled();
    expect(await changes()).toEqual(before);
  });

  test("one that is slow or fails is left out, and the others are answered", async () => {
    const [a, b, c] = [
      await makeProject(own, session, "A"),
      await makeProject(own, session, "B"),
      await makeProject(own, session, "C"),
    ];
    const all = await changes();
    expect(Object.keys(all).sort()).toEqual([a, b, c].sort());
    const { lastChange } = own.drive;
    own.drive.lastChange = async (path, ops) => {
      if (path === projectFolder("b")) throw new DriveError(500, "internal", "no");
      return lastChange(path, ops);
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    own.drive.hold("lastChange", projectFolder("a"));
    const asked = ask();
    await waiting(1);
    await vi.advanceTimersByTimeAsync(5000);
    const res = await asked;
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ changes: { [c]: all[c] } });
  });

  test("the drive is asked for four at a time", async () => {
    for (let i = 0; i < 5; i++) await makeProject(own, session, `P${i}`);
    const release = own.drive.holdAll();
    const asked = ask();
    await waiting(4);
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    expect(own.drive.waiting("lastChange")).toBe(4);
    release();
    expect(Object.keys((await asked).json().changes)).toHaveLength(5);
  });
});

describe("files in a shared folder always have that folder's access", () => {
  const post = (id: string, tail: string, body: object) =>
    call("POST", id, tail, { type: "application/json", body: JSON.stringify(body) });

  /** A project with a deleted `sub/f.md`. `restore` brings it back the given way. */
  async function deletedThenRemade() {
    const id = await makeProject(t, cookie, `R${randomUUID().slice(0, 8)}`);
    const [project] = await t.db.select().from(schema.projects).where(eq(schema.projects.id, id));
    const path = projectFolder(project?.folder as string);
    await call("POST", id, "/folders", {
      type: "application/json",
      body: JSON.stringify({ path: "sub" }),
    });
    await t.drive.write(`${path}/sub/f.md`, Buffer.from("f"));
    await wait(10);
    const file = (await call("DELETE", id, "/files/sub/f.md")).json<DeletedFile>().undo;
    if (!file) throw new Error("a file's delete has an undo");
    const listed = (await call("GET", id, "/deleted")).json<DeletedFiles>().entries;
    await t.drive.removeFolder(path);
    const agent = randomUUID();
    await insertAgent(t.sql, { id: agent, handle: `r-${agent.slice(0, 8)}` });
    expect((await call("PUT", id, `/agents/${testRef(agent)}`)).statusCode).toBe(200);
    await t.app.acl.attempt([{ kind: "project", projectId: id }]);
    const restore = {
      "undoing a delete": () => post(id, "/undo", { path: "sub/f.md", at: file.at }),
      "restoring a deleted file": () =>
        post(id, "/deleted/restore", { path: "sub/f.md", kind: "file", id: listed[0]?.id }),
    };
    return { path, file: `${path}/sub/f.md`, restore };
  }

  test.each(["undoing a delete", "restoring a deleted file"] as const)("after %s", async (way) => {
    const { path, file, restore } = await deletedThenRemade();
    expect((await restore[way]()).statusCode).toBeLessThan(300);
    expect((await t.drive.read(file))?.body.toString()).toBe("f");
    expect(t.drive.acl(file)).toBeUndefined();
    expect(t.drive.acl(path)).toHaveLength(1);
    expect(t.drive.acl(guardOf(path))).toEqual([]);
  });

  test("after a restore that the drive carries out later than it answers", async () => {
    const { file, restore } = await deletedThenRemade();
    const real = t.drive.restore;
    const spy = vi.spyOn(t.drive, "restore").mockImplementationOnce(async (...args) => {
      setTimeout(() => void real(...args), 100);
      throw new DriveError(504, "timeout", "x");
    });
    try {
      expect((await restore["undoing a delete"]()).statusCode).toBe(503);
    } finally {
      spy.mockRestore();
    }
    await expect.poll(() => t.drive.stat(file)).toBeDefined();
    await expect.poll(() => t.drive.acl(file), { timeout: 5000 }).toBeUndefined();
  });

  test("after a restore whose list couldn't be removed at once: it answers as done", async () => {
    const { file, restore } = await deletedThenRemade();
    const spy = vi
      .spyOn(t.drive, "removeAcl")
      .mockRejectedValueOnce(new DriveError(500, "internal", "no"));
    try {
      expect((await restore["restoring a deleted file"]()).statusCode).toBe(200);
      await expect.poll(() => t.drive.acl(file), { timeout: 5000 }).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });
});
