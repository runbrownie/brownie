import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { schema } from "@brownie/db";
import { LOCAL_RUNTIME_REFUSAL, PROFILE_FILES } from "@brownie/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, test } from "vitest";
import { localRefusalFor } from "../agents/config-validate.ts";
import { OrgRefusedError } from "../agents/errors.ts";
import { agentDoc, docAt, seedConfigAgent, setAgentDocs } from "../agents/testing/config-agents.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { seedTestUser } from "../test/principals.ts";
import { agentConfigDir, agentWorkdir } from "../workspace/paths.ts";
import type { ProfileIndex } from "./profile-index.ts";
import { profileDoc, writeProfileFiles } from "./testing/profile-files.ts";
import {
  agent,
  human,
  makeProfileHarness,
  type ProfileHarness,
  seedAgentActors,
} from "./testing/profile-harness.ts";
import { BYPASS_NEEDS_SANDBOX } from "./validate.ts";

let h: ProfileHarness;
let idx: ProfileIndex;
let home: string;
const hr = agent;
let actors: Awaited<ReturnType<typeof seedAgentActors>>;

const dirOf = (n: string) => path.join(home, "profiles", n);
const fileOf = (n: string, f: string) => path.join(dirOf(n), f);
/** A document's text, or a tree file's from disk. */
const read = async (n: string, f: string) =>
  (PROFILE_FILES as readonly string[]).includes(f)
    ? ((await profileDoc(h.db, n, f))?.content ?? null)
    : readFileSync(fileOf(n, f), "utf8");
/** Whether anything of profile `n` exists: a document, a row or its folder. */
const exists = async (n: string) =>
  (await profileDoc(h.db, n, "profile.yaml")) !== null ||
  (await h.db.select().from(schema.profiles).where(eq(schema.profiles.name, n))).length > 0 ||
  existsSync(dirOf(n));
const b = (from: string, name: string) => ({
  from,
  name,
  displayName: `Copy ${name}`,
  description: "A copy",
});

const SRC_YAML = `# keep this comment
display_name: Dev
description: Original
harness: claude
runner: this-machine-docker
effort: high # trailing note
`;
const source = (name: string, files: Record<string, string> = {}) =>
  writeProfileFiles(h.db, home, name, {
    "profile.yaml": SRC_YAML,
    "AGENTS.md": "# persona\n",
    ...files,
  });

beforeAll(async () => {
  h = await makeProfileHarness();
  idx = h.idx;
  home = h.home;
  await seedTestUser(h.db, "or");
  actors = await seedAgentActors(h.db, home);
});
afterAll(() => h.close());

test("a copy rewrites display_name and description and keeps comments", async () => {
  await source("src1", { "AGENTS.md": "# persona\n" });
  await idx.scan();
  const { issues } = await idx.copyFrom(b("src1", "copy1"), human);
  expect(issues.filter((i) => i.severity === "error")).toEqual([]);
  const text = await read("copy1", "profile.yaml");
  expect(text).toContain("# keep this comment");
  expect(text).toContain("# trailing note");
  expect(text).not.toMatch(/^name:/m);
  expect(text).toMatch(/^display_name: Copy copy1$/m);
  expect(text).toMatch(/^description: A copy$/m);
  const [row] = await h.db.select().from(schema.profiles).where(eq(schema.profiles.name, "copy1"));
  expect(row?.valid).toBe(true);
  expect(row?.config?.displayName).toBe("Copy copy1");
});

test("a copy without a display name drops the source's: the new one defaults to its folder name", async () => {
  await source("src-nd");
  await idx.scan();
  await idx.copyFrom({ from: "src-nd", name: "copy-nd", description: "Mine." }, human);
  const text = await read("copy-nd", "profile.yaml");
  expect(text).not.toContain("display_name");
  expect(text).toMatch(/^description: Mine\.$/m);
  expect((await idx.scanOne("copy-nd"))?.config?.displayName).toBe("copy-nd");
});

