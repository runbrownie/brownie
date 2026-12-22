import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { schema } from "@brownie/db";
import {
  type Actor,
  type AgentConfigFile,
  HARNESSES,
  identityChangesSchema,
  refOf,
} from "@brownie/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { parse } from "yaml";
import { HOST_RUNNERS_OFF } from "../config.ts";
import { FIELD_MSG } from "../field-messages.ts";
import { fakeKits } from "../kits/testing/fake-kits.ts";
import { writeKitFiles } from "../kits/testing/kit-files.ts";
import {
  type AgentRecord,
  agentRecords,
  principalById,
  principalsByHandles,
} from "../principals/principal-store.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { writeProfileFiles } from "../profiles/testing/profile-files.ts";
import { principalSql, seedTestPrincipal } from "../test/principals.ts";
import { ConfigResolver } from "./config-resolver.ts";
import {
  type AgentServiceHarness,
  makeAgentServiceHarness,
  updateIdentity,
} from "./testing/agent-service-harness.ts";

let h: AgentServiceHarness;
const human: Actor = { kind: "human", ref: "k7x2m9qd", handle: "or" };

const leadYaml = "description: Leads the team.\nharness: claude\nrunner: this-machine-host\n";
const idOf = async (handle: string) => {
  const [r] = await agentRecords(h.db, SYSTEM, eq(schema.principals.handle, handle));
  if (!r) throw new Error(`no agent ${handle}`);
  return r.id;
};
const refFor = async (handle: string) => refOf(await idOf(handle));
const configOf = async (handle: string, file: AgentConfigFile) =>
  h.doc(h.docAt(await refFor(handle), file));
const agentYamlOf = async (handle: string) =>
  parse(await configOf(handle, "agent.yaml")) as Record<string, unknown>;
const body = (handle: string, extra: Record<string, unknown> = {}) => ({
  profile: "lead",
  handle,
  reportsTo: "or",
  credential: "work",
  ...extra,
});
const agentRows = async (handle: string) =>
  agentRecords(h.db, SYSTEM, eq(schema.principals.handle, handle));

beforeAll(async () => {
  h = await makeAgentServiceHarness();
  await h.addProject("app");
  await h.addCredential("work");
  await h.writeProfile("lead", leadYaml);
  await h.writeProfile("broken", "harness: claude\ndescription: Broken.\nrunner: Not-A-Name\n");
  await h.writeProfile(
    "dev",
    [
      "harness: claude\ndisplay_name: Developer",
      "description: Builds things.",
      "# the model is the team's pick",
      "effort: high",
      "env:",
      "  LOG_LEVEL: debug",
      "",
    ].join("\n"),
    {
      "settings.json": '{ "permissions": { "allow": ["Bash(ls)"] } }\n',
      "mcp.json": '{ "mcpServers": { "docs": { "command": "docs-mcp" } } }\n',
      "skills/release/SKILL.md": "---\nname: release\ndescription: release\n---\n# release\n",
      "files/notes/start.md": "read me\n",
      "avatar.svg": "<svg/>",
    },
  );
});
afterAll(() => h.close());
beforeEach(() => {
  h.runtimes.requestRestart.mockClear();
});

test("create copies the profile: its four files into the agent's documents, skills/ and avatar.svg onto the drive; files/ into its drive folder", async () => {
  const a = await h.svc.create(body("dev-a", { profile: "dev" }), human);
  const ref = await refFor("dev-a");
  const onDrive = async (p: string) => (await h.drive.read(p))?.body.toString("utf8");
  const doc = (name: AgentConfigFile) => h.doc(h.docAt(ref, name));
  // profile.yaml minus display_name and description, plus the runner resolved at creation; comments survive.
  const text = await doc("agent.yaml");
  expect(text).toContain("# the model is the team's pick");
  expect(parse(text)).toEqual({
    harness: "claude",
    effort: "high",
    env: { LOG_LEVEL: "debug" },
    runner: "this-machine-docker",
    credential: "work",
  });
  expect(await doc("persona.md")).toBe("# dev\n");
  expect(await doc("settings.json")).toBe('{ "permissions": { "allow": ["Bash(ls)"] } }\n');
  expect(await doc("mcp.json")).toBe('{ "mcpServers": { "docs": { "command": "docs-mcp" } } }\n');
  expect(await onDrive(`/agents/${ref}/skills/release/SKILL.md`)).toContain("release");
  expect(await onDrive(`/avatars/${ref}.svg`)).toBe("<svg/>");
  // The profile's files/ land in the agent's drive folder, at the same paths.
  expect(await onDrive(`/agents/${ref}/notes/start.md`)).toBe("read me\n");
  expect(await h.drive.stat(`/agents/${ref}/files`)).toBeUndefined();
  // The workspace on disk (until the home volume replaces it): an empty notes file (the persona is persona.md).
  expect(readFileSync(path.join(h.workdir(ref), "AGENTS.md"), "utf8")).toBe("");
  expect(a).toMatchObject({
    runner: { name: "this-machine-docker" },
    credential: "work",
    projects: [],
  });
  expect(a.avatarVersion).toMatch(/^[0-9a-f]{12}-6$/);
  // Spec §5.2: the profile's display name labels the profile; the agent's is its handle. The description is the profile's.
  expect(a).toMatchObject({ displayName: "dev-a", description: "Builds things." });
});

