import { type Db, schema, type UploadRow } from "@brownie/db";
import {
  type AgentStatus,
  type FactCode,
  MAX_BODY_BYTES,
  type QueueItem,
  type RefusalCode,
} from "@brownie/shared";
import { agentMentionOf, unknownRefError } from "@brownie/shared/mentions";
import { and, eq, inArray } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import { AgentStartError } from "../agents/errors.ts";
import type { EventBus } from "../agents/event-bus.ts";
import type { EventStore, Exec, PendingRow, Tx } from "../agents/event-store.ts";
import type { AgentRuntimes } from "../agents/runtimes.ts";
import type { InboxStore } from "../inbox/inbox-store.ts";
import { HUMANS_SEND_REFUSAL, resolveArgs } from "../principals/principal-args.ts";
import {
  type AgentRecord,
  agentRecords,
  principalById,
  principalsByIds,
} from "../principals/principal-store.ts";
import { resolveField } from "../principals/principal-text.ts";
import { SYSTEM, type Viewer, viewerOfAgent } from "../principals/viewer.ts";
import { deliveryTarget, lockForDelivery, parentsOfSessions } from "../sessions/redirect.ts";
import {
  attachmentOf,
  bodyWithAttachments,
  claimUploads,
  DUPLICATE_ATTACHMENT,
  INVALID_ATTACHMENT,
  loadAttachments,
} from "../uploads/attach.ts";
import type { Forward } from "./forwarder.ts";
import { type GuardResult, type LoopGuard, loopNotes, pairOf } from "./loop-guard.ts";
import type { Neighborhood } from "./neighborhood.ts";
import {
  type PeerLeft,
  peerBody,
  restoredBody,
  type SessionRestorer,
  type SessionStarter,
  sessionStartedBody,
} from "./peer-body.ts";

export type Sender =
  | { agentId: string; callId?: string | null }
  | { userId: string; handle: string };

/** The sender as the viewer its targets and mentions resolve with (vis §4.2): the human, or the agent read fresh. */
const viewerOfSender = (db: Db, from: Sender): Promise<Viewer> =>
  "userId" in from
    ? Promise.resolve({ kind: "human", userId: from.userId })
    : viewerOfAgent(db, from.agentId);

/**
 * B3 §8.3: a row meant for an archived session went to its parent. `to` stays the session; `delivered_to` names the parent
 * and `note` says so ("<@session> has ended; delivered to <@parent>.").
 */
type Redirected = { delivered_to?: string[] };
/** One recipient's outcome (spec §4.4): each succeeds or fails alone. */
export type RecipientResult =
  | { to: string; kind: "human"; status: "inbox"; id: string }
  | ({
      to: string;
      kind: "agent";
      status: "queued";
      recipient_status: AgentStatus;
      recipient_background?: string;
      id: string;
      item?: QueueItem;
      note?: string;
    } & Redirected)
  | ({ to: string; kind: "agent"; status: "pending"; id: string; note: string } & Redirected)
  | ({ to: string; kind: "agent"; status: "start_failed"; id: string; note: string } & Redirected)
  | ({ to: string; kind: "agent"; status: "held"; id: string; note: string } & Redirected)
  | { to: string; status: "refused"; reason: string; code: RefusalCode };

/** B3 §8.3: the sender's note for a message to an archived session that went to its parent. */
export const redirectNote = (session: string, parent: string) =>
  `${session} has ended; delivered to ${parent}.`;

/** A redirected recipient's result: the session as `to`, the parent as `delivered_to`, the note ahead of any other. */
function asRedirected(r: RecipientResult, session: string, parent: string): RecipientResult {
  if (r.status === "refused" || r.kind !== "agent") return r;
  const note = redirectNote(session, parent);
  return {
    ...r,
    to: session,
    delivered_to: [parent],
    note: "note" in r && r.note ? `${note} ${r.note}` : note,
  } as RecipientResult;
}

/**
 * What happened to the subject of a peer event (S6 spec §10.2, S7 §9.1). `spawned` is a join. `by` (I7 §8.2) is the
 * `<@ref>` mention of an agent actor, set only when one caused the change; a terminator's `by` is its own field, a mention or
 * `@brownie`. `moved.to` is the new manager's mention.
 */
export type PeerChange =
  | { kind: "joined"; by?: string }
  | { kind: "spawned" }
  | { kind: "left"; reason: "archived"; by?: string }
  | { kind: "left"; reason: "terminated"; by: string }
  | { kind: "moved"; to: string; by?: string }
  /** B2 §7.3 step 5 (Q67): a new session. Its parent alone is told, never the parent's other reports. */
  | { kind: "session_started"; startedBy: SessionStarter }
  /** An ended session restored: its parent alone is told, in the session's own words. */
  | { kind: "restored"; restoredBy?: SessionRestorer };

/** The subject's manager and peers before a change; recipients of `left`/`moved` come from it. */
export type NeighborhoodSnapshot = { managerId: string | null; peerIds: string[] };

/** Vis §6.3: a Chief of Staff's message to a human other than its owner, who couldn't answer it. */
export const CHIEF_TO_HUMAN_REFUSAL =
  "You can message your owner and agents; reach other people through a task or their agents.";

const SHUTTING_DOWN = "Brownie is shutting down; the message will be delivered after it restarts.";

const refusal = (to: string, code: RefusalCode, reason: string): RecipientResult => ({
  to,
  status: "refused",
  reason,
  code,
});
/** An upload was claimed or deleted between the check and the insert: the transaction rolls back. */
class AttachmentGoneError extends Error {}

