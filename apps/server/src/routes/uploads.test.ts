import { Readable } from "node:stream";
import { schema } from "@brownie/db";
import { THIS_MACHINE_DOCKER, THIS_MACHINE_HOST } from "@brownie/shared";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { FakeDriver } from "../agents/testing/fake-driver.ts";
import {
  DRIVE_NAME_REFUSED,
  DRIVE_OUTSIDE_FOLDER,
  DRIVE_TOO_LARGE,
  DriveError,
} from "../drive/client.ts";
import { agentRecords, principalsByHandles } from "../principals/principal-store.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { makeTestApp } from "../test/helpers.ts";
import { UNKNOWN_REF } from "../test/principals.ts";
import { bodyStream, UploadIdleError } from "../uploads/body-stream.ts";
import { jpeg, pdf, png, zip } from "../uploads/fixtures.ts";

let t: Awaited<ReturnType<typeof makeTestApp>>;
let or: string;
let kim: string;
const MiB = 1024 * 1024;
/** The server's log, at warn and above. */
const logged: string[] = [];

beforeAll(async () => {
  t = await makeTestApp({
    harnesses: { claude: { driver: new FakeDriver() } },
    logStream: { write: (l) => void logged.push(l) },
    logLevel: "warn",
  });
  await t.seedAgent({ handle: "dev" });
  await t.seedAgent({ handle: "ops" });
  await t.seedAgent({ handle: "gone" });
  await t.seedAgent({ handle: "shelved" });
  const dev = await agentRecords(t.db, SYSTEM, eq(schema.principals.handle, "dev"));
  await t.db
    .update(schema.agents)
    .set({
      kind: "ephemeral",
      reportsTo: dev[0]?.id,
      terminatedAt: new Date(),
    })
    .where(eq(schema.agents.id, sql`(select id from principals where handle = ${"gone"})`));
  await t.db
    .update(schema.agents)
    .set({ archivedAt: new Date() })
    .where(eq(schema.agents.id, sql`(select id from principals where handle = ${"shelved"})`));
  or = (await t.signUpUser({ handle: "or" })).cookie;
  kim = (await t.signUpUser({ handle: "kim", email: "kim@example.com" })).cookie;
});
afterAll(() => t.close());

/** A seeded agent's ref; "nope" names nobody: a well-formed ref no agent has. */
const ref = (handle: string) => (handle === "nope" ? UNKNOWN_REF : t.seededRef(handle));
/** The names in an agent's `uploads/` folder on the drive. */
const listUploads = async (handle: string) =>
  (await t.drive.list(`/agents/${ref(handle)}/uploads`)).map((e) => e.name);
const onDrive = (row: { storedPath: string } | undefined) => row?.storedPath ?? "";

const upload = (
  handle: string,
  payload: Buffer | Readable,
  name = "shot.png",
  o: { cookie?: string; headers?: Record<string, string> } = {},
) =>
  t.app.inject({
    method: "POST",
    url: `/api/agents/${ref(handle)}/uploads`,
    headers: {
      cookie: o.cookie ?? or,
      "content-type": "application/octet-stream",
      "x-upload-name": encodeURIComponent(name),
      ...o.headers,
    },
    payload,
  });
const get = (handle: string, id: string, cookie = or) =>
  t.app.inject({
    method: "GET",
    url: `/api/agents/${ref(handle)}/uploads/${id}`,
    headers: { cookie },
  });
const del = (handle: string, id: string, cookie = or) =>
  t.app.inject({
    method: "DELETE",
    url: `/api/agents/${ref(handle)}/uploads/${id}`,
    headers: { cookie },
  });

test("POST stores a PNG in the agent's uploads folder on the drive under a safe name and answers its info", async () => {
  const data = png(640, 480);
  const res = await upload("dev", data, "shot é [1].png");
  expect(res.statusCode).toBe(201);
  const body = res.json();
  expect(body).toEqual({
    uploadId: expect.any(String),
    kind: "image",
    bytes: data.length,
    width: 640,
    height: 480,
    name: "shot é [1].png",
  });
  const [row] = await t.db
    .select()
    .from(schema.uploads)
    .where(eq(schema.uploads.id, body.uploadId));
  expect(row).toMatchObject({ messageId: null, originalName: "shot é [1].png", kind: "image" });
  expect(row?.storedPath).toMatch(
    new RegExp(`^/agents/${ref("dev")}/uploads/\\d{8}-${body.uploadId}-shot----1-\\.png$`),
  );
  expect((await t.drive.read(onDrive(row)))?.body).toEqual(data);
});

