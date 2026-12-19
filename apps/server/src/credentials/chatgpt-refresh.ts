import { type Db, schema } from "@brownie/db";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import type { AccountCarrier } from "../drive/account-carriers.ts";
import type { DriveClient } from "../drive/client.ts";
import { accountFile, codexHomeFolder } from "../drive/layout.ts";
import { AUTH_FILE, syncAccountLink } from "../harnesses/codex/credential.ts";
import {
  accessTokenExpiry,
  parseAuth,
  type RefreshRunner,
} from "../harnesses/codex/sign-in/refresh-run.ts";
import type { KeyedMutex } from "../workspace/lock.ts";

/** How often the sweep looks at every account (runners spec §10.3), plus once at boot. */
export const CHATGPT_REFRESH_INTERVAL_MS = 10 * 60_000;
/** Due when the access token expires within this. Codex's own trigger is 5 minutes. */
const EXPIRY_MARGIN_MS = 60 * 60_000;
/** Due when the last refresh is older than this. Codex's own trigger is 8 days. */
const MAX_AGE_MS = 7 * 24 * 60 * 60_000;

/**
 * The mark of a sign-in Codex can no longer refresh (`credentials.rejected_at` with this `last_error`), set here and by
 * `SignInLost`, which shows it to people (the Inbox item); a fresh sign-in clears it.
 */
export const CHATGPT_SIGN_IN_LOST = "The ChatGPT sign-in expired. Sign in again.";

type Log = {
  info(o: object, msg: string): void;
  warn(o: object, msg: string): void;
  error(o: object, msg: string): void;
};

/** Whether an account file is due: its access token expires within the hour, or its last refresh is a week old. */
export function refreshDue(auth: Buffer, now: Date): boolean {
  const t = parseAuth(auth);
  if (!t) return false;
  const exp = accessTokenExpiry(t.accessToken);
  if (exp && exp.getTime() - now.getTime() < EXPIRY_MARGIN_MS) return true;
  return !t.lastRefresh || now.getTime() - t.lastRefresh.getTime() > MAX_AGE_MS;
}

/** What one account's refresh came to; nothing of it is shown to people unless the sign-in is lost. */
export type RefreshOutcome = "fresh" | "written" | "raced" | "unchanged" | "lost" | "failed";

/**
 * The server's refresh of every ChatGPT sign-in (runners spec §10.3, CPO clarification 28, check 4). Codex saves a
 * refresh by renaming a new file over the account file, and the drive then deletes every agent's link to it. So the
 * server refreshes each account well before Codex would, on a private copy, and writes the result into the account
 * file in place (`If-Match`), which keeps the links; agents adopt the new tokens from the file. The same sweep
 * re-creates any link an agent's own refresh deleted. Visible to no one unless the sign-in is lost.
 */
export class ChatgptRefresh {
  private timer: ReturnType<typeof setInterval> | undefined;
  private running: Promise<void> | undefined;
  private stopped = false;

  constructor(
    private readonly d: {
      db: Db;
      /** The drive with the admin token. */
      drive: DriveClient;
      /** Who is on each account (`accountCarriers`). */
      carriers: () => Promise<AccountCarrier[]>;
      /** How Codex runs now: a throwaway container when This machine (Docker) is ready, else the host binary. */
      runner: () => RefreshRunner;
      /** The workspace lock a start takes: a link is never re-created under a start's prepare. */
      lock: Pick<KeyedMutex, "run">;
      now: () => Date;
      log: Log;
      interval?: number;
      /** A sign-in this refresh marked lost, once the mark has committed: `SignInLost.raise` tells people. */
      onLost?: (accountKey: string) => Promise<void>;
    },
  ) {}