/** The principal a target names, once resolved: the key de-duplicates, `accepted` is set when it can receive. */
type Target = {
  to: string;
  key: string;
  refused?: RecipientResult;
  agent?: AgentRecord;
  user?: { userId: string; handle: string };
  /** The plain-mention warning, when the recipient was named without a mention. */
  warning?: string;
  /** B3 §8.3: the archived session `to` names, whose parent (`agent`) gets the row instead. */
  redirectedFrom?: string;
  /**
   * B3 §8.3: a session named with its parent (or with another session of it) in one send: the target that writes the
   * parent's one row, whose result this one's line is built from.
   */
  sharedWith?: Target;
};

/**
 * Address resolution, persistence, rejections and the delivery hand-off (spec §7). Rows are durable as soon as they
 * are committed; every hand-off to a runtime waits for `bootDone()` (the end of boot reconciliation, §7.3 step 3).
 */
export class Router {
  private release!: () => void;
  /** Set by `close()`: no hand-off starts once shutdown has begun (committed rows stay pending for the next boot). */
  private closed = false;
  private abort!: (err: Error) => void;
  private readonly booted = new Promise<void>((resolve, reject) => {
    this.release = resolve;
    this.abort = reject;
  });

  constructor(
    private readonly d: {
      db: Db;
      store: EventStore;
      inbox: InboxStore;
      runtimes: AgentRuntimes;
      bus: EventBus;
      log: FastifyBaseLogger;
      neighborhood: Neighborhood;
      loopGuard: LoopGuard;
      /**
       * The uploads' paths as the agent's runner shows them (runners spec §7.7), or the reason it can't. Left out, a
       * file's drive path is used as it is.
       */
      attachedPaths?: (
        agentId: string,
        rows: UploadRow[],
      ) => Promise<string[] | { refused: string }>;
    },
  ) {}

  /** Opens the hand-off gate; called once `reconcile()` has finished. */
  bootDone(): void {
    this.release();
  }

  /**
   * Shutdown: from here on no hand-off runs (each row stays pending for the next boot), and one still waiting for a
   * boot that never finished fails instead of hanging its request.
   */
  close(): void {
    this.closed = true;
    this.booted.catch(() => {});
    this.abort(new Error(SHUTTING_DOWN));
  }

  /**
   * One message to a list of handles (spec §4.4), from an agent (`send_message`) or a human (the REST route, which
   * addresses agents only). Each target is resolved and de-duplicated by principal and succeeds or is refused alone;
   * every accepted row is written in one transaction with the same `recipient_ids` (the accepted list, in order). After
   * the commit an agent row is handed over (awaited for a human sender, whose start failure then is that recipient's
   * `start_failed`; enqueued for an agent sender), and a human recipient's inbox is told. Results follow the input.
   */
  async send(
    from: Sender,
    to: string[],
    body: string,
    urgent: boolean,
    opts: { clientMessageId?: string; attachments?: string[] } = {},
  ): Promise<{ results: RecipientResult[]; warnings: string[] }> {
    const warnings: string[] = [];
    const { results } = await this.sendTo(from, to, body, urgent, opts, warnings);
    return { results, warnings: [...new Set(warnings)] };
  }

  /**
   * `reply` (vis §6.1): a `kind='message'` row from the calling agent to the sender of a message it received, with `re`
   * set to that message. Only a Chief of Staff's messages are answered this way: it is hidden from the caller, so
   * `send` can't reach it. A message the caller didn't receive, and one that doesn't exist, are the same `miss`.
   */
  async reply(
    from: { agentId: string; callId?: string | null },
    messageId: string,
    body: string,
  ): Promise<
    { status: "miss" } | { status: "not_chief" } | { status: "sent"; result: RecipientResult }
  > {
    const me = await this.d.store.agentByIdSystem(from.agentId);
    if (!me || me.archivedAt || me.terminatedAt)
      return {
        status: "sent",
        result: refusal("reply", "terminated", "You can't send messages: you were terminated."),
      };
    const [original] = await this.d.db
      .select({ fromId: schema.messages.fromId })
      .from(schema.messages)
      .where(
        and(
          eq(schema.messages.id, messageId),
          eq(schema.messages.kind, "message"),
          eq(schema.messages.toId, from.agentId),
        ),
      );
    if (!original) return { status: "miss" };
    const chief = original.fromId ? await this.d.store.agentByIdSystem(original.fromId) : undefined;
    if (!chief?.chiefOfStaff) return { status: "not_chief" };
    // The label the replier sees: the Chief of Staff is hidden from it, so its handle never reaches the result.
    const [seen] = [
      ...(
        await principalsByIds(this.d.db, [chief.id], await viewerOfAgent(this.d.db, from.agentId), {
          redacted: true,
        })
      ).values(),
    ];
    const to = seen
      ? "private" in seen
        ? seen.private.ownerLabel
        : agentMentionOf(seen)
      : "a Chief of Staff";
    if (chief.archivedAt || chief.terminatedAt)
      return {
        status: "sent",
        result: refusal(
          to,
          chief.archivedAt ? "archived" : "terminated",
          `That message's sender can't receive messages.`,
        ),
      };
    // The body renders as the replier sees it, like `send_message`'s: it can't name a Chief of Staff it can't see.
    const viewer = await viewerOfAgent(this.d.db, from.agentId);
    const mentioned = await resolveField(this.d.db, body, "agent", "body", viewer, []);
    if (Buffer.byteLength(mentioned.text, "utf8") > MAX_BODY_BYTES)
      return {
        status: "sent",
        result: refusal(to, "too_large", "Message is larger than 64 KB"),
      };
    const { row, guard } = await this.d.store.transaction(async (tx) => {
      await this.d.loopGuard.lockPairs(tx, [pairOf(from.agentId, chief.id)]);
      const verdict = await this.d.loopGuard.check(tx, from.agentId, chief.id);
      const row = await this.d.store.createMessage(
        {
          from: { agentId: from.agentId },
          toAgentId: chief.id,
          recipientIds: [chief.id],
          body: mentioned.text,
          urgent: false,
          fromToolUseId: from.callId ?? null,
          ...(verdict.held ? { state: "loop_held", loopHoldId: verdict.holdId } : {}),
        },
        tx,
      );
      return { row, guard: verdict.held ? verdict : undefined };
    });
    this.d.loopGuard.afterCommit(guard ? [guard] : []);
    if (guard)
      return {
        status: "sent",
        result: {
          to,
          kind: "agent",
          status: "held",
          id: row.id,
          note: guard.opened
            ? loopNotes.tripping(to, guard.counts.ab + guard.counts.ba, guard.counts.minutes)
            : loopNotes.later(to),
        },
      };
    await this.booted;
    try {
      return { status: "sent", result: await this.handOver(from, chief, row, to) };
    } catch (e) {
      this.d.log.error({ err: e, agent: chief.handle, message: row.id }, "handing over failed");
      return {
        status: "sent",
        result: {
          to,
          kind: "agent",
          status: "start_failed",
          id: row.id,
          note: e instanceof Error ? e.message : String(e),
        },
      };
    }
  }

