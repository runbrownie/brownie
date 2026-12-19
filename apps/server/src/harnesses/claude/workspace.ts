import { emptyFolder, onRunner, syncLinks } from "../../drive/folders.ts";
import { checkOwnSkillHooks } from "../../workspace/agent-folders.ts";
import { buildMcpJson } from "../../workspace/mcp.ts";
import { buildSettings } from "../../workspace/settings.ts";
import type { PreparedWorkspace, WorkspaceContext } from "../types.ts";

/** The user-level folders Claude Code loads subagents and commands from: Brownie writes none, so they are emptied. */
const USER_LEVEL = ["agents", "commands"];

/**
 * Claude Code's part of a start (runners spec §7.6), in its `CLAUDE_CONFIG_DIR` on the drive: `settings.json` and
 * `mcp.json` (generated, read-only for the agent), its skills as server links in `skills/`, and the user-level
 * `agents/` and `commands/` emptied. Claude runs with `--setting-sources user --strict-mcp-config`, so nothing in its
 * cwd can add settings, hooks or MCP servers. The instruction file (`CLAUDE.md`) is written by `DrivePrepare`.
 */
export async function prepareClaudeWorkspace(ctx: WorkspaceContext): Promise<PreparedWorkspace> {
  const { drive, configFolder } = ctx;
  const configDir = onRunner(ctx.driveRoot, configFolder);
  // An own skill is the agent's to edit: its frontmatter is checked before anything is linked.
  await checkOwnSkillHooks(drive, ctx.skills);
  await syncLinks(
    drive,
    `${configFolder}/skills`,
    ctx.skills.map((s) => ({ name: s.name, target: s.dir })),
  );
  for (const sub of USER_LEVEL) await emptyFolder(drive, `${configFolder}/${sub}`);
  const { config, doc } = ctx.effective;
  const settings = buildSettings({
    own: doc.settings,
    handle: ctx.handle,
    workdir: ctx.cwd,
    permissionMode: config.permissionMode,
    grantedPaths: ctx.grants.map((g) => g.hostPath),
    mcpUrl: ctx.mcpUrl,
    bwnPath: ctx.bwnPath,
  });
  await ctx.writeGenerated(`${configFolder}/settings.json`, JSON.stringify(settings, null, 2));
  // The effective MCP servers (spec §7.2): the default kit's, the kits', the agent's own; the last wins per name.
  // Spec §5.5: one referencing a granted secret (the effective env's secret entries) runs under `bwn run`, or is left out.
  const mcp = buildMcpJson(
    {
      mcpServers: Object.fromEntries(
        ctx.effective.capabilities.mcpServers.map((e) => [e.key, e.value]),
      ),
    },
    { url: ctx.mcpUrl },
    {
      bwnPath: ctx.bwnPath,
      secretNames: new Set(
        ctx.effective.capabilities.env.filter((e) => e.value.kind === "secret").map((e) => e.key),
      ),
    },
  );
  await ctx.writeGenerated(`${configFolder}/mcp.json`, JSON.stringify(mcp.json, null, 2));
  return {
    env: { CLAUDE_CONFIG_DIR: configDir, DISABLE_AUTOUPDATER: "1" },
    skillsDir: `${configDir}/skills`,
    configDir,
    mcpLeftOut: mcp.leftOut,
  };
}
