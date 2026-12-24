import { antigravityPermissions } from "@brownie/shared";
import { emptyFolder, onRunner, syncLinks } from "../../drive/folders.ts";
import type { PreparedWorkspace, WorkspaceContext } from "../types.ts";
import { agyHooksJson } from "./hooks-json.ts";
import { agySettingsJson } from "./settings-json.ts";

/**
 * Antigravity's part of a start (spec §5), in its gemini dir on the drive (`home`, the process's `.agy-home`): a
 * generated `antigravity-cli/settings.json` (the deny rules, `modelProvider` for a key) and `config/hooks.json`, both
 * read-only for the agent, its skills as server links in `config/skills/`, and `config/agents`, `plugins` and `rules`
 * emptied with `mcp_config.json` reset to `{}` so an agent can't plant one beside Brownie's. The instruction file
 * (`AGENTS.md`) is written by `DrivePrepare`. MCP is per session (Task 3): none is written here.
 */
export async function prepareAgyWorkspace(
  ctx: WorkspaceContext,
  o: { home: string },
): Promise<PreparedWorkspace> {
  const { drive } = ctx;
  const { home } = o;
  const runnerHome = onRunner(ctx.driveRoot, home);
  const perms = antigravityPermissions.read(ctx.effective.doc);
  // Skills are relinked every start, so an agent can't plant one Brownie never sees.
  await syncLinks(
    drive,
    `${home}/config/skills`,
    ctx.skills.map((s) => ({ name: s.name, target: s.dir })),
  );
  for (const d of ["agents", "plugins", "rules"]) await emptyFolder(drive, `${home}/config/${d}`);
  await drive.write(`${home}/config/mcp_config.json`, Buffer.from("{}"));
  await ctx.writeGenerated(
    `${home}/antigravity-cli/settings.json`,
    agySettingsJson({ deny: perms.deny, apiKey: ctx.credential.kind === "api_key" }),
  );
  await ctx.writeGenerated(`${home}/config/hooks.json`, agyHooksJson(ctx.bwnPath));
  return {
    env: {
      BROWNIE_AGY_HOME: runnerHome,
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
      AGY_ACP_FORCE_FILE_STORAGE: "1",
      AGY_CLI_DISABLE_AUTO_UPDATE: "1",
    },
    skillsDir: `${runnerHome}/config/skills`,
    configDir: runnerHome,
    mcpLeftOut: [],
  };
}
