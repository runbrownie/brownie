import { describe, expect, it } from "vitest";
import { agentYamlSchema, settingsEnvRefused } from "./agent-config.ts";
import { CONFIG_MSG } from "./config-base.ts";
import { MSG } from "./messages.ts";
import { parseProfileYaml } from "./profiles.ts";

describe("agentYamlSchema", () => {
  it("fills the defaults and camelCases", () => {
    expect(agentYamlSchema.parse({ harness: "claude", runner: "this-machine-docker" })).toEqual({
      harness: "claude",
      runner: "this-machine-docker",
      permissionMode: "auto",
      skills: [],
      kits: [],
      projects: [],
      maySpawn: [],
      env: {},
      secrets: {},
      git: {},
    });
  });
  it("keeps the optional keys when set", () => {
    const y = agentYamlSchema.parse({
      harness: "claude",
      runner: "this-machine-host",
      model: "opus",
      effort: "high",
      warm_window_minutes: 30,
      credential: "team",
      may_spawn: ["dev"],
      env: { LOG_LEVEL: "debug" },
    });
    expect(y).toMatchObject({
      model: "opus",
      effort: "high",
      warmWindowMinutes: 30,
      credential: "team",
      maySpawn: ["dev"],
      env: { LOG_LEVEL: "debug" },
    });
  });
  it("parses secrets as an ENV: key map", () => {
    const y = agentYamlSchema.parse({
      harness: "claude",
      runner: "this-machine-docker",
      secrets: { GH_TOKEN: "acme-bot-token", GH_TOKEN_PERSONAL: "personal-github-token" },
    });
    expect(y.secrets).toEqual({
      GH_TOKEN: "acme-bot-token",
      GH_TOKEN_PERSONAL: "personal-github-token",
    });
  });
  it("secrets must be a map, in both files", () => {
    const a = agentYamlSchema.safeParse({
      harness: "claude",
      runner: "this-machine-docker",
      secrets: ["GH_TOKEN"],
    });
    expect(a.error?.issues.map((i) => i.path.join("."))).toEqual(["secrets"]);
    const p = parseProfileYaml("x1", {
      harness: "claude",
      description: "d",
      secrets: ["GH_TOKEN"],
    });
    expect(p.error?.issues.map((i) => i.path.join("."))).toEqual(["secrets"]);
  });
  it("refuses a bad env name or key, never echoing them", () => {
    // A bad name is reported at the map only (it may be a pasted token); a good name's bad key at its entry.
    const r = agentYamlSchema.safeParse({
      harness: "claude",
      runner: "this-machine-docker",
      secrets: { "BAD-NAME": "Bad Key", GOOD: "Bad Key" },
    });
    expect(r.error?.issues.map((i) => [i.path.join("."), i.message])).toEqual([
      ["secrets.GOOD", MSG.secretKeySyntax],
      ["secrets", MSG.secretEnvName],
    ]);
  });
  it("refuses more than 200 secrets", () => {
    const secrets = Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`S${i}`, "ci-key"]));
    expect(
      agentYamlSchema.safeParse({
        harness: "claude",
        runner: "this-machine-docker",
        secrets,
      }).success,
    ).toBe(false);
  });
  it.each([
    [
      "agent.yaml",
      (y: object) =>
        agentYamlSchema.safeParse({
          harness: "claude",
          runner: "this-machine-docker",
          ...y,
        }),
    ],
    [
      "profile.yaml",
      (y: object) => parseProfileYaml("x1", { harness: "claude", description: "d", ...y }),
    ],
  ])("%s: a name in env and secrets is refused at secrets.<NAME>", (_f, parse) => {
    const r = parse({ env: { GH_TOKEN: "x" }, secrets: { GH_TOKEN: "ci-key" } });
    expect(r.error?.issues.map((i) => [i.path.join("."), i.message])).toEqual([
      ["secrets.GH_TOKEN", "Already set here: pick one."],
    ]);
  });
  it("requires a known harness, in agent.yaml and profile.yaml alike", () => {
    for (const harness of [undefined, "gemini", 1]) {
      const a = agentYamlSchema.safeParse({ runner: "this-machine-docker", harness });
      expect(a.error?.issues.map((i) => i.path.join("."))).toEqual(["harness"]);
      const p = parseProfileYaml("x1", { description: "d", harness });
      expect(p.error?.issues.map((i) => i.path.join("."))).toEqual(["harness"]);
    }
  });
  it("requires runner", () => {
    const r = agentYamlSchema.safeParse({ harness: "claude" });
    expect(r.error?.issues.map((i) => i.path.join("."))).toEqual(["runner"]);
  });
  it.each(["can_spawn", "chief_of_staff", "description"])("refuses %s as an unknown field", (k) => {
    const r = agentYamlSchema.safeParse({
      harness: "claude",
      runner: "this-machine-docker",
      [k]: k === "chief_of_staff" ? true : [],
    });
    // One issue per unknown key: the key is its path, never part of the message (a key can be a pasted secret).
    expect(r.error?.issues.map((i) => [i.path, i.message])).toEqual([
      [[k], CONFIG_MSG.unknownField],
    ]);
    expect(r.error?.issues.map((i) => i.message).join(" ")).not.toContain(k);
  });
  it("refuses a bad env name", () => {
    const r = agentYamlSchema.safeParse({
      harness: "claude",
      runner: "this-machine-docker",
      env: { "1BAD": "x" },
    });
    expect(r.error?.issues.map((i) => i.message)).toEqual([CONFIG_MSG.envName]);
  });
});

describe("profile.yaml", () => {
  const base = { harness: "claude", description: "Develops." };
  it("refuses can_spawn, accepts env", () => {
    const r = parseProfileYaml("dev", { ...base, can_spawn: [] });
    expect(r.error?.issues.map((i) => i.message)).toEqual([CONFIG_MSG.unknownField]);
    expect(parseProfileYaml("dev", { ...base, env: { LOG_LEVEL: "debug" } }).data?.env).toEqual({
      LOG_LEVEL: "debug",
    });
  });
});

describe("settingsEnvRefused", () => {
  it("refuses env in settings.json", () => {
    expect(settingsEnvRefused({ env: {} })).toBe(true);
    expect(settingsEnvRefused({ permissions: {} })).toBe(false);
  });
});

// A hand-edited effort skips the validator's per-model check (Task 9): the schema's shape is what keeps it a plain,
// lowercase word, so it can only ever be one argv entry (`--effort <x>`) or one JSON string (`turn/start.effort`).
it("an unknown effort passes the shape; anything that could read as a flag or carry spaces doesn't", () => {
  const y = (effort: string) =>
    agentYamlSchema.safeParse({ harness: "codex", runner: "this-machine-docker", effort }).success;
  expect(y("ultra")).toBe(true);
  for (const bad of ["--model=x", "-x", "a b", "High", "x\n", "", "a".repeat(33)])
    expect(y(bad), JSON.stringify(bad)).toBe(false);
});

it("permission_mode is Claude Code's key: on a Codex agent.yaml it is an unknown field", () => {
  const r = agentYamlSchema.safeParse({
    harness: "codex",
    runner: "this-machine-docker",
    permission_mode: "auto",
  });
  expect(r.success).toBe(false);
  expect(r.error?.issues.map((i) => [i.path.join("."), i.message])).toEqual([
    ["permission_mode", "Unknown field."],
  ]);
  expect(
    agentYamlSchema.safeParse({
      harness: "claude",
      runner: "this-machine-docker",
      permission_mode: "auto",
    }).success,
  ).toBe(true);
});
