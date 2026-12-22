import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { schema } from "@brownie/db";
import type { Actor } from "@brownie/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { parse } from "yaml";
import { agentDoc, docAt, setAgentDoc, setAgentDocs } from "../../agents/testing/config-agents.ts";
import { agentRecords } from "../../principals/principal-store.ts";
import { SYSTEM } from "../../principals/viewer.ts";
import { profileDoc, writeProfileFiles } from "../../profiles/testing/profile-files.ts";
import { makeTestApp } from "../../test/helpers.ts";
import { A_HUMAN, seedTestUser } from "../../test/principals.ts";
import { callTool, mcpCall } from "../testing/mcp-client.ts";

const PROFILE_TOOLS = [
  "list_profiles",
  "get_profile",
  "create_profile",
  "write_profile_file",
  "delete_profile",
];
const TOKEN = "sk-ant-oat01-tpl";
const SECRET = "sekrit-profile-1";

let t: Awaited<ReturnType<typeof makeTestApp>>;
let url: string;
let repo: string;
const human: Actor = { kind: "human", ref: "k7x2m9qd", handle: "or" };
const tok: Record<string, string> = {};
const row = async (handle: string) => {
  const [r] = await agentRecords(t.db, SYSTEM, eq(schema.principals.handle, handle));
  if (!r) throw new Error(`no agent ${handle}`);
  return r;
};
const dirOf = (name: string) => path.join(t.brownieHome, "profiles", name);
/** A profile document's stored text; absent throws. */
const read = async (name: string, file: string) => {
  const d = await profileDoc(t.db, name, file);
  if (!d) throw new Error(`no ${file} for profile ${name}`);
  return d.content;
};
/** Whether the profile exists: it has a profile.yaml document. */
const exists = async (name: string) => (await profileDoc(t.db, name, "profile.yaml")) !== null;
const call = async (who: string, name: string, args: object) => {
  const r = await callTool(url, tok[who] as string, name, args);
  const text = r.content[0]?.text ?? "";
  return { err: r.isError === true, text, json: r.isError ? undefined : JSON.parse(text) };
};
const names = async (who: string) =>
  (
    (await mcpCall(url, tok[who] as string, "tools/list", {})).json.result.tools as {
      name: string;
    }[]
  ).map((x) => x.name);
const frames = () => vi.spyOn(t.app.bus, "publishAll");
const orgFrames = (spy: ReturnType<typeof frames>) =>
  spy.mock.calls.map(([m]) => m).filter((m) => m.type === "org_action");
const hashOf = async (who: string, name: string, file: string) =>
  (await call(who, "get_profile", { name })).json.files[file].hash as string;
const writeProfile = (name: string, yaml: string, files: Record<string, string> = {}) =>
  writeProfileFiles(t.db, t.brownieHome, name, {
    "profile.yaml": yaml,
    "AGENTS.md": `# ${name}\n`,
    ...files,
  });
const leaks = () => [TOKEN, SECRET, t.brownieHome, t.config.hostClaudeDir, homedir(), repo];