test("the body's display name and description win over the defaults", async () => {
  const a = await h.svc.create(
    body("dev-named", { profile: "dev", displayName: "Named", description: "Ships it." }),
    human,
  );
  expect(a).toMatchObject({ displayName: "Named", description: "Ships it." });
});

test("an agent's summary names its harness and what the harness supports", async () => {
  await h.writeProfile("designer", "harness: claude\ndescription: Reviews UI.\n");
  await h.profiles.scan();
  await h.svc.create(body("cap-1", { profile: "designer" }), human);
  const s = await h.svc.summary(await refFor("cap-1"), SYSTEM);
  expect(s.harness).toBe("claude");
  expect(s.harnessCapabilities).toEqual(HARNESSES.claude.capabilities);
});

test("an agent whose agent.yaml can't be parsed summarizes with no harness (never a guessed one)", async () => {
  await h.svc.create(body("cap-2", { profile: "dev" }), human);
  const ref = await refFor("cap-2");
  await h.setDoc(h.docAt(ref, "agent.yaml"), "harness: [unclosed\n  : :\n");
  const s = await h.svc.summary(ref, SYSTEM);
  expect(s.harness).toBeNull();
  expect(s.harnessCapabilities).toBeNull();
});

// Spec 5.5: a secret that can't reach an MCP server is a warning; a create is never refused for it.
test("create from a profile whose MCP server has a secret in a remote header succeeds", async () => {
  await h.db
    .insert(schema.secrets)
    .values({ id: randomUUID(), key: "github-token", displayName: "g", valueEnc: Buffer.from("x") })
    .onConflictDoNothing();
  await h.writeProfile(
    "remote-secret",
    "harness: claude\ndescription: Remote.\nrunner: this-machine-docker\nsecrets:\n  GH: github-token\n",
    {
      "mcp.json":
        '{"mcpServers":{"r":{"url":"https://mcp.example.com","headers":{"A":"${GH}"}}}}\n',
    },
  );
  await h.profiles.scan();
  await h.svc.create(body("remote-a", { profile: "remote-secret" }), human);
  expect(await configOf("remote-a", "mcp.json")).toContain("${GH}");
});

test("create from profile designer: the description is the profile's; editing its AGENTS.md afterwards changes nothing", async () => {
  await h.writeProfile("designer", "harness: claude\ndescription: Reviews UI.\n");
  await h.profiles.scan();
  const a = await h.svc.create(body("des-1", { profile: "designer" }), human);
  expect(a.description).toBe("Reviews UI.");
  const ref = await refFor("des-1");
  const persona = await h.doc(h.docAt(ref, "persona.md"));
  await writeProfileFiles(h.db, h.home, "designer", { "AGENTS.md": "# changed\n" });
  await h.profiles.scanOne("designer");
  expect(await h.doc(h.docAt(ref, "persona.md"))).toBe(persona);
  expect((await h.svc.summary(ref, SYSTEM)).description).toBe("Reviews UI.");
});

test("the agent's avatar is its own /avatars/<ref>.svg, still served after the profile's is deleted", async () => {
  await h.svc.create(body("dev-av", { profile: "dev" }), human);
  const ref = await refFor("dev-av");
  await h.drive.remove("/profiles/dev/avatar.svg");
  await h.profiles.scanOne("dev");
  expect((await h.svc.summary(ref, SYSTEM)).avatarVersion).toMatch(/^[0-9a-f]{12}-6$/);
  expect((await h.svc.avatar(ref, SYSTEM))?.body.toString()).toBe("<svg/>");
  await h.drive.write("/profiles/dev/avatar.svg", Buffer.from("<svg/>"));
  await h.profiles.scanOne("dev");
});

test("create from an invalid profile is refused with the Profiles fix", async () => {
  // No description: profile.yaml has errors.
  await h.writeProfile("xy", "harness: claude\nrunner: this-machine-docker\n");
  await h.profiles.scan();
  await expect(h.svc.create(body("from-x", { profile: "xy" }), human)).rejects.toMatchObject({
    code: "profile_invalid",
    message: "Profile xy has errors. Fix it in Profiles.",
  });
  expect(await agentRows("from-x")).toEqual([]);
});

test("editing the profile afterwards changes nothing in the agent's config/ and requests no restart", async () => {
  await h.svc.create(body("dev-b", { profile: "dev" }), human);
  const ref = await refFor("dev-b");
  const docs = ["agent.yaml", "persona.md", "settings.json", "mcp.json"] as const;
  const before = await Promise.all(docs.map((f) => h.doc(h.docAt(ref, f))));
  const avatar = (await h.drive.read(`/avatars/${ref}.svg`))?.body.toString("utf8");
  await writeProfileFiles(h.db, h.home, "dev", {
    "AGENTS.md": "# a new persona\n",
    "profile.yaml":
      "harness: claude\ndisplay_name: Developer\ndescription: Builds things.\neffort: low\n",
    "avatar.svg": "<svg id='new'/>",
  });
  await h.profiles.scan();
  await h.profiles.scanOne("dev");
  expect(await Promise.all(docs.map((f) => h.doc(h.docAt(ref, f))))).toEqual(before);
  expect((await h.drive.read(`/avatars/${ref}.svg`))?.body.toString("utf8")).toBe(avatar);
  expect(h.runtimes.requestRestart).not.toHaveBeenCalled();
  // The avatar shown is the agent's own copy.
  expect((await h.svc.summary(ref, SYSTEM)).avatarVersion).toMatch(/^[0-9a-f]{12}-6$/);
});

