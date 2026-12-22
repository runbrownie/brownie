import { existsSync, mkdirSync, realpathSync, symlinkSync } from "node:fs";
import path from "node:path";
import { schema } from "@brownie/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, test } from "vitest";
import { ApiError } from "../errors.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { kitDoc } from "./testing/kit-files.ts";
import { human, type KitHarness, makeKitHarness } from "./testing/kit-harness.ts";

let h: KitHarness;
let idx: KitHarness["idx"];
const rowOf = async (n: string) =>
  (await h.db.select().from(schema.kits).where(eq(schema.kits.name, n)))[0];
const errors = (issues: { severity: string }[]) => issues.filter((i) => i.severity === "error");
const DEFAULT_YAML = "description: Every agent carries this kit first.\n";

beforeAll(async () => {
  h = await makeKitHarness();
  idx = h.idx;
});
afterAll(() => h.close());

test("boot creates default's kit.yaml with the description, and default is valid", async () => {
  expect(await h.read("default", "kit.yaml")).toBe(DEFAULT_YAML);
  const rows = await idx.scan();
  expect(rows.find((r) => r.name === "default")).toMatchObject({ valid: true, issues: [] });
});

test("a missing default is re-created on the next scan and loads valid (an agent can start)", async () => {
  await h.write("default", { "kit.yaml": null });
  await idx.scan();
  expect(await h.read("default", "kit.yaml")).toBe(DEFAULT_YAML);
  const loaded = await idx.loadValid("default");
  expect(loaded.config).toEqual({ description: "Every agent carries this kit first." });
  const layer = await idx.layerOf("default");
  expect(layer).toEqual({
    source: { kind: "default" },
    env: {},
    secrets: {},
    mcpServers: {},
    skills: [],
    projects: [],
  });
});

test("an invalid default (bad YAML) is left as it is, and loading it fails closed", async () => {
  await h.write("default", { "kit.yaml": "description: [\n" });
  await idx.scan();
  expect(await h.read("default", "kit.yaml")).toBe("description: [\n");
  expect((await rowOf("default"))?.valid).toBe(false);
  await expect(idx.loadValid("default")).rejects.toMatchObject({
    status: 409,
    code: "kit_invalid",
  });
  await expect(idx.layerOf("default")).rejects.toMatchObject({ code: "kit_invalid" });
  await h.write("default", { "kit.yaml": DEFAULT_YAML });
  await idx.scan();
});

test("create default is a 409 and create new is a 400, and nothing is written", async () => {
  const before = await h.read("default", "kit.yaml");
  const dup = await idx.create({ name: "default" }, human).catch((e) => e);
  expect(dup).toBeInstanceOf(ApiError);
  expect(dup).toMatchObject({ status: 409, extra: { fields: { name: expect.any(String) } } });
  expect(await h.read("default", "kit.yaml")).toBe(before);
  const reserved = await idx.create({ name: "new" }, human).catch((e) => e);
  expect(reserved).toMatchObject({
    status: 400,
    extra: { fields: { name: "That name is reserved." } },
  });
  expect(await kitDoc(h.db, "new", "kit.yaml")).toBeNull();
  expect(await rowOf("new")).toBeUndefined();
});

test("create writes kit.yaml (display name and description when given) and indexes it; an existing name is a 409", async () => {
  await idx.create({ name: "github", displayName: "GitHub", description: "GitHub access." }, human);
  expect(await h.read("github", "kit.yaml")).toBe(
    "display_name: GitHub\ndescription: GitHub access.\n",
  );
  expect(await rowOf("github")).toMatchObject({ valid: true });
  await expect(idx.create({ name: "github" }, human)).rejects.toMatchObject({ status: 409 });
  await idx.create({ name: "bare" }, human);
  expect(await h.read("bare", "kit.yaml")).toBe("{}\n");
  await expect(
    idx.create({ name: "bad-desc", description: "one\ntwo" }, human),
  ).rejects.toMatchObject({ status: 400, extra: { fields: { description: "One line only." } } });
  expect(await kitDoc(h.db, "bad-desc", "kit.yaml")).toBeNull();
});

