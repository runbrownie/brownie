import { afterAll, beforeAll, expect, test } from "vitest";
import { CONFIG_STALE } from "../config-docs/documents.ts";
import { kitDoc, writeKitFiles } from "../kits/testing/kit-files.ts";
import { writeProfileFiles } from "../profiles/testing/profile-files.ts";
import { makeTestApp } from "../test/helpers.ts";

/** Plan Task 10: `/api/kits` and the effective view with sources (spec §7.2, §13.3). Needs Postgres. */

let t: Awaited<ReturnType<typeof makeTestApp>>;
let cookie: string;
const ACME_VALUE = "ghp_ACME-KIT-ROUTE-VALUE-91x";
const PERSONAL_VALUE = "ghp_PERSONAL-KIT-ROUTE-VALUE-27q";
/** The value scan: every response body of these tests. */
const bodies: string[] = [];

beforeAll(async () => {
  t = await makeTestApp();
  cookie = (await t.signUpUser({ handle: "or" })).cookie;
  for (const [key, displayName, value] of [
    ["acme-bot-token", "Acme bot", ACME_VALUE],
    ["personal-token", "Personal", PERSONAL_VALUE],
  ] as const) {
    const r = await call("POST", "/api/secrets", { key, displayName, value });
    expect(r.statusCode).toBe(201);
  }
});
afterAll(async () => {
  // The value scan (I7 AC 6, extended to /api/kits* and the effective view): no body carries a secret value.
  expect(bodies.length).toBeGreaterThan(10);
  for (const b of bodies) {
    expect(b).not.toContain(ACME_VALUE);
    expect(b).not.toContain(PERSONAL_VALUE);
  }
  await t.close();
});

const call = async (
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  url: string,
  payload?: object,
) => {
  const r = await t.app.inject({
    method,
    url,
    headers: { cookie },
    ...(payload ? { payload } : {}),
  });
  bodies.push(r.body);
  return r;
};
/** A kit document's stored text; null when absent. */
const doc = async (name: string, file: string) =>
  (await kitDoc(t.app.db, name, file))?.content ?? null;
/** A hand edit of a kit's documents, past the index's checks. */
const setDocs = (name: string, files: Record<string, string | null>) =>
  writeKitFiles(t.app.db, t.brownieHome, name, files);
const hashes = async (name: string): Promise<Record<string, string | null>> =>
  Object.fromEntries(
    (await call("GET", `/api/kits/${name}`))
      .json()
      .kit.files.map((f: { file: string; hash: string | null }) => [f.file, f.hash]),
  );
/** A kit created through the API with its kit.yaml written through the PUT. */
const kit = async (name: string, yaml: string) => {
  expect((await call("POST", "/api/kits", { name })).statusCode).toBe(201);
  const h = await hashes(name);
  const r = await call("PUT", `/api/kits/${name}/files`, {
    files: { "kit.yaml": { content: yaml, baseHash: h["kit.yaml"] } },
  });
  expect(r.statusCode).toBe(200);
};

test("every route requires a signed-in user (401 before validation)", async () => {
  for (const [method, url] of [
    ["GET", "/api/kits"],
    ["POST", "/api/kits"],
    ["GET", "/api/kits/acme"],
    ["PUT", "/api/kits/acme/files"],
    ["DELETE", "/api/kits/acme"],
  ] as const)
    expect((await t.app.inject({ method, url, payload: {} })).statusCode).toBe(401);
});

