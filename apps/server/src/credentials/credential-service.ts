import { randomUUID } from "node:crypto";
import { type Db, schema } from "@brownie/db";
import {
  type Actor,
  CREDENTIAL_CHANGED,
  type CredentialKind,
  type CredentialSummary,
  credentialUsableBy,
  GOOGLE_SIGN_IN_LOST,
  type HarnessId,
  MSG,
} from "@brownie/shared";
import { and, eq, sql } from "drizzle-orm";
import type { ConfigAgent, ConfigReadModel } from "../agents/config-read-model.ts";
import type { AgentRuntimes } from "../agents/runtimes.ts";
import type { OrgActionsPort } from "../chief-of-staff/org-actions.ts";
import { type Vault, VaultError } from "../crypto/vault.ts";
import { mentions, pgCode } from "../db-errors.ts";
import { ApiError } from "../errors.ts";
import type { AgyListCredential } from "../harnesses/antigravity/models.ts";
import type { AgyAccounts } from "../harnesses/antigravity/sign-in/accounts.ts";
import type { CodexListCredential } from "../harnesses/codex/models.ts";
import type { ChatgptAccounts } from "../harnesses/codex/sign-in/accounts.ts";
import type { HarnessRegistry, VerifyResult } from "../harnesses/types.ts";
import type { InboxStore } from "../inbox/inbox-store.ts";
import { hiddenOwnerLabels, labelsOf } from "../principals/hidden-agents.ts";
import { SYSTEM, type Viewer } from "../principals/viewer.ts";
import { lockAccount } from "./chatgpt-refresh.ts";
import { adderNames, assertSignInAgainAllowed, pickerOwner } from "./google-owner.ts";
import { toRateLimitState } from "./rate-limit-state.ts";
import { clearSignInLost, type SignInLost } from "./sign-in-lost.ts";

const aad = (id: string) => `credentials:${id}`;

/** Display handles, deduped: a spawned agent shows as its spawner. */
const handles = (list: { handle: string }[]) => [...new Set(list.map((a) => a.handle))];

/** The "Used by" sentence: agents by handle, profiles by count; agents alone keep the old wording. */
function usedByMessage(usedBy: string[], profiles: number): string {
  if (!profiles)
    return usedBy.length ? `Used by ${mentions(usedBy)}. Change their credential first.` : "";
  const n = `${profiles} ${profiles === 1 ? "profile" : "profiles"}`;
  return `Used by ${usedBy.length ? `${mentions(usedBy)} and ` : ""}${n}. Switch them first.`;
}

/** The 409 for a taken credential name (also raised by the sign-in attempts). */
export function credentialExists(name: string) {
  return new ApiError(409, "credential_exists", `A credential named ${name} already exists.`);
}

/** A credential name's longest form (`nameSchema`). */
const MAX_NAME = 40;

/**
 * A Google sign-in's default name: the email it signed in as (spec §8), in the form a credential name takes
 * (`nameSchema`: lowercase letters, digits and hyphens, a letter first, 40 at most), so agents and routes can name it.
 * `Person.Name@Example.com` → `person-name-example-com`.
 */
export function googleName(email: string): string {
  const slug = email
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^[^a-z]+/, "")
    .slice(0, MAX_NAME - 3)
    .replace(/-+$/, "");
  return slug.length >= 2 ? slug : "google";
}

/** A sign-in-only kind has no value to paste: a Google account is added by signing in (spec §8). */
function signInOnly(kind: CredentialKind): void {
  if (kind === "google") throw new ApiError(400, "credential_sign_in_only", MSG.googleSignInOnly);
}

export class CredentialService {
  constructor(
    private readonly d: {
      db: Db;
      vault: Vault;
      accounts: ChatgptAccounts;
      /** Told once a ChatGPT sign-in again has saved its file (`ChatgptRefresh.checkLinks`). */
      onChatgptSignedInAgain?: () => void;
      /** Each Google sign-in's token file on the drive (Antigravity, spec §8). */
      agyAccounts: Pick<AgyAccounts, "save" | "remove">;
      /** Writes the accounts' lists once a Google sign-in is saved (`AclSync.syncAccounts`). */
      onGoogleSignedIn?: () => Promise<void>;
      harnesses: HarnessRegistry;
      readModel: Pick<ConfigReadModel, "agents" | "credentialUsers">;
      runtimes: AgentRuntimes;
      /** C1: a write that re-arms or deletes an expiry notice tells everyone's Inbox once it commits. */
      inbox: Pick<InboxStore, "changed">;
      now: () => Date;
      log?: { warn: (obj: object, msg: string) => void };
      /** Records a removal once it has committed (spec §6.2): by name, never the value. */
      actions?: OrgActionsPort;
      /** T-23 spec §16 M6: a Google sign-in Verify found lost raises its per-kind lost-sign-in item. */
      signInLost?: Pick<SignInLost, "raise">;
    },
  ) {}

