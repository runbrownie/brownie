import { randomUUID } from "node:crypto";
import { type Db, onCommit, schema } from "@brownie/db";
import {
  type AccessBlocker,
  type AccessCapability,
  type Actor,
  type AnswerBody,
  blockerLine,
  browserUnsupportedMessage,
  capabilityName,
  type DeclineBody,
  type FormField,
  type FormRequestState,
  type FormRequestView,
  looksSecret,
  type RequestAccessArgs,
  type RequestFormArgs,
  type SysboxSupport,
  secretDisplayNameSchema,
  secretKeyFor,
  type UnsupportedReason,
} from "@brownie/shared";
import { mentionOf } from "@brownie/shared/mentions";
import { and, asc, count, eq, inArray, sql } from "drizzle-orm";
import type { ConfigService, HumanActor } from "../agents/config-service.ts";
import type { EventBus } from "../agents/event-bus.ts";
import type { EventStore, Exec } from "../agents/event-store.ts";
import { notices } from "../agents/notices.ts";
import type { AgentRuntimes } from "../agents/runtimes.ts";
import { ApiError } from "../errors.ts";
import type { InboxStore } from "../inbox/inbox-store.ts";
import { resolveAgentArg } from "../principals/principal-args.ts";
import type { AgentRecord } from "../principals/principal-store.ts";
import type { Viewer } from "../principals/viewer.ts";
import type { SecretService } from "../secrets/secret-service.ts";
import type { TaskStore } from "../tasks/task-store.ts";
import { answeredNotice, type CheckedAnswer, checkAnswers } from "./answers.ts";
import { dueAt, effective, formViewColumns, formViews, overdue } from "./form-view.ts";

const { formRequests, users, principals, secrets, agents: agentRows } = schema;
type StoredAnswer = NonNullable<(typeof formRequests.$inferSelect)["answers"]>[string];

/** Requests one sweep expires at most; the rest wait for the next tick. */
const SWEEP_BATCH = 100;

/** Spec §9.4: anyone but the addressee gets exactly what a missing id gets. */
const notFound = () => new ApiError(404, "form_request_not_found", "No such form request.");

/** Spec §9.4: a request that's no longer open, with its true state. */
export const notOpen = (state: FormRequestState, resolvedAt: string) =>
  new ApiError(409, "not_open", "This request is no longer open.", { state, resolvedAt });

/** Spec §9.1 (exact): a secret field whose receiver would be a spawned agent. */
export const SPAWNED_RECEIVER =
  "A spawned agent can't receive a secret; name a persistent agent with for.";
/** Open requests one agent may hold; agents can't withdraw, so it frees up on an answer or after the 24 hours. */
const OPEN_CAP = 10;
export const TOO_MANY_OPEN = `You already have ${OPEN_CAP} open requests. Wait for an answer, or for one to expire after 24 hours.`;
export const NO_HUMAN_UP = "There's no person up your reporting line to ask.";
/** An archived or terminated requester, in the words the other tools refuse an ended agent with. */
export const REQUESTER_ENDED = "You can't request forms: you were terminated.";

/** `request_form` refused: the message is the tool error the agent reads. */
export class FormRefusedError extends Error {}

/** Spec §4 (exact): a spawned caller can't get a capability; it asks its spawner. */
export const SPAWNED_ACCESS =
  "Spawned agents can't get Docker inside or the Browser; ask your spawner to request it, then spawn again.";
/** Spec §4: the capability's setting is on in the saved config; the running process may not have it yet. */
export const alreadyOn = (c: AccessCapability, pendingRestart: boolean) =>
  `${c === "browser" ? "Your browser" : "Docker inside"} is already on.${pendingRestart ? " It applies at your next restart, when you're idle." : ""}`;
/** A Chief of Staff's setting for `c` is built in (config-service's `assertChiefUnlocked`), so approving could never succeed. */
export const chiefBuiltInAccess = (c: AccessCapability): string =>
  c === "browser"
    ? "Your Browser setting is built in to a Chief of Staff and can't change."
    : "Your Docker inside setting is built in to a Chief of Staff and can't change.";
/** Spec §4 (exact): an open request for the capability exists. */
export const alreadyAsked = (c: AccessCapability, id: string) =>
  `You already asked for ${c === "browser" ? "the Browser" : "Docker inside"}; wait for the answer (request ${id}).`;
/** Spec §4 (Docker, PR 3): the caller already runs on this machine, so Docker is there already. */
export const LOCAL_HAS_DOCKER = "You already have Docker: you run on this machine.";
/** Spec §4 (Docker, PR 3): no Sysbox on the host. */
export const NO_SYSBOX =
  "This server can't run Docker inside agents: Sysbox isn't installed. Ask a human to install it.";
/** Spec §4: an archived or terminated requester asking for access, in the words of `REQUESTER_ENDED`. */
export const ACCESS_ENDED = "You can't request access: you were terminated.";

/**
 * What `request_access` checks about Brownie and the agent (spec §4), built after this service, so read when used.
 */
export type AccessDeps = {
  /** Whether the capability's setting is on in the agent's saved config (agent.yaml), by its ref. */
  settingOn(ref: string, c: AccessCapability): Promise<boolean>;
  /** Whether the running process started with the capability on; undefined when there is no running process. */
  startedWith(agentId: string, c: AccessCapability): boolean | undefined;
  /** Whether the agent's runner can run the built-in browser (spec §4.5, Q2; runners spec §11), by the agent's ref. */
  browserSupport(
    ref: string,
  ): Promise<{ ok: true } | { ok: false; reason: UnsupportedReason; runner?: string | undefined }>;
  /** Whether this host's Docker lists Sysbox (spec §4, PR 3): Docker inside needs it present. */
  sysbox(): Promise<SysboxSupport>;
  /**
   * The `sandboxed` capability of the agent's runner of record, which decides Docker inside (PR 3): an agent outside a
   * sandbox already reaches its machine's Docker. Undefined when the runner can't be read or isn't a live runner.
   */
  sandboxedOf(ref: string): Promise<boolean | undefined>;
};

