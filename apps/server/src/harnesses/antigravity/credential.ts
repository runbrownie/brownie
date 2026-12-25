import { GOOGLE_SIGN_IN_LOST } from "@brownie/shared";
import type { DriveClient } from "../../drive/client.ts";
import { removeEntry } from "../../drive/folders.ts";
import { AGY_TOKEN_FILE, agyAccountTokenFile } from "../../drive/layout.ts";
import { AccountLostError, WorkspaceError } from "../../workspace/errors.ts";
import type { CredentialDelivery, ResolvedCredential } from "../types.ts";

/** Every Google and Gemini variable agy reads: none from the yaml `env:` may override the credential (spec §8). */
const GOOGLE_ENV = [/^GOOGLE_/, /^GEMINI_/];

/**
 * Spec §8: a Gemini API key reaches agy as `GEMINI_API_KEY` in its env, and nowhere else (the generated `settings.json`
 * sets `modelProvider`, the driver calls `authenticate`). A Google sign-in is its token link (PR 5), so nothing goes in
 * env. Either way every `GOOGLE_*` and `GEMINI_*` name of the yaml env is hidden. Never logs or returns the key
 * anywhere but this env.
 */
const KIND_NOUN: Record<string, string> = {
  api_key: "Gemini API keys",
  google: "Google accounts",
  oauth_token: "Claude tokens",
  chatgpt: "ChatGPT accounts",
};

/** The refusal for a kind Antigravity doesn't take, with the kind in words (CPO copy), never the raw name. */
export const noAgyCredentialsMessage = (kind: string): string =>
  `Antigravity has no ${KIND_NOUN[kind] ?? "credentials of that kind"}.`;

export function deliverAgyCredential(c: ResolvedCredential): CredentialDelivery {
  if (c.kind === "google") return { env: {}, unset: GOOGLE_ENV };
  if (c.kind !== "api_key" || c.value === undefined)
    throw new Error(noAgyCredentialsMessage(c.kind));
  return { env: { GEMINI_API_KEY: c.value }, unset: GOOGLE_ENV };
}

/** Spec §6, §8: a lost Google sign-in, as a start or a refusal shows it (CPO copy). */
export const agySignInAgain = (name: string): string =>
  `Antigravity credential ${name} needs you to sign in again.`;

/**
 * A start's check of the account's token file (spec §8), with the admin token: a missing one is a lost sign-in, and the
 * start fails as one (`AccountLostError`, kind `google`; the start names the credential, `agySignInAgain`). Its bytes
 * are never read, only its presence. Returns the file's etag: an agent refused later is weighed by it
 * (`SignInLost.raise`), so a sign-in made since is never marked lost.
 */
export async function checkAgyAccountFile(drive: DriveClient, accountKey: string): Promise<string> {
  const file = await drive.stat(agyAccountTokenFile(accountKey));
  if (file?.kind !== "file")
    throw new AccountLostError(GOOGLE_SIGN_IN_LOST, accountKey, undefined, "google");
  return file.etag;
}

/**
 * What `syncAgyTokenLink` did: `kept` the link, `linked` the first one, `restored` one agy's atomic rewrite had
 * replaced (logged `google.link_restored`), `none` for an agent with no Google sign-in.
 */
export type AgyTokenLink = "none" | "kept" | "linked" | "restored";

/**
 * Makes `<geminiDir>/<AGY_TOKEN_FILE>` match the agent's credential (spec §8, Review Focus 4), with the admin token:
 * Codex's `syncAccountLink` for agy. A Google sign-in gets a read-write server link to its account's token file, so
 * agy's refreshes reach every agent on the account. agy saves a refresh by renaming a new file over the path, which
 * leaves a plain file where the link was. When that file is newer than the account's, its bytes are written into the
 * account's file in place (`If-Match`, keeping every other agent's link) before the link is put back; an account file
 * that is newer (a Sign in again, another agent's refresh) is kept as it is. Any other credential leaves no
 * token file at all. The bytes are copied opaque, never parsed or logged; the log names the account key only.
 */
export async function syncAgyTokenLink(
  drive: DriveClient,
  geminiDir: string,
  accountKey: string | undefined,
  log: { info(o: object, msg: string): void },
): Promise<AgyTokenLink> {
  const at = `${geminiDir}/${AGY_TOKEN_FILE}`;
  const cur = await drive.stat(at);
  if (accountKey === undefined) {
    if (cur) await removeEntry(drive, cur);
    return "none";
  }
  const target = agyAccountTokenFile(accountKey);
  if (cur?.kind === "link" && cur.linkTarget === target) return "kept";
  const account = await drive.stat(target);
  if (account?.kind !== "file") throw new WorkspaceError(GOOGLE_SIGN_IN_LOST, "credentials");
  // A tie goes to the agent's file: it was renamed in after its process started on the account's.
  if (cur?.kind === "file" && Date.parse(cur.modifiedAt) >= Date.parse(account.modifiedAt))
    await keepNewer(drive, at, target, account.etag);
  if (cur) await removeEntry(drive, cur);
  await drive.link(at, target);
  if (!cur) return "linked";
  log.info({ account: accountKey }, "google.link_restored");
  return "restored";
}

/** The agent's newer token into the account's file, unless the account's file moved on since `etag` (it is newer). */
async function keepNewer(
  drive: DriveClient,
  from: string,
  to: string,
  etag: string,
): Promise<void> {
  const newer = await drive.read(from);
  if (!newer) return;
  try {
    await drive.write(to, newer.body, { ifMatch: etag });
  } catch (err) {
    if ((err as { code?: string }).code !== "stale") throw err;
  }
}