test("a JPEG, UTF-8 text, a zip and a PDF are accepted by content (sniff.test.ts owns every type)", async () => {
  for (const [data, name, kind] of [
    [jpeg(100, 50), "a.jpg", "image"],
    [Buffer.from("# Notes\nhello\n"), "notes.md", "text"],
    [zip(), "a.zip", "file"],
    [pdf(), "doc.pdf", "file"],
  ] as const) {
    const res = await upload("dev", data, name);
    expect(res.statusCode, name).toBe(201);
    expect(res.json().kind).toBe(kind);
  }
});

test("auth, a missing agent and an ended agent: the messaging access check", async () => {
  const anon = await t.app.inject({
    method: "POST",
    url: `/api/agents/${await t.refOf("dev")}/uploads`,
    headers: { "content-type": "application/octet-stream", "x-upload-name": "a.txt" },
    payload: Buffer.from("x"),
  });
  expect(anon.statusCode).toBe(401);
  expect((await upload("nope", Buffer.from("x"), "a.txt")).statusCode).toBe(404);
  const ended = await upload("gone", Buffer.from("x"), "a.txt");
  expect(ended.statusCode).toBe(409);
  expect(ended.json().error.code).toBe("agent_terminated");
  const archived = await upload("shelved", Buffer.from("x"), "a.txt");
  expect(archived.statusCode).toBe(409);
  expect(archived.json().error.code).toBe("agent_archived");
  expect(await listUploads("gone")).toEqual([]);
  expect(await listUploads("shelved")).toEqual([]);
});

test("the name header is required and must decode", async () => {
  const none = await t.app.inject({
    method: "POST",
    url: `/api/agents/${await t.refOf("dev")}/uploads`,
    headers: { cookie: or, "content-type": "application/octet-stream" },
    payload: Buffer.from("x"),
  });
  expect(none.statusCode).toBe(400);
  const bad = await upload("dev", Buffer.from("x"), "a.txt", {
    headers: { "x-upload-name": "%E0%A4%A" },
  });
  expect(bad.statusCode).toBe(400);
});

test("a Content-Length over the drive's 72 MiB is refused up front with the size message", async () => {
  const before = await listUploads("ops");
  let pulled = 0;
  const body = new Readable({
    read() {
      pulled++;
      this.push(Buffer.alloc(1024));
      if (pulled > 4) this.push(null);
    },
  });
  const res = await upload("ops", body, "big.txt", {
    headers: { "content-length": String(72 * MiB + 1) },
  });
  expect(res.statusCode).toBe(413);
  expect(res.json().error).toEqual({ code: "too_large", message: DRIVE_TOO_LARGE });
  expect(await listUploads("ops")).toEqual(before);
});

test("an upload over the drive's limit is refused with the size message", async () => {
  const before = await listUploads("ops");
  let sent = 0;
  const body = new Readable({
    read() {
      if (sent >= 73 * MiB) return this.push(null);
      sent += MiB;
      this.push(Buffer.alloc(MiB, 0x61));
    },
  });
  const res = await upload("ops", body, "big.txt");
  expect(res.statusCode).toBe(413);
  expect(res.json().error).toEqual({ code: "too_large", message: DRIVE_TOO_LARGE });
  expect(await listUploads("ops")).toEqual(before);
  expect(
    await t.db.select().from(schema.uploads).where(eq(schema.uploads.originalName, "big.txt")),
  ).toEqual([]);
});

test.each([
  [
    "an HTML document",
    Buffer.from("<!doctype html><html><body><script>alert(1)</script>"),
    "page.html",
  ],
  [
    "an SVG",
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'),
    "icon.svg",
  ],
  [
    "an SVG behind <?xml",
    Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>'),
    "a.svg",
  ],
  ["HTML named like an image", Buffer.from("<html><script>alert(1)</script>"), "x.png"],
  ["HTML named a.html", Buffer.from("<!DOCTYPE html><p>hi"), "a.html"],
  ["a PNG over the image limits", png(30000, 30000), "huge.png"],
])("%s is accepted as a file and only ever downloads as octet-stream", async (_, data, name) => {
  const res = await upload("ops", data, name);
  expect(res.statusCode).toBe(201);
  expect(res.json()).toMatchObject({ kind: "file", bytes: data.length, name });
  expect(res.json()).not.toHaveProperty("width");
  const got = await get("ops", res.json().uploadId);
  expect(got.statusCode).toBe(200);
  expect(got.headers["content-type"]).toBe("application/octet-stream");
  expect(String(got.headers["content-disposition"])).toMatch(/^attachment; /);
  expect(got.headers["x-content-type-options"]).toBe("nosniff");
  expect(got.headers["content-security-policy"]).toBe(
    "default-src 'none'; sandbox; frame-ancestors 'none'",
  );
  expect(got.rawPayload).toEqual(data);
});