/** A form's title; an access request has none (its notices word the capability themselves, spec §5.5). */
const headingOf = (r: { title: string | null }) => r.title ?? "";

type FormDeps = {
  db: Db;
  tasks: Pick<TaskStore, "firstHumanUp" | "managerChain">;
  /** The request's Inbox item, written in its transaction (spec §9.3), and resolved in the answer's. */
  inbox: Pick<InboxStore, "createHumanMessage" | "resolveMessage" | "changed">;
  /** The addressee's `chat_changed`, after the commit. */
  bus: Pick<EventBus, "publishToUser">;
  /** A listener's failure after the commit (the request stands). */
  log: { error: (o: object, msg: string) => void };
  clock: () => Date;
  /**
   * What answering writes through (spec §9.6), and how the requester's notices (answered, declined, expired) are
   * stored and delivered; built after this service, so read when used.
   */
  answering?: () => {
    secrets: Pick<SecretService, "createProvided" | "replaceProvided">;
    configs: Pick<ConfigService, "grantingSecrets" | "settingCapability">;
    store: Pick<EventStore, "insertNotice" | "pendingRow">;
    runtimes: Pick<AgentRuntimes, "deliver" | "get">;
  };
  /** What `request_access` checks (spec §4); built after this service, so read when used. */
  access?: () => AccessDeps;
};

/** The guard line (spec §9.5) for a text field whose name or label reads like a secret. It never blocks. */
export const guardWarning = (name: string) =>
  `Field ${name} looks like a secret; ask for it as type secret.`;

/**
 * Chief of Staff spec §9: form requests. An agent asks the first human up its reporting line for details; only that
 * human (the addressee) can answer or decline. No secret value exists at request time.
 */
export class FormService {
  constructor(private readonly d: FormDeps) {}

  /**
   * `request_form` (spec §9.1): stores one open request addressed to `firstHumanUp(caller)` (for a Chief of Staff, its
   * owner). Each secret field's receiver (`for`, default the requester) is resolved with `viewer`: the requester, a
   * direct or indirect report, a spawned requester's spawner, or for a Chief of Staff any agent its owner can see. It
   * must be a persistent, live agent. Refusals name only what the caller wrote, so an agent it can't see reads as one
   * that isn't its report. Duplicate field names (so a duplicate secret `(for, name)`) are the args schema's refusal.
   * `warnings` holds the guard line for each text field that looks like a secret.
   *
   * Spec §9.3: in the same transaction, one `form_requested` notice from the requester to the addressee (their Inbox
   * item; not a chat message, so never an unread chat), its id written back as the request's `message_id`. Its body
   * names only the requester: the title, reason and labels never leave the request row. The addressee alone is told
   * (`inbox_changed`, and `chat_changed` for its thread with the requester).
   */
  async request(
    caller: AgentRecord,
    args: RequestFormArgs,
    viewer: Viewer,
  ): Promise<{ id: string; addressee: string; warnings: string[] }> {
    const userId = await this.d.tasks.firstHumanUp(this.d.db, caller.id);
    const [human] = userId
      ? await this.d.db.select({ name: users.name }).from(users).where(eq(users.id, userId))
      : [];
    if (!userId || !human) throw new FormRefusedError(NO_HUMAN_UP);
    const fields: FormField[] = [];
    for (const f of args.fields) {
      if (f.type !== "secret") {
        fields.push(f);
        continue;
      }
      const receiver = await this.receiver(caller, f.for, viewer);
      const { for: _written, ...rest } = f;
      fields.push(receiver === caller.ref ? rest : { ...rest, for: receiver });
    }
    const id = randomUUID();
    await this.d.db.transaction(async (tx) => {
      // The requester's row, shared: an archive or terminate (which lock it, then withdraw its open requests) either
      // committed before, and this refuses, or waits for this request and withdraws it. Never an open request left
      // behind by an ended agent.
      const [me] = await tx
        .select({ archivedAt: agentRows.archivedAt, terminatedAt: agentRows.terminatedAt })
        .from(agentRows)
        .where(eq(agentRows.id, caller.id))
        .for("share");
      if (!me || me.archivedAt || me.terminatedAt) throw new FormRefusedError(REQUESTER_ENDED);
      // A rare overshoot from concurrent calls is accepted, so the cap takes no lock. An overdue request the sweep
      // hasn't reached yet (spec §9.7: created_at + 24h) doesn't count.
      const [open] = await tx
        .select({ n: count() })
        .from(formRequests)
        .where(
          and(
            eq(formRequests.agentId, caller.id),
            eq(formRequests.state, "open"),
            sql`not ${overdue}`,
          ),
        );
      if ((open?.n ?? 0) >= OPEN_CAP) throw new FormRefusedError(TOO_MANY_OPEN);
      await tx.insert(formRequests).values({
        id,
        agentId: caller.id,
        userId,
        title: args.title,
        reason: args.reason,
        fields,
        // The database's clock, the one that decides its 24 hours (spec §9.7), not the app's.
        createdAt: sql`now()`,
      });
      await this.notifyAddressee(
        tx,
        caller,
        userId,
        id,
        `${mentionOf(caller.ref)} asked you for some details.`,
      );
    });
    const warnings = args.fields
      .filter((f) => f.type === "text" && (looksSecret(f.name) || looksSecret(f.label)))
      .map((f) => guardWarning(f.name));
    return { id, addressee: human.name, warnings };
  }

