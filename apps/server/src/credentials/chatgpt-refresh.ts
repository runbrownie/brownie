import { type Db, schema } from "@brownie/db";
import { CHATGPT_SIGN_IN_LOST, GOOGLE_SIGN_IN_LOST, type SignInKind } from "@brownie/shared";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import type { Exec } from "../agents/event-store.ts";
import type { AccountCarrier } from "../drive/account-carriers.ts";
import { type DriveClient, isOutsideFolder } from "../drive/client.ts";
import { accountFile, accountFolder, agentFolder, codexHomeFolder } from "../drive/layout.ts";
import { AUTH_FILE, syncAccountLink } from "../harnesses/codex/credential.ts";
import {
  type AuthTokens,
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

/**
 * What one account's refresh came to; nothing of it is shown to people unless the sign-in is lost. `stale`: the file
 * is no longer the one the asker started with (`startEtag`), so Codex didn't run. `refused`: the drive refused the
 * account's file, which says nothing about the sign-in: everything stays as it was, and the next sweep tries again.
 */
export type RefreshOutcome =
  | "fresh"
  | "written"
  | "raced"
  | "unchanged"
  | "lost"
  | "failed"
  | "stale"
  | "refused";

/**
 * The lock every write of an account's file and lost mark takes (`pg_advisory_xact_lock`), across servers. `kind`: whose
 * account (a Google sign-in's keys are another namespace).
 */
export async function lockAccount(
  exec: Exec,
  accountKey: string,
  kind: SignInKind = "chatgpt",
): Promise<void> {
  await exec.execute(sql`select pg_advisory_xact_lock(hashtext(${`${kind}:${accountKey}`}))`);
}

/** Each sign-in kind's lost mark: the `lastError` a rejected credential carries when its sign-in is lost. */
export const LOST_MARK: Record<SignInKind, string> = {
  chatgpt: CHATGPT_SIGN_IN_LOST,
  google: GOOGLE_SIGN_IN_LOST,
};

/**
 * Whether the account's sign-in of `kind` is marked lost, read through `exec` (inside the account's lock, to act on
 * it).
 */
export async function markedLost(
  exec: Exec,
  accountKey: string,
  kind: SignInKind = "chatgpt",
): Promise<boolean> {
  const [row] = await exec
    .select({
      rejectedAt: schema.credentials.rejectedAt,
      lastError: schema.credentials.lastError,
    })
    .from(schema.credentials)
    .where(byAccount(accountKey, kind));
  return Boolean(row?.rejectedAt) && row?.lastError === LOST_MARK[kind];
}

/**
 * The server's refresh of every ChatGPT sign-in (runners spec §10.3, CPO clarification 28, check 4). Codex saves a
 * refresh by renaming a new file over the account file, and the drive then deletes every agent's link to it. So the
 * server refreshes each account well before Codex would, on a private copy, and writes the result into the account
 * file in place (`If-Match`), which keeps the links; agents adopt the new tokens from the file. The same sweep
 * removes any link that doesn't lead to the account's own file and re-creates any that is missing, as `checkLinks`
 * does between sweeps. Visible to no one unless the sign-in is lost.
 */
export class ChatgptRefresh {
  private timer: ReturnType<typeof setInterval> | undefined;
  private running: Promise<void> | undefined;
  private linking: Promise<void> | undefined;
  private linksAsked = false;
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
    await this.linking;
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

  /**
   * Checks the links of the agents on every account now, between sweeps and with no refresh: after the accounts' lists
   * are rewritten, or someone signs in again. Returns at once; asked while it runs, it runs once more. It takes
   * workspace locks, so nothing that may hold one waits for it.
   */
  checkLinks(): void {
    if (this.stopped) return;
    this.linksAsked = true;
    this.linking ??= this.checkAskedLinks();
  }

  private async checkAskedLinks(): Promise<void> {
    while (this.linksAsked && !this.stopped) {
      this.linksAsked = false;
      try {
        for (const c of await this.d.carriers()) {
          if (this.stopped) break;
          await this.syncLinks(c, { restore: true });
        }
      } catch (err) {
        this.d.log.error({ err }, "checking the ChatGPT links failed");
      }
    }
    this.linking = undefined;
  }

  private async sweep(): Promise<void> {
    const refused = new Set<string>();
    for (const { accountKey } of await this.d.carriers()) {
      if (this.stopped) return;
      try {
        if (!(await markedLost(this.d.db, accountKey)))
          if ((await this.refresh(accountKey)) === "refused") refused.add(accountKey);
      } catch (err) {
        this.d.log.error({ err, account: accountKey }, "refreshing a ChatGPT sign-in failed");
      }
    }
    // Whatever the refreshes came to, on who is on each account now: they take a while, and that can change meanwhile.
    // A refused account file gets no new link.
    for (const c of await this.d.carriers()) {
      if (this.stopped) return;
      await this.syncLinks(c, { restore: !refused.has(c.accountKey) });
    }
  }

  /**
   * One account, under `pg_advisory_xact_lock(hashtext('chatgpt:'||account))` so no two servers or sweeps refresh it
   * at once: the file is read again under the lock (another one may have just refreshed it), and run through Codex
   * only when still due. A refreshed copy is written back with `If-Match`: a 412 means someone wrote a newer file
   * meanwhile, which is kept, with no retry. Likewise a sign-in Codex reports lost is marked only when the file is
   * still the one it ran on: a fresh sign-in written meanwhile stays good. An account file that is missing, won't parse
   * or has no refresh token is lost the same way. `force`: run Codex even when the file isn't due (an agent's Codex
   * said it couldn't refresh this file, `SignInLost.confirm`). `startEtag`: the file that agent started with; under the
   * lock, a file that has moved on from it is `stale` and a sign-in already marked is `lost`, with no Codex run, so
   * agents reporting at once cause one refresh. A copy Codex refreshed before its call failed is still written back.
   * The file is read and written with a token for the account's folder; a refusal is `refused`, never a lost sign-in.
   */
  async refresh(
    accountKey: string,
    o: { force?: boolean; startEtag?: string } = {},
  ): Promise<RefreshOutcome> {
    const outcome = await this.refreshLocked(accountKey, o.force === true, o.startEtag);
    if (outcome === "lost")
      await this.d
        .onLost?.(accountKey)
        .catch((err: unknown) =>
          this.d.log.error({ err, account: accountKey }, "telling people of a lost sign-in failed"),
        );
    return outcome;
  }

  private async refreshLocked(
    accountKey: string,
    force: boolean,
    startEtag: string | undefined,
  ): Promise<RefreshOutcome> {
    const { drive, log } = this.d;
    return this.d.db.transaction(async (tx) => {
      await lockAccount(tx, accountKey);
      const file = accountFile(accountKey);
      const cur = await this.readFile(accountKey);
      if (cur === "refused") return "refused";
      if (startEtag !== undefined) {
        if (await markedLost(tx, accountKey)) return "lost";
        if (cur && cur.etag !== startEtag) {
          log.info({ account: accountKey }, "chatgpt.stale_failure");
          return "stale";
        }
      }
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
        // Codex may have refreshed the copy before the call failed: its new tokens are the only live ones.
        if (!r.copy) return "failed";
        const back = await this.writeBack(accountKey, cur, before, r.copy);
        return back === "written" || back === "raced" || back === "refused" ? back : "failed";
      }
      const back = await this.writeBack(accountKey, cur, before, r.auth);
      if (back === "other") {
        log.warn({ account: accountKey, reason: "other_account" }, "chatgpt.refresh_retry");
        return "failed";
      }
      if (back === "unchanged") {
        log.warn({ account: accountKey, reason: "not_refreshed" }, "chatgpt.refresh_retry");
        return "unchanged";
      }
      if (back === "written") log.info({ account: accountKey }, "chatgpt.refreshed");
      return back;
    });
  }

  /** The account's file, read with a token for the account's folder. A refusal is logged. */
  private async readFile(
    accountKey: string,
  ): Promise<{ body: Buffer; etag: string } | undefined | "refused"> {
    try {
      return await this.d.drive.within([accountFolder(accountKey)]).read(accountFile(accountKey));
    } catch (err) {
      return this.refused(accountKey, err);
    }
  }

  /** A refusal of the account's file, logged; any other error is thrown on. */
  private refused(accountKey: string, err: unknown): "refused" {
    if (!isOutsideFolder(err)) throw err;
    this.d.log.warn({ err, account: accountKey }, "chatgpt.account_refused");
    return "refused";
  }

  /**
   * Writes a copy Codex left back into the account file in place (`If-Match` on the file it ran on), when it is the
   * same account with new tokens. `raced`: someone wrote a newer file meanwhile (412), which is kept, with no retry.
   * Written with a token for the account's folder; `refused`: the drive refused it, and the file is as it was.
   */
  private async writeBack(
    accountKey: string,
    cur: { etag: string },
    before: AuthTokens | undefined,
    copy: Buffer,
  ): Promise<"written" | "raced" | "unchanged" | "other" | "refused"> {
    const { drive, log } = this.d;
    const after = parseAuth(copy);
    if (!after || after.accountId !== accountKey) return "other";
    if (
      before &&
      after.refreshToken === before.refreshToken &&
      after.accessToken === before.accessToken
    )
      return "unchanged";
    try {
      await drive
        .within([accountFolder(accountKey)])
        .write(accountFile(accountKey), copy, { ifMatch: cur.etag });
    } catch (err) {
      if ((err as { code?: string }).code !== "stale") return this.refused(accountKey, err);
      log.info({ account: accountKey }, "chatgpt.refresh_raced");
      return "raced";
    }
    return "written";
  }

  /**
   * Another Codex call on a private copy of the account file (the model list, runners spec §12.3), under the same lock
   * as `refresh`, so the two never spend one refresh token side by side. When Codex refreshed the copy on the way, it is
   * written back in place with `If-Match`, as a refresh's is: a 412 means someone wrote a newer file meanwhile, which
   * is kept, with no retry. `run` hands the copy back even when its call failed. Undefined when the account has no
   * file, or the drive refused it.
   */
  async runOnCopy<T>(
    accountKey: string,
    run: (auth: Buffer) => Promise<{ value: T; copy?: Buffer | undefined }>,
  ): Promise<T | undefined> {
    return this.d.db.transaction(async (tx) => {
      await lockAccount(tx, accountKey);
      const cur = await this.readFile(accountKey);
      if (!cur || cur === "refused") return undefined;
      const r = await run(cur.body);
      if (
        r.copy &&
        (await this.writeBack(accountKey, cur, parseAuth(cur.body), r.copy)) === "written"
      )
        this.d.log.info({ account: accountKey }, "chatgpt.written_back");
      return r.value;
    });
  }

  /**
   * The `auth.json` link in every Codex home of the account's agents, each under its workspace's lock. A link is kept
   * only when it leads to the account's file and that file is there; any other is removed. Then, with `restore` and the
   * file there, a home a start already prepared (it has its `config.toml`) gets its link back: one missing there means
   * an agent refreshed on its own. Changes are made with a token for that agent's folder. A home that fails is logged
   * and left as it is, and the others are still done. Never rejects.
   */
  private async syncLinks(c: AccountCarrier, o: { restore: boolean }): Promise<void> {
    const { drive, db, log } = this.d;
    const target = accountFile(c.accountKey);
    for (const agent of c.agents) {
      const who = { agent: agent.handle, account: c.accountKey };
      const failed = (err: unknown) => {
        if (isOutsideFolder(err)) log.warn(who, "chatgpt.link_refused");
        else log.error({ ...who, err }, "chatgpt.link_failed");
      };
      try {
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
          await this.d.lock
            .run(agent.ref, async () => {
              const at = `${home}/${AUTH_FILE}`;
              const link = await drive.stat(at);
              const there = (await drive.stat(target))?.kind === "file";
              const isLink = link?.kind === "link";
              if (isLink && there && link.linkTarget === target) return;
              const inFolder = drive.within([agentFolder(agent.ref)]);
              if (o.restore && there && (await drive.stat(`${home}/config.toml`))) {
                // Removes what is there and links in one go, so a running Codex sees the gap only briefly.
                await syncAccountLink(inFolder, home, c.accountKey, { started: true });
                log.info(who, "chatgpt.link_restored");
              } else if (isLink) {
                await inFolder.unlink(at);
                log.info(who, "chatgpt.link_removed");
              }
            })
            .catch(failed);
        }
      } catch (err) {
        failed(err);
      }
    }
  }
}

/** The credential of one account's sign-in of `kind`. */
export const byAccount = (accountKey: string, kind: SignInKind = "chatgpt") =>
  and(eq(schema.credentials.kind, kind), eq(schema.credentials.accountKey, accountKey));
