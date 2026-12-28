import { schema } from "@brownie/db";
import { and, eq, inArray, isNotNull, isNull, not, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Exec } from "../agents/event-store.ts";

const { agents, messages } = schema;

/** Where a row meant for `agentId` goes: to itself, or (an archived session) to its parent, marked with the session. */
export type DeliveryTarget = { toId: string; redirectedFrom?: string };

/**
 * B3 §8.3: the one resolver of the router, the task notifier's recipient set and the scheduler's firing. An archived
 * session whose parent is live gives its parent (`reports_to`), with the session as `redirectedFrom`. Anything else gives
 * itself: a live agent, any other ended agent, a deleted session (B3 §8.5: gone, never its parent's) and a session whose
 * parent is archived too, which keep today's archived handling (refused, no task rows, schedule skipped; Q74). Callers that lock agent rows lock the parent with the
 * session first (`parentsOfSessions`), so the answer holds until their commit.
 */
export async function deliveryTarget(tx: Exec, agentId: string): Promise<DeliveryTarget> {
  const parent = alias(agents, "parent");
  const [r] = await tx
    .select({
      kind: agents.kind,
      archivedAt: agents.archivedAt,
      terminatedAt: agents.terminatedAt,
      deletedAt: agents.deletedAt,
      parentId: parent.id,
      parentArchivedAt: parent.archivedAt,
      parentTerminatedAt: parent.terminatedAt,
    })
    .from(agents)
    .leftJoin(parent, eq(parent.id, agents.reportsTo))
    .where(eq(agents.id, agentId));
  if (
    r?.kind === "session" &&
    r.archivedAt &&
    !r.terminatedAt &&
    !r.deletedAt &&
    r.parentId &&
    !r.parentArchivedAt &&
    !r.parentTerminatedAt
  )
    return { toId: r.parentId, redirectedFrom: agentId };
  return { toId: agentId };
}

/**
 * The parents of the sessions among `ids` (a session's `reports_to` never changes), read before a caller locks agent
 * rows, so it can lock each parent in the same statement as its session.
 */
export async function parentsOfSessions(tx: Exec, ids: readonly string[]): Promise<string[]> {
  if (!ids.length) return [];
  const rows = await tx
    .select({ parentId: agents.reportsTo })
    .from(agents)
    .where(
      and(inArray(agents.id, [...ids]), eq(agents.kind, "session"), isNotNull(agents.reportsTo)),
    );
  return [...new Set(rows.map((r) => r.parentId))];
}

/**
 * The redirects of the archived agents among `ids`: session id → live parent id (`deliveryTarget` for each). The task
 * notifier's recipient set adds these to its live agents.
 */
export async function redirectsOf(
  tx: Exec,
  ids: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  const out = new Map<string, string>();
  for (const id of new Set(ids)) {
    const d = await deliveryTarget(tx, id);
    if (d.redirectedFrom) out.set(id, d.toId);
  }
  return out;
}

/** The kinds of row a session's end moves to its parent: what a person, a task or a schedule wrote to it. */
const MOVED_KINDS = ["message", "task_assigned", "task_comment", "task_update", "scheduled"];

/**
 * Locks the agent rows `ids` and the parents of the sessions among them, `FOR SHARE`, in ONE statement ordered by id: the
 * lock a send takes before it reads `deliveryTarget`. A session's end takes the same rows `FOR NO KEY UPDATE` in the same
 * order, so a send commits before the end (its row is pending and moves) or after it (it is redirected), never both.
 */
export async function lockForDelivery(tx: Exec, ids: readonly string[]): Promise<void> {
  const all = new Set([...ids, ...(await parentsOfSessions(tx, ids))]);
  if (!all.size) return;
  await tx
    .select({ id: agents.id })
    .from(agents)
    .where(inArray(agents.id, [...all]))
    .orderBy(agents.id)
    .for("share");
}

/**
 * An ended session's pending rows go to its live parent (called in the end's transaction, the rows of both agents
 * already locked by `lockForDelivery`'s order): each of a person's, a task's and a schedule's rows gets `to_id` the parent
 * and `redirected_from` the session, exactly what a send-time redirect writes; `created_at`, `from_id` and the body stay.
 * Its other pending rows (notices and peer events about the session itself) are cancelled. Rows the session read or was already written, and
 * rows held by the loop guard, are left alone. A parent that isn't live moves nothing (Q74).
 */
export async function moveToParent(
  tx: Exec,
  sessionId: string,
  parentId: string,
): Promise<{ moved: { id: string; fromId: string | null }[]; cancelled: string[] }> {
  const [parent] = await tx
    .select({ archivedAt: agents.archivedAt, terminatedAt: agents.terminatedAt })
    .from(agents)
    .where(eq(agents.id, parentId));
  if (!parent || parent.archivedAt || parent.terminatedAt) return { moved: [], cancelled: [] };
  // Written to the session's process already (before session_started the row stays pending): the session read it.
  const waiting = and(
    eq(messages.toId, sessionId),
    eq(messages.state, "pending"),
    isNull(messages.deliveredEventSeq),
  );
  // What the move takes of those. The cancel takes only the rest: a process exiting meanwhile can hand a row back
  // between the two statements, and that row has to stay pending for the sweep after the stop to move it.
  const movable = sql`(${and(
    isNull(messages.redirectedFrom),
    inArray(messages.kind, MOVED_KINDS),
    // A firing of a schedule the parent already has pending (one per schedule and agent) is cancelled below.
    sql`not exists (select 1 from messages p where p.to_id = ${parentId} and p.state = 'pending'
      and p.schedule_id is not null and p.schedule_id = ${messages.scheduleId})`,
  )})`;
  const moved = await tx
    .update(messages)
    .set({
      toId: parentId,
      redirectedFrom: sessionId,
      // As a send-time redirect writes it: the recipient list names the parent, once.
      recipientIds: sql`case when ${parentId} = any(${messages.recipientIds})
        then array_remove(${messages.recipientIds}, ${sessionId})
        else array_replace(${messages.recipientIds}, ${sessionId}, ${parentId}) end`,
    })
    .where(and(waiting, movable))
    .returning({ id: messages.id, fromId: messages.fromId });
  const cancelled = await tx
    .update(messages)
    .set({ state: "cancelled" })
    .where(and(waiting, not(movable)))
    .returning({ id: messages.id });
  return { moved, cancelled: cancelled.map((c) => c.id) };
}