  /**
   * `request_access` (spec §4, §5.2): stores one open access request for `args.capability`, addressed to
   * `firstHumanUp(caller)` (for a Chief of Staff, its owner), with its Inbox item as `request` does. The refusals of
   * spec §4 come in order: a spawned caller; an ended one; the setting already on (in the saved config, and a note when
   * the running process started without it); then in the transaction, an open request for the capability (the unique
   * index backs it under a race), the browser can't run here, no human up, and the open cap. Nothing is stored on a
   * refusal.
   */
  async requestAccess(
    caller: AgentRecord,
    args: RequestAccessArgs,
  ): Promise<{ id: string; addressee: string }> {
    const access = this.d.access?.();
    if (!access) throw new Error("FormService.requestAccess: access checks aren't wired");
    const c = args.capability;
    if (caller.kind === "ephemeral") throw new FormRefusedError(SPAWNED_ACCESS);
    if (caller.archivedAt || caller.terminatedAt) throw new FormRefusedError(ACCESS_ENDED);
    if (caller.chiefOfStaff) throw new FormRefusedError(chiefBuiltInAccess(c));
    if (await access.settingOn(caller.ref, c))
      throw new FormRefusedError(alreadyOn(c, access.startedWith(caller.id, c) === false));
    const id = randomUUID();
    try {
      const addressee = await this.d.db.transaction(async (tx) => {
        const [me] = await tx
          .select({ archivedAt: agentRows.archivedAt, terminatedAt: agentRows.terminatedAt })
          .from(agentRows)
          .where(eq(agentRows.id, caller.id))
          .for("share");
        if (!me || me.archivedAt || me.terminatedAt) throw new FormRefusedError(ACCESS_ENDED);
        // Past its 24 hours the earlier request is `expired` to its addressee (spec §9.7): asking again works at once
        // (spec §4), so it is resolved as the sweep would (no notice: the agent is asking right now) before the check.
        await this.expireOverdueAccess(tx, caller.id, c);
        const [open] = await tx
          .select({ id: formRequests.id })
          .from(formRequests)
          .where(
            and(
              eq(formRequests.agentId, caller.id),
              eq(formRequests.kind, "access"),
              eq(formRequests.capability, c),
              eq(formRequests.state, "open"),
            ),
          );
        if (open) throw new FormRefusedError(alreadyAsked(c, open.id));
        if (c === "browser") {
          const support = await access.browserSupport(caller.ref);
          if (!support.ok)
            throw new FormRefusedError(
              `${browserUnsupportedMessage(support.reason, support.runner)} Ask a human.`,
            );
        } else {
          const refused = await dockerBlocker(access, caller.ref);
          if (refused === "unsandboxed") throw new FormRefusedError(LOCAL_HAS_DOCKER);
          if (refused === "no_sysbox") throw new FormRefusedError(NO_SYSBOX);
        }
        const userId = await this.d.tasks.firstHumanUp(tx, caller.id);
        const [human] = userId
          ? await tx.select({ name: users.name }).from(users).where(eq(users.id, userId))
          : [];
        if (!userId || !human) throw new FormRefusedError(NO_HUMAN_UP);
        // The same cap as a form's: access requests count toward it (spec §4).
        const [n] = await tx
          .select({ n: count() })
          .from(formRequests)
          .where(
            and(
              eq(formRequests.agentId, caller.id),
              eq(formRequests.state, "open"),
              sql`not ${overdue}`,
            ),
          );
        if ((n?.n ?? 0) >= OPEN_CAP) throw new FormRefusedError(TOO_MANY_OPEN);
        await tx.insert(formRequests).values({
          id,
          agentId: caller.id,
          userId,
          kind: "access",
          capability: c,
          title: null,
          reason: args.reason,
          fields: [],
          createdAt: sql`now()`,
        });
        await this.notifyAddressee(
          tx,
          caller,
          userId,
          id,
          `${mentionOf(caller.ref)} asked you for ${capabilityName(c)}.`,
        );
        return human.name;
      });
      return { id, addressee };
    } catch (err) {
      // The unique index saw an open request for this capability that the read above missed (a race).
      if (!isOpenAccessRace(err)) throw err;
      const [open] = await this.d.db
        .select({ id: formRequests.id })
        .from(formRequests)
        .where(
          and(
            eq(formRequests.agentId, caller.id),
            eq(formRequests.kind, "access"),
            eq(formRequests.capability, c),
            eq(formRequests.state, "open"),
          ),
        );
      // The winner may have been answered already; then there is no open request to name, so the error stands.
      if (!open) throw err;
      throw new FormRefusedError(alreadyAsked(c, open.id));
    }
  }

  /** In `tx`: the agent's overdue open requests for `c` (the sweep hasn't reached them) become `expired`, as the sweep stores them. */
  private async expireOverdueAccess(tx: Exec, agentId: string, c: AccessCapability): Promise<void> {
    const rows = await tx
      .select({
        id: formRequests.id,
        userId: formRequests.userId,
        messageId: formRequests.messageId,
        agentRef: principals.ref,
      })
      .from(formRequests)
      .innerJoin(principals, eq(principals.id, formRequests.agentId))
      .where(
        and(
          eq(formRequests.agentId, agentId),
          eq(formRequests.kind, "access"),
          eq(formRequests.capability, c),
          overdue,
        ),
      )
      .orderBy(asc(formRequests.id))
      .for("update", { of: formRequests });
    if (!rows.length) return;
    await tx
      .update(formRequests)
      .set({ state: "expired", resolvedAt: dueAt, resolvedBy: null })
      .where(
        inArray(
          formRequests.id,
          rows.map((r) => r.id),
        ),
      );
    const now = this.d.clock();
    for (const row of rows) await this.resolved(tx, row, now);
  }