  private async sendTo(
    from: Sender,
    to: string[],
    body: string,
    urgent: boolean,
    opts: { clientMessageId?: string; attachments?: string[] },
    warnings: string[],
  ): Promise<{ results: RecipientResult[] }> {
    const { clientMessageId } = opts;
    // U3 §13.2: a repeat of an earlier send answers with the original, for every row, whatever happened since (the
    // agent may have ended, its uploads been claimed). The inserts below settle a concurrent repeat.
    if ("userId" in from && clientMessageId) {
      const earlier = await this.d.store.byClientMessageId(from.userId, clientMessageId);
      if (earlier.length)
        return { results: await Promise.all(earlier.map((r) => this.repeated(r))) };
    }
    // Vis §6.3: a Chief of Staff's owner is the one human it may message.
    let chiefOwner: string | null = null;
    if ("agentId" in from) {
      const me = await this.d.store.agentByIdSystem(from.agentId);
      if (!me || me.archivedAt || me.terminatedAt)
        return {
          results: [...new Set(to.map(recipientLabel))].map((t) =>
            refusal(t, "terminated", "You can't send messages: you were terminated."),
          ),
        };
      if (me.chiefOfStaff) chiefOwner = me.reportsTo;
    }
    // Vis §6.2: targets and mentions resolve as the sender sees them, so a Chief of Staff it can't see is unknown.
    const viewer = await viewerOfSender(this.d.db, from);
    // Spec §4.3: every mention in the body is stored as `<@ref>`. An unknown ref throws before anything is written.
    const mentioned = await resolveField(
      this.d.db,
      body,
      "userId" in from ? "human" : "agent",
      "body",
      viewer,
      warnings,
    );
    body = mentioned.text;
    const targets = await this.resolveTargets(from, to, viewer, chiefOwner);
    for (const t of targets) if (t.warning) warnings.push(t.warning);
    const accepted = targets.filter((t) => !t.refused && !t.sharedWith);
    const ids = opts.attachments ?? [];
    if (ids.length && (accepted.length !== 1 || !accepted[0]?.agent))
      return {
        results: targets.map(
          (t) => t.refused ?? refusal(t.to, "invalid_attachment", INVALID_ATTACHMENT),
        ),
      };
    if (!accepted.length) return { results: targets.map((t) => t.refused as RecipientResult) };

    // U3 §13.5: each upload must be this agent's, this sender's and unused; its `[attached: …]` line joins the body
    // (so the 64 KB limit counts it) and the row's `message_id` is set in the insert's transaction.
    const only = accepted[0]?.agent;
    let fullBody = body;
    let attachments: ReturnType<typeof attachmentOf>[] = [];
    if (ids.length && only && "userId" in from) {
      const files = await loadAttachments(this.d.db, ids, only.id, from.userId);
      if (!files || files === "duplicate") {
        const reason = files === "duplicate" ? DUPLICATE_ATTACHMENT : INVALID_ATTACHMENT;
        return {
          results: targets.map((t) => t.refused ?? refusal(t.to, "invalid_attachment", reason)),
        };
      }
      const paths =
        (await this.d.attachedPaths?.(only.id, files)) ?? files.map((r) => r.storedPath);
      if ("refused" in paths)
        return {
          results: targets.map(
            (t) => t.refused ?? refusal(t.to, "invalid_attachment", paths.refused),
          ),
        };
      fullBody = bodyWithAttachments(body, paths);
      attachments = files.map(attachmentOf);
    }
    if (Buffer.byteLength(fullBody, "utf8") > MAX_BODY_BYTES)
      return {
        results: targets.map(
          (t) => t.refused ?? refusal(t.to, "too_large", "Message is larger than 64 KB"),
        ),
      };

    const recipientIdsOf = () =>
      accepted.flatMap((t) => (t.agent ? [t.agent.id] : t.user ? [t.user.userId] : []));
    let recipientIds = recipientIdsOf();
    type Written = {
      target: Target;
      row?: PendingRow;
      humanRowId?: string;
      created: boolean;
      /** Set when the loop guard parked the row (agent sender only); it is never handed over. */
      guard?: Extract<GuardResult, { held: true }>;
    };
    let written: Written[];
    try {
      written = await this.d.store.transaction(async (tx) => {
        const out: Written[] = [];
        await this.settleRedirects(tx, from, accepted);
        recipientIds = recipientIdsOf();
        if (!("userId" in from))
          await this.d.loopGuard.lockPairs(
            tx,
            accepted.flatMap((t) => (t.agent ? [pairOf(from.agentId, t.agent.id)] : [])),
          );
        for (const target of accepted) {
          if (target.user) {
            const { row } = await this.d.inbox.createHumanMessage(
              {
                kind: "message",
                fromAgentId: (from as { agentId: string }).agentId,
                to: { userId: target.user.userId },
                recipientIds,
                body: fullBody,
                urgent,
                fromToolUseId: (from as { callId?: string | null }).callId ?? null,
              },
              tx,
            );
            out.push({ target, humanRowId: row.id, created: true });
            continue;
          }
          const agent = target.agent as AgentRecord;
          if ("userId" in from) {
            const made = clientMessageId
              ? await this.d.store.createClientMessage(
                  {
                    fromUserId: from.userId,
                    toAgentId: agent.id,
                    recipientIds,
                    body: fullBody,
                    urgent,
                    clientMessageId,
                    attachments,
                    redirectedFrom: target.redirectedFrom ?? null,
                  },
                  tx,
                )
              : {
                  row: await this.d.store.createMessage(
                    {
                      from: { userId: from.userId },
                      toAgentId: agent.id,
                      recipientIds,
                      body: fullBody,
                      urgent,
                      attachments,
                      redirectedFrom: target.redirectedFrom ?? null,
                    },
                    tx,
                  ),
                  created: true,
                };
            if (
              made.created &&
              ids.length &&
              !(await claimUploads(tx, ids, made.row.id, agent.id, from.userId))
            )
              throw new AttachmentGoneError();
            out.push({ target, row: made.row, created: made.created });
          } else {
            const verdict = await this.d.loopGuard.check(tx, from.agentId, agent.id);
            const row = await this.d.store.createMessage(
              {
                from: { agentId: from.agentId },
                toAgentId: agent.id,
                recipientIds,
                body: fullBody,
                urgent,
                fromToolUseId: from.callId ?? null,
                ...(verdict.held ? { state: "loop_held", loopHoldId: verdict.holdId } : {}),
                redirectedFrom: target.redirectedFrom ?? null,
              },
              tx,
            );
            out.push({
              target,
              row,
              created: true,
              ...(verdict.held ? { guard: verdict } : {}),
            });
          }
        }
        return out;
      });
    } catch (e) {
      if (e instanceof AttachmentGoneError)
        return {
          results: targets.map(
            (t) => t.refused ?? refusal(t.to, "invalid_attachment", INVALID_ATTACHMENT),
          ),
        };
      throw e;
    }

    this.d.loopGuard.afterCommit(written.flatMap((w) => (w.guard ? [w.guard] : [])));
    // I1 §6.5: the human party's chat with each agent on the other side changed.
    if ("userId" in from) {
      for (const w of written)
        if (w.created && w.target.agent)
          this.d.bus.publishToUser(from.userId, {
            type: "chat_changed",
            agent: await this.d.store.refOfAgent(w.target.agent.id),
          });
    } else {
      const meRef = await this.d.store.refOfAgent(from.agentId);
      for (const w of written)
        if (w.target.user)
          this.d.bus.publishToUser(w.target.user.userId, { type: "chat_changed", agent: meRef });
    }

    const outcome = new Map<Target, RecipientResult>();
    for (const w of written)
      if (w.humanRowId)
        outcome.set(w.target, {
          to: w.target.to,
          kind: "human",
          status: "inbox",
          id: w.humanRowId,
        });
    for (const w of written) {
      const g = w.guard;
      if (!g || !w.row) continue;
      outcome.set(w.target, {
        to: w.target.to,
        kind: "agent",
        status: "held",
        id: w.row.id,
        note: g.opened
          ? loopNotes.tripping(w.target.to, g.counts.ab + g.counts.ba, g.counts.minutes)
          : loopNotes.later(w.target.to),
      });
    }
    const agentRows = written.filter((w) => w.row && !w.guard);
    if (agentRows.length) {
      await this.booted;
      // Only the request whose insert wrote the row hands it to the runtime; a concurrent repeat answers from the row.
      await Promise.all(
        agentRows.map(async (w) => {
          const agent = w.target.agent as AgentRecord;
          const row = w.row as PendingRow;
          try {
            outcome.set(
              w.target,
              w.created ? await this.handOver(from, agent, row) : await this.repeated(row),
            );
          } catch (e) {
            // Every row is committed: one recipient's failure (or the shutdown) is that recipient's result, not the call's.
            this.d.log.error(
              { err: e, agent: agent.handle, message: row.id },
              "handing over failed",
            );
            outcome.set(w.target, {
              to: await this.d.store.agentMention(agent.id),
              kind: "agent",
              status: "start_failed",
              id: row.id,
              note: e instanceof Error ? e.message : String(e),
            });
          }
        }),
      );
    }
    const parentMention = new Map<string, string>();
    for (const t of targets)
      if (!t.refused && t.redirectedFrom && t.agent && !parentMention.has(t.agent.id))
        parentMention.set(t.agent.id, await this.d.store.agentMention(t.agent.id));
    return {
      results: targets.map((t) => {
        if (t.refused) return t.refused;
        const r = outcome.get(t.sharedWith ?? t) as RecipientResult;
        return t.redirectedFrom && t.agent
          ? asRedirected(r, t.to, parentMention.get(t.agent.id) as string)
          : r;
      }),
    };
  }