  /**
   * Who uses the credential: agent.yaml names it, plus those agents' live spawned
   * children (spec §14). A spawned agent shows as its spawner: the human fixes the
   * persistent agent. Every agent unless `snapshot` narrows it (a display passes its viewer's).
   * `shownAs` is the id of the agent it shows as (its spawner for a spawned one).
   */
  private async users(name: string, snapshot?: ConfigAgent[]) {
    const all = snapshot ?? (await this.d.readModel.agents(SYSTEM));
    const { agents, profiles } = await this.d.readModel.credentialUsers(name, all);
    const reportsTo = new Map(all.map((a) => [a.id, a.reportsTo]));
    const named = agents.map((u) => ({
      id: u.id,
      shownAs: (u.spawnedBy && reportsTo.get(u.id)) || u.id,
      handle: u.spawnedBy ?? u.handle,
      archived: u.archived,
    }));
    const byHandle = (a: { handle: string }, b: { handle: string }) =>
      a.handle.localeCompare(b.handle);
    return {
      active: named.filter((r) => !r.archived).sort(byHandle),
      archived: named.filter((r) => r.archived).sort(byHandle),
      profiles,
    };
  }

  /** `snapshot`: the agents `viewer` may see, and `names` the adders' names, read once by a list. */
  private async summarize(
    row: typeof schema.credentials.$inferSelect,
    viewer: Viewer,
    snapshot?: ConfigAgent[],
    names?: Map<string, string>,
  ): Promise<CredentialSummary> {
    const u = await this.users(row.name, snapshot ?? (await this.d.readModel.agents(viewer)));
    const adder =
      row.createdBy === null
        ? undefined
        : (names ?? (await adderNames(this.d.db, [row.createdBy]))).get(row.createdBy);
    return {
      name: row.name,
      harness: row.harness,
      kind: row.kind,
      lastVerifiedAt: row.lastVerifiedAt ? row.lastVerifiedAt.toISOString() : null,
      lastError: row.lastError,
      expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
      rejected: row.rejectedAt !== null,
      usedBy: handles(u.active),
      archivedUsedBy: handles(u.archived),
      profilesUsing: u.profiles.length,
      createdBy: row.createdBy,
      addedBy:
        row.createdBy !== null && adder !== undefined ? { id: row.createdBy, name: adder } : null,
      createdAt: row.createdAt.toISOString(),
      ...toRateLimitState(row, this.d.now()),
    };
  }

  /**
   * The Codex credential a model list runs with (runners spec §12.3): the one named, else the team's first one by name
   * that isn't rejected. Undefined: none (or the named one isn't Codex's).
   */
  async codexListCredential(name?: string): Promise<CodexListCredential | undefined> {
    const rows = await this.d.db
      .select()
      .from(schema.credentials)
      .where(
        name === undefined
          ? eq(schema.credentials.harness, "codex")
          : and(eq(schema.credentials.harness, "codex"), eq(schema.credentials.name, name)),
      );
    const row = rows
      .filter((r) => name !== undefined || !r.rejectedAt)
      .sort((a, b) => a.name.localeCompare(b.name))[0];
    if (row?.kind === "chatgpt" && row.accountKey)
      return { kind: "chatgpt", accountKey: row.accountKey };
    if (row?.kind === "api_key" && row.valueEnc)
      return { kind: "api_key", value: this.d.vault.open(row.valueEnc, aad(row.id)) };
    return undefined;
  }