  /**
   * Spec §5.4: the capability `c` of agent `agentId` was just turned on (any path through `ConfigChanges.apply`):
   * its open request for it, if any, becomes `answered` with `{ outcome: "already_on" }`, resolved now by `by`'s
   * principal (null for a file or kit change: Brownie), its Inbox item resolved. The agent gets no notice: the
   * `config_changed` one tells it. One already past its 24 hours is the sweep's. Nothing open: nothing written.
   */
  async resolveAlreadyOn(agentId: string, c: AccessCapability, by: Actor | null): Promise<void> {
    const resolvedBy = by
      ? by.kind === "agent"
        ? by.id
        : ((
            await this.d.db
              .select({ id: principals.id })
              .from(principals)
              .where(eq(principals.ref, by.ref))
          )[0]?.id ?? null)
      : null;
    await this.d.db.transaction(async (tx) => {
      const rows = await tx
        .select({
          id: formRequests.id,
          userId: formRequests.userId,
          messageId: formRequests.messageId,
          agentRef: principals.ref,
        })
        .from(formRequests)
        .innerJoin(principals, eq(principals.id, formRequests.agentId))
        .where(
          and(
            eq(formRequests.agentId, agentId),
            eq(formRequests.kind, "access"),
            eq(formRequests.capability, c),
            eq(formRequests.state, "open"),
            sql`not ${overdue}`,
          ),
        )
        .for("update", { of: formRequests });
      const now = this.d.clock();
      for (const row of rows) {
        await tx
          .update(formRequests)
          .set({
            state: "answered",
            answers: {
              outcome: "already_on",
            } as unknown as typeof formRequests.$inferInsert.answers,
            resolvedAt: sql`now()`,
            resolvedBy,
          })
          .where(eq(formRequests.id, row.id));
        await this.resolved(tx, row, now);
      }
    });
  }

  /**
   * Spec §9.3: in `tx`, the `form_requested` notice from `caller` to the addressee `userId` (their Inbox item, not a
   * chat message), its id written back as request `id`'s `message_id`; the addressee's chat is told after the commit.
   */
  private async notifyAddressee(
    tx: Exec,
    caller: AgentRecord,
    userId: string,
    id: string,
    body: string,
  ): Promise<void> {
    const { row } = await this.d.inbox.createHumanMessage(
      {
        kind: "system",
        fromAgentId: caller.id,
        subjectAgentId: caller.id,
        notice: "form_requested",
        formRequestId: id,
        to: { userId },
        body,
        urgent: false,
        createdAt: this.d.clock(),
      },
      tx,
    );
    await tx.update(formRequests).set({ messageId: row.id }).where(eq(formRequests.id, id));
    onCommit(tx, `chat_changed:${userId}:${caller.ref}`, () => {
      try {
        this.d.bus.publishToUser(userId, { type: "chat_changed", agent: caller.ref });
      } catch (err) {
        this.d.log.error({ err }, "publishing chat_changed failed");
      }
    });
  }

  /**
   * Spec §9.4: request `id` as its addressee `userId` reads it, with the requester's ref; a 404 for anyone else, the
   * same as for a missing id. In its effective state (`effective`): an open request past its 24 hours (spec §9.7) reads
   * `expired`, resolved at `created_at` + 24h, by the database's clock, as the answer and decline routes decide it. The
   * row itself is the sweep's to move (and its notice the sweep's to send).
   */
  async forAddressee(userId: string, id: string): Promise<FormRequestView & { agentRef: string }> {
    const [row] = await this.d.db
      .select({
        ...formViewColumns,
        agentRef: principals.ref,
        handle: principals.handle,
        agentKind: agentRows.kind,
      })
      .from(formRequests)
      .innerJoin(principals, eq(principals.id, formRequests.agentId))
      .innerJoin(agentRows, eq(agentRows.id, formRequests.agentId))
      .where(and(eq(formRequests.id, id), eq(formRequests.userId, userId)));
    if (!row) throw notFound();
    const [view] = await formViews(this.d.db, [row]);
    if (!view) throw notFound();
    // What approving would hit now (spec §5.6): only an open access request has one.
    const access = this.d.access?.();
    const refused =
      access && view.kind === "access" && view.state === "open" && view.capability
        ? await blockerOf(access, {
            capability: view.capability,
            agentKind: row.agentKind,
            ref: row.agentRef,
            handle: row.handle,
          })
        : null;
    return {
      ...view,
      blocker: refused?.blocker ?? null,
      ...(refused?.unsupported ? { unsupported: refused.unsupported } : {}),
      ...(refused?.runner ? { unsupportedRunner: refused.runner } : {}),
      agentRef: row.agentRef,
    };
  }