test.each([
  {
    seed: "the New agent choice, over everything else",
    body: { profile: "seeded", kits: ["host-kit"], runner: "this-machine-docker" },
    teamDefault: "this-machine-host",
    runner: "this-machine-docker",
  },
  {
    seed: "the profile's, over its kits and the team default",
    body: { profile: "seeded", kits: ["host-kit"] },
    teamDefault: "this-machine-docker",
    runner: "this-machine-host",
  },
  {
    seed: "the first kit that sets one, over the team default",
    body: { profile: "plain", kits: ["no-runner-kit", "host-kit"] },
    teamDefault: "this-machine-docker",
    runner: "this-machine-host",
  },
  {
    seed: "the team default",
    body: { profile: "plain" },
    teamDefault: "this-machine-host",
    runner: "this-machine-host",
  },
  {
    seed: "This machine (Docker) when nothing sets one",
    body: { profile: "plain" },
    teamDefault: undefined,
    runner: "this-machine-docker",
  },
])("the runner is resolved at creation and written into the agent: $seed", async (c) => {
  await h.writeProfile("plain", "harness: claude\ndescription: Plain.\n");
  await h.writeProfile(
    "seeded",
    "harness: claude\ndescription: Seeded.\nrunner: this-machine-host\n",
  );
  await writeKit("host-kit", "description: Host.\nrunner: this-machine-host\n");
  await writeKit("no-runner-kit");
  await h.profiles.scan();
  await h.kits.scan();
  h.defaults.defaultRunner = c.teamDefault;
  const handle = `seed-${randomUUID().slice(0, 6)}`;
  try {
    await h.svc.create(body(handle, c.body), human);
  } finally {
    h.defaults.defaultRunner = undefined;
  }
  expect((await agentYamlOf(handle)).runner).toBe(c.runner);
});

test("changing the team default moves no existing agent", async () => {
  await h.writeProfile("plain", "harness: claude\ndescription: Plain.\n");
  await h.profiles.scan();
  await h.svc.create(body("stays-put", { profile: "plain" }), human);
  const before = await configOf("stays-put", "agent.yaml");
  h.defaults.defaultRunner = "this-machine-host";
  try {
    const resolver = new ConfigResolver({
      configs: h.configs,
      library: h.library,
      kits: h.kits,
      serverImage: "img:1",
      warmWindowMinutes: () => 70,
    });
    const [row] = await agentRows("stays-put");
    expect(await configOf("stays-put", "agent.yaml")).toBe(before);
    expect((await resolver.effective(row as AgentRecord)).config.runner).toBe(
      "this-machine-docker",
    );
    // A new agent takes the new default.
    await h.svc.create(body("moves-in", { profile: "plain" }), human);
    expect((await agentYamlOf("moves-in")).runner).toBe("this-machine-host");
  } finally {
    h.defaults.defaultRunner = undefined;
  }
});

test.each([
  { from: "the New agent choice", body: { profile: "plain", runner: "gpu-box" } },
  { from: "the profile", body: { profile: "on-gpu" } },
  { from: "a kit", body: { profile: "plain", kits: ["gpu-kit"] } },
  { from: "the team default", body: { profile: "plain" }, teamDefault: "gpu-box" },
])("an unknown runner name is an error that names it, never a fallback: $from", async (c) => {
  await h.writeProfile("plain", "harness: claude\ndescription: Plain.\n");
  await h.writeProfile("on-gpu", "harness: claude\ndescription: On a GPU.\nrunner: gpu-box\n");
  await writeKit("gpu-kit", "description: GPU.\nrunner: gpu-box\n");
  await h.profiles.scan();
  await h.kits.scan();
  h.defaults.defaultRunner = c.teamDefault;
  const handle = `lost-${randomUUID().slice(0, 6)}`;
  try {
    await expect(h.svc.create(body(handle, c.body), human)).rejects.toMatchObject({
      status: 400,
      extra: { fields: { runner: "Runner `gpu-box` doesn't exist on this server." } },
    });
  } finally {
    h.defaults.defaultRunner = undefined;
  }
  expect(await agentRows(handle)).toEqual([]);
});

test("a kit's runner is a creation seed, not a runtime layer", async () => {
  await h.writeProfile("plain", "harness: claude\ndescription: Plain.\n");
  await writeKit("seed-kit", "description: Seeds Host.\nrunner: this-machine-host\n");
  await h.profiles.scan();
  await h.kits.scan();
  await h.svc.create(body("kit-seeded", { profile: "plain", kits: ["seed-kit"] }), human);
  await h.svc.create(
    body("kit-carried", { profile: "plain", kits: ["seed-kit"], runner: "this-machine-docker" }),
    human,
  );
  // The kit then names another runner: neither agent follows it.
  await writeKit("seed-kit", "description: Seeds Docker.\nrunner: this-machine-docker\n");
  await h.kits.scan();
  const resolver = new ConfigResolver({
    configs: h.configs,
    library: h.library,
    kits: h.kits,
    serverImage: "img:1",
    warmWindowMinutes: () => 70,
  });
  const runnerOf = async (handle: string) => {
    const [row] = await agentRows(handle);
    return (await resolver.effective(row as AgentRecord)).config.runner;
  };
  expect(await runnerOf("kit-seeded")).toBe("this-machine-host");
  expect(await runnerOf("kit-carried")).toBe("this-machine-docker");
});