  /**
   * B3 §8.3: the agent rows a send names (a session's and its parent's, in one statement, ordered by id) are locked
   * `FOR SHARE` and each target's delivery is read again under the lock. A session's end holds the same rows `FOR NO KEY
   * UPDATE`: a send that resolved the session as live before the end now finds it ended and goes to its parent, marked,
   * and one that committed first is moved by the end itself. Never both, never lost.
   */
  private async settleRedirects(tx: Tx, from: Sender, accepted: Target[]): Promise<void> {
    const named = accepted.flatMap((t) => (t.agent ? [t.redirectedFrom ?? t.agent.id] : []));
    if (!(await parentsOfSessions(tx, named)).length) return;
    await lockForDelivery(tx, named);
    for (const t of accepted) {
      if (!t.agent) continue;
      const id = t.redirectedFrom ?? t.agent.id;
      const d = await deliveryTarget(tx, id);
      if (d.toId === t.agent.id && d.redirectedFrom === t.redirectedFrom) continue;
      // The parent sending to its own ended session isn't a redirect to itself (as in `resolveTargets`).
      if ("agentId" in from && from.agentId === d.toId) continue;
      const next = await this.d.store.agentByIdSystem(d.toId, tx);
      if (!next) continue;
      t.agent = next;
      if (d.redirectedFrom) t.redirectedFrom = d.redirectedFrom;
      else delete t.redirectedFrom;
    }
    // Repointing can leave two targets on one agent (`resolveTargets` deduplicated before the lock): one row, written by
    // main's own unmarked target when it has one, otherwise by the first; the other shares its result.
    const kept = new Map<string, Target>();
    for (const t of [...accepted]) {
      if (!t.agent) continue;
      const prior = kept.get(t.agent.id);
      if (!prior) {
        kept.set(t.agent.id, t);
        continue;
      }
      const keep = prior.redirectedFrom && !t.redirectedFrom ? t : prior;
      const drop = keep === t ? prior : t;
      for (const o of accepted) if (o.sharedWith === drop) o.sharedWith = keep;
      drop.sharedWith = keep;
      accepted.splice(accepted.indexOf(drop), 1);
      kept.set(t.agent.id, keep);
    }
  }