beforeAll(async () => {
  t = await makeTestApp();
  await seedTestUser(t.db, "or");
  url = `http://127.0.0.1:${t.app.agentListener.port}`;
  const credId = randomUUID();
  await t.db.insert(schema.credentials).values({
    id: credId,
    name: "work",
    harness: "claude",
    kind: "oauth_token",
    valueEnc: t.app.vault.seal(TOKEN, `credentials:${credId}`),
  });
  await t.db.insert(schema.credentials).values({
    id: randomUUID(),
    name: "team-key",
    harness: "codex",
    kind: "api_key",
    valueEnc: Buffer.from("x"),
  });
  await t.app.secrets.create({ key: "gh-key", displayName: "GitHub bot", value: SECRET }, SYSTEM);
  repo = mkdtempSync(path.join(tmpdir(), "repo-"));
  await t.app.projects.create({ name: "site", hostPath: repo }, SYSTEM, A_HUMAN);
  // A valid source profile with a skill and a files/ folder (which a copy leaves behind).
  await writeProfile(
    "dev",
    "display_name: Developer\ndescription: The source\nharness: claude\nrunner: this-machine-docker\n",
    {
      "AGENTS.md": "# Developer\n\nWrite code.\n",
      "settings.json": "{}",
      "skills/helper/SKILL.md": "---\nname: helper\ndescription: helps\n---\nBody\n",
      "files/note.txt": "not copied",
    },
  );
  await writeProfile("lead", "description: Leads\nharness: claude\nrunner: this-machine-docker\n");
  await t.app.profiles.scan();
  const create = (handle: string, extra: object = {}) =>
    t.app.agents.create(
      {
        profile: "dev",
        handle,
        displayName: handle,
        description: "",
        reportsTo: "or",
        credential: "work",
        ...extra,
      },
      human,
    );
  await create("hr-bot");
  await create("plain");
  // The agent Save as profile copies: a credential, a project and a spawn list, none of which a profile keeps.
  await create("seasoned", { displayName: "Seasoned", projects: ["site"], maySpawn: ["lead"] });
  // Chiefs of Staff list the org tools: one of the enabled owner "or", and two whose owners are disabled ("gone",
  // "hr-gone"), which are plain agent actors again. hr-bot is the last: the agent the refusals below are asserted on.
  await create("cos");
  await create("cos-gone");
  await seedTestUser(t.db, "gone");
  await t.sql`update agents set reports_to = (select id from principals where handle = 'gone') where id = (select id from principals where handle = 'cos-gone')`;
  await seedTestUser(t.db, "hr-gone");
  await t.sql`update agents set reports_to = (select id from principals where handle = 'hr-gone') where id = (select id from principals where handle = 'hr-bot')`;
  for (const h of ["cos", "cos-gone", "hr-bot"])
    await t.sql`update agents set chief_of_staff = true where id = (select id from principals where handle = ${h})`;
  await t.sql`update users set disabled_at = now() where id in (select id from principals where handle in ('gone', 'hr-gone'))`;
  for (const s of ["hr-bot", "plain", "cos", "cos-gone"])
    tok[s] = t.app.agentTokens.mint((await row(s)).id).token;
});
afterAll(() => t.close());

test("only a Chief of Staff lists the profile tools", async () => {
  const plain = await names("plain");
  for (const n of PROFILE_TOOLS) expect(plain).not.toContain(n);
  const hr = await names("hr-bot");
  for (const n of PROFILE_TOOLS) expect(hr).toContain(n);
});

test("list_profiles lists name, display name, description and validity", async () => {
  const r = await call("hr-bot", "list_profiles", {});
  expect(r.json).toContainEqual({
    name: "dev",
    display_name: "Developer",
    description: "The source",
    valid: true,
  });
  expect(r.json).toContainEqual({
    name: "lead",
    display_name: "lead",
    description: "Leads",
    valid: true,
  });
});

test("get_profile returns the files with hashes, the issues and the config", async () => {
  const r = await call("hr-bot", "get_profile", { name: "dev" });
  expect(r.json).toMatchObject({
    name: "dev",
    files: {
      "profile.yaml": { content: expect.stringContaining("The source"), hash: expect.any(String) },
      "AGENTS.md": { content: "# Developer\n\nWrite code.\n", hash: expect.any(String) },
      "mcp.json": null,
    },
    issues: [],
    config: {
      displayName: "Developer",
      description: "The source",
      runner: "this-machine-docker",
      bundledSkills: ["helper"],
    },
  });
  expect((await call("hr-bot", "get_profile", { name: "nope" })).text).toBe(
    "Profile nope not found.",
  );
});

test("create_profile without from writes the scaffold, lists it and publishes profile_created", async () => {
  const spy = frames();
  try {
    const r = await call("hr-bot", "create_profile", {
      harness: "claude",
      name: "scaffold",
      display_name: "Scaffold",
      description: "Fresh",
    });
    expect(r.err, r.text).toBe(false);
    expect(r.json).toEqual({ name: "scaffold", issues: [] });
    expect(parse(await read("scaffold", "profile.yaml"))).toEqual({
      display_name: "Scaffold",
      description: "Fresh",
      harness: "claude",
    });
    expect(await read("scaffold", "AGENTS.md")).toBe("# Scaffold\n");
    expect((await call("hr-bot", "list_profiles", {})).json).toContainEqual(
      expect.objectContaining({ name: "scaffold", valid: true }),
    );
    expect(orgFrames(spy)).toEqual([
      {
        type: "org_action",
        action: "profile_created",
        subjectKind: "profile",
        by: await t.refOf("hr-bot"),
        subject: "scaffold",
      },
    ]);
  } finally {
    spy.mockRestore();
  }
});