test("create from an existing kit copies kit.yaml, mcp.json and skills/, with the new identity", async () => {
  await h.write("src", {
    "kit.yaml": "display_name: Source\ndescription: The src kit.\nenv:\n  GH_HOST: github.com\n",
    "mcp.json": '{"mcpServers":{"gh":{"command":"gh-mcp"}}}\n',
  });
  h.bundle("src", "notes");
  await idx.scan();
  await idx.create({ name: "copy", description: "A copy.", from: "src" }, human);
  expect(await h.read("copy", "kit.yaml")).toBe(
    "description: A copy.\nenv:\n  GH_HOST: github.com\n",
  );
  expect(await h.read("copy", "mcp.json")).toBe('{"mcpServers":{"gh":{"command":"gh-mcp"}}}\n');
  expect(existsSync(path.join(h.dirOf("copy"), "skills/notes/SKILL.md"))).toBe(true);
  await expect(idx.create({ name: "copy2", from: "ghost" }, human)).rejects.toMatchObject({
    status: 404,
  });
});

test("Review Focus 4: a symlinked skills/x marks the kit invalid and layerOf refuses it", async () => {
  await h.write("linked");
  const real = h.bundle("src", "planted");
  mkdirSync(path.join(h.dirOf("linked"), "skills"), { recursive: true });
  symlinkSync(real, path.join(h.dirOf("linked"), "skills", "x"));
  await idx.scan();
  const row = await rowOf("linked");
  expect(row?.valid).toBe(false);
  expect(errors(row?.issues ?? [])).toEqual([
    expect.objectContaining({ file: "skills", message: "skills/x must be a folder, not a link." }),
  ]);
  await expect(idx.layerOf("linked")).rejects.toMatchObject({ status: 409, code: "kit_invalid" });
  // A link deeper inside a bundled skill is refused too.
  await h.write("deep");
  const d = h.bundle("deep", "inner");
  symlinkSync("/etc/passwd", path.join(d, "passwd"));
  await idx.scan();
  expect((await rowOf("deep"))?.valid).toBe(false);
  await expect(idx.layerOf("deep")).rejects.toMatchObject({ code: "kit_invalid" });
});

test("layerOf a valid kit: its env, secrets, MCP servers, projects, Library and bundled skills (exact realpath)", async () => {
  await h.secret("acme-bot-token");
  await h.project("acme-api");
  await h.write("acme", {
    "kit.yaml": [
      "description: Acme.",
      "skills: [gh]",
      "env:",
      "  GH_HOST: github.com",
      "secrets:",
      "  GH_TOKEN: acme-bot-token",
      "projects: [acme-api]",
      "",
    ].join("\n"),
    "mcp.json": '{"mcpServers":{"acme":{"command":"acme-mcp"}}}\n',
  });
  h.bundle("acme", "release-notes");
  await idx.scan();
  expect((await rowOf("acme"))?.issues).toEqual([]);
  expect(await idx.layerOf("acme")).toEqual({
    source: { kind: "kit", name: "acme" },
    env: { GH_HOST: "github.com" },
    secrets: { GH_TOKEN: "acme-bot-token" },
    mcpServers: { acme: { command: "acme-mcp" } },
    skills: [
      { name: "gh", kind: "library" },
      {
        name: "release-notes",
        kind: "bundled",
        dir: path.join(realpathSync(path.join(h.dirOf("acme"), "skills")), "release-notes"),
      },
    ],
    projects: ["acme-api"],
  });
  await expect(idx.layerOf("ghost")).rejects.toMatchObject({ status: 409, code: "kit_missing" });
});

test("a hidden entry under skills/ is no skill", async () => {
  await h.write("hid");
  mkdirSync(path.join(h.dirOf("hid"), "skills/.cache"), { recursive: true });
  await idx.scan();
  expect(await rowOf("hid")).toMatchObject({ valid: true });
  expect((await idx.detail("hid", SYSTEM)).bundledSkills).toEqual([]);
});

