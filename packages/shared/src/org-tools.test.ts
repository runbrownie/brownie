import { expect, test } from "vitest";
import {
  createAgentToolSchema,
  createKitToolSchema,
  createProfileToolSchema,
  deleteKitToolSchema,
  deleteProfileToolSchema,
  getKitToolSchema,
  updateAgentToolSchema,
  writeAgentFileToolSchema,
  writeKitFileToolSchema,
  writeProfileFileToolSchema,
} from "./org-tools.ts";

test("update_agent: identity fields pass; credential, config and base_hash are refused", () => {
  expect(updateAgentToolSchema.safeParse({ target: "dev", display_name: "Dev" }).success).toBe(
    true,
  );
  for (const extra of [
    { credential: "work" },
    { projects: ["site"] },
    { config: {} },
    { base_hash: "abc" },
  ]) {
    const r = updateAgentToolSchema.safeParse({ target: "dev", ...extra });
    expect(r.success, JSON.stringify(extra)).toBe(false);
  }
});

const create = {
  harness: "claude",
  profile: "dev",
  handle: "dev-1",
  display_name: "Dev",
  description: "",
  reports_to: "@or",
};

test("create_agent: credential is optional and may_spawn is a list of profile names", () => {
  expect(createAgentToolSchema.safeParse(create).success).toBe(true);
  expect(
    createAgentToolSchema.safeParse({ ...create, credential: "work", may_spawn: ["lead"] }).success,
  ).toBe(true);
});

test("create_agent without harness is refused", () => {
  const { harness: _h, ...without } = create;
  expect(createAgentToolSchema.safeParse(without).success).toBe(false);
  expect(createAgentToolSchema.safeParse({ ...create, harness: "gemini" }).success).toBe(false);
});

// The schema takes any runner name: whether it exists, who may pick a Host runner, and with what acknowledgement, is the
// service's rule (a regular agent's Host create is refused with today's sentence; a Chief of Staff's is judged as its
// human's, so a harness that declares a localRisk needs that id: org-tools.db.test.ts covers both sides).
test("create_agent: runner is a runner's name", () => {
  const base = { handle: "dev-1", harness: "claude", reports_to: "@or" };
  for (const runner of ["this-machine-docker", "this-machine-host"])
    expect(createAgentToolSchema.safeParse({ ...base, runner }).success, runner).toBe(true);
  expect(createAgentToolSchema.safeParse({ ...base, runner: "" }).success).toBe(false);
});

// The human path's `acknowledgedRisk?: string`: the harness's localRisk id, never a yes/no.
const withRisk = [
  [
    "create_agent",
    createAgentToolSchema,
    { handle: "dev-1", harness: "codex", runner: "this-machine-host" },
  ],
  [
    "write_agent_file",
    writeAgentFileToolSchema,
    { target: "dev", file: "agent.yaml", content: "runner: this-machine-host\n", base_hash: "abc" },
  ],
  ["create_profile", createProfileToolSchema, { name: "tt", description: "D", harness: "codex" }],
  [
    "write_profile_file",
    writeProfileFileToolSchema,
    { name: "tt", file: "profile.yaml", content: "runner: this-machine-host\n", base_hash: "abc" },
  ],
] as const;
test.each(withRisk)("%s: acknowledged_risk is an optional risk id string", (_n, schema, ok) => {
  expect(schema.safeParse(ok).success).toBe(true);
  expect(schema.safeParse({ ...ok, acknowledged_risk: "codex-local" }).success).toBe(true);
  for (const bad of [true, false, "", 1])
    expect(schema.safeParse({ ...ok, acknowledged_risk: bad }).success, String(bad)).toBe(false);
});

test("create_agent: only handle and reports_to are required; kits and profile are optional", () => {
  expect(
    createAgentToolSchema.safeParse({ handle: "dev-1", harness: "claude", reports_to: "@or" })
      .success,
  ).toBe(true);
  expect(
    createAgentToolSchema.safeParse({
      handle: "dev-1",
      harness: "claude",
      reports_to: "@or",
      profile: "dev",
      kits: ["github"],
    }).success,
  ).toBe(true);
  expect(createAgentToolSchema.safeParse({ reports_to: "@or" }).success).toBe(false);
  expect(createAgentToolSchema.safeParse({ handle: "dev-1" }).success).toBe(false);
});

test("create_agent: has no way to set chief_of_staff or a config", () => {
  for (const extra of [{ chief_of_staff: true }, { config: {} }])
    expect(createAgentToolSchema.safeParse({ ...create, ...extra }).success).toBe(false);
  expect(
    createAgentToolSchema.safeParse({ ...create, runner: "this-machine-docker" }).success,
  ).toBe(true);
});