  /**
   * The Antigravity credential a model list runs with (spec §10): the one named, else the team's first one by name that
   * isn't rejected. Undefined: none (or the named one isn't Antigravity's).
   */
  async agyListCredential(name?: string): Promise<AgyListCredential | undefined> {
    const rows = await this.d.db
      .select()
      .from(schema.credentials)
      .where(
        name === undefined
          ? eq(schema.credentials.harness, "antigravity")
          : and(eq(schema.credentials.harness, "antigravity"), eq(schema.credentials.name, name)),
      );
    const row = rows
      .filter((r) => name !== undefined || !r.rejectedAt)
      .sort((a, b) => a.name.localeCompare(b.name))[0];
    if (row?.kind === "google" && row.accountKey)
      return { name: row.name, kind: "google", accountKey: row.accountKey };
    if (row?.kind === "api_key" && row.valueEnc)
      return {
        name: row.name,
        kind: "api_key",
        value: this.d.vault.open(row.valueEnc, aad(row.id)),
      };
    return undefined;
  }

  private async rowByName(name: string) {
    const [row] = await this.d.db
      .select()
      .from(schema.credentials)
      .where(eq(schema.credentials.name, name));
    if (!row) throw new ApiError(404, "credential_not_found", `No credential named ${name}.`);
    return row;
  }

  /**
   * The refusal reads every agent, so a delete can't break one `viewer` can't see; such a user (or a spawned agent's
   * spawner) is named by its owner's label, never its handle (vis §8).
   */
  private async inUse(name: string, viewer: Viewer) {
    const u = await this.users(name);
    if (!u.active.length && !u.archived.length && !u.profiles.length) return undefined;
    const hidden = await hiddenOwnerLabels(
      this.d.db,
      viewer,
      [...u.active, ...u.archived].map((r) => r.shownAs),
    );
    const seen = (r: { shownAs: string }) => !hidden.has(r.shownAs);
    const usedBy = handles(u.active.filter(seen));
    const archivedUsedBy = handles(u.archived.filter(seen));
    const chiefsOfStaff = labelsOf(hidden);
    const message = [
      usedByMessage(usedBy, u.profiles.length),
      archivedUsedBy.length
        ? `Archived agents ${mentions(archivedUsedBy)} still reference it. Edit them first.`
        : "",
      chiefsOfStaff.length ? `Carried by: ${chiefsOfStaff.join(", ")}.` : "",
    ]
      .filter(Boolean)
      .join(" ");
    return new ApiError(409, "credential_in_use", message, {
      usedBy,
      archivedUsedBy,
      profiles: u.profiles,
      ...(chiefsOfStaff.length ? { chiefsOfStaff } : {}),
    });
  }

  private assertVerified(r: VerifyResult) {
    if (r.ok) return;
    throw new ApiError(
      422,
      r.kind === "rejected" ? "credential_rejected" : "credential_unverifiable",
      r.message,
    );
  }

  /** Every credential (Settings › Credentials lists everyone's Google sign-ins too: spec §16 M3, CPO 8). */
  async list(viewer: Viewer): Promise<CredentialSummary[]> {
    const rows = await this.d.db.select().from(schema.credentials);
    // One read of the agents' configs, and of the adders' names, for every credential listed.
    const [snapshot, names] = await Promise.all([
      this.d.readModel.agents(viewer),
      adderNames(
        this.d.db,
        rows.map((r) => r.createdBy),
      ),
    ]);
    return Promise.all(
      rows
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((r) => this.summarize(r, viewer, snapshot, names)),
    );
  }

  /**
   * What a picker offers `viewer` to give an agent (spec §16 M3): `list` without another person's Google sign-in, nor
   * one whose adder is gone. An agent's picker is its owner's; the system's is everything.
   */
  async listUsable(viewer: Viewer): Promise<CredentialSummary[]> {
    const [all, owner] = await Promise.all([this.list(viewer), pickerOwner(this.d.db, viewer)]);
    return owner === undefined ? all : all.filter((c) => credentialUsableBy(c, owner));
  }

  async nameTaken(name: string): Promise<boolean> {
    const [taken] = await this.d.db
      .select({ id: schema.credentials.id })
      .from(schema.credentials)
      .where(eq(schema.credentials.name, name));
    return taken !== undefined;
  }

  async byName(name: string) {
    const [row] = await this.d.db
      .select({
        id: schema.credentials.id,
        name: schema.credentials.name,
        kind: schema.credentials.kind,
        createdBy: schema.credentials.createdBy,
      })
      .from(schema.credentials)
      .where(eq(schema.credentials.name, name));
    return row;
  }