test("the runner: the body's, else the profile's; projects and may_spawn from the body", async () => {
  await h.writeProfile("helper", "harness: claude\ndescription: Helps.\n");
  await h.profiles.scan();
  await h.svc.create(body("rt-body", { profile: "lead", runner: "this-machine-docker" }), human);
  expect(await agentYamlOf("rt-body")).toMatchObject({ runner: "this-machine-docker" });
  await h.svc.create(
    body("rt-tpl", { profile: "lead", projects: [], maySpawn: ["helper"] }),
    human,
  );
  expect(await agentYamlOf("rt-tpl")).toEqual({
    harness: "claude",
    runner: "this-machine-host",
    projects: [],
    credential: "work",
    may_spawn: ["helper"],
  });
});

test("picking This machine (Host) needs the server's gate, and a sandboxed runner for a bypass profile", async () => {
  await h.writeProfile(
    "bypass",
    "harness: claude\ndescription: Bypass.\npermission_mode: bypass\n",
  );
  await h.profiles.scan();
  await expect(
    h.svc.create(body("byp-1", { profile: "bypass", runner: "this-machine-host" }), human),
  ).rejects.toMatchObject({ extra: { fields: { runner: FIELD_MSG.bypassNeedsSandbox } } });
  h.defaults.allowLocal = false;
  try {
    await expect(
      h.svc.create(body("gate-1", { profile: "plain", runner: "this-machine-host" }), human),
    ).rejects.toMatchObject({ extra: { fields: { runner: HOST_RUNNERS_OFF } } });
  } finally {
    h.defaults.allowLocal = true;
  }
  expect(await agentRows("byp-1")).toEqual([]);
  expect(await agentRows("gate-1")).toEqual([]);
});

test("a create that fails after the config was written removes the agent's folder", async () => {
  vi.spyOn(h.workspace, "seedWorkspace").mockRejectedValueOnce(new Error("disk full"));
  const before = readdirSync(path.join(h.home, "agents")).sort();
  const driveBefore = [...h.drive.files().keys()].sort();
  await expect(h.svc.create(body("half-built", { profile: "dev" }), human)).rejects.toThrow(
    "disk full",
  );
  expect(readdirSync(path.join(h.home, "agents")).sort()).toEqual(before);
  expect([...h.drive.files().keys()].sort()).toEqual(driveBefore);
  expect(await agentRows("half-built")).toEqual([]);
});

test("create: layout on disk, rows, projects from the body; then summary in tree order", async () => {
  const a = await h.svc.create(body("lead", { projects: ["app"] }), human);
  expect(a).toMatchObject({
    ref: await refFor("lead"),
    handle: "lead",
    runner: { name: "this-machine-host" },
    credential: "work",
    projects: ["app"],
    depth: 0,
    archivedAt: null,
  });
  expect(await agentYamlOf("lead")).toEqual({
    harness: "claude",
    runner: "this-machine-host",
    projects: ["app"],
    credential: "work",
  });
  expect(existsSync(path.join(h.workdir(await refFor("lead")), "AGENTS.md"))).toBe(true);
  expect(existsSync(path.join(h.home, "agents", "lead"))).toBe(false);
  const b = await h.svc.create(body("dev-1", { reportsTo: "lead", projects: [] }), human);
  expect(b).toMatchObject({ projects: [], depth: 1 });
  const live = (await h.svc.list("exclude", SYSTEM)).agents.map((x) => x.handle);
  expect(live.indexOf("dev-1")).toBe(live.indexOf("lead") + 1);
});

test("summaries read the avatar from /avatars/<ref>.svg, never through a link", async () => {
  const ref = await refFor("lead");
  const avatar = `/avatars/${ref}.svg`;
  expect((await h.svc.summary(ref, SYSTEM)).avatarVersion).toBeNull();
  await h.drive.write(avatar, Buffer.from("<svg/>"));
  expect((await h.svc.summary(ref, SYSTEM)).avatarVersion).toMatch(/^[0-9a-f]{12}-6$/);
  await h.drive.write("/elsewhere/secret.svg", Buffer.from("<svg/>"));
  await h.drive.remove(avatar);
  await h.drive.link(avatar, "/elsewhere/secret.svg");
  expect((await h.svc.summary(ref, SYSTEM)).avatarVersion).toBeNull();
  await h.drive.unlink(avatar);
});

test.each([
  ["handle taken", { handle: "lead" }, { code: "handle_taken" }],
  [
    "unknown credential",
    { credential: "nope" },
    { code: "validation_error", extra: { fields: { credential: expect.any(String) } } },
  ],
  [
    "unknown project",
    { projects: ["web"] },
    {
      code: "config_invalid",
      extra: { issues: [expect.objectContaining({ message: "Project web isn't registered." })] },
    },
  ],
  [
    "unknown may_spawn profile",
    { maySpawn: ["ghost"] },
    {
      code: "config_invalid",
      extra: {
        issues: [expect.objectContaining({ message: "Profile ghost is missing or has errors." })],
      },
    },
  ],
  ["unknown manager", { reportsTo: "ghost" }, { code: "validation_error" }],
  ["invalid profile", { profile: "broken" }, { code: "profile_invalid" }],
])("create rejects: %s, and leaves nothing behind", async (_n, patch, err) => {
  const before = readdirSync(path.join(h.home, "agents")).sort();
  await expect(h.svc.create(body("x-new", patch), human)).rejects.toMatchObject(err);
  expect(await agentRows("x-new")).toEqual([]);
  expect(readdirSync(path.join(h.home, "agents")).sort()).toEqual(before);
});