test("the route table has exactly the seven kit routes: no rename, no PATCH, no single-file PUT", async () => {
  // printRoutes draws a tree: the /api/kits node and the indented nodes under it, as "METHOD path" pairs.
  const lines = t.app.printRoutes({ commonPrefix: false }).split("\n");
  const start = lines.findIndex((l) => /── \/api\/kits\b/.test(l));
  expect(start).toBeGreaterThanOrEqual(0);
  const subtree = [lines[start] as string];
  for (const l of lines.slice(start + 1)) {
    if (!l.startsWith("│ ")) break;
    subtree.push(l);
  }
  const pairs: string[] = [];
  const stack: string[] = [];
  for (const l of subtree) {
    const m = l.match(/^((?:│ {3}| {4})*)[├└]── (\S+) \(([^)]*)\)/);
    if (!m) continue;
    const depth = (m[1] as string).length / 4;
    stack.length = depth;
    stack[depth] = m[2] as string;
    const full = stack.join("").replace(/\/\//g, "/");
    for (const method of (m[3] as string).split(", "))
      if (method !== "HEAD") pairs.push(`${method} ${full}`);
  }
  expect(pairs.sort()).toEqual(
    [
      "GET /api/kits",
      "POST /api/kits",
      "GET /api/kits/:name",
      "PUT /api/kits/:name/files",
      "DELETE /api/kits/:name",
      "GET /api/kits/:name/export",
      "POST /api/kits/import",
    ].sort(),
  );
  expect((await call("PATCH", "/api/kits/default", { name: "x" })).statusCode).toBe(404);
  expect(
    (await call("PUT", "/api/kits/default/files/kit.yaml", { content: "", baseHash: null }))
      .statusCode,
  ).toBe(404);
});

test("list (default first), create 201, detail; a name anywhere but create is Unknown field.", async () => {
  const created = await call("POST", "/api/kits", {
    name: "zeta",
    displayName: "Zeta",
    description: "Last by name.",
  });
  expect(created.statusCode).toBe(201);
  expect(created.json().kit).toMatchObject({ name: "zeta", displayName: "Zeta", valid: true });
  expect((await call("POST", "/api/kits", { name: "alpha", from: "zeta" })).statusCode).toBe(201);

  const list = await call("GET", "/api/kits");
  expect(list.statusCode).toBe(200);
  const kits = list.json().kits as { name: string }[];
  expect(kits[0]).toMatchObject({
    name: "default",
    valid: true,
    issues: 0,
    carriedBy: { agents: expect.any(Number), profiles: expect.any(Number) },
  });
  const names = kits.map((k) => k.name);
  expect(names.indexOf("alpha")).toBeLessThan(names.indexOf("zeta"));

  const detail = await call("GET", "/api/kits/zeta");
  expect(detail.statusCode).toBe(200);
  expect(detail.json().kit).toMatchObject({
    name: "zeta",
    description: "Last by name.",
    carriers: { agents: [], profiles: [] },
    bundledSkills: [],
  });
  expect((await call("GET", "/api/kits/ghost")).statusCode).toBe(404);

  const unknown = await call("POST", "/api/kits", { name: "beta", rename: "x" });
  expect(unknown.statusCode).toBe(400);
  expect(unknown.json().error.fields.rename).toBe("Unknown field.");
  const h = await hashes("zeta");
  const renamed = await call("PUT", "/api/kits/zeta/files", {
    name: "omega",
    files: { "kit.yaml": { content: "description: x\n", baseHash: h["kit.yaml"] } },
  });
  expect(renamed.statusCode).toBe(400);
  expect(renamed.json().error.fields.name).toBe("Unknown field.");
  const inner = await call("PUT", "/api/kits/zeta/files", {
    files: { "kit.yaml": { content: "description: x\n", baseHash: h["kit.yaml"], name: "o" } },
  });
  expect(inner.statusCode).toBe(400);
  const badFile = await call("PUT", "/api/kits/zeta/files", {
    files: { "AGENTS.md": { content: "# x\n", baseHash: null } },
  });
  expect(badFile.statusCode).toBe(400);
  expect(await doc("zeta", "AGENTS.md")).toBeNull();
});

