/**
 * Where things live on the drive (runners spec §7.3). Every path is keyed on stable refs, ids and names Brownie owns,
 * never on a handle or a display name.
 */

/** An agent's own folder: its notes, the files it shares, its skills, uploads and config folders. */
export function agentFolder(ref: string): string {
  return `/agents/${ref}`;
}

/** The agent's folder that `path` is below: `/agents/<ref>`. Any other path throws. */
export function agentFolderOf(path: string): string {
  const ref = /^\/agents\/([^/]+)\/./.exec(path)?.[1];
  if (!ref || ref === "." || ref === "..") throw new Error(`${path} isn't in an agent's folder.`);
  return agentFolder(ref);
}

/** `CLAUDE_CONFIG_DIR` of the agent's main session, or of one of its sessions. */
export function claudeConfigFolder(ref: string, sessionRef?: string): string {
  return `${agentFolder(ref)}/.claude-config${sessionRef ? `-${sessionRef}` : ""}`;
}

/** `CODEX_HOME` of the agent's main session, or of one of its sessions. */
export function codexHomeFolder(ref: string, sessionRef?: string): string {
  return `${agentFolder(ref)}/.codex-home${sessionRef ? `-${sessionRef}` : ""}`;
}

/** The agy home (`--gemini-dir`) of the agent's main session, or of one of its sessions. */
export function agyHomeFolder(ref: string, sessionRef?: string): string {
  return `${agentFolder(ref)}/.agy-home${sessionRef ? `-${sessionRef}` : ""}`;
}

/** One process's Claude config folder in its owner's folder: the owner's is `.claude-config`, a session's `.claude-config-<ref>`. */
export const claudeConfigDirOf = (folder: string, ref: string, owner: boolean): string =>
  `${folder}/${owner ? ".claude-config" : `.claude-config-${ref}`}`;

/** One process's `CODEX_HOME` in its owner's folder: the owner's is `.codex-home`, a session's `.codex-home-<ref>`. */
export const codexHomeOf = (folder: string, ref: string, owner: boolean): string =>
  `${folder}/${owner ? ".codex-home" : `.codex-home-${ref}`}`;

/** One process's agy home in its owner's folder: the owner's is `.agy-home`, a session's `.agy-home-<ref>`. */
export const agyHomeOf = (folder: string, ref: string, owner: boolean): string =>
  `${folder}/${owner ? ".agy-home" : `.agy-home-${ref}`}`;

/**
 * The files Brownie writes in a config folder (spec §7.6), relative to the agent's folder: each is read-only for the
 * agent and its managers (`AclSync.generatedAcl`), and the file browser shows it but never saves it.
 */
const GENERATED =
  /^(\.claude-config(-[^/]+)?\/(CLAUDE\.md|settings\.json|mcp\.json)|\.codex-home(-[^/]+)?\/(config\.toml|AGENTS\.md|rules\/.+)|\.agy-home(-[^/]+)?\/(AGENTS\.md|antigravity-cli\/settings\.json|config\/hooks\.json))$/;

/** `rel` (a path relative to an agent's folder) is a file Brownie generates. */
export const isGeneratedFile = (rel: string): boolean => GENERATED.test(rel);

/** The folders in a config folder that hold generated files, as `GENERATED` names them. */
const HOLDS_GENERATED =
  /^(\.codex-home(-[^/]+)?\/rules(\/.+)?|\.agy-home(-[^/]+)?\/(antigravity-cli|config))$/;

/** `rel` (as for `isGeneratedFile`) is a folder in a config folder that can hold a file Brownie generates. */
export const holdsGeneratedFiles = (rel: string): boolean => HOLDS_GENERATED.test(rel);

/** Everyone's folder and one folder per project (projects spec §2.2). No agent reads or writes in `/shared` itself. */
export const SHARED = "/shared";
/** Every live agent reads and writes here, and it keeps history. */
export const EVERYONE = `${SHARED}/everyone`;
/** `folder` is the project's own, never the word `everyone` (`projectFolderOf`). */
export const projectFolder = (folder: string): string => `${SHARED}/${folder}`;

const GUARD = ".brownie";
/**
 * The closed folder in every shared folder (projects spec §2.3) and every ChatGPT account's folder: with it, the drive
 * lets no agent move, rename or delete that folder as a whole. Its list is always empty.
 */
export const guardOf = (folder: string): string => `${folder}/${GUARD}`;
/** `p` is a shared folder's guard, or below it: the file pages never show it. */
export const isGuardPath = (p: string): boolean => {
  const [, root, folder, name] = p.split("/");
  return `/${root}` === SHARED && !!folder && name === GUARD;
};

export const LIBRARY = "/library";
export const KITS = "/kits";
export const PROFILES = "/profiles";
export const AVATARS = "/avatars";
export const ACCOUNTS = "/accounts";

/** Holds every agent's own folder (`agentFolder`). */
export const AGENTS = "/agents";

/**
 * The folders whose own list is empty: only the server creates or changes what is directly in them, and narrower
 * carriers below grant per item.
 */
export const ADMIN_ONLY_ROOTS = [
  "/",
  AGENTS,
  LIBRARY,
  KITS,
  PROFILES,
  AVATARS,
  ACCOUNTS,
  SHARED,
] as const;

export function libraryFolder(sourceId: string, skill: string): string {
  return `${LIBRARY}/${sourceId}/${skill}`;
}

export function kitFolder(kit: string): string {
  return `${KITS}/${kit}`;
}

export function kitSkillFolder(kit: string, skill: string): string {
  return `${KITS}/${kit}/skills/${skill}`;
}

export function profileFolder(name: string): string {
  return `${PROFILES}/${name}`;
}

export function avatarFile(ref: string): string {
  return `${AVATARS}/${ref}.svg`;
}

/** One ChatGPT account's folder: its ACL names the agents on the account (spec §7.3). */
export function accountFolder(accountKey: string): string {
  return `${ACCOUNTS}/chatgpt/${accountKey}`;
}

/** The live ChatGPT sign-in of one account. */
export function accountFile(accountKey: string): string {
  return `${accountFolder(accountKey)}/auth.json`;
}

/** One Antigravity Google account's folder: its ACL names the agents on the account. */
export function agyAccountFolder(accountKey: string): string {
  return `${ACCOUNTS}/antigravity/${accountKey}`;
}

/**
 * agy's sign-in token file, relative to its gemini dir. Live check (agy 1.6.4, PR 3 smoke): `agy login --status` does
 * not rewrite it (mtime, size and inode unchanged), so a status check is safe to run against a linked token.
 */
export const AGY_TOKEN_FILE = "antigravity-cli/antigravity-oauth-token-unified";

/**
 * The account key the gemini dir's token link was last made for, relative to the gemini dir (server-written, the key
 * only, never token bytes): a plain file found where the link was is written back into an account's file only when it
 * was that account's.
 */
export const AGY_TOKEN_ACCOUNT_FILE = ".brownie-token-account";

/** The live Google sign-in of one Antigravity account. */
export function agyAccountTokenFile(accountKey: string): string {
  return `${agyAccountFolder(accountKey)}/.gemini/${AGY_TOKEN_FILE}`;
}
