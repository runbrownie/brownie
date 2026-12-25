import { expect, test } from "vitest";
import { agentConfigFilesFor } from "./agent-config.ts";
import { CONFIG_FILES, configFilesFor, configHashesSchema } from "./config.ts";

test("an Antigravity profile's config files are keyed antigravity.json, and the parse keeps its hash", () => {
  expect(configFilesFor("antigravity")).toEqual(["profile.yaml", "antigravity.json", "mcp.json"]);
  for (const f of configFilesFor("antigravity")) expect(CONFIG_FILES).toContain(f);
  const hashes = {
    "profile.yaml": "h-y",
    "settings.json": null,
    "codex.toml": null,
    "antigravity.json": "h-a",
    "mcp.json": null,
  };
  expect(configHashesSchema.parse(hashes)).toEqual(hashes);
});

test("an Antigravity agent holds antigravity.json, never settings.json or codex.toml", () => {
  expect(agentConfigFilesFor("antigravity")).toEqual([
    "agent.yaml",
    "persona.md",
    "mcp.json",
    "antigravity.json",
  ]);
  expect(agentConfigFilesFor("claude")).not.toContain("antigravity.json");
});