test("create_profile with a credential writes it to profile.yaml", async () => {
  const r = await call("hr-bot", "create_profile", {
    harness: "codex",
    name: "with-cred",
    description: "Keyed",
    credential: "team-key",
  });
  expect(r.err, r.text).toBe(false);
  expect(parse(await read("with-cred", "profile.yaml"))).toEqual({
    description: "Keyed",
    harness: "codex",
    credential: "team-key",
  });
  const bad = await call("hr-bot", "create_profile", {
    harness: "codex",
    name: "bad-cred",
    description: "Keyed",
    credential: "work",
  });
  expect(bad.err).toBe(true);
  expect(bad.text).toContain("work is a Claude Code credential; profile bad-cred runs on Codex.");
  expect(await exists("bad-cred")).toBe(false);
});

test("create_profile with from copies the files and skills, rewrites the identity and leaves files/ behind", async () => {
  const r = await call("hr-bot", "create_profile", {
    harness: "claude",
    name: "copy-of-dev",
    display_name: "Copy",
    description: "A copy",
    from: "dev",
  });
  expect(r.err, r.text).toBe(false);
  expect(r.json.name).toBe("copy-of-dev");
  const yaml = parse(await read("copy-of-dev", "profile.yaml"));
  expect(yaml).toMatchObject({
    display_name: "Copy",
    description: "A copy",
    runner: "this-machine-docker",
  });
  expect(await read("copy-of-dev", "AGENTS.md")).toBe(await read("dev", "AGENTS.md"));
  expect(await read("copy-of-dev", "settings.json")).toBe("{}");
  expect(existsSync(path.join(dirOf("copy-of-dev"), "skills", "helper", "SKILL.md"))).toBe(true);
  expect(existsSync(path.join(dirOf("copy-of-dev"), "files"))).toBe(false);
});

test("create_profile from_agent saves the agent as a profile without its credential, projects and may_spawn", async () => {
  const spy = frames();
  try {
    const r = await call("hr-bot", "create_profile", {
      harness: "claude",
      name: "seasoned-dev",
      description: "Saved from an agent",
      from_agent: await t.refOf("seasoned"),
    });
    expect(r.err, r.text).toBe(false);
    expect(r.json.name).toBe("seasoned-dev");
    const yaml = parse(await read("seasoned-dev", "profile.yaml"));
    expect(yaml).toMatchObject({
      display_name: "Seasoned",
      description: "Saved from an agent",
      runner: "this-machine-docker",
    });
    for (const gone of ["credential", "projects", "may_spawn"])
      expect(yaml).not.toHaveProperty(gone);
    expect(await read("seasoned-dev", "AGENTS.md")).toBe(await read("dev", "AGENTS.md"));
    expect((await call("hr-bot", "list_profiles", {})).json).toContainEqual(
      expect.objectContaining({ name: "seasoned-dev", valid: true }),
    );
    expect(orgFrames(spy)).toEqual([
      {
        type: "org_action",
        action: "profile_created",
        subjectKind: "profile",
        by: await t.refOf("hr-bot"),
        subject: "seasoned-dev",
      },
    ]);
  } finally {
    spy.mockRestore();
  }
});

test("create_profile from_agent takes a handle and refuses someone who isn't an agent", async () => {
  const r = await call("hr-bot", "create_profile", {
    harness: "claude",
    name: "plain-copy",
    description: "Plain",
    from_agent: "@plain",
  });
  expect(r.err, r.text).toBe(false);
  expect(await exists("plain-copy")).toBe(true);
  const ghost = await call("hr-bot", "create_profile", {
    harness: "claude",
    name: "ghost-copy",
    description: "Ghost",
    from_agent: "@ghost",
  });
  expect(ghost.err).toBe(true);
  expect(await exists("ghost-copy")).toBe(false);
});

