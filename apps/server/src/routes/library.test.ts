import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { schema } from "@brownie/db";
import type { ServerMessage } from "@brownie/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, test } from "vitest";
import { makeFixtureRepo } from "../library/testing/fixture-repo.ts";
import { mcpCall } from "../mcp/testing/mcp-client.ts";
import { makeTestApp, signUp } from "../test/helpers.ts";

/** I5 §9, §11.1: the Library REST surface, human session only. */
let h: Awaited<ReturnType<typeof makeTestApp>>;
let or: Awaited<ReturnType<typeof signUp>>;
let tmp: string;
let frames: ServerMessage[];

const md = (name: string, extra = "") =>
  `---\nname: ${name}\ndescription: about ${name}\n${extra}---\n# ${name}\n`;

beforeEach(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "bwn-libroutes-"));
  h = await makeTestApp({ env: { BROWNIE_GITHUB_URL: `file://${tmp}/gh` } });
  or = await signUp(h.app, { handle: "or" });
  frames = [];
  h.app.bus.subscribeAll((m) => frames.push(m));
  const tdd = path.join(h.hostSkillsDir, "tdd");
  mkdirSync(tdd);
  writeFileSync(path.join(tdd, "SKILL.md"), md("tdd"));
  writeFileSync(path.join(tdd, "notes.txt"), "plain notes\n");
  writeFileSync(path.join(tdd, "blob.bin"), Buffer.from([0, 1, 2, 3]));
  writeFileSync(path.join(tmp, "outside.txt"), "outside\n");
  symlinkSync(path.join(tmp, "outside.txt"), path.join(tdd, "link.txt"));
  writeFileSync(path.join(tdd, "run.sh"), "#!/bin/sh\n");
  chmodSync(path.join(tdd, "run.sh"), 0o755);
});
afterEach(() => h.close());

const call = (method: "GET" | "POST" | "DELETE", url: string, payload?: object) =>
  h.app.inject({
    method,
    url,
    headers: { cookie: or.cookie },
    ...(payload ? { payload } : {}),
  });
const libraryChanges = () => frames.filter((f) => f.type === "library_changed").length;

/** A folder source of two skills outside Brownie's folders. */
function folderOfSkills() {
  const root = path.join(tmp, "skills-folder");
  for (const n of ["alpha", "beta"]) {
    mkdirSync(path.join(root, n), { recursive: true });
    writeFileSync(path.join(root, n, "SKILL.md"), md(n));
  }
  return root;
}

const ID = "11111111-1111-4111-8111-111111111111";
const ROUTES: Array<["GET" | "POST" | "DELETE", string, object?]> = [
  ["GET", "/api/library/skills"],
  ["GET", "/api/library/skills/host/tdd"],
  ["GET", "/api/library/skills/host/tdd/list?path="],
  ["GET", "/api/library/skills/host/tdd/file?path=SKILL.md"],
  ["GET", "/api/library/skills/host/tdd/raw?path=notes.txt"],
  ["GET", `/api/library/sources/${ID}`],
  ["POST", "/api/library/sources/preview", { kind: "folder", path: "/tmp/x" }],
  ["POST", "/api/library/sources", { kind: "folder", path: "/tmp/x", skills: ["a"] }],
  ["POST", `/api/library/sources/${ID}/find`],
  ["POST", `/api/library/sources/${ID}/add`, { skills: ["a"] }],
  ["POST", `/api/library/sources/${ID}/check`],
  ["POST", `/api/library/sources/${ID}/update`, { commit: "a".repeat(40) }],
  ["POST", `/api/library/sources/${ID}/fetch`],
  ["POST", `/api/library/sources/${ID}/restore`],
  ["POST", "/api/library/check"],
  ["DELETE", `/api/library/sources/${ID}`],
];

