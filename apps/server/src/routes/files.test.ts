import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { schema } from "@brownie/db";
import { type FolderListing, MAX_TEXT_BYTES, type OpenFile } from "@brownie/shared";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { Effective } from "../agents/config-resolver.ts";
import { deliverCodexKey } from "../harnesses/codex/credential.ts";
import { prepareCodexWorkspace } from "../harnesses/codex/workspace.ts";
import { makeTestApp } from "../test/helpers.ts";
import { UNKNOWN_REF } from "../test/principals.ts";
import { SafeFs } from "../workspace/safe-fs.ts";
import { seedWorkspace } from "./files.fixtures.ts";

/** Every route of the file browser, as [method, url tail]; each task appends its rows. */
export const ROUTES = [
  ["GET", "list?path="],
  ["GET", "file?path="],
  ["GET", "raw?path="],
  ["PUT", "file?baseHash=none&path="],
] as const;

let t: Awaited<ReturnType<typeof makeTestApp>>;
let cookie: string;

beforeAll(async () => {
  t = await makeTestApp();
  await t.seedAgent({ handle: "ada" });
  await t.seedAgent({ handle: "bo" });
  await t.seedAgent({ handle: "ada2" });
  seedWorkspace(t.seededWorkdir("ada"));
  seedWorkspace(t.seededWorkdir("ada2"));
  cookie = (await t.signUpUser({ handle: "or" })).cookie;
});
afterAll(() => t.close());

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
const list = (p: string) => call("GET", url("ada", `list?path=${encodeURIComponent(p)}`));
const open = (p: string, handle = "ada") =>
  call("GET", url(handle, `file?path=${encodeURIComponent(p)}`));
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

describe("GET /files/list", () => {
  test("the root lists folders first, then files, dotfiles included, with link kinds and targets", async () => {
    const res = await list("");
    expect(res.statusCode).toBe(200);
    const body = res.json<FolderListing>();
    const names = body.entries.map((e) => e.name);
    expect(names.slice(0, 5)).toEqual([".claude-config", "loop", "many", "notes", "outside"]);
    expect(names[5]).toBe("AGENTS.md");
    const outside = body.entries.find((e) => e.name === "outside");
    expect(outside).toMatchObject({
      isLink: true,
      kind: "folder",
      linkTarget: readlinkSync(path.join(t.seededWorkdir("ada"), "outside")),
    });
    expect(body.entries.find((e) => e.name === "gone")).toMatchObject({
      kind: "broken",
      linkTarget: "./nope",
    });
    const agents = body.entries.find((e) => e.name === "AGENTS.md");
    expect(agents?.size).toBe(8);
    expect(new Date(agents?.modifiedAt ?? "").toISOString()).toBe(agents?.modifiedAt);
  });

  test("one entry that can't be lstat'd doesn't fail the listing", async () => {
    const folder = path.join(t.seededWorkdir("ada"), "odd");
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, "ok.txt"), "ok");
    writeFileSync(Buffer.concat([Buffer.from(`${folder}/bad-`), Buffer.from([0xff, 0xfe])]), "x");
    const res = await list("odd");
    expect(res.statusCode).toBe(200);
    const names = res.json<FolderListing>().entries.map((e) => e.name);
    expect(names).toContain("ok.txt");
    expect(names.length).toBe(2);
  });

  test("a link to a file lists the target's size and mtime", async () => {
    const dir = path.join(t.seededWorkdir("ada"), "sized");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "target.txt"), "x".repeat(123));
    symlinkSync("target.txt", path.join(dir, "link.txt"));
    const body = (await list("sized")).json<FolderListing>();
    const link = body.entries.find((e) => e.name === "link.txt");
    expect(link).toMatchObject({ isLink: true, kind: "file", size: 123 });
    expect(link?.modifiedAt).toBe(statSync(path.join(dir, "target.txt")).mtime.toISOString());
  });

  test("a folder over the cap returns 1,000 entries and the full total", async () => {
    const body = (await list("many")).json<FolderListing>();
    expect(body.entries.length).toBe(1000);
    expect(body.total).toBe(1005);
    expect(body.entries.at(-1)?.name).toBe("f0999");
  });

  test("a link outside the workspace is followed", async () => {
    const body = (await list("outside")).json<FolderListing>();
    expect(body.entries.map((e) => e.name)).toEqual(["secret.txt"]);
    expect(body.linkTarget).toBeDefined();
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

  test("a terminated agent's workspace still lists", async () => {
    await t.db
      .update(schema.agents)
      .set({ kind: "ephemeral", terminatedAt: new Date() })
      .where(eq(schema.agents.id, sql`(select id from principals where handle = ${"ada2"})`));
    const res = await call("GET", url("ada2", "list?path="));
    expect(res.statusCode).toBe(200);
  });
});

