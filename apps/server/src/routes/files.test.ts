import { createHash } from "node:crypto";
import { schema } from "@brownie/db";
import { type FolderListing, MAX_TEXT_BYTES, type OpenFile } from "@brownie/shared";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { DRIVE_NAME_REFUSED } from "../drive/client.ts";
import { EVERYONE, projectFolder } from "../drive/layout.ts";
import { linkThrough } from "../drive/testing/fake-drive.ts";
import { makeTestApp } from "../test/helpers.ts";
import { UNKNOWN_REF } from "../test/principals.ts";
import { seedFolder } from "./files.fixtures.ts";

/** Every route of the agent file browser, as [method, url tail]. */
export const ROUTES = [
  ["GET", "list?path="],
  ["GET", "file?path="],
  ["GET", "raw?path="],
  ["PUT", "file?baseHash=none&path="],
] as const;

let t: Awaited<ReturnType<typeof makeTestApp>>;
let cookie: string;
let kimCookie: string;

beforeAll(async () => {
  t = await makeTestApp();
  await t.seedAgent({ handle: "ada" });
  await t.seedAgent({ handle: "bo" });
  await t.seedAgent({ handle: "ada2" });
  await seedFolder(t.drive, folder("ada"));
  await seedFolder(t.drive, folder("ada2"));
  cookie = (await t.signUpUser({ handle: "or" })).cookie;
  kimCookie = (await t.signUpUser({ handle: "kim", email: "kim@example.com" })).cookie;
});
afterAll(() => t.close());

const folder = (handle: string) => `/agents/${t.seededRef(handle)}`;
const url = (handle: string, tail: string) => `/api/agents/${t.seededRef(handle)}/files/${tail}`;
const call = (method: string, u: string, o: { cookie?: string } = { cookie }) =>
  t.app.inject({
    method: method as "GET",
    url: u,
    ...(o.cookie ? { headers: { cookie: o.cookie } } : {}),
    ...(method === "PUT"
      ? {
          payload: "x",
          headers: { "content-type": "text/plain", ...(o.cookie ? { cookie: o.cookie } : {}) },
        }
      : {}),
  });
const list = (p: string, handle = "ada") =>
  call("GET", url(handle, `list?path=${encodeURIComponent(p)}`));
const open = (p: string, handle = "ada", c = cookie) =>
  call("GET", url(handle, `file?path=${encodeURIComponent(p)}`), { cookie: c });
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

describe("GET /files/list", () => {
  test("the root lists folders first, then files, dotfiles included, with link kinds and targets", async () => {
    await t.drive.write(`${folder("ada")}/.hidden`, Buffer.from("h"));
    const res = await list("");
    expect(res.statusCode).toBe(200);
    const body = res.json<FolderListing>();
    const names = body.entries.map((e) => e.name);
    expect(names.slice(0, 4)).toEqual(["loop", "many", "notes", "shared"]);
    expect(names).toContain(".hidden");
    expect(body.entries.find((e) => e.name === "shared")).toMatchObject({
      isLink: true,
      kind: "folder",
      linkTarget: `${EVERYONE}/shared`,
    });
    expect(body.entries.find((e) => e.name === "gone")).toMatchObject({ kind: "broken" });
    const agents = body.entries.find((e) => e.name === "AGENTS.md");
    expect(agents?.size).toBe(8);
  });

  test("a link to a file lists the target's size", async () => {
    const link = (await list(""))
      .json<FolderListing>()
      .entries.find((e) => e.name === "todo-link.md");
    expect(link).toMatchObject({ isLink: true, kind: "file", size: 6 });
  });

  test("a folder over the cap returns 1,000 entries and the full total", async () => {
    const body = (await list("many")).json<FolderListing>();
    expect(body.entries.length).toBe(1000);
    expect(body.total).toBe(1005);
    expect(body.entries.at(-1)?.name).toBe("f0999");
  });

  test("a link to a folder elsewhere on the drive is followed", async () => {
    const body = (await list("shared")).json<FolderListing>();
    expect(body.entries.map((e) => e.name)).toEqual(["secret.txt"]);
    expect(body.linkTarget).toBe(`${EVERYONE}/shared`);
  });

  test("walking a link cycle ends in fs_error, never a hang", async () => {
    const res = await list(`${"loop/".repeat(50)}notes`);
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe("fs_error");
  });

  test("a file path is not a folder", async () => {
    const res = await list("AGENTS.md");
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe("not_a_folder");
  });

  test("a missing path is path_not_found", async () => {
    const res = await list("nothing-here");
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe("path_not_found");
  });

  test("a terminated agent's folder still lists", async () => {
    await t.db
      .update(schema.agents)
      .set({ kind: "ephemeral", terminatedAt: new Date() })
      .where(eq(schema.agents.id, sql`(select id from principals where handle = ${"ada2"})`));
    const res = await call("GET", url("ada2", "list?path="));
    expect(res.statusCode).toBe(200);
  });

  test("the home volume isn't browsable: the root is the drive folder and no route names the home", async () => {
    const root = (await list("")).json<FolderListing>();
    expect(root.entries.map((e) => e.name)).toContain("AGENTS.md");
    const res = await call("GET", `/api/agents/${t.seededRef("ada")}/home/list?path=`);
    expect(res.statusCode).toBe(404);
  });
});

