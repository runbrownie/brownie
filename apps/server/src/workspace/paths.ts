import path from "node:path";

/** `<home>/agents/<ref>`: everything one agent owns. */
export const agentDir = (brownieHome: string, ref: string) => path.join(brownieHome, "agents", ref);
/** The agent's working directory, what it runs in. */
export const agentWorkdir = (brownieHome: string, ref: string) =>
  path.join(agentDir(brownieHome, ref), "workspace");
/** The agent's configuration on disk: its bundled skills (`skills/`) and avatar; its documents are in Postgres. */
export const agentConfigDir = (brownieHome: string, ref: string) =>
  path.join(agentDir(brownieHome, ref), "config");
/** Claude Code's own config dir (CLAUDE_CONFIG_DIR) inside the workdir. */
export const claudeConfigDir = (workdir: string) => path.join(workdir, ".claude-config");
/** One process's Claude config dir in the owner's workdir: the owner's is `.claude-config`, a session's `.claude-config-<ref>`. */
export const claudeConfigDirOf = (workdir: string, ref: string, owner: boolean) =>
  path.join(workdir, owner ? ".claude-config" : `.claude-config-${ref}`);
/** One process's `CODEX_HOME` in the owner's workdir: the owner's is `.codex-home`, a session's `.codex-home-<ref>`. */
export const codexHomeOf = (workdir: string, ref: string, owner: boolean) =>
  path.join(workdir, owner ? ".codex-home" : `.codex-home-${ref}`);

/** Brownie-owned per-agent state. Outside the workdir: the agent can't write it, and it is never mounted whole. */
export const agentStateDir = (brownieHome: string, ref: string) =>
  path.join(brownieHome, "state", "agents", ref);

/** The agent's built-in browser profile (Chromium user data). Under state, never in the workdir. */
export const browserProfileDir = (brownieHome: string, ref: string) =>
  path.join(agentStateDir(brownieHome, ref), "browser-profile");
/** The browser's token and proxy.conf, mounted read-only into its container. */
export const browserRunDir = (brownieHome: string, ref: string) =>
  path.join(agentStateDir(brownieHome, ref), "browser-run");
/** The inner Docker's data folder (`/var/lib/docker`) of a Docker inside agent. Under state, never in the workdir. */
export const dockerDataDir = (brownieHome: string, ref: string) =>
  path.join(agentStateDir(brownieHome, ref), "docker");
/** The agent's tools folder (mise installs, caches), bound read-write at `/opt/brownie/tools`. Under state, never in the workdir. */
export const toolsDir = (brownieHome: string, ref: string) =>
  path.join(agentStateDir(brownieHome, ref), "tools");

/** `<home>/state/workspaces/<ownerRef>/keys`: the workspace's Codex key files, one per process; mounted once. */
export const workspaceKeysDir = (brownieHome: string, ownerRef: string) =>
  path.join(brownieHome, "state", "workspaces", ownerRef, "keys");
/** `<workdir>/.bwn-keys`: where the owner's `keys/` folder is mounted, read-only, in its container. */
export const workspaceKeysMount = (workdir: string) => path.join(workdir, ".bwn-keys");

/** `<home>/kits`: every kit's folder (spec §5.1). Never mounted. */
export const kitsDir = (brownieHome: string) => path.join(brownieHome, "kits");
/** `<home>/kits/<name>`: one kit (kit.yaml, mcp.json, skills/). */
export const kitDir = (brownieHome: string, name: string) => path.join(kitsDir(brownieHome), name);

/** `<home>/bin`: the host `bwn` link, first on a local agent's PATH. Server-owned. */
export const hostBinDir = (brownieHome: string) => path.join(brownieHome, "bin");
