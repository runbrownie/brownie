import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "vitest";
import { CONFIG_STALE, ConfigDocuments } from "../config-docs/documents.ts";
import { driveOfHome } from "../drive/testing/home-drive.ts";
import { ApiError } from "../errors.ts";
import { createTestDb } from "../test/helpers.ts";
import { seedTestPrincipal } from "../test/principals.ts";
import type { AgentConfigStore } from "./config-store.ts";
import { storedRunner } from "./config-store.ts";
import { testConfigStore } from "./testing/config-agents.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
let t: Awaited<ReturnType<typeof createTestDb>>;
let home: string;
let store: AgentConfigStore;
let seq = 0;
let drive: ReturnType<typeof driveOfHome>;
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
  drive = driveOfHome(home);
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

test("discard removes the agent's documents, its folder on the drive and its avatar", async () => {
  const a = await agent();
  await store.create(a, { "agent.yaml": "harness: claude\nrunner: this-machine-host\n" });
  await drive.write(`/agents/${a.ref}/skills/s/SKILL.md`, Buffer.from("s"));
  await drive.write(`/avatars/${a.ref}.svg`, Buffer.from("<svg/>"));
  const other = await agent();
  await drive.write(`/agents/${other.ref}/keep.txt`, Buffer.from("k"));
  await store.discard(a);
  expect((await store.read(a.ref))["agent.yaml"].content).toBeNull();
  expect(await drive.stat(`/agents/${a.ref}`)).toBeUndefined();
  expect(await drive.stat(`/avatars/${a.ref}.svg`)).toBeUndefined();
  expect(await drive.stat(`/agents/${other.ref}/keep.txt`)).toBeDefined();
});

test("the bundled skills and the avatar are read from the agent's drive folder", async () => {
  const a = await agent();
  expect(await store.bundledSkills(a.ref)).toEqual([]);
  expect(await store.avatarVersion(a.ref)).toBeNull();
  await drive.write(`/agents/${a.ref}/skills/zeta/SKILL.md`, Buffer.from("z"));
  await drive.write(`/agents/${a.ref}/skills/alpha/SKILL.md`, Buffer.from("a"));
  await drive.write(`/agents/${a.ref}/skills/.hidden/x`, Buffer.from("h"));
  expect(await store.bundledSkillDirs(a.ref)).toEqual([
    { name: "alpha", realDir: `/agents/${a.ref}/skills/alpha` },
    { name: "zeta", realDir: `/agents/${a.ref}/skills/zeta` },
  ]);
  await drive.write(`/avatars/${a.ref}.svg`, Buffer.from("<svg/>"));
  const avatar = await store.avatar(a.ref);
  expect(avatar?.body.toString()).toBe("<svg/>");
  expect(await store.avatarVersion(a.ref)).toBe(avatar?.version);
  // A link in place of a skill folder is a layout the start refuses: none are listed.
  await drive.link(`/agents/${a.ref}/skills/linked`, `/agents/${a.ref}/skills/alpha`);
  expect(await store.bundledSkills(a.ref)).toEqual([]);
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

test("create from a profile copies its files, skills and avatar to the drive, never a link", async () => {
  const a = await agent();
  await drive.write("/profiles/pro/skills/s1/SKILL.md", Buffer.from("skill"));
  await drive.write("/profiles/pro/skills/s1/sub/x.txt", Buffer.from("x"));
  await drive.write("/profiles/pro/files/docs/readme.md", Buffer.from("read me"));
  await drive.write("/profiles/pro/avatar.svg", Buffer.from("<svg/>"));
  await drive.write("/private/secret", Buffer.from("PRIVATE"));
  await drive.link("/profiles/pro/skills/s1/link", "/private/secret");
  await store.create(a, { "persona.md": "p" }, "pro");
  const at = (rel: string) => drive.read(`/agents/${a.ref}/${rel}`).then((f) => f?.body.toString());
  expect(await at("skills/s1/SKILL.md")).toBe("skill");
  expect(await at("skills/s1/sub/x.txt")).toBe("x");
  expect(await at("docs/readme.md")).toBe("read me");
  expect(await at("skills/s1/link")).toBeUndefined();
  expect((await store.avatar(a.ref))?.body.toString()).toBe("<svg/>");
});

const files = (over: Partial<Record<string, string>>) =>
  Object.fromEntries(
    ["agent.yaml", "persona.md", "settings.json", "mcp.json", "codex.toml", "antigravity.json"].map(
      (f) => [f, { content: over[f] ?? null }],
    ),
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

test("the config files include antigravity.json, and a Claude agent holding it is refused", async () => {
  const a = await agent();
  await store.create(a, {
    "agent.yaml": "harness: claude\nrunner: this-machine-docker\n",
    "antigravity.json": '{ "deny": ["command(rm -rf)"] }\n',
  });
  const read = await store.read(a.ref);
  expect(read["antigravity.json"]?.content).toBe('{ "deny": ["command(rm -rf)"] }\n');
  expect(store.parse(read)).toEqual({
    issues: [
      {
        severity: "error",
        file: "antigravity.json",
        message:
          "Claude Code agents don't use antigravity.json. Their permissions are in settings.json.",
      },
    ],
  });
});

test("the config files include codex.toml", async () => {
  const a = await agent();
  await store.create(a, { "codex.toml": 'web_search = "live"\n' });
  expect((await store.read(a.ref))["codex.toml"]?.content).toBe('web_search = "live"\n');
});
