import { schema } from "@brownie/db";
import { HARNESS_FIXED, LOCAL_RUNTIME_REFUSAL } from "@brownie/shared";
import { eq } from "drizzle-orm";
import { parse as parseToml } from "smol-toml";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { OrgRefusedError } from "../agents/errors.ts";
import { agentDoc, docAt, seedConfigAgent, setAgentDoc } from "../agents/testing/config-agents.ts";
import { ConfigDocuments } from "../config-docs/documents.ts";
import { writeKitFiles } from "../kits/testing/kit-files.ts";
import { seedTestPrincipal } from "../test/principals.ts";
import { ProfileIndex } from "./profile-index.ts";
import { writeProfileFiles } from "./testing/profile-files.ts";
import {
  agent,
  human,
  makeProfileHarness,
  type ProfileHarness,
} from "./testing/profile-harness.ts";

let h: ProfileHarness;
let idx: ProfileIndex;
const yamlOf = (n: string, extra = "") =>
  `harness: claude\ndescription: The ${n} profile.\n${extra}`;

beforeAll(async () => {
  h = await makeProfileHarness();
  idx = h.idx;
});
afterAll(() => h.close());
afterEach(() => vi.restoreAllMocks());

test("an agent write with a policy issue leaves the file byte-identical", async () => {
  await h.write("pol");
  await idx.scan();
  const before = await h.read("pol", "profile.yaml");
  await expect(
    idx.writeFile(
      "pol",
      "profile.yaml",
      yamlOf("pol", "permission_mode: bypass\n"),
      await h.hashOf("pol", "profile.yaml"),
      agent,
    ),
  ).rejects.toMatchObject({
    code: "invalid_config",
    extra: {
      issues: expect.arrayContaining([
        expect.objectContaining({ message: "permission_mode can only be changed by a human." }),
      ]),
    },
  });
  expect(await h.read("pol", "profile.yaml")).toBe(before);
});

test("an agent may edit the description and skills of a docker profile", async () => {
  await h.write("edit", { "profile.yaml": yamlOf("edit", "runner: this-machine-docker\n") });
  await idx.scan();
  const res = await idx.writeFile(
    "edit",
    "profile.yaml",
    "description: Edited.\nharness: claude\nrunner: this-machine-docker\nskills: [tdd]\n",
    await h.hashOf("edit", "profile.yaml"),
    agent,
  );
  expect(res.issues.filter((i) => i.severity === "error")).toEqual([]);
  expect((await idx.scanOne("edit"))?.config).toMatchObject({
    description: "Edited.",
    skills: ["tdd"],
  });
});

test("an agent write that leaves an existing issue in place is not refused for it", async () => {
  await h.write("pre", { "profile.yaml": yamlOf("pre", "secrets:\n  NOT_SET: not-set\n") });
  await idx.scan();
  await idx.writeFile("pre", "AGENTS.md", "# changed\n", await h.hashOf("pre", "AGENTS.md"), agent);
  expect(await h.read("pre", "AGENTS.md")).toBe("# changed\n");
});

test("a human write keeps today's behaviour: saved with errors", async () => {
  await h.write("hum");
  await idx.scan();
  const res = await idx.writeFile(
    "hum",
    "profile.yaml",
    yamlOf("hum", "modle: x\n"),
    await h.hashOf("hum", "profile.yaml"),
    human,
  );
  expect(res.issues.some((i) => i.severity === "error")).toBe(true);
  expect(await h.read("hum", "profile.yaml")).toContain("modle");
});

test.each([
  ["edited", "harness: codex\ndescription: x\n"],
  ["removed", "description: x\n"],
])(
  "a human's raw profile.yaml write with harness %s is refused with HARNESS_FIXED and the file is untouched",
  async (_n, content) => {
    await h.write("fixed-h");
    await idx.scan();
    const before = await h.read("fixed-h", "profile.yaml");
    await expect(
      idx.writeFile(
        "fixed-h",
        "profile.yaml",
        content,
        await h.hashOf("fixed-h", "profile.yaml"),
        human,
      ),
    ).rejects.toMatchObject({
      code: "invalid_config",
      extra: { issues: [{ file: "profile.yaml", path: "harness", message: HARNESS_FIXED }] },
    });
    expect(await h.read("fixed-h", "profile.yaml")).toBe(before);
  },
);