  async create(
    b: {
      name: string;
      harness: HarnessId;
      kind: CredentialKind;
      value: string;
      expiresAt: Date | null;
      /** The human adding it (the REST route or a sign-in); onboarding preselects their newest. */
      createdBy?: string;
    },
    viewer: Viewer,
  ): Promise<CredentialSummary> {
    signInOnly(b.kind);
    // Cheap pre-check so a duplicate name doesn't cost a paid verification turn; the unique
    // violation in insertVerified still covers a race.
    if (await this.nameTaken(b.name)) throw credentialExists(b.name);
    this.assertVerified(await this.d.harnesses.get(b.harness).verifyCredential(b.kind, b.value));
    return this.insertVerified(b, viewer);
  }

  /** Insert only: the caller has already verified the value. */
  async insertVerified(
    b: {
      name: string;
      harness: HarnessId;
      kind: CredentialKind;
      value: string;
      expiresAt: Date | null;
      /** The human adding it (the REST route or a sign-in); onboarding preselects their newest. */
      createdBy?: string;
    },
    viewer: Viewer,
  ): Promise<CredentialSummary> {
    const id = randomUUID();
    try {
      const [row] = await this.d.db
        .insert(schema.credentials)
        .values({
          id,
          name: b.name,
          harness: b.harness,
          kind: b.kind,
          valueEnc: this.d.vault.seal(b.value, aad(id)),
          lastVerifiedAt: this.d.now(),
          expiresAt: b.expiresAt,
          createdBy: b.createdBy ?? null,
        })
        .returning();
      if (!row) throw new Error("credential insert returned no row");
      return this.summarize(row, viewer);
    } catch (err) {
      if (pgCode(err, "23505")) throw credentialExists(b.name);
      throw err;
    }
  }

  async replace(name: string, value: string, viewer: Viewer): Promise<CredentialSummary> {
    const row = await this.rowByName(name);
    return this.replaceById(row.id, value, { expiresAt: null }, viewer);
  }

  async replaceById(
    id: string,
    value: string,
    opts: { expiresAt: Date | null },
    viewer: Viewer,
  ): Promise<CredentialSummary> {
    const [row] = await this.d.db
      .select({ kind: schema.credentials.kind, harness: schema.credentials.harness })
      .from(schema.credentials)
      .where(eq(schema.credentials.id, id));
    if (!row) throw this.notFoundById();
    signInOnly(row.kind);
    this.assertVerified(await this.d.harnesses.get(row.harness).verifyCredential(row.kind, value));
    return this.replaceVerified(id, value, opts, viewer);
  }

  /** Write the new value: the caller has already verified it. */
  async replaceVerified(
    id: string,
    value: string,
    opts: { expiresAt: Date | null },
    viewer: Viewer,
  ): Promise<CredentialSummary> {
    return this.writeFresh(
      id,
      {
        valueEnc: this.d.vault.seal(value, aad(id)),
        expiresAt: opts.expiresAt,
        // Everything observed about the old value (its account's limit window and usage) no longer applies.
        // The generation tells a late event from a process that started on the old value from a new one's.
        generation: sql`${schema.credentials.generation} + 1`,
        rateLimitedUntil: null,
        rateLimitExact: true,
        rlStatus: null,
        rlType: null,
        rlUtilization: null,
        rlResetsAt: null,
        rlObservedAt: null,
      },
      viewer,
      { newValue: true },
    );
  }

