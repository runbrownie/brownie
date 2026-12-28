import { type Db, schema } from "@brownie/db";
import {
  type ActionSubjectKind,
  type ChatAction,
  type ChatEntry,
  chatActionSchema,
  parseKey,
  parseTaskKey,
} from "@brownie/shared";
import { scanMentions } from "@brownie/shared/mentions";
import { and, desc, eq, inArray, isNull, or, type SQL, sql } from "drizzle-orm";
import { sourceName } from "../chief-of-staff/org-actions.ts";
import { otherAgents } from "../chief-of-staff/other-agents.ts";
import { formViewColumns, formViews } from "../forms/form-view.ts";
import { principalsByIds, principalsByRefs } from "../principals/principal-store.ts";
import { SYSTEM, type Viewer } from "../principals/viewer.ts";
import {
  type ConversationWindow,
  inWindow,
  type Part,
  part,
} from "../sessions/conversation-window.ts";
import {
  actionKey,
  type ChatKey,
  compareChatKeys,
  messageKey,
  onPage,
  outcomeKey,
  type PlaceableMessage,
  placeAction,
  placedOf,
  type TurnSpan,
} from "./chat-placement.ts";
import { InvalidCursorError } from "./errors.ts";
import { isCursorInstant } from "./event-store.ts";
import { type UnreadableLog, UnreadableRows } from "./unreadable-rows.ts";

const { messages, formRequests } = schema;

/** Sorts before every real instant: a window's opening row sits above its messages. */
const EPOCH = "1970-01-01T00:00:00.000000Z";

/** Entries each side of an `around` message (I1 §6.3). */
export const CHAT_AROUND = 25;