  /**
   * `POST /api/form-requests/:id/approve` (spec §5.3) by the addressee `user` (a 404 for anyone else, as for a missing
   * id; a 400 on a form). Under the agent's config lock and the request's row lock (so of two approves at once exactly
   * one wins and the other is a 409 `not_open`):
   * 1. a blocker is a 409 `cannot_approve` with its human line, and the request stays open;
   * 2. the setting turned on already (a file edit §5.4 missed) resolves it `already_on`, `resolved_by` null: the
   *    approver turned nothing on, and who did is unknown; nothing is written and the agent gets no notice;
   * 3. else the capability is turned on in agent.yaml as the addressee (put back if the commit fails; an agent.yaml
   *    that doesn't parse is a 409 `config_needs_repair`, the request still open), and the request is `answered` with
   *    `{ outcome: "approved" }` and its Inbox item resolved.
   * After the commit the requester's `access_approved` notice: adopted without waking when it has a process (the
   * restart `configSaved` asked for, with wake, delivers it), else delivered.
   */
  async approve(
    user: { id: string; actor: HumanActor },
    id: string,
  ): Promise<FormRequestView & { agentRef: string }> {
    const answering = this.d.answering?.();
    const access = this.d.access?.();
    if (!answering || !access) throw new Error("FormService.approve: access checks aren't wired");
    const request = await this.forAddressee(user.id, id);
    if (request.kind !== "access" || !request.capability)
      throw new ApiError(400, "not_an_access_request", NOT_ACCESS);
    if (request.state !== "open") throw notOpen(request.state, request.resolvedAt ?? "");
    const c = request.capability;
    let noticeId: string | undefined;
    let agentId = "";
    let adopted = false;
    // A running process restarts into the new setting (that restart wakes it and reads the notice first), so its
    // runtime takes the notice before the restart is asked for: else the restart could start the new process first.
    // Enqueued, never awaited: this runs under the agent's config lock, and a start job ahead of it waits on that lock.
    // The runtime's jobs run in order, so the adoption still lands before the restart `grantSaved` enqueues next.
    const adopt = async () => {
      if (!noticeId) return;
      const id = noticeId;
      try {
        const rt = await answering.runtimes.get(agentId);
        if (!rt?.hasProcess()) return;
        void rt
          .adoptNotice(id)
          .catch((err: unknown) =>
            this.d.log.error({ err, message: id }, "handing over access_approved failed"),
          );
        adopted = true;
      } catch (err) {
        this.d.log.error({ err, message: id }, "handing over access_approved failed");
      }
    };
    await answering.configs.settingCapability(
      request.agentRef,
      c,
      (set) =>
        this.d.db.transaction(async (tx) => {
          const row = await lockOpen(tx, user.id, id);
          agentId = row.agentId;
          // Already on (a file edit): nothing to refuse, whatever the host can run now (spec §5.3 step 1).
          const on = await access.settingOn(row.agentRef, c);
          const refused = await blockerOf(access, { ...row, capability: c, ref: row.agentRef }, on);
          if (refused)
            throw new ApiError(
              409,
              "cannot_approve",
              blockerLine(refused.blocker, `@${row.handle}`, refused.unsupported, refused.runner),
            );
          const turnedOn = await set(tx, { actor: user.actor, requestedBy: row.agentRef }).catch(
            (err) => {
              // A Chief of Staff's setting is built in: the request stays open, with the config's own words.
              throw err instanceof ApiError && err.status === 409 && err.code === "built_in"
                ? new ApiError(409, "cannot_approve", err.message)
                : err;
            },
          );
          await tx
            .update(formRequests)
            .set({
              state: "answered",
              // An access request's answers hold its outcome (spec §5.4), not field answers; the column's type is a form's.
              answers: {
                outcome: turnedOn ? "approved" : "already_on",
              } as unknown as typeof formRequests.$inferInsert.answers,
              resolvedAt: sql`now()`,
              resolvedBy: turnedOn ? user.id : null,
            })
            .where(eq(formRequests.id, id));
          await this.resolved(tx, row, this.d.clock());
          if (turnedOn)
            noticeId = (
              await answering.store.insertNotice(
                {
                  toAgentId: row.agentId,
                  notice: "access_approved",
                  body: notices.accessApproved({ by: mentionOf(user.actor.ref), capability: c }),
                },
                tx,
              )
            ).id;
        }),
      adopt,
    );
    // One that is asleep is woken by the notice itself.
    if (noticeId && !adopted) {
      try {
        await this.deliver(answering, noticeId, "access_approved");
      } catch (err) {
        this.d.log.error({ err, message: noticeId }, "handing over access_approved failed");
      }
    }
    return this.forAddressee(user.id, id);
  }

