import { existsSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { schema } from "@brownie/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { ConfigDocuments } from "../config-docs/documents.ts";
import { ApiError } from "../errors.ts";
import { writeKitFiles } from "../kits/testing/kit-files.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { profileDoc } from "./testing/profile-files.ts";
import { human, makeProfileHarness, type ProfileHarness } from "./testing/profile-harness.ts";

let h: ProfileHarness;
let idx: ProfileHarness["idx"];
let home: string;
const rowOf = async (n: string) =>
  (await h.db.select().from(schema.profiles).where(eq(schema.profiles.name, n)))[0];
const hasRow = async (n: string) => (await rowOf(n)) !== undefined;
const errors = (issues: { severity: string }[]) => issues.filter((i) => i.severity === "error");

beforeAll(async () => {
  h = await makeProfileHarness();
  idx = h.idx;
  home = h.home;
});
afterAll(() => h.close());

test("create → scan → detail; a document changed past the index shows on the next read", async () => {
  await idx.create(
    { harness: "claude", name: "tech-lead", displayName: "Tech Lead", description: "Leads." },
    human,
  );
  expect((await idx.scan()).map((r) => r.name)).toEqual(["tech-lead"]);
  await h.write("tech-lead", {
    "profile.yaml": "harness: claude\ndisplay_name: TL2\ndescription: Leads.\n",
  });
  expect((await idx.detail("tech-lead", SYSTEM)).config?.displayName).toBe("TL2");
});

test("create writes profile.yaml with the description (display_name only when given) and indexes bundledSkills: []", async () => {
  await idx.create({ harness: "claude", name: "plain", description: "Does plain things." }, human);
  expect(await h.read("plain", "profile.yaml")).toBe(
    "description: Does plain things.\nharness: claude\n",
  );
  expect(await h.read("plain", "AGENTS.md")).toBe("# plain\n");
  const row = await rowOf("plain");
  expect(row?.valid).toBe(true);
  expect(row?.config).toMatchObject({
    displayName: "plain",
    description: "Does plain things.",
    bundledSkills: [],
  });
  await idx.create(
    { harness: "claude", name: "labelled", displayName: "Labelled", description: "D." },
    human,
  );
  expect(await h.read("labelled", "profile.yaml")).toBe(
    "display_name: Labelled\ndescription: D.\nharness: claude\n",
  );
  expect((await rowOf("labelled"))?.config?.displayName).toBe("Labelled");
});

test("Review Focus 5: create onto an existing folder is a 409 on name, and nothing is written", async () => {
  await h.write("dev", { "AGENTS.md": "mine\n" });
  const before = await h.read("dev", "profile.yaml");
  const err = await idx
    .create({ harness: "claude", name: "dev", description: "Other." }, human)
    .catch((e) => e);
  expect(err).toBeInstanceOf(ApiError);
  expect(err).toMatchObject({ status: 409, extra: { fields: { name: expect.any(String) } } });
  expect(await h.read("dev", "profile.yaml")).toBe(before);
  expect(await h.read("dev", "AGENTS.md")).toBe("mine\n");
});

test("Review Focus 5: create named new is a 400 on name, and nothing is written", async () => {
  const err = await idx
    .create({ harness: "claude", name: "new", description: "Reserved." }, human)
    .catch((e) => e);
  expect(err).toMatchObject({
    status: 400,
    extra: { fields: { name: "That name is reserved." } },
  });
  expect(existsSync(h.dirOf("new"))).toBe(false);
  expect(await hasRow("new")).toBe(false);
});

test("an invalid profile.yaml is listed with its issues and can't be used", async () => {
  await h.write("noharness", { "profile.yaml": "description: Old profile.\n" });
  const rows = await idx.scan();
  const row = rows.find((r) => r.name === "noharness");
  expect(row?.valid).toBe(false);
  expect(row?.config).toBeNull();
  const detail = await idx.detail("noharness", SYSTEM);
  expect(detail.config).toBeUndefined();
  expect(errors(detail.issues)).toEqual([
    expect.objectContaining({ file: "profile.yaml", path: "profile.harness" }),
  ]);
  await expect(idx.loadValid("noharness")).rejects.toMatchObject({
    status: 409,
    code: "profile_invalid",
  });
});

test("create refuses a bad description on its field, and nothing is written", async () => {
  for (const [description, message] of [
    ["  ", "Add a one-line description."],
    ["one\ntwo", "One line only."],
    ["x".repeat(201), "200 characters at most."],
  ] as const) {
    await expect(
      idx.create({ harness: "claude", name: "bad-desc", description }, human),
    ).rejects.toMatchObject({
      status: 400,
      extra: { fields: { description: message } },
    });
    expect(existsSync(h.dirOf("bad-desc"))).toBe(false);
  }
});

test("Review Focus 1: a hand-written profile.yaml without a description scans invalid with the issue", async () => {
  await h.write("nodesc", { "profile.yaml": "harness: claude\ndisplay_name: No desc\n" });
  const row = await idx.scanOne("nodesc");
  expect(row?.valid).toBe(false);
  expect(row?.config).toBeNull();
  expect(errors(row?.issues ?? [])).toEqual([
    expect.objectContaining({
      file: "profile.yaml",
      message: "description: Add a one-line description.",
    }),
  ]);
  await expect(idx.loadValid("nodesc")).rejects.toMatchObject({
    status: 409,
    code: "profile_invalid",
  });
});

test.each([
  ["can_spawn", "can_spawn: [dev]\n"],
  ["name", "name: leftover\n"],
  ["local_skills", "local_skills: true\n"],
  ["projects", "projects: [acme]\n"],
  ["may_spawn", "may_spawn: [dev]\n"],
])("Review Focus 1: a leftover %s: key is an Unknown field issue", async (key, extra) => {
  const name = `left-${key.replace("_", "-")}`;
  await h.write(name, { "profile.yaml": `harness: claude\ndescription: D.\n${extra}` });
  const row = await idx.scanOne(name);
  expect(row?.valid).toBe(false);
  expect(errors(row?.issues ?? [])).toEqual([
    expect.objectContaining({
      file: "profile.yaml",
      message: "Unknown field.",
      path: `profile.${key}`,
    }),
  ]);
});

test("Review Focus 3: a skill both listed and bundled is the pick-one issue on skills", async () => {
  await h.write("both", {
    "profile.yaml": "harness: claude\ndescription: D.\nskills: [gh]\n",
    "skills/gh/SKILL.md": "---\nname: gh\ndescription: d\n---\n",
  });
  const row = await idx.scanOne("both");
  expect(row?.valid).toBe(false);
  expect(errors(row?.issues ?? [])).toEqual([
    expect.objectContaining({
      file: "skills",
      message: "gh is bundled here and listed from the Library: pick one.",
    }),
  ]);
});

test("bundledSkillsOf reads the indexed bundledSkills of a valid profile, sorted", async () => {
  await h.write("bund", { "skills/zeta/SKILL.md": "x", "skills/alpha/SKILL.md": "x" });
  await idx.scanOne("bund");
  expect(await idx.bundledSkillsOf("bund")).toEqual(["alpha", "zeta"]);
  expect((await rowOf("bund"))?.config?.bundledSkills).toEqual(["alpha", "zeta"]);
  await h.write("bund", { "profile.yaml": "harness: claude\ndisplay_name: broken\n" });
  await idx.scanOne("bund");
  expect(await idx.bundledSkillsOf("bund")).toEqual([]);
  expect(await idx.bundledSkillsOf("ghost")).toEqual([]);
});

test("spawnable lists valid profiles in the given order, with description and skills, bundled included", async () => {
  await h.write("sp-a", {
    "profile.yaml": "harness: claude\ndescription: Reviews UI.\nskills: [tdd]\n",
    "skills/frontend-design/SKILL.md": "x",
  });
  await h.write("sp-b", { "profile.yaml": "harness: claude\ndisplay_name: no description\n" });
  await idx.scan();
  expect(await idx.spawnable(["sp-b", "ghost", "sp-a"])).toEqual([
    {
      name: "sp-a",
      description: "Reviews UI.",
      harness: "claude",
      skills: ["frontend-design", "tdd"],
      kits: [],
    },
  ]);
});

test("spawnable lists a name repeated in may_spawn once, at its first place", async () => {
  await h.write("sp-c", { "profile.yaml": "harness: claude\ndescription: C.\n" });
  await h.write("sp-d", { "profile.yaml": "harness: claude\ndescription: D.\n" });
  await idx.scan();
  expect((await idx.spawnable(["sp-c", "sp-d", "sp-c"])).map((p) => p.name)).toEqual([
    "sp-c",
    "sp-d",
  ]);
});

test("writeFile: hash check, invalid content still written, optional file creation", async () => {
  await idx.create({ harness: "claude", name: "w1", description: "W." }, human);
  const yaml = (await idx.detail("w1", SYSTEM)).files.find((f) => f.file === "profile.yaml");
  const res = await idx.writeFile(
    "w1",
    "profile.yaml",
    "harness: claude\ndescription: W.\nmodle: x\n",
    yaml?.hash ?? null,
    human,
  );
  expect(errors(res.issues).length).toBeGreaterThan(0);
  await expect(
    idx.writeFile("w1", "profile.yaml", "x", yaml?.hash ?? null, human),
  ).rejects.toMatchObject({ code: "changed_on_disk", extra: { currentHash: res.hash } });
  await idx.writeFile("w1", "mcp.json", '{"mcpServers":{}}', null, human);
  expect(await h.read("w1", "mcp.json")).toBe('{"mcpServers":{}}');
});

test("validate substitutes content without writing", async () => {
  await idx.create({ harness: "claude", name: "v1", description: "V." }, human);
  const issues = await idx.validate(
    "v1",
    "profile.yaml",
    "harness: claude\ndescription: V.\nskills: [nope]\n",
  );
  expect(issues.map((i) => i.message)).toContainEqual(expect.stringMatching(/nope/));
  expect(await h.read("v1", "profile.yaml")).not.toContain("nope");
});

test("detail and orgView return the profile's documents with their hashes", async () => {
  await idx.create({ harness: "claude", name: "det", description: "Det." }, human);
  const d = await idx.detail("det", SYSTEM);
  expect(d.files.map((f) => [f.file, f.content])).toEqual([
    ["profile.yaml", "description: Det.\nharness: claude\n"],
    ["AGENTS.md", "# det\n"],
    ["settings.json", null],
    ["codex.toml", null],
    ["mcp.json", null],
  ]);
  expect(d.config?.description).toBe("Det.");
  const v = await idx.orgView("det");
  expect(v.files["profile.yaml"]).toEqual({
    content: "description: Det.\nharness: claude\n",
    hash: await h.hashOf("det", "profile.yaml"),
  });
  expect(v.files["settings.json"]).toBeNull();
});

test("remove deletes the documents, the row and the folder of trees, and only the link for a linked folder", async () => {
  await h.write("r1", { "skills/a/SKILL.md": "x" });
  await idx.scanOne("r1");
  await idx.remove("r1", human);
  expect(existsSync(h.dirOf("r1"))).toBe(false);
  expect(await profileDoc(h.db, "r1", "profile.yaml")).toBeNull();
  expect(await hasRow("r1")).toBe(false);
  await expect(idx.detail("r1", SYSTEM)).rejects.toMatchObject({ code: "profile_not_found" });
  const outside = mkdtempSync(path.join(tmpdir(), "ext-"));
  writeFileSync(path.join(outside, "keep"), "x");
  await h.write("linked");
  symlinkSync(outside, h.dirOf("linked"));
  await idx.remove("linked", human);
  expect(existsSync(h.dirOf("linked"))).toBe(false);
  expect(existsSync(path.join(outside, "keep"))).toBe(true);
});

test("create round-trips special-character descriptions and display names", async () => {
  const special = "see #1: a thing, really";
  await idx.create(
    { name: "d-spec", harness: "claude", displayName: "Hash # and: colon", description: special },
    human,
  );
  const d = await idx.detail("d-spec", SYSTEM);
  expect(d.config?.description).toBe(special);
  expect(d.config?.displayName).toBe("Hash # and: colon");
  expect(errors(d.issues)).toEqual([]);
});

test("create writes nothing when building the profile fails", async () => {
  const b = {
    name: "bad-create",
    harness: "claude" as const,
    description: "B.",
    get displayName(): string {
      throw new Error("boom");
    },
  };
  await expect(idx.create(b, human)).rejects.toThrow("boom");
  expect(await profileDoc(h.db, "bad-create", "profile.yaml")).toBeNull();
  expect(await hasRow("bad-create")).toBe(false);
});

test("names that fail the pattern are 404 everywhere", async () => {
  for (const n of ["../x", "A"]) {
    await expect(idx.detail(n, SYSTEM)).rejects.toMatchObject({ code: "profile_not_found" });
    await expect(idx.writeFile(n, "AGENTS.md", "x", null, human)).rejects.toMatchObject({
      status: 404,
    });
    await expect(idx.validate(n, "AGENTS.md", "x")).rejects.toMatchObject({ status: 404 });
    await expect(idx.remove(n, human)).rejects.toMatchObject({ status: 404 });
  }
});

test("scan prunes a row whose documents are gone; remove of a gone profile drops the stale row", async () => {
  await idx.create({ harness: "claude", name: "gone1", description: "G." }, human);
  await idx.create({ harness: "claude", name: "gone2", description: "G." }, human);
  const docs = new ConfigDocuments(h.db);
  await docs.removeOwner({ kind: "profile", id: "gone1" });
  expect((await idx.scan()).map((r) => r.name)).not.toContain("gone1");
  expect(await hasRow("gone1")).toBe(false);
  await docs.removeOwner({ kind: "profile", id: "gone2" });
  expect(await hasRow("gone2")).toBe(true);
  await expect(idx.remove("gone2", human)).rejects.toMatchObject({ status: 404 });
  expect(await hasRow("gone2")).toBe(false);
});

test("valid, invalid, valid again: the row follows the documents", async () => {
  await idx.create({ harness: "claude", name: "cd4", description: "C." }, human);
  expect((await idx.scanOne("cd4"))?.valid).toBe(true);
  await h.write("cd4", { "profile.yaml": "harness: claude\ndescription: C.\nmodle: x\n" });
  const bad = await idx.scanOne("cd4");
  expect(bad?.valid).toBe(false);
  expect(bad?.config).toBeNull();
  await h.write("cd4", { "profile.yaml": "harness: claude\ndescription: C.\nskills: [tdd]\n" });
  const good = await idx.scanOne("cd4");
  expect(good?.valid).toBe(true);
  expect(good?.config?.skills).toEqual(["tdd"]);
});

test("loadValid: a missing profile is profile_missing; a valid one gives its parts", async () => {
  await expect(idx.loadValid("ghost")).rejects.toMatchObject({
    status: 409,
    code: "profile_missing",
  });
  await h.write("lv", { "profile.yaml": "harness: claude\ndescription: LV.\neffort: high\n" });
  const v = await idx.loadValid("lv");
  expect(v.config.effort).toBe("high");
  expect(v.config.bundledSkills).toEqual([]);
  expect(v.doc.yaml).toEqual({ harness: "claude", description: "LV.", effort: "high" });
});

test("spawnable reads the kits lock-free (no layerOf), and a kit that can't be read adds no skills", async () => {
  await writeKitFiles(h.db, home, "readerr", {
    "kit.yaml": "description: R.\nskills: [tdd]\n",
    "skills/mine/SKILL.md": "---\nname: mine\ndescription: x\n---\n",
  });
  await h.write("sp-readerr", {
    "profile.yaml": "harness: claude\ndescription: R.\nkits: [readerr]\nskills: [release]\n",
  });
  await idx.scan();
  const layerOf = vi.spyOn(h.kits, "layerOf");
  const bundled = vi
    .spyOn(h.kits, "bundledSkillsOf")
    .mockRejectedValue(Object.assign(new Error("EACCES"), { code: "EACCES" }));
  try {
    expect(await idx.spawnable(["sp-readerr"])).toEqual([
      {
        name: "sp-readerr",
        description: "R.",
        harness: "claude",
        skills: ["release"],
        kits: ["readerr"],
      },
    ]);
    bundled.mockRestore();
    expect(await idx.spawnable(["sp-readerr"])).toEqual([
      {
        name: "sp-readerr",
        description: "R.",
        harness: "claude",
        skills: ["mine", "release", "tdd"],
        kits: ["readerr"],
      },
    ]);
    expect(layerOf).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
  }
});

test("spawnable: a kit's skills join the profile's; the default kit's skill isn't listed; a missing kit adds none", async () => {
  const kit = (name: string, yaml: string) => writeKitFiles(h.db, home, name, { "kit.yaml": yaml });
  await kit("default", "description: Default.\nskills: [release]\n");
  await kit("design", "description: Design.\nskills: [tdd]\n");
  await h.write("sp-kit", {
    "profile.yaml": "harness: claude\ndescription: Kitted.\nkits: [design, ghost-kit]\n",
  });
  await idx.scan();
  expect(await idx.spawnable(["sp-kit"])).toEqual([
    {
      name: "sp-kit",
      description: "Kitted.",
      harness: "claude",
      skills: ["tdd"],
      kits: ["design", "ghost-kit"],
    },
  ]);
});