test("settings.json, mcp.json and AGENTS.md are copied byte for byte; files/ and avatar.svg are not", async () => {
  await source("src2", {
    "settings.json": '{ "hooks":   {"Stop": []} }\n',
    "mcp.json": '{"mcpServers":{}}',
    "AGENTS.md": "# persona\r\n\ttabs\n",
    "files/notes.txt": "x",
    "avatar.svg": "<svg xmlns='http://www.w3.org/2000/svg'/>",
    "skills/a/SKILL.md": "---\nname: a\ndescription: d\n---\nbody\n",
    "skills/a/sub/extra.txt": "deep",
  });
  await idx.scan();
  await idx.copyFrom(b("src2", "copy2"), human);
  for (const f of ["settings.json", "mcp.json", "AGENTS.md"])
    expect(await read("copy2", f)).toBe(await read("src2", f));
  expect(await read("copy2", "skills/a/SKILL.md")).toBe(await read("src2", "skills/a/SKILL.md"));
  expect(await read("copy2", "skills/a/sub/extra.txt")).toBe("deep");
  expect(existsSync(fileOf("copy2", "files"))).toBe(false);
  expect(existsSync(fileOf("copy2", "avatar.svg"))).toBe(false);
});

test.each([
  ["a symlinked skill entry", "entry", "skills/b must be a folder, not a link."],
  ["a link inside a skill", "inner", "skills/a/link.md must be a file, not a link."],
  ["a symlinked skills/", "root", "skills/ must be a folder, not a link."],
])("%s refuses the whole copy and leaves no folder behind", async (_n, kind, message) => {
  const name = `lnk-${kind}`;
  await source(name);
  const outside = path.join(home, "outside");
  mkdirSync(path.join(outside, "x"), { recursive: true });
  writeFileSync(path.join(outside, "f.md"), "secret");
  mkdirSync(dirOf(name), { recursive: true });
  if (kind === "root") symlinkSync(outside, fileOf(name, "skills"));
  else {
    mkdirSync(fileOf(name, "skills/a"), { recursive: true });
    writeFileSync(fileOf(name, "skills/a/SKILL.md"), "---\nname: a\ndescription: d\n---\n");
    if (kind === "entry") symlinkSync(path.join(outside, "x"), fileOf(name, "skills/b"));
    else symlinkSync(path.join(outside, "f.md"), fileOf(name, "skills/a/link.md"));
  }
  await idx.scan();
  const to = `to-${kind}`;
  await expect(idx.copyFrom(b(name, to), human)).rejects.toThrow(message);
  expect(await exists(to)).toBe(false);
  expect(readdirSync(path.join(home, "profiles"))).not.toContain(to);
  expect(await h.db.select().from(schema.profiles).where(eq(schema.profiles.name, to))).toEqual([]);
});

test("an existing target name is a 409 on name and the target is untouched", async () => {
  await source("src3");
  await source("taken", { "AGENTS.md": "mine\n" });
  await idx.scan();
  await expect(idx.copyFrom(b("src3", "taken"), human)).rejects.toMatchObject({
    status: 409,
    extra: { fields: { name: expect.any(String) } },
  });
  expect(await read("taken", "AGENTS.md")).toBe("mine\n");
});

test("copying onto the source's own name is refused at once", async () => {
  await source("same");
  await idx.scan();
  await expect(idx.copyFrom(b("same", "same"), human)).rejects.toMatchObject({
    status: 409,
    extra: { fields: { name: expect.any(String) } },
  });
});

test("two crossed copies both return instead of deadlocking", async () => {
  await source("ca");
  await source("cb");
  await idx.scan();
  const results = await Promise.allSettled([
    idx.copyFrom(b("ca", "cb"), human),
    idx.copyFrom(b("cb", "ca"), human),
  ]);
  expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
});

test("a source with errors is refused", async () => {
  await source("broken", { "settings.json": "{ nope" });
  await idx.scan();
  await expect(idx.copyFrom(b("broken", "from-broken"), human)).rejects.toThrow(
    "Profile broken has errors; fix it first.",
  );
  expect(await exists("from-broken")).toBe(false);
});

test("an unknown source is a 404", async () => {
  await expect(idx.copyFrom(b("ghost", "from-ghost"), human)).rejects.toMatchObject({
    status: 404,
  });
});