test("write_agent_file: one of the four config files, the whole content and the base hash it was read at", () => {
  const ok = { target: "dev", file: "settings.json", content: "{}", base_hash: "abc" };
  expect(writeAgentFileToolSchema.safeParse(ok).success).toBe(true);
  expect(writeAgentFileToolSchema.safeParse({ ...ok, base_hash: null }).success).toBe(true);
  expect(writeAgentFileToolSchema.safeParse({ ...ok, file: "profile.yaml" }).success).toBe(false);
  const { base_hash: _, ...noHash } = ok;
  expect(writeAgentFileToolSchema.safeParse(noHash).success).toBe(false);
});

test("write_agent_file: persona.md over 256 KiB is refused in the schema", () => {
  const r = writeAgentFileToolSchema.safeParse({
    target: "dev",
    file: "persona.md",
    content: "x".repeat(256 * 1024 + 1),
    base_hash: "abc",
  });
  expect(r.success).toBe(false);
});

test("create_profile and write_profile_file refuse can_spawn", () => {
  expect(
    createProfileToolSchema.safeParse({
      name: "tt",
      display_name: "T",
      description: "d",
      can_spawn: ["dev"],
    }).success,
  ).toBe(false);
  expect(
    writeProfileFileToolSchema.safeParse({
      name: "t",
      file: "profile.yaml",
      content: "name: t\n",
      base_hash: null,
      can_spawn: ["dev"],
    }).success,
  ).toBe(false);
});

test("create_profile needs a one-line description and copies from a profile or an agent, not both", () => {
  const ok = { name: "tt", description: "Does things", harness: "claude" };
  expect(createProfileToolSchema.safeParse(ok).success).toBe(true);
  expect(createProfileToolSchema.safeParse({ ...ok, from: "dev" }).success).toBe(true);
  expect(createProfileToolSchema.safeParse({ ...ok, from_agent: "<@k7x2m9qd|dev>" }).success).toBe(
    true,
  );
  expect(createProfileToolSchema.safeParse({ name: "tt" }).success).toBe(false);
  expect(createProfileToolSchema.safeParse({ ...ok, description: "a\nb" }).success).toBe(false);
  const both = createProfileToolSchema.safeParse({ ...ok, from: "dev", from_agent: "dev-1" });
  expect(both.success).toBe(false);
  expect(both.error?.issues[0]?.message).toBe("Pick a profile or an agent to copy, not both.");
});

test("create_profile without harness is refused", () => {
  expect(
    createProfileToolSchema.safeParse({ name: "tt", description: "Does things" }).success,
  ).toBe(false);
});

test("delete_profile takes only a name", () => {
  expect(deleteProfileToolSchema.safeParse({ name: "dev" }).success).toBe(true);
  expect(deleteProfileToolSchema.safeParse({ name: "dev", force: true }).success).toBe(false);
});

test("kit tools: create_kit takes a name and optional identity and source; there is no rename", () => {
  expect(createKitToolSchema.safeParse({ name: "design" }).success).toBe(true);
  expect(
    createKitToolSchema.safeParse({
      name: "design",
      display_name: "Design",
      description: "Figma access",
      from: "github",
    }).success,
  ).toBe(true);
  expect(createKitToolSchema.safeParse({ name: "design", rename: "x" }).success).toBe(false);
  expect(deleteKitToolSchema.safeParse({ name: "design", force: true }).success).toBe(false);
  expect(getKitToolSchema.safeParse({ name: "design" }).success).toBe(true);
});

test("write_kit_file takes kit.yaml or mcp.json, the whole content and a base hash", () => {
  const ok = { name: "design", file: "kit.yaml", content: "{}\n", base_hash: null };
  expect(writeKitFileToolSchema.safeParse(ok).success).toBe(true);
  expect(writeKitFileToolSchema.safeParse({ ...ok, file: "mcp.json" }).success).toBe(true);
  for (const file of ["settings.json", "AGENTS.md", "persona.md", "profile.yaml"])
    expect(writeKitFileToolSchema.safeParse({ ...ok, file }).success, file).toBe(false);
  expect(writeKitFileToolSchema.safeParse({ ...ok, base_hash: undefined }).success).toBe(false);
  expect(writeKitFileToolSchema.safeParse({ ...ok, new_name: "x" }).success).toBe(false);
});

test("create_agent takes up to 100 projects by name, as add_to_project takes one", () => {
  const create = { handle: "dev-1", harness: "claude" };
  expect(createAgentToolSchema.parse({ ...create, projects: [" Brownie "] }).projects).toEqual([
    "Brownie",
  ]);
  for (const projects of [[""], ["x".repeat(201)], Array(101).fill("x"), "Brownie"])
    expect(createAgentToolSchema.safeParse({ ...create, projects }).success).toBe(false);
});