  /**
   * `POST /api/form-requests/:id/answer` (spec §9.4, §9.6) by the addressee `user` (a 404 for anyone else, as for a
   * missing id). All of it or none of it:
   * 1. the answers are checked (`checkAnswers`: required, choice options, answer types);
   * 2. each secret answer: `existing` must name a secret that exists and touches no value; `new` creates the secret
   *    `secretKeyFor(name)` (display name from the label) or replaces that key's value, `provided_by` the addressee;
   * 3. each secret is granted to its receiver's agent.yaml as `<name>: <key>` (`ConfigService.grantingSecrets`, as the
   *    addressee; nothing written when already granted so);
   * 4. the request becomes `answered` (`provided` when every field is a secret) with its answers (a secret's as its
   *    mode and key, never a value), and its Inbox item is resolved;
   * 5. the requester gets a `form_answered` notice (`answeredNotice`).
   * The rows are one transaction, which checks the request is still open (locked, so of two answers at once exactly one
   * wins and the other is a 409 `not_open`) and not past its 24 hours by the database's clock. The agent.yaml writes
   * happen inside it after the secret rows, under each receiver's config lock, and are put back if it fails. Only once
   * it has committed: the restarts (a replaced value's users, the grants' own), the notice's delivery and the frames.
   * A secret value goes only into the vault: never a row, notice, log line, error or response.
   */
  async answer(
    user: { id: string; actor: HumanActor },
    id: string,
    body: AnswerBody,
  ): Promise<FormRequestView & { agentRef: string }> {
    const answering = this.d.answering?.();
    if (!answering) throw new Error("FormService.answer: answering isn't wired");
    const request = await this.forAddressee(user.id, id);
    if (request.kind === "access") throw new ApiError(400, "not_a_form", NOT_FORM);
    if (request.state !== "open") throw notOpen(request.state, request.resolvedAt ?? "");
    const checked = checkAnswers(request.fields, body.answers, request.agentRef);
    const given = checked.filter(
      (
        c,
      ): c is Extract<CheckedAnswer, { receiver: string }> & {
        answer: NonNullable<Extract<CheckedAnswer, { receiver: string }>["answer"]>;
      } => "receiver" in c && c.answer !== null,
    );
    const afterCommit: (() => Promise<void>)[] = [];
    let noticeId = "";
    await answering.configs.grantingSecrets(
      given.map((c) => c.receiver),
      (grantSecret) =>
        this.d.db.transaction(async (tx) => {
          const row = await lockOpen(tx, user.id, id);

          const keyOf = (c: (typeof given)[number]) =>
            c.answer.mode === "existing" ? c.answer.key : secretKeyFor(c.field.name);
          const keys = new Map<string, string>();
          // In key order, never field order: two answers writing the same secrets lock their rows in one order, so
          // they can't deadlock.
          const byKey = [...given].sort((x, y) =>
            keyOf(x) < keyOf(y) ? -1 : keyOf(x) > keyOf(y) ? 1 : 0,
          );
          for (const c of byKey) {
            const key = keyOf(c);
            const [have] = await tx
              .select({ id: secrets.id })
              .from(secrets)
              .where(eq(secrets.key, key));
            if (c.answer.mode === "existing") {
              if (!have)
                throw new ApiError(400, "validation_error", SECRET_GONE, {
                  fields: { [c.field.name]: SECRET_GONE },
                });
            } else if (have) {
              const r = await answering.secrets.replaceProvided(tx, {
                key,
                value: c.answer.value,
                providedBy: user.id,
              });
              afterCommit.push(r.afterCommit);
            } else {
              const r = await answering.secrets.createProvided(tx, {
                key,
                displayName: displayNameOf(c.field),
                value: c.answer.value,
                providedBy: user.id,
              });
              afterCommit.push(r.afterCommit);
            }
            keys.set(c.field.name, key);
          }
          for (const c of given)
            await grantSecret(tx, c.receiver, c.field.name, keys.get(c.field.name) as string, {
              formGrant: true,
              actor: user.actor,
            });

          const stored = new Map<string, StoredAnswer>();
          for (const c of checked) {
            // A secret's answer is its mode and key: its value (a new one's) goes into the vault only.
            if (c.answer === null) stored.set(c.field.name, null);
            else if ("receiver" in c)
              stored.set(c.field.name, {
                mode: c.answer.mode,
                secretKey: keys.get(c.field.name) as string,
              });
            else stored.set(c.field.name, { value: c.answer.value });
          }
          const now = this.d.clock();
          await tx
            .update(formRequests)
            .set({
              state: checked.every((c) => "receiver" in c) ? "provided" : "answered",
              answers: Object.fromEntries(stored),
              // The database's clock, as created_at is (spec §9.7).
              resolvedAt: sql`now()`,
              resolvedBy: user.id,
            })
            .where(eq(formRequests.id, id));
          await this.resolved(tx, row, now);
          const notice = await answering.store.insertNotice(
            {
              toAgentId: row.agentId,
              notice: "form_answered",
              body: answeredNotice({
                by: mentionOf(user.actor.ref),
                title: headingOf(request),
                requestId: id,
                requesterRef: request.agentRef,
                answers: checked,
              }),
            },
            tx,
          );
          noticeId = notice.id;
        }),
    );
    // Committed: what follows never undoes the answer, so a failure is logged.
    for (const run of afterCommit)
      await run().catch((err: unknown) =>
        this.d.log.error({ err }, "restarting after a form's secret failed"),
      );
    await this.deliver(answering, noticeId, "form_answered");
    return this.forAddressee(user.id, id);
  }

  /**
   * `POST /api/form-requests/:id/decline` (spec §9.4, §9.7) by the addressee `user` (a 404 for anyone else, as for a
   * missing id). Under the request's row lock, so an answer and a decline at once resolve it exactly once: a request
   * that's no longer open, or past its 24 hours by the database's clock, is a 409 `not_open` with its effective state.
   * It becomes `declined` with the note (trimmed; only whitespace is none), its Inbox item resolved, and the requester
   * gets a `form_declined` notice quoting the note word for word, delivered after the commit.
   */
  async decline(
    user: { id: string; actor: Extract<Actor, { kind: "human" }> },
    id: string,
    body: DeclineBody,
  ): Promise<FormRequestView & { agentRef: string }> {
    const answering = this.d.answering?.();
    if (!answering) throw new Error("FormService.decline: answering isn't wired");
    const note = body.note?.trim() || null;
    const noticeId = await this.d.db.transaction(async (tx) => {
      const row = await lockOpen(tx, user.id, id);
      const now = this.d.clock();
      await tx
        .update(formRequests)
        .set({
          state: "declined",
          declineNote: note,
          resolvedAt: sql`now()`,
          resolvedBy: user.id,
        })
        .where(eq(formRequests.id, id));
      await this.resolved(tx, row, now);
      const notice = await answering.store.insertNotice(
        {
          toAgentId: row.agentId,
          notice: "form_declined",
          body: notices.formDeclined({
            by: mentionOf(user.actor.ref),
            title: headingOf(row),
            requestId: id,
            note,
            ...(row.capability ? { capability: row.capability } : {}),
          }),
        },
        tx,
      );
      return notice.id;
    });
    await this.deliver(answering, noticeId, "form_declined");
    return this.forAddressee(user.id, id);
  }

