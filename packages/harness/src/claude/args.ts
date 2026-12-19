import type { AgentRuntimeSpec } from "../types.ts";

export function buildClaudeArgs(
  spec: AgentRuntimeSpec,
  /** `fork` (with `resumeSessionId`, the snapshot's id) starts a new session from that one (spec §7.5). */
  opts: { resumeSessionId?: string; fork?: true },
): string[] {
  const args = [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    // U3 §11.1: token streaming; the persisted lines are unchanged by it.
    "--include-partial-messages",
    // Runners spec §7.6: only the generated user settings load, never a project's, and MCP servers come only from the
    // generated mcp.json in the config folder (the cwd is the agent's own to write).
    "--setting-sources",
    "user",
    "--strict-mcp-config",
  ];
  const configDir = spec.env.CLAUDE_CONFIG_DIR;
  if (configDir) args.push("--mcp-config", `${configDir.replace(/\/$/, "")}/mcp.json`);
  if (spec.harness.permissionMode === "bypass") args.push("--dangerously-skip-permissions");
  else args.push("--permission-mode", "auto");
  if (opts.resumeSessionId) {
    args.push("--resume", opts.resumeSessionId);
    if (opts.fork) args.push("--fork-session");
  }
  if (spec.model) args.push("--model", spec.model);
  if (spec.effort) args.push("--effort", spec.effort);
  return args;
}