test("an agent can't copy a local source", async () => {
  await source("localsrc", {
    "profile.yaml": "description: L.\nharness: claude\nrunner: this-machine-host\n",
  });
  await idx.scan();
  await expect(idx.copyFrom(b("localsrc", "c-localsrc"), hr)).rejects.toThrow(
    new OrgRefusedError(LOCAL_RUNTIME_REFUSAL),
  );
  expect(await exists("c-localsrc")).toBe(false);
});

test("an agent copies a source holding hooks and gets no errors", async () => {
  await source("hooky", {
    "settings.json": JSON.stringify({
      hooks: { Stop: [{ hooks: [{ type: "command", command: "true" }] }] },
    }),
  });
  await idx.scan();
  const { issues } = await idx.copyFrom(b("hooky", "hooky-copy"), hr);
  expect(issues.filter((i) => i.severity === "error")).toEqual([]);
  expect(await read("hooky-copy", "settings.json")).toBe(await read("hooky", "settings.json"));
});

test("a copy named new is a 400 on name, and nothing is written", async () => {
  await source("src-new");
  await idx.scan();
  await expect(idx.copyFrom(b("src-new", "new"), human)).rejects.toMatchObject({
    status: 400,
    extra: { fields: { name: "That name is reserved." } },
  });
  expect(await exists("new")).toBe(false);
});

test("Review Focus 1: a source without a description is refused", async () => {
  await source("nodesc-src", { "profile.yaml": "harness: claude\ndisplay_name: X\n" });
  await idx.scan();
  await expect(idx.copyFrom(b("nodesc-src", "from-nodesc"), human)).rejects.toMatchObject({
    status: 409,
    code: "profile_invalid",
  });
  expect(await exists("from-nodesc")).toBe(false);
});

const AGENT_YAML = `# the agent's own note
harness: claude
runner: this-machine-docker
model: opus
credential: team
projects: [factory]
may_spawn: [designer]
skills: [tdd]
`;

/** An agent with a full config/ (yaml, persona, settings, mcp, avatar, a bundled skill) and a workspace file. */
async function sourceAgent(handle: string, yaml = AGENT_YAML) {
  const a = await seedConfigAgent(h.db, home, { handle, yaml });
  const cfg = agentConfigDir(home, a.ref);
  const put = (rel: string, c: string) => {
    mkdirSync(path.dirname(path.join(cfg, rel)), { recursive: true });
    writeFileSync(path.join(cfg, rel), c);
  };
  await setAgentDocs(h.db, a.ref, {
    "persona.md": "# agent persona\n",
    "settings.json": '{ "hooks": {} }\n',
    "mcp.json": '{"mcpServers":{}}',
  });
  put("avatar.svg", "<svg xmlns='http://www.w3.org/2000/svg'/>");
  put("skills/mine/SKILL.md", "---\nname: mine\ndescription: d\n---\nbody\n");
  const ws = agentWorkdir(home, a.ref);
  mkdirSync(ws, { recursive: true });
  writeFileSync(path.join(ws, "notes.txt"), "private");
  return { ...a, cfg };
}

test("fromAgent drops credential, projects and may_spawn, keeps runtime, sets the description, and never copies workspace/", async () => {
  const a = await sourceAgent("saver");
  const { issues } = await idx.fromAgent(
    { name: "saved", description: "Saved from an agent.", agentRef: a.ref },
    human,
  );
  expect(issues.filter((i) => i.severity === "error")).toEqual([]);
  const text = await read("saved", "profile.yaml");
  expect(text).not.toMatch(/^(credential|projects|may_spawn):/m);
  expect(text).toMatch(/^runner: this-machine-docker$/m);
  expect(text).toMatch(/^model: opus$/m);
  expect(text).toMatch(/^description: Saved from an agent\.$/m);
  // No display name given: the agent's display name (its handle in the fixture).
  expect(text).toMatch(/^display_name: saver$/m);
  expect(text).toContain("# the agent's own note");
  // The persona is saved as the profile's AGENTS.md.
  for (const [f, doc] of [
    ["AGENTS.md", "persona.md"],
    ["settings.json", "settings.json"],
    ["mcp.json", "mcp.json"],
  ] as const)
    expect(await read("saved", f)).toBe(await agentDoc(docAt(h.db, a.ref, doc)));
  for (const f of ["avatar.svg", "skills/mine/SKILL.md"])
    expect(await read("saved", f)).toBe(readFileSync(path.join(a.cfg, f), "utf8"));
  expect(await profileDoc(h.db, "saved", "agent.yaml")).toBeNull();
  expect(existsSync(fileOf("saved", "workspace"))).toBe(false);
  expect(existsSync(fileOf("saved", "notes.txt"))).toBe(false);
  const row = await idx.scanOne("saved");
  expect(row?.valid).toBe(true);
  expect(row?.config?.bundledSkills).toEqual(["mine"]);
});