test("GET sends nosniff, a sandboxing CSP, no-store and the sniffed type; text is an attachment; a swapped, resized or removed file is refused", async () => {
  const img = (await upload("dev", png(8, 8), "pic.txt")).json();
  const r1 = await get("dev", img.uploadId);
  expect(r1.statusCode).toBe(200);
  expect(r1.headers["content-type"]).toBe("image/png");
  expect(r1.headers["x-content-type-options"]).toBe("nosniff");
  // Uploaded bytes are untrusted: no script, no framing, no caching of what a human sent.
  expect(r1.headers["content-security-policy"]).toBe(
    "default-src 'none'; sandbox; frame-ancestors 'none'",
  );
  expect(r1.headers["cache-control"]).toBe("private, no-store");
  expect(String(r1.headers["content-disposition"])).toMatch(/^inline/);
  expect(r1.rawPayload).toEqual(png(8, 8));

  const txt = (await upload("dev", Buffer.from("plain\n"), "page.md")).json();
  const r2 = await get("dev", txt.uploadId);
  expect(r2.headers["content-type"]).toBe("text/plain; charset=utf-8");
  expect(r2.headers["x-content-type-options"]).toBe("nosniff");
  expect(r2.headers["content-security-policy"]).toBe(
    "default-src 'none'; sandbox; frame-ancestors 'none'",
  );
  expect(r2.headers["cache-control"]).toBe("private, no-store");
  expect(String(r2.headers["content-disposition"])).toMatch(/^attachment; filename="page.md"/);
  expect(r2.body).toBe("plain\n");

  const [row] = await t.db.select().from(schema.uploads).where(eq(schema.uploads.id, txt.uploadId));
  const file = onDrive(row);
  await t.drive.write(file, Buffer.from("PLAIN\n")); // swapped, same size
  expect((await get("dev", txt.uploadId)).statusCode).toBe(409);
  await t.drive.write(file, Buffer.from("plain and more\n")); // resized
  expect((await get("dev", txt.uploadId)).statusCode).toBe(409);
  await t.drive.remove(file); // gone
  expect((await get("dev", txt.uploadId)).statusCode).toBe(409);
});

test("no cross-agent or cross-user reads and deletes of an unsent upload", async () => {
  const mine = (await upload("dev", Buffer.from("secret draft\n"), "d.txt")).json();
  expect((await get("ops", mine.uploadId)).statusCode).toBe(404); // another agent's URL
  expect((await get("dev", mine.uploadId, kim)).statusCode).toBe(404); // another user, unsent
  expect((await del("ops", mine.uploadId)).statusCode).toBe(404);
  expect((await del("dev", mine.uploadId, kim)).statusCode).toBe(404);
  expect((await get("dev", "not-an-id")).statusCode).toBe(404);
  expect((await get("dev", mine.uploadId)).statusCode).toBe(200);
});

test("DELETE by the uploader while unsent removes row and file; a sent upload can't be deleted", async () => {
  const a = (await upload("dev", Buffer.from("bye\n"), "bye.txt")).json();
  const [row] = await t.db.select().from(schema.uploads).where(eq(schema.uploads.id, a.uploadId));
  const file = onDrive(row);
  expect(await t.drive.stat(file)).toBeDefined();
  const res = await del("dev", a.uploadId);
  expect(res.statusCode).toBe(204);
  expect(await t.drive.stat(file)).toBeUndefined();
  expect(await t.db.select().from(schema.uploads).where(eq(schema.uploads.id, a.uploadId))).toEqual(
    [],
  );

  const b = (await upload("dev", Buffer.from("kept\n"), "kept.txt")).json();
  const sent = await t.app.inject({
    method: "POST",
    url: "/api/messages",
    headers: { cookie: or },
    payload: { to: [t.seededRef("dev")], body: "see attached", attachments: [b.uploadId] },
  });
  expect(sent.statusCode).toBe(202);
  const [claimed] = await t.db
    .select()
    .from(schema.uploads)
    .where(eq(schema.uploads.id, b.uploadId));
  expect(claimed?.messageId).toBe(sent.json().results[0].item.id);
  const refused = await del("dev", b.uploadId);
  expect(refused.statusCode).toBe(409);
  expect(refused.json().error.code).toBe("already_sent");
  expect((await del("dev", b.uploadId, kim)).statusCode).toBe(403);
  // A sent upload is part of the session: any signed-in human who can read it may preview it.
  expect((await get("dev", b.uploadId, kim)).statusCode).toBe(200);
});

