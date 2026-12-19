import { parse } from "smol-toml";
import { describe, expect, it } from "vitest";
import { renderConfigToml } from "./config-toml.ts";

const FEATURES = [
  "plugins",
  "remote_plugin",
  "apps",
  "goals",
  "image_generation",
  "browser_use",
  "computer_use",
  "memories",
];

describe("renderConfigToml", () => {
  it("renders exactly the generated config", () => {
    const mcp = {
      gh: { command: "node", args: ["s.js"], env: { LEVEL: "debug" }, env_vars: ["GH_TOKEN"] },
      brownie: { url: "http://host/mcp", bearer_token_env_var: "BROWNIE_AGENT_TOKEN" },
    };
    expect(
      parse(renderConfigToml({ webSearch: "live", mcp, cwd: "/home/agent", apiKey: false })),
    ).toEqual({
      approval_policy: "never",
      sandbox_mode: "danger-full-access",
      cli_auth_credentials_store: "file",
      history: { persistence: "none" },
      shell_environment_policy: {
        inherit: "all",
        ignore_default_excludes: true,
        exclude: ["OPENAI_API_KEY"],
      },
      web_search: "live",
      features: Object.fromEntries(FEATURES.map((f) => [f, false])),
      mcp_servers: mcp,
      projects: { "/home/agent": { trust_level: "untrusted" } },
    });
  });

  it("keeps the API key out of the agent's commands, with or without one", () => {
    for (const apiKey of [true, false]) {
      const policy = parse(renderConfigToml({ webSearch: "live", mcp: {}, cwd: "/w", apiKey }))
        .shell_environment_policy as { exclude?: string[] };
      expect(policy.exclude).toEqual(["OPENAI_API_KEY"]);
    }
  });

  it("carries web_search disabled", () => {
    expect(
      parse(renderConfigToml({ webSearch: "disabled", mcp: {}, cwd: "/w", apiKey: false }))
        .web_search,
    ).toBe("disabled");
  });

  it("never writes a secret value", () => {
    process.env.GH_TOKEN = "sk-test-SECRET";
    try {
      const out = renderConfigToml({
        webSearch: "live",
        mcp: { gh: { command: "node", env_vars: ["GH_TOKEN"] } },
        cwd: "/w",
        apiKey: true,
      });
      expect(out).not.toContain("sk-test-SECRET");
      expect(out).toContain("GH_TOKEN");
    } finally {
      delete process.env.GH_TOKEN;
    }
  });
});
