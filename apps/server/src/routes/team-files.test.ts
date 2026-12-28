import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import type { DeletedFile, FolderListing, OpenFile } from "@brownie/shared";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { DRIVE_NAME_REFUSED, DRIVE_TOO_LARGE } from "../drive/client.ts";
import { EVERYONE, guardOf, projectFolder } from "../drive/layout.ts";
import { linkThrough } from "../drive/testing/fake-drive.ts";
import { makeTestApp } from "../test/helpers.ts";

let t: Awaited<ReturnType<typeof makeTestApp>>;
let cookie: string;
let kim: string;
let kimId: string;
const MiB = 1024 * 1024;

beforeAll(async () => {
  t = await makeTestApp();
  cookie = (await t.signUpUser({ handle: "or" })).cookie;
  const signedUp = await t.signUpUser({ handle: "kim", email: "kim@example.com" });
  kim = signedUp.cookie;
  kimId = signedUp.user.id;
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
  test("an upload lands in /shared/everyone on the drive and lists, opens and downloads", async () => {
    const res = await upload("report.txt", "q3 numbers\n");
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ path: "report.txt", size: 11 });
    expect((await t.drive.read(`${EVERYONE}/report.txt`))?.body.toString()).toBe("q3 numbers\n");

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
    expect((await t.drive.read(`${EVERYONE}/shared.txt`))?.body.toString()).toBe("two");
  });

  test("a name that is taken is refused unless the person says replace", async () => {
    await upload("dup.txt", "a");
    const clash = await upload("dup.txt", "b");
    expect(clash.statusCode).toBe(409);
    expect(clash.json().error.code).toBe("exists");
    expect((await t.drive.read(`${EVERYONE}/dup.txt`))?.body.toString()).toBe("a");
    expect((await upload("dup.txt", "b", "?replace=1")).statusCode).toBe(201);
    expect((await t.drive.read(`${EVERYONE}/dup.txt`))?.body.toString()).toBe("b");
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
    expect(t.drive.anchor(`${EVERYONE}/specs`)).toBe("on");
    expect((await upload("specs/a.txt", "a")).statusCode).toBe(201);
  });

  test("a new folder with a name the drive refuses answers with the name message", async () => {
    const res = await api("POST", "/folders", {
      type: "application/json",
      body: JSON.stringify({ path: ".cache" }),
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toMatchObject({ code: "name_refused", message: DRIVE_NAME_REFUSED });
    expect(await t.drive.stat(`${EVERYONE}/.cache`)).toBeUndefined();
  });

  test("a team upload over 72 MiB answers with the size message", async () => {
    const res = await upload("huge.bin", Buffer.alloc(73 * MiB, 1));
    expect(res.statusCode).toBe(413);
    expect(res.json().error).toMatchObject({ code: "too_large", message: DRIVE_TOO_LARGE });
    expect(await t.drive.stat(`${EVERYONE}/huge.bin`)).toBeUndefined();
  });

  test("a chunked team upload over 72 MiB is cut off by the server with the size message, whatever the drive takes", async () => {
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
        url: "/api/team-files/huge-chunked.bin",
        headers: { cookie, "content-type": "application/octet-stream" },
        payload: Readable.from(chunks()),
      });
      expect(res.statusCode).toBe(413);
      expect(res.json().error).toMatchObject({ code: "too_large", message: DRIVE_TOO_LARGE });
    } finally {
      write.mockRestore();
    }
  });

  test("a team file deleted is back after undo", async () => {
    await upload("undo-me.txt", "precious");
    await wait(10);
    const del = await api("DELETE", "/undo-me.txt");
    expect(del.statusCode).toBe(200);
    const gone = del.json<DeletedFile>().undo;
    if (!gone) throw new Error("a file's delete has an undo");
    expect(new Date(gone.undoUntil).getTime()).toBeGreaterThan(Date.now());
    expect(await t.drive.stat(`${EVERYONE}/undo-me.txt`)).toBeUndefined();
    expect((await api("GET", "/undo-me.txt")).statusCode).toBe(404);

    const undo = await api("POST", "/undo", {
      type: "application/json",
      body: JSON.stringify({ path: "undo-me.txt", at: gone.at }),
    });
    expect(undo.statusCode).toBe(204);
    expect((await t.drive.read(`${EVERYONE}/undo-me.txt`))?.body.toString()).toBe("precious");
  });

  test("a team folder deleted is back with everything in it after undo", async () => {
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
    const gone = (await api("DELETE", "/undo-dir")).json<DeletedFile>().undo;
    if (!gone) throw new Error("a folder's delete has an undo");
    expect(await t.drive.stat(`${EVERYONE}/undo-dir/a.txt`)).toBeUndefined();
    const undo = await api("POST", "/undo", {
      type: "application/json",
      body: JSON.stringify({ path: "undo-dir", at: gone.at }),
    });
    expect(undo.statusCode).toBe(204);
    expect((await t.drive.read(`${EVERYONE}/undo-dir/a.txt`))?.body.toString()).toBe("A");
    expect((await t.drive.read(`${EVERYONE}/undo-dir/sub/b.txt`))?.body.toString()).toBe("B");
  });

  test("a link's delete removes only the link and offers no undo", async () => {
    await upload("link-target.txt", "kept");
    await t.drive.link(`${EVERYONE}/a-link`, `${EVERYONE}/link-target.txt`);
    const del = await api("DELETE", "/a-link");
    expect(del.statusCode).toBe(200);
    expect(del.json<DeletedFile>()).toEqual({ undo: null });
    expect(await t.drive.stat(`${EVERYONE}/a-link`)).toBeUndefined();
    expect((await t.drive.read(`${EVERYONE}/link-target.txt`))?.body.toString()).toBe("kept");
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

  test("the folder is Team files, never anything outside /shared/everyone", async () => {
    for (const p of ["..%2Fagents", "a%2F..%2F..%2Fagents"]) {
      const res = await api("GET", `/${p}?as=list`);
      expect(res.statusCode).toBe(400);
    }
  });

  describe("a link out of Team files into an agent's folder", () => {
    const other = "/agents/someone-else";
    beforeAll(async () => {
      await t.drive.write(`${other}/transcript.md`, Buffer.from("private\n"));
      await t.drive.link(`${EVERYONE}/to-agent`, other);
      await t.drive.link(`${EVERYONE}/to-agent-file.md`, `${other}/transcript.md`);
      await t.drive.link(`${EVERYONE}/to-accounts`, "/accounts");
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
      const res = await api("GET", `/${tail}`);
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe("link_outside");
      expect(res.body).not.toContain("private");
    });

    test("a save through it is refused", async () => {
      for (const p of ["to-agent-file.md", "to-agent/transcript.md", "to-agent/new.md"]) {
        const res = await api(
          "PUT",
          `/${p}?ifMatch=${p.endsWith("new.md") ? "none" : sha256("private\n")}`,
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
      const res = await api("DELETE", "/to-agent/transcript.md");
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe("link_outside");
      await untouched();
      expect((await api("DELETE", "/to-agent")).statusCode).toBe(200);
      expect(await t.drive.stat(`${EVERYONE}/to-agent`)).toBeUndefined();
      await untouched();
    });

    test("a link to a server-only root is refused too", async () => {
      const res = await api("GET", "/to-accounts?as=list");
      expect(res.statusCode).toBe(403);
    });
  });

  test("a link into a project's folder is refused like any other link out", async () => {
    await t.drive.write(`${projectFolder("p1")}/plan.md`, Buffer.from("private\n"));
    await t.drive.link(`${EVERYONE}/to-project`, projectFolder("p1"));
    const res = await api("GET", "/to-project/plan.md");
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe("link_outside");
  });

  test("a link whose target goes through another link is checked all the way", async () => {
    const to = projectFolder("p2");
    await t.drive.write(`${to}/plan.md`, Buffer.from("private\n"));
    await linkThrough(t.drive, {
      via: `${EVERYONE}/via`,
      to,
      link: `${EVERYONE}/two-links.md`,
      below: "plan.md",
    });
    const save = `/two-links.md?ifMatch=${sha256("private\n")}`;
    for (const res of [
      await api("GET", "/two-links.md?as=list"),
      await api("GET", "/two-links.md"),
      await api("GET", "/two-links.md?as=raw"),
      await api("PUT", save, { type: "text/plain", body: "x" }),
      await upload("two-links.md", "x", "?replace=1"),
      await api("DELETE", "/two-links.md/x"),
    ]) {
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe("link_outside");
      expect(res.body).not.toContain("private");
    }
    const row = (await api("GET", "?as=list"))
      .json<FolderListing>()
      .entries.find((e) => e.name === "two-links.md");
    expect(row).toEqual({
      name: "two-links.md",
      kind: "file",
      isLink: true,
      linkTarget: `${EVERYONE}/via/plan.md`,
    });
    expect((await api("DELETE", "/two-links.md")).json<DeletedFile>()).toEqual({ undo: null });
    expect((await t.drive.read(`${to}/plan.md`))?.body.toString()).toBe("private\n");
  });

  test("a save, an upload, a new folder, a delete and its undo are made as the signed-in person", async () => {
    const as = (method: string, tail: string, type?: string, body?: string) =>
      api(method, tail, { cookie: kim, type, body });
    expect((await upload("by-kim.txt", "one", "", kim)).statusCode).toBe(201);
    expect(t.drive.changedBy(`${EVERYONE}/by-kim.txt`)).toBe(kimId);

    await upload("saved-by-kim.txt", "one");
    expect(t.drive.changedBy(`${EVERYONE}/saved-by-kim.txt`)).not.toBe(kimId);
    await as("PUT", `/saved-by-kim.txt?ifMatch=${sha256("one")}`, "text/plain", "two");
    expect(t.drive.changedBy(`${EVERYONE}/saved-by-kim.txt`)).toBe(kimId);

    await as("POST", "/folders", "application/json", JSON.stringify({ path: "kims" }));
    expect(t.drive.changedBy(`${EVERYONE}/kims`)).toBe(kimId);

    await upload("kim-deletes.txt", "x");
    await wait(10);
    const gone = (await as("DELETE", "/kim-deletes.txt")).json<DeletedFile>().undo;
    if (!gone) throw new Error("a file's delete has an undo");
    expect(t.drive.changedBy(`${EVERYONE}/kim-deletes.txt`)).toBe(kimId);
    await upload("or-deletes.txt", "x");
    await wait(10);
    const orGone = (await api("DELETE", "/or-deletes.txt")).json<DeletedFile>().undo;
    if (!orGone) throw new Error("a file's delete has an undo");
    const body = JSON.stringify({ path: "or-deletes.txt", at: orGone.at });
    expect((await as("POST", "/undo", "application/json", body)).statusCode).toBe(204);
    expect(t.drive.changedBy(`${EVERYONE}/or-deletes.txt`)).toBe(kimId);
  });

  describe("the folder Brownie keeps in Everyone (.brownie)", () => {
    const json = (path: string) => ({ type: "application/json", body: JSON.stringify({ path }) });

    test("isn't listed or counted", async () => {
      expect((await t.drive.stat(guardOf(EVERYONE)))?.kind).toBe("dir");
      const listing = (await api("GET", "?as=list")).json<FolderListing>();
      expect(listing.entries.map((e) => e.name)).not.toContain(".brownie");
      expect(listing.total).toBe((await t.drive.list(EVERYONE)).length - 1);
    });

    test.each(["?as=list", "?as=file", "?as=raw"])(
      "opening it, or anything in it, answers like a path that doesn't exist (%s)",
      async (as) => {
        const missing = await api("GET", `/nothing-here${as}`);
        expect(missing.statusCode).toBe(404);
        for (const p of [".brownie", ".brownie/x"]) {
          const res = await api("GET", `/${p}${as}`);
          expect(res.statusCode, p).toBe(404);
          expect(res.json(), p).toEqual(missing.json());
        }
      },
    );

    test("its name takes no save, upload or new folder", async () => {
      for (const p of [".brownie", ".brownie/x"]) {
        for (const res of [
          await api("PUT", `/${p}?ifMatch=none`, { type: "text/plain", body: "x" }),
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
      expect(await t.drive.list(guardOf(EVERYONE))).toEqual([]);
    });

    test("deeper down the name is an ordinary one", async () => {
      await api("POST", "/folders", json("deep"));
      expect((await api("POST", "/folders", json("deep/.brownie"))).statusCode).toBe(201);
      expect((await upload("deep/.brownie/mine.txt", "mine")).statusCode).toBe(201);
      const listing = (await api("GET", "/deep?as=list")).json<FolderListing>();
      expect(listing.entries.map((e) => e.name)).toEqual([".brownie"]);
      expect((await api("GET", "/deep/.brownie/mine.txt?as=raw")).body).toBe("mine");
    });

    test("an undo after a delete leaves it as it was, and unseen", async () => {
      const before = await t.drive.stat(guardOf(EVERYONE));
      await upload("beside-guard.txt", "kept");
      await wait(10);
      const gone = (await api("DELETE", "/beside-guard.txt")).json<DeletedFile>().undo;
      if (!gone) throw new Error("a file's delete has an undo");
      const undo = await api("POST", "/undo", {
        type: "application/json",
        body: JSON.stringify({ path: "beside-guard.txt", at: gone.at }),
      });
      expect(undo.statusCode).toBe(204);
      expect(await t.drive.stat(guardOf(EVERYONE))).toEqual(before);
      expect(t.drive.acl(guardOf(EVERYONE))).toEqual([]);
      const listing = (await api("GET", "?as=list")).json<FolderListing>();
      expect(listing.entries.map((e) => e.name)).not.toContain(".brownie");
    });
  });

  test("it needs a session", async () => {
    const res = await t.app.inject({ method: "GET", url: "/api/team-files?as=list" });
    expect(res.statusCode).toBe(401);
  });
});
