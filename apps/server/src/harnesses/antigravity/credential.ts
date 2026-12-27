import { GOOGLE_SIGN_IN_LOST } from "@brownie/shared";
import { type DriveClient, DriveError } from "../../drive/client.ts";
import { removeEntry } from "../../drive/folders.ts";
import { AGY_TOKEN_ACCOUNT_FILE, AGY_TOKEN_FILE, agyAccountTokenFile } from "../../drive/layout.ts";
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

const NO_ACCOUNT_DRIVE = "A sign-in's start has no drive client for its account.";

/**
 * A start's check of the account's token file (spec §8), with the admin token: a missing one is a lost sign-in, and the
 * start fails as one (`AccountLostError`, kind `google`; the start names the credential, `agySignInAgain`). Its bytes
 * are never read, only its presence. Returns the file's etag: an agent refused later is weighed by it
 * (`SignInLost.raise`), so a sign-in made since is never marked lost. `accountDrive` has a token for the account's
 * folder: when it's refused there, or the drive doesn't answer, that error is the start's and the sign-in isn't lost.
 */
export async function checkAgyAccountFile(
  drive: DriveClient,
  accountDrive: DriveClient | undefined,
  accountKey: string,
): Promise<string> {
  const at = agyAccountTokenFile(accountKey);
  const file = await drive.stat(at);
  if (file?.kind === "file") return file.etag;
  if (!accountDrive) throw new Error(NO_ACCOUNT_DRIVE);
  // The file's folder, not the file: a token file that is itself a link is a lost sign-in.
  try {
    await accountDrive.read(at.slice(0, at.lastIndexOf("/")));
  } catch (err) {
    // The drive's answer for a folder it allows.
    if (!(err instanceof DriveError && err.code === "is_a_directory")) throw err;
  }
  throw new AccountLostError(GOOGLE_SIGN_IN_LOST, accountKey, undefined, "google");
}

/**
 * What `syncAgyTokenLink` did: `kept` the link, `linked` the first one, `restored` one agy's atomic rewrite had
 * replaced (logged `google.link_restored`), `none` for an agent with no Google sign-in.
 */
export type AgyTokenLink = "none" | "kept" | "linked" | "restored";

/**
 * Makes `<geminiDir>/<AGY_TOKEN_FILE>` match the agent's credential (spec §8, Review Focus 4): Codex's
 * `syncAccountLink` for agy. `drive` has a token for the agent's folder, and `accountDrive` one for the account's, which
 * writes the account's file. A Google sign-in gets a server link to its account's token file, which the agent reads and
 * can't write. agy saves a refresh by renaming a new file over the path, which leaves a plain file where the link was:
 * the refreshed token gets back to the account's file only here, at that agent's next start. When that file is newer
 * than the account's and was that same account's (the gemini dir's `AGY_TOKEN_ACCOUNT_FILE` names the account its link
 * was made for), its bytes are written into the account's file in place (`If-Match`, keeping every other agent's link)
 * before the link is put back; an account file that is newer (a Sign in again, another agent's refresh) is kept as it
 * is, and a plain file of another account (the agent moved to this one) or of an unknown one is dropped unread. Any
 * other credential leaves no token file at all. The bytes are copied opaque, never parsed or logged; the log names the
 * account key only. Returns the account file's etag as the start leaves it (after any write-back): a later refusal is
 * weighed by it.
 */
export async function syncAgyTokenLink(
  drive: DriveClient,
  accountDrive: DriveClient | undefined,
  geminiDir: string,
  accountKey: string | undefined,
  log: { info(o: object, msg: string): void },
): Promise<{ link: AgyTokenLink; etag?: string }> {
  const at = `${geminiDir}/${AGY_TOKEN_FILE}`;
  const recordAt = `${geminiDir}/${AGY_TOKEN_ACCOUNT_FILE}`;
  const cur = await drive.stat(at);
  const record = await drive.stat(recordAt);
  // Only a plain file is a record: anything else there (a link the agent made) is never read or written through.
  const recorded =
    record?.kind === "file" ? (await drive.read(recordAt))?.body.toString() : undefined;
  const writeRecord = async (key: string) => {
    if (record && record.kind !== "file") await removeEntry(drive, record);
    await drive.write(recordAt, Buffer.from(key));
  };
  if (accountKey === undefined) {
    if (cur) await removeEntry(drive, cur);
    if (record) await removeEntry(drive, record);
    return { link: "none" };
  }
  if (!accountDrive) throw new Error(NO_ACCOUNT_DRIVE);
  const target = agyAccountTokenFile(accountKey);
  if (cur?.kind === "link" && cur.linkTarget === target) {
    // A link made before the record existed: what agy writes through it is this account's.
    if (recorded !== accountKey) await writeRecord(accountKey);
    return { link: "kept", etag: await accountEtag(drive, target) };
  }
  const account = await drive.stat(target);
  if (account?.kind !== "file") throw new WorkspaceError(GOOGLE_SIGN_IN_LOST, "credentials");
  // A tie goes to the agent's file: it was renamed in after its process started on the account's.
  const same = recorded === accountKey;
  if (same && cur?.kind === "file" && Date.parse(cur.modifiedAt) >= Date.parse(account.modifiedAt))
    await keepNewer(drive, at, accountDrive, target, account.etag);
  if (cur) await removeEntry(drive, cur);
  // Recorded before the link, so a token file is never there under another account's record.
  if (!same) await writeRecord(accountKey);
  await drive.link(at, target);
  const etag = await accountEtag(drive, target);
  if (!cur) return { link: "linked", etag };
  log.info(
    same || cur.kind !== "file" ? { account: accountKey } : { account: accountKey, dropped: true },
    "google.link_restored",
  );
  return { link: "restored", etag };
}

/** The account file's etag as the start leaves it; gone meanwhile is a lost sign-in. */
async function accountEtag(drive: DriveClient, target: string): Promise<string> {
  const file = await drive.stat(target);
  if (file?.kind !== "file") throw new WorkspaceError(GOOGLE_SIGN_IN_LOST, "credentials");
  return file.etag;
}

/** The agent's newer token into the account's file, unless the account's file moved on since `etag` (it is newer). */
async function keepNewer(
  drive: DriveClient,
  from: string,
  accountDrive: DriveClient,
  to: string,
  etag: string,
): Promise<void> {
  const newer = await drive.read(from);
  if (!newer) return;
  try {
    await accountDrive.write(to, newer.body, { ifMatch: etag });
  } catch (err) {
    if ((err as { code?: string }).code !== "stale") throw err;
  }
}