test("PUT files is atomic: an invalid file writes none; a stale baseHash is the stale copy and writes none", async () => {
  expect((await call("POST", "/api/kits", { name: "atom" })).statusCode).toBe(201);
  const before = await doc("atom", "kit.yaml");
  const h = await hashes("atom");

  // kit.yaml is fine; mcp.json maps a tier-1 env name: refused, and kit.yaml is not written either.
  const invalid = await call("PUT", "/api/kits/atom/files", {
    files: {
      "kit.yaml": { content: "description: Changed.\n", baseHash: h["kit.yaml"] },
      "mcp.json": {
        content: JSON.stringify({ mcpServers: { s: { command: "x", env: { PATH: "/x" } } } }),
        baseHash: null,
      },
    },
  });
  expect(invalid.statusCode).toBe(400);
  expect(invalid.json().error.code).toBe("invalid_config");
  expect(await doc("atom", "kit.yaml")).toBe(before);
  expect(await doc("atom", "mcp.json")).toBeNull();

  // mcp.json's baseHash is stale (it says absent... but one appeared): the stale copy, nothing written.
  await setDocs("atom", { "mcp.json": '{"mcpServers":{}}\n' });
  const stale = await call("PUT", "/api/kits/atom/files", {
    files: {
      "kit.yaml": { content: "description: Changed.\n", baseHash: h["kit.yaml"] },
      "mcp.json": { content: '{"mcpServers":{"a":{"command":"a"}}}', baseHash: null },
    },
  });
  expect(stale.statusCode).toBe(409);
  expect(stale.json().error).toMatchObject({ code: "config_stale", message: CONFIG_STALE });
  expect(await doc("atom", "kit.yaml")).toBe(before);
  expect(await doc("atom", "mcp.json")).toBe('{"mcpServers":{}}\n');

  // Both current: both written, and the response is the kit's detail.
  const h2 = await hashes("atom");
  const ok = await call("PUT", "/api/kits/atom/files", {
    files: {
      "kit.yaml": { content: "description: Changed.\n", baseHash: h2["kit.yaml"] },
      "mcp.json": { content: '{"mcpServers":{"a":{"command":"a"}}}', baseHash: h2["mcp.json"] },
    },
  });
  expect(ok.statusCode).toBe(200);
  expect(ok.json().kit).toMatchObject({ name: "atom", description: "Changed.", valid: true });
  expect(await doc("atom", "kit.yaml")).toBe("description: Changed.\n");
  expect(await doc("atom", "mcp.json")).toContain('"a"');
});

test("DELETE: default is a 400; a carried kit is 409 kit_in_use with the archived carrier marked; a free one 204", async () => {
  const def = await call("DELETE", "/api/kits/default");
  expect(def.statusCode).toBe(400);
  expect(def.json().error.message).toBe("The default kit can't be deleted.");

  expect((await call("POST", "/api/kits", { name: "carried" })).statusCode).toBe(201);
  const old = await t.seedAgent({ handle: "old-carrier", yaml: { kits: ["carried"] } });
  await t.sql`update agents set archived_at = now() where id = ${old.id}`;
  const busy = await call("DELETE", "/api/kits/carried");
  expect(busy.statusCode).toBe(409);
  expect(busy.json().error).toMatchObject({
    code: "kit_in_use",
    agents: [{ handle: "old-carrier", archived: true }],
    profiles: [],
  });
  expect(await doc("carried", "kit.yaml")).not.toBeNull();

  expect((await call("POST", "/api/kits", { name: "free" })).statusCode).toBe(201);
  expect((await call("DELETE", "/api/kits/free")).statusCode).toBe(204);
  expect(await doc("free", "kit.yaml")).toBeNull();
  expect((await call("DELETE", "/api/kits/free")).statusCode).toBe(404);
});

type Src = { kind: string; name?: string };
type EnvEntry = {
  key: string;
  value: { kind: string; key?: string; displayName?: string | null; value?: string };
  source: Src;
  overridden: { source: Src; value: unknown }[];
  missing?: string;
};