describe("GET /files/file", () => {
  test("a text file opens with its content and hash", async () => {
    const res = await open("AGENTS.md");
    expect(res.statusCode).toBe(200);
    const body = res.json<OpenFile>();
    expect(body).toMatchObject({ path: "AGENTS.md", size: 8 });
    expect(body.view).toEqual({
      kind: "text",
      content: "# Agent\n",
      hash: sha256("# Agent\n"),
    });
  });

  test("exactly 1 MiB is text; one byte more is a too-large file", async () => {
    const exact = (await open("exact.txt")).json<OpenFile>();
    expect(exact.view).toMatchObject({ kind: "text" });
    expect(exact.view.kind === "text" && exact.view.content.length).toBe(MAX_TEXT_BYTES);
    const big = (await open("big.txt")).json<OpenFile>();
    expect(big.view).toEqual({ kind: "file", tooLarge: true });
  });

  test("an empty file is empty text", async () => {
    const body = (await open("empty.txt")).json<OpenFile>();
    expect(body.view).toEqual({ kind: "text", content: "", hash: sha256("") });
  });

  test("an image within the upload limits opens as an image", async () => {
    const body = (await open("pic.png")).json<OpenFile>();
    expect(body.view).toEqual({ kind: "image", mime: "image/png", width: 2, height: 3 });
  });

  test.each(["bin.dat", "page.html"])("%s is download-only", async (name) => {
    const body = (await open(name)).json<OpenFile>();
    expect(body.view).toEqual({ kind: "file", tooLarge: false });
  });

  test("a folder answers folder", async () => {
    const body = (await open("notes")).json<OpenFile>();
    expect(body.view).toEqual({ kind: "folder" });
  });

  test("a FIFO is download-only and opening it doesn't hang", async () => {
    const fifo = path.join(t.seededWorkdir("ada"), "pipe");
    rmSync(fifo, { force: true });
    execFileSync("mkfifo", [fifo]);
    const body = (await open("pipe")).json<OpenFile>();
    expect(body.view).toEqual({ kind: "file", tooLarge: false });
  });

  test("a file through a link carries the link target", async () => {
    symlinkSync("todo.md", path.join(t.seededWorkdir("ada"), "notes", "link.md"));
    const body = (await open("notes/link.md")).json<OpenFile>();
    expect(body).toMatchObject({ path: "notes/link.md", linkTarget: "todo.md" });
    expect(body.view).toEqual({ kind: "text", content: "- one\n", hash: sha256("- one\n") });
  });
});

describe("GET /files/raw", () => {
  const raw = (p: string, extra = "") =>
    call("GET", url("ada", `raw?path=${encodeURIComponent(p)}${extra}`));
  const onDisk = (name: string) => readFileSync(path.join(t.seededWorkdir("ada"), name));
  const makeFifo = (name: string) => {
    const fifo = path.join(t.seededWorkdir("ada"), name);
    rmSync(fifo, { force: true });
    execFileSync("mkfifo", [fifo]);
  };

  test("an image is served inline with its sniffed type", async () => {
    const res = await raw("pic.png");
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("image/png");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["content-security-policy"]).toBe(
      "default-src 'none'; sandbox; frame-ancestors 'none'",
    );
    expect(res.headers["cache-control"]).toBe("private, no-store");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
    expect(String(res.headers["content-disposition"])).toMatch(/^inline/);
    expect(res.headers["content-length"]).toBe(String(onDisk("pic.png").length));
    expect(res.rawPayload.equals(onDisk("pic.png"))).toBe(true);
  });

  test.each(["AGENTS.md", "page.html", "bin.dat", "big.txt"])(
    "%s downloads as an octet-stream attachment",
    async (name) => {
      const res = await raw(name);
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toBe("application/octet-stream");
      expect(String(res.headers["content-disposition"])).toMatch(/^attachment/);
      expect(res.rawPayload.equals(onDisk(name))).toBe(true);
    },
  );

  test("download=1 makes an image an attachment", async () => {
    const res = await raw("pic.png", "&download=1");
    expect(res.headers["content-type"]).toBe("application/octet-stream");
    expect(String(res.headers["content-disposition"])).toMatch(/^attachment/);
    expect(res.rawPayload.equals(onDisk("pic.png"))).toBe(true);
  });

  test("a non-ASCII name keeps its original in filename*", async () => {
    writeFileSync(path.join(t.seededWorkdir("ada"), "ü.txt"), "u\n");
    const res = await raw("ü.txt");
    expect(res.statusCode).toBe(200);
    expect(String(res.headers["content-disposition"])).toContain("filename*=UTF-8''%C3%BC.txt");
    expect(String(res.headers["content-disposition"])).toContain('filename="_.txt"');
  });

  test("a FIFO is refused, not streamed", async () => {
    makeFifo("raw-pipe");
    const res = await raw("raw-pipe");
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe("not_a_regular_file");
  });

  test("a folder is not a file", async () => {
    const res = await raw("notes");
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe("not_a_file");
  });
});