test("create_profile refuses an existing name, a missing source, a reserved name and both sources, and writes nothing", async () => {
  expect(
    (
      await call("hr-bot", "create_profile", {
        harness: "claude",
        name: "dev",
        description: "Again",
      })
    ).text,
  ).toBe("name: A profile with this name exists.");
  expect(
    (
      await call("hr-bot", "create_profile", {
        harness: "claude",
        name: "dev",
        description: "Self",
        from: "dev",
      })
    ).text,
  ).toBe("name: A profile with this name exists.");
  expect(
    (
      await call("hr-bot", "create_profile", {
        harness: "claude",
        name: "gone",
        description: "G",
        from: "nope",
      })
    ).text,
  ).toBe("Profile nope not found.");
  const reserved = await call("hr-bot", "create_profile", {
    harness: "claude",
    name: "new",
    description: "N",
  });
  expect(reserved.err).toBe(true);
  expect(reserved.text).toBe(
    "Input validation error: Invalid arguments for tool create_profile: name: That name is reserved.",
  );
  const noDescription = await call("hr-bot", "create_profile", {
    harness: "claude",
    name: "undescribed",
  });
  expect(noDescription.err).toBe(true);
  expect(noDescription.text).toContain("description");
  const both = await call("hr-bot", "create_profile", {
    harness: "claude",
    name: "both",
    description: "B",
    from: "dev",
    from_agent: "@plain",
  });
  expect(both.err).toBe(true);
  expect(both.text).toContain("Pick a profile or an agent to copy, not both.");
  for (const n of ["new", "gone", "undescribed", "both"]) expect(await exists(n)).toBe(false);
});

test("create_profile from an invalid source says so and leaves no folder", async () => {
  await writeProfile(
    "broken",
    "description: Broken\nharness: claude\nrunner: this-machine-docker\n",
    {
      "settings.json": "{ not json",
    },
  );
  const r = await call("hr-bot", "create_profile", {
    harness: "claude",
    name: "copy-of-broken",
    description: "Copy",
    from: "broken",
  });
  expect(r).toMatchObject({ err: true, text: "Profile broken has errors; fix it first." });
  expect(await exists("copy-of-broken")).toBe(false);
});

test("write_profile_file writes the file, returns its new hash, and get_profile reads that hash back", async () => {
  const base = await hashOf("hr-bot", "dev", "AGENTS.md");
  const r = await call("hr-bot", "write_profile_file", {
    name: "dev",
    file: "AGENTS.md",
    content: "# Developer\n\nWrite tests too.\n",
    base_hash: base,
  });
  expect(r.err, r.text).toBe(false);
  expect(await read("dev", "AGENTS.md")).toBe("# Developer\n\nWrite tests too.\n");
  expect(r.json.hash).toBe(await hashOf("hr-bot", "dev", "AGENTS.md"));
  expect(r.json.hash).not.toBe(base);
});

test("write_profile_file with a stale hash names the file and refuses the write", async () => {
  const before = await read("dev", "profile.yaml");
  const r = await call("hr-bot", "write_profile_file", {
    name: "dev",
    file: "profile.yaml",
    content: before.replace("The source", "Changed"),
    base_hash: "stale",
  });
  expect(r).toMatchObject({
    err: true,
    text: "profile.yaml changed since you read it; call get_profile again.",
  });
  expect(await read("dev", "profile.yaml")).toBe(before);
});

test("write_profile_file can't make a profile run locally; the refusal names the field and writes nothing", async () => {
  const before = await read("dev", "profile.yaml");
  const r = await call("hr-bot", "write_profile_file", {
    name: "dev",
    file: "profile.yaml",
    content: before.replace("runner: this-machine-docker", "runner: this-machine-host"),
    base_hash: await hashOf("hr-bot", "dev", "profile.yaml"),
  });
  expect(r.err).toBe(true);
  expect(r.text).toContain("runner");
  expect(await read("dev", "profile.yaml")).toBe(before);
});