  /**
   * Marks the credential fresh and good, then restarts its users so they pick the change up. `newValue` is a
   * replaced value: its paused agents resume at once. A refreshed sign-in of the same account keeps its pause.
   * `account`: a ChatGPT (or Google) sign-in again; its file is saved and the lost mark cleared under the account's
   * lock (`lockAccount`), so a refresh or a lost notice weighing the old file can't mark the new one lost.
   */
  private async writeFresh(
    id: string,
    set: {
      [K in keyof typeof schema.credentials.$inferInsert]?:
        | (typeof schema.credentials.$inferInsert)[K]
        | ReturnType<typeof sql>;
    },
    viewer: Viewer,
    opts: {
      newValue?: boolean;
      account?: { key: string; kind?: "chatgpt" | "google"; save: () => Promise<void> };
    } = {},
  ): Promise<CredentialSummary> {
    // Lock the row so the prior expiry_notified_at the Inbox is told about is the one this write cleared.
    const updated = await this.d.db.transaction(async (tx) => {
      if (opts.account) {
        await lockAccount(tx, opts.account.key, opts.account.kind);
        await opts.account.save();
      }
      const [before] = await tx
        .select({ expiryNotifiedAt: schema.credentials.expiryNotifiedAt })
        .from(schema.credentials)
        .where(eq(schema.credentials.id, id))
        .for("update");
      const [row] = await tx
        .update(schema.credentials)
        .set({
          ...set,
          lastVerifiedAt: this.d.now(),
          expiryNotifiedAt: null,
          rejectedAt: null,
          lastError: null,
        })
        .where(eq(schema.credentials.id, id))
        .returning();
      // Its expiry notice is no longer current.
      if (before?.expiryNotifiedAt != null) this.d.inbox.changed(tx, "all");
      // A lost ChatGPT (or Google) sign-in signed in again: its Inbox item goes (runners spec §10.3).
      await clearSignInLost(tx, id, this.d.inbox);
      return row;
    });
    if (!updated) throw this.notFoundById();
    // After the transaction and its account lock, and before the restarts.
    if (opts.account?.kind === "google") await this.googleSignedIn();
    // One failed restart is logged by handle and never aborts the rest or the write.
    const active = (await this.users(updated.name)).active;
    const results = await Promise.allSettled(
      active.map((a) => this.d.runtimes.requestRestart(a.id, { changes: [CREDENTIAL_CHANGED] })),
    );
    results.forEach((r, i) => {
      if (r.status === "rejected")
        this.d.log?.warn({ handle: active[i]?.handle }, "restart after credential change failed");
    });
    // After the restarts are queued: a resumed agent must not flush held messages into the old process first.
    if (opts.newValue) this.d.runtimes.credentialReplaced(id);
    return this.summarize(updated, viewer);
  }

  /**
   * A finished ChatGPT device sign-in (it proves itself, so nothing is verified here). The account's
   * file is written to the drive first (in place after the first time: agents link to it), then the row: the account's own row is updated, `replace` names the row to update, otherwise a new
   * credential is added under `name`.
   */
  async fromChatgptSignIn(b: {
    userId: string;
    name?: string;
    replace?: string;
    accountId: string;
    bytes: Buffer;
  }): Promise<{ outcome: "added" | "updated"; credential: CredentialSummary }> {
    // The human who signed in reads the summary.
    const viewer: Viewer = { kind: "human", userId: b.userId };
    const byAccount = async () => {
      const [r] = await this.d.db
        .select()
        .from(schema.credentials)
        .where(
          and(
            eq(schema.credentials.harness, "codex"),
            eq(schema.credentials.accountKey, b.accountId),
          ),
        );
      return r;
    };
    const update = async (id: string) => {
      const credential = await this.writeFresh(id, { expiresAt: null }, viewer, {
        account: { key: b.accountId, save: () => this.d.accounts.save(b.accountId, b.bytes) },
      });
      this.d.onChatgptSignedInAgain?.();
      return { outcome: "updated" as const, credential };
    };
    const own = await byAccount();
    if (b.replace !== undefined) {
      const row = await this.rowByName(b.replace);
      if (row.harness !== "codex" || row.kind !== "chatgpt")
        throw new ApiError(
          409,
          "credential_not_chatgpt",
          `${row.name} isn't a ChatGPT sign-in credential.`,
        );
      // A credential is one account's: signing in as another account never re-keys it.
      if (row.accountKey !== b.accountId)
        throw new ApiError(
          409,
          "credential_account_mismatch",
          "Sign in with the same ChatGPT account to replace this credential.",
        );
      return update(row.id);
    }
    if (own) return update(own.id);
    if (b.name !== undefined && (await this.nameTaken(b.name))) throw credentialExists(b.name);
    await this.d.accounts.save(b.accountId, b.bytes);
    for (let attempt = 0; ; attempt++) {
      const name = b.name ?? (await this.freeName("ChatGPT"));
      try {
        const [row] = await this.d.db
          .insert(schema.credentials)
          .values({
            id: randomUUID(),
            name,
            harness: "codex",
            kind: "chatgpt",
            valueEnc: null,
            accountKey: b.accountId,
            lastVerifiedAt: this.d.now(),
            createdBy: b.userId,
          })
          .returning();
        if (!row) throw new Error("credential insert returned no row");
        return { outcome: "added", credential: await this.summarize(row, viewer) };
      } catch (err) {
        if (!pgCode(err, "23505")) {
          if (!(await byAccount())) await this.d.accounts.remove(b.accountId);
          throw err;
        }
        // A concurrent sign-in of this same account got there first: take the update path.
        const raced = await byAccount();
        if (raced) return update(raced.id);
        if (b.name === undefined && attempt < 5) continue; // the default name was taken meanwhile
        await this.d.accounts.remove(b.accountId);
        throw credentialExists(name);
      }
    }
  }