  /**
   * Spec §9.7: the sweep, on the Scheduler tick. Up to `SWEEP_BATCH` open requests past their 24 hours by the
   * database's clock, each in its own transaction: locked `FOR UPDATE SKIP LOCKED` (one an answer or decline holds is
   * left to it, and to the next sweep) and re-checked under the lock, it becomes `expired`, resolved at `created_at` +
   * 24h, its Inbox item resolved, and the requester gets one `form_expired` notice in the same transaction (so a crash
   * leaves a row either untouched or expired with its notice, and a request is never expired twice). The notice is
   * delivered after the commit; one row's failure never stops the rest. Resolves to how many it expired.
   */
  async expireDue(): Promise<number> {
    const answering = this.d.answering?.();
    if (!answering) throw new Error("FormService.expireDue: answering isn't wired");
    const due = await this.d.db
      .select({ id: formRequests.id })
      .from(formRequests)
      .where(overdue)
      .orderBy(asc(formRequests.createdAt), asc(formRequests.id))
      .limit(SWEEP_BATCH);
    let n = 0;
    for (const { id } of due) {
      let noticeId: string | undefined;
      try {
        noticeId = await this.d.db.transaction(async (tx) => {
          const [row] = await tx
            .select({
              agentId: formRequests.agentId,
              userId: formRequests.userId,
              messageId: formRequests.messageId,
              title: formRequests.title,
              capability: formRequests.capability,
              agentRef: principals.ref,
              name: users.name,
            })
            .from(formRequests)
            .innerJoin(principals, eq(principals.id, formRequests.agentId))
            .innerJoin(users, eq(users.id, formRequests.userId))
            .where(and(eq(formRequests.id, id), overdue))
            .for("update", { of: formRequests, skipLocked: true });
          if (!row) return undefined;
          await tx
            .update(formRequests)
            .set({
              state: "expired",
              resolvedAt: dueAt,
              resolvedBy: null,
            })
            .where(eq(formRequests.id, id));
          await this.resolved(tx, row, this.d.clock());
          const notice = await answering.store.insertNotice(
            {
              toAgentId: row.agentId,
              notice: "form_expired",
              body: notices.formExpired({
                name: row.name,
                title: headingOf(row),
                requestId: id,
                ...(row.capability ? { capability: row.capability } : {}),
              }),
            },
            tx,
          );
          return notice.id;
        });
      } catch (err) {
        this.d.log.error({ err, request: id }, "expiring a form request failed");
        continue;
      }
      if (!noticeId) continue;
      n++;
      await this.deliver(answering, noticeId, "form_expired");
    }
    return n;
  }

  /**
   * Spec §9.7 (U3): in the caller's transaction, which archives or terminates requester `agentId` (and holds its agent
   * row lock): every open request of it is locked (`FOR UPDATE`, by id) and becomes `withdrawn`, resolved now by `by`
   * (who ended it; null for Brownie). One already past its 24 hours was `expired` to its addressee: it stays that,
   * resolved at `created_at` + 24h. Each Inbox item is resolved and its addressee told after the commit. No notice: the
   * requester is gone. An answered or declined request is never touched; a re-ask never withdraws.
   */
  async withdrawFor(tx: Exec, agentId: string, by: string | null): Promise<void> {
    const rows = await tx
      .select({
        id: formRequests.id,
        userId: formRequests.userId,
        messageId: formRequests.messageId,
        agentRef: principals.ref,
      })
      .from(formRequests)
      .innerJoin(principals, eq(principals.id, formRequests.agentId))
      .where(and(eq(formRequests.agentId, agentId), eq(formRequests.state, "open")))
      .orderBy(asc(formRequests.id))
      .for("update", { of: formRequests });
    if (!rows.length) return;
    const now = this.d.clock();
    await tx
      .update(formRequests)
      .set({
        state: sql`case when ${overdue} then 'expired' else 'withdrawn' end`,
        resolvedAt: sql`case when ${overdue} then ${dueAt} else now() end`,
        resolvedBy: sql`case when ${overdue} then null else ${by}::text end`,
      })
      .where(
        inArray(
          formRequests.id,
          rows.map((r) => r.id),
        ),
      );
    for (const row of rows) await this.resolved(tx, row, now);
  }

  /** In `tx`, a request just resolved: its Inbox item resolved (its addressee told), and their chat with the requester. */
  private async resolved(
    tx: Exec,
    row: { userId: string; messageId: string | null; agentRef: string },
    now: Date,
  ): Promise<void> {
    if (row.messageId) await this.d.inbox.resolveMessage(tx, row.messageId, now);
    else this.d.inbox.changed(tx, [row.userId]);
    onCommit(tx, `chat_changed:${row.userId}:${row.agentRef}`, () => {
      try {
        this.d.bus.publishToUser(row.userId, { type: "chat_changed", agent: row.agentRef });
      } catch (err) {
        this.d.log.error({ err }, "publishing chat_changed failed");
      }
    });
  }