test("create with a reserved handle is refused and creates no principal", async () => {
  const handles = ["humans", "me", "scheduler"];
  for (const handle of handles)
    await expect(h.svc.create(body(handle), human)).rejects.toMatchObject({
      code: "validation_error",
    });
  expect((await principalsByHandles(h.db, handles, SYSTEM)).size).toBe(0);
});

test("create: a folder that carries the handle's name is no collision and stays untouched", async () => {
  const named = path.join(h.home, "agents", "occupied");
  mkdirSync(named, { recursive: true });
  writeFileSync(path.join(named, "keep.txt"), "k");
  await h.svc.create(body("occupied"), human);
  expect(existsSync(path.join(named, "keep.txt"))).toBe(true);
  expect(existsSync(path.join(h.workdir(await refFor("occupied")), "AGENTS.md"))).toBe(true);
});

test("projects: duplicate names are deduped (order kept) at create", async () => {
  const made = await h.svc.create(body("dupe", { projects: ["app", "app"] }), human);
  expect(made.projects).toEqual(["app"]);
  expect((await agentYamlOf("dupe")).projects).toEqual(["app"]);
});

test("PATCH takes identity fields only: any other key is refused as unknown", () => {
  for (const key of ["runner", "credential", "projects"]) {
    const r = identityChangesSchema.safeParse({ [key]: key === "projects" ? [] : "local" });
    expect(r.success).toBe(false);
    expect(r.error?.issues[0]).toMatchObject({ code: "unrecognized_keys", keys: [key] });
  }
  expect(identityChangesSchema.safeParse({ displayName: "X", color: 3 }).success).toBe(true);
});

test("update: cycle rejected", async () => {
  await expect(
    updateIdentity(h.svc, await refFor("lead"), { reportsTo: "dev-1" }, human),
  ).rejects.toMatchObject({ message: FIELD_MSG.reportsCycle });
});

test("update: a display-name change restarts the agent and exactly its direct reports, and writes no config", async () => {
  const yamlBefore = await configOf("lead", "agent.yaml");
  await updateIdentity(h.svc, await refFor("lead"), { displayName: "Lead 2" }, human);
  expect(h.runtimes.requestRestart.mock.calls.map((c) => c[0]).sort()).toEqual(
    [await idOf("lead"), await idOf("dev-1")].sort(),
  );
  expect(await configOf("lead", "agent.yaml")).toBe(yamlBefore);
});

test("update: a colour-only change never restarts, shows in the summary, and null returns to Auto", async () => {
  expect((await updateIdentity(h.svc, await refFor("lead"), { color: 7 }, human)).color).toBe(7);
  expect((await h.svc.summary(await refFor("lead"), SYSTEM)).color).toBe(7);
  expect(
    (await updateIdentity(h.svc, await refFor("lead"), { color: null }, human)).color,
  ).toBeNull();
  expect(h.runtimes.requestRestart).not.toHaveBeenCalled();
});

test("the agents_color CHECK rejects 13 and 0 on its own row", async () => {
  await h.svc.create(body("colour-check"), human);
  for (const bad of [13, 0])
    await expect(
      h.sql`update agents set color = ${bad} where id = (select id from principals where handle = 'colour-check')`,
    ).rejects.toThrow(/agents_color|check/i);
});

test("archive is blocked while active reports exist", async () => {
  await expect(h.svc.archive(await refFor("lead"), human)).rejects.toMatchObject({
    code: "has_reports",
    message: "@dev-1 reports to this agent. Change their manager first.",
  });
});

test("archive hides and allows PATCH; unarchive restores", async () => {
  await h.svc.archive(await refFor("dev-1"), human);
  expect((await h.svc.list("only", SYSTEM)).agents.map((a) => a.handle)).toEqual(["dev-1"]);
  expect((await h.svc.list("exclude", SYSTEM)).agents.map((a) => a.handle)).not.toContain("dev-1");
  expect(
    (await updateIdentity(h.svc, await refFor("dev-1"), { description: "parked" }, human))
      .description,
  ).toBe("parked");
  expect((await h.svc.unarchive(await refFor("dev-1"), human)).archivedAt).toBeNull();
});

test("unarchive is refused while the manager is archived", async () => {
  await updateIdentity(h.svc, await refFor("dev-1"), { reportsTo: "or" }, human);
  await h.svc.create(body("helper-1", { reportsTo: "dev-1" }), human);
  await h.svc.archive(await refFor("helper-1"), human);
  await h.svc.archive(await refFor("dev-1"), human);
  await expect(h.svc.unarchive(await refFor("helper-1"), human)).rejects.toMatchObject({
    code: "manager_archived",
    message: "Its manager @dev-1 is archived. Change its manager first.",
  });
});

test("create refuses a handle that is a human handle", async () => {
  await seedTestPrincipal(h.db, "human", "sam");
  await expect(h.svc.create(body("sam"), human)).rejects.toMatchObject({ code: "handle_taken" });
});

test("create refuses a handle held by a human principal that has no user row yet", async () => {
  await seedTestPrincipal(h.db, "human", "inflight");
  const folders = readdirSync(path.join(h.home, "agents"));
  await expect(h.svc.create(body("inflight"), human)).rejects.toMatchObject({
    code: "handle_taken",
  });
  expect(await agentRows("inflight")).toEqual([]);
  expect(readdirSync(path.join(h.home, "agents"))).toEqual(folders);
});