describe("PUT /files/file", () => {
  const dir = () => t.seededWorkdir("ada");
  const save = (p: string, body: string | Buffer, baseHash: string) =>
    t.app.inject({
      method: "PUT",
      url: url("ada", `file?path=${encodeURIComponent(p)}&baseHash=${baseHash}`),
      headers: { cookie, "content-type": "text/plain" },
      payload: body,
    });
  const onDisk = (name: string) => readFileSync(path.join(dir(), name), "utf8");

  test("a save with the opened hash writes the bytes exactly", async () => {
    const res = await save("notes/crlf.txt", "x\r\ny", sha256("a\r\nb"));
    expect(res.statusCode).toBe(200);
    expect(onDisk("notes/crlf.txt")).toBe("x\r\ny");
    expect(res.json()).toMatchObject({ hash: sha256("x\r\ny"), size: 4 });
  });

  test("a stale hash is changed_on_disk with the current hash, and the file is untouched", async () => {
    const res = await save("notes/todo.md", "new", sha256("stale"));
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({
      code: "changed_on_disk",
      currentHash: sha256("- one\n"),
    });
    expect(onDisk("notes/todo.md")).toBe("- one\n");
  });

  test("after a delete, the opened hash gets currentHash null, and baseHash=none recreates the file", async () => {
    writeFileSync(path.join(dir(), "gone-soon.md"), "v1");
    rmSync(path.join(dir(), "gone-soon.md"));
    const stale = await save("gone-soon.md", "v2", sha256("v1"));
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.currentHash).toBeNull();
    const ok = await save("gone-soon.md", "v2", "none");
    expect(ok.statusCode).toBe(200);
    expect(onDisk("gone-soon.md")).toBe("v2");
  });

  test("saving through a link keeps the link and changes its target", async () => {
    const link = path.join(dir(), "notes", "link.md");
    rmSync(link, { force: true });
    symlinkSync("todo.md", link);
    const res = await save("notes/link.md", "via link\n", sha256(onDisk("notes/todo.md")));
    expect(res.statusCode).toBe(200);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(onDisk("notes/todo.md")).toBe("via link\n");
  });

  test("saving through a link whose target is gone is refused and the link stays", async () => {
    const res = await save("gone", "x", "none");
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe("fs_error");
    expect(res.json().error.message).toBe("The link's target is missing");
    expect(readlinkSync(path.join(dir(), "gone"))).toBe("./nope");
    expect(existsSync(path.join(dir(), "nope"))).toBe(false);
  });

  test("a link to a folder is not a regular file", async () => {
    const link = path.join(dir(), "notes", "dirlink");
    rmSync(link, { force: true });
    symlinkSync(".", link);
    const res = await save("notes/dirlink", "x", "none");
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe("not_a_regular_file");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
  });

  test.each([
    ["a JSON body", { "content-type": "application/json" }, '{"a":1}', 415],
    // Fastify's own JSON parser refuses an empty body with a 400 before our handler runs.
    ["application/json with no body", { "content-type": "application/json" }, undefined, 400],
    ["no content-type and no body", {}, undefined, 415],
  ])(
    "a save with %s is refused and the file is untouched",
    async (_n, headers, payload, status) => {
      const before = readFileSync(path.join(dir(), "notes", "todo.md"));
      const res = await t.app.inject({
        method: "PUT",
        url: url(
          "ada",
          `file?path=${encodeURIComponent("notes/todo.md")}&baseHash=${sha256(onDisk("notes/todo.md"))}`,
        ),
        headers: { cookie, ...headers },
        ...(payload === undefined ? {} : { payload }),
      });
      expect(res.statusCode).toBe(status);
      expect(readFileSync(path.join(dir(), "notes", "todo.md")).equals(before)).toBe(true);
    },
  );

  test("a save with no text/plain body is a 415 from our code", async () => {
    const res = await t.app.inject({
      method: "PUT",
      url: url(
        "ada",
        `file?path=${encodeURIComponent("notes/todo.md")}&baseHash=${sha256(onDisk("notes/todo.md"))}`,
      ),
      headers: { cookie, "content-type": "application/json" },
      payload: '{"a":1}',
    });
    expect(res.statusCode).toBe(415);
    expect(res.json().error.code).toBe("unsupported_media_type");
  });

  test("the file's mode survives a save", async () => {
    writeFileSync(path.join(dir(), "mode.txt"), "m");
    chmodSync(path.join(dir(), "mode.txt"), 0o640);
    const res = await save("mode.txt", "m2", sha256("m"));
    expect(res.statusCode).toBe(200);
    expect(statSync(path.join(dir(), "mode.txt")).mode & 0o777).toBe(0o640);
  });

  test("a 1 MiB body of newlines saves", async () => {
    const res = await save("nl.txt", "\n".repeat(MAX_TEXT_BYTES), "none");
    expect(res.statusCode).toBe(200);
    expect(statSync(path.join(dir(), "nl.txt")).size).toBe(MAX_TEXT_BYTES);
  });

  test("a body over 1 MiB is 413", async () => {
    const res = await save("nl2.txt", "\n".repeat(MAX_TEXT_BYTES + 1), "none");
    expect(res.statusCode).toBe(413);
    expect(existsSync(path.join(dir(), "nl2.txt"))).toBe(false);
  });

  test("the hash of a >64 KiB file from GET /file equals the 409's currentHash", async () => {
    writeFileSync(path.join(dir(), "bigish.txt"), "abc\n".repeat(30000));
    const opened = (await open("bigish.txt")).json<OpenFile>();
    const hash = opened.view.kind === "text" ? opened.view.hash : "";
    const res = await save("bigish.txt", "new", sha256("stale"));
    expect(res.statusCode).toBe(409);
    expect(res.json().error.currentHash).toBe(hash);
  });

  test("a missing parent folder is fs_error", async () => {
    const res = await save("nope/new.md", "x", "none");
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe("fs_error");
    expect(existsSync(path.join(dir(), "nope"))).toBe(false);
  });

  test("a folder is not a regular file", async () => {
    const res = await save("notes", "x", "none");
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe("not_a_regular_file");
  });

  test.skipIf(process.getuid?.() === 0)("a read-only file's save shows the OS reason", async () => {
    const folder = path.join(dir(), "ro");
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, "f.txt"), "r");
    chmodSync(path.join(folder, "f.txt"), 0o444);
    chmodSync(folder, 0o555);
    try {
      const res = await save("ro/f.txt", "w", sha256("r"));
      expect(res.statusCode).toBe(422);
      expect(res.json().error).toMatchObject({ code: "fs_error", message: "Permission denied" });
    } finally {
      chmodSync(folder, 0o755);
    }
  });

  test("two saves with the same base hash: one wins, one is changed_on_disk", async () => {
    writeFileSync(path.join(dir(), "race.txt"), "r0");
    const [a, b] = await Promise.all([
      save("race.txt", "A", sha256("r0")),
      save("race.txt", "B", sha256("r0")),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
    expect(onDisk("race.txt")).toBe(a.statusCode === 200 ? "A" : "B");
  });

  test("a save through a link outside the workspace writes there", async () => {
    const res = await save("outside/secret.txt", "changed\n", sha256("secret\n"));
    expect(res.statusCode).toBe(200);
    expect(onDisk("outside/secret.txt")).toBe("changed\n");
  });
});