test("deleting a kit carried by an agent is refused", async () => {
  await h.write("carried");
  await idx.scan();
  await h.agentWith({
    handle: "old-dev",
    archived: true,
    yaml: "harness: claude\nrunner: this-machine-docker\nkits: [carried]\n",
  });
  await h.profile("designer", "harness: claude\ndescription: Designs.\nkits: [carried]\n");
  const err = await idx.remove("carried", human).catch((e) => e);
  expect(err).toMatchObject({
    status: 409,
    code: "kit_in_use",
    extra: { agents: [{ handle: "old-dev", archived: true }], profiles: ["designer"] },
  });
  expect(await h.read("carried", "kit.yaml")).toBe("description: The carried kit.\n");
  expect(await rowOf("carried")).toMatchObject({ valid: true });
});

test("deleting default is a 400 and keeps it", async () => {
  await expect(idx.remove("default", human)).rejects.toMatchObject({
    status: 400,
    message: "The default kit can't be deleted.",
  });
  expect(await h.read("default", "kit.yaml")).toBe(DEFAULT_YAML);
});

test("remove a kit nobody carries deletes its documents, its folder of trees and the row", async () => {
  await h.write("free");
  h.bundle("free", "notes");
  await idx.scan();
  await idx.remove("free", human);
  expect(await kitDoc(h.db, "free", "kit.yaml")).toBeNull();
  expect(existsSync(h.dirOf("free"))).toBe(false);
  expect(await rowOf("free")).toBeUndefined();
  await expect(idx.remove("free", human)).rejects.toMatchObject({ status: 404 });
});

test("a display_name edit changes the label and nothing else; name: in kit.yaml is an Unknown field", async () => {
  await h.write("label", { "kit.yaml": "description: Labelled.\nenv:\n  A: b\n" });
  await idx.scan();
  const before = await idx.layerOf("label");
  await idx.writeFile(
    "label",
    "kit.yaml",
    "display_name: Pretty Label\ndescription: Labelled.\nenv:\n  A: b\n",
    await h.hashOf("label", "kit.yaml"),
    human,
  );
  const d = await idx.detail("label", SYSTEM);
  expect(d.displayName).toBe("Pretty Label");
  expect(d.name).toBe("label");
  expect(await idx.layerOf("label")).toEqual(before);

  const err = await idx
    .writeFile(
      "label",
      "kit.yaml",
      "name: renamed\ndescription: Labelled.\n",
      await h.hashOf("label", "kit.yaml"),
      human,
    )
    .catch((e) => e);
  expect(err).toMatchObject({
    status: 400,
    code: "invalid_config",
    extra: {
      issues: [
        expect.objectContaining({ file: "kit.yaml", message: "Unknown field.", path: "kit.name" }),
      ],
    },
  });
  await h.write("label", { "kit.yaml": "name: renamed\n" });
  await idx.scan();
  expect(errors((await rowOf("label"))?.issues ?? [])).toEqual([
    expect.objectContaining({ message: "Unknown field." }),
  ]);
});

test("detail: files with hashes, issues, the parsed config, bundled skills and carriers", async () => {
  await h.write("shown", {
    "kit.yaml": "description: Shown.\n",
    "mcp.json": '{"mcpServers":{}}\n',
  });
  h.bundle("shown", "b1");
  await h.agentWith({
    handle: "shower",
    yaml: "harness: claude\nrunner: this-machine-docker\nkits: [shown]\n",
  });
  const d = await idx.detail("shown", SYSTEM);
  expect(d).toMatchObject({
    name: "shown",
    displayName: "shown",
    description: "Shown.",
    valid: true,
    config: { description: "Shown." },
    bundledSkills: ["b1"],
    carriers: { agents: [{ handle: "shower", archived: false }], profiles: [] },
    carriedBy: { agents: 1, profiles: 0 },
  });
  expect(d.files).toEqual([
    {
      file: "kit.yaml",
      content: "description: Shown.\n",
      hash: await h.hashOf("shown", "kit.yaml"),
    },
    {
      file: "mcp.json",
      content: '{"mcpServers":{}}\n',
      hash: await h.hashOf("shown", "mcp.json"),
    },
  ]);
  await expect(idx.detail("ghost", SYSTEM)).rejects.toMatchObject({ status: 404 });
});
