import { strFromU8, unzipSync } from "fflate";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { ConfigDocuments } from "../config-docs/documents.ts";
import { exportBundle, MAX_UNPACKED_BYTES } from "../config-docs/export.ts";
import { makeTestApp } from "../test/helpers.ts";
import { writeHostSkill } from "../test/library.ts";
import { KIT_IMPORT_NEEDS } from "./kits.ts";
import { PROFILE_IMPORT_NEEDS } from "./profiles.ts";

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
  expect(r.json().error.code).toBe("name_taken");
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

test("importing a kit over an existing name is 409 and leaves it as it was", async () => {
  const out = await json("GET", "/api/kits/tools/export");
  const before = await stored("kit", "tools");
  const r = await importZip("/api/kits/import", out.rawPayload);
  expect(r.statusCode).toBe(409);
  expect(r.json().error.code).toBe("name_taken");
  expect(r.json().error.message).toBe(
    "A kit named tools already exists. Rename or delete it first.",
  );
  expect(await stored("kit", "tools")).toEqual(before);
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
  expect(b.json().error.code).toBe("bad_export");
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

const put = (path: string, text: string) => h.drive.write(path, Buffer.from(text));
const entriesOf = (zip: Buffer) => unzipSync(new Uint8Array(zip));
const textOf = (zip: Buffer) =>
  Object.fromEntries(Object.entries(entriesOf(zip)).map(([n, b]) => [n, strFromU8(b)]));

test("an export carries the profile's files and an import writes them to the drive", async () => {
  expect(
    (
      await json("POST", "/api/profiles", {
        name: "carrier",
        description: "Carries.",
        harness: "claude",
      })
    ).statusCode,
  ).toBe(201);
  await put("/profiles/carrier/files/docs/notes.txt", "remember this");
  await put("/profiles/carrier/files/README.md", "# readme");
  const out = await json("GET", "/api/profiles/carrier/export");
  expect(out.statusCode).toBe(200);
  expect((await json("DELETE", "/api/profiles/carrier")).statusCode).toBe(204);
  expect(await h.drive.read("/profiles/carrier/files/docs/notes.txt")).toBeUndefined();

  const back = await importZip("/api/profiles/import", out.rawPayload);
  expect(back.statusCode).toBe(201);
  expect((await h.drive.read("/profiles/carrier/files/docs/notes.txt"))?.body.toString()).toBe(
    "remember this",
  );
  expect((await h.drive.read("/profiles/carrier/files/README.md"))?.body.toString()).toBe(
    "# readme",
  );
});

test("an import that meets a profile of that name made meanwhile removes only its own files", async () => {
  expect(
    (
      await json("POST", "/api/profiles", {
        name: "racer",
        description: "Races.",
        harness: "claude",
      })
    ).statusCode,
  ).toBe(201);
  await put("/profiles/racer/files/docs/notes.txt", "ours");
  await put("/profiles/racer/files/README.md", "# ours");
  const out = await json("GET", "/api/profiles/racer/export");
  expect((await json("DELETE", "/api/profiles/racer")).statusCode).toBe(204);
  // Another server creates a profile of the same name while this import writes its files.
  const write = h.drive.write.bind(h.drive);
  let raced = false;
  const spy = vi.spyOn(h.drive, "write").mockImplementation(async (p, body, o) => {
    if (!raced && p.startsWith("/profiles/racer/")) {
      raced = true;
      await write("/profiles/racer/files/README.md", Buffer.from("# theirs"));
      await write("/profiles/racer/files/theirs.txt", Buffer.from("theirs"));
    }
    return write(p, body, o);
  });
  try {
    const back = await importZip("/api/profiles/import", out.rawPayload);
    expect(back.statusCode).toBe(409);
  } finally {
    spy.mockRestore();
  }
  expect((await h.drive.read("/profiles/racer/files/README.md"))?.body.toString()).toBe("# theirs");
  expect((await h.drive.read("/profiles/racer/files/theirs.txt"))?.body.toString()).toBe("theirs");
  expect(await h.drive.read("/profiles/racer/files/docs/notes.txt")).toBeUndefined();
});

test("a profile whose files an import would refuse is 413 on export, before any file is read", async () => {
  expect(
    (
      await json("POST", "/api/profiles", {
        name: "hoarder",
        description: "Hoards.",
        harness: "claude",
      })
    ).statusCode,
  ).toBe(201);
  await put("/profiles/hoarder/files/big.bin", "x");
  // The listing reports the file one byte over the import's unpacked cap.
  const list = h.drive.list.bind(h.drive);
  const listed = vi
    .spyOn(h.drive, "list")
    .mockImplementation(async (p) =>
      (await list(p)).map((e) =>
        e.name === "big.bin" ? { ...e, size: MAX_UNPACKED_BYTES + 1 } : e,
      ),
    );
  const read = vi.spyOn(h.drive, "read");
  try {
    const r = await json("GET", "/api/profiles/hoarder/export");
    expect(r.statusCode).toBe(413);
    expect(r.json().error.code).toBe("export_too_large");
    expect(read.mock.calls.filter(([p]) => p.endsWith("big.bin"))).toEqual([]);
  } finally {
    listed.mockRestore();
    read.mockRestore();
  }
});

test("a profile export carries files/, its own skills and its avatar; a Library skill stays a reference", async () => {
  writeHostSkill(h.config.hostClaudeDir, "tdd");
  expect(
    (
      await json("POST", "/api/profiles", {
        name: "bundler",
        description: "Bundles.",
        harness: "claude",
      })
    ).statusCode,
  ).toBe(201);
  await put("/profiles/bundler/files/notes.txt", "n");
  await put("/profiles/bundler/skills/mine/SKILL.md", "---\nname: mine\ndescription: d\n---\n");
  await put("/profiles/bundler/avatar.svg", "<svg xmlns='http://www.w3.org/2000/svg'/>");
  const yaml = (await stored("profile", "bundler"))["profile.yaml"] ?? "";
  await new ConfigDocuments(h.app.db).write(
    { kind: "profile", id: "bundler" },
    { "profile.yaml": `${yaml}skills:\n  - tdd\n` },
  );

  const out = await json("GET", "/api/profiles/bundler/export");
  expect(out.statusCode).toBe(200);
  const names = Object.keys(entriesOf(out.rawPayload)).sort();
  expect(names).toEqual([
    "brownie-export.json",
    "files/avatar.svg",
    "files/files/notes.txt",
    "files/skills/mine/SKILL.md",
  ]);
  const manifest = JSON.parse(textOf(out.rawPayload)["brownie-export.json"] as string);
  // The Library skill is a name in the profile's own documents, not a copy of its folder.
  expect(manifest.documents["profile.yaml"]).toContain("- tdd");
  expect(manifest.needs.skills).toEqual(["tdd"]);
  expect(names.some((n) => n.includes("tdd"))).toBe(false);
});

test("a kit export carries its own skills; a Library skill stays a reference", async () => {
  expect(
    (await json("POST", "/api/kits", { name: "kitbundle", description: "Bundles." })).statusCode,
  ).toBe(201);
  await put("/kits/kitbundle/skills/own/SKILL.md", "---\nname: own\ndescription: d\n---\n");
  const yaml = (await stored("kit", "kitbundle"))["kit.yaml"] ?? "";
  await new ConfigDocuments(h.app.db).write(
    { kind: "kit", id: "kitbundle" },
    { "kit.yaml": `${yaml}skills: [tdd]\n` },
  );
  const out = await json("GET", "/api/kits/kitbundle/export");
  expect(Object.keys(entriesOf(out.rawPayload)).sort()).toEqual([
    "brownie-export.json",
    "files/skills/own/SKILL.md",
  ]);
  expect(JSON.parse(textOf(out.rawPayload)["brownie-export.json"] as string).needs.skills).toEqual([
    "tdd",
  ]);

  expect((await json("DELETE", "/api/kits/kitbundle")).statusCode).toBe(204);
  expect((await importZip("/api/kits/import", out.rawPayload)).statusCode).toBe(201);
  expect((await h.drive.read("/kits/kitbundle/skills/own/SKILL.md"))?.body.toString()).toContain(
    "name: own",
  );
});

test("an export holds secret names only, never a value", async () => {
  const value = "ghp_theRealSecretValue123";
  const made = await h.app.inject({
    method: "POST",
    url: "/api/secrets",
    headers: { cookie },
    payload: { key: "github-token", displayName: "GitHub token", value },
  });
  expect(made.statusCode).toBe(201);
  expect(
    (
      await json("POST", "/api/profiles", {
        name: "secretive",
        description: "S.",
        harness: "claude",
      })
    ).statusCode,
  ).toBe(201);
  const yaml = (await stored("profile", "secretive"))["profile.yaml"] ?? "";
  await new ConfigDocuments(h.app.db).write(
    { kind: "profile", id: "secretive" },
    { "profile.yaml": `${yaml}secrets:\n  GITHUB_TOKEN: github-token\n` },
  );
  const out = await json("GET", "/api/profiles/secretive/export");
  const text = textOf(out.rawPayload);
  expect(Object.values(text).some((t) => t.includes(value))).toBe(false);
  const manifest = JSON.parse(text["brownie-export.json"] as string);
  expect(manifest.needs.secrets).toEqual(["github-token"]);
  expect(manifest.documents["profile.yaml"]).toContain("GITHUB_TOKEN: github-token");
});

/** A profile export zip made on another server: its documents name what this one may lack. */
const foreignProfile = (name: string, yaml: string) =>
  Buffer.from(
    exportBundle("profile", name, { "profile.yaml": yaml, "AGENTS.md": "# a\n" }, new Map()),
  );

test("an import missing a secret and a kit is refused with one message naming both", async () => {
  const zip = foreignProfile(
    "needy",
    "description: Needs.\nharness: claude\nkits: [research]\nsecrets:\n  GITHUB_TOKEN: GITHUB_TOKEN\n",
  );
  const r = await importZip("/api/profiles/import", zip);
  expect(r.statusCode).toBe(400);
  expect(r.json().error.code).toBe("invalid_config");
  expect(r.json().error.message).toBe(
    "This profile needs the secret GITHUB_TOKEN and the kit research, which this server doesn't have. Add them first.",
  );
  expect(PROFILE_IMPORT_NEEDS).toBe("This profile needs");
  expect(await stored("profile", "needy")).toEqual({});
  expect(await h.drive.stat("/profiles/needy")).toBeUndefined();
});

test("an import groups several of a kind, then Library skills and the credential, in order", async () => {
  const zip = foreignProfile(
    "needier",
    "description: Needs.\nharness: claude\ncredential: team-key\nskills: [nope, nada]\nkits: [a-kit, b-kit]\nsecrets:\n  A: SEC_A\n  B: SEC_B\n",
  );
  const r = await importZip("/api/profiles/import", zip);
  expect(r.statusCode).toBe(400);
  expect(r.json().error.message).toBe(
    "This profile needs the secrets SEC_A and SEC_B, the kits a-kit and b-kit, the Library skills nada and nope, and the credential team-key, which this server doesn't have. Add them first.",
  );
});

test("a kit import missing a secret is refused with the kit wording and writes nothing", async () => {
  const zip = Buffer.from(
    exportBundle("kit", "needy-kit", { "kit.yaml": "description: K.\nsecrets:\n  T: kit-token\n" }),
  );
  const r = await importZip("/api/kits/import", zip);
  expect(r.statusCode).toBe(400);
  expect(r.json().error.code).toBe("invalid_config");
  expect(r.json().error.message).toBe(
    "This kit needs the secret kit-token, which this server doesn't have. Add them first.",
  );
  expect(KIT_IMPORT_NEEDS).toBe("This kit needs");
  expect(await stored("kit", "needy-kit")).toEqual({});
});