test("write_profile_file refuses can_spawn, as an argument and in profile.yaml", async () => {
  const before = await read("dev", "profile.yaml");
  const arg = await call("hr-bot", "write_profile_file", {
    name: "dev",
    file: "AGENTS.md",
    content: "# Developer\n",
    base_hash: await hashOf("hr-bot", "dev", "AGENTS.md"),
    can_spawn: ["dev"],
  });
  expect(arg.err).toBe(true);
  expect(arg.text).toContain("can_spawn");
  const inYaml = await call("hr-bot", "write_profile_file", {
    name: "dev",
    file: "profile.yaml",
    content: `${before}can_spawn:\n  - dev\n`,
    base_hash: await hashOf("hr-bot", "dev", "profile.yaml"),
  });
  expect(inYaml).toMatchObject({ err: true, text: "profile.can_spawn: Unknown field." });
  expect(await read("dev", "profile.yaml")).toBe(before);
});

test("write_profile_file refuses a settings.json key outside the allowlist and leaves the file untouched", async () => {
  const before = await read("dev", "settings.json");
  const r = await call("hr-bot", "write_profile_file", {
    name: "dev",
    file: "settings.json",
    content: JSON.stringify({ hooks: { PreToolUse: [] } }),
    base_hash: await hashOf("hr-bot", "dev", "settings.json"),
  });
  expect(r.err).toBe(true);
  expect(r.text).toMatch(/hooks/);
  expect(await read("dev", "settings.json")).toBe(before);
});

test("write_profile_file refuses AGENTS.md over 256 KiB in the schema, and publishes no org_action", async () => {
  const before = await read("dev", "AGENTS.md");
  const big = await call("hr-bot", "write_profile_file", {
    name: "dev",
    file: "AGENTS.md",
    content: "x".repeat(256 * 1024 + 1),
    base_hash: await hashOf("hr-bot", "dev", "AGENTS.md"),
  });
  expect(big.err).toBe(true);
  expect(big.text).toContain("256 KiB");
  expect(await read("dev", "AGENTS.md")).toBe(before);
  const spy = frames();
  try {
    await call("hr-bot", "write_profile_file", {
      name: "dev",
      file: "AGENTS.md",
      content: "# Developer\n",
      base_hash: await hashOf("hr-bot", "dev", "AGENTS.md"),
    });
    expect(orgFrames(spy)).toEqual([]);
  } finally {
    spy.mockRestore();
  }
});

test("delete_profile of a profile someone may spawn is refused with the names, and nothing is deleted", async () => {
  const r = await call("hr-bot", "delete_profile", { name: "lead" });
  expect(r).toMatchObject({
    err: true,
    text: `Can't delete lead: <@${await t.refOf("seasoned")}|seasoned> may spawn it. Remove it from their Spawning first.`,
  });
  expect(await exists("lead")).toBe(true);
});

test("delete_profile deletes a profile nobody may spawn; a second delete is not found", async () => {
  const r = await call("hr-bot", "delete_profile", { name: "scaffold" });
  expect(r.err, r.text).toBe(false);
  expect(r.json).toEqual({ name: "scaffold", deleted: true });
  expect(await exists("scaffold")).toBe(false);
  expect((await call("hr-bot", "list_profiles", {})).json).not.toContainEqual(
    expect.objectContaining({ name: "scaffold" }),
  );
  expect((await call("hr-bot", "delete_profile", { name: "scaffold" })).text).toBe(
    "Profile scaffold not found.",
  );
});

test("no profile tool result holds a secret value, a credential token or a host path", async () => {
  await writeProfileFiles(t.db, t.brownieHome, "lead", {
    "mcp.json": JSON.stringify({ mcpServers: { gh: { command: "gh", env: { T: "$" + "{S}" } } } }),
  });
  await t.app.profiles.scan();
  // [tool, args, expectError]: only the calls marked true are meant to fail; every other call must succeed.
  const calls: [string, object, boolean][] = [
    ["list_profiles", {}, false],
    ["get_profile", { name: "lead" }, false],
    ["get_profile", { name: "dev" }, false],
    ["create_profile", { harness: "claude", name: "scan-1", description: "S" }, false],
    [
      "create_profile",
      { harness: "claude", name: "scan-2", description: "S", from: "lead" },
      false,
    ],
    [
      "create_profile",
      { harness: "claude", name: "scan-3", description: "S", from_agent: "@seasoned" },
      false,
    ],
    ["get_profile", { name: "scan-3" }, false],
    ["delete_profile", { name: "scan-1" }, false],
    ["delete_profile", { name: "lead" }, true],
    ["get_profile", { name: "nope" }, true],
    ["create_profile", { harness: "claude", name: "scan-2", description: "S" }, true],
    [
      "write_profile_file",
      { name: "lead", file: "settings.json", content: "{}", base_hash: "stale" },
      true,
    ],
  ];
  for (const [name, args, expectError] of calls) {
    const r = await call("hr-bot", name, args);
    expect(r.err, `${name} ${expectError ? "should have failed" : `failed: ${r.text}`}`).toBe(
      expectError,
    );
    for (const bad of leaks()) expect(r.text, `${name} leaked ${bad}`).not.toContain(bad);
  }
  const g = await call("hr-bot", "get_profile", { name: "lead" });
  const written = await call("hr-bot", "write_profile_file", {
    name: "lead",
    file: "AGENTS.md",
    content: "# Lead\n",
    base_hash: g.json.files["AGENTS.md"].hash,
  });
  expect(written.err, written.text).toBe(false);
  for (const r of [g, written])
    for (const bad of leaks()) expect(r.text, `leaked ${bad}`).not.toContain(bad);
  expect(g.text).toContain("$" + "{S}");
});