test("fromAgent takes a given display name", async () => {
  const a = await sourceAgent("named");
  await idx.fromAgent(
    { name: "saved-named", displayName: "Nice", description: "D.", agentRef: a.ref },
    human,
  );
  expect(await read("saved-named", "profile.yaml")).toMatch(/^display_name: Nice$/m);
});

test("fromAgent with a multi-line description is a 400 One line only., and nothing is written", async () => {
  const a = await sourceAgent("multi");
  await expect(
    idx.fromAgent({ name: "saved-multi", description: "one\ntwo", agentRef: a.ref }, human),
  ).rejects.toMatchObject({ status: 400, extra: { fields: { description: "One line only." } } });
  expect(await exists("saved-multi")).toBe(false);
});

test("fromAgent onto an existing profile is a 409 on name", async () => {
  const a = await sourceAgent("onto");
  await source("taken-fa", { "AGENTS.md": "mine\n" });
  await expect(
    idx.fromAgent({ name: "taken-fa", description: "D.", agentRef: a.ref }, human),
  ).rejects.toMatchObject({ status: 409, extra: { fields: { name: expect.any(String) } } });
  expect(await read("taken-fa", "AGENTS.md")).toBe("mine\n");
});

test("fromAgent from an unknown agent is a 404", async () => {
  await expect(
    idx.fromAgent({ name: "saved-ghost", description: "D.", agentRef: "zzzzzzzz" }, human),
  ).rejects.toMatchObject({ status: 404 });
  expect(await exists("saved-ghost")).toBe(false);
});

test("rule 7: an agent can't save a local-runtime agent as a profile; a human can", async () => {
  const a = await sourceAgent("localy", "harness: claude\nrunner: this-machine-host\n");
  await expect(
    idx.fromAgent({ name: "saved-local-a", description: "D.", agentRef: a.ref }, hr),
  ).rejects.toThrow(new OrgRefusedError(LOCAL_RUNTIME_REFUSAL));
  expect(await exists("saved-local-a")).toBe(false);
  await idx.fromAgent({ name: "saved-local-h", description: "D.", agentRef: a.ref }, human);
  expect(await read("saved-local-h", "profile.yaml")).toMatch(/^runner: this-machine-host$/m);
});

test("an agent's save drops the Browser and Docker inside settings (for humans); a human's keeps them", async () => {
  const a = await sourceAgent(
    "settled",
    `${AGENT_YAML}browser:\n  enabled: true\ndocker:\n  enabled: true\n`,
  );
  await idx.fromAgent({ name: "saved-by-agent-set", description: "D.", agentRef: a.ref }, hr);
  const byAgent = await read("saved-by-agent-set", "profile.yaml");
  expect(byAgent).not.toMatch(/^(browser|docker):/m);
  await idx.fromAgent({ name: "saved-by-human-set", description: "D.", agentRef: a.ref }, human);
  const byHuman = await read("saved-by-human-set", "profile.yaml");
  expect(byHuman).toMatch(/^docker:$/m);
});

test("an agent saves a docker agent as a profile", async () => {
  const a = await sourceAgent("dockery");
  const { issues } = await idx.fromAgent(
    { name: "saved-by-agent", description: "D.", agentRef: a.ref },
    hr,
  );
  expect(issues.filter((i) => i.severity === "error")).toEqual([]);
  expect(await profileDoc(h.db, "saved-by-agent", "profile.yaml")).not.toBeNull();
});

