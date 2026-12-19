import type { DriveClient } from "../../../drive/client.ts";
import { accountFile, accountFolder } from "../../../drive/layout.ts";

const STORE_FAILED = "Could not store the ChatGPT sign-in.";
const ACCOUNT_ID = /^[A-Za-z0-9._-]{1,128}$/;

/** What a missing or refused account file says: fixed, never the account id or its path. */
export const ACCOUNT_FILE_MISSING =
  "The ChatGPT sign-in for this credential is missing. Sign in again.";

/** The one account-id rule: it is a path segment, so nothing that could leave its folder gets through. */
export function isAccountId(id: string): boolean {
  return ACCOUNT_ID.test(id) && id !== "." && id !== "..";
}

/**
 * One `auth.json` per ChatGPT account on the drive, `/accounts/chatgpt/<account_id>/auth.json` (runners spec §10.3),
 * written with the admin token. Agents reach it through server links, so after the first write it is only ever
 * rewritten in place (a write through the API keeps the file and every link to it), never removed and recreated. Who
 * reads it is the account folder's ACL (`AclSync`).
 */
export class ChatgptAccounts {
  constructor(private readonly d: { drive: DriveClient }) {}

  private check(accountId: string): void {
    if (!isAccountId(accountId)) throw new Error("invalid account id");
  }

  async save(accountId: string, bytes: Buffer): Promise<void> {
    this.check(accountId);
    try {
      await this.d.drive.write(accountFile(accountId), bytes);
    } catch {
      // The real error names the account's path; what leaves here never does.
      throw new Error(STORE_FAILED);
    }
  }

  async remove(accountId: string): Promise<void> {
    this.check(accountId);
    try {
      // Quiet when it is gone already.
      if (await this.d.drive.stat(accountFolder(accountId)))
        await this.d.drive.removeFolder(accountFolder(accountId));
    } catch {
      throw new Error(STORE_FAILED);
    }
  }
}
