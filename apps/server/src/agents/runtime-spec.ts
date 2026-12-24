import type { AgentRuntimeSpec, Mount } from "@brownie/harness";
import { isBrownieEnvName, isReservedEnvName } from "@brownie/shared";
import type { CredentialDelivery } from "../harnesses/types.ts";
import type { AgentRunConfig } from "./config-resolver.ts";

/**
 * The names a runner's base env may carry (`RunnerIsolation.baseEnv`: Host copies them from the server env when set).
 * Everything else of the server's is withheld from agents (fail closed).
 */
export const ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USER",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TMPDIR",
] as const;

/**
 * The complete child env: the runner's base env (`RunnerIsolation.baseEnv`, its allowlisted names only), plus what
 * Brownie sets for this agent.
 */
export function buildAgentEnv(
  base: Record<string, string>,
  extra: {
    /** The env the harness's `prepareWorkspace` named (Claude Code: its config dir, no self-update). */
    harnessEnv: Record<string, string>;
    /** What the adapter turns the credential into: env variables to set and names to unset. */
    credential: CredentialDelivery;
    /**
     * The agent.yaml `env:` literals (effective config). Lowest precedence: what Brownie sets wins over them. Tier-1
     * names (Brownie-owned, process-critical) are dropped, never passed on. Secret values never come here: an agent
     * fetches them through `bwn run` (secret blast radius spec).
     */
    env: Record<string, string>;
    /** Where this agent reaches the agent listener: `BROWNIE_URL`, on every runner. */
    listenerUrl: string;
    agentToken: string;
    /** The Browser setting is on (browser spec §6.1): where the agent's `/browser` relay is. */
    browser?: { cdpUrl: string };
  },
): Record<string, string> {
  // The resolver already refuses a yaml env entry with a tier-1 name; dropping them here too keeps a name Brownie
  // owns (BROWNIE_URL, LD_PRELOAD) from reaching a process if that check is ever bypassed.
  // Env only here: a credential's files were written by its adapter and are mounted (an image's workload) or linked by
  // the workspace prepare, so they never reach the process env.
  const yamlEnv = Object.fromEntries(
    Object.entries(extra.env).filter(([k]) => !isReservedEnvName(k)),
  );
  // The yaml env goes in first so nothing a user names can override what Brownie sets below.
  const env: Record<string, string> = { ...yamlEnv };
  // The allowlisted names are the runner's alone: a container's base env is empty (the image supplies its own PATH and
  // HOME), a host's is the server's own, with the `bwn` folder first on PATH.
  for (const k of ENV_ALLOWLIST) {
    const v = base[k];
    if (v) env[k] = v;
    else delete env[k];
  }
  Object.assign(env, extra.harnessEnv);
  // Exactly one credential var: a name, or every name a pattern matches.
  for (const u of extra.credential.unset ?? [])
    for (const k of Object.keys(env))
      if (typeof u === "string" ? k === u : u.test(k)) delete env[k];
  Object.assign(env, extra.credential.env);
  env.BROWNIE_URL = extra.listenerUrl;
  // With the setting off the names are dropped, so an agent's own env never carries them (config issue, §6.1).
  delete env.AGENT_BROWSER_CDP;
  delete env.AGENT_BROWSER_CDP_HEADERS;
  if (extra.browser) {
    env.AGENT_BROWSER_CDP = extra.browser.cdpUrl;
    // The process's MCP token (T2). Never log it.
    env.AGENT_BROWSER_CDP_HEADERS = JSON.stringify({ Authorization: `Bearer ${extra.agentToken}` });
  }
  // Last, so nothing a user names can override it. Never log it.
  env.BROWNIE_AGENT_TOKEN = extra.agentToken;
  // The list in shared is what agent configs and profiles may never set; it must name everything set here, except a
  // credential's own variable that a human may also set for other uses (a Codex key's `OPENAI_API_KEY`, which an
  // agent can't set: spec §7.4 tier 2). The credential's value wins over the yaml's.
  for (const k of Object.keys(env))
    if (
      !(k in yamlEnv) &&
      !(k in extra.credential.env) &&
      !(ENV_ALLOWLIST as readonly string[]).includes(k) &&
      !isBrownieEnvName(k)
    )
      throw new Error(`buildAgentEnv set ${k}, which is not in BROWNIE_ENV_NAMES.`);
  return env;
}

export function buildRuntimeSpec(i: {
  agentId: string;
  ref: string;
  workdir: string;
  env: Record<string, string>;
  bin: string;
  /** The harness's launch options (its id and what only it takes). */
  harness: AgentRuntimeSpec["harness"];
  config: Pick<AgentRunConfig, "model" | "effort">;
  mounts: Mount[];
  sessionMcpServers?: AgentRuntimeSpec["sessionMcpServers"];
}): AgentRuntimeSpec {
  return {
    agentId: i.agentId,
    ref: i.ref,
    cwd: i.workdir,
    env: i.env,
    bin: i.bin,
    ...(i.config.model ? { model: i.config.model } : {}),
    ...(i.config.effort ? { effort: i.config.effort } : {}),
    harness: i.harness,
    mounts: i.mounts,
    ...(i.sessionMcpServers?.length ? { sessionMcpServers: i.sessionMcpServers } : {}),
  };
}