test("Save as profile copies permission_mode: bypass and a custom image faithfully on a docker agent", async () => {
  const a = await sourceAgent(
    "bypasser",
    "harness: claude\nrunner: this-machine-docker\nimage: ghcr.io/acme/dev:1.2\npermission_mode: bypass\n",
  );
  const { issues } = await idx.fromAgent(
    { name: "saved-bypass", description: "D.", agentRef: a.ref },
    human,
  );
  expect(issues.filter((i) => i.severity === "error")).toEqual([]);
  const text = await read("saved-bypass", "profile.yaml");
  expect(text).toMatch(/^runner: this-machine-docker$/m);
  expect(text).toMatch(/^permission_mode: bypass$/m);
  expect(text).toMatch(/^image: ghcr\.io\/acme\/dev:1\.2$/m);
  const row = await idx.scanOne("saved-bypass");
  expect(row?.valid).toBe(true);
  expect(row?.config).toMatchObject({
    runner: "this-machine-docker",
    permissionMode: "bypass",
    image: "ghcr.io/acme/dev:1.2",
  });
});

test("Host + bypass can't result: an agent is refused (rule 7), a human gets a 400 and nothing is written", async () => {
  // A hand-written agent.yaml: agent writes refuse this pair, so only the file itself can hold it.
  const a = await sourceAgent(
    "local-bypass",
    "harness: claude\nrunner: this-machine-host\npermission_mode: bypass\n",
  );
  await expect(
    idx.fromAgent({ name: "saved-lb-a", description: "D.", agentRef: a.ref }, hr),
  ).rejects.toThrow(new OrgRefusedError(LOCAL_RUNTIME_REFUSAL));
  expect(await exists("saved-lb-a")).toBe(false);
  await expect(
    idx.fromAgent({ name: "saved-lb-h", description: "D.", agentRef: a.ref }, human),
  ).rejects.toMatchObject({
    status: 400,
    code: "invalid_config",
    extra: {
      issues: [
        expect.objectContaining({
          severity: "error",
          path: "profile.permission_mode",
          message: BYPASS_NEEDS_SANDBOX,
        }),
      ],
    },
  });
  expect(await exists("saved-lb-h")).toBe(false);
  expect(readdirSync(path.join(home, "profiles")).filter((n) => n.includes("saved-lb"))).toEqual(
    [],
  );
  expect(
    await h.db.select().from(schema.profiles).where(eq(schema.profiles.name, "saved-lb-h")),
  ).toEqual([]);
});

const CODEX_YAML = "harness: codex\nrunner: this-machine-docker\n";
const CODEX_TOML =
  'web_search = "disabled"\nforbidden_commands = [["rm", "-rf"], ["git", "push"]]\n';

async function codexAgent(handle: string) {
  const a = await seedConfigAgent(h.db, home, { handle, yaml: CODEX_YAML });
  const cfg = agentConfigDir(home, a.ref);
  await setAgentDocs(h.db, a.ref, { "persona.md": "# codex persona\n", "codex.toml": CODEX_TOML });
  return { ...a, cfg };
}

test("Save as profile carries a Codex agent's codex.toml, and a copy of that profile does too", async () => {
  const a = await codexAgent("codexsaver");
  const { issues } = await idx.fromAgent(
    { name: "codex-saved", description: "From codex.", agentRef: a.ref },
    human,
  );
  expect(issues.filter((i) => i.severity === "error")).toEqual([]);
  expect(await read("codex-saved", "codex.toml")).toBe(CODEX_TOML);
  expect(await profileDoc(h.db, "codex-saved", "settings.json")).toBeNull();
  const detail = await idx.detail("codex-saved", SYSTEM);
  expect(detail.files.find((f) => f.file === "codex.toml")?.content).toBe(CODEX_TOML);
  const view = await idx.orgView("codex-saved");
  expect(view.files["codex.toml"]).toMatchObject({ content: CODEX_TOML });

  await idx.copyFrom(b("codex-saved", "codex-copy"), human);
  expect(await read("codex-copy", "codex.toml")).toBe(CODEX_TOML);
  expect((await idx.scanOne("codex-copy"))?.valid).toBe(true);
});

