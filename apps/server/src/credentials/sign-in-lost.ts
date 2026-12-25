import { type Db, schema } from "@brownie/db";
import { SIGN_IN_KINDS, type SignInKind, signInLostBody, signInLostNotice } from "@brownie/shared";
import { and, eq, inArray } from "drizzle-orm";
import type { Exec } from "../agents/event-store.ts";
import type { AccountCarrier } from "../drive/account-carriers.ts";
import type { DriveClient } from "../drive/client.ts";
import { accountFile, agyAccountTokenFile } from "../drive/layout.ts";
import type { InboxStore } from "../inbox/inbox-store.ts";
import {
  byAccount,
  type ChatgptRefresh,
  LOST_MARK,
  lockAccount,
  markedLost,
} from "./chatgpt-refresh.ts";

const { credentials, messages } = schema;

/** Where each kind's account file is on the drive: a start's etag is weighed against it. */
const FILE_OF: Record<SignInKind, (accountKey: string) => string> = {
  chatgpt: accountFile,
  google: agyAccountTokenFile,
};

/** What the account looks like when one of its agents reports an auth failure. */
export type SignInState = {
  /** The server's refresh (or an earlier agent) marked the sign-in lost. */
  marked: boolean;
};

/**
 * What an agent's report that Codex couldn't refresh its sign-in comes to (`confirm`): `stale`, the account file has
 * changed since the process started (someone refreshed it, and the agent adopts it from disk); `good`, the server's own
 * refresh of the file didn't find it lost; `lost`, it did, and the sign-in is marked lost and its Inbox item raised.
 */
export type RefreshVerdict = "stale" | "good" | "lost";

/**
 * A lost sign-in (runners spec §10.3, designer A7, CPO clarification 11), per credential kind (T-23 spec §16 M6: a
 * ChatGPT or a Google sign-in, notice `<kind>_sign_in_lost`): one Inbox item per account, kind `credential`, updated in
 * place and never one per agent. It counts the agents on the account and links to Settings → Credentials; its push
 * names no account (`notification-copy.ts`). Raised by an agent whose harness lost the sign-in, by a start that found
 * the account file unusable, by the server's ChatGPT refresh when it finds the sign-in dead, and by Verify of a Google
 * sign-in; signing in again clears it (`clearSignInLost`).
 */
export class SignInLost {
  constructor(
    private readonly d: {
      db: Db;
      /** The drive with the admin token: the account file's etag tells a stale report. */
      drive: Pick<DriveClient, "stat">;
      inbox: Pick<InboxStore, "createHumanMessage" | "changed">;
      /** Who is on each account of `kind` (`accountCarriers`). */
      carriers: (kind: SignInKind) => Promise<AccountCarrier[]>;
      now: () => Date;
      /** The server's refresh (built later, so read when asked); its `onLost` raises this item. */
      refresh: () => Pick<ChatgptRefresh, "refresh"> | undefined;
      log: { info(o: object, msg: string): void };
    },
  ) {}

  /** Whether the account's sign-in of `kind` is already marked lost. */
  async stateOf(kind: SignInKind, accountKey: string): Promise<SignInState> {
    return { marked: await markedLost(this.d.db, accountKey, kind) };
  }

  /**
   * An agent's Codex said it couldn't refresh the account's sign-in (runners spec §10.3, check 4). A report never marks
   * a fresher sign-in lost: when the account file's etag differs from the one the process started with (`startEtag`),
   * someone refreshed it since, and the report is only logged (`chatgpt.stale_failure`). Otherwise the server refreshes
   * the account now, under its lock (`ChatgptRefresh.refresh`, forced, re-checking `startEtag` there), and the sign-in
   * is lost only when that refresh finds it lost (or already marked); that refresh marks it and raises the item.
   */
  async confirm(accountKey: string, startEtag: string | undefined): Promise<RefreshVerdict> {
    const now = await this.d.drive.stat(accountFile(accountKey));
    if (startEtag !== undefined && now !== undefined && now.etag !== startEtag) {
      this.d.log.info({ account: accountKey }, "chatgpt.stale_failure");
      return "stale";
    }
    const refresh = this.d.refresh();
    if (!refresh) return "good";
    const outcome = await refresh.refresh(accountKey, {
      force: true,
      ...(startEtag !== undefined ? { startEtag } : {}),
    });
    return outcome === "lost" ? "lost" : outcome === "stale" ? "stale" : "good";
  }

