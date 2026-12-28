import { randomUUID } from "node:crypto";
import { type Db, onCommit, schema } from "@brownie/db";
import {
  accessOutcomeSchema,
  HANDOFF_TTL_MS,
  type InboxItem,
  MESSAGE_KINDS,
  plainPreview,
  signInLostKind,
  taskKey,
} from "@brownie/shared";
import {
  type AnyColumn,
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  isNull,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { InvalidCursorError } from "../agents/errors.ts";
import type { EventBus } from "../agents/event-bus.ts";
import { type EventStore, type Exec, isCursorInstant } from "../agents/event-store.ts";
import { effective } from "../forms/form-view.ts";
import { hiddenOwnerLabels } from "../principals/hidden-agents.ts";
import {
  deletedFlag,
  isDeleted,
  plainHandle,
  redactedByRefs,
  shownHandle,
} from "../principals/principal-store.ts";

const {
  agents,
  credentials,
  sessionEvents,
  messages,
  inboxItems,
  tasks,
  users,
  principals,
  handoffRequests,
  loopHolds,
  formRequests,
} = schema;

type MessageRow = typeof messages.$inferSelect;

/**
 * Rows of a kind since removed stay in live databases (no data migration): they are never shown or counted. An item
 * is of a kind the schema knows (a chat `message`, or what INBOX_KINDS shows), over a message of a known kind.
 */
const ITEM_KINDS: (typeof inboxItems.$inferSelect.kind)[] = [
  "message",
  "mention",
  "task_event",
  "credential",
];
const knownRows = () =>
  and(inArray(inboxItems.kind, ITEM_KINDS), inArray(messages.kind, [...MESSAGE_KINDS]));

/** The `@brownie` notices that are requests: they wait for a person to act, not only to look. */
const REQUEST_NOTICES = ["handoff_requested", "form_requested", "loop_held"] as const;
/** How long a request that is still open stays in the default list after it was first seen. */
export const REQUEST_SEEN_TTL_MS = 3 * 24 * 60 * 60 * 1000;

/**
 * True for a request message whose request is resolved, or missing (its foreign key is null or the row is gone):
 * nothing is left to decide. Derived from each request's own state, never stored. A form reads `effective.state`, so
 * an overdue open request counts as expired. A held loop is over once resumed or when either agent is archived or
 * terminated. False for any other message.
 */
const resolvedRequest = (): SQL<boolean> => {
  const la = alias(agents, "la");
  const lb = alias(agents, "lb");
  return sql<boolean>`case ${messages.notice}
    when 'handoff_requested' then not exists (
      select 1 from ${handoffRequests}
      where ${handoffRequests.id} = ${messages.handoffRequestId} and ${handoffRequests.resolvedAt} is null)
    when 'form_requested' then not exists (
      select 1 from ${formRequests}
      where ${formRequests.id} = ${messages.formRequestId} and ${effective.state} = 'open')
    when 'loop_held' then not exists (
      select 1 from ${loopHolds}
      join ${agents} as "la" on ${la.id} = ${loopHolds.agentA}
      join ${agents} as "lb" on ${lb.id} = ${loopHolds.agentB}
      where ${loopHolds.id} = ${messages.loopHoldId} and ${loopHolds.resumedAt} is null
        and ${la.terminatedAt} is null and ${la.archivedAt} is null
        and ${lb.terminatedAt} is null and ${lb.archivedAt} is null)
    else false end`;
};

/**
 * What the default Inbox list shows at `now` (spec rules). A request: not resolved, and unread or first seen (`read_at`)
 * less than REQUEST_SEEN_TTL_MS ago. Anything else: unread.
 */
const visible = (now: Date): SQL<boolean> => {
  const seenAfter = sql`${now.toISOString()}::timestamptz - ${REQUEST_SEEN_TTL_MS / 1000} * interval '1 second'`;
  return sql<boolean>`case when ${messages.kind} = 'system' and ${inArray(messages.notice, [...REQUEST_NOTICES])}
    then not ${resolvedRequest()} and (${inboxItems.readAt} is null or ${inboxItems.readAt} > ${seenAfter})
    else ${inboxItems.readAt} is null end`;
};

/** B4 Q132: a deleted session's parent's ref (null for any other principal): where its Inbox rows open. */
const parentRefOf = (p: { id: AnyColumn; handle: AnyColumn }) =>
  sql<
    string | null
  >`case when left(${p.handle}, 1) = '~' then (select pp.ref from agents d join principals pp on pp.id = d.reports_to where d.id = ${p.id} and d.deleted_at is not null) end`;

/** How much of a message body `plainPreview` reads: generous, so a fence or link closing late still renders. */
const PREVIEW_PREFIX = 20_000;
/** One agent's unread messages to a user (I1 §6.7); the route adds the agent's summary. */
export type UnreadChat = {
  /** The agent's ref. */
  ref: string;
  unread: number;
  latest: { messageId: string; preview: string; createdAt: string; urgent: boolean };
  /** The oldest unread message from the agent. */
  firstUnreadId: string;
  /** The newest message's markdown, its first PREVIEW_PREFIX characters: the push copy's text. Never sent to the web. */
  body: string;
};
type LoopHoldInfo = NonNullable<InboxItem["loopHold"]>;
type HandoffInfo = NonNullable<InboxItem["handoff"]>;
type FormInfo = NonNullable<InboxItem["form"]>;
export interface InboxEntry {
  id: string;
  messageId: string;
  kind: InboxItem["kind"];
  read: boolean;
  from: InboxItem["from"];
  about?: InboxItem["about"];
  to: string;
  preview: string;
  urgent: boolean;
  createdAt: string;
  /** The task a mention or task event is about (its current title). */
  task?: { key: string; title: string };
  /** A task event's notice, so the UI never parses the preview. */
  fact?: "done" | "cancelled";
  /** An @brownie notice's type, so the UI never parses the preview. */
  notice?: string;
  /** The credential a `credential` item is about; `current` while its expiry notice has not been re-armed. */
  credential?: { name: string; expiresAt: string | null; current: boolean };
  /** A `loop_held` notice's hold (I8 §6.4). */
  loopHold?: InboxItem["loopHold"];
  /** A `handoff_requested` notice's request (viewport §6.3). */
  handoff?: InboxItem["handoff"];
  /** A `form_requested` notice's request (Chief of Staff spec §9.3). */
  form?: InboxItem["form"];
  /** A request notice that is not resolved: still waits for a person to act. */
  waiting?: true;
  /** The default list would not show this item now (only seen in the `all` view, or opened by id). */
  hidden?: true;
  link:
    | { kind: "session"; agentRef: string; seq?: number }
    | { kind: "task"; key: string; commentId?: string }
    | { kind: "credential"; name: string };
}

/** The Inbox (spec §7.4, §11): the human messages and their per-user items, read and marked read. */
export class InboxStore {
  constructor(
    private readonly d: {
      db: Db;
      /** The clock owner and the agent lookup `markReadFrom` uses. */
      store: Pick<EventStore, "clock" | "agentByRef">;
      /** Where `inbox_changed` goes: a person's sockets, or everyone's. */
      bus: Pick<EventBus, "publishToUser" | "publishAll">;
      log: { error: (o: object, msg: string) => void };
    },
  ) {}

  /**
   * A held loop's notice and request leave the list once either agent ends: if an open hold names `agentId`, everyone's
   * Inbox is told (as `loop-resume.ts` does), once `exec`'s transaction commits.
   */
  async changedForHoldsOf(exec: Exec, agentId: string): Promise<void> {
    const [open] = await exec
      .select({ id: loopHolds.id })
      .from(loopHolds)
      .where(
        and(
          isNull(loopHolds.resumedAt),
          or(eq(loopHolds.agentA, agentId), eq(loopHolds.agentB, agentId)),
        ),
      )
      .limit(1);
    if (open) this.changed(exec, "all");
  }

  /**
   * C1: tells the people (or everyone) that their Inbox changed, once `exec`'s transaction has committed (at once
   * outside one), once per person per transaction, and never when it rolls back. Every write here calls it; a change to
   * what an item shows that is written elsewhere (a loop hold resumed, a credential re-armed or deleted) calls it in
   * that write's transaction. A listener's failure is logged: the write has committed.
   */
  changed(exec: Exec, to: readonly string[] | "all"): void {
    const publish = (userId: string | null) => () => {
      try {
        if (userId === null) this.d.bus.publishAll({ type: "inbox_changed" });
        else this.d.bus.publishToUser(userId, { type: "inbox_changed" });
      } catch (err) {
        this.d.log.error({ err }, "publishing inbox_changed failed");
      }
    };
    if (to === "all") onCommit(exec, "inbox_changed:all", publish(null));
    else
      for (const userId of new Set(to)) onCommit(exec, `inbox_changed:${userId}`, publish(userId));
  }

  /**
   * A message (or Brownie fact) for humans: delivered at once, with one inbox item per existing user (or the one
   * addressed), in one transaction (spec §7.4); inside `tx` when given (a savepoint of the caller's transaction).
   */
  async createHumanMessage(
    m: {
      kind: "message" | "system" | "task_comment" | "task_update";
      fromAgentId?: string | null;
      /** A human author (a human's mention in a task comment). */
      fromUserId?: string;
      notice?: string;
      subjectAgentId?: string;
      /** I3: the credential a `system` notice is about. */
      subjectCredentialId?: string;
      /** The loop hold a `loop_held` notice is about (I8 §6.4). */
      loopHoldId?: string;
      /** The handoff request a `handoff_requested` notice is about (viewport spec §6.2). */
      handoffRequestId?: string;
      /** The form request a `form_requested` notice is about (Chief of Staff spec §9.3). */
      formRequestId?: string;
      taskId?: string;
      commentId?: string;
      /** The message's timestamp when it must equal another written elsewhere (the expiry check); the clock otherwise. */
      createdAt?: Date;
      /** `"all"` (every user) is for Brownie facts (`kind: "system"`) only; people are addressed by handle. */
      to: { userId: string } | "all";
      /** A `kind: "message"` row's recipient list, as principal ids. */
      recipientIds?: string[];
      /** The inbox item's kind; `message` when not given. */
      inboxKind?: "message" | "mention" | "task_event" | "credential";
      body: string;
      urgent: boolean;
      fromToolUseId?: string | null;
    },
    outer: Exec = this.d.db,
  ): Promise<{ row: MessageRow }> {
    return outer.transaction(async (tx) => {
      // Per kind, the sender columns the schema's CHECK allows, said as a sentence before the database says it.
      const authors = (m.fromAgentId ? 1 : 0) + (m.fromUserId ? 1 : 0);
      if (
        m.kind === "system"
          ? !m.subjectAgentId && !m.subjectCredentialId
          : m.kind === "message" && !m.fromAgentId
      )
        throw new Error(
          "a human message needs a sender agent; a Brownie fact needs its subject agent or credential",
        );
      if (m.kind === "message" && !m.recipientIds?.length)
        throw new Error("a human message needs its recipients");
      if (m.to === "all" && m.kind !== "system")
        throw new Error("only a Brownie fact goes to every human; address people by handle");
      if (m.kind === "task_update" && (authors > 0 || m.subjectAgentId))
        throw new Error("a task update has no sender and no subject");
      if (m.kind === "task_comment" && authors !== 1)
        throw new Error("a task comment needs exactly one author, an agent or a user");
      if ((m.kind === "task_comment" || m.kind === "task_update") && !m.taskId)
        throw new Error("a task message needs its task");
      const targets =
        m.to === "all"
          ? await tx.select({ id: users.id }).from(users).orderBy(asc(users.id))
          : [{ id: m.to.userId }];
      const userIds = targets.map((u) => u.id);
      const now = m.createdAt ?? this.d.store.clock();
      const [row] = await tx
        .insert(messages)
        .values({
          id: randomUUID(),
          kind: m.kind,
          fromId: m.fromAgentId ?? m.fromUserId ?? null,
          notice: m.notice ?? null,
          subjectAgentId: m.subjectAgentId ?? null,
          subjectCredentialId: m.subjectCredentialId ?? null,
          loopHoldId: m.loopHoldId ?? null,
          handoffRequestId: m.handoffRequestId ?? null,
          formRequestId: m.formRequestId ?? null,
          taskId: m.taskId ?? null,
          commentId: m.commentId ?? null,
          toId: m.to === "all" ? null : m.to.userId,
          toAllHumans: m.to === "all",
          recipientIds: m.kind === "message" ? (m.recipientIds ?? null) : null,
          fromToolUseId: m.fromToolUseId ?? null,
          body: m.body,
          urgent: m.urgent,
          state: "delivered",
          createdAt: now,
          deliveredAt: now,
        })
        .returning();
      if (!row) throw new Error("insert returned no row");
      if (userIds.length)
        await tx.insert(inboxItems).values(
          userIds.map((userId) => ({
            id: randomUUID(),
            userId,
            kind: m.inboxKind ?? ("message" as const),
            messageId: row.id,
            createdAt: now,
          })),
        );
      this.changed(tx, m.to === "all" ? "all" : userIds);
      return { row };
    });
  }

  /** The sender's tool-call events for several messages in one query, by message id. */
  private async senderEvents(
    rows: MessageRow[],
  ): Promise<Map<string, { agentRef: string; seq: number }>> {
    const withCall = rows.filter((m) => m.fromId && m.fromToolUseId);
    const out = new Map<string, { agentRef: string; seq: number }>();
    if (!withCall.length) return out;
    const pairs = sql.join(
      withCall.map((m) => sql`(${m.fromId}, ${m.fromToolUseId})`),
      sql`, `,
    );
    const found = await this.d.db
      .select({
        agentId: sessionEvents.agentId,
        callId: sql<string>`${sessionEvents.payload}->>'callId'`,
        seq: sessionEvents.seq,
        ref: principals.ref,
      })
      .from(sessionEvents)
      .innerJoin(principals, eq(principals.id, sessionEvents.agentId))
      .where(
        and(
          eq(sessionEvents.type, "tool_call"),
          sql`(${sessionEvents.agentId}, ${sessionEvents.payload}->>'callId') in (${pairs})`,
        ),
      )
      .orderBy(asc(sessionEvents.seq));
    for (const m of withCall) {
      const f = found.find((x) => x.agentId === m.fromId && x.callId === m.fromToolUseId);
      if (f) out.set(m.id, { agentRef: f.ref, seq: f.seq });
    }
    return out;
  }

  /** The inbox item rows (item, message and the joined names) matching `where`, unordered. */
  private inboxRows(where: SQL | undefined, now: Date) {
    const sa = alias(agents, "sa");
    const sp = alias(principals, "sp");
    const tu = alias(principals, "tu");
    const fu = alias(principals, "fu");
    return this.d.db
      .select({
        item: inboxItems,
        m: messages,
        // B4 Q117: a deleted session's stored name, bare, with its flag; Q132: its parent, which the web opens instead.
        fromHandle: plainHandle(fu),
        fromRef: fu.ref,
        fromKind: fu.kind,
        fromDeleted: isDeleted(fu),
        fromParentRef: parentRefOf(fu),
        subjectHandle: plainHandle(sp),
        subjectRef: sp.ref,
        subjectDeleted: isDeleted(sp),
        subjectParentRef: parentRefOf(sp),
        toHandle: shownHandle(tu),
        credName: credentials.name,
        credExpiresAt: credentials.expiresAt,
        credNotifiedAt: credentials.expiryNotifiedAt,
        taskNumber: tasks.number,
        taskTitle: tasks.title,
        preview: sql<string>`left(${messages.body}, 280)`,
        visible: visible(now),
        waiting: sql<boolean>`${messages.kind} = 'system' and ${inArray(messages.notice, [...REQUEST_NOTICES])} and not ${resolvedRequest()}`,
        createdAtIso: sql<string>`to_char(${inboxItems.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      })
      .from(inboxItems)
      .innerJoin(messages, eq(messages.id, inboxItems.messageId))
      .leftJoin(fu, eq(fu.id, messages.fromId))
      .leftJoin(sa, eq(sa.id, messages.subjectAgentId))
      .leftJoin(sp, eq(sp.id, messages.subjectAgentId))
      .leftJoin(tu, eq(tu.id, messages.toId))
      .leftJoin(credentials, eq(credentials.id, messages.subjectCredentialId))
      .leftJoin(tasks, eq(tasks.id, messages.taskId))
      .where(and(knownRows(), where));
  }

  /** Maps joined inbox rows to entries (sender, task, link), in order. */
  private async toEntries(
    userId: string,
    page: Awaited<ReturnType<InboxStore["inboxRows"]>>,
  ): Promise<InboxEntry[]> {
    // Vis §1: the inbox is the user's, so a Chief of Staff of someone else shows as its owner label, never its handle.
    const hidden = new Map(
      (
        await redactedByRefs(
          this.d.db,
          page.flatMap((r) => [
            ...(r.fromKind === "agent" && r.fromRef ? [r.fromRef] : []),
            ...(r.subjectRef ? [r.subjectRef] : []),
            ...(r.fromParentRef ? [r.fromParentRef] : []),
            ...(r.subjectParentRef ? [r.subjectParentRef] : []),
          ]),
          { kind: "human", userId },
        )
      ).map((p) => [p.ref, p.private] as const),
    );
    const senders = await this.senderEvents(page.map((r) => r.m));
    const holds = await this.loopHoldsOf(
      page.map((r) => r.m),
      userId,
    );
    const handoffs = await this.handoffsOf(
      page.map((r) => r.m),
      userId,
    );
    const forms = await this.formsOf(
      page.map((r) => r.m),
      userId,
    );
    const items: InboxEntry[] = [];
    for (const r of page) {
      // I3 §5.8: a credential notice is built first, so it never reaches the session link with an empty handle.
      if (r.m.subjectCredentialId && r.credName !== null) {
        items.push({
          id: r.item.id,
          messageId: r.m.id,
          kind: "credential",
          read: r.item.readAt !== null,
          from: { kind: "system" },
          to: r.m.toAllHumans ? "everyone" : `@${r.toHandle ?? ""}`,
          preview: r.preview,
          urgent: r.m.urgent,
          createdAt: r.item.createdAt.toISOString(),
          ...(r.visible ? {} : { hidden: true as const }),
          ...(r.m.notice ? { notice: r.m.notice } : {}),
          credential: {
            name: r.credName,
            expiresAt: r.credExpiresAt?.toISOString() ?? null,
            // A lost sign-in's item lives only while the sign-in is lost: signing in again deletes it.
            current:
              signInLostKind(r.m.notice) !== undefined ||
              r.credNotifiedAt?.getTime() === r.m.createdAt.getTime(),
          },
          link: { kind: "credential", name: r.credName },
        });
        continue;
      }
      // By kind and sender columns: a human-authored mention is that human, not Brownie.
      const fromSystem = !r.fromHandle || r.m.kind === "system" || r.m.kind === "task_update";
      const sender = senders.get(r.m.id);
      const fromHidden = r.fromKind === "agent" && r.fromRef ? hidden.get(r.fromRef) : undefined;
      const aboutHidden = r.subjectRef ? hidden.get(r.subjectRef) : undefined;
      const fromAgent = r.fromKind === "agent" ? r.fromRef : null;
      const agentRef =
        sender?.agentRef ?? (fromSystem ? r.subjectRef : fromAgent) ?? r.subjectRef ?? "";
      // Q132: the item's agent (its sender, or the subject of a Brownie notice) is a deleted session: the web opens its
      // parent's Chat, or nothing when the viewer can't see the parent.
      const fromItsAgent = !fromSystem && fromAgent !== null;
      const gone = fromItsAgent ? r.fromDeleted : r.subjectRef !== null && r.subjectDeleted;
      const parentRef = fromItsAgent ? r.fromParentRef : r.subjectParentRef;
      const task =
        r.taskNumber !== null && r.taskTitle !== null
          ? { key: taskKey(r.taskNumber), title: r.taskTitle }
          : undefined;
      const fact =
        r.item.kind === "task_event" && (r.m.notice === "done" || r.m.notice === "cancelled")
          ? r.m.notice
          : undefined;
      items.push({
        id: r.item.id,
        messageId: r.m.id,
        kind: r.item.kind === "message" ? "notice" : r.item.kind,
        read: r.item.readAt !== null,
        from:
          fromSystem || !r.fromHandle || !r.fromRef || !r.fromKind
            ? { kind: "system" }
            : fromHidden
              ? { kind: "agent", ref: r.fromRef, private: fromHidden }
              : {
                  kind: r.fromKind,
                  ref: r.fromRef,
                  handle: r.fromHandle,
                  ...deletedFlag(r.fromDeleted),
                },
        ...(r.subjectHandle
          ? {
              about:
                aboutHidden && r.subjectRef
                  ? { ref: r.subjectRef, private: aboutHidden }
                  : r.subjectHandle,
            }
          : {}),
        to: r.m.toAllHumans ? "everyone" : `@${r.toHandle ?? ""}`,
        preview: r.preview,
        urgent: r.m.urgent,
        createdAt: r.item.createdAt.toISOString(),
        ...(r.visible ? {} : { hidden: true as const }),
        ...(r.waiting ? { waiting: true as const } : {}),
        ...(gone
          ? {
              deleted: true as const,
              ...(parentRef && !hidden.has(parentRef) ? { parentRef } : {}),
            }
          : {}),
        ...(task ? { task } : {}),
        ...(fact ? { fact } : {}),
        ...(r.m.kind === "system" && r.m.notice ? { notice: r.m.notice } : {}),
        ...(r.m.notice === "loop_held" && r.m.loopHoldId && holds.get(r.m.loopHoldId)
          ? { loopHold: holds.get(r.m.loopHoldId) }
          : {}),
        ...(r.m.notice === "handoff_requested" &&
        r.m.handoffRequestId &&
        handoffs.get(r.m.handoffRequestId)
          ? { handoff: handoffs.get(r.m.handoffRequestId) }
          : {}),
        ...(r.m.notice === "form_requested" && r.m.formRequestId && forms.get(r.m.formRequestId)
          ? { form: forms.get(r.m.formRequestId) }
          : {}),
        link:
          task && r.item.kind !== "message"
            ? {
                kind: "task",
                key: task.key,
                ...(r.item.kind === "mention" && r.m.commentId ? { commentId: r.m.commentId } : {}),
              }
            : {
                kind: "session",
                agentRef,
                ...(sender && !hidden.has(sender.agentRef) ? { seq: sender.seq } : {}),
              },
      });
    }
    return items;
  }

  /**
   * Viewport §6.3: the request each `handoff_requested` notice is about, with its state. The state comes from the
   * `handoff_requests` row only: a `viewport_handback` row (a `stop_failed` one is stored-only, a `cancelled` one
   * leaves the request open) never decides it.
   */
  private async handoffsOf(ms: MessageRow[], userId: string): Promise<Map<string, HandoffInfo>> {
    const ids = [
      ...new Set(
        ms.flatMap((m) =>
          m.notice === "handoff_requested" && m.handoffRequestId ? [m.handoffRequestId] : [],
        ),
      ),
    ];
    const out = new Map<string, HandoffInfo>();
    if (!ids.length) return out;
    const rb = alias(principals, "hb");
    const rows = await this.d.db
      .select({
        id: handoffRequests.id,
        reason: handoffRequests.reason,
        createdAt: handoffRequests.createdAt,
        updatedAt: handoffRequests.updatedAt,
        resolvedAt: handoffRequests.resolvedAt,
        resolution: handoffRequests.resolution,
        byRef: rb.ref,
        byHandle: rb.handle,
        byId: handoffRequests.resolvedBy,
      })
      .from(handoffRequests)
      .leftJoin(rb, eq(rb.id, handoffRequests.resolvedBy))
      .where(inArray(handoffRequests.id, ids));
    // A Chief of Staff of someone else resolved it (a later request of its own replaced this one): unnamed.
    const hiddenBy = await hiddenOwnerLabels(
      this.d.db,
      { kind: "human", userId },
      rows.flatMap((r) => (r.byId ? [r.byId] : [])),
    );
    for (const r of rows)
      out.set(r.id, {
        id: r.id,
        reason: r.reason,
        state: !r.resolvedAt
          ? "open"
          : r.resolution === "handed_back"
            ? "handed_back"
            : r.resolution === "replaced"
              ? "replaced"
              : r.resolution === "expired"
                ? "expired"
                : "ended",
        ...(r.resolvedAt && r.byRef && r.byHandle && !(r.byId && hiddenBy.has(r.byId))
          ? { resolvedBy: { ref: r.byRef, handle: r.byHandle } }
          : {}),
        at: (r.resolvedAt ?? r.createdAt).toISOString(),
        // Browser spec §11: a same-person update, and the derived deadline while open.
        ...(r.updatedAt ? { updatedAt: r.updatedAt.toISOString() } : {}),
        ...(r.resolvedAt
          ? {}
          : {
              expiresAt: new Date(
                (r.updatedAt ?? r.createdAt).getTime() + HANDOFF_TTL_MS,
              ).toISOString(),
            }),
      });
    return out;
  }

  /**
   * Chief of Staff spec §9.3: the request each `form_requested` notice is about, with its effective state (an overdue
   * open one reads expired, so it no longer notifies) and counts. Only a request addressed to `userId` is read: its
   * title is the agent's text, for its addressee alone.
   */
  private async formsOf(ms: MessageRow[], userId: string): Promise<Map<string, FormInfo>> {
    const ids = [
      ...new Set(
        ms.flatMap((m) =>
          m.notice === "form_requested" && m.formRequestId ? [m.formRequestId] : [],
        ),
      ),
    ];
    const out = new Map<string, FormInfo>();
    if (!ids.length) return out;
    const rows = await this.d.db
      .select({
        id: formRequests.id,
        kind: formRequests.kind,
        capability: formRequests.capability,
        state: effective.state,
        title: formRequests.title,
        fields: formRequests.fields,
        reason: formRequests.reason,
        answers: formRequests.answers,
        resolvedAt: effective.resolvedAt,
        projectName: formRequests.projectName,
      })
      .from(formRequests)
      .where(and(inArray(formRequests.id, ids), eq(formRequests.userId, userId)));
    for (const r of rows)
      out.set(r.id, {
        id: r.id,
        kind: r.kind,
        capability: r.capability,
        state: r.state,
        title: r.title,
        fieldCount: r.fields.length,
        secretFieldCount: r.fields.filter((f) => f.type === "secret").length,
        resolvedAt: r.resolvedAt,
        // Spec §5.6: an access request's outcome and the agent's reason, for the row.
        outcome:
          r.kind === "access"
            ? (accessOutcomeSchema.safeParse(r.answers?.outcome).data ?? null)
            : null,
        reason: r.kind === "access" ? r.reason : null,
        projectName: r.projectName,
      });
    return out;
  }

  /** I8 §6.4: the hold each `loop_held` notice is about, with its agents' live status and its rows' counts. */
  private async loopHoldsOf(ms: MessageRow[], userId: string): Promise<Map<string, LoopHoldInfo>> {
    const ids = [
      ...new Set(
        ms.flatMap((m) => (m.notice === "loop_held" && m.loopHoldId ? [m.loopHoldId] : [])),
      ),
    ];
    const out = new Map<string, LoopHoldInfo>();
    if (!ids.length) return out;
    const aa = alias(agents, "aa");
    const ab = alias(agents, "ab");
    const pa = alias(principals, "pa");
    const pb = alias(principals, "pb");
    const rb = alias(principals, "rb");
    const rows = await this.d.db
      .select({
        id: loopHolds.id,
        aId: aa.id,
        bId: ab.id,
        aRef: pa.ref,
        aHandle: pa.handle,
        aEnded: sql<
          string | null
        >`case when ${aa.terminatedAt} is not null then 'terminated' when ${aa.archivedAt} is not null then 'archived' end`,
        bRef: pb.ref,
        bHandle: pb.handle,
        bEnded: sql<
          string | null
        >`case when ${ab.terminatedAt} is not null then 'terminated' when ${ab.archivedAt} is not null then 'archived' end`,
        resumedAt: loopHolds.resumedAt,
        resumedByRef: rb.ref,
        resumedByHandle: rb.handle,
        waiting: sql<number>`(select count(*)::int from messages m where m.loop_hold_id = ${loopHolds.id} and m.state = 'loop_held')`,
        sentOn: sql<number>`(select count(*)::int from messages m where m.loop_hold_id = ${loopHolds.id} and m.kind <> 'system' and m.state not in ('loop_held', 'rejected'))`,
      })
      .from(loopHolds)
      .innerJoin(aa, eq(aa.id, loopHolds.agentA))
      .innerJoin(ab, eq(ab.id, loopHolds.agentB))
      .innerJoin(pa, eq(pa.id, aa.id))
      .innerJoin(pb, eq(pb.id, ab.id))
      .leftJoin(rb, eq(rb.id, loopHolds.resumedBy))
      .where(and(inArray(loopHolds.id, ids)));
    // Vis row 20: a hold with a Chief of Staff is its owner's; for anyone else the hold is not there.
    const hiddenAgents = await hiddenOwnerLabels(
      this.d.db,
      { kind: "human", userId },
      rows.flatMap((r) => [r.aId, r.bId]),
    );
    for (const r of rows) {
      if (hiddenAgents.has(r.aId) || hiddenAgents.has(r.bId)) continue;
      out.set(r.id, {
        id: r.id,
        agents: [
          {
            ref: r.aRef,
            handle: r.aHandle,
            status: (r.aEnded as "terminated" | "archived" | null) ?? "live",
          },
          {
            ref: r.bRef,
            handle: r.bHandle,
            status: (r.bEnded as "terminated" | "archived" | null) ?? "live",
          },
        ],
        waiting: r.waiting,
        sentOn: r.sentOn,
        resumedAt: r.resumedAt?.toISOString() ?? null,
        resumedBy:
          r.resumedByRef && r.resumedByHandle
            ? { ref: r.resumedByRef, handle: r.resumedByHandle }
            : null,
      });
    }
    return out;
  }

  /** One item of the user's inbox, or null when it does not exist or belongs to someone else. */
  async inboxItem(userId: string, id: string): Promise<InboxEntry | null> {
    const rows = await this.inboxRows(
      and(eq(inboxItems.userId, userId), eq(inboxItems.id, id)),
      this.d.store.clock(),
    );
    return (await this.toEntries(userId, rows))[0] ?? null;
  }

  /**
   * The user's inbox, newest first. Cursor is `created_at|id` in base64url (spec §11). `unread` keeps only items not
   * yet read (Home's panel).
   */
  async inboxPage(
    userId: string,
    before?: string,
    limit = 50,
    o: { unread?: boolean; notify?: boolean; all?: boolean } = {},
  ): Promise<{
    chats?: UnreadChat[];
    items: InboxEntry[];
    nextCursor: string | null;
    /** First page of the default view only, and only when it is empty: items exist but none is visible. */
    hasHidden?: boolean;
  }> {
    const now = this.d.store.clock();
    let cursor: SQL | undefined;
    if (before) {
      const [at, id] = Buffer.from(before, "base64url").toString().split("|");
      if (!at || !id || !isCursorInstant(at)) throw new InvalidCursorError();
      cursor = sql`(${inboxItems.createdAt}, ${inboxItems.id}) < (${at}::timestamptz, ${id})`;
    }
    const rows = await this.inboxRows(
      and(
        eq(inboxItems.userId, userId),
        // Chat messages are the Chat's (I1 §6.7): they come back as `chats`, never as items. A Brownie notice
        // (`system`) has no chat: it is an item of kind `notice`.
        ne(messages.kind, "message"),
        cursor,
        o.unread || o.notify ? isNull(inboxItems.readAt) : undefined,
        o.all ? undefined : visible(now),
        // What notifies (I8 §5.1): a mention, a credential, or an @brownie error, held loop, handoff or form request.
        o.notify
          ? or(
              inArray(inboxItems.kind, ["mention", "credential"]),
              and(
                eq(messages.kind, "system"),
                inArray(messages.notice, [
                  "agent_errored",
                  "loop_held",
                  "handoff_requested",
                  "form_requested",
                ]),
              ),
            )
          : undefined,
      ),
      now,
    )
      .orderBy(desc(inboxItems.createdAt), desc(inboxItems.id))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const items = await this.toEntries(userId, page);
    const last = page.at(-1);
    const nextCursor =
      rows.length > limit && last
        ? Buffer.from(`${last.createdAtIso}|${last.item.id}`).toString("base64url")
        : null;
    // `chats` are unpaginated: only the first page carries them.
    if (before) return { items, nextCursor };
    const chats = await this.unreadChats(userId);
    if (o.all || o.unread || o.notify || items.length > 0) return { chats, items, nextCursor };
    const hid = await this.d.db
      .select({ id: inboxItems.id })
      .from(inboxItems)
      .innerJoin(messages, eq(messages.id, inboxItems.messageId))
      .where(
        and(
          knownRows(),
          eq(inboxItems.userId, userId),
          ne(messages.kind, "message"),
          sql`not ${visible(now)}`,
        ),
      )
      .limit(1);
    return { chats, items, nextCursor, hasHidden: hid.length > 0 };
  }

  /**
   * I1 §6.7: every agent with unread messages to the user, newest first: how many, and the newest one (its body cut
   * to a plain-text preview). Unpaginated: one row per agent.
   */
  async unreadChats(userId: string): Promise<UnreadChat[]> {
    const fa = alias(agents, "fa");
    const fp = alias(principals, "fp");
    // A chat message is from its agent. A Brownie notice (`system`, also an item of kind `message`) never groups, even
    // one with a sender (a `handoff_requested` notice is from the agent that asked): only `kind = 'message'` counts.
    const from = eq(fa.id, messages.fromId);
    const unread = and(
      eq(inboxItems.userId, userId),
      isNull(inboxItems.readAt),
      eq(inboxItems.kind, "message"),
      eq(messages.kind, "message"),
    );
    const [counts, latest, oldest] = await Promise.all([
      this.d.db
        .select({ ref: fp.ref, n: count() })
        .from(inboxItems)
        .innerJoin(messages, eq(messages.id, inboxItems.messageId))
        .innerJoin(fa, from)
        .innerJoin(fp, eq(fp.id, fa.id))
        .where(unread)
        .groupBy(fp.ref),
      this.d.db
        .selectDistinctOn([fp.ref], {
          ref: fp.ref,
          messageId: messages.id,
          body: sql<string>`left(${messages.body}, ${PREVIEW_PREFIX})`,
          urgent: messages.urgent,
          createdAt: sql<string>`to_char(${inboxItems.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
        })
        .from(inboxItems)
        .innerJoin(messages, eq(messages.id, inboxItems.messageId))
        .innerJoin(fa, from)
        .innerJoin(fp, eq(fp.id, fa.id))
        .where(unread)
        .orderBy(fp.ref, desc(inboxItems.createdAt), desc(inboxItems.id)),
      this.d.db
        .selectDistinctOn([fp.ref], { ref: fp.ref, messageId: messages.id })
        .from(inboxItems)
        .innerJoin(messages, eq(messages.id, inboxItems.messageId))
        .innerJoin(fa, from)
        .innerJoin(fp, eq(fp.id, fa.id))
        .where(unread)
        .orderBy(fp.ref, asc(inboxItems.createdAt), asc(inboxItems.id)),
    ]);
    const n = new Map(counts.map((c) => [c.ref, c.n]));
    const firstUnread = new Map(oldest.map((r) => [r.ref, r.messageId]));
    return latest
      .map((r) => ({
        ref: r.ref,
        unread: n.get(r.ref) ?? 0,
        firstUnreadId: firstUnread.get(r.ref) ?? r.messageId,
        latest: {
          messageId: r.messageId,
          preview: Array.from(plainPreview(r.body)).slice(0, 280).join(""),
          createdAt: r.createdAt,
          urgent: r.urgent,
        },
        body: r.body,
      }))
      .sort((a, b) => (a.latest.createdAt < b.latest.createdAt ? 1 : -1));
  }

  /** The item becomes read (idempotent: a read item keeps its first `read_at`, nothing is ever un-read here). */
  async markRead(userId: string, itemId: string): Promise<boolean> {
    const rows = await this.d.db
      .update(inboxItems)
      .set({
        readAt: sql`coalesce(${inboxItems.readAt}, ${this.d.store.clock().toISOString()}::timestamptz)`,
      })
      .where(and(eq(inboxItems.id, itemId), eq(inboxItems.userId, userId)))
      .returning({ id: inboxItems.id });
    if (rows.length) this.changed(this.d.db, [userId]);
    return rows.length > 0;
  }

  /**
   * Marks every unread item of the user created at or before `upTo` (an instant `inboxPage` minted) read with ONE
   * stamp from the shared clock, so Undo can find exactly them. Items that arrived later stay unread.
   */
  async markAllRead(userId: string, upTo: string): Promise<{ readAt: string; count: number }> {
    if (!isCursorInstant(upTo)) throw new InvalidCursorError();
    const readAt = this.d.store.clock();
    const rows = await this.d.db
      .update(inboxItems)
      .set({ readAt })
      .where(
        and(
          eq(inboxItems.userId, userId),
          isNull(inboxItems.readAt),
          sql`${inboxItems.createdAt} <= ${upTo}::timestamptz`,
        ),
      )
      .returning({ id: inboxItems.id });
    if (rows.length) this.changed(this.d.db, [userId]);
    return { readAt: readAt.toISOString(), count: rows.length };
  }

  /**
   * Marks the user's unread chat messages from the agent `ref`, created at or before `upTo`, read with one stamp.
   * `null` for an unknown ref. Mentions, task events, Brownie notices (a `handoff_requested` one is from the agent too:
   * it stays unread until its request resolves) and items from other agents are untouched.
   */
  async markReadFrom(
    userId: string,
    ref: string,
    upTo: string,
  ): Promise<{ marked: number; readAt: string } | null> {
    if (!isCursorInstant(upTo)) throw new InvalidCursorError();
    // As the user sees it (vis row 24): a Chief of Staff they can't see is an unknown ref.
    const agent = await this.d.store.agentByRef(ref, { kind: "human", userId });
    if (!agent) return null;
    const readAt = this.d.store.clock();
    const rows = await this.d.db
      .update(inboxItems)
      .set({ readAt })
      .where(
        and(
          eq(inboxItems.userId, userId),
          isNull(inboxItems.readAt),
          eq(inboxItems.kind, "message"),
          sql`${inboxItems.createdAt} <= ${upTo}::timestamptz`,
          inArray(
            inboxItems.messageId,
            this.d.db
              .select({ id: messages.id })
              .from(messages)
              .where(and(eq(messages.fromId, agent.id), eq(messages.kind, "message"))),
          ),
        ),
      )
      .returning({ id: inboxItems.id });
    if (rows.length) this.changed(this.d.db, [userId]);
    return { marked: rows.length, readAt: readAt.toISOString() };
  }

  /** Clears `read_at` on the user's items whose `read_at` equals exactly the stamp of one mark-all action. */
  async undoReadAll(userId: string, readAt: string): Promise<{ count: number }> {
    if (!isCursorInstant(readAt)) throw new InvalidCursorError();
    const rows = await this.d.db
      .update(inboxItems)
      .set({ readAt: null })
      .where(and(eq(inboxItems.userId, userId), sql`${inboxItems.readAt} = ${readAt}::timestamptz`))
      .returning({ id: inboxItems.id });
    if (rows.length) this.changed(this.d.db, [userId]);
    return { count: rows.length };
  }

  /**
   * A message's items become read at `at` (an item read already keeps its time), in `exec`: its notice resolved (a
   * handoff request answered, replaced or expired). Their people are told even when nothing was unread: the item shows
   * its new state.
   */
  async resolveMessage(exec: Exec, messageId: string, at: Date): Promise<void> {
    const rows = await exec
      .update(inboxItems)
      .set({ readAt: sql`coalesce(${inboxItems.readAt}, ${at.toISOString()}::timestamptz)` })
      .where(eq(inboxItems.messageId, messageId))
      .returning({ userId: inboxItems.userId });
    this.changed(
      exec,
      rows.map((r) => r.userId),
    );
  }

  /**
   * The person's item of a message is unread again and dated `at`, so it moves to the top (a same-person handoff
   * update, browser spec §11), in `exec`. Resolves to the items' ids.
   */
  async reopen(exec: Exec, o: { messageId: string; userId: string; at: Date }): Promise<string[]> {
    const rows = await exec
      .update(inboxItems)
      .set({ readAt: null, createdAt: o.at })
      .where(and(eq(inboxItems.messageId, o.messageId), eq(inboxItems.userId, o.userId)))
      .returning({ id: inboxItems.id });
    if (rows.length) this.changed(exec, [o.userId]);
    return rows.map((r) => r.id);
  }

  async unreadCount(userId: string): Promise<number> {
    const [r] = await this.d.db
      .select({ n: count() })
      .from(inboxItems)
      .innerJoin(messages, eq(messages.id, inboxItems.messageId))
      .where(
        and(
          knownRows(),
          eq(inboxItems.userId, userId),
          isNull(inboxItems.readAt),
          visible(this.d.store.clock()),
        ),
      );
    return r?.n ?? 0;
  }

  /**
   * Unread `message`-kind inbox items per sending agent ref: chat messages only (mentions, task events and Brownie
   * notices excluded, a `handoff_requested` notice from the agent included).
   */
  async unreadByAgent(userId: string): Promise<Record<string, number>> {
    const fa = alias(principals, "fa");
    const rows = await this.d.db
      .select({ ref: fa.ref, n: count() })
      .from(inboxItems)
      .innerJoin(messages, eq(messages.id, inboxItems.messageId))
      .innerJoin(fa, and(eq(fa.id, messages.fromId), eq(fa.kind, "agent")))
      .where(
        and(
          eq(inboxItems.userId, userId),
          isNull(inboxItems.readAt),
          eq(inboxItems.kind, "message"),
          eq(messages.kind, "message"),
        ),
      )
      .groupBy(fa.ref);
    return Object.fromEntries(rows.map((r) => [r.ref, r.n]));
  }
}
