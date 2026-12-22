import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "vitest";
import { CONFIG_STALE, ConfigDocuments } from "../config-docs/documents.ts";
import { ApiError, FieldError } from "../errors.ts";
import { createTestDb } from "../test/helpers.ts";
import { seedTestPrincipal } from "../test/principals.ts";
import { agentConfigDir } from "../workspace/paths.ts";
import { WorkspaceError } from "../workspace/safe-fs.ts";
import type { AgentConfigStore } from "./config-store.ts";
import { storedRunner } from "./config-store.ts";
import { testConfigStore } from "./testing/config-agents.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
let t: Awaited<ReturnType<typeof createTestDb>>;
let home: string;
let store: AgentConfigStore;
let seq = 0;
const dir = (ref: string) => agentConfigDir(home, ref);
/** A fresh agent principal: its id owns the documents, its ref names its folder. */
const agent = async () => {
  seq += 1;
  const { id, ref } = await seedTestPrincipal(t.db, "agent", `cfg-${seq}`);
  return { id, ref };
};

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t.close());
beforeEach(async () => {
  home = mkdtempSync(path.join(tmpdir(), "cfg-store-"));
  store = testConfigStore(t.db, home);
  await t.sql`delete from config_documents`;
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

test("write then read round-trips with sha256 hashes; absent documents are null", async () => {
  const a = await agent();
  await store.create(a, {});
  const empty = await store.read(a.ref);
  expect(empty["agent.yaml"]).toEqual({ content: null, hash: null });
  const r = await store.write(a.ref, {
    "agent.yaml": { content: "harness: claude\nrunner: this-machine-docker\n", baseHash: null },
    "persona.md": { content: "# A\n", baseHash: null },
  });
  expect(r["agent.yaml"]).toEqual({
    content: "harness: claude\nrunner: this-machine-docker\n",
    hash: sha("harness: claude\nrunner: this-machine-docker\n"),
  });
  expect(r["settings.json"]).toEqual({ content: null, hash: null });
  expect(await store.read(a.ref)).toEqual(r);
});

test("a write with a stale base hash is refused with the stale message", async () => {
  const a = await agent();
  await store.create(a, {
    "agent.yaml": "harness: claude\nrunner: this-machine-docker\n",
    "persona.md": "one",
  });
  const err = await store
    .write(a.ref, {
      "persona.md": { content: "two", baseHash: sha("one") },
      "agent.yaml": {
        content: "harness: claude\nrunner: this-machine-host\n",
        baseHash: sha("stale"),
      },
    })
    .catch((e) => e);
  expect(err).toBeInstanceOf(ApiError);
  expect(err).toMatchObject({ status: 409, code: "config_stale", message: CONFIG_STALE });
  // Nothing is written, not even the change whose base matched.
  const now = await store.read(a.ref);
  expect(now["persona.md"].content).toBe("one");
  expect(now["agent.yaml"].content).toBe("harness: claude\nrunner: this-machine-docker\n");
  // A null base is stale once the document exists.
  await expect(
    store.write(a.ref, { "persona.md": { content: "three", baseHash: null } }),
  ).rejects.toThrow(CONFIG_STALE);
});

test("an agent's persona is persona.md", async () => {
  const a = await agent();
  await store.create(a, {
    "agent.yaml": "harness: claude\nrunner: this-machine-docker\n",
    "persona.md": "# Reviewer\nYou review.\n",
  });
  const r = await store.parsed(a.ref);
  if ("issues" in r) throw new Error(JSON.stringify(r.issues));
  expect(r.persona).toBe("# Reviewer\nYou review.\n");
  // Stored as the persona.md document of the agent's principal id.
  const docs = await new ConfigDocuments(t.db).read({ kind: "agent", id: a.id });
  expect(docs.get("persona.md")?.content).toBe("# Reviewer\nYou review.\n");
});

test.each([
  ["agent.yaml", { "agent.yaml": "runner: [x" }],
  [
    "settings.json",
    {
      "agent.yaml": "harness: claude\nrunner: this-machine-docker\n",
      "settings.json": "{ not json",
    },
  ],
  [
    "mcp.json",
    { "agent.yaml": "harness: claude\nrunner: this-machine-docker\n", "mcp.json": "[1" },
  ],
  [
    "codex.toml",
    {
      "agent.yaml": "harness: codex\nrunner: this-machine-docker\n",
      "codex.toml": "web_search = ",
    },
  ],
] as const)("a parse error names the document: %s", async (name, docs) => {
  const a = await agent();
  await store.create(a, docs);
  const r = await store.parsed(a.ref);
  expect("issues" in r && r.issues.map((i) => i.file)).toEqual([name]);
});

test("create refuses a linked config/ or agent folder and writes nothing through it", async () => {
  const outside = mkdtempSync(path.join(tmpdir(), "out-"));
  try {
    const a = await agent();
    mkdirSync(path.dirname(dir(a.ref)), { recursive: true });
    symlinkSync(outside, dir(a.ref));
    await expect(
      store.create(a, { "agent.yaml": "harness: claude\nrunner: this-machine-host\n" }),
    ).rejects.toBeInstanceOf(FieldError);
    expect((await store.read(a.ref))["agent.yaml"].content).toBeNull();

    // The agent's folder itself a link: config/ would land outside agents/.
    const b = await agent();
    mkdirSync(path.join(home, "agents"), { recursive: true });
    symlinkSync(outside, path.join(home, "agents", b.ref));
    await expect(
      store.create(b, { "agent.yaml": "harness: claude\nrunner: this-machine-host\n" }),
    ).rejects.toBeInstanceOf(WorkspaceError);
    expect(existsSync(path.join(outside, "config"))).toBe(false);
    expect((await store.read(b.ref))["agent.yaml"].content).toBeNull();
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

test("discard removes the agent's documents and its config/ folder", async () => {
  const a = await agent();
  await store.create(a, { "agent.yaml": "harness: claude\nrunner: this-machine-host\n" });
  await store.discard(a);
  expect((await store.read(a.ref))["agent.yaml"].content).toBeNull();
  expect(existsSync(dir(a.ref))).toBe(false);
});

test("discard refuses a linked agent folder and removes nothing outside agents/", async () => {
  const outside = mkdtempSync(path.join(tmpdir(), "out-"));
  try {
    const b = await agent();
    mkdirSync(path.join(outside, "config", "skills"), { recursive: true });
    writeFileSync(path.join(outside, "config", "skills", "SKILL.md"), "s");
    mkdirSync(path.join(home, "agents"), { recursive: true });
    symlinkSync(outside, path.join(home, "agents", b.ref));
    await expect(store.discard(b)).rejects.toBeInstanceOf(WorkspaceError);
    expect(existsSync(path.join(outside, "config", "skills", "SKILL.md"))).toBe(true);
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

test("parsed returns issues for broken yaml, never throws", async () => {
  const [a, b, c] = [await agent(), await agent(), await agent()];
  await store.create(a, { "agent.yaml": "runner: [x" });
  expect(await store.parsed(a.ref)).toMatchObject({
    issues: [{ severity: "error", file: "agent.yaml" }],
  });
  await store.create(b, {
    "agent.yaml": "harness: claude\nrunner: this-machine-docker\nbogus: 1\n",
  });
  expect(await store.parsed(b.ref)).toMatchObject({ issues: [{ file: "agent.yaml" }] });
  await store.create(c, {});
  expect(await store.parsed(c.ref)).toMatchObject({ issues: [{ file: "agent.yaml" }] });
});

test("an unknown key in agent.yaml: a constant message, its path and line point at the key", async () => {
  const u = await agent();
  await store.create(u, {
    "agent.yaml": "harness: claude\nrunner: this-machine-docker\nchief_of_staff: true\n",
  });
  expect(await store.parsed(u.ref)).toMatchObject({
    issues: [{ file: "agent.yaml", message: "Unknown field.", path: "chief_of_staff", line: 3 }],
  });
});

test.each([
  ["env", "env:\n  sk-proj-AbCdEf123: x\n"],
  ["secrets", "secrets:\n  sk-proj-AbCdEf123: GH\n"],
])("a token as a name in %s: the issue is at the map, never echoing it", async (map, yaml) => {
  const a = await agent();
  await store.create(a, { "agent.yaml": `harness: claude\nrunner: this-machine-docker\n${yaml}` });
  const r = await store.parsed(a.ref);
  const issues = "issues" in r ? r.issues : [];
  expect(issues.length).toBeGreaterThan(0);
  expect(issues.every((i) => i.path === map)).toBe(true);
  expect(JSON.stringify(issues)).not.toContain("AbCdEf123");
});

test("storedRunner reads agent.yaml's runner key alone, leniently: none named or unreadable is null", () => {
  expect(storedRunner("runner: this-machine-host\nbogus: 1\nmodel: 7\n")).toBe("this-machine-host");
  expect(storedRunner("runner: podman\n")).toBe("podman");
  expect(storedRunner("credential: work\n")).toBeNull();
  expect(storedRunner("")).toBeNull();
  expect(storedRunner("runner: [docker\n")).toBeNull();
  expect(storedRunner("runner: 7\n")).toBeNull();
  expect(storedRunner("- a\n")).toBeNull();
  expect(storedRunner(null)).toBeNull();
});

test.each([
  [
    "a bad settings.json beside it",
    { "agent.yaml": "harness: claude\nrunner: this-machine-host\n", "settings.json": "{bad" },
    "this-machine-host",
  ],
  [
    "a stray key and a bad field",
    { "agent.yaml": "harness: claude\nrunner: this-machine-docker\nbogus: 1\nmodel: 7\n" },
    "this-machine-docker",
  ],
  ["no runner key", { "agent.yaml": "credential: work\n" }, undefined],
  ["an empty agent.yaml", { "agent.yaml": "" }, undefined],
  ["a syntax error", { "agent.yaml": "runner: [docker\n" }, undefined],
  ["no agent.yaml", { "persona.md": "x" }, undefined],
] as const)(
  "runnerOf, %s: read from agent.yaml's runner key alone, never a default",
  async (_, docs, want) => {
    const a = await agent();
    await store.create(a, docs);
    expect(await store.runnerOf(a.ref)).toBe(want);
  },
);

test("runnerOf a ref no principal holds is undefined", async () => {
  expect(await store.runnerOf("zzzzzzzz")).toBeUndefined();
});

test("parsed returns yaml, doc and persona for a valid config", async () => {
  const [a, b] = [await agent(), await agent()];
  await store.create(a, {
    "agent.yaml": "harness: claude\nrunner: this-machine-docker\nmodel: opus\n",
    "persona.md": "# Persona\n",
    "settings.json": '{"permissions":{}}',
    "mcp.json": '{"mcpServers":{"x":{}}}',
  });
  const r = await store.parsed(a.ref);
  if ("issues" in r) throw new Error(JSON.stringify(r.issues));
  expect(r.yaml).toMatchObject({ runner: "this-machine-docker", model: "opus" });
  expect(r.doc).toEqual({
    yaml: { harness: "claude", runner: "this-machine-docker", model: "opus" },
    settings: { permissions: {} },
    mcp: { mcpServers: { x: {} } },
  });
  expect(r.persona).toBe("# Persona\n");
  await store.create(b, { "agent.yaml": "harness: claude\nrunner: this-machine-host\n" });
  const pb = await store.parsed(b.ref);
  if ("issues" in pb) throw new Error("issues");
  expect(pb.persona).toBeNull();
  expect(pb.doc.settings).toEqual({});
  expect(pb.doc.mcp).toEqual({ mcpServers: {} });
});

test("all lists every agent with documents by ref, an invalid one as yaml null; maySpawns reads may_spawn alone", async () => {
  expect(await store.all()).toEqual([]);
  const [good, bad] = [await agent(), await agent()];
  await store.create(good, {
    "agent.yaml": "harness: claude\nrunner: this-machine-docker\nmay_spawn: [dev]\n",
  });
  await store.create(bad, {
    "agent.yaml": "runner: this-machine-docker\nmay_spawn: [rev]\nbogus: 1\n",
  });
  const all = await store.all();
  expect(all.map((a) => a.ref).sort()).toEqual([good.ref, bad.ref].sort());
  expect(all.find((a) => a.ref === bad.ref)?.yaml).toBeNull();
  expect(all.find((a) => a.ref === good.ref)?.yaml).toMatchObject({
    runner: "this-machine-docker",
  });
  expect(new Map((await store.maySpawns()).map((m) => [m.ref, m.maySpawn]))).toEqual(
    new Map([
      [good.ref, ["dev"]],
      [bad.ref, ["rev"]],
    ]),
  );
});

test("create claims the folder (folder_exists) and copies skills without following links", async () => {
  const a = await agent();
  const src = mkdtempSync(path.join(tmpdir(), "skills-"));
  mkdirSync(path.join(src, "s1/sub"), { recursive: true });
  writeFileSync(path.join(src, "s1/SKILL.md"), "skill");
  writeFileSync(path.join(src, "s1/sub/x.txt"), "x");
  writeFileSync(path.join(home, "secret"), "PRIVATE");
  symlinkSync(path.join(home, "secret"), path.join(src, "s1/link"));
  await store.create(a, { "persona.md": "p" }, src);
  expect(readFileSync(path.join(dir(a.ref), "skills/s1/SKILL.md"), "utf8")).toBe("skill");
  expect(readFileSync(path.join(dir(a.ref), "skills/s1/sub/x.txt"), "utf8")).toBe("x");
  expect(existsSync(path.join(dir(a.ref), "skills/s1/link"))).toBe(false);
  const err = await store.create(a, {}).catch((e) => e);
  expect(err).toBeInstanceOf(FieldError);
  expect(err).toMatchObject({ status: 409, code: "folder_exists" });
});

const files = (over: Partial<Record<string, string>>) =>
  Object.fromEntries(
    ["agent.yaml", "persona.md", "settings.json", "mcp.json", "codex.toml"].map((f) => [
      f,
      { content: over[f] ?? null },
    ]),
  ) as Parameters<AgentConfigStore["parse"]>[0];
const CODEX_YAML = "harness: codex\nrunner: this-machine-docker\n";

test("a Codex config: codex.toml is the harness-owned file, read into the doc's settings", () => {
  const r = store.parse(
    files({
      "agent.yaml": CODEX_YAML,
      "codex.toml": 'web_search = "disabled"\nforbidden_commands = [["git", "push"]]\n',
    }),
  );
  expect("doc" in r && r.doc.settings).toEqual({
    web_search: "disabled",
    forbidden_commands: [["git", "push"]],
  });
});

test("a Codex config refuses settings.json; a Claude config refuses codex.toml", () => {
  expect(store.parse(files({ "agent.yaml": CODEX_YAML, "settings.json": "{}" }))).toEqual({
    issues: [
      {
        severity: "error",
        file: "settings.json",
        message: "Codex agents don't use settings.json. Their permissions are in codex.toml.",
      },
    ],
  });
  expect(
    store.parse(
      files({ "agent.yaml": "harness: claude\nrunner: this-machine-docker\n", "codex.toml": "" }),
    ),
  ).toEqual({
    issues: [
      {
        severity: "error",
        file: "codex.toml",
        message: "Claude Code agents don't use codex.toml. Their permissions are in settings.json.",
      },
    ],
  });
});

test("codex.toml: a TOML error, and a key Codex settings don't take, are issues on codex.toml", () => {
  const bad = store.parse(files({ "agent.yaml": CODEX_YAML, "codex.toml": "web_search = " }));
  expect("issues" in bad && bad.issues.map((i) => i.file)).toEqual(["codex.toml"]);
  const unknown = store.parse(
    files({ "agent.yaml": CODEX_YAML, "codex.toml": 'sandbox_mode = "read-only"\n' }),
  );
  expect("issues" in unknown && unknown.issues).toEqual([
    expect.objectContaining({
      file: "codex.toml",
      path: "sandbox_mode",
      message: "Unknown field.",
    }),
  ]);
});

test("the config files include codex.toml", async () => {
  const a = await agent();
  await store.create(a, { "codex.toml": 'web_search = "live"\n' });
  expect((await store.read(a.ref))["codex.toml"]?.content).toBe('web_search = "live"\n');
});