test.each(ROUTES)(
  "%s %s: no session and an agent token both get 401",
  async (method, url, payload) => {
    const lead = await h.seedAgent({ handle: "lead" });
    const { token } = h.app.agentTokens.mint(lead.id);
    const anon = await h.app.inject({ method, url, ...(payload ? { payload } : {}) });
    expect(anon.statusCode).toBe(401);
    const agent = await h.app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${token}` },
      ...(payload ? { payload } : {}),
    });
    expect(agent.statusCode).toBe(401);
  },
);

test("the Brownie MCP server lists no Library tool to an agent", async () => {
  const lead = await h.seedAgent({ handle: "lead" });
  const { token } = h.app.agentTokens.mint(lead.id);
  const r = await mcpCall(`http://127.0.0.1:${h.app.agentListener.port}`, token, "tools/list", {});
  const names = (r.json.result.tools as { name: string }[]).map((t) => t.name);
  expect(names.length).toBeGreaterThan(0);
  expect(names.filter((n) => /librar|skill|source/.test(n))).toEqual([]);
});

test("GET /api/library/skills lists the host group with descriptions and the host dir", async () => {
  const r = await call("GET", "/api/library/skills");
  expect(r.statusCode).toBe(200);
  const body = r.json();
  expect(body.hostDir).toBe(h.config.hostClaudeDir);
  expect(path.join(body.hostDir, "skills")).toBe(h.hostSkillsDir);
  expect(body.groups[0]).toMatchObject({
    group: "host",
    kind: "host",
    skills: [
      { name: "tdd", description: "about tdd", state: "ok", usedBy: { profiles: 0, agents: 0 } },
    ],
  });
});

test("a skill's detail carries its frontmatter, users and file counts", async () => {
  const r = await call("GET", "/api/library/skills/host/tdd");
  expect(r.statusCode).toBe(200);
  const d = r.json();
  expect(d.frontmatter).toContainEqual({ key: "name", value: "tdd" });
  expect(d.users).toEqual({ agents: [], profiles: [], kits: [] });
  expect(d.files.total).toBeGreaterThanOrEqual(3);
  expect(d.files.shown).toBe(d.files.total);
  expect((await call("GET", "/api/library/skills/host/nope")).statusCode).toBe(404);
});

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const SVG_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox; frame-ancestors 'none'";
const skillUrl = (kind: "list" | "file" | "raw", p: string, group = "host", name = "tdd") =>
  `/api/library/skills/${group}/${name}/${kind}?path=${encodeURIComponent(p)}`;