  /**
   * A finished Google sign-in for Antigravity (spec §8; it proved itself with `agy login --status`, so nothing is
   * verified here). The token file is written to the account folder first (in place after the first time: agents link
   * to it), opaque and never logged, then the row: `{ harness: antigravity, kind: google, accountKey }` named after the
   * email (`googleName`), which is stored nowhere else.
   * - The account already has a credential and this isn't `replace` (Add credential, not Sign in again): its name, as
   *   `duplicate`, and neither the row nor the file is touched (Review Focus 3).
   * - `replace` (Sign in again): that credential's file is replaced, the row kept and its lost state cleared. It must be
   *   the same Google account: a sign-in never re-keys a credential. Only the person who added it may (spec §16 M3).
   * - `duplicate` is someone else's (M3, CPO 9): `addedBy` names that person (null: they can't be named).
   */
  async fromGoogleSignIn(b: {
    userId: string;
    accountKey: string;
    email: string;
    bytes: Buffer;
    replace?: string;
  }): Promise<
    | { outcome: "added" | "updated"; credential: CredentialSummary }
    | { duplicate: string; addedBy?: string | null }
    | { mismatch: true }
  > {
    const viewer: Viewer = { kind: "human", userId: b.userId };
    const duplicate = async (r: typeof schema.credentials.$inferSelect) =>
      r.createdBy !== null && r.createdBy === b.userId
        ? { duplicate: r.name }
        : {
            duplicate: r.name,
            addedBy:
              r.createdBy === null
                ? null
                : ((await adderNames(this.d.db, [r.createdBy])).get(r.createdBy) ?? null),
          };
    const byAccount = async () => {
      const [r] = await this.d.db
        .select()
        .from(schema.credentials)
        .where(
          and(
            eq(schema.credentials.harness, "antigravity"),
            eq(schema.credentials.accountKey, b.accountKey),
          ),
        );
      return r;
    };
    if (b.replace !== undefined) {
      const row = await this.rowByName(b.replace);
      if (row.harness !== "antigravity" || row.kind !== "google")
        throw new ApiError(409, "credential_not_google", `${row.name} isn't a Google sign-in.`);
      assertSignInAgainAllowed(row, b.userId);
      if (row.accountKey !== b.accountKey) return { mismatch: true };
      const credential = await this.writeFresh(row.id, { expiresAt: null }, viewer, {
        account: {
          key: b.accountKey,
          kind: "google",
          save: () => this.d.agyAccounts.save(b.accountKey, b.bytes),
        },
      });
      return { outcome: "updated", credential };
    }
    const own = await byAccount();
    if (own) return duplicate(own);
    await this.d.agyAccounts.save(b.accountKey, b.bytes);
    const base = googleName(b.email);
    for (let attempt = 0; ; attempt++) {
      const name = await this.freeName(base, "-");
      try {
        const [row] = await this.d.db
          .insert(schema.credentials)
          .values({
            id: randomUUID(),
            name,
            harness: "antigravity",
            kind: "google",
            valueEnc: null,
            accountKey: b.accountKey,
            lastVerifiedAt: this.d.now(),
            createdBy: b.userId,
          })
          .returning();
        if (!row) throw new Error("credential insert returned no row");
        await this.googleSignedIn();
        return { outcome: "added", credential: await this.summarize(row, viewer) };
      } catch (err) {
        if (!pgCode(err, "23505")) {
          if (!(await byAccount())) await this.d.agyAccounts.remove(b.accountKey);
          throw err;
        }
        // A concurrent sign-in of this same account got there first: it is the credential.
        const raced = await byAccount();
        if (raced) return duplicate(raced);
        if (attempt < 5) continue; // the default name was taken meanwhile
        await this.d.agyAccounts.remove(b.accountKey);
        throw credentialExists(name);
      }
    }
  }