  /** Resolves every target in input order; a repeat of one principal (`bob`, `@bob`, its mention) is dropped. */
  private async resolveTargets(
    from: Sender,
    to: string[],
    viewer: Viewer,
    /** The sender's owner when the sender is a Chief of Staff: the one human it may message (vis §6.3). */
    chiefOwner: string | null,
  ): Promise<Target[]> {
    const resolved = await resolveArgs(this.d.db, to, viewer);
    const ids = resolved.flatMap((r) => (r.kind === "principal" ? [r.p.id] : []));
    const [agentRows, userRows] = ids.length
      ? await Promise.all([
          agentRecords(this.d.db, viewer, inArray(schema.agents.id, ids)),
          this.d.db
            .select({ id: schema.users.id, disabledAt: schema.users.disabledAt })
            .from(schema.users)
            .where(inArray(schema.users.id, ids)),
        ])
      : [[], []];
    const agentById = new Map(agentRows.map((a) => [a.id, a]));
    const userById = new Map(userRows.map((u) => [u.id, u]));
    const targets: Target[] = [];
    /** The target that writes the row of each key. */
    const seen = new Map<string, Target>();
    for (const r of resolved) {
      let t: Target;
      switch (r.kind) {
        case "channel":
          t = {
            to: r.name,
            key: `#${r.name}`,
            refused: refusal(r.name, "channel", "Channels aren't supported yet."),
          };
          break;
        case "reserved": {
          const label = `@${r.name}`;
          t = {
            to: label,
            key: label,
            refused: refusal(
              label,
              "reserved",
              r.name === "humans"
                ? HUMANS_SEND_REFUSAL
                : `'${r.name}' is reserved and can't receive messages.`,
            ),
          };
          break;
        }
        case "unknown_ref": {
          const label = `<@${r.ref}>`;
          t = {
            to: label,
            key: label,
            refused: refusal(label, "not_found", unknownRefError(r.ref)),
          };
          break;
        }
        case "none": {
          const label = `@${r.name}`;
          t = {
            to: label,
            key: label,
            refused: refusal(
              label,
              "not_found",
              `No agent or user named '${r.name}'. Call list_peers to see who you can message.`,
            ),
          };
          break;
        }
        case "principal": {
          const a = agentById.get(r.p.id);
          const u = userById.get(r.p.id);
          const label = agentMentionOf(r.p);
          const at = `@${r.p.handle}`; // the sentences stay `@handle`
          // B3 §8.3: an archived session whose parent is live is delivered to the parent, keyed by it (a send naming
          // both writes the parent one row). Its parent itself is refused as for any archived agent. No permission
          // check is skipped: whoever can see a session can reach its parent (a Chief of Staff can't session, so no
          // session has a hidden parent).
          const redirect =
            a?.archivedAt && !a.terminatedAt ? await deliveryTarget(this.d.db, a.id) : undefined;
          const parent =
            redirect?.redirectedFrom && !("agentId" in from && from.agentId === redirect.toId)
              ? await this.d.store.agentByIdSystem(redirect.toId)
              : undefined;
          if (a && parent) {
            t = { to: label, key: `agent:${parent.id}`, agent: parent, redirectedFrom: a.id };
          } else if (a) {
            t = { to: label, key: `agent:${a.id}`, agent: a };
            if ("agentId" in from && a.id === from.agentId)
              t.refused = refusal(label, "self", "You can't message yourself.");
            else if (a.archivedAt)
              t.refused = refusal(
                label,
                "archived",
                `${at} is archived and can't receive messages.`,
              );
            else if (a.terminatedAt)
              t.refused = refusal(
                label,
                "terminated",
                `${at} was terminated and can't receive messages.`,
              );
          } else if (u) {
            t = { to: label, key: `user:${u.id}`, user: { userId: u.id, handle: r.p.handle } };
            if ("userId" in from)
              t.refused = refusal(
                label,
                "human",
                `${at} is a person; you can message agents only.`,
              );
            else if (chiefOwner && u.id !== chiefOwner)
              t.refused = refusal(label, "human", CHIEF_TO_HUMAN_REFUSAL);
            else if (u.disabledAt)
              t.refused = refusal(label, "disabled", `${at}'s account is disabled.`);
          } else {
            t = {
              to: label,
              key: label,
              refused: refusal(
                label,
                "not_found",
                `No agent or user named '${r.p.handle}'. Call list_peers to see who you can message.`,
              ),
            };
          }
          if (r.warning) t.warning = r.warning;
          break;
        }
      }
      const prior = seen.get(t.key);
      if (prior && !t.refused && prior.to !== t.to && (t.redirectedFrom || prior.redirectedFrom)) {
        // B3 §8.3: a session and its parent (or two sessions of it) named in one send: one row to the parent, a line
        // for each name. The parent named itself writes the row, unmarked; otherwise the first session named does.
        if (prior.redirectedFrom && !t.redirectedFrom) {
          for (const o of targets) if (o === prior || o.sharedWith === prior) o.sharedWith = t;
          seen.set(t.key, t);
        } else t.sharedWith = prior;
        targets.push(t);
        continue;
      }
      if (prior) continue;
      seen.set(t.key, t);
      targets.push(t);
    }
    return targets;
  }