test("the sweep deletes unsent uploads older than 24 hours, and only those", async () => {
  const old = (await upload("ops", Buffer.from("old\n"), "old.txt")).json();
  const fresh = (await upload("ops", Buffer.from("fresh\n"), "fresh.txt")).json();
  const oldSent = (await upload("ops", Buffer.from("old sent\n"), "old-sent.txt")).json();
  const msg = await t.app.inject({
    method: "POST",
    url: "/api/messages",
    headers: { cookie: or },
    payload: { to: [t.seededRef("ops")], body: "x" },
  });
  await t.db
    .update(schema.uploads)
    .set({ messageId: msg.json().results[0].item.id })
    .where(eq(schema.uploads.id, oldSent.uploadId));
  const longAgo = new Date(Date.now() - 25 * 3_600_000);
  for (const id of [old.uploadId, oldSent.uploadId])
    await t.db.update(schema.uploads).set({ createdAt: longAgo }).where(eq(schema.uploads.id, id));
  const rows = await t.db.select().from(schema.uploads);
  const pathOf = (id: string) => onDrive(rows.find((r) => r.id === id));

  expect(await t.app.uploads.sweepUnsent()).toBe(1);
  expect(Boolean(await t.drive.stat(pathOf(old.uploadId)))).toBe(false);
  expect(Boolean(await t.drive.stat(pathOf(fresh.uploadId)))).toBe(true);
  expect(Boolean(await t.drive.stat(pathOf(oldSent.uploadId)))).toBe(true);
  const left = (await t.db.select().from(schema.uploads)).map((r) => r.id);
  expect(left).not.toContain(old.uploadId);
  expect(left).toEqual(expect.arrayContaining([fresh.uploadId, oldSent.uploadId]));
});

test("over real HTTP: a chunked body crossing 72 MiB gets its 413 and the connection closes", async () => {
  const { request } = await import("node:http");
  await t.app.listen({ port: 0, host: "127.0.0.1" });
  const port = (t.app.server.address() as { port: number }).port;
  const before = await listUploads("ops");
  const res413 = await new Promise<{ status: number; connection: unknown }>((resolve, reject) => {
    const r = request(
      {
        host: "127.0.0.1",
        port,
        method: "POST",
        path: `/api/agents/${ref("ops")}/uploads`,
        headers: {
          cookie: or,
          "content-type": "application/octet-stream",
          "x-upload-name": "big.txt",
          "transfer-encoding": "chunked",
        },
      },
      (res) => {
        res.resume();
        resolve({ status: res.statusCode ?? 0, connection: res.headers.connection });
      },
    );
    r.on("error", reject);
    // One byte over the cap, and no end: the server answers mid-body. Writing on after that would race its close, and
    // a failed write can lose the answer.
    const chunk = Buffer.alloc(MiB, 0x61);
    let n = 0;
    const pump = () => {
      while (n < 72) {
        n++;
        if (!r.write(chunk)) return r.once("drain", pump);
      }
      r.write("a");
    };
    pump();
  });
  expect(res413.status).toBe(413);
  // The rest of the body is unread, so the server must not keep the connection for another request.
  expect(res413.connection).toBe("close");
  // Nothing was written.
  await vi.waitFor(async () => expect(await listUploads("ops")).toEqual(before));
});