  /**
   * Writes the account's one Inbox item, or updates the item's count when there is one, while its sign-in is marked
   * lost. Under the account's lock (`lockAccount`), the one a fresh sign-in writes under, so a sign-in made since the
   * mark is never re-marked and gets no item; agents losing the sign-in at once still make one item. No item while no
   * agent is on the account: nobody is blocked.
   *
   * Only the `kind` credential of the key is touched (a ChatGPT and a Google key are separate namespaces).
   *
   * `found`: the sign-in was found unusable while its account file was the one with `etag` (missing: undefined): a
   * start that read it, or an Antigravity agent refused on the token its start linked. The sign-in is marked lost here
   * (as the server's refresh does, so its sweep leaves it alone) only while the file is still that one.
   */
  async raise(
    kind: SignInKind,
    accountKey: string,
    found?: { etag: string | undefined },
  ): Promise<void> {
    const carriers = await this.d.carriers(kind);
    const agents = carriers.find((c) => c.accountKey === accountKey)?.agents.length ?? 0;
    await this.d.db.transaction(async (tx) => {
      await lockAccount(tx, accountKey, kind);
      if (found) {
        if ((await this.d.drive.stat(FILE_OF[kind](accountKey)))?.etag !== found.etag) {
          this.d.log.info({ account: accountKey }, `${kind}.refresh_raced`);
          return;
        }
        await tx
          .update(credentials)
          .set({ rejectedAt: this.d.now(), lastError: LOST_MARK[kind] })
          .where(byAccount(accountKey, kind));
      } else if (!(await markedLost(tx, accountKey, kind))) return;
      const [cred] = await tx
        .select({ id: credentials.id, createdBy: credentials.createdBy })
        .from(credentials)
        .where(byAccount(accountKey, kind));
      const id = cred?.id;
      if (!id || agents === 0) return;
      // Spec §16 M3 (CPO 7): a Google sign-in's item goes only to the person who added it (only they can sign in
      // again); one whose adder is gone tells nobody. A ChatGPT sign-in's goes to everyone.
      const adder = cred.createdBy;
      if (kind === "google" && adder === null) return;
      const to = kind === "google" && adder !== null ? { userId: adder } : ("all" as const);
      const [item] = await tx
        .select({ id: messages.id, body: messages.body })
        .from(messages)
        .where(lostNotice(id));
      const body = signInLostBody(kind, agents);
      if (!item) {
        await this.d.inbox.createHumanMessage(
          {
            kind: "system",
            notice: signInLostNotice(kind),
            subjectCredentialId: id,
            to,
            inboxKind: "credential",
            body,
            urgent: false,
          },
          tx,
        );
        return;
      }
      if (item.body === body) return;
      await tx.update(messages).set({ body }).where(eq(messages.id, item.id));
      this.d.inbox.changed(tx, to === "all" ? "all" : [to.userId]);
    });
  }
}

/** Signing in again: the credential's lost-sign-in item goes, inside the caller's write. */
export async function clearSignInLost(
  exec: Exec,
  credentialId: string,
  inbox: Pick<InboxStore, "changed">,
): Promise<void> {
  const gone = await exec
    .delete(messages)
    .where(lostNotice(credentialId))
    .returning({ id: messages.id });
  if (gone.length) inbox.changed(exec, "all");
}

/** The credential's lost-sign-in item, whichever kind it is (a credential has one kind). */
const lostNotice = (credentialId: string) =>
  and(
    eq(messages.kind, "system"),
    inArray(messages.notice, SIGN_IN_KINDS.map(signInLostNotice)),
    eq(messages.subjectCredentialId, credentialId),
  );