describe("the route boundary", () => {
  test.each(ROUTES)("%s %s needs a session", async (method, tail) => {
    expect((await call(method, url("ada", tail), {})).statusCode).toBe(401);
  });

  test("an unauthenticated oversized PUT is 401, not 413", async () => {
    const res = await t.app.inject({
      method: "PUT",
      url: url("ada", "file?baseHash=none&path=x.txt"),
      headers: { "content-type": "text/plain" },
      payload: "\n".repeat(MAX_TEXT_BYTES + 1),
    });
    expect(res.statusCode).toBe(401);
  });

  test.each(ROUTES)("%s %s refuses a .. path", async (method, tail) => {
    const res = await call(method, url("ada", `${tail.replace(/path=$/, "")}path=a/../b`));
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("invalid_path");
  });

  test.each(ROUTES)("%s %s for an unknown agent is agent_not_found", async (method, tail) => {
    const res = await call(method, `/api/agents/${UNKNOWN_REF}/files/${tail}`);
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe("agent_not_found");
  });

  test.each(ROUTES)("%s %s for a missing workspace is workspace_deleted", async (method, tail) => {
    rmSync(t.seededWorkdir("bo"), { recursive: true, force: true });
    const res = await call(method, url("bo", tail));
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe("workspace_deleted");
  });
});