function addMedia() {
  const tdd = path.join(h.hostSkillsDir, "tdd");
  writeFileSync(path.join(tdd, "pic.png"), PNG);
  writeFileSync(path.join(tdd, "logo.svg"), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  writeFileSync(path.join(tdd, "page.html"), "<script>alert(1)</script>");
  symlinkSync("/etc", path.join(tdd, "link-out"));
  mkdirSync(path.join(tdd, ".git"));
  writeFileSync(path.join(tdd, ".git", "config"), "[core]\n");
}

test("list at the root answers 200 with a FolderListing", async () => {
  const r = await call("GET", skillUrl("list", ""));
  expect(r.statusCode).toBe(200);
  const l = r.json();
  expect(l.path).toBe("");
  expect(l.total).toBe(l.entries.length);
  expect(l.entries).toContainEqual(expect.objectContaining({ name: "SKILL.md", kind: "file" }));
});

test("list at the root never marks executables: the drive's API carries no mode", async () => {
  const l = (await call("GET", skillUrl("list", ""))).json();
  expect(l.entries).toContainEqual(expect.objectContaining({ name: "run.sh", executable: false }));
  expect(l.entries).toContainEqual(
    expect.objectContaining({ name: "SKILL.md", executable: false }),
  );
});

test("list at the root leaves out links", async () => {
  addMedia();
  const l = (await call("GET", skillUrl("list", ""))).json();
  const names = l.entries.map((e: { name: string }) => e.name);
  expect(names).not.toContain("link.txt");
  expect(names).not.toContain("link-out");
  expect(names).not.toContain(".git");
});

test("file returns the OpenFile shape, not { path, text }", async () => {
  const r = await call("GET", skillUrl("file", "SKILL.md"));
  expect(r.statusCode).toBe(200);
  const f = r.json();
  expect(f.view.kind).toBe("text");
  expect(f.view.content).toContain("# tdd");
  expect(f.text).toBeUndefined();
});

test("raw serves an image inline at its sniffed type with the exact bytes", async () => {
  addMedia();
  const r = await call("GET", skillUrl("raw", "pic.png"));
  expect(r.statusCode).toBe(200);
  expect(r.headers["content-type"]).toBe("image/png");
  expect(r.headers["content-disposition"]).toMatch(/^inline;/);
  expect(r.headers["x-content-type-options"]).toBe("nosniff");
  expect(r.headers["content-security-policy"]).toBe(
    "default-src 'none'; sandbox; frame-ancestors 'none'",
  );
  expect(r.headers["cache-control"]).toBe("private, no-store");
  expect(r.headers["content-length"]).toBe(String(PNG.length));
  expect(r.rawPayload.equals(PNG)).toBe(true);
});

test("raw serves an SVG inline under the SVG CSP", async () => {
  addMedia();
  const r = await call("GET", skillUrl("raw", "logo.svg"));
  expect(r.statusCode).toBe(200);
  expect(r.headers["content-type"]).toBe("image/svg+xml");
  expect(r.headers["content-disposition"]).toMatch(/^inline;/);
  expect(r.headers["content-security-policy"]).toBe(SVG_CSP);
  expect(r.headers["x-content-type-options"]).toBe("nosniff");
  expect(r.headers["cache-control"]).toBe("private, no-store");
});

test("raw serves an SVG on download=1 as an octet-stream attachment under the default CSP", async () => {
  addMedia();
  const r = await call("GET", `${skillUrl("raw", "logo.svg")}&download=1`);
  expect(r.statusCode).toBe(200);
  expect(r.headers["content-type"]).toBe("application/octet-stream");
  expect(r.headers["content-disposition"]).toMatch(/^attachment;/);
  expect(r.headers["content-security-policy"]).toBe(
    "default-src 'none'; sandbox; frame-ancestors 'none'",
  );
  expect(r.headers["x-content-type-options"]).toBe("nosniff");
  expect(r.headers["cache-control"]).toBe("private, no-store");
});

test("raw serves an image on download=1 as an octet-stream attachment", async () => {
  addMedia();
  const r = await call("GET", `${skillUrl("raw", "pic.png")}&download=1`);
  expect(r.statusCode).toBe(200);
  expect(r.headers["content-type"]).toBe("application/octet-stream");
  expect(r.headers["content-disposition"]).toMatch(/^attachment;/);
  expect(r.headers["x-content-type-options"]).toBe("nosniff");
  expect(r.headers["cache-control"]).toBe("private, no-store");
  expect(r.headers["content-security-policy"]).toBe(
    "default-src 'none'; sandbox; frame-ancestors 'none'",
  );
  expect(r.rawPayload.equals(PNG)).toBe(true);
});

test("raw never serves html as html", async () => {
  addMedia();
  const r = await call("GET", skillUrl("raw", "page.html"));
  expect(r.headers["content-type"]).toBe("application/octet-stream");
  expect(r.headers["content-disposition"]).toMatch(/^attachment;/);
  expect(r.headers["content-length"]).toBe(String("<script>alert(1)</script>".length));
});

test("raw names the attachment with an ASCII fallback and the original in filename*", async () => {
  writeFileSync(path.join(h.hostSkillsDir, "tdd", "caf\u00e9.bin"), Buffer.from([0, 1]));
  const r = await call("GET", skillUrl("raw", "caf\u00e9.bin"));
  expect(r.headers["content-disposition"]).toBe(
    "attachment; filename=\"caf_.bin\"; filename*=UTF-8''caf%C3%A9.bin",
  );
});

const KINDS = ["list", "file", "raw"] as const;
test.each(KINDS.flatMap((k) => ["link-out/passwd", ".git/config"].map((p) => [k, p] as const)))(
  "%s %s is a 404 path_not_found",
  async (kind, p) => {
    addMedia();
    const r = await call("GET", skillUrl(kind, p));
    expect(r.statusCode).toBe(404);
    expect(r.json().error.code).toBe("path_not_found");
    expect(r.body).not.toContain("root:");
  },
);

test.each(KINDS)("%s ../x is a 400 invalid_path", async (kind) => {
  const r = await call("GET", skillUrl(kind, "../x"));
  expect(r.statusCode).toBe(400);
  expect(r.json().error.code).toBe("invalid_path");
});

test.each(KINDS)("%s of an unknown skill is a 404 skill_not_found", async (kind) => {
  const r = await call("GET", skillUrl(kind, "", "host", "nope"));
  expect(r.statusCode).toBe(404);
  expect(r.json().error.code).toBe("skill_not_found");
});

test("detail of an unknown skill is a 404 skill_not_found", async () => {
  const r = await call("GET", "/api/library/skills/host/nope");
  expect(r.statusCode).toBe(404);
  expect(r.json().error.code).toBe("skill_not_found");
});

test.each(KINDS)(
  "%s of a source skill picked through a link is a 409 skill_unavailable",
  async (kind) => {
    const root = path.join(tmp, "linked-src");
    mkdirSync(path.join(root, "x"), { recursive: true });
    writeFileSync(path.join(root, "x", "SKILL.md"), md("x"));
    const added = await call("POST", "/api/library/sources", {
      kind: "folder",
      path: root,
      skills: ["x"],
    });
    expect(added.statusCode).toBe(201);
    // The picked folder is swapped for a link after it was added.
    mkdirSync(path.join(tmp, "elsewhere"));
    writeFileSync(path.join(tmp, "elsewhere", "SKILL.md"), md("x"));
    writeFileSync(path.join(tmp, "elsewhere", "secret.txt"), "TOPSECRET");
    await rm(path.join(root, "x"), { recursive: true });
    symlinkSync(path.join(tmp, "elsewhere"), path.join(root, "x"));
    const group = `source:${added.json().id}`;
    const r = await call("GET", skillUrl(kind, "secret.txt", group, "x"));
    expect(r.statusCode).toBe(409);
    expect(r.json().error.code).toBe("skill_unavailable");
    expect(r.body).not.toContain("TOPSECRET");
  },
);

/** A folder source with one picked skill "x" (SKILL.md and secret.txt), added through the route. */
async function addSourceSkill() {
  const root = path.join(tmp, "gone-src");
  mkdirSync(path.join(root, "x"), { recursive: true });
  writeFileSync(path.join(root, "x", "SKILL.md"), md("x"));
  writeFileSync(path.join(root, "x", "secret.txt"), "TOPSECRET");
  const added = await call("POST", "/api/library/sources", {
    kind: "folder",
    path: root,
    skills: ["x"],
  });
  expect(added.statusCode).toBe(201);
  return { root, group: `source:${added.json().id}` };
}

test.each(KINDS)(
  "%s of a source skill whose folder was removed is a 409 skill_unavailable with no file bytes",
  async (kind) => {
    const { root, group } = await addSourceSkill();
    await rm(path.join(root, "x"), { recursive: true });
    const r = await call("GET", skillUrl(kind, kind === "list" ? "" : "secret.txt", group, "x"));
    expect(r.statusCode).toBe(409);
    expect(r.json().error.code).toBe("skill_unavailable");
    expect(r.body).not.toContain("TOPSECRET");
    expect(r.body).not.toContain("# x");
  },
);

test("the detail of a source skill picked through a link is 200 with no files and no frontmatter", async () => {
  const { root, group } = await addSourceSkill();
  mkdirSync(path.join(tmp, "elsewhere"));
  writeFileSync(path.join(tmp, "elsewhere", "SKILL.md"), md("x"));
  await rm(path.join(root, "x"), { recursive: true });
  symlinkSync(path.join(tmp, "elsewhere"), path.join(root, "x"));
  const r = await call("GET", `/api/library/skills/${group}/x`);
  expect(r.statusCode).toBe(200);
  const d = r.json();
  expect(d.state).toBe("unusable");
  expect(d.files).toEqual({ shown: 0, total: 0 });
  expect(d.frontmatter).toEqual([]);
  expect(r.body).not.toContain("about x");
});

test("adding a folder source lists it, publishes library_changed and survives a 409 on a taken name", async () => {
  const root = folderOfSkills();
  const preview = await call("POST", "/api/library/sources/preview", {
    kind: "folder",
    path: root,
  });
  expect(preview.json().found.map((f: { name: string }) => f.name)).toEqual(["alpha", "beta"]);
  const before = libraryChanges();
  const added = await call("POST", "/api/library/sources", {
    kind: "folder",
    path: root,
    skills: ["alpha"],
  });
  expect(added.statusCode).toBe(201);
  expect(libraryChanges()).toBeGreaterThan(before);
  const id = added.json().id as string;

  const list = (await call("GET", "/api/library/skills")).json();
  expect(list.groups.find((g: { group: string }) => g.group === `source:${id}`)).toMatchObject({
    kind: "source",
    source: { id, kind: "folder", skillCount: 1 },
    skills: [{ name: "alpha", state: "ok" }],
  });
  expect((await call("GET", `/api/library/sources/${id}`)).json()).toMatchObject({
    id,
    skills: ["alpha"],
    update: null,
  });

  // Find more skills at the same folder, then add the other one.
  const more = await call("POST", `/api/library/sources/${id}/find`);
  expect(more.json().found).toContainEqual(
    expect.objectContaining({ name: "beta", pickable: true }),
  );
  const grown = await call("POST", `/api/library/sources/${id}/add`, { skills: ["beta"] });
  expect(grown.json().skills).toEqual(["alpha", "beta"]);

  const again = await call("POST", "/api/library/sources", {
    kind: "folder",
    path: root,
    skills: ["alpha"],
  });
  expect(again.statusCode).toBe(409);
});

test("a folder that is Brownie's own is refused with a field error", async () => {
  const r = await call("POST", "/api/library/sources/preview", {
    kind: "folder",
    path: h.brownieHome,
  });
  expect(r.statusCode).toBe(400);
  expect(r.json().error.fields.path).toEqual(expect.any(String));
});

test("removing a source answers undoUntil and publishes; Undo restores it, then it expires", async () => {
  const root = folderOfSkills();
  const id = (
    await call("POST", "/api/library/sources", { kind: "folder", path: root, skills: ["alpha"] })
  ).json().id as string;
  const before = libraryChanges();
  const removed = await call("DELETE", `/api/library/sources/${id}`);
  expect(removed.statusCode).toBe(200);
  expect(Date.parse(removed.json().undoUntil)).toBeGreaterThan(Date.now());
  expect(libraryChanges()).toBeGreaterThan(before);
  expect((await call("GET", `/api/library/sources/${id}`)).statusCode).toBe(404);

  const restored = await call("POST", `/api/library/sources/${id}/restore`);
  expect(restored.statusCode).toBe(200);
  expect(restored.json().id).toBe(id);
  expect((await call("GET", `/api/library/sources/${id}`)).statusCode).toBe(200);

  await call("DELETE", `/api/library/sources/${id}`);
  await h.db
    .update(schema.skillSources)
    .set({ deletedAt: new Date(Date.now() - 60_000) })
    .where(eq(schema.skillSources.id, id));
  const late = await call("POST", `/api/library/sources/${id}/restore`);
  expect(late.statusCode).toBe(409);
  expect(late.json().error.code).toBe("undo_over");
});

test("a GitHub source: add, check finds a newer commit with its update view, update repins", async () => {
  const repo = path.join(tmp, "gh", "acme", "x.git");
  const first = { "tdd2/SKILL.md": md("tdd2") };
  const { shas } = await makeFixtureRepo(repo, {
    commits: [first, { ...first, "tdd2/SKILL.md": md("tdd2", "x: 1\n") }],
    branches: { old: 0 },
  });
  const p = await call("POST", "/api/library/sources/preview", {
    kind: "github",
    repo: "acme/x",
    branch: "old",
  });
  expect(p.statusCode).toBe(200);
  expect(p.json().commit).toBe(shas[0]);
  const added = await call("POST", "/api/library/sources", {
    kind: "github",
    previewId: p.json().previewId,
    skills: ["tdd2"],
  });
  expect(added.statusCode).toBe(201);
  const id = added.json().id as string;
  await h.db
    .update(schema.skillSources)
    .set({ branch: "main" })
    .where(eq(schema.skillSources.id, id));

  // Check all answers 202 at once; the result arrives as library_changed.
  const before = libraryChanges();
  const all = await call("POST", "/api/library/check");
  expect(all.statusCode).toBe(202);
  await h.app.skillSources.idle();
  expect(libraryChanges()).toBeGreaterThan(before);

  const view = (await call("GET", `/api/library/sources/${id}`)).json();
  expect(view).toMatchObject({ pin: shas[0], updateCommit: shas[1] });
  expect(view.update).toMatchObject({ from: shas[0], to: shas[1] });
  expect(view.update.changed.map((c: { name: string }) => c.name)).toEqual(["tdd2"]);

  const stale = await call("POST", `/api/library/sources/${id}/update`, { commit: "b".repeat(40) });
  expect(stale.statusCode).toBe(409);
  const updated = await call("POST", `/api/library/sources/${id}/update`, { commit: shas[1] });
  expect(updated.statusCode).toBe(200);
  expect(updated.json()).toMatchObject({ pin: shas[1], updateCommit: null });
});

/** A GitHub source of one skill with a newer commit on `main`; the add and any check happen here, not in the test. */
async function githubSourceWithNewer(repoName: string, skill: string) {
  const repo = path.join(tmp, "gh", "acme", `${repoName}.git`);
  const first = { [`${skill}/SKILL.md`]: md(skill) };
  const { shas } = await makeFixtureRepo(repo, {
    commits: [first, { ...first, [`${skill}/SKILL.md`]: md(skill, "x: 1\n") }],
    branches: { old: 0 },
  });
  const p = await call("POST", "/api/library/sources/preview", {
    kind: "github",
    repo: `acme/${repoName}`,
    branch: "old",
  });
  const added = await call("POST", "/api/library/sources", {
    kind: "github",
    previewId: p.json().previewId,
    skills: [skill],
  });
  const id = added.json().id as string;
  await h.db
    .update(schema.skillSources)
    .set({ branch: "main" })
    .where(eq(schema.skillSources.id, id));
  return { id, shas };
}

// Each case sets up its state, then returns the one call under test: that call must publish library_changed.
test.each([
  [
    "add",
    async () => {
      const root = folderOfSkills();
      return () =>
        call("POST", "/api/library/sources", { kind: "folder", path: root, skills: ["alpha"] });
    },
    201,
  ],
  [
    "update",
    async () => {
      const { id, shas } = await githubSourceWithNewer("upd", "gh-update");
      await call("POST", "/api/library/check");
      await h.app.skillSources.idle();
      return () => call("POST", `/api/library/sources/${id}/update`, { commit: shas[1] });
    },
    200,
  ],
  [
    "fetch",
    async () => {
      const { id } = await githubSourceWithNewer("fch", "gh-fetch");
      return () => call("POST", `/api/library/sources/${id}/fetch`);
    },
    200,
  ],
  [
    "restore",
    async () => {
      const root = folderOfSkills();
      const id = (
        await call("POST", "/api/library/sources", {
          kind: "folder",
          path: root,
          skills: ["alpha"],
        })
      ).json().id as string;
      await call("DELETE", `/api/library/sources/${id}`);
      return () => call("POST", `/api/library/sources/${id}/restore`);
    },
    200,
  ],
] as const)("%s publishes library_changed", async (_name, setup, status) => {
  const act = await setup();
  await h.app.skillSources.idle();
  const before = libraryChanges();
  const r = await act();
  await h.app.skillSources.idle();
  expect(r.statusCode).toBe(status);
  expect(libraryChanges()).toBeGreaterThan(before);
});

test("a failed background GitHub add removes the row and the frame names the repo", async () => {
  const repo = path.join(tmp, "gh", "acme", "y.git");
  await makeFixtureRepo(repo, { commits: [{ "s/SKILL.md": md("s") }] });
  const p = await call("POST", "/api/library/sources/preview", { kind: "github", repo: "acme/y" });
  const previewId = p.json().previewId as string;
  // A swept preview makes the add re-fetch in the background; the repo is gone by then.
  await rm(path.join(h.app.skillSources.previewRoot, previewId), { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
  const added = await call("POST", "/api/library/sources", {
    kind: "github",
    previewId,
    skills: ["s"],
  });
  expect(added.statusCode).toBe(202);
  await h.app.skillSources.idle();
  expect(frames).toContainEqual({ type: "library_changed", addFailed: "acme/y" });
  expect(await h.db.select().from(schema.skillSources)).toEqual([]);
});