test("done-when 2 (server): GH_TOKEN from kit acme overrides kit github; secrets show key and display name only", async () => {
  await kit("github", "secrets:\n  GH_TOKEN: personal-token\nenv:\n  GH_HOST: github.com\n");
  await kit("acme", "secrets:\n  GH_TOKEN: acme-bot-token\n");
  await t.seedAgent({ handle: "acme-dev", yaml: { kits: ["github", "acme"], env: { MINE: "1" } } });
  const r = await call("GET", `/api/agents/${await t.refOf("acme-dev")}/config`);
  expect(r.statusCode).toBe(200);
  const caps = r.json().capabilities;
  expect(caps.kits).toEqual([
    { name: "default", source: { kind: "default" } },
    { name: "github", source: { kind: "kit", name: "github" } },
    { name: "acme", source: { kind: "kit", name: "acme" } },
  ]);
  const env = caps.env as EnvEntry[];
  expect(env.find((e) => e.key === "GH_TOKEN")).toEqual({
    key: "GH_TOKEN",
    value: { kind: "secret", key: "acme-bot-token", displayName: "Acme bot" },
    source: { kind: "kit", name: "acme" },
    overridden: [
      {
        source: { kind: "kit", name: "github" },
        value: { kind: "secret", key: "personal-token", displayName: "Personal" },
      },
    ],
  });
  expect(env.find((e) => e.key === "GH_HOST")).toMatchObject({
    value: { kind: "literal", value: "github.com" },
    source: { kind: "kit", name: "github" },
    overridden: [],
  });
  expect(env.find((e) => e.key === "MINE")).toMatchObject({ source: { kind: "own" } });
  // The run settings still resolve.
  expect(r.json().effective).not.toBeNull();
});

test("a kit missing from an agent's list: the view marks it missing and doesn't throw; a missing secret is marked", async () => {
  await kit("lost", "env:\n  LOST: here\n");
  await t.seedAgent({ handle: "lost-dev", yaml: { kits: ["lost", "ghost"] } });
  // A hand edit: kit.yaml maps a key the vault doesn't hold (a scan warns; the write would refuse).
  await setDocs("lost", { "kit.yaml": "secrets:\n  NOPE_TOKEN: no-such-key\n" });
  const r = await call("GET", `/api/agents/${await t.refOf("lost-dev")}/config`);
  expect(r.statusCode).toBe(200);
  const caps = r.json().capabilities;
  expect(caps.kits).toEqual([
    { name: "default", source: { kind: "default" } },
    { name: "lost", source: { kind: "kit", name: "lost" } },
    { name: "ghost", source: { kind: "kit", name: "ghost" }, missing: "kit" },
  ]);
  expect((caps.env as EnvEntry[]).find((e) => e.key === "NOPE_TOKEN")).toEqual({
    key: "NOPE_TOKEN",
    value: { kind: "secret", key: "no-such-key", displayName: null },
    source: { kind: "kit", name: "lost" },
    overridden: [],
    missing: "secret",
  });
  // The start would fail closed on the missing kit: no run settings, but Configure has its view.
  expect(r.json().effective).toBeNull();

  // An invalid kit is marked the same way.
  await setDocs("lost", { "kit.yaml": "env: [\n" });
  const inv = await call("GET", `/api/agents/${await t.refOf("lost-dev")}/config`);
  expect(inv.statusCode).toBe(200);
  expect(inv.json().capabilities.kits[1]).toEqual({
    name: "lost",
    source: { kind: "kit", name: "lost" },
    missing: "kit",
  });
});

test("the profile detail carries the same view, with the default kit as its first layer", async () => {
  await kit("prof-kit", "secrets:\n  GH_TOKEN: personal-token\n");
  await setDocs("default", {
    "kit.yaml": "description: Every agent carries this kit first.\nenv:\n  TEAM_WIDE: enabled\n",
  });
  await writeProfileFiles(t.app.db, t.brownieHome, "reviewer", {
    "profile.yaml":
      "description: Reviews.\nharness: claude\nrunner: this-machine-docker\nkits: [prof-kit]\nsecrets:\n  GH_TOKEN: acme-bot-token\n",
    "AGENTS.md": "# reviewer\n",
  });
  const r = await call("GET", "/api/profiles/reviewer");
  expect(r.statusCode).toBe(200);
  const caps = r.json().profile.capabilities;
  expect(caps.kits.map((k: { name: string }) => k.name)).toEqual(["default", "prof-kit"]);
  const env = caps.env as EnvEntry[];
  expect(env.find((e) => e.key === "TEAM_WIDE")).toMatchObject({
    source: { kind: "default" },
  });
  expect(env.find((e) => e.key === "GH_TOKEN")).toMatchObject({
    value: { kind: "secret", key: "acme-bot-token", displayName: "Acme bot" },
    source: { kind: "own" },
    overridden: [{ source: { kind: "kit", name: "prof-kit" } }],
  });
  await setDocs("default", { "kit.yaml": "description: Every agent carries this kit first.\n" });
});
