import { stringify } from "smol-toml";
import type { CodexMcpServer } from "./mcp.ts";

const OFF_FEATURES = [
  "plugins",
  "remote_plugin",
  "apps",
  "goals",
  "image_generation",
  "browser_use",
  "computer_use",
  "memories",
] as const;

/** The provider an API-key agent runs on (runners spec §10.2): OpenAI's API, its key read from the process env. */
export const OPENAI_ENV_PROVIDER = "openai-env";

/**
 * The whole `<CODEX_HOME>/config.toml` (spec §13.2), generated, never merged. It holds no secret: MCP tables name env
 * vars (`env_vars`, `bearer_token_env_var`), never their values, and an API key is named by `env_key` alone. The
 * agent's cwd is always marked untrusted (runners spec §7.6, check 1): Codex loads a project's `.codex/config.toml`
 * from any folder it doesn't mark so, and no entry is ever `trusted`.
 */
export function renderConfigToml(i: {
  webSearch: "live" | "disabled";
  mcp: Record<string, CodexMcpServer>;
  /** The process's cwd on its runner. */
  cwd: string;
  /**
   * The agent runs on an API key (runners spec §10.2): app-server ignores `OPENAI_API_KEY` in env by itself, so the
   * config names a provider that reads it. A ChatGPT sign-in keeps Codex's default provider.
   */
  apiKey: boolean;
}): string {
  return stringify({
    approval_policy: "never",
    sandbox_mode: "danger-full-access",
    cli_auth_credentials_store: "file",
    web_search: i.webSearch,
    history: { persistence: "none" },
    // The agent's commands get the process env, except the API key Codex itself reads (`env_key`): no tool, script or
    // log of the agent's sees it.
    shell_environment_policy: {
      inherit: "all",
      ignore_default_excludes: true,
      exclude: ["OPENAI_API_KEY"],
    },
    features: Object.fromEntries(OFF_FEATURES.map((f) => [f, false])),
    ...(i.apiKey
      ? {
          model_provider: OPENAI_ENV_PROVIDER,
          model_providers: {
            [OPENAI_ENV_PROVIDER]: {
              base_url: "https://api.openai.com/v1",
              env_key: "OPENAI_API_KEY",
              wire_api: "responses",
            },
          },
        }
      : {}),
    mcp_servers: i.mcp,
    projects: { [i.cwd]: { trust_level: "untrusted" } },
  });
}