test("creating an agent with a taken handle is refused on the handle field", async () => {
  await h.svc.create(body("twin-one"), human);
  await expect(h.svc.create(body("twin-one"), human)).rejects.toMatchObject({
    status: 409,
    code: "handle_taken",
    extra: { fields: { handle: expect.any(String) } },
  });
  expect(await agentRows("twin-one")).toHaveLength(1);
});

test("creating an agent creates its principal with the agent's id and handle", async () => {
  await h.svc.create(body("claimed-one"), human);
  const [agent] = await agentRows("claimed-one");
  const principal = await principalById(h.db, agent?.id ?? "");
  expect(principal).toMatchObject({ kind: "agent", handle: "claimed-one" });
  expect(principal?.ref).toBe(refOf(agent?.id ?? ""));
});

test("two concurrent creates of one handle: one succeeds, the other is handle_taken, no duplicate, the winner's folder intact", async () => {
  const results = await Promise.allSettled([
    h.svc.create(body("dup-race"), human),
    h.svc.create(body("dup-race"), human),
  ]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(results.find((r) => r.status === "rejected")).toMatchObject({
    reason: { code: "handle_taken" },
  });
  expect(await agentRows("dup-race")).toHaveLength(1);
  expect(existsSync(path.join(h.workdir(await refFor("dup-race")), "AGENTS.md"))).toBe(true);
  expect(await h.doc(h.docAt(await refFor("dup-race"), "agent.yaml"))).toBeTruthy();
});

async function createSpawner(handle: string) {
  await h.svc.create(body(handle, { projects: ["app"] }), human);
  return idOf(handle);
}
/** A spawned child of `spawnerId` (a row only: its config follows its spawner), inserted with `q`. */
const insertChild = async (
  q: typeof h.sql,
  spawnerId: string,
  handle: string,
  terminated = false,
) => {
  const id = randomUUID();
  await q.unsafe(principalSql(id, "agent", handle));
  await q`insert into agents (id, display_name, kind, reports_to, terminated_at)
       values (${id}, 'Kid', 'ephemeral', ${spawnerId}, ${terminated ? new Date().toISOString() : null}::timestamptz)`;
};

async function archivesWaiting(holder: number, n: number) {
  for (;;) {
    const [w] = await h.sql`select count(*)::int as n from pg_stat_activity
      where datname = current_database() and pid <> ${holder} and wait_event_type = 'Lock'
        and query ilike '%for no key update%'`;
    if ((w?.n ?? 0) >= n) return;
  }
}

/** A transaction holding `id`'s row lock until `release()`, running `then` before it commits. */
function holdRowLock(id: string, then: (tx: typeof h.sql) => Promise<unknown> = async () => {}) {
  let release!: () => void;
  const released = new Promise<void>((r) => {
    release = r;
  });
  let pid!: (n: number) => void;
  const holder = new Promise<number>((r) => {
    pid = r;
  });
  const done = h.sql.begin(async (tx) => {
    const [me] = await tx`select pg_backend_pid() as pid`;
    await tx`select id from agents where id = ${id} for no key update`;
    pid(me?.pid as number);
    await released;
    await then(tx as unknown as typeof h.sql);
  });
  return { holder, release, done };
}

test("archive takes the spawner's row lock first, then counts live reports in that transaction (spec §5.7)", async () => {
  const id = await createSpawner("spawner");
  const lock = holdRowLock(id, (tx) => insertChild(tx, id, "spawner-ab12"));
  const holder = await lock.holder;
  const archive = h.svc.archive(await refFor("spawner"), human).then(
    () => "archived",
    (e: unknown) => e,
  );
  await archivesWaiting(holder, 1);
  lock.release();
  await lock.done;
  expect(await archive).toMatchObject({
    code: "has_reports",
    message: "@spawner has live spawned agents: @spawner-ab12. Terminate them first.",
    extra: { reports: ["spawner-ab12"] },
  });
  expect((await h.sql`select archived_at from agents where id = ${id}`)[0]?.archived_at).toBeNull();
});

test("two concurrent archives: the second sees the first's commit under the lock and writes no peer events", async () => {
  const id = await createSpawner("twice");
  const lock = holdRowLock(id);
  const holder = await lock.holder;
  h.peerEvents.length = 0;
  const both = Promise.all([
    h.svc.archive(await refFor("twice"), human),
    h.svc.archive(await refFor("twice"), human),
  ]);
  await archivesWaiting(holder, 2);
  lock.release();
  await lock.done;
  for (const a of await both) expect(a.archivedAt).not.toBeNull();
  expect(h.peerEvents.filter((e) => e.id === id && e.change.kind === "left")).toHaveLength(1);
});

test("archive counts only live reports: a terminated spawned agent doesn't block it", async () => {
  const id = await createSpawner("spawner-2");
  await insertChild(h.sql, id, "spawner-2-cd34", true);
  expect((await h.svc.archive(await refFor("spawner-2"), human)).archivedAt).not.toBeNull();
});

test("archive names every live spawned agent", async () => {
  const id = await createSpawner("spawner-3");
  await insertChild(h.sql, id, "spawner-3-bb22");
  await insertChild(h.sql, id, "spawner-3-aa11");
  await expect(h.svc.archive(await refFor("spawner-3"), human)).rejects.toMatchObject({
    code: "has_reports",
    message:
      "@spawner-3 has live spawned agents: @spawner-3-aa11, @spawner-3-bb22. Terminate them first.",
    extra: { reports: ["spawner-3-aa11", "spawner-3-bb22"] },
  });
});

test("a spawned agent can't be edited, archived or unarchived: 409 ephemeral_agent", async () => {
  const id = await createSpawner("spawner-4");
  await insertChild(h.sql, id, "spawner-4-ee11");
  const refused = {
    status: 409,
    code: "ephemeral_agent",
    message: "Spawned agents can't be edited; terminate it instead.",
  };
  const kid = await refFor("spawner-4-ee11");
  await expect(updateIdentity(h.svc, kid, { displayName: "X" }, human)).rejects.toMatchObject(
    refused,
  );
  await expect(updateIdentity(h.svc, kid, { color: 3 }, human)).rejects.toMatchObject(refused);
  await expect(h.svc.archive(kid, human)).rejects.toMatchObject(refused);
  await expect(h.svc.unarchive(kid, human)).rejects.toMatchObject(refused);
  const [r] =
    await h.sql`select display_name from agents where id = (select id from principals where handle = 'spawner-4-ee11')`;
  expect(r?.display_name).toBe("Kid");
});

test("an agent with no model or effort has them null in its summary", async () => {
  await h.svc.create(noProfile("bare-sum"), human);
  expect(await h.svc.summary(await refFor("bare-sum"), SYSTEM)).toMatchObject({
    model: null,
    effort: null,
  });
});

test("a spawned agent's summary shows its spawner's credential and projects", async () => {
  const id = await createSpawner("spawner-8");
  await insertChild(h.sql, id, "spawner-8-aa11");
  expect(await h.svc.summary(await refFor("spawner-8-aa11"), SYSTEM)).toMatchObject({
    kind: "ephemeral",
    credential: "work",
    projects: ["app"],
  });
});

test("a spawned agent can't be a manager on create or edit", async () => {
  const id = await createSpawner("spawner-5");
  await insertChild(h.sql, id, "spawner-5-ff11");
  const field = {
    message: FIELD_MSG.chooseManager,
    extra: { fields: { reportsTo: FIELD_MSG.chooseManager } },
  };
  await expect(
    h.svc.create(body("under-kid", { reportsTo: "spawner-5-ff11" }), human),
  ).rejects.toMatchObject(field);
  await expect(
    updateIdentity(h.svc, await refFor("spawner-5"), { reportsTo: "spawner-5-ff11" }, human),
  ).rejects.toMatchObject(field);
});

test("a display-name change on a spawner restarts its live spawned agents, never a terminated one", async () => {
  const id = await createSpawner("spawner-7");
  await insertChild(h.sql, id, "spawner-7-aa11");
  await insertChild(h.sql, id, "spawner-7-dd44", true);
  h.runtimes.requestRestart.mockClear();
  await updateIdentity(h.svc, await refFor("spawner-7"), { displayName: "Seven" }, human);
  expect(h.runtimes.requestRestart.mock.calls.map((c) => c[0]).sort()).toEqual(
    [id, await idOf("spawner-7-aa11")].sort(),
  );
});

test("a human-managed agent reports its manager as a human", async () => {
  const created = await h.svc.create(body("human-led", { projects: [] }), human);
  const or = (await principalsByHandles(h.db, ["or"], SYSTEM)).get("or");
  expect(created.reportsTo).toEqual({ kind: "human", ref: or?.ref, handle: "or" });
  expect((await h.svc.summary(await refFor("human-led"), SYSTEM)).reportsTo).toEqual({
    kind: "human",
    ref: or?.ref,
    handle: "or",
  });
});

test.each([
  [
    "zero credentials",
    [],
    {
      error: {
        code: "validation_error",
        extra: { fields: { credential: "Add a credential in Settings → Credentials first." } },
      },
    },
  ],
  [
    "one credential",
    ["solo"],
    { yaml: { harness: "claude", runner: "this-machine-docker", credential: "solo" } },
  ],
  [
    "two credentials",
    ["b", "a"],
    {
      error: {
        code: "validation_error",
        extra: { fields: { credential: "Pick a credential: there are 2 (a, b)." } },
      },
    },
  ],
] as const)("create without a credential: %s", async (_n, names, want) => {
  const c = await makeAgentServiceHarness();
  try {
    await c.writeProfile("lead", "harness: claude\ndescription: Leads.\n");
    for (const n of names) await c.addCredential(n);
    const make = c.svc.create({ profile: "lead", handle: "newbie", reportsTo: "or" }, human);
    if ("error" in want) {
      await expect(make).rejects.toMatchObject(want.error);
      expect(await principalsByHandles(c.db, ["newbie"], SYSTEM)).toEqual(new Map());
      expect(existsSync(path.join(c.home, "agents"))).toBe(false);
      return;
    }
    await make;
    const [row] = await agentRecords(c.db, SYSTEM, eq(schema.principals.handle, "newbie"));
    if (!row) throw new Error("no agent newbie");
    expect(parse(await c.doc(c.docAt(row.ref, "agent.yaml")))).toEqual(want.yaml);
    const resolver = new ConfigResolver({
      configs: c.configs,
      library: { resolveSkill: async () => ({ ok: false, reason: "not_added" }) as never },
      kits: fakeKits(),
      serverImage: "img:1",
      warmWindowMinutes: () => 60,
    });
    expect((await resolver.effective(row)).config.credential).toBe("solo");
  } finally {
    await c.close();
  }
});

// ---------- Create without a profile (spec §8.1, PR 5 Task 1) ----------

const noProfile = (handle: string, extra: Record<string, unknown> = {}) => ({
  harness: "claude" as const,
  handle,
  reportsTo: "or",
  ...extra,
});
const writeKit = (name: string, yaml = "description: A kit.\n") =>
  writeKitFiles(h.db, h.home, name, { "kit.yaml": yaml });

test("create without a profile: agent.yaml is the runner and credential, an empty workspace AGENTS.md, the handle as display name", async () => {
  const a = await h.svc.create(noProfile("blank-1", { credential: "work" }), human);
  expect(a).toMatchObject({
    handle: "blank-1",
    displayName: "blank-1",
    runner: { name: "this-machine-docker" },
  });
  const ref = await refFor("blank-1");
  expect(await agentYamlOf("blank-1")).toEqual({
    harness: "claude",
    runner: "this-machine-docker",
    credential: "work",
  });
  expect(readFileSync(path.join(h.workdir(ref), "AGENTS.md"), "utf8")).toBe("");
  expect(
    Object.entries(await h.configs.read(ref)).flatMap(([f, d]) => (d.content === null ? [] : [f])),
  ).toEqual(["agent.yaml"]);
  expect(await h.drive.stat(`/agents/${ref}/skills`)).toBeUndefined();
  expect(h.runtimes.requestRestart).not.toHaveBeenCalled();
});

test("create writes harness: claude into agent.yaml; one that contradicts the profile's is refused", async () => {
  await h.svc.create(body("harness-from-profile", { profile: "lead" }), human);
  expect((await agentYamlOf("harness-from-profile")).harness).toBe("claude");
  await h.svc.create(noProfile("harness-blank"), human);
  expect((await agentYamlOf("harness-blank")).harness).toBe("claude");
  await expect(
    h.svc.create(body("harness-mismatch", { profile: "lead", harness: "codex" }) as never, human),
  ).rejects.toMatchObject({ status: 400 });
  const { harness: _h, ...none } = noProfile("harness-none");
  await expect(h.svc.create(none, human)).rejects.toMatchObject({
    extra: { fields: { harness: "Pick a harness." } },
  });
  expect(await agentRows("harness-none")).toEqual([]);
});

test("create without a profile writes the given kits and may_spawn; an unknown kit is refused and leaves nothing", async () => {
  await writeKit("github");
  await h.profiles.scan();
  await h.svc.create(
    noProfile("blank-2", { kits: ["github"], maySpawn: ["lead"], runner: "this-machine-docker" }),
    human,
  );
  expect(await agentYamlOf("blank-2")).toEqual({
    harness: "claude",
    runner: "this-machine-docker",
    credential: "work",
    kits: ["github"],
    may_spawn: ["lead"],
  });
  const before = readdirSync(path.join(h.home, "agents")).sort();
  await expect(
    h.svc.create(noProfile("blank-3", { kits: ["ghost"] }), human),
  ).rejects.toMatchObject({
    code: "config_invalid",
    extra: { issues: [expect.objectContaining({ path: "kits.0" })] },
  });
  expect(await agentRows("blank-3")).toEqual([]);
  expect(readdirSync(path.join(h.home, "agents")).sort()).toEqual(before);
});

test("create without a profile: the only credential is written into agent.yaml", async () => {
  await h.svc.create(noProfile("blank-4"), human);
  expect(await agentYamlOf("blank-4")).toEqual({
    harness: "claude",
    runner: "this-machine-docker",
    credential: "work",
  });
});

test("create without a profile: This machine (Host) still needs the server's gate", async () => {
  h.defaults.allowLocal = false;
  try {
    await expect(
      h.svc.create(noProfile("blank-5", { runner: "this-machine-host" }), human),
    ).rejects.toMatchObject({ code: "validation_error" });
    expect(await agentRows("blank-5")).toEqual([]);
  } finally {
    h.defaults.allowLocal = true;
  }
});

test("create from a profile is unchanged by an optional profile (regression)", async () => {
  await h.writeProfile("reg", "harness: claude\ndescription: Reg.\neffort: high\n");
  await h.svc.create(body("from-reg", { profile: "reg" }), human);
  expect(await agentYamlOf("from-reg")).toEqual({
    harness: "claude",
    effort: "high",
    runner: "this-machine-docker",
    credential: "work",
  });
  const ref = await refFor("from-reg");
  expect(await h.doc(h.docAt(ref, "persona.md"))).toBe("# reg\n");
});

test("creating an agent on a harness that isn't installed is refused", async () => {
  h.defaults.claudeInstalled = false;
  await expect(h.svc.create(body("nope"), human)).rejects.toMatchObject({
    status: 409,
    code: "harness_not_installed",
    message: "Claude Code isn't installed on this server.",
  });
  h.defaults.claudeInstalled = true;
});

test("a live agent's summary is its entry in the live list, depth included", async () => {
  await h.svc.create(body("chain-a"), human);
  await h.svc.create(body("chain-b", { reportsTo: "chain-a" }), human);
  await h.svc.create(body("chain-c", { reportsTo: "chain-b" }), human);
  const live = (await h.svc.list("exclude", SYSTEM)).agents;
  expect(live.find((a) => a.handle === "chain-c")?.depth).toBe(2);
  for (const a of live) expect(await h.svc.summary(a.ref, SYSTEM)).toEqual(a);
  const c = live.find((a) => a.handle === "chain-c");
  const lead = live.find((a) => a.handle === "chain-a");
  if (!c || !lead) throw new Error("chain not listed");
  // A batch keeps the order asked for, a repeated ref included.
  expect(await h.svc.summaries([c.ref, lead.ref, c.ref], SYSTEM)).toEqual([c, lead, c]);
});
