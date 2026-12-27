import path from "node:path";
import { codexPermissions } from "@brownie/shared";
import {
  emptyFolder,
  onRunner,
  removeEntry,
  removeLinkedFolder,
  syncLinks,
} from "../../drive/folders.ts";
import { mirrorCodexPrefixes } from "../../workspace/bwn-rules.ts";
import { WorkspaceError } from "../../workspace/errors.ts";
import type { PreparedWorkspace, WorkspaceContext } from "../types.ts";
import { renderConfigToml } from "./config-toml.ts";
import { checkAccountFile, syncAccountLink } from "./credential.ts";
import { secretNamesOf, toCodexMcp } from "./mcp.ts";
import { renderRules } from "./rules.ts";

/** Codex's own bundled skills in `CODEX_HOME/skills`, kept by the scrub. */
const CODEX_SYSTEM_SKILLS = ".system";
const RULES = "brownie.rules";
/**
 * Always forbidden, whatever the settings say: a logout by one agent signs out every agent on the account. By name, and
 * by each absolute path the Codex binary is configured at (`bins`, the image's `/usr/local/bin/codex` by default).
 */
const alwaysForbidden = (bins: readonly string[]) => [
  ["codex", "logout"],
  ...[...new Set(bins.filter((b) => path.isAbsolute(b)))].map((b) => [b, "logout"]),
];

/** `<CODEX_HOME>/AGENTS.md`: Codex's global instruction file, the analogue of Claude's `CLAUDE.md` in its config dir. */
export const codexContextFile = (processDir: string) => path.join(processDir, "AGENTS.md");

/**
 * Codex's part of a start (runners spec §7.6), in its `CODEX_HOME` on the drive: a generated `config.toml` (the cwd
 * marked untrusted, so a project's `.codex/` never loads) and `rules/brownie.rules`, both read-only for the agent, and
 * its skills as server links in `skills/` (Codex's own `.system` kept). An agent can't plant a rule or a hook beside
 * Brownie's: `rules/` holds only Brownie's file and `hooks.json` goes. The instruction file (`AGENTS.md`) is written
 * by `DrivePrepare`. `auth.json` is the credential's (spec §10.3): a ChatGPT agent's is a server link to its account's
 * file, re-created when a refresh Codex made on its own deleted it (logged as `chatgpt.link_restored`), and any other
 * agent has none. An account file that is missing or isn't a usable sign-in fails the start as a lost sign-in.
 */
export async function prepareCodexWorkspace(
  ctx: WorkspaceContext,
  o: { bins?: readonly string[] } = {},
): Promise<PreparedWorkspace> {
  const { drive, configFolder } = ctx;
  const home = onRunner(ctx.driveRoot, configFolder);
  const { doc, capabilities } = ctx.effective;
  // Translated before anything is written: a refused server leaves no config.toml. Spec §5.5: one referencing a
  // granted secret (the effective env's secret entries) runs under `bwn run`, or is left out and posted by the start.
  const mcp = toCodexMcp(
    capabilities.mcpServers,
    { url: ctx.mcpUrl },
    { bwnPath: ctx.bwnPath, secretNames: secretNamesOf(capabilities.env) },
  );
  if (!mcp.ok) throw new WorkspaceError(mcp.issues.map((i) => i.message).join(" "), "config");
  const perms = codexPermissions.read(doc);
  // Skills are relinked every start, so an agent can't plant one Brownie never sees.
  await syncLinks(
    drive,
    configFolder,
    `${configFolder}/skills`,
    ctx.skills.map((s) => ({ name: s.name, target: s.dir })),
    [CODEX_SYSTEM_SKILLS],
  );
  await emptyFolder(drive, configFolder, `${configFolder}/rules`, [RULES]);
  await removeLinkedFolder(drive, configFolder, configFolder);
  const hooks = await drive.stat(`${configFolder}/hooks.json`);
  if (hooks) await removeEntry(drive, hooks);
  // An earlier start wrote config.toml here: a link missing now was deleted by an agent's own refresh (check 4).
  const started = (await drive.stat(`${configFolder}/config.toml`)) !== undefined;
  const account = ctx.credential.kind === "chatgpt" ? ctx.credential.accountKey : undefined;
  const accountEtag =
    account === undefined ? undefined : await checkAccountFile(ctx.accountDrive, account);
  await removeLinkedFolder(drive, configFolder, configFolder);
  const link = await syncAccountLink(drive, configFolder, account, { started });
  if (link === "restored") ctx.log.info({ agent: ctx.handle, account }, "chatgpt.link_restored");
  await ctx.writeGenerated(
    `${configFolder}/config.toml`,
    renderConfigToml({
      webSearch: perms.webSearch,
      mcp: mcp.tables,
      cwd: ctx.cwd,
      apiKey: ctx.credential.kind === "api_key",
    }),
  );
  // Spec §5.5a: a forbidden prefix also holds under `bwn run`; the twins exist only in the generated rules.
  await ctx.writeGenerated(
    `${configFolder}/rules/${RULES}`,
    renderRules(
      mirrorCodexPrefixes([...perms.forbidden, ...alwaysForbidden(o.bins ?? [])], ctx.bwnPath),
    ),
  );
  return {
    env: { CODEX_HOME: home },
    skillsDir: `${home}/skills`,
    configDir: home,
    mcpLeftOut: mcp.leftOut,
    ...(accountEtag !== undefined ? { accountEtag } : {}),
  };
}