  /** After the commit: the requester's notice delivered (it wakes the agent). A failure is logged: the request stands. */
  private async deliver(
    answering: NonNullable<ReturnType<NonNullable<FormDeps["answering"]>>>,
    noticeId: string,
    what: string,
  ): Promise<void> {
    try {
      await answering.runtimes.deliver(await answering.store.pendingRow(noticeId), "agent");
    } catch (err) {
      this.d.log.error({ err, message: noticeId }, `delivering ${what} failed`);
    }
  }

  /** The receiving agent's ref for a secret field, or a refusal (spec §9.1). */
  private async receiver(
    caller: AgentRecord,
    written: string | undefined,
    viewer: Viewer,
  ): Promise<string> {
    if (written === undefined) {
      if (caller.kind !== "persistent") throw new FormRefusedError(SPAWNED_RECEIVER);
      return caller.ref;
    }
    const anyAgent = viewer.kind === "agent" && viewer.actsFor !== null;
    const found = await resolveAgentArg(this.d.db, written, viewer);
    if (found.kind !== "agent") {
      const label =
        found.kind === "unknown_ref" ? `<@${found.ref}>` : `@${found.name.replace(/^[#@]+/, "")}`;
      throw new FormRefusedError(anyAgent ? `No agent named ${label}.` : notReport(label));
    }
    const row = found.row;
    const label = `@${found.handle}`;
    const reachable =
      row.id === caller.id ||
      anyAgent ||
      (caller.kind === "ephemeral" && caller.reportsTo === row.id) ||
      (await this.d.tasks.managerChain(this.d.db, row.id)).includes(caller.id);
    if (!reachable) throw new FormRefusedError(notReport(label));
    if (row.kind !== "persistent") throw new FormRefusedError(SPAWNED_RECEIVER);
    if (row.archivedAt)
      throw new FormRefusedError(`${label} is archived and can't receive a secret.`);
    return row.ref;
  }
}

/**
 * In `tx`: request `id` of addressee `userId`, locked `FOR UPDATE`, while it is open in its effective state. Else a 404
 * (missing, or anyone else's) or a 409 `not_open` with the effective state and resolution time (an open request past
 * its 24 hours by the database's clock is `expired`). The lock serializes every resolution (answer, decline, sweep,
 * withdrawal): the second reads the first's outcome.
 */
async function lockOpen(tx: Exec, userId: string, id: string) {
  const [row] = await tx
    .select({
      state: effective.state,
      resolved: effective.resolvedAt,
      agentId: formRequests.agentId,
      userId: formRequests.userId,
      messageId: formRequests.messageId,
      title: formRequests.title,
      capability: formRequests.capability,
      agentRef: principals.ref,
      handle: principals.handle,
      agentKind: agentRows.kind,
    })
    .from(formRequests)
    .innerJoin(principals, eq(principals.id, formRequests.agentId))
    .innerJoin(agentRows, eq(agentRows.id, formRequests.agentId))
    .where(and(eq(formRequests.id, id), eq(formRequests.userId, userId)))
    .for("update", { of: formRequests });
  if (!row) throw notFound();
  if (row.state !== "open") throw notOpen(row.state, row.resolved ?? "");
  return row;
}

/** A 23505 on the one-open-access-request-per-capability index (not any other unique violation). */
function isOpenAccessRace(e: unknown): boolean {
  for (let x = e as { code?: string; constraint_name?: string; cause?: unknown } | undefined; x; ) {
    if (x.code === "23505" && x.constraint_name === "form_requests_open_access_idx") return true;
    x = x.cause as typeof x;
  }
  return false;
}

/**
 * Why Docker inside can't be given to agent `ref` on this host (spec §4, §5.3): its runner isn't sandboxed
 * (`unsandboxed`: it already reaches its machine's Docker), or the host lists no Sysbox (`no_sysbox`, only for `absent`: an `unknown` reading never refuses). Null when none.
 */
async function dockerBlocker(
  access: AccessDeps,
  ref: string,
): Promise<"unsandboxed" | "no_sysbox" | null> {
  if ((await access.sandboxedOf(ref)) === false) return "unsandboxed";
  return (await access.sysbox()) === "absent" ? "no_sysbox" : null;
}

/** Why a human can't approve an access request right now (spec §5.3 step 1, §5.6), with the browser's reason; null when none. */
async function blockerOf(
  access: AccessDeps,
  r: {
    capability: AccessCapability;
    agentKind: string;
    ref: string;
    handle: string;
  },
  settingOn = false,
): Promise<{ blocker: AccessBlocker; unsupported?: UnsupportedReason; runner?: string } | null> {
  if (r.agentKind === "ephemeral") return { blocker: "spawned" };
  if (settingOn) return null;
  if (r.capability === "browser") {
    const support = await access.browserSupport(r.ref);
    return support.ok
      ? null
      : {
          blocker: "browser_unsupported",
          unsupported: support.reason,
          ...(support.runner ? { runner: support.runner } : {}),
        };
  }
  const refused = await dockerBlocker(access, r.ref);
  return refused ? { blocker: refused } : null;
}

/** Answering an access request, or approving a form: the card never offers it; only a direct call gets here. */
const NOT_FORM = "This is an access request: approve it or decline it.";
const NOT_ACCESS = "This is a form: answer it.";

const notReport = (label: string) => `${label} isn't you or one of your reports.`;

/** An `existing` answer names a secret deleted since the card read the feed. */
export const SECRET_GONE = "That secret no longer exists. Pick another or paste a new value.";

/** A new secret's display name: the field's label when it can be one (spec §9.6), else the env name. */
function displayNameOf(field: { name: string; label: string }): string {
  const name = secretDisplayNameSchema.safeParse(field.label.trim().slice(0, 80));
  return name.success ? name.data : field.name;
}
