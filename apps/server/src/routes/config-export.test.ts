import { afterAll, beforeAll, expect, test } from "vitest";
import { ConfigDocuments } from "../config-docs/documents.ts";
import { makeTestApp } from "../test/helpers.ts";

let h: Awaited<ReturnType<typeof makeTestApp>>;
let cookie: string;

beforeAll(async () => {
  h = await makeTestApp();
  cookie = (await h.signUpUser()).cookie;
});
afterAll(() => h.close());

const json = (method: "GET" | "POST" | "DELETE", url: string, payload?: object) =>
  h.app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });
const importZip = (url: string, body: Buffer) =>
  h.app.inject({
    method: "POST",
    url,
    headers: { cookie, "content-type": "application/zip" },
    payload: body,
  });
const stored = async (kind: "profile" | "kit", name: string) =>
  Object.fromEntries(
    [...(await new ConfigDocuments(h.app.db).read({ kind, id: name }))].map(([n, d]) => [
      n,
      d.content,
    ]),
  );

test("a profile exported, deleted and imported comes back with the same documents", async () => {
  const made = await json("POST", "/api/profiles", {
    name: "writer",
    description: "Writes things.",
    harness: "claude",
  });
  expect(made.statusCode).toBe(201);
  const before = await stored("profile", "writer");
  const out = await json("GET", "/api/profiles/writer/export");
  expect(out.statusCode).toBe(200);
  expect(out.headers["content-type"]).toBe("application/zip");
  expect(out.headers["content-disposition"]).toBe(
    'attachment; filename="writer.brownie-profile.zip"',
  );
  expect((await json("DELETE", "/api/profiles/writer")).statusCode).toBe(204);

  const back = await importZip("/api/profiles/import", out.rawPayload);
  expect(back.statusCode).toBe(201);
  expect(back.json().profile.name).toBe("writer");
  expect(await stored("profile", "writer")).toEqual(before);
});

test("importing a profile over an existing name is 409 and leaves it as it was", async () => {
  const out = await json("GET", "/api/profiles/writer/export");
  const before = await stored("profile", "writer");
  const r = await importZip("/api/profiles/import", out.rawPayload);
  expect(r.statusCode).toBe(409);
  expect(r.json().error.message).toBe(
    "A profile named writer already exists. Rename or delete it first.",
  );
  expect(await stored("profile", "writer")).toEqual(before);
});

test("a kit exported, deleted and imported comes back with the same documents", async () => {
  expect(
    (await json("POST", "/api/kits", { name: "tools", description: "Tools." })).statusCode,
  ).toBe(201);
  const before = await stored("kit", "tools");
  const out = await json("GET", "/api/kits/tools/export");
  expect(out.statusCode).toBe(200);
  expect(out.headers["content-disposition"]).toBe('attachment; filename="tools.brownie-kit.zip"');
  expect((await json("DELETE", "/api/kits/tools")).statusCode).toBe(204);

  const back = await importZip("/api/kits/import", out.rawPayload);
  expect(back.statusCode).toBe(201);
  expect(await stored("kit", "tools")).toEqual(before);
});

test("importing a kit over an existing name is 409", async () => {
  const out = await json("GET", "/api/kits/tools/export");
  const r = await importZip("/api/kits/import", out.rawPayload);
  expect(r.statusCode).toBe(409);
  expect(r.json().error.message).toBe(
    "A kit named tools already exists. Rename or delete it first.",
  );
});

test.each(["/api/profiles/nope/export", "/api/kits/nope/export"])(
  "exporting an unknown name (%s) is 404",
  async (url) => {
    expect((await json("GET", url)).statusCode).toBe(404);
  },
);

test("a kit export posted to the profile import, and the reverse, is 422 and writes nothing", async () => {
  const kitZip = (await json("GET", "/api/kits/tools/export")).rawPayload;
  const profileZip = (await json("GET", "/api/profiles/writer/export")).rawPayload;
  const a = await importZip("/api/profiles/import", kitZip);
  expect(a.statusCode).toBe(422);
  expect(a.json().error.code).toBe("bad_export");
  const b = await importZip("/api/kits/import", profileZip);
  expect(b.statusCode).toBe(422);
  expect(await stored("profile", "tools")).toEqual({});
  expect(await stored("kit", "writer")).toEqual({});
});

test("a body that isn't a zip is 422, and another content type is 415", async () => {
  expect((await importZip("/api/profiles/import", Buffer.from("nope"))).statusCode).toBe(422);
  const r = await h.app.inject({
    method: "POST",
    url: "/api/profiles/import",
    headers: { cookie, "content-type": "text/plain" },
    payload: "x",
  });
  expect(r.statusCode).toBe(415);
});

test("importing requires a signed-in user", async () => {
  const r = await h.app.inject({
    method: "POST",
    url: "/api/profiles/import",
    headers: { "content-type": "application/zip" },
    payload: Buffer.from("x"),
  });
  expect(r.statusCode).toBe(401);
});
