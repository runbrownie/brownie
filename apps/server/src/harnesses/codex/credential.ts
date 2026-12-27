import type { DriveClient } from "../../drive/client.ts";
import { removeEntry } from "../../drive/folders.ts";
import { accountFile } from "../../drive/layout.ts";
import { AccountLostError, WorkspaceError } from "../../workspace/errors.ts";
import type { CredentialDelivery } from "../types.ts";
import { ACCOUNT_FILE_MISSING } from "./sign-in/accounts.ts";
import { parseAuth } from "./sign-in/refresh-run.ts";

/** Where Codex reads its sign-in in its `CODEX_HOME`. */
export const AUTH_FILE = "auth.json";

/**
 * Runners spec §10.2: an API key reaches Codex as `OPENAI_API_KEY` in its env, and nowhere else. app-server ignores
 * that variable on its own, so the generated `config.toml` names it through the `openai-env` provider (`config-toml.ts`).
 * Never logs or returns the key anywhere but this env.
 */
export function deliverCodexKey(key: string): CredentialDelivery {
  return { env: { OPENAI_API_KEY: key } };
}

/**
 * Runners spec §10.3: a ChatGPT sign-in is its account's file on the drive, reached through the `auth.json` link the
 * start keeps (`syncAccountLink`). Nothing goes in env, and `OPENAI_API_KEY` is hidden from Codex.
 */
export function deliverCodexAccount(): CredentialDelivery {
  return { env: {}, unset: ["OPENAI_API_KEY"] };
}

/**
 * A start's check of the account file (runners spec §10.3), read with a token for the account's folder: one that is
 * missing, won't parse or has no `tokens.refresh_token` is a lost sign-in, and the start fails with the fixed, id-free
 * message (`AccountLostError`). Returns the file's etag, which the process is weighed by when it later reports a failed
 * refresh.
 */
export async function checkAccountFile(
  accountDrive: DriveClient | undefined,
  accountKey: string,
): Promise<string> {
  if (!accountDrive) throw new Error("A sign-in's start has no drive client for its account.");
  const file = await accountDrive.read(accountFile(accountKey));
  if (!file || !parseAuth(file.body))
    throw new AccountLostError(ACCOUNT_FILE_MISSING, accountKey, file?.etag);
  return file.etag;
}

/**
 * What `syncAccountLink` did: `kept` an existing link, `linked` the first one in a folder no start used, `restored`
 * one an earlier start had made (an agent's own refresh renamed a file over the account file, which deletes every link
 * to it, check 4), `none` for an agent with no ChatGPT sign-in.
 */
export type AccountLink = "none" | "kept" | "linked" | "restored";

/**
 * Makes `<codexHome>/auth.json` match the agent's credential (runners spec §10.3), with a token for the agent's
 * folder. A ChatGPT sign-in gets a server link to `/accounts/chatgpt/<account>/auth.json`, replacing whatever else is
 * there (a file Codex or the agent wrote, a link elsewhere). Any other credential leaves no `auth.json` at all, so an
 * agent that moved off a sign-in keeps no way to it. `started`: an earlier start already ran in this folder. A missing
 * account file fails with the fixed, id-free message.
 */
export async function syncAccountLink(
  drive: DriveClient,
  codexHome: string,
  accountKey: string | undefined,
  o: { started: boolean },
): Promise<AccountLink> {
  const at = `${codexHome}/${AUTH_FILE}`;
  const cur = await drive.stat(at);
  if (accountKey === undefined) {
    if (cur) await removeEntry(drive, cur);
    return "none";
  }
  const target = accountFile(accountKey);
  if (cur?.kind === "link" && cur.linkTarget === target) return "kept";
  if ((await drive.stat(target))?.kind !== "file")
    throw new WorkspaceError(ACCOUNT_FILE_MISSING, "credentials");
  if (cur) await removeEntry(drive, cur);
  await drive.link(at, target);
  return cur || o.started ? "restored" : "linked";
}