describe("security review fixes", () => {
  test("I2: a control character in X-Upload-Name is 400 and nothing is kept", async () => {
    await t.seedAgent({ handle: "ctl" });
    const res = await upload("ctl", Buffer.from("x\n"), "a.txt", {
      headers: { "x-upload-name": "a%00.txt" },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("validation_error");
    expect((await upload("ctl", Buffer.from("x\n"), "a\u0085b.txt")).statusCode).toBe(400);
    expect(await listUploads("ctl")).toEqual([]);
  });

  test("I2: a failure after the file is written (the insert) removes the file", async () => {
    const [agent] = await agentRecords(t.db, SYSTEM, eq(schema.principals.handle, "ctl"));
    const me = (await principalsByHandles(t.db, ["or"], SYSTEM)).get("or");
    if (!agent || !me) throw new Error("seed");
    async function* one() {
      yield Buffer.from("x\n");
    }
    // Postgres can't store a NUL in text: the insert throws after the bytes landed.
    await expect(t.app.uploads.create(agent, me.id, "a\u0000.txt", one())).rejects.toThrow();
    expect(await listUploads("ctl")).toEqual([]);
  });

  test("M1: at most 20 unsent uploads per agent and uploader; at most 3 streaming per agent", async () => {
    await t.seedAgent({ handle: "quota" });
    const [agent] = await agentRecords(t.db, SYSTEM, eq(schema.principals.handle, "quota"));
    const me = (await principalsByHandles(t.db, ["or"], SYSTEM)).get("or");
    if (!agent || !me) throw new Error("seed");
    await t.db.insert(schema.uploads).values(
      Array.from({ length: 20 }, (_, i) => ({
        id: `fake-${i}`,
        agentId: agent.id,
        uploaderId: me.id,
        storedPath: `/agents/${ref("quota")}/uploads/20261122-fake-${i}.txt`,
        originalName: `${i}.txt`,
        kind: "text" as const,
        bytes: 1,
        sha256: "0",
      })),
    );
    const res = await upload("quota", Buffer.from("x\n"), "21.txt");
    expect(res.statusCode).toBe(429);
    expect(res.json().error.code).toBe("too_many_uploads");
    // Another human's quota is separate.
    expect((await upload("quota", Buffer.from("x\n"), "kim.txt", { cookie: kim })).statusCode).toBe(
      201,
    );
    await t.db.delete(schema.uploads).where(eq(schema.uploads.agentId, agent.id));

    const releases: (() => void)[] = [];
    const stalled = () =>
      (async function* () {
        yield Buffer.from("x");
        await new Promise<void>((r) => releases.push(r));
      })();
    const running = [1, 2, 3].map((i) => t.app.uploads.create(agent, me.id, `${i}.txt`, stalled()));
    await new Promise((r) => setTimeout(r, 50));
    const fourth = await upload("quota", Buffer.from("x\n"), "4.txt");
    expect(fourth.statusCode).toBe(429);
    // Review m3: the slots are per uploader; another human still gets through.
    expect(
      (await upload("quota", Buffer.from("x\n"), "kim2.txt", { cookie: kim })).statusCode,
    ).toBe(201);
    for (const r of releases) r();
    await Promise.all(running);
    expect((await upload("quota", Buffer.from("x\n"), "5.txt")).statusCode).toBe(201);
  });

  test("M2: the sweep also deletes an old upload file no row references", async () => {
    await t.seedAgent({ handle: "orphans" });
    expect((await upload("orphans", Buffer.from("x\n"), "a.txt")).statusCode).toBe(201);
    const stray = `/agents/${ref("orphans")}/uploads/20261101-00000000-0000-4000-8000-000000000009-x.txt`;
    await t.drive.write(stray, Buffer.from("x"));
    // The fake drive stamps a file when it is written, so the sweep runs a day and a half on.
    await t.app.uploads.sweepUnsent(new Date(Date.now() + 36 * 3_600_000));
    expect(await t.drive.stat(stray)).toBeUndefined();
    expect(await listUploads("orphans")).toHaveLength(0);
  });

  test("M4: filename* escapes ' ( ) * ! (RFC 5987)", async () => {
    const r = (await upload("dev", Buffer.from("x\n"), "it's (1)*!.txt")).json();
    const res = await get("dev", r.uploadId);
    expect(String(res.headers["content-disposition"])).toContain(
      "filename*=UTF-8''it%27s%20%281%29%2A%21.txt",
    );
  });

  test("M7: a body that isn't application/octet-stream is 415", async () => {
    const res = await t.app.inject({
      method: "POST",
      url: `/api/agents/${await t.refOf("dev")}/uploads`,
      headers: { cookie: or, "content-type": "text/plain", "x-upload-name": "a.txt" },
      payload: "hello",
    });
    expect(res.statusCode).toBe(415);
    expect(res.json().error.code).toBe("unsupported_media_type");
  });
});

test("review m3: a stalled body is abandoned and nothing is kept", async () => {
  await t.seedAgent({ handle: "stall" });
  const [agent] = await agentRecords(t.db, SYSTEM, eq(schema.principals.handle, "stall"));
  const me = (await principalsByHandles(t.db, ["or"], SYSTEM)).get("or");
  if (!agent || !me) throw new Error("seed");
  async function* stalled() {
    yield Buffer.from("partial");
    await new Promise(() => {});
  }
  const err = await t.app.uploads
    .create(agent, me.id, "s.txt", bodyStream(stalled(), 50))
    .catch((e) => e);
  expect(err).toBeInstanceOf(UploadIdleError);
  expect(await listUploads("stall")).toEqual([]);
  // The slot was released.
  expect((await upload("stall", Buffer.from("ok\n"), "ok.txt")).statusCode).toBe(201);
});

test("an upload whose name the drive refuses is stored under a safe name", async () => {
  const res = await upload("dev", Buffer.from("scratch\n"), "notes.swp");
  expect(res.statusCode).toBe(201);
  expect(res.json()).toMatchObject({ kind: "text", name: "notes.swp" });
  const [row] = await t.db
    .select()
    .from(schema.uploads)
    .where(eq(schema.uploads.id, res.json().uploadId));
  expect(row?.storedPath).toMatch(/-notes\.swp\.file$/);
  expect((await t.drive.read(onDrive(row)))?.body.toString()).toBe("scratch\n");
  expect((await get("dev", res.json().uploadId)).statusCode).toBe(200);
});

test("a name or size the drive itself refuses reaches the person as its message, never a 500", async () => {
  const write = vi.spyOn(t.drive, "write");
  try {
    write.mockRejectedValueOnce(new DriveError(413, "too_large", DRIVE_TOO_LARGE));
    const big = await upload("ops", Buffer.from("x\n"), "a.txt");
    expect(big.statusCode).toBe(413);
    expect(big.json().error).toEqual({ code: "too_large", message: DRIVE_TOO_LARGE });
    write.mockRejectedValueOnce(new DriveError(400, "name_refused", DRIVE_NAME_REFUSED));
    const named = await upload("ops", Buffer.from("x\n"), "b.txt");
    expect(named.statusCode).toBe(422);
    expect(named.json().error).toEqual({ code: "name_refused", message: DRIVE_NAME_REFUSED });
  } finally {
    write.mockRestore();
  }
});

test("an attached line names the upload's path as the agent's runner sees it", async () => {
  const a = (await upload("dev", Buffer.from("see me\n"), "see.txt")).json();
  const [row] = await t.db.select().from(schema.uploads).where(eq(schema.uploads.id, a.uploadId));
  const [agent] = await agentRecords(t.db, SYSTEM, eq(schema.principals.handle, "dev"));
  if (!row || !agent) throw new Error("seed");
  const parsed = await t.app.configStore.parsed(ref("dev"));
  if ("issues" in parsed) throw new Error("seed");
  const runner = t.app.runners.get(parsed.yaml.runner);
  if (!runner) throw new Error("seed");
  const { driveRoot } = runner.isolation.paths(ref("dev"));
  const shown = `${driveRoot}/agents/${ref("dev")}/uploads/${row.storedPath.split("/").pop()}`;
  expect(await t.app.uploads.attachedPaths(agent.id, [row])).toEqual([shown]);
  const sent = await t.app.inject({
    method: "POST",
    url: "/api/messages",
    headers: { cookie: or },
    payload: { to: [ref("dev")], body: "look", attachments: [a.uploadId] },
  });
  expect(sent.statusCode).toBe(202);
  const [msg] = await t.sql`select body from messages where id = ${sent.json().results[0].item.id}`;
  expect(msg?.body).toBe(`look\n\n[attached: ${shown}]`);
});

test("a running agent's attached line names the path on the runner it runs on, not the one agent.yaml names now", async () => {
  const a = (await upload("dev", Buffer.from("moved\n"), "moved.txt")).json();
  const [row] = await t.db.select().from(schema.uploads).where(eq(schema.uploads.id, a.uploadId));
  const [agent] = await agentRecords(t.db, SYSTEM, eq(schema.principals.handle, "dev"));
  if (!row || !agent) throw new Error("seed");
  const effective = await t.app.resolver.effective(agent);
  const named = effective.config.runner;
  const running = named === THIS_MACHINE_HOST ? THIS_MACHINE_DOCKER : THIS_MACHINE_HOST;
  const runner = t.app.runners.get(running);
  if (!runner) throw new Error("seed");
  const started = { ...effective, config: { ...effective.config, runner: running } };
  const startedOf = vi
    .spyOn(t.app.runtimes, "startedOf")
    .mockImplementation((id) => (id === agent.id ? started : undefined));
  try {
    const { driveRoot } = runner.isolation.paths(ref("dev"));
    expect(driveRoot).not.toBe(t.app.runners.get(named)?.isolation.paths(ref("dev")).driveRoot);
    expect(await t.app.uploads.attachedPaths(agent.id, [row])).toEqual([
      `${driveRoot}/agents/${ref("dev")}/uploads/${row.storedPath.split("/").pop()}`,
    ]);
  } finally {
    startedOf.mockRestore();
  }
});

test("an uploads folder that leads out of the agent's folder: a message, nothing written, and Remove still works", async () => {
  await t.seedAgent({ handle: "linked" });
  await t.seedAgent({ handle: "beside" });
  const sent = (await upload("linked", Buffer.from("x\n"), "a.txt")).json();
  const [row] = await t.db
    .select()
    .from(schema.uploads)
    .where(eq(schema.uploads.id, sent.uploadId));
  const dir = `/agents/${ref("linked")}/uploads`;
  const stray = `${dir}/20261101-00000000-0000-4000-8000-000000000009-x.txt`;
  const other = `/agents/${ref("beside")}/uploads/20261101-00000000-0000-4000-8000-000000000008-y.txt`;
  await t.drive.write(stray, Buffer.from("x"));
  await t.drive.write(other, Buffer.from("y"));
  const elsewhere = `/elsewhere/${stray.slice(dir.length + 1)}`;
  await t.drive.write(elsewhere, Buffer.from("f"));
  await t.drive.link(dir, "/elsewhere");
  const before = [...t.drive.files().keys()];

  const refused = await upload("linked", Buffer.from("x\n"), "b.txt");
  expect(refused.statusCode).toBe(422);
  expect(refused.json().error).toEqual({ code: "outside_folder", message: DRIVE_OUTSIDE_FOLDER });
  expect([...t.drive.files().keys()]).toEqual(before);
  const download = await get("linked", sent.uploadId);
  expect(download.statusCode).toBe(409);
  expect(download.json().error.code).toBe("upload_changed");
  // The sweep leaves the linked folder alone and goes on with the other agents.
  await t.app.uploads.sweepUnsent(new Date(Date.now() + 36 * 3_600_000));
  for (const path of [stray, elsewhere, onDrive(row)]) expect(t.drive.files().has(path)).toBe(true);
  expect(await t.drive.stat(other)).toBeUndefined();
});

test("removing an upload whose folder leads out of the agent's folder deletes its row", async () => {
  await t.seedAgent({ handle: "linked2" });
  const sent = (await upload("linked2", Buffer.from("x\n"), "a.txt")).json();
  await t.drive.write("/elsewhere/f", Buffer.from("f"));
  await t.drive.link(`/agents/${ref("linked2")}/uploads`, "/elsewhere");
  const before = [...t.drive.files().keys()];

  expect((await del("linked2", sent.uploadId)).statusCode).toBe(204);
  expect((await get("linked2", sent.uploadId)).statusCode).toBe(404);
  expect([...t.drive.files().keys()]).toEqual(before);
});

test("another failure of the drive during an upload is logged, and answers that the file wasn't saved", async () => {
  const message = "The drive closed the connection during the write.";
  const write = vi
    .spyOn(t.drive, "write")
    .mockRejectedValue(new DriveError(502, "drive_error", message));
  try {
    const res = await upload("dev", Buffer.from("x\n"), "a.txt");
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toEqual({
      code: "drive_error",
      message: "The drive couldn't save the file.",
    });
    expect(logged.map((l) => JSON.parse(l))).toContainEqual(
      expect.objectContaining({
        msg: "upload.drive_error",
        err: expect.objectContaining({ message, code: "drive_error", status: 502 }),
      }),
    );
  } finally {
    write.mockRestore();
  }
});