test("a human's raw profile.yaml with a YAML syntax error is saved with the parse error, not HARNESS_FIXED", async () => {
  await h.write("broken-h");
  await idx.scan();
  const res = await idx.writeFile(
    "broken-h",
    "profile.yaml",
    "harness: codex\ndescription: [\n",
    await h.hashOf("broken-h", "profile.yaml"),
    human,
  );
  expect(res.issues).toEqual([
    expect.objectContaining({ file: "profile.yaml", severity: "error", line: expect.any(Number) }),
  ]);
  expect(JSON.stringify(res.issues)).not.toContain(HARNESS_FIXED);
  expect(await h.read("broken-h", "profile.yaml")).toBe("harness: codex\ndescription: [\n");
});

test("two concurrent writes with the same baseHash give one success and one 409", async () => {
  await h.write("race");
  await idx.scan();
  const base = await h.hashOf("race", "AGENTS.md");
  const results = await Promise.allSettled([
    idx.writeFile("race", "AGENTS.md", "# one\n", base, human),
    idx.writeFile("race", "AGENTS.md", "# two\n", base, agent),
  ]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  const failed = results.find((r) => r.status === "rejected");
  expect((failed as PromiseRejectedResult).reason).toMatchObject({
    status: 409,
    code: "changed_on_disk",
  });
});

test("a broken mcp.json: an agent edit of settings.json passes, and the fix of mcp.json itself succeeds", async () => {
  await h.write("brk", { "mcp.json": "{not json" });
  await idx.scan();
  const ok = await idx.writeFile(
    "brk",
    "settings.json",
    JSON.stringify({ permissions: { deny: ["Bash(rm:*)"] } }),
    null,
    agent,
  );
  expect(ok.issues.some((i) => i.file === "mcp.json" && i.severity === "error")).toBe(true);
  await idx.writeFile(
    "brk",
    "mcp.json",
    '{"mcpServers":{}}',
    await h.hashOf("brk", "mcp.json"),
    agent,
  );
  expect(await h.read("brk", "mcp.json")).toBe('{"mcpServers":{}}');
});

test("an unparseable current profile.yaml refuses every agent write", async () => {
  await h.write("badyaml", { "profile.yaml": "harness: claude\ndescription: [\n" });
  await idx.scan();
  const expected = new OrgRefusedError("profile.yaml has errors; ask a human to fix it.");
  await expect(
    idx.writeFile("badyaml", "AGENTS.md", "# x\n", await h.hashOf("badyaml", "AGENTS.md"), agent),
  ).rejects.toThrow(expected);
  await expect(
    idx.writeFile(
      "badyaml",
      "profile.yaml",
      yamlOf("badyaml"),
      await h.hashOf("badyaml", "profile.yaml"),
      agent,
    ),
  ).rejects.toThrow(expected);
});

test("rule 7: an agent cannot write a profile whose own runtime is local; a human can", async () => {
  expect(LOCAL_RUNTIME_REFUSAL).toBe(
    "Only people can change agents and profiles that run on a Host runner.",
  );
  await h.write("ownlocal", {
    "profile.yaml": yamlOf("ownlocal", "runner: this-machine-host\n"),
    "settings.json": "{}",
  });
  await idx.scan();
  const before = await h.read("ownlocal", "AGENTS.md");
  for (const [file, content] of [
    ["AGENTS.md", "# x\n"],
    ["settings.json", '{"effortLevel":"high"}'],
  ] as const) {
    await expect(
      idx.writeFile("ownlocal", file, content, await h.hashOf("ownlocal", file), agent),
    ).rejects.toThrow(new OrgRefusedError(LOCAL_RUNTIME_REFUSAL));
  }
  expect(await h.read("ownlocal", "AGENTS.md")).toBe(before);
  expect(await h.read("ownlocal", "settings.json")).toBe("{}");
  await idx.writeFile(
    "ownlocal",
    "AGENTS.md",
    "# x\n",
    await h.hashOf("ownlocal", "AGENTS.md"),
    human,
  );
  expect(await h.read("ownlocal", "AGENTS.md")).toBe("# x\n");
});

test("rule 7: an agent writing runner: this-machine-host into a docker profile is refused with the profile copy", async () => {
  await h.write("tolocal", { "profile.yaml": yamlOf("tolocal", "runner: this-machine-docker\n") });
  await idx.scan();
  const before = await h.read("tolocal", "profile.yaml");
  await expect(
    idx.writeFile(
      "tolocal",
      "profile.yaml",
      yamlOf("tolocal", "runner: this-machine-host\n"),
      await h.hashOf("tolocal", "profile.yaml"),
      agent,
    ),
  ).rejects.toMatchObject({
    code: "invalid_config",
    extra: {
      issues: expect.arrayContaining([expect.objectContaining({ message: LOCAL_RUNTIME_REFUSAL })]),
    },
  });
  expect(await h.read("tolocal", "profile.yaml")).toBe(before);
});

test("the display name can be edited and the name can't", async () => {
  await h.write("designer", {
    "profile.yaml": "harness: claude\ndisplay_name: Designer\ndescription: Reviews UI.\n",
  });
  await idx.scan();
  // An agent whose may_spawn names the profile.
  const { ref } = await seedTestPrincipal(h.db, "agent", "spawner-of-designer");
  const agentYaml = docAt(h.db, ref, "agent.yaml");
  await setAgentDoc(
    agentYaml,
    "harness: claude\nrunner: this-machine-docker\nmay_spawn: [designer]\n",
  );

  await idx.writeFile(
    "designer",
    "profile.yaml",
    "harness: claude\ndisplay_name: UI Reviewer\ndescription: Reviews UI.\n",
    await h.hashOf("designer", "profile.yaml"),
    agent,
  );
  const rows = await h.db
    .select()
    .from(schema.profiles)
    .where(eq(schema.profiles.name, "designer"));
  expect(rows).toHaveLength(1);
  expect(rows[0]?.config?.displayName).toBe("UI Reviewer");
  expect((await idx.names()).filter((n) => n === "designer")).toEqual(["designer"]);
  expect(await agentDoc(agentYaml)).toBe(
    "harness: claude\nrunner: this-machine-docker\nmay_spawn: [designer]\n",
  );

  // profile.yaml with name: is an unknown field, for a human's save (shown) and an agent's (refused).
  const human1 = await idx.writeFile(
    "designer",
    "profile.yaml",
    "harness: claude\nname: renamed\ndisplay_name: UI Reviewer\ndescription: Reviews UI.\n",
    await h.hashOf("designer", "profile.yaml"),
    human,
  );
  expect(human1.issues).toContainEqual(
    expect.objectContaining({ message: "Unknown field.", path: "profile.name" }),
  );
  expect((await idx.names()).includes("renamed")).toBe(false);
  await idx.writeFile(
    "designer",
    "profile.yaml",
    "harness: claude\ndisplay_name: UI Reviewer\ndescription: Reviews UI.\n",
    await h.hashOf("designer", "profile.yaml"),
    human,
  );
  await expect(
    idx.writeFile(
      "designer",
      "profile.yaml",
      "harness: claude\nname: renamed\ndescription: Reviews UI.\n",
      await h.hashOf("designer", "profile.yaml"),
      agent,
    ),
  ).rejects.toMatchObject({
    code: "invalid_config",
    extra: {
      issues: expect.arrayContaining([expect.objectContaining({ message: "Unknown field." })]),
    },
  });

  // The form (PUT …/config) with name in the doc: Unknown field, and nothing is written.
  const cfg = await idx.readConfig("designer");
  if (!cfg.doc) throw new Error("designer should be valid");
  const before = await h.read("designer", "profile.yaml");
  await expect(
    idx.writeConfig(
      "designer",
      { ...cfg.doc, yaml: { ...cfg.doc.yaml, name: "renamed" } },
      cfg.hashes,
      human as Extract<typeof human, { kind: "human" }>,
    ),
  ).rejects.toMatchObject({
    status: 400,
    code: "invalid_config",
    extra: {
      issues: [expect.objectContaining({ message: "Unknown field.", path: "profile.name" })],
    },
  });
  expect(await h.read("designer", "profile.yaml")).toBe(before);
});

test("the form writes display_name and description through writeConfig", async () => {
  await h.write("form", {
    "profile.yaml": "# mine\nharness: claude\ndescription: Old. # note\neffort: high\n",
  });
  await idx.scan();
  const cfg = await idx.readConfig("form");
  expect(cfg.bundledSkills).toEqual([]);
  if (!cfg.doc) throw new Error("form should be valid");
  const res = await idx.writeConfig(
    "form",
    { ...cfg.doc, yaml: { ...cfg.doc.yaml, display_name: "Form", description: "New." } },
    cfg.hashes,
    human as Extract<typeof human, { kind: "human" }>,
  );
  expect(res.changed).toBe(true);
  expect(await h.read("form", "profile.yaml")).toBe(
    "# mine\nharness: claude\ndescription: New. # note\neffort: high\ndisplay_name: Form\n",
  );
  expect((await idx.scanOne("form"))?.config?.displayName).toBe("Form");
});

test("a Codex profile's form writes codex.toml (never settings.json), and its hash is keyed codex.toml", async () => {
  await h.write("cx", {
    "profile.yaml": "harness: codex\ndescription: The cx profile.\n",
    "codex.toml": 'web_search = "live"\n',
  });
  await idx.scan();
  const cfg = await idx.readConfig("cx");
  if (!cfg.doc) throw new Error("cx should be valid");
  expect(cfg.doc.settings).toEqual({ web_search: "live" });
  expect(cfg.hashes["codex.toml"]).toBe(await h.hashOf("cx", "codex.toml"));
  expect(cfg.hashes["settings.json"]).toBeNull();
  const res = await idx.writeConfig(
    "cx",
    { ...cfg.doc, settings: { web_search: "disabled", forbidden_commands: [["git", "push"]] } },
    cfg.hashes,
    human as Extract<typeof human, { kind: "human" }>,
  );
  expect(res.changed).toBe(true);
  expect(await h.hashOf("cx", "settings.json")).toBeNull();
  expect(parseToml(await h.read("cx", "codex.toml"))).toEqual({
    web_search: "disabled",
    forbidden_commands: [["git", "push"]],
  });
  expect(res.hashes["codex.toml"]).toBe(await h.hashOf("cx", "codex.toml"));
  expect(res.hashes["settings.json"]).toBeNull();
  // A stale hash is refused against codex.toml.
  await writeProfileFiles(h.db, h.home, "cx", { "codex.toml": 'web_search = "live"\n' });
  await expect(
    idx.writeConfig("cx", cfg.doc, res.hashes, human as Extract<typeof human, { kind: "human" }>),
  ).rejects.toMatchObject({ code: "changed_on_disk" });
});

test("an Antigravity profile's form writes antigravity.json (never settings.json)", async () => {
  await h.write("agy", {
    "profile.yaml": "harness: antigravity\ndescription: The agy profile.\n",
    "antigravity.json": '{ "deny": ["command(rm -rf)"] }\n',
  });
  await idx.scan();
  const cfg = await idx.readConfig("agy");
  if (!cfg.doc) throw new Error(`agy should be valid: ${JSON.stringify(cfg.issues)}`);
  expect(cfg.doc.settings).toEqual({ deny: ["command(rm -rf)"] });
  const res = await idx.writeConfig(
    "agy",
    { ...cfg.doc, settings: { deny: ["command(git push)"] } },
    cfg.hashes,
    human as Extract<typeof human, { kind: "human" }>,
  );
  expect(res.changed).toBe(true);
  expect(await h.hashOf("agy", "settings.json")).toBeNull();
  expect(JSON.parse(await h.read("agy", "antigravity.json"))).toEqual({
    deny: ["command(git push)"],
  });
});

test("an Antigravity profile's hash is keyed antigravity.json, and a stale one is refused", async () => {
  await h.write("agy-stale", {
    "profile.yaml": "harness: antigravity\ndescription: The agy-stale profile.\n",
    "antigravity.json": '{ "deny": ["command(rm -rf)"] }\n',
  });
  await idx.scan();
  const cfg = await idx.readConfig("agy-stale");
  if (!cfg.doc) throw new Error(`agy-stale should be valid: ${JSON.stringify(cfg.issues)}`);
  expect(cfg.hashes["antigravity.json"]).toBe(await h.hashOf("agy-stale", "antigravity.json"));
  expect(cfg.hashes["settings.json"]).toBeNull();
  // A stale hash is refused against antigravity.json.
  await writeProfileFiles(h.db, h.home, "agy-stale", {
    "antigravity.json": '{ "deny": ["command(git push)"] }\n',
  });
  await expect(
    idx.writeConfig(
      "agy-stale",
      { ...cfg.doc, settings: { deny: ["command(curl)"] } },
      cfg.hashes,
      human as Extract<typeof human, { kind: "human" }>,
    ),
  ).rejects.toMatchObject({ code: "changed_on_disk" });
  expect(JSON.parse(await h.read("agy-stale", "antigravity.json"))).toEqual({
    deny: ["command(git push)"],
  });
});

test("the lock holds a write: a loadValid started mid-write waits and sees the written file", async () => {
  await h.write("dev");
  await idx.scan();
  let entered: () => void = () => {};
  const inside = new Promise<void>((r) => {
    entered = r;
  });
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const real = ProfileIndex.prototype.context;
  let first = true;
  vi.spyOn(ProfileIndex.prototype, "context").mockImplementation(async function (
    this: ProfileIndex,
    use: "read" | "write",
  ) {
    if (first) {
      first = false;
      entered();
      await gate;
    }
    return real.call(this, use);
  });
  const write = idx.writeFile(
    "dev",
    "profile.yaml",
    yamlOf("dev", "effort: high\n"),
    await h.hashOf("dev", "profile.yaml"),
    agent,
  );
  await inside;
  let loaded = false;
  const load = idx.loadValid("dev").then((v) => {
    loaded = true;
    return v;
  });
  await new Promise((r) => setTimeout(r, 100));
  expect(loaded).toBe(false);
  release();
  await write;
  expect((await load).doc.yaml.effort).toBe("high");
});

test("create and remove hold the lock and both return; a readConfig started during create sees the finished profile", async () => {
  const created = idx.create(
    { harness: "claude", name: "fresh", displayName: "Fresh", description: "F." },
    human,
  );
  const read = idx.readConfig("fresh").catch((e) => e);
  await created;
  expect(await read).toMatchObject({ doc: expect.anything() });
  await idx.remove("fresh", human);
  const [row] = await h.db.select().from(schema.profiles).where(eq(schema.profiles.name, "fresh"));
  expect(row).toBeUndefined();
});

test("kits: a missing kit refuses an agent's write; adding a kit a local-runtime agent carries is the local copy", async () => {
  const kit = (name: string) =>
    writeKitFiles(h.db, h.home, name, { "kit.yaml": `description: The ${name} kit.\n` });
  // An earlier test's profile whose yaml doesn't parse would count as a local carrier of every kit (the rule fails
  // closed, kit-index.write.db.test.ts): remove those so this test sees only its own carriers.
  for (const r of await h.db.select().from(schema.profiles))
    if (!r.config) await new ConfigDocuments(h.db).removeOwner({ kind: "profile", id: r.name });
  await h.write("kitted", { "profile.yaml": yamlOf("kitted", "runner: this-machine-docker\n") });
  await idx.scan();
  const write = async (extra: string) =>
    idx.writeFile(
      "kitted",
      "profile.yaml",
      yamlOf("kitted", `runner: this-machine-docker\n${extra}`),
      await h.hashOf("kitted", "profile.yaml"),
      agent,
    );
  await expect(write("kits: [ghost]\n")).rejects.toMatchObject({
    code: "invalid_config",
    extra: {
      issues: [expect.objectContaining({ path: "profile.kits.0", message: "No such kit." })],
    },
  });
  await kit("acme");
  await seedConfigAgent(h.db, h.home, {
    handle: "loc-kit",
    yaml: "harness: claude\nrunner: this-machine-host\nkits: [acme]\n",
  });
  await expect(write("kits: [acme]\n")).rejects.toMatchObject({
    code: "invalid_config",
    extra: {
      issues: [
        expect.objectContaining({
          path: "kits.0",
          message: "Only people can change a kit whose profiles run on a Host runner.",
        }),
      ],
    },
  });
  await kit("plain");
  await write("kits: [plain]\n");
  expect(await h.read("kitted", "profile.yaml")).toContain("kits: [plain]");
});
