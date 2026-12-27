import { type DriveClient, isOutsideFolder } from "../../../drive/client.ts";
import { agyAccountFolder, agyAccountTokenFile } from "../../../drive/layout.ts";

const STORE_FAILED = "Could not store the Google sign-in.";
/** `agyAccountKey`'s shape: 16 lowercase hex digits, so it can never leave its folder. */
const ACCOUNT_KEY = /^[0-9a-f]{16}$/;
const SAVE_ATTEMPTS = 3;

export function isAgyAccountKey(key: string): boolean {
  return ACCOUNT_KEY.test(key);
}

/**
 * One token file per Google account on the drive, `/accounts/antigravity/<key>/.gemini/<AGY_TOKEN_FILE>` (spec §8),
 * written with a token for the account's folder, opaque: its bytes are never parsed, logged or put in an error. Agents
 * reach it through server links, so after the first write it is only ever rewritten in place (`If-Match`), never removed
 * and recreated: `ChatgptAccounts` for agy.
 */
export class AgyAccounts {
  constructor(
    private readonly d: {
      drive: DriveClient;
      /** Told of a file the drive refused, by account key. */
      log?: { warn(o: object, msg: string): void };
    },
  ) {}

  private check(key: string): void {
    if (!isAgyAccountKey(key)) throw new Error("invalid account key");
  }

  /** Over an existing file, a `PUT` with its `If-Match`; a first one only where none exists. A sign-in is the newest. */
  async save(key: string, bytes: Buffer): Promise<void> {
    this.check(key);
    const file = agyAccountTokenFile(key);
    const drive = this.d.drive.within([agyAccountFolder(key)]);
    try {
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
      if (isOutsideFolder(err)) this.d.log?.warn({ err, account: key }, "google.account_refused");
      // The real error names the account's path; what leaves here never does.
      throw new Error(STORE_FAILED);
    }
  }

  async remove(key: string): Promise<void> {
    this.check(key);
    try {
      if (await this.d.drive.stat(agyAccountFolder(key)))
        await this.d.drive.removeFolder(agyAccountFolder(key));
    } catch {
      throw new Error(STORE_FAILED);
    }
  }
}
