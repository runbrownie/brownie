/**
 * The one module for env-name rules (spec §7.4), in two tiers:
 * 1. reserved for everyone (`isReservedEnvName`): the `ENV_NAME` syntax, the names Brownie injects and the
 *    process-critical ones. Refused in `env:`, `secrets:` and MCP server `env`, whoever writes;
 * 2. refused for agent actors (`isRefusedEnv`): tier 1 plus proxies, TLS, loaders and Claude Code's own names, and
 *    `${X}` references to them. A human may still set `HTTPS_PROXY` or `CLAUDE_CODE_MAX_OUTPUT_TOKENS`.
 */

import { MSG } from "./messages.ts";

export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

// A nested default (`${X:-${PATH}}`) is cut at the first `}` on purpose: Claude Code's expander doesn't expand nested defaults either.
// A /g regex: it keeps `lastIndex` state across `.test`/`.exec`, so use it only with `matchAll` (or `replace`).
export const ENV_REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-[^}]*)?\}/g;

/** Whether a name is plain enough to echo in a start message: upper-case, digits and `_`, at most 64 characters. */
export const isStrictEnvDisplayName = (name: string): boolean =>
  /^[A-Z_][A-Z0-9_]{0,63}$/.test(name);

/** Env names Brownie sets itself: no config file can override them (spec §5.1). */
export const BROWNIE_ENV_NAMES: readonly string[] = [
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "DISABLE_AUTOUPDATER",
  "DISABLE_UPDATES",
  // Antigravity's headless switches (spec §3): its process can't sign in or run without them as Brownie set them.
  "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
  "AGY_ACP_FORCE_FILE_STORAGE",
  "AGY_CLI_DISABLE_AUTO_UPDATE",
  // The built-in browser's connection (an agent's own, set at start): no config file sets them.
  "AGENT_BROWSER_CDP",
  "AGENT_BROWSER_CDP_HEADERS",
];
const BROWNIE_ENV_PREFIX = "BROWNIE_";
export const isBrownieEnvName = (name: string): boolean =>
  BROWNIE_ENV_NAMES.includes(name) || name.startsWith(BROWNIE_ENV_PREFIX);

/** Names a process can't run without as Brownie set them. */
const PROCESS_CRITICAL_ENV = {
  names: ["PATH", "HOME", "USER", "SHELL", "TMPDIR"],
  prefixes: ["LD_", "DYLD_"],
} as const;

/** Tier 1: whether no actor may set this name (a bad name, a Brownie-owned or a process-critical one). */
export function isReservedEnvName(name: string): boolean {
  return (
    !ENV_NAME.test(name) ||
    isBrownieEnvName(name) ||
    (PROCESS_CRITICAL_ENV.names as readonly string[]).includes(name) ||
    PROCESS_CRITICAL_ENV.prefixes.some((p) => name.startsWith(p))
  );
}

/** One tier-1 issue: in the config file (`env:`, `secrets:`) or in `mcp.json` (an MCP server's `env`). */
export interface Tier1EnvIssue {
  file: "config" | "mcp";
  /** Ends at the name only when it is plain enough to echo; otherwise at its map (a name may be a pasted value). */
  path: string[];
  message: string;
}

const isMap = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Tier 1 over one layer, the same for profiles, kits and agents: every reserved name in `env:`, `secrets:` and each MCP
 * server's `env`. `env` names a plain name it refuses and why; `secrets:` gets a constant (a pasted token could stand
 * in for the name).
 */
export function tier1EnvIssues(layer: {
  env?: unknown;
  secrets?: unknown;
  mcpServers?: unknown;
}): Tier1EnvIssue[] {
  const out: Tier1EnvIssue[] = [];
  const check = (file: Tier1EnvIssue["file"], map: string[], names: unknown, named: boolean) => {
    if (!isMap(names)) return;
    for (const name of Object.keys(names)) {
      if (!isReservedEnvName(name)) continue;
      const plain = isStrictEnvDisplayName(name);
      out.push({
        file,
        path: plain ? [...map, name] : map,
        message:
          !named || !plain
            ? MSG.reservedEnv
            : isBrownieEnvName(name)
              ? `${name} is set by Brownie.`
              : `${name} can't be set in a configuration.`,
      });
    }
  };
  check("config", ["env"], layer.env, true);
  check("config", ["secrets"], layer.secrets, false);
  if (isMap(layer.mcpServers))
    for (const [server, entry] of Object.entries(layer.mcpServers))
      if (isMap(entry)) check("mcp", ["mcpServers", server, "env"], entry.env, true);
  return out;
}

/**
 * Tier 2: env names an agent can't set or reference (spec §6.2 rule 4), compared upper-cased, beside everything tier 1
 * refuses.
 */
export const AGENT_REFUSED_ENV = {
  names: [
    // Traffic routing and TLS: these would man-in-the-middle the API traffic and its credential.
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "NODE_EXTRA_CA_CERTS",
    "NODE_TLS_REJECT_UNAUTHORIZED",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    // Loaders: these would run code or swap binaries before the agent's harness.
    "NODE_OPTIONS",
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "BASH_ENV",
    "PATH",
  ],
  // Claude Code, Codex and the credential paths (`ANTHROPIC_BASE_URL` or `OPENAI_BASE_URL` would send the credential to any host), and Brownie's own.
  prefixes: ["ANTHROPIC_", "CLAUDE_CODE_", "BROWNIE_", "CODEX_", "OPENAI_"],
  suffixes: ["_HELPER"],
} as const satisfies {
  names: readonly string[];
  prefixes: readonly string[];
  suffixes: readonly string[];
};

/** Tier 2: whether an agent may not set or reference this env name (case-insensitive). */
export function isRefusedEnv(name: string): boolean {
  const n = name.toUpperCase();
  return (
    isReservedEnvName(n) ||
    (AGENT_REFUSED_ENV.names as readonly string[]).includes(n) ||
    AGENT_REFUSED_ENV.prefixes.some((p) => n.startsWith(p)) ||
    AGENT_REFUSED_ENV.suffixes.some((s) => n.endsWith(s))
  );
}
