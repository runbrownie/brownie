import { expect, test } from "vitest";
import { agentYamlSchema } from "./agent-config.ts";
import { AGENT_EDITABLE, agentPolicyIssues } from "./agent-policy.ts";
import { isReservedKitName, KIT_FILES, KIT_MSG, kitsListSchema, kitYamlSchema } from "./kits.ts";
import { parseProfileYaml } from "./profiles.ts";

const messages = (r: { success: boolean; error?: { issues: { message: string }[] } }) =>
  r.error?.issues.map((i) => i.message) ?? [];

test("KIT_FILES", () => {
  expect(KIT_FILES).toEqual(["kit.yaml", "mcp.json"]);
});

test("kit.yaml: a field of a profile is an unknown field, its key stays out of the message", () => {
  const r = kitYamlSchema.safeParse({ model: "x" });
  expect(messages(r)).toEqual(["Unknown field."]);
  expect(r.error?.issues[0]?.path).toEqual(["model"]);
});

test("kit.yaml: a valid kit parses", () => {
  const r = kitYamlSchema.safeParse({
    display_name: "GitHub",
    description: "Tools for GitHub.",
    skills: ["review"],
    env: { GH_HOST: "github.com" },
    secrets: { GH_TOKEN: "gh-token" },
    projects: ["brownie"],
  });
  expect(r.success).toBe(true);
  expect(kitYamlSchema.safeParse({}).success).toBe(true);
});

test("kit.yaml: a two-line or long description", () => {
  expect(messages(kitYamlSchema.safeParse({ description: "a\nb" }))).toEqual(["One line only."]);
  expect(messages(kitYamlSchema.safeParse({ description: "a".repeat(201) }))).toEqual([
    "Keep it under 200 characters.",
  ]);
  expect(kitYamlSchema.safeParse({ description: "a".repeat(200) }).success).toBe(true);
});

test("kit.yaml: bad entries are errors that never echo the value", () => {
  const r = kitYamlSchema.safeParse({ secrets: { GH_TOKEN: "Not A Key!!" }, skills: [".."] });
  expect(r.success).toBe(false);
  expect(JSON.stringify(messages(r))).not.toContain("Not A Key");
  expect(kitYamlSchema.safeParse({ display_name: "" }).success).toBe(false);
  expect(kitYamlSchema.safeParse({ display_name: "a".repeat(81) }).success).toBe(false);
  expect(kitYamlSchema.safeParse({ projects: ["A"] }).success).toBe(false);
  expect(kitYamlSchema.safeParse({ runner: "Not A Runner" }).success).toBe(false);
  expect(kitYamlSchema.safeParse({ runner: "this-machine-host" }).success).toBe(true);
});

test("kits list: no default, no repeats, at the entry's path", () => {
  const d = kitsListSchema.safeParse(["a1", "default"]);
  expect(messages(d)).toEqual(["The default kit is always included."]);
  expect(d.error?.issues[0]?.path).toEqual([1]);
  const dup = kitsListSchema.safeParse(["a1", "b1", "a1"]);
  expect(messages(dup)).toEqual(["Already listed."]);
  expect(dup.error?.issues[0]?.path).toEqual([2]);
  expect(kitsListSchema.safeParse(["a1", "b1"]).success).toBe(true);
  expect(kitsListSchema.safeParse(Array.from({ length: 51 }, (_, i) => `k${i}x`)).success).toBe(
    false,
  );
});

test("agent.yaml and profile.yaml take kits, with the same messages at kits.<i>", () => {
  const agent = { harness: "claude", runner: "this-machine-docker", kits: ["a1", "default"] };
  const r = agentYamlSchema.safeParse(agent);
  expect(messages(r)).toEqual([KIT_MSG.defaultIncluded]);
  expect(r.error?.issues[0]?.path).toEqual(["kits", 1]);
  const ok = agentYamlSchema.safeParse({
    harness: "claude",
    runner: "this-machine-docker",
    kits: ["a1", "b1"],
  });
  expect(ok.success && ok.data.kits).toEqual(["a1", "b1"]);
  const none = agentYamlSchema.safeParse({ harness: "claude", runner: "this-machine-docker" });
  expect(none.success && none.data.kits).toEqual([]);
  const p = parseProfileYaml("x1", { harness: "claude", description: "d", kits: ["a1", "a1"] });
  expect(messages(p)).toEqual(["Already listed."]);
  expect(p.error?.issues[0]?.path).toEqual(["kits", 1]);
  const pok = parseProfileYaml("x1", { harness: "claude", description: "d", kits: ["a1"] });
  expect(pok.success && pok.data.kits).toEqual(["a1"]);
});

test("an agent may edit its kits", () => {
  expect(AGENT_EDITABLE.agentYaml).toContain("kits");
  expect(AGENT_EDITABLE.profileYaml).toContain("kits");
});

test("an agent may edit every kit.yaml key; the policy judges kit.yaml and mcp.json as a kit", () => {
  expect(AGENT_EDITABLE.kitYaml).toEqual([
    "display_name",
    "description",
    "skills",
    "env",
    "secrets",
    "projects",
  ]);
  const doc = (yaml: Record<string, unknown>, other: number) => ({
    yaml,
    settings: {},
    mcp: { mcpServers: {}, other },
  });
  expect(
    agentPolicyIssues({
      actsAsHuman: false,
      target: "kit",
      harness: null,
      before: doc({ description: "a" }, 1),
      after: doc({ description: "b", model: "x", env: { HTTPS_PROXY: "p" } }, 2),
    }),
  ).toEqual([
    {
      severity: "error",
      file: "kit.yaml",
      message: "kit.model can only be changed by a human.",
      path: "kit.model",
    },
    {
      severity: "error",
      file: "mcp.json",
      message: "mcp.other can only be changed by a human.",
      path: "mcp.other",
    },
    {
      severity: "error",
      file: "kit.yaml",
      message: "HTTPS_PROXY can only be set by a human.",
      path: "kit.env.HTTPS_PROXY",
    },
  ]);
});

test("reserved kit names", () => {
  expect(isReservedKitName("new")).toBe(true);
  expect(isReservedKitName("default")).toBe(true);
  expect(isReservedKitName("github")).toBe(false);
});