test("create_profile from_agent by an agent leaves the agent's browser key out of the profile", async () => {
  const ref = await t.refOf("seasoned");
  const file = docAt(t.db, ref, "agent.yaml");
  const original = await agentDoc(file);
  await setAgentDoc(file, `${original}browser:\n  enabled: true\n`);
  try {
    const r = await call("hr-bot", "create_profile", {
      harness: "claude",
      name: "seasoned-nobrowser",
      description: "Saved from an agent",
      from_agent: ref,
    });
    expect(r.err, r.text).toBe(false);
    expect(parse(await read("seasoned-nobrowser", "profile.yaml"))).not.toHaveProperty("browser");
  } finally {
    await setAgentDoc(file, original);
  }
});

test.each([
  ["enabled", "browser:\n  enabled: true\n"],
  ["proxy", "browser:\n  proxy:\n    server: socks5://p.example.com:1080\n"],
])(
  "write_profile_file refuses a browser %s change: the Browser setting is for humans",
  async (_n, extra) => {
    const before = await read("dev", "profile.yaml");
    const r = await call("hr-bot", "write_profile_file", {
      name: "dev",
      file: "profile.yaml",
      content: `${before}${extra}`,
      base_hash: await hashOf("hr-bot", "dev", "profile.yaml"),
    });
    expect(r.err).toBe(true);
    expect(r.text).toContain("The Browser setting is for humans.");
    expect(await read("dev", "profile.yaml")).toBe(before);
  },
);

test("write_profile_file's description says the Browser setting is for humans", async () => {
  const tools = (await mcpCall(url, tok["hr-bot"] as string, "tools/list", {})).json.result
    .tools as { name: string; description: string }[];
  expect(tools.find((x) => x.name === "write_profile_file")?.description).toContain(
    "runtime, image, permission mode and the Browser setting are for humans",
  );
});

// The human-only profile fields: a regular agent (hr-bot) keeps today's refusal, a Chief of Staff of an enabled owner
// writes them, and one whose owner is disabled is refused like a regular agent.
const writers = [
  ["regular agent refused", "hr-bot", false],
  ["Chief of Staff allowed", "cos", true],
  ["Chief of Staff of a disabled owner refused", "cos-gone", false],
] as const;

test.each(
  [
    ["browser", "browser:\n  enabled: true\n", "The Browser setting is for humans."],
    ["permission_mode", "permission_mode: bypass\n", "permission_mode"],
    ["a tier-2 env name", "env:\n  HTTPS_PROXY: http://p.example.com\n", "HTTPS_PROXY"],
  ].flatMap(([rule, extra, text]) =>
    writers.map(([who, caller, allowed]) => [rule, who, caller, allowed, extra, text] as const),
  ),
)("write_profile_file with %s: %s", async (_rule, _who, caller, allowed, extra, text) => {
  const name = `w-${caller}-${randomUUID().slice(0, 6)}`;
  await writeProfile(name, "description: w\nharness: claude\nrunner: this-machine-docker\n");
  await t.app.profiles.scan();
  const before = await read(name, "profile.yaml");
  const r = await call(caller, "write_profile_file", {
    name,
    file: "profile.yaml",
    content: `${before}${extra}`,
    base_hash: await hashOf(caller, name, "profile.yaml"),
  });
  if (allowed) {
    expect(r.err, r.text).toBe(false);
    expect(await read(name, "profile.yaml")).toContain((extra ?? "").trim().split("\n")[0] ?? "");
  } else {
    expect(r.err).toBe(true);
    expect(r.text).toContain(text);
    expect(await read(name, "profile.yaml")).toBe(before);
  }
});

