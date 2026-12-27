import { antigravityPermissions } from "@brownie/shared";
import { emptyFolder, onRunner, removeLinkedFolder, syncLinks } from "../../drive/folders.ts";
import { WorkspaceError } from "../../workspace/errors.ts";
import { secretNamesOf } from "../codex/mcp.ts";
import type { PreparedWorkspace, WorkspaceContext } from "../types.ts";
import { checkAgyAccountFile, syncAgyTokenLink } from "./credential.ts";
import { agyDenyRules } from "./deny.ts";
import { agyHooksJson } from "./hooks-json.ts";
import { agyMcpServers } from "./mcp.ts";
import { agyCustomizationMessage, findAgyCustomization } from "./repo-check.ts";
import { agySettingsJson } from "./settings-json.ts";

/**
 * Antigravity's part of a start (spec §5), in its gemini dir on the drive (`home`, the process's `.agy-home`): a
 * generated `antigravity-cli/settings.json` (the deny rules, `modelProvider` for a key) and `config/hooks.json`, both
 * read-only for the agent, its skills as server links in `config/skills/`, and `config/agents`, `plugins` and `rules`
 * emptied with `mcp_config.json` reset to `{}` so an agent can't plant one beside Brownie's. The instruction file
 * (`AGENTS.md`) is written by `DrivePrepare`. MCP servers go per session over ACP (spec §9): the start passes
 * `sessionMcpServers` into the spec, with `${VAR}` placeholders the driver fills in, so none is written here. A Google
 * sign-in's token is a server link to its account's file (spec §8, `syncAgyTokenLink`), and a missing account file fails
 * the start as a lost sign-in; any other credential leaves no token file.
 */
export async function prepareAgyWorkspace(
  ctx: WorkspaceContext,
  o: { home: string; bins?: readonly string[] },
): Promise<PreparedWorkspace> {
  const { drive } = ctx;
  const { home } = o;
  await refuseRepoCustomizations(ctx);
  const runnerHome = onRunner(ctx.driveRoot, home);
  const perms = antigravityPermissions.read(ctx.effective.doc);
  const { env } = ctx.effective.capabilities;
  // Spec §5.5: a server referencing a granted secret runs under `bwn run`, or is left out and posted by the start.
  const mcp = agyMcpServers(ctx.effective.capabilities.mcpServers, {
    mcpUrl: ctx.mcpUrl,
    secrets: secretNamesOf(env),
    bwnPath: ctx.bwnPath,
    envNames: new Set(env.filter((e) => e.value.kind === "literal").map((e) => e.key)),
  });
  // Skills are relinked every start, so an agent can't plant one Brownie never sees.
  await syncLinks(
    drive,
    home,
    `${home}/config/skills`,
    ctx.skills.map((s) => ({ name: s.name, target: s.dir })),
  );
  for (const d of ["agents", "plugins", "rules"])
    await emptyFolder(drive, home, `${home}/config/${d}`);
  const account = ctx.credential.kind === "google" ? ctx.credential.accountKey : undefined;
  if (account !== undefined) await checkAgyAccountFile(drive, ctx.accountDrive, account);
  // The etag after the link's sync: a token it wrote back is the one the process starts on (`SignInLost.raise`).
  await removeLinkedFolder(drive, home, `${home}/antigravity-cli`);
  const { etag: accountEtag } = await syncAgyTokenLink(
    drive,
    ctx.accountDrive,
    home,
    account,
    ctx.log,
  );
  const mcpConfig = `${home}/config/mcp_config.json`;
  await removeLinkedFolder(drive, home, `${home}/config`);
  // A write to a link would go to what it links to.
  if ((await drive.stat(mcpConfig))?.kind === "link") await drive.unlink(mcpConfig);
  await drive.write(mcpConfig, Buffer.from("{}"));
  await ctx.writeGenerated(
    `${home}/antigravity-cli/settings.json`,
    agySettingsJson({
      deny: agyDenyRules(perms.deny, {
        home: ctx.home,
        ...(ctx.realHome ? { extraHomes: [ctx.realHome] } : {}),
        agyPaths: [...(o.bins ?? [])],
        bwnPath: ctx.bwnPath,
      }),
      apiKey: ctx.credential.kind === "api_key",
    }),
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
    mcpLeftOut: mcp.leftOut,
    sessionMcpServers: mcp.servers,
    ...(accountEtag !== undefined ? { accountEtag } : {}),
  };
}

/**
 * Spec §3.1: a repo's own hooks, MCP servers, agents, plugins or environment variables would run beside Brownie's, so
 * the start is refused. The server sees only the drive: a cwd outside the mounted drive (Docker's home) has nothing to
 * check here.
 */
async function refuseRepoCustomizations(ctx: WorkspaceContext): Promise<void> {
  const root = ctx.driveRoot.replace(/\/$/, "");
  if (ctx.cwd !== root && !ctx.cwd.startsWith(`${root}/`)) {
    ctx.log.info({ cwd: ctx.cwd }, "antigravity repo check skipped: workspace is not on the drive");
    return;
  }
  const cwd = ctx.cwd.slice(root.length) || "/";
  const found = await findAgyCustomization(cwd, {
    exists: async (p) => (await ctx.drive.stat(p)) !== undefined,
    isDir: async (p) => (await ctx.drive.stat(p))?.kind === "dir",
    isLink: async (p) => (await ctx.drive.stat(p))?.kind === "link",
  });
  if (found) throw new WorkspaceError(agyCustomizationMessage(found), "config");
}