  /** One committed agent row's hand-off and its result. The row is durable, so nothing here fails the other recipients. */
  private async handOver(
    from: Sender,
    agent: AgentRecord,
    row: PendingRow,
    label?: string,
  ): Promise<RecipientResult> {
    const to = label ?? (await this.d.store.agentMention(agent.id));
    if ("userId" in from) {
      if (this.closed) throw new Error(SHUTTING_DOWN);
      const status = await this.statusOf(agent.id);
      try {
        const item = await this.d.runtimes.deliver(row, "human");
        return {
          to,
          kind: "agent",
          status: "queued",
          recipient_status: status,
          ...this.backgroundField(agent),
          id: row.id,
          ...(item ? { item } : {}),
        };
      } catch (e) {
        if (e instanceof AgentStartError)
          return { to, kind: "agent", status: "start_failed", id: row.id, note: e.message };
        throw e;
      }
    }
    // Shutting down: the committed row is the next boot's to deliver; the sender's call still succeeds (a retry would
    // send it twice).
    if (this.closed)
      return {
        to,
        kind: "agent",
        status: "queued",
        recipient_status: this.d.runtimes.statusOf(agent),
        ...this.backgroundField(agent),
        id: row.id,
      };
    // The recipient's status at send time (spec §6.1): read before the hand-off enqueues its wake. The row is
    // committed: a recipient whose init fails never fails the sender's call; its status is then what its row says, and
    // the row stays pending (runtimes.deliver logs, never throws).
    const status = await this.statusOf(agent.id).catch((err: unknown) => {
      this.d.log.error(
        { err, agent: agent.handle, message: row.id },
        "loading the recipient failed; the message stays pending",
      );
      return this.d.runtimes.statusOf(agent);
    });
    await this.d.runtimes.deliver(row, "agent");
    if (status === "errored")
      return {
        to,
        kind: "agent",
        status: "pending",
        id: row.id,
        note: `${to} is errored; your message will be delivered after it is restarted (restart_agent, or a human).`,
      };
    return {
      to,
      kind: "agent",
      status: "queued",
      recipient_status: status,
      ...this.backgroundField(agent),
      id: row.id,
    };
  }

  /** U3 §13.2: one earlier row's original result; nothing is queued or delivered again. */
  private async repeated(row: PendingRow): Promise<RecipientResult> {
    await this.booted;
    const agent = row.toId ? await this.d.store.agentByIdSystem(row.toId) : undefined;
    if (!agent) throw new Error(`message ${row.id} has no agent recipient`);
    const rt = await this.d.runtimes.load(agent.id);
    const to = await this.d.store.agentMention(agent.id);
    const r: RecipientResult = {
      to,
      kind: "agent",
      status: "queued",
      recipient_status: this.d.runtimes.statusOf(agent),
      ...this.backgroundField(agent),
      id: row.id,
      ...(rt ? { item: rt.itemFor(row) } : {}),
    };
    return row.redirectedFrom
      ? asRedirected(r, await this.d.store.agentMention(row.redirectedFrom), to)
      : r;
  }

  /**
   * Spec §9.1: one fact about a report, persisted before this resolves (the report's job awaits it, §16). The manager is
   * read from the database (a change moves future rows only). A manager agent gets a `system` row from `@brownie` about
   * the report, with the fact code as its notice, handed over once boot is done and never awaited; the manager's runtime
   * delivers it by the fact's wake rule. A human manager gets only an `errored` fact, as an `agent_errored` notice to
   * that user alone; the other facts stay in its session.
   */
  async forward(f: Forward): Promise<void> {
    const agent = await this.d.store.agentByIdSystem(f.agentId);
    if (!agent) return;
    // One transaction with the durable episode state (R4): a crash between the two would report the same errored
    // episode again on the next boot. The hand-off follows the commit (the inbox tells its person itself).
    const update = await this.d.store.transaction(async (tx) => {
      // S7 §8, §9.3: nothing about a terminated agent is forwarded. Its row is locked FOR NO KEY UPDATE (the lock a
      // termination takes, so the two serialize; agent rows before message rows), and a forward that lost the race
      // writes nothing.
      const [subject] = await tx
        .select({ terminatedAt: schema.agents.terminatedAt })
        .from(schema.agents)
        .where(eq(schema.agents.id, f.agentId))
        .for("no key update");
      if (!subject || subject.terminatedAt) return undefined;
      const persisted = await this.persistForward(agent, f, tx);
      if (f.fact === "errored") await this.d.store.setErroredReported(f.agentId, tx);
      return persisted;
    });
    if (update) this.handOffFact(update, f.fact);
  }

  private async persistForward(
    agent: NonNullable<Awaited<ReturnType<EventStore["agentByIdSystem"]>>>,
    f: Forward,
    tx: Tx,
  ): Promise<PendingRow | undefined> {
    const manager = await principalById(tx, agent.reportsTo);
    if (manager?.kind === "agent") {
      return this.d.store.createOrgRow(
        {
          kind: "system",
          toAgentId: manager.id,
          subjectAgentId: f.agentId,
          notice: f.fact,
          body: f.body,
          ...(f.subjectSeq !== undefined ? { subjectSeq: f.subjectSeq } : {}),
        },
        tx,
      );
    }
    // A human's inbox holds only what is addressed to them: their report's facts stay in its session, and
    // only an errored report, which needs a human, becomes a notice.
    if (manager?.kind !== "human" || f.fact !== "errored") return undefined;
    await this.d.inbox.createHumanMessage(
      {
        kind: "system",
        fromAgentId: null,
        notice: "agent_errored",
        subjectAgentId: f.agentId,
        to: { userId: manager.id },
        body: f.body,
        urgent: false,
      },
      tx,
    );
    return undefined;
  }