describe("credentials under Brownie's state folder", () => {
  const FAKE = "sk-test-FAKE-credential-do-not-leak";
  const plant = () => {
    const ref = t.seededRef("ada");
    // A local Codex agent's key: its file in the workspace's keys/ under state/ (B1).
    const real = path.join(t.brownieHome, "state", "workspaces", ref, "keys", `${ref}.json`);
    mkdirSync(path.dirname(real), { recursive: true });
    writeFileSync(real, JSON.stringify({ OPENAI_API_KEY: FAKE }));
    const home = path.join(t.seededWorkdir("ada"), ".codex-home");
    mkdirSync(home, { recursive: true });
    rmSync(path.join(home, "auth.json"), { force: true });
    symlinkSync(real, path.join(home, "auth.json"));
    rmSync(path.join(home, "state-dir"), { force: true });
    symlinkSync(path.dirname(real), path.join(home, "state-dir"));
    return real;
  };
  const refused = (res: { statusCode: number; body: string }) => {
    expect(res.statusCode).toBe(403);
    expect(res.body).not.toContain(FAKE);
    expect(res.body).toContain("This file holds a credential and is never shown.");
  };

  test("open, raw and save refuse a link into state, and the file is untouched", async () => {
    const real = plant();
    for (const p of [".codex-home/auth.json", `.codex-home/state-dir/${t.seededRef("ada")}.json`]) {
      refused(await open(p));
      refused(await call("GET", url("ada", `raw?path=${encodeURIComponent(p)}`)));
      refused(await call("GET", url("ada", `raw?download=1&path=${encodeURIComponent(p)}`)));
      refused(await call("PUT", url("ada", `file?baseHash=none&path=${encodeURIComponent(p)}`)));
    }
    expect(readFileSync(real, "utf8")).toContain(FAKE);
  });

  test("list shows the link without leaking its content", async () => {
    plant();
    const res = await list(".codex-home");
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(FAKE);
    expect(res.json<FolderListing>().entries.map((e) => e.name)).toContain("auth.json");
  });

  test("a link inside the workspace still opens", async () => {
    plant();
    const inlink = path.join(t.seededWorkdir("ada"), "notes", "inlink.md");
    rmSync(inlink, { force: true });
    symlinkSync("todo.md", inlink);
    const res = await open("notes/inlink.md");
    expect(res.statusCode).toBe(200);
    expect(res.json<OpenFile>().view).toMatchObject({ kind: "text" });
  });
});