  /** A failure is logged, never the sign-in's: the next change and the next start of the server write the lists. */
  private async googleSignedIn(): Promise<void> {
    try {
      await this.d.onGoogleSignedIn?.();
    } catch (err) {
      this.d.log?.warn({ err }, "writing the accounts' lists after a Google sign-in failed");
    }
  }

  private async freeName(base: string, sep = " "): Promise<string> {
    for (let n = 1; ; n++) {
      const name = n === 1 ? base : `${base.slice(0, MAX_NAME - String(n).length - 1)}${sep}${n}`;
      if (!(await this.nameTaken(name))) return name;
    }
  }

  private notFoundById() {
    return new ApiError(404, "credential_not_found", MSG.credentialDeleted);
  }

  async reverify(name: string, viewer: Viewer): Promise<CredentialSummary> {
    const row = await this.rowByName(name);
    let value: string;
    // A Google sign-in is checked by its account (spec §16 S3: `agy login --status` on its token file).
    if (row.kind === "google" && row.accountKey) value = row.accountKey;
    // A ChatGPT sign-in has no stored value to check; Codex refreshes its own file.
    else if (row.valueEnc === null) return this.summarize(row, viewer);
    else
      try {
        value = this.d.vault.open(row.valueEnc, aad(row.id));
      } catch (err) {
        if (err instanceof VaultError)
          throw new ApiError(
            409,
            "credential_undecryptable",
            `Can't decrypt credential ${row.name}. Was BROWNIE_SECRET_KEY changed?`,
          );
        throw err;
      }
    const r = await this.d.harnesses.get(row.harness).verifyCredential(row.kind, value);
    // The account's file was refused: the person is told it couldn't be checked, and the credential stays as it was.
    if (!r.ok && r.refused) this.assertVerified(r);
    // A lost Google sign-in (marked by its `lastError`, as ChatGPT's is) is marked by `SignInLost`, under the account's
    // lock and only while its token file is still the one the check found lost: a Sign in again landing meanwhile is
    // never marked. It tells people the way a refusal does (its agents' count and the one Inbox item).
    if (
      !r.ok &&
      r.kind === "rejected" &&
      r.message === GOOGLE_SIGN_IN_LOST &&
      row.kind === "google" &&
      row.accountKey &&
      this.d.signInLost
    ) {
      await this.d.signInLost
        .raise("google", row.accountKey, { etag: r.accountEtag })
        .catch((err: unknown) =>
          this.d.log?.warn(
            { err },
            "could not mark the Google sign-in lost or raise its Inbox item",
          ),
        );
      const [now] = await this.d.db
        .select()
        .from(schema.credentials)
        .where(eq(schema.credentials.id, row.id));
      return this.summarize(now ?? row, viewer);
    }
    const [updated] = await this.d.db
      .update(schema.credentials)
      .set(
        r.ok
          ? { lastVerifiedAt: this.d.now(), lastError: null, rejectedAt: null }
          : r.kind === "rejected"
            ? { lastError: r.message, rejectedAt: this.d.now() }
            : { lastError: r.message },
      )
      .where(eq(schema.credentials.id, row.id))
      .returning();
    return this.summarize(updated ?? row, viewer);
  }

  async remove(name: string, viewer: Viewer, actor: Actor): Promise<void> {
    const row = await this.rowByName(name);
    const busy = await this.inUse(row.name, viewer);
    if (busy) throw busy;
    await this.d.db.transaction(async (tx) => {
      await tx.delete(schema.credentials).where(eq(schema.credentials.id, row.id));
      // Its expiry notice, a lost sign-in's item and their inbox items cascade away with it.
      if (row.expiryNotifiedAt || row.rejectedAt) this.d.inbox.changed(tx, "all");
    });
    await this.d.actions?.emit(actor, {
      verb: "credential_removed",
      subjectKind: "credential",
      subject: row.name,
    });
    if (row.harness === "codex" && row.accountKey) {
      // The row is gone either way: a folder that can't be removed is logged (no ids) and left for the next sweep.
      try {
        await this.d.accounts.remove(row.accountKey);
      } catch {
        this.d.log?.warn({}, "removing a deleted credential's ChatGPT sign-in files failed");
      }
    }
    if (row.harness === "antigravity" && row.kind === "google" && row.accountKey) {
      try {
        await this.d.agyAccounts.remove(row.accountKey);
      } catch {
        this.d.log?.warn({}, "removing a deleted credential's Google sign-in files failed");
      }
    }
  }
}