  /**
   * The subject's manager and peers now (S6's snapshot), read in `tx` when given: a termination snapshots inside its
   * transaction (S7 §5.7).
   */
  async snapshot(tx: Exec, agentId: string): Promise<NeighborhoodSnapshot> {
    // Brownie's own bookkeeping of who to notify: the system's view.
    const n = await this.d.neighborhood.of(agentId, SYSTEM, tx);
    return { managerId: n.manager?.id ?? null, peerIds: n.peers.map((p) => p.id) };
  }

  /**
   * S6 spec §10.2: `peer_joined`/`peer_left` rows for everyone whose neighborhood changed, persisted and then
   * handed over once boot is done, never awaited. A thin wrapper over `persistPeerEvents` in its own transaction.
   */
  async peerEvents(
    subjectId: string,
    change: PeerChange,
    before: NeighborhoodSnapshot,
  ): Promise<void> {
    const rows = await this.d.db.transaction((tx) =>
      this.persistPeerEvents(tx, subjectId, change, before),
    );
    this.handOffRows(rows);
  }

  /**
   * S7 §9.1: the rows of a peer event, written in the caller's transaction (which may hold the uncommitted subject)
   * and returned for `handOffRows` after the commit. Recipients are the subject's peers (notice `peer`) and its
   * manager (notice `report`), bodies by `peerBody`. `joined`/`spawned` read the neighborhood now (call it after the
   * change); `left` and `moved` notify the `before` snapshot, and `moved` also announces the join to the new
   * neighborhood. Only live recipients get a row; the subject itself gets nothing, and the manager nothing when
   * `excludeManager` (a spawner's own act: it has the tool result).
   */
  async persistPeerEvents(
    tx: Tx,
    subjectId: string,
    change: PeerChange,
    before: NeighborhoodSnapshot,
    o: { excludeManager?: boolean } = {},
  ): Promise<PendingRow[]> {
    const subject = await this.d.store.agentByIdSystem(subjectId, tx);
    // Vis §1, §2: a Chief of Staff is not found to every agent, its owner's other agents too, so no agent is told it
    // joined or left (its owner, a human, gets no peer events).
    if (!subject || subject.chiefOfStaff) return [];
    const subjectRef = (await principalById(tx, subjectId))?.ref;
    if (!subjectRef) throw new Error(`No principal for agent ${subjectId}`);
    const rows: PendingRow[] = [];
    if (change.kind === "session_started" || change.kind === "restored") {
      const parent = await this.d.store.agentByIdSystem(subject.reportsTo, tx);
      if (!parent || parent.archivedAt || parent.terminatedAt) return [];
      const body =
        change.kind === "session_started"
          ? sessionStartedBody(subjectRef, change.startedBy)
          : restoredBody(subjectRef, change.restoredBy);
      // A passive `peer_joined` (never a fact row): it rides along with the parent's next batch.
      rows.push(
        await this.d.store.createOrgRow(
          {
            kind: "peer_joined",
            toAgentId: parent.id,
            subjectAgentId: subjectId,
            notice: "report",
            body,
          },
          tx,
        ),
      );
      return rows;
    }
    if (change.kind === "left" || change.kind === "moved") {
      const left: PeerLeft =
        change.kind === "moved"
          ? { reason: "moved", to: change.to }
          : change.reason === "terminated"
            ? { reason: "terminated", by: change.by }
            : { reason: "archived" };
      rows.push(
        ...(await this.notify(
          tx,
          { id: subjectId, ref: subjectRef, displayName: subject.displayName },
          "peer_left",
          before.peerIds,
          o.excludeManager ? null : before.managerId,
          left,
          change.kind === "left" && change.reason === "terminated" ? undefined : change.by,
        )),
      );
    }
    if (change.kind !== "left") {
      const now = await this.d.neighborhood.of(subjectId, SYSTEM, tx);
      rows.push(
        ...(await this.notify(
          tx,
          { id: subjectId, ref: subjectRef, displayName: subject.displayName },
          "peer_joined",
          now.peers.map((p) => p.id),
          o.excludeManager ? null : (now.manager?.id ?? null),
          undefined,
          change.kind === "spawned" ? undefined : change.by,
        )),
      );
    }
    return rows;
  }

  /**
   * S7 §5.2 step 5: a spawned agent's committed brief. Its status is read before the hand-off (as `send` does for an
   * agent sender), once boot is done; the hand-off wakes it `spawned` and is enqueued, never awaited. Shutting down
   * (or before a boot that failed): the row stays pending for the next boot. Never throws: the child exists.
   */
  async handOffBrief(row: PendingRow, child: AgentRecord): Promise<AgentStatus> {
    try {
      await this.booted;
    } catch {
      return this.d.runtimes.statusOf(child);
    }
    if (this.closed) return this.d.runtimes.statusOf(child);
    const status = await this.statusOf(child.id).catch((err: unknown) => {
      this.d.log.error(
        { err, agent: child.handle, message: row.id },
        "loading the spawned agent failed; its brief stays pending",
      );
      return this.d.runtimes.statusOf(child);
    });
    await this.d.runtimes.deliver(row, "agent", "spawned");
    return status;
  }

  /** Hands committed peer events and passive facts over (after the caller's commit), once boot is done; never awaited. */
  handOffRows(rows: PendingRow[]): void {
    for (const row of rows) this.handOff(row);
  }