// Spec §3.3 (CTO ruling): a Chief of Staff acting for its owner changes a profile's runtime as a human can, through the
// human's checks (Codex's local needs its risk id; Claude Code's needs none); a plain agent never changes a runtime.
const CODEX_RISK = "Running Codex on a Host runner needs your explicit acknowledgement.";
test.each(
  (
    [
      ["docker to local", "docker", "local"],
      ["local to docker", "local", "docker"],
    ] as const
  ).flatMap(([d, from, to]) =>
    writers.map(([, caller, allowed]) => [d, caller, allowed, from, to] as const),
  ),
)(
  "write_profile_file changing a Claude profile's runtime %s by %s",
  async (_d, caller, allowed, from, to) => {
    const name = `l-${caller}-${from}`;
    await writeProfile(
      name,
      `description: w\nharness: claude\nrunner: ${from === "local" ? "this-machine-host" : "this-machine-docker"}\n`,
    );
    await t.app.profiles.scan();
    const before = await read(name, "profile.yaml");
    const r = await call(caller, "write_profile_file", {
      name,
      file: "profile.yaml",
      content: before.replace(
        `runner: ${from === "local" ? "this-machine-host" : "this-machine-docker"}`,
        `runner: ${to === "local" ? "this-machine-host" : "this-machine-docker"}`,
      ),
      base_hash: await hashOf(caller, name, "profile.yaml"),
    });
    if (allowed) {
      expect(r.err, r.text).toBe(false);
      expect(await read(name, "profile.yaml")).toContain(
        `runner: ${to === "local" ? "this-machine-host" : "this-machine-docker"}`,
      );
    } else {
      expect(r.err).toBe(true);
      expect(await read(name, "profile.yaml")).toBe(before);
    }
  },
);

test.each(writers)(
  "write_profile_file switching a Codex profile to local: %s",
  async (_who, caller, allowed) => {
    const name = `cx-${caller}`;
    await writeProfile(name, "description: w\nharness: codex\nrunner: this-machine-docker\n");
    await t.app.profiles.scan();
    const before = await read(name, "profile.yaml");
    const write = async (extra: object = {}) =>
      call(caller, "write_profile_file", {
        name,
        file: "profile.yaml",
        content: before.replace("runner: this-machine-docker", "runner: this-machine-host"),
        base_hash: await hashOf(caller, name, "profile.yaml"),
        ...extra,
      });
    if (!allowed) {
      const r = await write({ acknowledged_risk: "codex-local" });
      expect(r.err).toBe(true);
      expect(r.text).not.toContain(CODEX_RISK);
      expect(await read(name, "profile.yaml")).toBe(before);
      return;
    }
    for (const extra of [{}, { acknowledged_risk: "local" }]) {
      const r = await write(extra);
      expect(r).toMatchObject({ err: true });
      expect(r.text).toContain(CODEX_RISK);
      expect(await read(name, "profile.yaml")).toBe(before);
    }
    const ok = await write({ acknowledged_risk: "codex-local" });
    expect(ok.err, ok.text).toBe(false);
    expect(await read(name, "profile.yaml")).toContain("runner: this-machine-host");
  },
);

// A stored runtime that doesn't resolve (hand-broken) is no local runtime to keep: writing local over it is a switch.
test.each(["runner: kube\n", "runner: 7\n", "runner: [local\n"])(
  "a Chief of Staff writing a Codex profile's runner: this-machine-host over %j needs the risk id",
  async (broken) => {
    const name = `cx-broken-${randomUUID().slice(0, 6)}`;
    await writeProfile(name, `description: w\nharness: codex\n${broken}`);
    await t.app.profiles.scan();
    const stored = await read(name, "profile.yaml");
    const write = async (extra: object = {}) =>
      call("cos", "write_profile_file", {
        name,
        file: "profile.yaml",
        content: "description: w\nharness: codex\nrunner: this-machine-host\n",
        base_hash: await hashOf("cos", name, "profile.yaml"),
        ...extra,
      });
    const r = await write();
    expect(r.err).toBe(true);
    expect(r.text).toContain(CODEX_RISK);
    expect(await read(name, "profile.yaml")).toBe(stored);
    const ok = await write({ acknowledged_risk: "codex-local" });
    expect(ok.err, ok.text).toBe(false);
    expect(await read(name, "profile.yaml")).toContain("runner: this-machine-host");
  },
);