describe("a Docker Codex agent's key and the file browser", () => {
  const FAKE = "sk-test-FAKE-docker-key-do-not-leak";
  const GONE = "This file holds a credential and is never shown.";
  let seeded: Promise<unknown> | undefined;

  /** The Docker start's workspace step, as the runtime runs it: the key written in the owner's keys/ under state/, the
   *  folder's mount point made and auth.json linked through it. */
  async function dockerWorkspace() {
    seeded ??= t.seedAgent({ handle: "dcx", harness: "codex" });
    await seeded;
    const ref = t.seededRef("dcx");
    const workdir = t.seededWorkdir("dcx");
    const home = path.join(workdir, ".codex-home");
    const delivery = deliverCodexKey({
      stateDir: path.join(t.brownieHome, "state"),
      ownerRef: ref,
      ref,
      workdir,
      codexHome: home,
      key: FAKE,
    });
    await prepareCodexWorkspace({
      workdir,
      processDir: home,
      safe: new SafeFs(workdir),
      skills: [],
      bundled: [],
      skillPrefixes: [],
      handle: "dcx",
      grants: [],
      mcpUrl: "http://host/mcp",
      bwnPath: "/opt/brownie/bin/bwn",
      credentialFiles: delivery.files,
      fromImage: true,
      effective: {
        doc: { settings: {}, mcp: {} },
        config: { harness: "codex" },
        capabilities: { mcpServers: [], env: [] },
      } as unknown as Effective,
    });
    const f = delivery.files[0];
    return { workdir, home, key: f?.keys ? path.join(f.hostPath, f.keys.file) : "" };
  }
  const every = (p: string) =>
    [
      ["open", () => call("GET", url("dcx", `file?path=${encodeURIComponent(p)}`))],
      ["raw", () => call("GET", url("dcx", `raw?path=${encodeURIComponent(p)}`))],
      ["download", () => call("GET", url("dcx", `raw?download=1&path=${encodeURIComponent(p)}`))],
      ["save", () => call("PUT", url("dcx", `file?baseHash=none&path=${encodeURIComponent(p)}`))],
    ] as const;

  test("auth.json links through the empty mount point in the workspace; the key is outside it", async () => {
    const { workdir, home, key } = await dockerWorkspace();
    const target = path.join(home, "auth.json");
    const ref = t.seededRef("dcx");
    expect(readlinkSync(target)).toBe(path.join(workdir, ".bwn-keys", `${ref}.json`));
    expect(readdirSync(path.join(workdir, ".bwn-keys"))).toEqual([]);
    expect(readFileSync(key, "utf8")).toContain(FAKE);
    expect(path.relative(workdir, key).startsWith("..")).toBe(true);
    expect(key).toBe(path.join(t.brownieHome, "state", "workspaces", ref, "keys", `${ref}.json`));
  });

  test("every operation on .codex-home/auth.json returns nothing of the key", async () => {
    const { key } = await dockerWorkspace();
    // The link points at the empty mount point in the workspace (what the container mounts the key over), so on the
    // host nothing is there: reads are 404, a save can't create through it. The 403 for the key itself is the
    // planted-link test below.
    const pinned = { open: 404, raw: 404, download: 404, save: 422 } as const;
    for (const [op, run] of every(".codex-home/auth.json")) {
      const res = await run();
      expect(res.body, op).not.toContain(FAKE);
      expect(res.statusCode, op).toBe(pinned[op]);
    }
    const opened = await call("GET", url("dcx", "file?path=.codex-home%2Fauth.json"));
    expect(JSON.stringify(opened.json())).not.toContain("OPENAI_API_KEY");
    // A save through the link stays in the workspace (the host's empty mount point): the key file is untouched.
    expect(readFileSync(key, "utf8")).toContain(FAKE);
  });

  test("links the agent plants in its workspace to the key file are refused, every way", async () => {
    const { workdir, key } = await dockerWorkspace();
    const links: [string, string][] = [
      ["planted-key", key],
      ["planted-dir", path.dirname(key)],
      ["planted-home", t.brownieHome],
      ["planted-rel", path.relative(workdir, key)],
    ];
    for (const [name, target] of links) {
      rmSync(path.join(workdir, name), { force: true });
      symlinkSync(target, path.join(workdir, name));
    }
    const paths = [
      "planted-key",
      `planted-dir/${t.seededRef("dcx")}.json`,
      `planted-home/state/workspaces/${t.seededRef("dcx")}/keys/${t.seededRef("dcx")}.json`,
      "planted-rel",
    ];
    for (const p of paths) {
      for (const [op, run] of every(p)) {
        const res = await run();
        expect(res.body, `${op} ${p}`).not.toContain(FAKE);
        expect(res.statusCode, `${op} ${p}`).toBe(403);
        expect(res.body, `${op} ${p}`).toContain(GONE);
      }
    }
    expect(readFileSync(key, "utf8")).toContain(FAKE);
  });
});