  /**
   * I8 §6.6: rows a human's Resume turned from `loop_held` to pending, handed over in the order given (`created_at`)
   * once boot is done and unless shutdown has begun; never awaited. Delivered as the original insert would have:
   * `agent_message`, `task_message` or `scheduled`. A failure is logged and the row stays pending.
   */
  handOffResumed(rows: PendingRow[]): void {
    void this.booted.then(
      async () => {
        for (const row of rows) {
          if (this.closed) return;
          const reason =
            row.kind === "task_comment"
              ? "task_message"
              : row.kind === "scheduled"
                ? "scheduled"
                : "agent_message";
          try {
            await this.d.runtimes.deliver(row, "agent", reason);
          } catch (err) {
            this.d.log.info({ err, message: row.id }, "a resumed message stays pending");
          }
        }
      },
      () => {}, // shutting down before boot finished: the rows are pending for the next boot
    );
  }

  private async notify(
    tx: Tx,
    subject: { id: string; ref: string; displayName: string },
    kind: "peer_joined" | "peer_left",
    peerIds: string[],
    managerId: string | null,
    left?: PeerLeft,
    by?: string,
  ): Promise<PendingRow[]> {
    const targets: { id: string; relation: "peer" | "report" }[] = peerIds.map((id) => ({
      id,
      relation: "peer",
    }));
    if (managerId) targets.push({ id: managerId, relation: "report" });
    const refs = await principalsByIds(
      tx,
      targets.map((t) => t.id),
      SYSTEM,
    );
    const rows: PendingRow[] = [];
    for (const t of targets) {
      const to = await this.d.store.agentByIdSystem(t.id, tx);
      if (!to || to.archivedAt || to.terminatedAt || to.id === subject.id) continue;
      const recipientRef = refs.get(to.id)?.ref;
      if (!recipientRef) throw new Error(`No principal for agent ${to.id}`);
      rows.push(
        await this.d.store.createOrgRow(
          {
            kind,
            toAgentId: to.id,
            subjectAgentId: subject.id,
            notice: t.relation,
            body: peerBody(
              subject,
              t.relation,
              left
                ? { kind, left, ...(by ? { by } : {}) }
                : { kind: "peer_joined", ...(by ? { by } : {}) },
              recipientRef,
            ),
          },
          tx,
        ),
      );
    }
    return rows;
  }

  /** A peer event's or a passive fact's hand-off, once boot is done and unless shutdown has begun (the row then waits for the next boot). */
  private handOff(row: PendingRow): void {
    void this.booted.then(
      () => {
        if (!this.closed) this.d.runtimes.receive(row);
      },
      () => {}, // shutting down before boot finished: the row is pending for the next boot
    );
  }

  /**
   * A report's fact (spec §9.1), handed over after its commit: an errored, crashed or lost-work fact wakes its manager
   * (an errored one makes one attempt), the others are notes that ride along with its next batch. Once boot is done and
   * unless shutdown has begun; the row waits for the next boot otherwise.
   */
  private handOffFact(row: PendingRow, fact: FactCode): void {
    if (fact !== "errored" && fact !== "crashed" && fact !== "work_lost") {
      this.handOff(row);
      return;
    }
    void this.booted.then(
      async () => {
        if (this.closed) return;
        try {
          await this.d.runtimes.deliver(row, "agent", "fact");
        } catch (err) {
          this.d.log.info({ err, message: row.id }, "a report's fact stays pending");
        }
      },
      () => {}, // shutting down before boot finished: the row is pending for the next boot
    );
  }

  /**
   * S8 §7.4: committed task rows, handed over once boot is done and unless shutdown has begun; never awaited (the
   * change succeeded, and a start failure shows on the agent). A human's comment is a human message (it starts an
   * errored agent's recovery); every other task row wakes with `task_message`. Every hand-off is `.catch`ed and
   * logged: `deliver` can reject, the server has no `unhandledRejection` handler, and the row stays pending for the
   * next wake or boot.
   */
  handOffTaskRows(rows: { row: PendingRow; wake: "human" | "task_message" }[]): void {
    void this.booted.then(
      () => {
        if (this.closed) return;
        for (const { row, wake } of rows) {
          const p =
            wake === "human"
              ? this.d.runtimes.deliver(row, "human")
              : this.d.runtimes.deliver(row, "agent", "task_message");
          p.catch((err: unknown) =>
            this.d.log.info({ err, message: row.id }, "a task message stays pending"),
          );
        }
      },
      () => {}, // shutting down before boot finished: the rows are pending for the next boot
    );
  }

  /** The agent's status after its runtime is loaded; never throws (a failed init is logged and read from the row). */
  async statusOfAgent(agentId: string): Promise<AgentStatus> {
    return this.statusOf(agentId).catch(async (err: unknown) => {
      this.d.log.error({ err, agentId }, "loading the recipient failed; its row says its status");
      const agent = await this.d.store.agentByIdSystem(agentId);
      return agent ? this.d.runtimes.statusOf(agent) : "hibernated";
    });
  }

  private async statusOf(agentId: string): Promise<AgentStatus> {
    return (await this.d.runtimes.load(agentId))?.statusFrame().status ?? "hibernated";
  }

  /** The recipient's background counts, present only when it is waiting on background work (see `backgroundOf`). */
  private backgroundField(agent: AgentRecord): { recipient_background?: string } {
    const recipient_background = this.d.runtimes.backgroundOf(agent);
    return recipient_background ? { recipient_background } : {};
  }
}

/** How a result names a raw recipient: a channel or a mention as typed, anything else as `@handle` (one leading `@` dropped). */
function recipientLabel(raw: string): string {
  const t = raw.trim();
  return t.startsWith("#") || t.startsWith("<@") ? t : `@${t.startsWith("@") ? t.slice(1) : t}`;
}