  start(): void {
    if (this.stopped || this.timer) return;
    this.timer = setInterval(() => void this.run(), this.d.interval ?? CHATGPT_REFRESH_INTERVAL_MS);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async idle(): Promise<void> {
    await this.running;
  }

  /** One sweep; a sweep asked for while one runs joins it. Never rejects. */
  run(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (!this.running)
      this.running = this.sweep()
        .catch((err: unknown) => this.d.log.error({ err }, "the ChatGPT refresh sweep failed"))
        .finally(() => {
          this.running = undefined;
        });
    return this.running;
  }

  private async sweep(): Promise<void> {
    for (const c of await this.d.carriers()) {
      if (this.stopped) return;
      try {
        if (!(await this.isLost(c.accountKey))) await this.refresh(c.accountKey);
        await this.restoreLinks(c);
      } catch (err) {
        this.d.log.error({ err, account: c.accountKey }, "refreshing a ChatGPT sign-in failed");
      }
    }
  }

  private async isLost(accountKey: string): Promise<boolean> {
    const [row] = await this.d.db
      .select({
        rejectedAt: schema.credentials.rejectedAt,
        lastError: schema.credentials.lastError,
      })
      .from(schema.credentials)
      .where(byAccount(accountKey));
    return Boolean(row?.rejectedAt) && row?.lastError === CHATGPT_SIGN_IN_LOST;
  }

  /**
   * One account, under `pg_advisory_xact_lock(hashtext('chatgpt:'||account))` so no two servers or sweeps refresh it
   * at once: the file is read again under the lock (another one may have just refreshed it), and run through Codex
   * only when still due. A refreshed copy is written back with `If-Match`: a 412 means someone wrote a newer file
   * meanwhile, which is kept, with no retry. Likewise a sign-in Codex reports lost is marked only when the file is
   * still the one it ran on: a fresh sign-in written meanwhile stays good. An account file that is missing, won't parse
   * or has no refresh token is lost the same way. `force`: run Codex even when the file isn't due (an agent's Codex
   * said it couldn't refresh this file, `SignInLost.confirm`).
   */
  async refresh(accountKey: string, o: { force?: boolean } = {}): Promise<RefreshOutcome> {
    const outcome = await this.refreshLocked(accountKey, o.force === true);
    if (outcome === "lost")
      await this.d
        .onLost?.(accountKey)
        .catch((err: unknown) =>
          this.d.log.error({ err, account: accountKey }, "telling people of a lost sign-in failed"),
        );
    return outcome;
  }

  private async refreshLocked(accountKey: string, force: boolean): Promise<RefreshOutcome> {
    const { drive, log } = this.d;
    return this.d.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`chatgpt:${accountKey}`}))`);
      const file = accountFile(accountKey);
      const cur = await drive.read(file);
      // A fresh sign-in written meanwhile (a new file, and the mark cleared) is never marked lost.
      const markLost = async (msg: string, reason?: string): Promise<RefreshOutcome> => {
        if ((await drive.stat(file))?.etag !== cur?.etag) {
          log.info({ account: accountKey }, "chatgpt.refresh_raced");
          return "raced";
        }
        await tx
          .update(schema.credentials)
          .set({ rejectedAt: this.d.now(), lastError: CHATGPT_SIGN_IN_LOST })
          .where(byAccount(accountKey));
        log.warn({ account: accountKey, ...(reason ? { reason } : {}) }, msg);
        return "lost";
      };
      if (!cur) return markLost("chatgpt.account_file_unusable", "missing");
      const before = parseAuth(cur.body);
      if (!before) return markLost("chatgpt.account_file_unusable", "unreadable");
      if (!force && !refreshDue(cur.body, this.d.now())) return "fresh";
      const r = await this.d.runner()(cur.body);
      if (r.kind === "lost") return markLost("chatgpt.refresh_failed");
      if (r.kind === "failed") {
        log.warn({ account: accountKey, reason: r.reason }, "chatgpt.refresh_retry");
        return "failed";
      }
      const after = parseAuth(r.auth);
      if (!after || after.accountId !== accountKey) {
        log.warn({ account: accountKey, reason: "other_account" }, "chatgpt.refresh_retry");
        return "failed";
      }
      if (after.refreshToken === before.refreshToken && after.accessToken === before.accessToken) {
        log.warn({ account: accountKey, reason: "not_refreshed" }, "chatgpt.refresh_retry");
        return "unchanged";
      }
      try {
        await drive.write(file, r.auth, { ifMatch: cur.etag });
      } catch (err) {
        if ((err as { code?: string }).code !== "stale") throw err;
        log.info({ account: accountKey }, "chatgpt.refresh_raced");
        return "raced";
      }
      log.info({ account: accountKey }, "chatgpt.refreshed");
      return "written";
    });
  }

  /**
   * Another Codex call on a private copy of the account file (the model list, runners spec §12.3), under the same lock
   * as `refresh`, so the two never spend one refresh token side by side. When Codex refreshed the copy on the way, it is
   * written back in place with `If-Match`, as a refresh's is: a 412 means someone wrote a newer file meanwhile, which
   * is kept, with no retry. Undefined when the account has no file.
   */
  async runOnCopy<T>(
    accountKey: string,
    run: (auth: Buffer) => Promise<{ value: T; copy?: Buffer | undefined }>,
  ): Promise<T | undefined> {
    const { drive, log } = this.d;
    return this.d.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`chatgpt:${accountKey}`}))`);
      const file = accountFile(accountKey);
      const cur = await drive.read(file);
      if (!cur) return undefined;
      const r = await run(cur.body);
      const before = parseAuth(cur.body);
      const after = r.copy ? parseAuth(r.copy) : undefined;
      if (
        !r.copy ||
        !after ||
        after.accountId !== accountKey ||
        (before &&
          after.refreshToken === before.refreshToken &&
          after.accessToken === before.accessToken)
      )
        return r.value;
      try {
        await drive.write(file, r.copy, { ifMatch: cur.etag });
        log.info({ account: accountKey }, "chatgpt.written_back");
      } catch (err) {
        if ((err as { code?: string }).code !== "stale") throw err;
        log.info({ account: accountKey }, "chatgpt.refresh_raced");
      }
      return r.value;
    });
  }

  /**
   * Re-creates the `auth.json` link in every Codex home of the account's agents that a start already prepared (it has
   * its `config.toml`), each under its workspace's lock. A link missing there means an agent refreshed on its own.
   */
  private async restoreLinks(c: AccountCarrier): Promise<void> {
    const { drive, db, log } = this.d;
    if ((await drive.stat(accountFile(c.accountKey)))?.kind !== "file") return;
    const target = accountFile(c.accountKey);
    for (const agent of c.agents) {
      const sessions = await db
        .select({ ref: schema.principals.ref })
        .from(schema.agents)
        .innerJoin(schema.principals, eq(schema.principals.id, schema.agents.id))
        .where(
          and(
            eq(schema.agents.reportsTo, agent.id),
            eq(schema.agents.kind, "session"),
            isNull(schema.agents.deletedAt),
          ),
        )
        .orderBy(asc(schema.principals.ref));
      for (const session of [undefined, ...sessions.map((s) => s.ref)]) {
        const home = codexHomeFolder(agent.ref, session);
        await this.d.lock.run(agent.ref, async () => {
          if (!(await drive.stat(`${home}/config.toml`))) return;
          const link = await drive.stat(`${home}/${AUTH_FILE}`);
          if (link?.kind === "link" && link.linkTarget === target) return;
          await syncAccountLink(drive, home, c.accountKey, { started: true });
          log.info({ agent: agent.handle, account: c.accountKey }, "chatgpt.link_restored");
        });
      }
    }
  }
}

const byAccount = (accountKey: string) =>
  and(eq(schema.credentials.kind, "chatgpt"), eq(schema.credentials.accountKey, accountKey));
