import { type DriveClient, isOutsideFolder } from "../../../drive/client.ts";
import { accountFile, accountFolder, guardOf } from "../../../drive/layout.ts";

const STORE_FAILED = "Could not store the ChatGPT sign-in.";
const ACCOUNT_ID = /^[A-Za-z0-9._-]{1,128}$/;
const SAVE_ATTEMPTS = 3;

/** What a missing or refused account file says: fixed, never the account id or its path. */
export const ACCOUNT_FILE_MISSING =
  "The ChatGPT sign-in for this credential is missing. Sign in again.";

/** The one account-id rule: it is a path segment, so nothing that could leave its folder gets through. */
export function isAccountId(id: string): boolean {
  return ACCOUNT_ID.test(id) && id !== "." && id !== "..";
}

/**
 * One `auth.json` per ChatGPT account on the drive, `/accounts/chatgpt/<account_id>/auth.json` (runners spec §10.3),
 * written with a token for the account's folder. Agents reach it through server links, so after the first write it is
 * only ever rewritten in place (a write through the API keeps the file and every link to it), never removed and
 * recreated. Who reads it is the account folder's ACL (`AclSync`).
 */
export class ChatgptAccounts {
  constructor(
    private readonly d: {
      drive: DriveClient;
      /** The drive as `AclSync` calls it, each call with its time limit: for the guard's list. */
      aclDrive: Pick<DriveClient, "within">;
      /** Told of a file the drive refused, by account key. */
      log?: { warn(o: object, msg: string): void };
    },
  ) {}

  private check(accountId: string): void {
    if (!isAccountId(accountId)) throw new Error("invalid account id");
  }

  /**
   * A sign-in's file: over an existing one, a `PUT` with its `If-Match` (in place, so the links stay); a first one only
   * where none exists. A sign-in is the newest file there is, so a write that lands in between (the server's refresh,
   * an agent's) is written over, a few times at most. Before every one, the folder's guard is closed, as `AclSync`
   * does before a list with agents on it: if that fails, nothing is saved.
   */
  async save(accountId: string, bytes: Buffer): Promise<void> {
    this.check(accountId);
    const file = accountFile(accountId);
    const drive = this.d.drive.within([accountFolder(accountId)]);
    try {
      await this.closeGuard(accountFolder(accountId));
      for (let attempt = 1; ; attempt++) {
        const cur = await drive.stat(file);
        try {
          await drive.write(
            file,
            bytes,
            cur ? { ifMatch: cur.etag } : { ifNoneMatch: "*" as const },
          );
          return;
        } catch (err) {
          if ((err as { code?: string }).code !== "stale" || attempt >= SAVE_ATTEMPTS) throw err;
        }
      }
    } catch (err) {
      if (isOutsideFolder(err))
        this.d.log?.warn({ err, account: accountId }, "chatgpt.account_refused");
      // The real error names the account's path; what leaves here never does.
      throw new Error(STORE_FAILED);
    }
  }

  private async closeGuard(folder: string): Promise<void> {
    const guard = guardOf(folder);
    // A list written on a link would go to what it links to.
    if ((await this.d.drive.stat(guard))?.kind === "link") throw new Error("the guard is a link");
    await this.d.aclDrive.within([folder]).setAcl(guard, []);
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