// A copy of a local profile, or of a local agent's config, is a new local profile: the human's acknowledgement.
test.each(writers)(
  "create_profile copying a local Codex profile: %s",
  async (_who, caller, allowed) => {
    await writeProfile("cx-src", "description: w\nharness: codex\nrunner: this-machine-host\n");
    await t.app.profiles.scan();
    const name = `cx-copy-${caller}`;
    const copy = (extra: object = {}) =>
      call(caller, "create_profile", {
        name,
        description: "A copy",
        harness: "codex",
        from: "cx-src",
        ...extra,
      });
    if (!allowed) {
      expect((await copy({ acknowledged_risk: "codex-local" })).err).toBe(true);
      expect(await exists(name)).toBe(false);
      return;
    }
    const r = await copy();
    expect(r.err).toBe(true);
    expect(r.text).toContain(CODEX_RISK);
    expect(await exists(name)).toBe(false);
    const ok = await copy({ acknowledged_risk: "codex-local" });
    expect(ok.err, ok.text).toBe(false);
    expect(await read(name, "profile.yaml")).toMatch(/^runner: this-machine-host$/m);
  },
);

test.each(writers)(
  "create_profile copying a local Claude profile needs no argument for a Chief of Staff: %s",
  async (_who, caller, allowed) => {
    await writeProfile("cl-src", "description: w\nharness: claude\nrunner: this-machine-host\n");
    await t.app.profiles.scan();
    const name = `cl-copy-${caller}`;
    const r = await call(caller, "create_profile", {
      name,
      description: "A copy",
      harness: "claude",
      from: "cl-src",
    });
    expect(r.err, r.text).toBe(!allowed);
    expect(await exists(name)).toBe(allowed);
  },
);

test.each(writers)("create_profile from a local Codex agent: %s", async (_who, caller, allowed) => {
  const handle = `cx-agent-${caller}`;
  await t.app.agents.create(
    {
      profile: "dev",
      handle,
      displayName: handle,
      description: "",
      reportsTo: "or",
      credential: "work",
    },
    human,
  );
  await setAgentDocs(t.db, await t.refOf(handle), {
    "agent.yaml": "harness: codex\nrunner: this-machine-host\ncredential: team-key\n",
    "settings.json": null,
  });
  const name = `cx-saved-${caller}`;
  const save = (extra: object = {}) =>
    call(caller, "create_profile", {
      name,
      description: "Saved",
      harness: "codex",
      from_agent: `@${handle}`,
      ...extra,
    });
  if (!allowed) {
    expect((await save({ acknowledged_risk: "codex-local" })).err).toBe(true);
    expect(await exists(name)).toBe(false);
    return;
  }
  const r = await save();
  expect(r.err).toBe(true);
  expect(r.text).toContain(CODEX_RISK);
  expect(await exists(name)).toBe(false);
  const ok = await save({ acknowledged_risk: "codex-local" });
  expect(ok.err, ok.text).toBe(false);
  expect(await read(name, "profile.yaml")).toMatch(/^runner: this-machine-host$/m);
});

test("a Chief of Staff still edits a local profile's other fields", async () => {
  await writeProfile("l-other", "description: w\nharness: claude\nrunner: this-machine-host\n");
  await t.app.profiles.scan();
  const before = await read("l-other", "profile.yaml");
  const r = await call("cos", "write_profile_file", {
    name: "l-other",
    file: "profile.yaml",
    content: before.replace("description: w", "description: edited"),
    base_hash: await hashOf("cos", "l-other", "profile.yaml"),
  });
  expect(r.err, r.text).toBe(false);
  expect(await read("l-other", "profile.yaml")).toContain("description: edited");
});