describe("GET /files/file", () => {
  test("a text file opens with its content and hash", async () => {
    const res = await open("notes/todo.md");
    expect(res.statusCode).toBe(200);
    const body = res.json<OpenFile>();
    expect(body).toMatchObject({ path: "notes/todo.md", size: 6 });
    expect(body.readOnly).toBeUndefined();
    expect(body.view).toEqual({ kind: "text", content: "- one\n", hash: sha256("- one\n") });
  });

  test("a generated file opens read-only with the generated flag", async () => {
    const f = folder("ada");
    await t.drive.write(`${f}/.claude-config/settings.json`, Buffer.from("{}\n"));
    await t.drive.write(`${f}/.codex-home/config.toml`, Buffer.from("a = 1\n"));
    for (const p of [".claude-config/settings.json", ".codex-home/config.toml"]) {
      const res = await open(p);
      expect(res.statusCode).toBe(200);
      expect(res.json<OpenFile>()).toMatchObject({ readOnly: "generated", view: { kind: "text" } });
    }
    // The agent's own notes are not generated.
    expect((await open("AGENTS.md")).json<OpenFile>().readOnly).toBeUndefined();
  });

  test("a generated file is never saved", async () => {
    await t.drive.write(`${folder("ada")}/.claude-config/CLAUDE.md`, Buffer.from("x"));
    const res = await t.app.inject({
      method: "PUT",
      url: url(
        "ada",
        `file?path=${encodeURIComponent(".claude-config/CLAUDE.md")}&baseHash=${sha256("x")}`,
      ),
      headers: { cookie, "content-type": "text/plain" },
      payload: "y",
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe("generated_file");
    expect((await t.drive.read(`${folder("ada")}/.claude-config/CLAUDE.md`))?.body.toString()).toBe(
      "x",
    );
  });

  test("the ChatGPT auth.json link never opens, for the owner or anyone else", async () => {
    const f = folder("ada");
    const account = "/accounts/chatgpt/acme/auth.json";
    await t.drive.write(account, Buffer.from("FAKE-sign-in-do-not-leak"));
    await t.drive.link(`${f}/.codex-home/auth.json`, account);
    // A link the agent placed elsewhere in its folder, to the same account file, is refused too.
    await t.drive.link(`${f}/placed`, account);
    for (const c of [cookie, kimCookie]) {
      for (const p of [".codex-home/auth.json", "placed"]) {
        for (const tail of [`file?path=${p}`, `raw?path=${p}`, `raw?download=1&path=${p}`]) {
          const res = await call("GET", url("ada", tail), { cookie: c });
          expect(res.statusCode, tail).toBe(403);
          expect(res.json().error.code).toBe("credential_protected");
          expect(res.body).not.toContain("FAKE-sign-in");
        }
        const save = await t.app.inject({
          method: "PUT",
          url: url("ada", `file?baseHash=none&path=${p}`),
          headers: { cookie: c, "content-type": "text/plain" },
          payload: "x",
        });
        expect(save.statusCode).toBe(403);
      }
    }
    expect((await t.drive.read(account))?.body.toString()).toBe("FAKE-sign-in-do-not-leak");
    // The listing shows the link without leaking its content.
    const rows = await list(".codex-home");
    expect(rows.statusCode).toBe(200);
    expect(rows.body).not.toContain("FAKE-sign-in");
    expect(rows.json<FolderListing>().entries.map((e) => e.name)).toContain("auth.json");
  });

  test("exactly 1 MiB is text; one byte more is a too-large file", async () => {
    expect((await open("exact.txt")).json<OpenFile>().view.kind).toBe("text");
    expect((await open("big.txt")).json<OpenFile>().view).toEqual({ kind: "file", tooLarge: true });
  });

  test("an empty file is empty text", async () => {
    expect((await open("empty.txt")).json<OpenFile>().view).toMatchObject({
      kind: "text",
      content: "",
    });
  });

  test("an image opens as an image", async () => {
    expect((await open("pic.png")).json<OpenFile>().view).toMatchObject({
      kind: "image",
      width: 2,
      height: 3,
    });
  });

  test.each(["bin.dat", "page.html"])("%s is download-only", async (name) => {
    expect((await open(name)).json<OpenFile>().view).toEqual({ kind: "file", tooLarge: false });
  });

  test("a folder answers folder", async () => {
    expect((await open("notes")).json<OpenFile>().view).toEqual({ kind: "folder" });
  });

  test("a file through a link carries the link target", async () => {
    const body = (await open("todo-link.md")).json<OpenFile>();
    expect(body).toMatchObject({
      path: "todo-link.md",
      linkTarget: `${folder("ada")}/notes/todo.md`,
    });
    expect(body.view).toMatchObject({ kind: "text", content: "- one\n" });
  });
});

describe("GET /files/raw", () => {
  const raw = (p: string, extra = "") =>
    call("GET", url("ada", `raw?path=${encodeURIComponent(p)}${extra}`));
  const onDrive = async (name: string) =>
    (await t.drive.read(`${folder("ada")}/${name}`))?.body ?? Buffer.alloc(0);

  test("an image is served inline with its sniffed type", async () => {
    const res = await raw("pic.png");
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("image/png");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(String(res.headers["content-disposition"])).toMatch(/^inline/);
    expect(res.rawPayload.equals(await onDrive("pic.png"))).toBe(true);
  });

  test.each(["AGENTS.md", "page.html", "bin.dat", "big.txt"])(
    "%s downloads as an octet-stream attachment",
    async (name) => {
      const res = await raw(name);
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toBe("application/octet-stream");
      expect(String(res.headers["content-disposition"])).toMatch(/^attachment/);
      expect(res.rawPayload.equals(await onDrive(name))).toBe(true);
    },
  );

  test("download=1 makes an image an attachment", async () => {
    const res = await raw("pic.png", "&download=1");
    expect(res.headers["content-type"]).toBe("application/octet-stream");
  });

  test("a non-ASCII name keeps its original in filename*", async () => {
    await t.drive.write(`${folder("ada")}/ü.txt`, Buffer.from("u\n"));
    const res = await raw("ü.txt");
    expect(String(res.headers["content-disposition"])).toContain("filename*=UTF-8''%C3%BC.txt");
  });

  test("a folder is not a file", async () => {
    const res = await raw("notes");
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe("not_a_file");
  });
});

describe("PUT /files/file", () => {
  const save = (p: string, body: string | Buffer, baseHash: string) =>
    t.app.inject({
      method: "PUT",
      url: url("ada", `file?path=${encodeURIComponent(p)}&baseHash=${baseHash}`),
      headers: { cookie, "content-type": "text/plain" },
      payload: body,
    });
  const onDrive = async (name: string) =>
    (await t.drive.read(`${folder("ada")}/${name}`))?.body.toString("utf8");

  test("a save with the opened hash writes the bytes exactly", async () => {
    const res = await save("notes/crlf.txt", "x\r\ny", sha256("a\r\nb"));
    expect(res.statusCode).toBe(200);
    expect(await onDrive("notes/crlf.txt")).toBe("x\r\ny");
    expect(res.json()).toMatchObject({ hash: sha256("x\r\ny"), size: 4 });
  });

  test("a stale hash is changed_on_disk with the current hash, and the file is untouched", async () => {
    const res = await save("notes/todo.md", "new", sha256("stale"));
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({
      code: "changed_on_disk",
      currentHash: sha256("- one\n"),
    });
    expect(await onDrive("notes/todo.md")).toBe("- one\n");
  });

  test("baseHash=none creates a file; saving it again with none is changed_on_disk", async () => {
    expect((await save("notes/new.md", "n", "none")).statusCode).toBe(200);
    const again = await save("notes/new.md", "m", "none");
    expect(again.statusCode).toBe(409);
    expect(again.json().error.currentHash).toBe(sha256("n"));
  });

  test("saving through a link keeps the link and changes its target", async () => {
    expect((await save("todo-link.md", "via link", sha256("- one\n"))).statusCode).toBe(200);
    expect(await onDrive("notes/todo.md")).toBe("via link");
    expect((await t.drive.stat(`${folder("ada")}/todo-link.md`))?.kind).toBe("link");
  });

  test("saving through a link whose target is gone is refused and the link stays", async () => {
    const res = await save("gone", "x", "none");
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe("fs_error");
    expect((await t.drive.stat(`${folder("ada")}/gone`))?.kind).toBe("link");
  });

  test("a folder is not a regular file", async () => {
    const res = await save("notes", "x", "none");
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe("not_a_regular_file");
  });

  test("a missing parent folder is fs_error, and nothing is created", async () => {
    const res = await save("nope/a.txt", "x", "none");
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe("fs_error");
    expect(await t.drive.stat(`${folder("ada")}/nope`)).toBeUndefined();
  });

  test("a save with no text/plain body is a 415 from our code", async () => {
    const res = await t.app.inject({
      method: "PUT",
      url: url("ada", "file?path=a.txt&baseHash=none"),
      headers: { cookie, "content-type": "application/json" },
      payload: "{}",
    });
    expect(res.statusCode).toBe(415);
  });

  test("a body over 1 MiB is 413", async () => {
    const res = await save("a.txt", "a".repeat(MAX_TEXT_BYTES + 1), "none");
    expect(res.statusCode).toBe(413);
  });

  test("the hash of a >64 KiB file from GET /file equals the 409's currentHash", async () => {
    const big = "b".repeat(200_000);
    await t.drive.write(`${folder("ada")}/b.txt`, Buffer.from(big));
    const opened = (await open("b.txt")).json<OpenFile>();
    const res = await save("b.txt", "y", sha256("stale"));
    expect(res.json().error.currentHash).toBe((opened.view as { hash: string }).hash);
  });

  test("two saves with the same base hash: one wins, one is changed_on_disk", async () => {
    const base = sha256("a\r\nb");
    await t.drive.write(`${folder("ada")}/race.txt`, Buffer.from("a\r\nb"));
    const [a, b] = await Promise.all([save("race.txt", "1", base), save("race.txt", "2", base)]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
  });
});

describe("links that leave the agent's folder", () => {
  const save = (p: string, body: string, baseHash: string) =>
    t.app.inject({
      method: "PUT",
      url: url("ada", `file?path=${encodeURIComponent(p)}&baseHash=${baseHash}`),
      headers: { cookie, "content-type": "text/plain" },
      payload: body,
    });
  const read = (p: string) =>
    Promise.all([list(p), open(p), call("GET", url("ada", `raw?path=${encodeURIComponent(p)}`))]);

  beforeAll(async () => {
    const f = folder("ada");
    await t.drive.write("/library/src1/skill-a/SKILL.md", Buffer.from("library skill\n"));
    await t.drive.link(`${f}/other-agent`, folder("ada2"));
    await t.drive.link(`${f}/other-notes.md`, `${folder("ada2")}/notes/todo.md`);
    await t.drive.link(`${f}/library-skill`, "/library/src1/skill-a");
    await t.drive.write(`${projectFolder("p1")}/plan.md`, Buffer.from("library skill\n"));
    await t.drive.link(`${f}/project-plan.md`, `${projectFolder("p1")}/plan.md`);
    // A link into Everyone, and a link there that leads on into another agent's folder.
    await t.drive.link(`${f}/team-notes.md`, `${EVERYONE}/shared/secret.txt`);
    await t.drive.link(`${EVERYONE}/shared/to-ada2`, folder("ada2"));
  });

  test.each([
    ["a project's folder", "project-plan.md"],
    ["another agent's folder", "other-agent"],
    ["a file in another agent's folder", "other-notes.md"],
    ["through it", "other-agent/notes/todo.md"],
    ["a server-only root", "library-skill"],
    ["a server-only root's file", "library-skill/SKILL.md"],
    ["an Everyone link onward", "shared/to-ada2/notes/todo.md"],
  ])("a link to %s is refused for every read, and nothing of it is sent", async (_, p) => {
    for (const [i, res] of (await read(p)).entries()) {
      expect(res.statusCode, ["list", "file", "raw"][i]).toBe(403);
      expect(res.json().error.code).toBe("link_outside");
      expect(res.body).not.toMatch(/- one|library skill/);
    }
  });

  test("a save or an overwrite through a link that leaves the folder is refused, and the target is untouched", async () => {
    for (const p of ["other-notes.md", "other-agent/notes/todo.md", "team-notes.md"]) {
      const res = await save(
        p,
        "overwritten",
        sha256(p === "team-notes.md" ? "secret\n" : "- one\n"),
      );
      expect(res.statusCode, p).toBe(403);
      expect(res.json().error.code).toBe("link_outside");
    }
    const created = await save("other-agent/new.md", "x", "none");
    expect(created.statusCode).toBe(403);
    expect((await t.drive.read(`${folder("ada2")}/notes/todo.md`))?.body.toString()).toBe(
      "- one\n",
    );
    expect(await t.drive.stat(`${folder("ada2")}/new.md`)).toBeUndefined();
    expect((await t.drive.read(`${EVERYONE}/shared/secret.txt`))?.body.toString()).toBe("secret\n");
  });

  test("a link whose target goes through another link is checked all the way", async () => {
    const f = folder("ada");
    const to = projectFolder("p1");
    await linkThrough(t.drive, {
      via: `${f}/via`,
      to,
      link: `${f}/two-links.md`,
      below: "plan.md",
    });
    const saved = await save("two-links.md", "x", sha256("library skill\n"));
    for (const res of [...(await read("two-links.md")), saved]) {
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe("link_outside");
      expect(res.body).not.toContain("library skill");
    }
    const rows = (await list("")).json<FolderListing>().entries;
    expect(rows.find((e) => e.name === "two-links.md")).toEqual({
      name: "two-links.md",
      kind: "file",
      isLink: true,
      linkTarget: `${f}/via/plan.md`,
    });
    expect((await t.drive.read(`${to}/plan.md`))?.body.toString()).toBe("library skill\n");
  });

  test("a link into Everyone opens to read", async () => {
    const res = await open("team-notes.md");
    expect(res.statusCode).toBe(200);
    expect(res.json<OpenFile>().view).toMatchObject({ kind: "text", content: "secret\n" });
  });

  const FILE_IN_EVERYONE = { readOnly: "link", everyonePath: "shared/secret.txt" };

  test("a file through a link into Everyone is read-only, with its path there", async () => {
    expect((await open("team-notes.md")).json()).toMatchObject({
      ...FILE_IN_EVERYONE,
      linkTarget: `${EVERYONE}/shared/secret.txt`,
    });
  });

  test("a folder through a link into Everyone is read-only, listed and opened", async () => {
    const at = { readOnly: "link", everyonePath: "shared" };
    expect((await list("shared")).json()).toMatchObject(at);
    expect((await open("shared")).json()).toMatchObject(at);
  });

  test("what is below a linked folder is read-only too", async () => {
    expect((await open("shared/secret.txt")).json()).toMatchObject(FILE_IN_EVERYONE);
  });

  test("a link to Everyone itself has the empty path there", async () => {
    await t.drive.link(`${folder("ada")}/team`, EVERYONE);
    try {
      const at = { readOnly: "link", everyonePath: "" };
      expect((await list("team")).json()).toMatchObject(at);
    } finally {
      await t.drive.remove(`${folder("ada")}/team`);
    }
  });

  test("what a link reaches inside the agent's folder stays editable", async () => {
    for (const res of [await open("todo-link.md"), await list("notes"), await list("")]) {
      expect(res.statusCode).toBe(200);
      expect(res.json()).not.toHaveProperty("readOnly");
      expect(res.json()).not.toHaveProperty("everyonePath");
    }
  });

  test("a link into a project shows nothing of its target, also in the listing", async () => {
    for (const res of await read("project-plan.md")) expect(res.body).not.toContain("p1");
    const rows = (await list("")).json<FolderListing>().entries;
    expect(rows.find((e) => e.name === "project-plan.md")).toEqual({
      name: "project-plan.md",
      kind: "file",
      isLink: true,
    });
  });

  test("a link that leaves the folder lists as a file with nothing of its target", async () => {
    const rows = (await list("")).json<FolderListing>().entries;
    for (const name of ["other-agent", "other-notes.md", "library-skill"])
      expect(rows.find((e) => e.name === name)).toEqual({
        name,
        kind: "file",
        isLink: true,
        linkTarget: expect.any(String),
      });
  });

  test("a link to a generated file is generated: shown read-only, never saved", async () => {
    const f = folder("ada");
    await t.drive.write(`${f}/.claude-config/CLAUDE.md`, Buffer.from("x"));
    await t.drive.link(`${f}/cfg`, `${f}/.claude-config`);
    expect((await open("cfg/CLAUDE.md")).json<OpenFile>().readOnly).toBe("generated");
    const res = await save("cfg/CLAUDE.md", "mine", sha256("x"));
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe("generated_file");
    expect((await t.drive.read(`${f}/.claude-config/CLAUDE.md`))?.body.toString()).toBe("x");
  });
});

describe("the route boundary", () => {
  test.each(ROUTES)("%s %s needs a session", async (method, tail) => {
    expect((await call(method, url("ada", tail), { cookie: "" })).statusCode).toBe(401);
  });

  test.each(ROUTES)("%s %s refuses a .. path", async (method, tail) => {
    const res = await call(method, url("ada", `${tail}${encodeURIComponent("../x")}`));
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("invalid_path");
  });

  test.each(ROUTES)("%s %s for an unknown agent is agent_not_found", async (method, tail) => {
    const res = await call(method, `/api/agents/${UNKNOWN_REF}/files/${tail}`);
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe("agent_not_found");
  });

  test.each(ROUTES)("%s %s for a missing folder is workspace_deleted", async (method, tail) => {
    const res = await call(method, url("bo", tail));
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe("workspace_deleted");
  });

  test("a name the drive refuses reaches the person as its message", async () => {
    const res = await t.app.inject({
      method: "PUT",
      url: url("ada", "file?path=.cache&baseHash=none"),
      headers: { cookie, "content-type": "text/plain" },
      payload: "x",
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.message).toBe(DRIVE_NAME_REFUSED);
  });
});
