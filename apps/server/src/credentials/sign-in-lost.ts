import { type Db, schema } from "@brownie/db";
import { SIGN_IN_LOST_NOTICE } from "@brownie/shared";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import type { Exec } from "../agents/event-store.ts";
import type { AccountCarrier } from "../drive/account-carriers.ts";
import type { DriveClient } from "../drive/client.ts";
import { accountFile } from "../drive/layout.ts";
import { parseAuth } from "../harnesses/codex/sign-in/refresh-run.ts";
import type { InboxStore } from "../inbox/inbox-store.ts";
import { CHATGPT_SIGN_IN_LOST } from "./chatgpt-refresh.ts";

const { credentials, messages } = schema;

/** The item's body (runners spec §10.3): how many agents are on the account. */
const body = (n: number) =>
  `${n} ${n === 1 ? "agent" : "agents"} can't run Codex until you sign in again.`;

/** What the account looks like when one of its agents reports an auth failure. */
export type SignInState = {
  /** The server's refresh (or an earlier agent) marked the sign-in lost. */
  marked: boolean;
  /** The account file is empty, or isn't an `auth.json` Codex can read. */
  fileUnusable: boolean;
};

/**
 * A lost ChatGPT sign-in (runners spec §10.3, designer A7, CPO clarification 11): one Inbox item per account, kind
 * `credential`, updated in place and never one per agent. It counts the agents on the account and links to Settings →
 * Credentials; its push names no account (`notification-copy.ts`). Raised by an agent whose Codex lost the sign-in and
 * by the server's refresh when it finds the sign-in dead; signing in again clears it (`clearSignInLost`).
 */
export class SignInLost {
  constructor(
    private readonly d: {
      db: Db;
      /** The drive with the admin token: the account file is read to tell an emptied or broken one. */
      drive: Pick<DriveClient, "read">;
      inbox: Pick<InboxStore, "createHumanMessage" | "changed">;
      /** Who is on each account (`accountCarriers`). */
      carriers: () => Promise<AccountCarrier[]>;
      now: () => Date;
    },
  ) {}

  /** Whether the account's sign-in is already marked lost, and whether its file is still one Codex can read. */
  async stateOf(accountKey: string): Promise<SignInState> {
    const [row] = await this.d.db
      .select({ rejectedAt: credentials.rejectedAt, lastError: credentials.lastError })
      .from(credentials)
      .where(byAccount(accountKey));
    const file = await this.d.drive.read(accountFile(accountKey)).catch(() => undefined);
    return {
      marked: Boolean(row?.rejectedAt) && row?.lastError === CHATGPT_SIGN_IN_LOST,
      // A missing file is a link problem the start repairs, not a lost sign-in.
      fileUnusable: file !== undefined && (file.body.length === 0 || !parseAuth(file.body)),
    };
  }

  /**
   * Marks the account's sign-in lost (as the server's refresh does, so its sweep leaves it alone) and writes its one
   * Inbox item, or updates the item's count when there is one. Under a per-account lock, so agents losing the sign-in
   * at once still make one item. No item while no agent is on the account: nobody is blocked.
   */
  async raise(accountKey: string): Promise<void> {
    const carriers = await this.d.carriers();
    const agents = carriers.find((c) => c.accountKey === accountKey)?.agents.length ?? 0;
    await this.d.db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`chatgpt-lost:${accountKey}`}))`,
      );
      const [cred] = await tx
        .update(credentials)
        .set({ rejectedAt: this.d.now(), lastError: CHATGPT_SIGN_IN_LOST })
        .where(
          and(
            byAccount(accountKey),
            or(
              isNull(credentials.rejectedAt),
              sql`${credentials.lastError} is distinct from ${CHATGPT_SIGN_IN_LOST}`,
            ),
          ),
        )
        .returning({ id: credentials.id });
      const id =
        cred?.id ??
        (await tx.select({ id: credentials.id }).from(credentials).where(byAccount(accountKey)))[0]
          ?.id;
      if (!id || agents === 0) return;
      const [item] = await tx
        .select({ id: messages.id, body: messages.body })
        .from(messages)
        .where(lostNotice(id));
      if (!item) {
        await this.d.inbox.createHumanMessage(
          {
            kind: "system",
            notice: SIGN_IN_LOST_NOTICE,
            subjectCredentialId: id,
            to: "all",
            inboxKind: "credential",
            body: body(agents),
            urgent: false,
          },
          tx,
        );
        return;
      }
      if (item.body === body(agents)) return;
      await tx
        .update(messages)
        .set({ body: body(agents) })
        .where(eq(messages.id, item.id));
      this.d.inbox.changed(tx, "all");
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

const lostNotice = (credentialId: string) =>
  and(
    eq(messages.kind, "system"),
    eq(messages.notice, SIGN_IN_LOST_NOTICE),
    eq(messages.subjectCredentialId, credentialId),
  );

const byAccount = (accountKey: string) =>
  and(eq(credentials.kind, "chatgpt"), eq(credentials.accountKey, accountKey));