const ISO = (col: SQL | string) =>
  sql<string>`to_char(${typeof col === "string" ? sql.raw(col) : col} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const encode = (iso: string, id: string) => Buffer.from(`${iso}|${id}`).toString("base64url");
function decode(cursor: string): { at: string; id: string } {
  const [at, id] = Buffer.from(cursor, "base64url").toString().split("|");
  if (!at || !id || !isCursorInstant(at)) throw new InvalidCursorError();
  return { at, id };
}

export interface ChatThread {
  agent: {
    id: string;
    archivedAt: Date | null;
    terminatedAt: Date | null;
    chiefOfStaff: boolean;
    /** Its manager's principal id: a Chief of Staff's owner. */
    reportsTo: string;
  };
  user: { id: string; handle: string };
  /**
   * Start over's window (spec 3.1, 6.3): the messages of `ownerId` (main) read as this agent's are those in
   * [from, until). Absent for an agent whose messages are all its own.
   */
  window?: ConversationWindow;
}
export interface ChatQuery {
  before?: string;
  around?: string;
  limit: number;
}
export interface ChatSlice {
  entries: ChatEntry[];
  nextCursor: string | null;
  newerCursor: string | null;
  starters?: "first" | "invited";
}

/**
 * "`id` (a message's agent-side column) is this agent": the agent's own rows always, and main's only inside the
 * window. For main itself (the owner is the agent) the window bounds its own rows. `delivery` (the row's state and
 * delivered_event_seq) is given for a row addressed to the agent: it belongs to the window it was delivered in.
 */
function agentSide(t: ChatThread, id: Part, at: Part, delivery?: { state: Part; seq: Part }): SQL {
  const col = part(id);
  const w = t.window;
  if (!w) return sql`(${col} = ${t.agent.id})`;
  const win = inWindow(w, { at, ...delivery });
  if (w.ownerId === t.agent.id) return sql`(${col} = ${t.agent.id} and ${win})`;
  return sql`(${col} = ${t.agent.id} or (${col} = ${w.ownerId} and ${win}))`;
}

/** A human message or reminder addressed to this agent (or main, for an ex-main), windowed by delivery. */
const toAgent = (t: ChatThread, alias: string) =>
  agentSide(t, `${alias}.to_id`, `${alias}.created_at`, {
    state: `${alias}.state`,
    seq: `${alias}.delivered_event_seq`,
  });

/** I1 §6.3: one human's thread with one agent, read from `messages` and `turns`. */
export class ChatStore {
  private readonly unreadable: UnreadableRows;

  constructor(
    private readonly db: Db,
    log?: UnreadableLog,
  ) {
    this.unreadable = new UnreadableRows(log);
  }

  /** Both directions, cancelled rows left out (the client's cancel overlay covers them). */
  private threadWhere(t: ChatThread): SQL {
    return sql`${messages.kind} = 'message' and ${messages.state} <> 'cancelled' and (
      (${agentSide(t, messages.toId, messages.createdAt, { state: messages.state, seq: messages.deliveredEventSeq })} and ${messages.fromId} = ${t.user.id})
      or (${agentSide(t, messages.fromId, messages.createdAt)} and ${messages.toId} = ${t.user.id}))`;
  }

  private rows(where: SQL, order: "asc" | "desc", limit: number) {
    return this.db
      .select({ m: messages, iso: ISO(sql`${messages.createdAt}`) })
      .from(messages)
      .where(where)
      .orderBy(
        order === "desc" ? desc(messages.createdAt) : sql`${messages.createdAt} asc`,
        order === "desc" ? desc(messages.id) : sql`${messages.id} asc`,
      )
      .limit(limit);
  }

  async page(t: ChatThread, q: ChatQuery): Promise<ChatSlice | null> {
    const base = this.threadWhere(t);
    const before = (at: string, id: string) =>
      sql`(${messages.createdAt}, ${messages.id}) < (${at}::timestamptz, ${id})`;
    const after = (at: string, id: string) =>
      sql`(${messages.createdAt}, ${messages.id}) > (${at}::timestamptz, ${id})`;
    type Row = Awaited<ReturnType<ChatStore["rows"]>>[number];
    let picked: Row[];
    let hasOlder: boolean;
    let newer: Row[] = [];
    /** The time window the page's turn outcomes cover: [start, end), open where the page reaches the thread's ends. */
    let end: string | null = null;
    if (q.around !== undefined) {
      const [target] = await this.rows(and(eq(messages.id, q.around), base) as SQL, "asc", 1);
      if (!target) return null;
      const older = await this.rows(
        and(base, before(target.iso, target.m.id)) as SQL,
        "desc",
        CHAT_AROUND + 1,
      );
      newer = await this.rows(
        and(base, after(target.iso, target.m.id)) as SQL,
        "asc",
        CHAT_AROUND + 1,
      );
      hasOlder = older.length > CHAT_AROUND;
      picked = [...older.slice(0, CHAT_AROUND).reverse(), target, ...newer.slice(0, CHAT_AROUND)];
      end = newer[CHAT_AROUND]?.iso ?? null;
    } else {
      let cursor: SQL | undefined;
      if (q.before !== undefined) {
        const c = decode(q.before);
        cursor = before(c.at, c.id);
        end = c.at;
      }
      const rows = await this.rows(and(base, cursor) as SQL, "desc", q.limit + 1);
      hasOlder = rows.length > q.limit;
      picked = rows.slice(0, q.limit).reverse();
    }
    const oldest = picked[0];
    const newest = picked.at(-1);
    const state = (m: typeof messages.$inferSelect) =>
      m.state as "pending" | "delivered" | "rejected";
    // `messages` stores no rejection reason, so this reads the agent's state now: a row rejected while the
    // agent was archived says "isn't available" after an unarchive. Accepted (I1 review M6).
    const rejectReason = t.agent.terminatedAt
      ? "the agent was terminated"
      : t.agent.archivedAt
        ? "the agent is archived"
        : "the agent isn't available";
    // Refs only (the page names principals by ref; the web resolves each through `?refs=`, redacted when hidden):
    // the system's read of ids the rows hold.
    const refs = await principalsByIds(
      this.db,
      [
        t.agent.id,
        t.user.id,
        ...picked.flatMap(({ m }) => [
          ...(m.recipientIds ?? []),
          ...(m.redirectedFrom ? [m.redirectedFrom] : []),
        ]),
      ],
      SYSTEM,
    );
    // The foreign keys make a missing principal impossible: fail loudly rather than write a blank ref.
    const refOf = (id: string) => {
      const ref = refs.get(id)?.ref;
      if (ref === undefined) throw new Error(`No principal for ${id}`);
      return ref;
    };
    const entries: Array<{ key: ChatKey; entry: ChatEntry }> = picked.map(({ m, iso }) => ({
      key: messageKey({ id: m.id, at: iso }),
      entry: {
        kind: "message",
        id: m.id,
        from:
          m.fromId === t.user.id
            ? { kind: "human", ref: refOf(t.user.id) }
            : { kind: "agent", ref: refOf(t.agent.id) },
        body: m.body,
        recipients: (m.recipientIds ?? []).map((id) => ({ ref: refOf(id) })),
        urgent: m.urgent,
        createdAt: iso,
        state: state(m),
        ...(m.state === "rejected" ? { rejectReason } : {}),
        ...(m.attachments ? { attachments: m.attachments } : {}),
        ...(m.clientMessageId ? { clientMessageId: m.clientMessageId } : {}),
        ...(m.redirectedFrom ? { redirectedFrom: { ref: refOf(m.redirectedFrom) } } : {}),
      },
    }));
    const start = hasOlder && oldest ? oldest.iso : null;
    for (const o of await this.outcomes(t, start, end))
      entries.push({ key: outcomeKey(o.endedAt, o.turnId), entry: o });
    for (const a of await this.actions(t, {
      messageIds: new Set(picked.map((r) => r.m.id)),
      start,
      end,
    }))
      entries.push(a);
    // The window opens at a Start over: its marker is the thread's first row, on the page that reaches the top.
    if (!hasOlder) {
      const marker = await this.startedOver(t);
      if (marker) entries.push(marker);
    }
    for (const f of await this.forms(t, start, end))
      entries.push({ key: messageKey({ id: f.id, at: f.createdAt }), entry: f });
    // Equal instants keep a message ahead of the rows attached to it and of the outcome that follows it.
    entries.sort((a, b) => compareChatKeys(a.key, b.key));
    // Spec §8: the newest page of a Chief of Staff's thread with its owner, holding only its welcome (the one message,
    // from it), offers the starter rows. Derived from the thread, so they end with any message, from either side.
    const welcomeOnly =
      t.agent.chiefOfStaff &&
      t.agent.reportsTo === t.user.id &&
      q.before === undefined &&
      q.around === undefined &&
      !hasOlder &&
      picked.length === 1 &&
      oldest?.m.fromId === t.agent.id;
    const starters = welcomeOnly ? await this.starters(oldest.iso) : undefined;
    return {
      entries: entries.map((e) => e.entry),
      nextCursor: hasOlder && oldest ? encode(oldest.iso, oldest.m.id) : null,
      newerCursor: newer.length > CHAT_AROUND && newest ? encode(newest.iso, newest.m.id) : null,
      ...(starters ? { starters } : {}),
    };
  }

  /**
   * Which starter rows the owner gets: "invited" when the welcome (`welcomeAt`, its `created_at`) counted any agent,
   * read with the welcome's own helper as of that instant, so an agent made since can't flip the rows under it.
   */
  private async starters(welcomeAt: string): Promise<"first" | "invited"> {
    const [other] = await otherAgents(this.db, { before: welcomeAt, limit: 1 });
    return other ? "invited" : "first";
  }

  /**
   * Spec §6.2: the agent's `chat_action` rows to this user (a Chief of Staff's to its owner; nobody else's thread has
   * any) that sit on this page, placed by `placeAction`. Read in three steps: the rows that could be on the page (by
   * time, and those whose turn reaches into it), the agent's messages to the user inside those rows' turns, then
   * whether each subject still exists, as this user sees it.
   */
  private async actions(
    t: ChatThread,
    page: { messageIds: ReadonlySet<string>; start: string | null; end: string | null },
  ): Promise<Array<{ key: ChatKey; entry: Extract<ChatEntry, { kind: "action" }> }>> {
    // A row on the page was made before its message, inside its turn: at or before `end` (a row at the cursor's instant
    // can attach to a message of this page at that instant; `onPage` decides exactly), and at or after `start` unless
    // its turn reaches `start`. A row is made inside the turn it names, so a row older than `start` can only be in a
    // turn that spans `start` (began before it, still open or ended at or after it): those few turns are read first,
    // and the rows are one range of the partial index, from the earliest of them (or `start`) to `end`.
    const spanning = page.start
      ? await this.db.execute<{ id: string; started: string }>(sql`
          select id, ${ISO("started_at")} as started from turns
          where agent_id = ${t.agent.id} and started_at < ${page.start}::timestamptz
            and (ended_at is null or ended_at >= ${page.start}::timestamptz)`)
      : [];
    // The ISO stamps are fixed-width UTC, so they compare as strings.
    const [from] = [page.start ?? "", ...spanning.map((s) => s.started)].sort();
    const stored = await this.db.execute<{
      id: string;
      action: unknown;
      at: string;
      turn_id: string | null;
      started: string | null;
      ended: string | null;
      next_at_end: boolean | null;
    }>(sql`
      select m.id, m.action, ${ISO("m.created_at")} as at,
             t.id as turn_id, ${ISO("t.started_at")} as started,
             case when t.ended_at is null then null else ${ISO("t.ended_at")} end as ended,
             exists (select 1 from turns n
                     where n.agent_id = t.agent_id and n.id <> t.id and n.started_at = t.ended_at) as next_at_end
      from messages m
      left join turns t on t.id = m.action->>'turnId' and t.agent_id = ${t.agent.id}
      where m.notice = 'chat_action' and m.kind = 'system'
        and ${agentSide(t, "m.from_id", "m.created_at")} and m.to_id = ${t.user.id}
        ${page.end ? sql`and m.created_at <= ${page.end}::timestamptz` : sql``}
        ${
          page.start
            ? sql`and m.created_at >= ${from}::timestamptz
                and (m.created_at >= ${page.start}::timestamptz${
                  spanning.length
                    ? sql` or m.action->>'turnId' in ${spanning.map((s) => s.id)}`
                    : sql``
                })`
            : sql``
        }
      order by m.created_at, m.id`);
    // A row that no longer parses (a removed subject kind or verb) is left out and logged once.
    const rows = stored.flatMap((r) => {
      // A row stored before the snapshots has no handle, change, object, target or count: those read as null.
      const parsed = chatActionSchema.safeParse({
        handle: null,
        change: null,
        object: null,
        target: null,
        count: null,
        ...(r.action as object),
      });
      if (parsed.success) return [{ ...r, action: parsed.data as ChatAction }];
      this.unreadable.note("messages", r.id, parsed.error);
      return [];
    });
    if (!rows.length) return [];
    const turns = new Map<string, TurnSpan>();
    for (const r of rows)
      if (r.turn_id && r.started)
        turns.set(r.turn_id, {
          id: r.turn_id,
          startedAt: r.started,
          endedAt: r.ended,
          nextAtEnd: r.next_at_end === true,
        });
    const spoken = turns.size
      ? await this.db.execute<{ id: string; at: string }>(sql`
          select distinct r.id, ${ISO("r.created_at")} as at, r.created_at
          from messages r
          join turns t on t.id in ${[...turns.keys()]}
          where r.kind = 'message' and r.state <> 'cancelled'
            and ${agentSide(t, "r.from_id", "r.created_at")} and r.to_id = ${t.user.id}
            and r.created_at >= t.started_at and (t.ended_at is null or r.created_at <= t.ended_at)
          order by r.created_at, r.id`)
      : [];
    const messages: PlaceableMessage[] = spoken.map((m) => ({ id: m.id, at: m.at }));
    const placed = rows.flatMap((r) => {
      const a = { id: r.id, at: r.at, turnId: r.action.turnId };
      const p = placeAction(a, a.turnId ? turns.get(a.turnId) : undefined, messages);
      return onPage(p, page) ? [{ r, key: actionKey(a, p), placed: placedOf(a, p) }] : [];
    });
    const exists = await existingSubjects(
      this.db,
      { kind: "human", userId: t.user.id },
      placed.map(({ r }) => r.action),
    );
    return placed.map(({ r, key, placed }) => ({
      key,
      entry: {
        kind: "action",
        id: r.id,
        turnId: r.action.turnId,
        verb: r.action.verb,
        subjectKind: r.action.subjectKind,
        subject: r.action.subject,
        subjectExists: exists(r.action),
        effect: r.action.effect,
        detail: r.action.detail ?? null,
        ...(r.action.agents ? { agents: r.action.agents } : {}),
        ...(r.action.projectId ? { projectId: r.action.projectId } : {}),
        ...(r.action.carrierRef ? { carrierRef: r.action.carrierRef } : {}),
        ...(r.action.actor ? { actor: r.action.actor } : {}),
        // A row stored before the handle snapshots has none.
        handle: r.action.handle ?? null,
        change: r.action.change ?? null,
        object: r.action.object ?? null,
        target: targetOf(r.action.target),
        count: r.action.count ?? null,
        failed: r.action.failed,
        reason: r.action.reason,
        createdAt: r.at,
        ...placed,
      },
    }));
  }

  /**
   * Spec §6.2: the "Started over" row that opens a window after a Start over (main's, or an ex-main's that follows
   * another): derived from the `session_reset` marker that ended `window.fromId`, never stored as a message. It sits
   * above every message (the epoch), at the marker's own time. `subject` is the ex-main the "Open it" link goes to;
   * the starter is a person by display name (`actor`) or an agent by ref (`detail`).
   */
  private async startedOver(
    t: ChatThread,
  ): Promise<{ key: ChatKey; entry: Extract<ChatEntry, { kind: "action" }> } | null> {
    if (!t.window?.fromId) return null;
    const [marker] = await this.db.execute<{ by: string; ended: string; at: string }>(sql`
      select e.payload->>'by' as by, e.payload->>'endedSession' as ended, ${ISO("e.at")} as at
      from session_events e
      where e.type = 'session_reset'
        and e.payload->>'endedSession' = (select ref from principals where id = ${t.window.fromId})`);
    if (!marker) return null;
    const ref = scanMentions(marker.by).tokens[0]?.ref;
    const starter = ref ? (await principalsByRefs(this.db, [ref], SYSTEM)).get(ref) : undefined;
    let actor: ChatAction["actor"];
    if (starter?.kind === "human") {
      const [u] = await this.db
        .select({ name: schema.users.name })
        .from(schema.users)
        .where(eq(schema.users.id, starter.id));
      actor = { kind: "human", name: u?.name ?? "" };
    } else if (starter) actor = { kind: "agent" };
    const exists = await existingSubjects(this.db, { kind: "human", userId: t.user.id }, [
      { subjectKind: "agent", subject: marker.ended },
    ]);
    const id = `reset:${marker.ended}`;
    return {
      key: [EPOCH, id, 0, "", ""],
      entry: {
        kind: "action",
        id,
        turnId: null,
        verb: "session_reset",
        subjectKind: "agent",
        subject: marker.ended,
        subjectExists: exists({ subjectKind: "agent", subject: marker.ended }),
        effect: null,
        detail: starter?.kind === "agent" ? starter.ref : null,
        ...(actor ? { actor } : {}),
        handle: null,
        change: null,
        object: null,
        target: null,
        count: null,
        failed: false,
        reason: null,
        createdAt: marker.at,
        placedAt: EPOCH,
        rank: 0,
      },
    };
  }

  /**
   * Chief of Staff spec §9.3: the agent's form requests to this user (only the addressee's thread has them) created in
   * [start, end), each at its own time, the window a turn outcome is paged by, in its effective state (an overdue open
   * one reads expired). A secret answer is only "provided", with the picked secret's display name: never its key, mode
   * or value.
   */
  private async forms(
    t: ChatThread,
    start: string | null,
    end: string | null,
  ): Promise<Array<Extract<ChatEntry, { kind: "form_request" }>>> {
    const rows = await this.db
      .select(formViewColumns)
      .from(formRequests)
      .where(
        and(
          agentSide(t, formRequests.agentId, formRequests.createdAt),
          eq(formRequests.userId, t.user.id),
          start ? sql`${formRequests.createdAt} >= ${start}::timestamptz` : undefined,
          end ? sql`${formRequests.createdAt} < ${end}::timestamptz` : undefined,
        ),
      );
    return (await formViews(this.db, rows)).map(({ kind, ...v }) => ({
      kind: "form_request" as const,
      requestKind: kind,
      ...v,
    }));
  }

  /**
   * Spec §4.5: the user's message a loop is still working on in its reminder turn, when the loop's last turn ended
   * without a reply and the runtime sent the end-of-loop reminder. `key` is the batch's first message (as `outcomes`
   * keys it) and `since` the reminder's write time. Null when no reminder turn is pending.
   */
  async reminderWorking(t: ChatThread): Promise<{ key: string; since: string } | null> {
    const rows = await this.db.execute<{ key: string; since: string }>(sql`
      select (array_agg(m.id order by m.created_at, m.id))[1] as key, ${ISO("rem.created_at")} as since
      from turns t
      join messages m on m.delivered_turn_id = t.id and m.kind = 'message'
        and m.from_id = ${t.user.id} and ${toAgent(t, "m")}
      join lateral (
        select r.id, r.created_at, r.delivered_turn_id from messages r
        where r.kind = 'system' and r.notice = 'reminder' and ${toAgent(t, "r")}
          and r.created_at >= t.ended_at
          ${REMINDER_SAME_LOOP(t)}
        order by r.created_at, r.id limit 1) rem on true
      left join turns rt on rt.id = rem.delivered_turn_id
      where t.agent_id = ${t.agent.id} and t.ended_at is not null and rt.ended_at is null
        and t.id = (
          select l.id from turns l
          join messages lm on lm.delivered_turn_id = l.id and lm.kind = 'message'
            and lm.from_id = ${t.user.id} and ${toAgent(t, "lm")}
          where l.agent_id = ${t.agent.id} and l.ended_at is not null
          order by l.started_at desc, l.id desc limit 1)
        and not exists (
          select 1 from messages r
          where r.kind = 'message' and ${agentSide(t, "r.from_id", "r.created_at")} and r.to_id = ${t.user.id}
            and r.created_at between t.started_at and t.ended_at)
      group by t.id, rem.id, rem.created_at
      order by rem.created_at desc, t.id desc
      limit 1`);
    return rows[0] ?? null;
  }

  /**
   * Closed turns of the agent that consumed one of the user's messages and sent them nothing between their start and
   * end (any origin: the stamp is the proof), ended in [start, end). `key` is the user's first message in the batch.
   */
  private async outcomes(
    t: ChatThread,
    start: string | null,
    end: string | null,
  ): Promise<Array<Extract<ChatEntry, { kind: "turn_outcome" }>>> {
    // Spec §4.5: the outcome is decided per loop. A turn that told the user nothing is followed, in the same loop, by
    // the `reminder` notice the runtime sent when the loop ended; that notice's turn is the loop's last. While it runs
    // there is no outcome (`reminderWorking` is the working line); once it ended the reply window and the outcome's
    // turn are its own.
    const window = [
      start ? sql`and x.ended_at >= ${start}::timestamptz` : sql``,
      end
        ? sql`and x.started_at < ${end}::timestamptz and x.ended_at < ${end}::timestamptz`
        : sql``,
    ];
    const rows = await this.db.execute<{
      turn_id: string;
      key: string;
      ended: string;
      seq: number | null;
      is_error: boolean | null;
      reason: string | null;
    }>(sql`
      select x.id as turn_id, x.key, ${ISO("x.ended_at")} as ended,
             x.end_event_seq as seq, x.is_error, x.terminal_reason as reason
      from (
        select t.id as own_id, t.started_at, t.agent_id, rem.id as rem_id,
               (array_agg(m.id order by m.created_at, m.id))[1] as key,
               coalesce(rt.id, t.id) as id, coalesce(rt.ended_at, t.ended_at) as ended_at,
               coalesce(rt.end_event_seq, t.end_event_seq) as end_event_seq,
               coalesce(rt.is_error, t.is_error) as is_error,
               coalesce(rt.terminal_reason, t.terminal_reason) as terminal_reason
        from turns t
        join messages m on m.delivered_turn_id = t.id and m.kind = 'message'
          and m.from_id = ${t.user.id} and ${toAgent(t, "m")}
        left join lateral (
          select r.id, r.delivered_turn_id from messages r
          where r.kind = 'system' and r.notice = 'reminder' and ${toAgent(t, "r")}
            and r.created_at >= t.ended_at
            ${REMINDER_SAME_LOOP(t)}
          order by r.created_at, r.id limit 1) rem on true
        left join turns rt on rt.id = rem.delivered_turn_id
        where t.agent_id = ${t.agent.id} and t.ended_at is not null
          and (rem.id is null or rt.ended_at is not null)
        group by t.id, rem.id, rt.id) x
      where true ${window[0]} ${window[1]}
        and not exists (
          select 1 from messages r
          where r.kind = 'message' and ${agentSide(t, "r.from_id", "r.created_at")} and r.to_id = ${t.user.id}
            and r.created_at between x.started_at and x.ended_at)
      order by x.ended_at, x.id`);
    return rows.map((r) => ({
      kind: "turn_outcome" as const,
      key: r.key,
      turnId: r.turn_id,
      endedAt: r.ended,
      eventSeq: r.seq,
      outcome:
        // Any `aborted*` reason is a stop (Claude's aborted_tools/aborted_streaming, Codex's aborted), as the
        // Session view's interrupted marker reads it.
        r.reason?.startsWith("aborted") || r.reason === "process_stopped"
          ? ("stopped" as const)
          : r.is_error || r.reason === "process_exited" || r.reason === "server_restarted"
            ? ("error" as const)
            : ("no_reply" as const),
    }));
  }
}

/**
 * Spec §4.5: the conditions that make reminder `r` the end of turn `t`'s own loop: no later message from the user
 * before it, no other turn of the agent started between `t` and it, and, while undelivered, the agent is live (a
 * terminated or archived agent never delivers it, so it must neither hold the working line nor hide the outcome).
 * The bound: a reminder attaches to the human's turn only while no other turn started in between, because a turn that
 * did start (a self-started one, another sender's) makes the reminder the end of that loop, not of `t`'s.
 */
const REMINDER_SAME_LOOP = (t: ChatThread) => sql`
  and not exists (
    select 1 from messages h
    where h.kind = 'message' and ${toAgent(t, "h")} and h.from_id = ${t.user.id}
      and h.created_at > t.ended_at and h.created_at < r.created_at)
  and not exists (
    select 1 from turns o
    where o.agent_id = ${t.agent.id} and o.id <> t.id and o.started_at > t.started_at
      and o.started_at < r.created_at and o.id is distinct from r.delivered_turn_id)
  and (r.delivered_turn_id is not null
    or ${!t.agent.archivedAt && !t.agent.terminatedAt}::boolean)`;

/** A stored row's target, an agent's with its handle snapshot (null on a row stored before it). */
const targetOf = (t: ChatAction["target"] | undefined): ChatAction["target"] =>
  !t ? null : t.kind === "agent" ? { kind: "agent", ref: t.ref, handle: t.handle ?? null } : t;

/** `stripUnsafeText`'s characters as a Postgres bracket expression (text never holds a NUL). */
const UNSAFE_CLASS =
  "[\u0001-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c\u2028\u2029]";

type ActionSubject = Pick<ChatAction, "subjectKind" | "subject" | "projectId">;

/**
 * Spec §6.2 "a subject that no longer exists": which of `actions`' subjects exist now, as `viewer` sees them, in one
 * read per kind. An agent is its ref, and an agent the viewer can't see counts as gone (so its ref links nowhere).
 * Profiles, kits and credentials are names; a secret is its display name; a source its repo or folder name
 * (not removed); a schedule (not deleted) and a task are keys; a project, live or archived, whose delete hasn't
 * started is its id, or its name on a row stored without one. The settings always exist (whatever the row names them);
 * any other empty subject never does.
 */
export async function existingSubjects(
  db: Db,
  viewer: Viewer,
  actions: ReadonlyArray<ActionSubject>,
): Promise<(a: ActionSubject) => boolean> {
  const wanted = new Map<ActionSubjectKind, Set<string>>();
  const projectIds = new Set<string>();
  for (const a of actions)
    if (a.projectId) projectIds.add(a.projectId);
    else if (a.subject !== "")
      wanted.set(a.subjectKind, (wanted.get(a.subjectKind) ?? new Set()).add(a.subject));
  const list = (k: ActionSubjectKind) => [...(wanted.get(k) ?? [])];
  const names = async <C extends { name: string }>(rows: Promise<C[]>) =>
    (await rows).map((r) => r.name);
  const keyed = (prefix: "S" | "T") =>
    list(prefix === "S" ? "schedule" : "task").flatMap((k) => {
      const n = prefix === "S" ? parseKey("S", k) : parseTaskKey(k);
      return n === null ? [] : [n];
    });
  const found = new Map<ActionSubjectKind, Set<string>>();
  let openProjects = new Set<string>();
  const put = (k: ActionSubjectKind, xs: Iterable<string>) => found.set(k, new Set(xs));
  const { profiles, projects, kits, credentials, secrets, skillSources, schedules, tasks } = schema;
  await Promise.all([
    projectIds.size &&
      db
        .select({ id: projects.id })
        .from(projects)
        .where(and(inArray(projects.id, [...projectIds]), isNull(projects.deleteStartedAt)))
        .then((rs) => {
          openProjects = new Set(rs.map((r) => r.id));
        }),
    list("project").length &&
      names(
        db
          .select({ name: projects.name })
          .from(projects)
          .where(and(inArray(projects.name, list("project")), isNull(projects.deleteStartedAt))),
      ).then((xs) => put("project", xs)),
    list("agent").length &&
      principalsByRefs(db, list("agent"), viewer).then((m) =>
        put(
          "agent",
          [...m.values()].filter((p) => p.kind === "agent").map((p) => p.ref),
        ),
      ),
    list("profile").length &&
      names(
        db
          .select({ name: profiles.name })
          .from(profiles)
          .where(inArray(profiles.name, list("profile"))),
      ).then((xs) => put("profile", xs)),
    list("kit").length &&
      names(
        db
          .select({ name: kits.name })
          .from(kits)
          .where(inArray(kits.name, list("kit"))),
      ).then((xs) => put("kit", xs)),
    list("credential").length &&
      names(
        db
          .select({ name: credentials.name })
          .from(credentials)
          .where(inArray(credentials.name, list("credential"))),
      ).then((xs) => put("credential", xs)),
    list("secret").length &&
      names(
        db
          .select({ name: secrets.displayName })
          .from(secrets)
          .where(inArray(secrets.displayName, list("secret"))),
      ).then((xs) => put("secret", xs)),
    list("source").length &&
      db
        .select({ repo: skillSources.repo, path: skillSources.path })
        .from(skillSources)
        .where(
          and(
            isNull(skillSources.deletedAt),
            // `sourceName`'s two shapes, so only the page's names are read: the repo, or a folder's last segment
            // without the characters `stripUnsafeText` drops.
            or(
              inArray(skillSources.repo, list("source")),
              and(
                isNull(skillSources.repo),
                inArray(
                  sql`regexp_replace(regexp_replace(${skillSources.path}, '^.*/', ''), ${UNSAFE_CLASS}, '', 'g')`,
                  list("source"),
                ),
              ),
            ),
          ),
        )
        .then((rs) => put("source", rs.map(sourceName))),
    keyed("S").length &&
      db
        .select({ n: schedules.number })
        .from(schedules)
        .where(and(inArray(schedules.number, keyed("S")), isNull(schedules.deletedAt)))
        .then((rs) =>
          put(
            "schedule",
            rs.map((r) => `S-${r.n}`),
          ),
        ),
    keyed("T").length &&
      db
        .select({ n: tasks.number })
        .from(tasks)
        .where(inArray(tasks.number, keyed("T")))
        .then((rs) =>
          put(
            "task",
            rs.map((r) => `T-${r.n}`),
          ),
        ),
  ]);
  return (a) =>
    a.subjectKind === "settings" ||
    (a.projectId
      ? openProjects.has(a.projectId)
      : a.subject !== "" && (found.get(a.subjectKind)?.has(a.subject) ?? false));
}