test("a Codex profile with an invalid codex.toml is invalid and names codex.toml", async () => {
  await source("codex-bad", {
    "profile.yaml":
      "display_name: X\ndescription: d\nharness: codex\nrunner: this-machine-docker\n",
    "codex.toml": 'web_search = "sometimes"\n',
  });
  const row = await idx.scanOne("codex-bad");
  expect(row?.valid).toBe(false);
  expect(row?.issues.some((i) => i.severity === "error" && i.file === "codex.toml")).toBe(true);
});

test("a Codex profile with settings.json and a Claude profile with codex.toml are refused", async () => {
  await source("codex-foreign", {
    "profile.yaml":
      "display_name: X\ndescription: d\nharness: codex\nrunner: this-machine-docker\n",
    "settings.json": "{}\n",
  });
  const c = await idx.scanOne("codex-foreign");
  expect(c?.valid).toBe(false);
  expect(c?.issues).toContainEqual(
    expect.objectContaining({
      severity: "error",
      file: "settings.json",
      message: "Codex agents don't use settings.json. Their permissions are in codex.toml.",
    }),
  );
  await source("claude-foreign", { "codex.toml": 'web_search = "live"\n' });
  const k = await idx.scanOne("claude-foreign");
  expect(k?.valid).toBe(false);
  expect(k?.issues).toContainEqual(
    expect.objectContaining({
      severity: "error",
      file: "codex.toml",
      message: "Claude Code agents don't use codex.toml. Their permissions are in settings.json.",
    }),
  );
});

// The human-only rules over a local runtime, per actor: a regular agent and a Chief of Staff of a disabled owner are
// refused; a Chief of Staff of an enabled owner is judged as its human (a Codex save then needs the acknowledgement).
const kinds = [
  ["regular agent", "regular", false],
  ["Chief of Staff of a disabled owner", "cosOfDisabledOwner", false],
  ["Chief of Staff", "cos", true],
] as const;

test.each(kinds)("save as profile of a local Codex agent: %s", async (_n, who, allowed) => {
  const a = await seedConfigAgent(h.db, home, {
    handle: `codex-local-${who}`,
    yaml: "harness: codex\nrunner: this-machine-host\n",
  });
  await setAgentDocs(h.db, a.ref, { "persona.md": "# codex persona\n" });
  const name = `saved-codex-local-${who.toLowerCase()}`;
  const save = (acknowledgedRisk?: string) =>
    idx.fromAgent(
      {
        name,
        description: "D.",
        agentRef: a.ref,
        ...(acknowledgedRisk ? { acknowledgedRisk } : {}),
      },
      actors[who],
    );
  if (!allowed) {
    await expect(save("codex-local")).rejects.toThrow(
      new OrgRefusedError(localRefusalFor("codex")),
    );
    expect(await exists(name)).toBe(false);
    return;
  }
  await expect(save()).rejects.toMatchObject({
    status: 400,
    code: "invalid_config",
    extra: {
      issues: [
        expect.objectContaining({
          message: "Running Codex on a Host runner needs your explicit acknowledgement.",
        }),
      ],
    },
  });
  expect(await exists(name)).toBe(false);
  await save("codex-local");
  expect(await read(name, "profile.yaml")).toMatch(/^runner: this-machine-host$/m);
});

test.each(kinds)("copy of a local profile: %s", async (_n, who, allowed) => {
  await source(`localsrc-${who.toLowerCase()}`, {
    "profile.yaml": "description: L.\nharness: claude\nrunner: this-machine-host\n",
  });
  await idx.scan();
  const name = `c-localsrc-${who.toLowerCase()}`;
  const copy = idx.copyFrom(b(`localsrc-${who.toLowerCase()}`, name), actors[who]);
  if (allowed) {
    await copy;
    expect(await read(name, "profile.yaml")).toMatch(/^runner: this-machine-host$/m);
  } else {
    await expect(copy).rejects.toThrow(new OrgRefusedError(LOCAL_RUNTIME_REFUSAL));
    expect(await exists(name)).toBe(false);
  }
});
