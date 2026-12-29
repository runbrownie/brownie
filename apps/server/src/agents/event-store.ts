import { randomUUID } from "node:crypto";
import { type Db, type RuntimeJournal, schema } from "@brownie/db";
import {
  type AnyEvent,
  anyEventSchema,
  boundVersion,
  type Command,
  type ErrorKind,
  formatKey,
  MESSAGE_KINDS,
  type MessageAttachment,
  type MessageKind,
  mergeChangeLines,
  parseCommands,
  type SessionEvent,
  type TaskNotice,
} from "@brownie/shared";
import { agentMentionOf, mentionOf } from "@brownie/shared/mentions";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { resolveAgentArg } from "../principals/principal-args.ts";
import {
  type AgentRecord,
  agentRecordColumns,
  agentRecords,
  agentRowByRef,
  mentionOfPrincipal,
  principalById,
  principalsByIds,
  redactedByRefs,
  shownHandle,
  terminatorMention,
} from "../principals/principal-store.ts";
import { type AgentFacing, agentFacing, mentionLookupFor } from "../principals/principal-text.ts";
import { SYSTEM, type Viewer, viewerOfAgent } from "../principals/viewer.ts";
import { type FirstMessage, firstMessagesOf } from "../sessions/first-message.ts";
import { capPayload, scrubNul } from "./cap.ts";
import {
  type NoticeType,
  parseConfigNotice,
  renderConfigNotice,
  SESSION_PROOF_NOTICES,
} from "./notices.ts";
import { type UnreadableLog, UnreadableRows } from "./unreadable-rows.ts";

/**
 * Only an instant `inboxPage` minted (UTC ISO, microseconds kept) is accepted, so nothing malformed reaches Postgres;
 * the round trip rejects calendar dates that don't exist (2026-02-31), and the year must be at least 1.
 */
export function isCursorInstant(at: string): boolean {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,6})?Z$/.test(at)) return false;
  // Year 0000 parses in JavaScript but isn't a Postgres timestamp (1 BC is year 1 BC there).
  if (at.startsWith("0000")) return false;
  const d = new Date(at);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 19) === at.slice(0, 19);
}

/**
 * Viewport spec §5.7: each agent's last takeover or hand-back row (`distinct on`, newest seq first), kept when it is a
 * takeover: a takeover with no later hand-back. Read backwards along `session_events_viewport_idx`. Exported so the
 * index test explains the statement boot sends.
 */
export const OPEN_TAKEOVERS_SQL = `select agent_id, seq, at, payload::text as payload from (
  select distinct on (agent_id) agent_id, seq, type, at, payload from session_events
  where type in ('viewport_takeover', 'viewport_handback')
  order by agent_id desc, seq desc
) last where type = 'viewport_takeover'`;

/** A takeover the previous run left open (viewport spec §5.7): its row's seq and time (`since`), driver and stops. */
export type OpenTakeover = {
  agentId: string;
  seq: number;
  since: Date;
  /** The driver's mention, as the row recorded it. */
  by: string;
  stoppedBackground: string[];
  requestId?: string;
};

const { agents, credentials, sessionEvents, turns, messages, tasks, schedules, users, principals } =
  schema;

type MessageRow = typeof messages.$inferSelect;
/** A pending config notice a merge left empty (#360): deleted, so nothing is sent; `id` was its row's. */
export type DroppedNotice = { id: string; dropped: true };
type ConfigNoticeType = "config_changed" | "report_config_changed";
type NoticeInput = { toAgentId: string; notice: NoticeType; body: string; subjectAgentId?: string };
type NoticeOptions = {
  /** Ids written to a process but not yet marked delivered: never replaced or merged into. */
  inFlightIds?: string[];
};
/** The sender when it is a human (a chat_changed goes to people only); null for an agent, Brownie or a schedule. */
const humanSender = sql<string | null>`(select u.id from users u where u.id = ${messages.fromId})`;
/** The one joined row shape the queue and the runtime use (spec §7.3): the row plus who sent it and what it is about. */
export type PendingRow = MessageRow & {
  /** The sender principal's handle, ref and kind (null for Brownie, a notice or a scheduled firing). */
  fromHandle: string | null;
  fromRef: string | null;
  fromKind: "human" | "agent" | null;
  /** `kind='message'` rows: the full recipient list as `<@ref>` mentions (what the envelope's `to` shows, rendered at delivery). */
  recipientMentions: string[] | null;
  subjectHandle: string | null;
  /** The subject agent's ref (the envelope's `about`, rendered at delivery). */
  subjectRef: string | null;
  subjectDisplayName: string | null;
  /** S8: the task a task message is about (`T-<number>`, its current title). */
  taskNumber: number | null;
  taskTitle: string | null;
  /** S9: a `scheduled` row's schedule (`S-<number>`), its zone, and its author (a `<@ref>` mention). */
  scheduleKey: string | null;
  scheduleZone: string | null;
  authorMention: string | null;
  authorKind: "human" | "agent" | null;
  /** B3 §8.3: the archived session a redirected row was meant for, as a `<@ref>` mention (the envelope's `for`). */
  redirectedFromMention: string | null;
};
export interface MessageLookup {
  id: string;
  kind: MessageKind;
  from: string;
  fromKind: "human" | "agent" | "system";
  to: string;
  state: "pending" | "loop_held" | "delivered" | "rejected" | "cancelled";
  recipientEvent?: { agentRef: string; seq: number };
  senderEvent?: { agentRef: string; seq: number };
  scheduleKey?: string;
  firings?: number;
  late?: boolean;
  dueAt?: string;
}
/** Every event type Brownie reads back (`anyEventSchema`'s): a stored row of another type is skipped. */
const EVENT_TYPES: ReadonlySet<string> = new Set(
  anyEventSchema.options.map((o) => o.shape.type.value),
);
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
/** The pool or a caller's transaction. */
export type Exec = Db | Tx;

export interface TurnClose {
  isError: boolean;
  terminalReason?: string;
  originKind?: string;
  usage?: Extract<AnyEvent, { type: "usage" }>;
}

export class EventStore {
  private readonly unreadable: UnreadableRows;

  constructor(
    private readonly db: Db,
    log?: UnreadableLog,
  ) {
    this.unreadable = new UnreadableRows(log);
  }

  /** For a tool result shown to `viewer`: mentions for these handles and a renderer for stored text (spec §4.4). */
  facing(
    want: { handles?: readonly string[]; texts?: readonly string[] },
    viewer: Viewer,
  ): Promise<AgentFacing> {
    return agentFacing(this.db, want, viewer);
  }

  /** `<@ref|handle>` of the principal `id`, as an agent reads it. */
  async agentMention(id: string): Promise<string> {
    const p = await principalById(this.db, id);
    if (!p) throw new Error(`No principal ${id}`);
    return agentMentionOf(p);
  }

  /** The agent as a viewer (vis §4.2), read fresh: what a delivery to it is rendered for. */
  viewerOfAgent(agentId: string): Promise<Viewer> {
    return viewerOfAgent(this.db, agentId);
  }

  /** For rendering a delivery to `viewer`: one query for every ref in `texts` (spec §4.4). */
  mentionLookup(texts: readonly string[], viewer: Viewer) {
    return mentionLookupFor(this.db, texts, viewer);
  }

  private lastStamp = 0;
  /** Server-clock stamp, strictly increasing within this process so created order is insert order (spec §7.3). */
  /** The one clock owner: `TaskStore` and the inbox read stamps share it. */
  clock(): Date {
    const t = Math.max(Date.now(), this.lastStamp + 1);
    this.lastStamp = t;
    return new Date(t);
  }

  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.transaction(fn);
  }

  // agents
  /** The agents `viewer` may see, by handle. */
  async listAgents(viewer: Viewer) {
    return agentRecords(this.db, viewer).orderBy(asc(principals.handle));
  }
  /** Whether the agent is a Chief of Staff whose owner (the user it reports to) is disabled. */
  async chiefOwnerDisabled(agentId: string): Promise<boolean> {
    const [row] = await this.db
      .select({ disabledAt: schema.users.disabledAt })
      .from(agents)
      .innerJoin(schema.users, eq(schema.users.id, agents.reportsTo))
      .where(and(eq(agents.id, agentId), eq(agents.chiefOfStaff, true)));
    return row?.disabledAt != null;
  }

  /** The ids of the Chiefs of Staff that report to this user. */
  async chiefIdsOf(userId: string): Promise<string[]> {
    return (
      await this.db
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.reportsTo, userId), eq(agents.chiefOfStaff, true)))
    ).map((r) => r.id);
  }

  /**
   * A Chief of Staff's greeting to its owner (the first row of their chat) and the owner's name, while the agent has
   * had no turn ("given" once it has had one): the first batch it is handed carries it, so the model knows what the owner already read.
   */
  async welcomeNotGivenYet(agent: {
    id: string;
    reportsTo: string;
  }): Promise<{ ownerName: string; body: string } | "given" | undefined> {
    const [turn] = await this.db
      .select({ id: turns.id })
      .from(turns)
      .where(eq(turns.agentId, agent.id))
      .limit(1);
    if (turn) return "given";
    const [row] = await this.db
      .select({ body: messages.body, ownerName: users.name })
      .from(messages)
      .innerJoin(users, eq(users.id, messages.toId))
      .where(
        and(
          eq(messages.kind, "message"),
          eq(messages.fromId, agent.id),
          eq(messages.toId, agent.reportsTo),
        ),
      )
      .orderBy(asc(messages.createdAt), asc(messages.id))
      .limit(1);
    return row;
  }
  /** The agent whose principal has this ref (already normalised), if `viewer` may see it. */
  async agentByRef(ref: string, viewer: Viewer) {
    return agentRowByRef(this.db, ref, viewer);
  }
  /** The agent a tool argument names (a mention, a ref or a handle) and `viewer` may see, or why it names none. */
  async agentByArg(raw: string, viewer: Viewer) {
    return resolveAgentArg(this.db, raw, viewer);
  }
  /** The ref an agent's workdir, state dir, container and locks are named by (spec §4.4), read from `principals`. */
  async refOfAgent(agentId: string, tx: Exec = this.db): Promise<string> {
    const p = await principalById(tx, agentId);
    if (!p) throw new Error(`No principal ${agentId}`);
    return p.ref;
  }
  /** The agent's current handle, read from `principals`. */
  async handleOfAgent(agentId: string, tx: Exec = this.db): Promise<string> {
    const p = await principalById(tx, agentId);
    if (!p) throw new Error(`No principal ${agentId}`);
    return p.handle;
  }
  /**
   * Unfiltered: the system's read (vis §4.4). Ids come from rows the caller already holds, never from user input; a
   * route that takes an agent from input resolves it by ref with its viewer instead. Inside `tx` when given (S7 §5.7:
   * a call in a locked transaction must not use its own connection).
   */
  async agentByIdSystem(id: string, tx: Exec = this.db): Promise<AgentRecord | undefined> {
    return (
      await tx
        .select(agentRecordColumns)
        .from(agents)
        .innerJoin(principals, eq(principals.id, agents.id))
        .where(eq(agents.id, id))
    )[0];
  }
  /**
   * U3 §13.3: the command list of the agent's latest process start (a side table, never on agent reads). Only
   * well-formed entries are stored (name format and sizes, at most MAX_COMMANDS), and a version only when it is a
   * short plain string. Resolves how many entries were dropped.
   */
  async saveCommands(
    agentId: string,
    list: Command[],
    harnessVersion: string | null,
  ): Promise<{ dropped: number }> {
    const commands = parseCommands(list);
    const dropped = list.length - commands.length; // malformed, or past the cap
    const values = {
      commands,
      harnessVersion: boundVersion(harnessVersion) ?? null,
      at: this.clock(),
    };
    await this.db
      .insert(schema.agentCommands)
      .values({ agentId, ...values })
      .onConflictDoUpdate({ target: schema.agentCommands.agentId, set: values });
    return { dropped };
  }
  async agentCommands(agentId: string) {
    const [row] = await this.db
      .select()
      .from(schema.agentCommands)
      .where(eq(schema.agentCommands.agentId, agentId));
    return row;
  }
  async setSessionId(agentId: string, sessionId: string | null) {
    await this.db.update(agents).set({ sessionId }).where(eq(agents.id, agentId));
  }
  async setStatus(agentId: string, status: "hibernated" | "errored") {
    await this.db.update(agents).set({ status }).where(eq(agents.id, agentId));
  }
  /** Errored with its reason (spec §8.3). An error ends any attempt in progress, so `attempting` clears too. */
  async setErrored(agentId: string, message: string, kind: ErrorKind) {
    await this.db
      .update(agents)
      .set({ status: "errored", lastError: message, errorKind: kind, attempting: false })
      .where(eq(agents.id, agentId));
  }
  /** The harness rejected the credential's value (spec §8.3): the same marks a failed verification leaves. */
  async markCredentialRejected(credentialId: string, message: string) {
    await this.db
      .update(credentials)
      .set({ rejectedAt: new Date(), lastError: message, updatedAt: sql`${credentials.updatedAt}` })
      .where(eq(credentials.id, credentialId));
  }
  /** The kind and name of a credential (and a ChatGPT sign-in's account), for the harness to word its failure. */
  async credentialIdentity(credentialId: string) {
    const [r] = await this.db
      .select({
        kind: credentials.kind,
        name: credentials.name,
        accountKey: credentials.accountKey,
      })
      .from(credentials)
      .where(eq(credentials.id, credentialId));
    return r;
  }
  /** An attempt succeeded (spec §9.2): the error and the attempt clear together. */
  async clearErrored(agentId: string) {
    await this.db
      .update(agents)
      .set({
        status: "hibernated",
        lastError: null,
        errorKind: null,
        attempting: false,
        erroredReported: false,
      })
      .where(eq(agents.id, agentId));
  }
  /** S6 §9.1: the current errored episode's `errored` fact was forwarded; cleared by `clearErrored`. */
  async setErroredReported(agentId: string, tx: Exec = this.db) {
    await tx.update(agents).set({ erroredReported: true }).where(eq(agents.id, agentId));
  }
  async setAttempting(agentId: string, attempting: boolean) {
    await this.db.update(agents).set({ attempting }).where(eq(agents.id, agentId));
  }
  /**
   * S7 §8 step 2, inside the termination's transaction (the agent rows are locked first): terminated, `attempting`
   * cleared, and every pending row addressed to it rejected.
   */
  async terminateRows(tx: Tx, agentId: string, by: string | null) {
    const now = this.clock();
    await tx
      .update(agents)
      .set({ terminatedAt: now, terminatedBy: by, attempting: false, updatedAt: now })
      .where(eq(agents.id, agentId));
    const rejected = await this.rejectPending(agentId, tx);
    // S9 §10.1: a terminated target's schedules are soft-deleted in the same transaction, after the agent locks
    // (agents before schedules). Soft: delivered `scheduled` rows keep their schedule, and Restore refuses.
    await tx
      .update(schedules)
      .set({ deletedAt: now, nextRunAt: null, updatedAt: now })
      .where(and(eq(schedules.targetAgentId, agentId), isNull(schedules.deletedAt)));
    return rejected;
  }
  /**
   * Every pending row addressed to the agent becomes `rejected` (a terminated agent receives nothing). Resolves to the
   * human senders of those rows, for their `chat_changed`.
   */
  async rejectPending(agentId: string, tx: Exec = this.db): Promise<string[]> {
    const rows = await tx
      .update(messages)
      .set({ state: "rejected" })
      .where(and(eq(messages.toId, agentId), inArray(messages.state, ["pending", "loop_held"])))
      .returning({ from: humanSender });
    return [...new Set(rows.flatMap((r) => (r.from ? [r.from] : [])))];
  }
  /**
   * Whether the agent has its `terminated` event. The type is a literal, not a parameter, so even a generic plan
   * matches the partial index `session_events_terminated_idx` (never a read of the agent's whole log).
   */
  async hasTerminatedEvent(agentId: string): Promise<boolean> {
    const [r] = await this.db
      .select({ id: sessionEvents.id })
      .from(sessionEvents)
      .where(and(eq(sessionEvents.agentId, agentId), sql`${sessionEvents.type} = 'terminated'`))
      .limit(1);
    return Boolean(r);
  }
  /**
   * S7 §10.3 step 2: which of `ids` (agents with a workload still listed: a container, or what a removal left) are
   * terminated. Bounded by the listed workloads, so the sweep never reads every terminated agent.
   */
  async terminatedAmong(ids: string[]): Promise<AgentRecord[]> {
    if (!ids.length) return [];
    return this.db
      .select(agentRecordColumns)
      .from(agents)
      .innerJoin(principals, eq(principals.id, agents.id))
      .where(and(inArray(agents.id, ids), isNotNull(agents.terminatedAt)))
      .orderBy(asc(agents.terminatedAt), asc(agents.id));
  }
  /**
   * S7 §10.2: the agent's last activity, as its own statement (never inside a batch's transaction, which holds message
   * rows: an agents-row update after them would invert the lock order). `greatest` keeps a late write from moving it
   * backwards.
   */
  async setLastActivity(agentId: string, at: Date) {
    await this.db
      .update(agents)
      .set({
        lastActivityAt: sql`greatest(${agents.lastActivityAt}, ${at.toISOString()}::timestamptz)`,
      })
      .where(eq(agents.id, agentId));
  }
  /**
   * S7 §10.3 step 1: live spawned agents idle since before `cutoff`, except those owed a continue notice and those
   * whose started credential is paused at `now` (a rate-limit pause is waiting, not idleness; one that never started has
   * none, so is never paused). The runtime re-checks each.
   */
  async ttlCandidates(cutoff: Date, now: Date): Promise<AgentRecord[]> {
    const rows = await this.db
      .select({ agent: agentRecordColumns })
      .from(agents)
      .innerJoin(principals, eq(principals.id, agents.id))
      .leftJoin(credentials, eq(credentials.id, agents.startedCredentialId))
      .where(
        and(
          eq(agents.kind, "ephemeral"),
          isNull(agents.terminatedAt),
          isNull(agents.archivedAt),
          lt(agents.lastActivityAt, cutoff),
          eq(agents.rateLimitNoticeOwed, false),
          or(isNull(credentials.rateLimitedUntil), lte(credentials.rateLimitedUntil, now)),
        ),
      )
      .orderBy(asc(agents.lastActivityAt), asc(agents.id));
    return rows.map((r) => r.agent);
  }
  /** B3 §8.1: live sessions idle since before `cutoff` (the 24-hour archive's candidates; the runtime is checked after). */
  async idleSessionCandidates(cutoff: Date): Promise<AgentRecord[]> {
    const rows = await this.db
      .select({ agent: agentRecordColumns })
      .from(agents)
      .innerJoin(principals, eq(principals.id, agents.id))
      .where(
        and(
          eq(agents.kind, "session"),
          isNull(agents.terminatedAt),
          isNull(agents.archivedAt),
          lt(agents.lastActivityAt, cutoff),
        ),
      )
      .orderBy(asc(agents.lastActivityAt), asc(agents.id));
    return rows.map((r) => r.agent);
  }
  /** The live spawned agents (`ephemeral`) reporting to `parentId`. */
  async liveEphemeralReports(parentId: string): Promise<AgentRecord[]> {
    return this.db
      .select(agentRecordColumns)
      .from(agents)
      .innerJoin(principals, eq(principals.id, agents.id))
      .where(
        and(
          eq(agents.reportsTo, parentId),
          eq(agents.kind, "ephemeral"),
          isNull(agents.terminatedAt),
          isNull(agents.archivedAt),
        ),
      );
  }
  /** The body of the latest `message` row from `fromId` to `toId`, if any. */
  async lastMessageBody(fromId: string, toId: string): Promise<string | undefined> {
    const [row] = await this.db
      .select({ body: messages.body })
      .from(messages)
      .where(
        and(eq(messages.fromId, fromId), eq(messages.toId, toId), eq(messages.kind, "message")),
      )
      .orderBy(desc(messages.createdAt), desc(messages.id))
      .limit(1);
    return row?.body;
  }
  /**
   * S7 §10.3 step 2, bounded (never every terminated agent): a failed stop or removal (`stop_failed`, which every
   * failed container removal sets), a journal still kept, or a termination recent enough that its stop may still be
   * in flight (`terminated_at > recentCutoff`).
   */
  async stuckCandidates(recentCutoff: Date): Promise<AgentRecord[]> {
    return this.db
      .select(agentRecordColumns)
      .from(agents)
      .innerJoin(principals, eq(principals.id, agents.id))
      .where(
        and(
          isNotNull(agents.terminatedAt),
          or(
            eq(agents.errorKind, "stop_failed"),
            isNotNull(agents.runtimeJournal),
            gt(agents.terminatedAt, recentCutoff),
          ),
        ),
      )
      .orderBy(asc(agents.terminatedAt), asc(agents.id));
  }
  /** S7 §10.3 step 3: terminated before `cutoff`, its workspace neither pinned nor deleted yet. */
  async workspaceCandidates(cutoff: Date): Promise<AgentRecord[]> {
    return this.db
      .select(agentRecordColumns)
      .from(agents)
      .innerJoin(principals, eq(principals.id, agents.id))
      .where(
        and(
          lt(agents.terminatedAt, cutoff),
          eq(agents.workspacePinned, false),
          isNull(agents.workspaceDeletedAt),
        ),
      )
      .orderBy(asc(agents.terminatedAt), asc(agents.id));
  }
  /** S7 §10.4: under the workspace lock, so a deletion that re-reads it under the same lock sees the pin. */
  async setWorkspacePinned(agentId: string, pinned: boolean) {
    await this.db.update(agents).set({ workspacePinned: pinned }).where(eq(agents.id, agentId));
  }
  async setWorkspaceDeleted(agentId: string, at: Date) {
    await this.db.update(agents).set({ workspaceDeletedAt: at }).where(eq(agents.id, agentId));
  }
  /**
   * Runners spec §8.1: a terminated agent's workload was removed from `runnerIds`, so it holds none of them any more
   * (`workload_runner_id` cleared when it names one of them): a terminated agent never keeps a runner from being deleted.
   */
  async clearWorkloadRunner(agentId: string, runnerIds: string[]) {
    if (!runnerIds.length) return;
    await this.db
      .update(agents)
      .set({ workloadRunnerId: null })
      .where(and(eq(agents.id, agentId), inArray(agents.workloadRunnerId, runnerIds)));
  }
  /** Replaces the whole journal (spec §12); null clears it. */
  async setRuntimeJournal(agentId: string, runtimeJournal: RuntimeJournal | null) {
    await this.db.update(agents).set({ runtimeJournal }).where(eq(agents.id, agentId));
  }
  /**
   * Boot (spec §5.7 step 4): every agent still `attempting` was in an attempt when the server stopped. It becomes
   * errored (its error kept when it already had one, else `crash` with `message`) and the attempt clears. Returns ids.
   */
  async failCutShortAttempts(message: string): Promise<string[]> {
    const rows = await this.db
      .update(agents)
      .set({
        status: "errored",
        lastError: sql`coalesce(${agents.lastError}, ${message})`,
        errorKind: sql`coalesce(${agents.errorKind}, 'crash')`,
        attempting: false,
      })
      .where(and(eq(agents.attempting, true), isNull(agents.terminatedAt)))
      .returning({ id: agents.id });
    return rows.map((r) => r.id);
  }
  /**
   * Boot (spec §5.7 step 6, §8): the live (not archived, not terminated), non-errored agents with deliverable pending items, by their oldest
   * such item (FIFO across the restart). Deliverable: a message, a notice or a report's waking fact (a passive note
   * never wakes anyone, peer rows included). `resume` when a server-restarted notice is among them.
   */
  async bootWakes(): Promise<{ id: string; handle: string; resume: boolean }[]> {
    const deliverable = this.deliverableWhere();
    const rows = await this.db
      .select({
        id: agents.id,
        handle: principals.handle,
        resume: sql<boolean>`bool_or(${messages.notice} in ('server_restarted', 'turn_cut_off'))`,
      })
      .from(agents)
      .innerJoin(principals, eq(principals.id, agents.id))
      .innerJoin(
        messages,
        and(eq(messages.toId, agents.id), eq(messages.state, "pending"), deliverable),
      )
      .where(
        and(
          isNull(agents.archivedAt),
          isNull(agents.terminatedAt),
          sql`${agents.status} <> 'errored'`,
        ),
      )
      .groupBy(agents.id, principals.handle)
      .orderBy(sql`min(${messages.createdAt})`, asc(agents.id));
    return rows.map((r) => ({ ...r, resume: Boolean(r.resume) }));
  }
  /**
   * Pending rows that wake an agent at boot: the same rule as `isPassive` in the runtime. Peer rows never wake; a report's
   * fact wakes unless it is one of the passive facts (denied, turn_failed, recovered), which ride along instead.
   */
  private deliverableWhere() {
    return sql`(${messages.kind} in ('message', 'task_assigned', 'task_comment', 'task_update', 'scheduled') or (${messages.kind} = 'system' and ${messages.notice} not in ('crons_stopped', 'config_changed', 'report_config_changed', 'viewport_tasks_stopped', 'browser_tool_missing', 'browser_unsupported', 'browser_start_failed', 'mcp_left_out', 'home_scrubbed', 'handoff_expired', 'docker_inside_unavailable', 'image_updated', 'project_changed', 'denied', 'turn_failed', 'recovered')))`;
  }
  /**
   * Boot (S9 §5): at boot no runtime is loaded, so a pending row's write mark (`delivered_event_seq`, set when a batch
   * was written to a process that hadn't started yet) is stale: the process is gone. Only `markPending` (the exit
   * rollback) cleared it before, so after a crash a row written to a not-yet-started process kept its seq forever and
   * a firing would never have replaced it. Delivered rows keep theirs (deep links).
   */
  async clearStaleWriteMarks(): Promise<void> {
    await this.db
      .update(messages)
      .set({ deliveredEventSeq: null, deliveredTurnId: null })
      .where(and(eq(messages.state, "pending"), isNotNull(messages.deliveredEventSeq)));
  }
  /**
   * Boot (S7 §8, §12): rows still pending to a terminated agent (one that raced in during the crash window, after the
   * termination's transaction rejected the rest) become `rejected`, as `terminateRows` makes them.
   */
  async rejectPendingToTerminated() {
    await this.db
      .update(messages)
      .set({ state: "rejected" })
      .where(
        and(
          inArray(messages.state, ["pending", "loop_held"]),
          inArray(
            messages.toId,
            this.db.select({ id: agents.id }).from(agents).where(isNotNull(agents.terminatedAt)),
          ),
        ),
      );
  }
  /**
   * Boot (S7 §8 crash safety): terminated agents with no `terminated` event (the server died between the termination's
   * commit and its stop job). Each `NOT EXISTS` is one probe of the partial index `session_events_terminated_idx`;
   * only the rare crash-window agents come back. `runnerId` is the runner its last process started on (the
   * journal's), never agent.yaml's; undefined when none was recorded.
   */
  async terminatedWithoutEvent(): Promise<
    { id: string; handle: string; runnerId: string | undefined; by: string }[]
  > {
    const rows = await this.db
      .select({
        id: agents.id,
        handle: principals.handle,
        runtimeJournal: agents.runtimeJournal,
        terminatedBy: agents.terminatedBy,
      })
      .from(agents)
      .innerJoin(principals, eq(principals.id, agents.id))
      .where(
        and(
          isNotNull(agents.terminatedAt),
          sql`not exists (select 1 from ${sessionEvents} e where e.agent_id = ${agents.id} and e.type = 'terminated')`,
        ),
      )
      .orderBy(asc(agents.id));
    return Promise.all(
      rows.map(async ({ terminatedBy, runtimeJournal, ...a }) => ({
        ...a,
        runnerId: runtimeJournal?.runnerId,
        by: await terminatorMention(this.db, terminatedBy),
      })),
    );
  }
  /**
   * Boot (viewport spec §5.7): the takeovers the previous run left open, one per agent whose last takeover or hand-back
   * row is a `viewport_takeover`. One statement (`OPEN_TAKEOVERS_SQL`), served by `session_events_viewport_idx`.
   */
  async openTakeovers(): Promise<OpenTakeover[]> {
    const rows = await this.db.execute<{
      agent_id: string;
      seq: number;
      at: Date;
      payload: string;
    }>(sql.raw(OPEN_TAKEOVERS_SQL));
    return [...rows].map((r) => {
      const p = JSON.parse(r.payload) as Extract<AnyEvent, { type: "viewport_takeover" }>;
      return {
        agentId: r.agent_id,
        seq: Number(r.seq),
        since: new Date(r.at),
        by: p.by,
        stoppedBackground: p.stoppedBackground ?? [],
        ...(p.requestId ? { requestId: p.requestId } : {}),
      };
    });
  }
  /**
   * Boot (viewport spec §5.4, §5.7): for the hand-back notice of the open takeover whose row is `takeoverSeq`, as the
   * live lists hold them, in order:
   * - `skipped`, the self-started turns interrupted since it began. A Stop and take over writes its row after its tasks
   *   stop, so the turns it interrupted come before the row and count. The window starts after the later of the previous
   *   `viewport_handback` (an earlier takeover's turns, or a refused stop_failed's closing row, whose notice listed
   *   them) and the last `viewport_tasks_stopped` before the takeover's row (written by a refused stop_failed takeover,
   *   or by a cancel or agent_ended during a Stop and take over's stop; it always precedes its own takeover's hand-back
   *   row); else at the start of the log.
   * - `stopped`, what an upgrade of this takeover (its driver's Stop and take over while pausing) stopped: the
   *   `viewport_tasks_stopped` rows after the takeover's row. A fresh Stop and take over's are on the row itself.
   * One statement: the hand-back bound from `session_events_viewport_idx`, then one range of the agent's log from it on
   * `(agent_id, seq)`; the `viewport_tasks_stopped` bound and split are applied here.
   */
  async viewportSinceTakeover(
    agentId: string,
    takeoverSeq: number,
  ): Promise<{ skipped: { at: Date; cron?: string }[]; stopped: string[] }> {
    const handbackSeq = sql`coalesce((select max(h.seq) from ${sessionEvents} h
      where h.agent_id = ${agentId} and h.type = 'viewport_handback' and h.seq < ${takeoverSeq}), 0)`;
    const rows = await this.db
      .select({
        seq: sessionEvents.seq,
        type: sessionEvents.type,
        at: sessionEvents.at,
        cron: sql<string | null>`${sessionEvents.payload}->'cron'->>'humanSchedule'`,
        tasks: sql<string | null>`(${sessionEvents.payload}->'tasks')::text`,
      })
      .from(sessionEvents)
      .where(
        and(
          eq(sessionEvents.agentId, agentId),
          gt(sessionEvents.seq, handbackSeq),
          inArray(sessionEvents.type, ["viewport_turn_interrupted", "viewport_tasks_stopped"]),
        ),
      )
      .orderBy(asc(sessionEvents.seq));
    const isStop = (r: (typeof rows)[number]) => r.type === "viewport_tasks_stopped";
    const lastStopped = rows.findLastIndex((r) => isStop(r) && Number(r.seq) < takeoverSeq);
    const since = rows.slice(lastStopped + 1);
    return {
      skipped: since
        .filter((r) => !isStop(r))
        .map((r) => ({ at: r.at, ...(r.cron ? { cron: r.cron } : {}) })),
      stopped: since
        .filter(isStop)
        .flatMap((r) => (r.tasks ? (JSON.parse(r.tasks) as string[]) : [])),
    };
  }
  /** A principal's display name by ref (a person's name, an agent's display name, else the handle); undefined if none. */
  async principalNameByRef(ref: string): Promise<string | undefined> {
    const [r] = await this.db
      .select({ handle: principals.handle, user: users.name, agent: agents.displayName })
      .from(principals)
      .leftJoin(users, eq(users.id, principals.id))
      .leftJoin(agents, eq(agents.id, principals.id))
      .where(eq(principals.ref, ref));
    return r ? (r.user ?? r.agent ?? r.handle) : undefined;
  }
  /**
   * Boot (viewport spec §5.7): an open takeover's `viewport_handback` and, for a live agent, its hand-back notice, in one
   * transaction: a crash between them never leaves a notice for a takeover still open (the next boot would add a second)
   * or a hand-back that lost its notice. No runtime exists at boot, so this append is the agent's only writer.
   */
  async closeTakeoverAtBoot(
    agentId: string,
    handback: Extract<AnyEvent, { type: "viewport_handback" }>,
    notice?: string,
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      if (notice !== undefined)
        await this.insertNotice(
          { toAgentId: agentId, notice: "viewport_handback", body: notice },
          tx,
        );
      await this.append(agentId, null, handback, tx);
    });
  }
  /** The `terminated` event's `by` for who ended `agentId`: its mention, or `@brownie` when the TTL did. */
  async terminatorMentionOf(terminatedBy: string | null): Promise<string> {
    return terminatorMention(this.db, terminatedBy);
  }
  /** A principal's mention (`<@ref>`), read from `principals`; the agent's own id is its principal id. */
  async principalMention(id: string): Promise<string> {
    return mentionOfPrincipal(this.db, id);
  }
  /** A principal's ref, read from `principals`; undefined when the id has no principal. */
  async principalRef(id: string): Promise<string | undefined> {
    return (await principalById(this.db, id))?.ref;
  }
  /** Boot (spec §5.7 step 7): every journal was read and acted on, except those of `keep` (a reap that failed). */
  async clearRuntimeJournals(keep: string[] = []) {
    await this.db
      .update(agents)
      .set({ runtimeJournal: null })
      .where(
        and(
          isNotNull(agents.runtimeJournal),
          ...(keep.length ? [notInArray(agents.id, keep)] : []),
        ),
      );
  }
  /** T-11 §6.7: the Docker inside fallback the agent was last told of; null after a start that wasn't one. */
  async setDockerInsideNotified(agentId: string, state: string | null) {
    await this.db.update(agents).set({ dockerInsideNotified: state }).where(eq(agents.id, agentId));
  }
  /** Deletes the agent's pending notice of `notice` (never one in `inFlightIds`); the ids deleted. */
  async dropPendingNotice(
    agentId: string,
    notice: NoticeType,
    inFlightIds: string[] = [],
  ): Promise<string[]> {
    const rows = await this.db
      .delete(messages)
      .where(
        and(
          eq(messages.toId, agentId),
          eq(messages.kind, "system"),
          eq(messages.notice, notice),
          eq(messages.state, "pending"),
          ...(inFlightIds.length ? [notInArray(messages.id, inFlightIds)] : []),
        ),
      )
      .returning({ id: messages.id });
    return rows.map((r) => r.id);
  }
  /** The cut-off agent is owed one continue notice at the reset (spec §7.3). */
  async setNoticeOwed(agentId: string, owed: boolean) {
    await this.db.update(agents).set({ rateLimitNoticeOwed: owed }).where(eq(agents.id, agentId));
  }
  /**
   * The live (not archived, not terminated) agents whose last process started on the credential (`started_credential_id`)
   * and that are owed a continue notice.
   */
  async owedAgents(credentialId: string): Promise<{ id: string; handle: string }[]> {
    return this.db
      .select({ id: agents.id, handle: principals.handle })
      .from(agents)
      .innerJoin(principals, eq(principals.id, agents.id))
      .where(
        and(
          eq(agents.startedCredentialId, credentialId),
          eq(agents.rateLimitNoticeOwed, true),
          isNull(agents.archivedAt),
          isNull(agents.terminatedAt),
        ),
      )
      .orderBy(asc(principals.handle));
  }

  // credentials (rate-limit pauses, spec §7.2)
  /**
   * Pauses the credential until `until`. A later window wins; it never shortens. Returns the window in force
   * afterwards (the stored one when this one was shorter) and the credential's name.
   */
  async pauseCredential(
    id: string,
    until: Date,
    exact: boolean,
    /** The generation the reporting process launched with; a replace since then makes it stale (undefined: no check). */
    generation?: number,
  ): Promise<{ name: string; until: Date; exact: boolean } | undefined> {
    const at = sql`${until.toISOString()}::timestamptz`;
    const longer = sql`(${credentials.rateLimitedUntil} is null or ${credentials.rateLimitedUntil} < ${at})`;
    const [row] = await this.db
      .update(credentials)
      .set({
        rateLimitedUntil: sql`case when ${longer} then ${at} else ${credentials.rateLimitedUntil} end`,
        rateLimitExact: sql`case when ${longer} then ${exact} else ${credentials.rateLimitExact} end`,
      })
      .where(
        and(
          eq(credentials.id, id),
          ...(generation === undefined ? [] : [eq(credentials.generation, generation)]),
        ),
      )
      .returning({
        name: credentials.name,
        until: credentials.rateLimitedUntil,
        exact: credentials.rateLimitExact,
      });
    if (!row) {
      if (generation === undefined) throw new Error(`credential ${id} not found`);
      return undefined; // replaced since (or deleted)
    }
    if (!row.until) throw new Error(`credential ${id} not found`);
    return { name: row.name, until: row.until, exact: row.exact };
  }
  /** Latest rate-limit status the CLI reported for a credential; an older observation never overwrites a newer one. */
  async recordRateLimit(
    credentialId: string,
    s: {
      status: "allowed" | "allowed_warning" | "rejected";
      rateLimitType?: string;
      utilization?: number;
      resetsAt?: number;
    },
    at: Date,
    /** The generation the reporting process launched with: a replaced credential ignores an older one's status. */
    generation?: number,
  ): Promise<void> {
    await this.db
      .update(credentials)
      .set({
        rlStatus: s.status,
        rlType: s.rateLimitType ?? null,
        rlUtilization: s.utilization ?? null,
        rlResetsAt: s.resetsAt === undefined ? null : new Date(s.resetsAt * 1000),
        rlObservedAt: at,
        // Set explicitly so `$onUpdate` doesn't bump it: updated_at means the credential was edited.
        updatedAt: sql`${credentials.updatedAt}`,
      })
      .where(
        and(
          eq(credentials.id, credentialId),
          or(isNull(credentials.rlObservedAt), lte(credentials.rlObservedAt, at)),
          ...(generation === undefined ? [] : [eq(credentials.generation, generation)]),
        ),
      );
  }
  /** Clears the pause; with `until`, only a window that ends by then (a later one landed meanwhile: keep it). */
  async clearCredentialPause(id: string, until?: Date) {
    await this.db
      .update(credentials)
      .set({ rateLimitedUntil: null, rateLimitExact: true })
      .where(
        and(eq(credentials.id, id), ...(until ? [lte(credentials.rateLimitedUntil, until)] : [])),
      );
  }
  /** Every credential with a stored pause, past or future (boot re-arms or clears them). */
  async pausedCredentials(): Promise<{ id: string; name: string; until: Date; exact: boolean }[]> {
    const rows = await this.db
      .select({
        id: credentials.id,
        name: credentials.name,
        until: credentials.rateLimitedUntil,
        exact: credentials.rateLimitExact,
      })
      .from(credentials)
      .where(isNotNull(credentials.rateLimitedUntil));
    return rows.flatMap((r) => (r.until ? [{ ...r, until: r.until }] : []));
  }
  async credentialName(id: string): Promise<string | undefined> {
    const [row] = await this.db
      .select({ name: credentials.name })
      .from(credentials)
      .where(eq(credentials.id, id));
    return row?.name;
  }

  // events
  async append(
    agentId: string,
    turnId: string | null,
    raw: AnyEvent,
    tx: Exec = this.db,
  ): Promise<SessionEvent> {
    // The one recording path for harness events: a NUL would fail the ::jsonb cast and error the agent (#304).
    const event = scrubNul(raw);
    const { payload, truncated } = capPayload(event);
    const stored = truncated ? { ...payload, truncated } : payload;
    // Seq = max + 1 in the same statement. Safe because the agent's serial job queue is the only writer;
    // the unique index turns any violation of that into a loud failure.
    const [row] = await tx.execute<{ seq: number; at: Date; ref: string }>(sql`
      insert into session_events (agent_id, seq, turn_id, type, payload)
      select ${agentId}, coalesce(max(seq), 0) + 1, ${turnId}, ${event.type}, ${JSON.stringify(stored)}::jsonb
      from session_events where agent_id = ${agentId}
      returning seq, at, (select ref from principals where id = ${agentId}) as ref`);
    if (!row) throw new Error("append returned no row");
    return {
      seq: Number(row.seq),
      agentRef: row.ref,
      turnId,
      at: new Date(row.at).toISOString(),
      // Live frames must equal replayed history, so the DTO carries the scrubbed, capped payload (spec §6.4).
      event: truncated ? ({ type: event.type, ...payload } as AnyEvent) : event,
      ...(truncated ? { truncated } : {}),
    };
  }

  async lastSeq(agentId: string): Promise<number> {
    const [r] = await this.db
      .select({ m: sql<number>`coalesce(max(${sessionEvents.seq}), 0)` })
      .from(sessionEvents)
      .where(eq(sessionEvents.agentId, agentId));
    return Number(r?.m ?? 0);
  }

  /**
   * Antigravity spec §9: where a From main forks the agent's ACP session, read from Brownie's own log (never agy's files):
   * the newest `turn_end` that recorded a `cutId`, with its context size. Undefined when no turn recorded one yet.
   */
  async lastForkCut(
    agentId: string,
  ): Promise<{ cutId: string; contextTokens: number; contextWindow?: number } | undefined> {
    const [r] = await this.db
      .select({ payload: sessionEvents.payload })
      .from(sessionEvents)
      .where(
        and(
          eq(sessionEvents.agentId, agentId),
          eq(sessionEvents.type, "turn_end"),
          sql`${sessionEvents.payload}->>'cutId' is not null`,
        ),
      )
      .orderBy(desc(sessionEvents.seq))
      .limit(1);
    if (!r) return undefined;
    const p = r.payload as { cutId: string; context?: { tokens: number; window?: number } };
    return {
      cutId: p.cutId,
      contextTokens: p.context?.tokens ?? 0,
      ...(p.context?.window !== undefined ? { contextWindow: p.context.window } : {}),
    };
  }

  /**
   * The agent's lowest stored seq (1 with none): 1 for most, the Start over marker's for a main that started over (its
   * earlier events moved to the ex-main), so a page never offers, or reaches for, what lies below it.
   */
  private async firstSeq(agentId: string): Promise<number> {
    const [r] = await this.db
      .select({ m: sql<number>`coalesce(min(${sessionEvents.seq}), 1)` })
      .from(sessionEvents)
      .where(eq(sessionEvents.agentId, agentId));
    return Number(r?.m ?? 1);
  }

  private async rowsToDto(
    agentId: string,
    rows: (typeof sessionEvents.$inferSelect)[],
  ): Promise<SessionEvent[]> {
    const agentRef = await this.refOfAgent(agentId);
    // A row of a type Brownie no longer writes (an event removed since; its rows stay, no data migration) is left
    // out: no render (browser spec §14).
    return rows.flatMap((r) => {
      if (!EVENT_TYPES.has(r.type)) return [];
      const { truncated, ...rest } = r.payload as Record<string, unknown> & {
        truncated?: Record<string, number>;
      };
      // Same rule for an envelope whose kind has since been removed from MESSAGE_KINDS: it is left out, and a
      // `message_in` left with none is dropped.
      if (r.type === "message_in") {
        const messages = (rest.messages as { kind: string }[]).filter((m) =>
          (MESSAGE_KINDS as readonly string[]).includes(m.kind),
        );
        if (!messages.length) return [];
        rest.messages = messages;
      }
      // A row that no longer parses (a removed value, as `fix: "projects"`) is left out and logged once.
      const parsed = anyEventSchema.safeParse({ type: r.type, ...rest });
      if (!parsed.success) {
        this.unreadable.note("session_events", `${agentId}:${r.seq}`, parsed.error);
        return [];
      }
      return {
        seq: r.seq,
        agentRef,
        turnId: r.turnId,
        at: r.at.toISOString(),
        event: parsed.data,
        ...(truncated ? { truncated } : {}),
      };
    });
  }

  async after(agentId: string, afterSeq: number, limit: number): Promise<SessionEvent[]> {
    const rows = await this.db
      .select()
      .from(sessionEvents)
      .where(and(eq(sessionEvents.agentId, agentId), gt(sessionEvents.seq, afterSeq)))
      .orderBy(asc(sessionEvents.seq))
      .limit(limit);
    return this.rowsToDto(agentId, rows);
  }

  async page(
    agentId: string,
    q: { before?: number; around?: number; limit: number },
  ): Promise<{
    events: SessionEvent[];
    /** The seq the window began at (an empty window still says where it was). */
    from: number;
    hasMore: { before: boolean; after: boolean };
  } | null> {
    const [last, floor] = await Promise.all([this.lastSeq(agentId), this.firstSeq(agentId)]);
    let from: number;
    if (q.around !== undefined) {
      const exists = await this.db
        .select({ s: sessionEvents.seq })
        .from(sessionEvents)
        .where(and(eq(sessionEvents.agentId, agentId), eq(sessionEvents.seq, q.around)));
      if (!exists.length) return null;
      from = Math.max(floor, q.around - Math.floor((q.limit - 1) / 2));
    } else {
      const end = (q.before ?? last + 1) - 1;
      from = Math.max(floor, end - q.limit + 1);
    }
    const rows = await this.db
      .select()
      .from(sessionEvents)
      .where(
        and(
          eq(sessionEvents.agentId, agentId),
          gt(sessionEvents.seq, from - 1),
          ...(q.before !== undefined ? [lt(sessionEvents.seq, q.before)] : []),
        ),
      )
      .orderBy(asc(sessionEvents.seq))
      .limit(q.limit);
    const events = await this.rowsToDto(agentId, rows);
    // The edges come from the rows read, not the events kept: a row left out (unreadable) is still behind the window,
    // so newest rows that no longer parse don't leave `hasMore.after` true for good.
    const first = rows[0]?.seq ?? from;
    const lastShown = rows.at(-1)?.seq ?? 0;
    return { events, from, hasMore: { before: first > floor, after: lastShown < last } };
  }

  /** The stored results of the named calls of one agent, in seq order (the session digest's tool outcomes). */
  async toolResults(
    agentId: string,
    callIds: string[],
  ): Promise<Array<{ callId: string; isError: boolean; text: string }>> {
    if (!callIds.length) return [];
    const rows = await this.db
      .select({ payload: sessionEvents.payload })
      .from(sessionEvents)
      .where(
        and(
          eq(sessionEvents.agentId, agentId),
          eq(sessionEvents.type, "tool_result"),
          inArray(sql`${sessionEvents.payload}->>'callId'`, callIds),
        ),
      )
      .orderBy(asc(sessionEvents.seq));
    // A call id that came back more than once keeps its newest result only.
    const newest = new Map<string, { callId: string; isError: boolean; text: string }>();
    for (const { payload } of rows) {
      const p = payload as { callId: string; isError: boolean; text: string };
      newest.delete(p.callId);
      newest.set(p.callId, { callId: p.callId, isError: p.isError, text: p.text });
    }
    return [...newest.values()];
  }

  /**
   * Which of the named calls of one agent have a stored result after `afterSeq` (a call's result is always after the
   * call), and whether it was an error. One bounded query: the session digest's tool outcomes across pages.
   */
  async toolOutcomes(
    agentId: string,
    callIds: string[],
    afterSeq: number,
  ): Promise<Map<string, boolean>> {
    const out = new Map<string, boolean>();
    if (!callIds.length) return out;
    const rows = await this.db
      .select({
        callId: sql<string>`${sessionEvents.payload}->>'callId'`,
        isError: sql<boolean>`(${sessionEvents.payload}->>'isError')::boolean`,
      })
      .from(sessionEvents)
      .where(
        and(
          eq(sessionEvents.agentId, agentId),
          eq(sessionEvents.type, "tool_result"),
          inArray(sql`${sessionEvents.payload}->>'callId'`, callIds),
          gt(sessionEvents.seq, afterSeq),
        ),
      );
    for (const r of rows) out.set(r.callId, r.isError);
    return out;
  }

  // turns
  async openTurn(
    agentId: string,
    credentialId: string | null,
    tx: Exec = this.db,
  ): Promise<string> {
    const id = randomUUID();
    await tx.insert(turns).values({ id, agentId, credentialId, startedAt: new Date() });
    return id;
  }
  /**
   * `endEventSeq` is the turn's `turn_end` seq for a normal close; otherwise (an exit, a boot close) the turn's last
   * event seq, null when it has none (I1 §6.3).
   */
  async closeTurn(turnId: string, d: TurnClose, tx: Exec = this.db, endEventSeq?: number) {
    const u = d.usage;
    await tx
      .update(turns)
      .set({
        endedAt: new Date(),
        endEventSeq:
          endEventSeq ?? sql`(select max(seq) from session_events where turn_id = ${turnId})`,
        isError: d.isError,
        terminalReason: d.terminalReason ?? null,
        originKind: d.originKind ?? null,
        ...(u
          ? {
              model: u.model,
              inputTokens: u.inputTokens,
              outputTokens: u.outputTokens,
              cachedInputTokens: u.cachedInputTokens,
              cacheWriteTokens: u.cacheWriteTokens ?? null,
              reasoningTokens: u.reasoningTokens ?? null,
              costUsd: u.costUsd,
            }
          : {}),
      })
      .where(eq(turns.id, turnId));
  }

  /**
   * S10 §5.2: the turn's task when every delivered non-system message carries that one task (a lower bound): any
   * message without it (a human's, an agent's, a schedule's) or of another task leaves the turn unattributed.
   */
  async attributeTask(turnId: string, tx: Exec): Promise<void> {
    await tx.execute(sql`
      update turns set task_id = (
        select min(task_id) from messages
        where delivered_turn_id = ${turnId} and kind not in ('system', 'peer_joined', 'peer_left')
        having count(*) > 0 and count(*) = count(task_id) and count(distinct task_id) = 1
      )
      where id = ${turnId}`);
  }
  /** One transaction: stamp `stampIds` with the turn (when given), close it, and attribute it when `attribute` is true. */
  async closeTurnWith(
    turnId: string,
    d: TurnClose,
    stampIds: string[],
    attribute: boolean,
    endEventSeq?: number,
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      await this.setDeliveredTurn(stampIds, turnId, tx);
      await this.closeTurn(turnId, d, tx, endEventSeq);
      if (attribute) await this.attributeTask(turnId, tx);
    });
  }

  /**
   * Boot (spec §5.7 step 3): turns still open when the server stopped are closed as `server_restarted`, errors.
   * In the same transaction each agent's delivered, unstamped `message` rows written after its previous closed turn
   * ended are stamped with its turn (I1 §6.3; older ones belong to no turn): the
   * starting batch is stamped only at close, so a restart leaves it unstamped. Absorbed rows were stamped when written.
   * Returns the ids of the agents that had one.
   */
  async closeDanglingTurns(): Promise<string[]> {
    return this.db.transaction(async (tx) => {
      const open = await tx
        .select({ id: turns.id, agentId: turns.agentId })
        .from(turns)
        .where(isNull(turns.endedAt))
        .for("update");
      for (const t of open) {
        await tx.execute(sql`
          update messages set delivered_turn_id = ${t.id}
          where to_id = ${t.agentId} and kind = 'message' and state = 'delivered'
            and delivered_turn_id is null and delivered_event_seq is not null
            and delivered_event_seq > coalesce((select max(end_event_seq) from turns
              where agent_id = ${t.agentId} and ended_at is not null and id <> ${t.id}), 0)`);
        await this.closeTurn(t.id, { isError: true, terminalReason: "server_restarted" }, tx);
      }
      return [...new Set(open.map((t) => t.agentId))];
    });
  }

  /**
   * The end-of-loop outcome of an agent's loop since `since`. `told`: it sent a message or a task comment in the loop.
   * `owed`: the distinct principals whose rows were delivered to it in the loop and still wait for its answer, in
   * first-delivered order. Owed (spec §4.5, the CPO's rule): a human's message, a task assigned to the agent, and a
   * task comment that mentions it (stored text holds `<@ref>` or `<@ref|handle>`). A row redirected from an archived
   * session (B3 §8.3, Q62) counts by the same rules, and its comment also when it mentions that session. Never owed: an agent's message (a
   * report's update doesn't make its manager owe a reply), a comment that reached it only as the assignee, Brownie and
   * scheduled rows. A message is answered by a message from the agent to that sender; a task row by that or by a
   * comment of the agent on that task.
   */
  async loopOutcome(agentId: string, since: Date): Promise<{ told: boolean; owed: string[] }> {
    const [t] = await this.db.execute<{ told: boolean }>(sql`
      select (exists (select 1 from messages where kind = 'message' and from_id = ${agentId} and created_at >= ${since.toISOString()}::timestamptz)
           or exists (select 1 from task_comments where author_id = ${agentId} and created_at >= ${since.toISOString()}::timestamptz)) as told`);
    // A task assignment row carries no sender: its sender is whoever made the assignment, the actor of the task's
    // latest `created`/`assignee` event at or before the row.
    const owed = await this.db.execute<{ sender: string }>(sql`
      with rows as (
        select m.kind, m.task_id, m.delivered_at, m.body, m.redirected_from,
          case when m.kind = 'task_assigned' then (
            select e.actor_id from task_events e
            where e.task_id = m.task_id and e.type in ('created', 'assignee') and e.at <= m.created_at
            order by e.at desc, e.id desc limit 1)
          else coalesce(m.from_id, m.author_id) end as sender
        from messages m
        where m.to_id = ${agentId} and m.delivered_at >= ${since.toISOString()}::timestamptz
          and m.kind in ('message', 'task_assigned', 'task_comment')
      )
      select r.sender
      from rows r
      join principals sp on sp.id = r.sender
      join principals me on me.id = ${agentId}
      left join principals rf on rf.id = r.redirected_from
      where r.sender <> ${agentId}
        and (
          (r.kind = 'message' and sp.kind = 'human')
          or r.kind = 'task_assigned'
          or (r.kind = 'task_comment'
            and (strpos(r.body, '<@' || me.ref || '>') > 0 or strpos(r.body, '<@' || me.ref || '|') > 0
              or strpos(r.body, '<@' || rf.ref || '>') > 0 or strpos(r.body, '<@' || rf.ref || '|') > 0))
        )
        and not exists (
          select 1 from messages a
          where a.kind = 'message' and a.from_id = ${agentId} and a.to_id = r.sender and a.created_at > r.delivered_at)
        and (r.kind = 'message' or not exists (
          select 1 from task_comments c
          where c.author_id = ${agentId} and c.task_id = r.task_id and c.created_at > r.delivered_at))
      group by r.sender
      order by min(r.delivered_at), r.sender`);
    return { told: t?.told === true, owed: owed.map((r) => r.sender) };
  }

  /**
   * B2 §10 (Q79): the humans whose message `agentId` received since `since` (its current loop's start), once each, in
   * the order their first one arrived.
   */
  async humanSendersSince(agentId: string, since: Date): Promise<string[]> {
    const rows = await this.db.execute<{ sender: string }>(sql`
      select m.from_id as sender
      from messages m
      join principals p on p.id = m.from_id and p.kind = 'human'
      where m.to_id = ${agentId} and m.kind = 'message'
        and m.delivered_at >= ${since.toISOString()}::timestamptz
      group by m.from_id
      order by min(m.delivered_at), m.from_id`);
    return rows.map((r) => r.sender);
  }

  /**
   * A session's derived first message (spec §3.1.1, PL2): the earliest message to it, from whoever wrote first.
   * Undefined when none has been written.
   */
  async firstMessageOf(agentId: string): Promise<FirstMessage | undefined> {
    return (await firstMessagesOf(this.db, [agentId])).get(agentId);
  }

  // messages
  /** A message to an agent. The clock is the server's (spec §7.3), never the column default. Returns the joined row. */
  async createMessage(
    m: {
      from: { userId: string } | { agentId: string };
      toAgentId: string;
      /** The full recipient list as principal ids, this row's agent among them. */
      recipientIds: string[];
      body: string;
      urgent: boolean;
      fromToolUseId?: string | null;
      clientMessageId?: string | null;
      attachments?: MessageAttachment[] | null;
      /** `loop_held` parks the row under an open loop hold (I8 §6.3); it is never handed over. */
      state?: "pending" | "loop_held";
      loopHoldId?: string | null;
      /** B3 §8.3: the archived session this row was meant for (`toAgentId` is its parent). */
      redirectedFrom?: string | null;
    },
    tx: Exec = this.db,
  ): Promise<PendingRow> {
    const id = randomUUID();
    await tx.insert(messages).values({
      id,
      kind: "message",
      ...(m.state ? { state: m.state } : {}),
      redirectedFrom: m.redirectedFrom ?? null,
      loopHoldId: m.loopHoldId ?? null,
      clientMessageId: m.clientMessageId ?? null,
      attachments: m.attachments?.length ? m.attachments : null,
      fromId: "userId" in m.from ? m.from.userId : m.from.agentId,
      toId: m.toAgentId,
      recipientIds: m.recipientIds,
      body: m.body,
      urgent: m.urgent,
      fromToolUseId: m.fromToolUseId ?? null,
      createdAt: this.clock(),
    });
    return this.pendingRow(id, tx);
  }
  /**
   * U3 §13.2: a human's send carrying the client's id. The unique partial index on (`from_id`,
   * `client_message_id`, `to_id`) decides: a repeat (the same sender, id and recipient agent, at any later
   * time, or concurrently) inserts nothing and returns the original row with `created: false`.
   */
  async createClientMessage(
    m: {
      fromUserId: string;
      toAgentId: string;
      recipientIds: string[];
      body: string;
      urgent: boolean;
      clientMessageId: string;
      attachments?: MessageAttachment[] | null;
      /** B3 §8.3: the archived session this row was meant for (`toAgentId` is its parent). */
      redirectedFrom?: string | null;
    },
    tx: Exec = this.db,
  ): Promise<{ row: PendingRow; created: boolean }> {
    const id = randomUUID();
    const inserted = await tx
      .insert(messages)
      .values({
        id,
        kind: "message",
        redirectedFrom: m.redirectedFrom ?? null,
        clientMessageId: m.clientMessageId,
        attachments: m.attachments?.length ? m.attachments : null,
        fromId: m.fromUserId,
        toId: m.toAgentId,
        recipientIds: m.recipientIds,
        body: m.body,
        urgent: m.urgent,
        createdAt: this.clock(),
      })
      .onConflictDoNothing({
        target: [messages.fromId, messages.clientMessageId, messages.toId],
        where: sql`${messages.clientMessageId} is not null`,
      })
      .returning({ id: messages.id });
    if (inserted.length) return { row: await this.pendingRow(id, tx), created: true };
    const existing = (await this.byClientMessageId(m.fromUserId, m.clientMessageId, tx)).find(
      (r) => r.toId === m.toAgentId,
    );
    if (!existing)
      throw new Error(`client message ${m.clientMessageId} conflicted but isn't there`);
    return { row: existing, created: false };
  }
  /** U3 §13.2: the joined rows (one per recipient agent) a sender's earlier send with this client id wrote, whatever their state. */
  async byClientMessageId(
    fromUserId: string,
    clientMessageId: string,
    tx: Exec = this.db,
  ): Promise<PendingRow[]> {
    const rows = await this.joined(tx).where(
      and(eq(messages.fromId, fromUserId), eq(messages.clientMessageId, clientMessageId)),
    );
    return rows.sort(
      (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id),
    );
  }
  /** A report's fact or a peer event (the org's rows about an agent's neighbours), pending until written (spec §8). Returns the joined row. */
  async createOrgRow(
    m: {
      kind: "system" | "peer_joined" | "peer_left";
      toAgentId: string;
      fromAgentId?: string;
      subjectAgentId?: string;
      /** A fact's source event in the subject's session. */
      subjectSeq?: number;
      notice?: string;
      body: string;
    },
    tx: Exec = this.db,
  ): Promise<PendingRow> {
    const id = randomUUID();
    await tx.insert(messages).values({
      id,
      kind: m.kind,
      toId: m.toAgentId,
      fromId: m.fromAgentId ?? null,
      subjectAgentId: m.subjectAgentId ?? null,
      subjectSeq: m.subjectSeq ?? null,
      notice: m.notice ?? null,
      body: m.body,
      createdAt: this.clock(),
    });
    return this.pendingRow(id, tx);
  }
  /**
   * S8: a task message to an agent, pending until the runtime renders it. `task_assigned` and `task_update` are from
   * Brownie (no sender columns); a `task_comment` is from its author. Returns the joined row.
   */
  async createTaskMessage(
    tx: Exec,
    m: {
      kind: "task_assigned" | "task_comment" | "task_update";
      taskId: string;
      commentId?: string;
      notice?: TaskNotice;
      from?: { userId: string } | { agentId: string };
      toAgentId: string;
      body: string;
      /** `loop_held` parks the row under an open loop hold (I8 §6.3); it is never handed over. */
      state?: "pending" | "loop_held";
      loopHoldId?: string | null;
      /** B3 §8.3: the archived session this row was meant for (`toAgentId` is its parent). */
      redirectedFrom?: string;
    },
  ): Promise<PendingRow> {
    const id = randomUUID();
    await tx.insert(messages).values({
      id,
      kind: m.kind,
      taskId: m.taskId,
      redirectedFrom: m.redirectedFrom ?? null,
      commentId: m.commentId ?? null,
      notice: m.notice ?? null,
      fromId: m.from ? ("userId" in m.from ? m.from.userId : m.from.agentId) : null,
      toId: m.toAgentId,
      body: m.body,
      ...(m.state ? { state: m.state } : {}),
      loopHoldId: m.loopHoldId ?? null,
      createdAt: this.clock(),
    });
    return this.pendingRow(id, tx);
  }
  /** One row with the same joins as the queue (sender handle, subject handle and name), whatever its state. */
  async pendingRow(id: string, tx: Exec = this.db): Promise<PendingRow> {
    const [r] = await this.joined(tx).where(eq(messages.id, id));
    if (!r) throw new Error(`message ${id} not found`);
    return r;
  }
  /** S9: the joined row if it is still `pending` (rejected, delivered or gone: undefined). Re-reads what a firing replaced. */
  async pendingJoined(id: string, tx: Exec = this.db): Promise<PendingRow | undefined> {
    const [r] = await this.joined(tx).where(
      and(eq(messages.id, id), eq(messages.state, "pending")),
    );
    return r;
  }
  /**
   * S9 §8.2 rule 1: the rendered content of every `scheduled` row in a batch, written back in the transaction that
   * records the delivery, so the row says exactly what the agent read.
   */
  async writeBackScheduled(
    rows: Pick<MessageRow, "id" | "body" | "authorId" | "dueAt" | "firings" | "late">[],
    tx: Exec,
  ): Promise<void> {
    for (const r of rows)
      await tx
        .update(messages)
        .set({
          body: r.body,
          authorId: r.authorId,
          dueAt: r.dueAt,
          firings: r.firings,
          late: r.late,
        })
        .where(eq(messages.id, r.id));
  }
  private joined(tx: Exec) {
    const sa = alias(agents, "sa");
    const au = alias(principals, "au");
    const fp = alias(principals, "fp");
    const sp = alias(principals, "sp");
    const rp = alias(principals, "rp");
    const q = tx
      .select({
        m: messages,
        fromHandle: shownHandle(fp),
        fromRef: fp.ref,
        fromKind: fp.kind,
        subjectHandle: shownHandle(sp),
        subjectRef: sp.ref,
        subjectDisplayName: sa.displayName,
        taskNumber: tasks.number,
        taskTitle: tasks.title,
        scheduleNumber: schedules.number,
        scheduleZone: schedules.timezone,
        authorRef: au.ref,
        authorKind: au.kind,
        redirectedFromRef: rp.ref,
      })
      .from(messages)
      .leftJoin(fp, eq(fp.id, messages.fromId))
      .leftJoin(sa, eq(sa.id, messages.subjectAgentId))
      .leftJoin(sp, eq(sp.id, messages.subjectAgentId))
      .leftJoin(tasks, eq(tasks.id, messages.taskId))
      .leftJoin(schedules, eq(schedules.id, messages.scheduleId))
      .leftJoin(au, eq(au.id, messages.authorId))
      .leftJoin(rp, eq(rp.id, messages.redirectedFrom));
    return {
      where: async (w: SQL | undefined, order: SQL[] = []): Promise<PendingRow[]> => {
        const rows = await q.where(w).orderBy(...order);
        // One lookup gives every recipient of every row its ref (the envelope's `to`), as `<@ref>`: the system's read
        // of ids the rows hold, rendered per reader at delivery.
        const recipients = await principalsByIds(
          tx,
          rows.flatMap((r) => r.m.recipientIds ?? []),
          SYSTEM,
        );
        return rows.map(({ m, scheduleNumber, authorRef, redirectedFromRef, ...rest }) => ({
          ...m,
          ...rest,
          recipientMentions:
            m.recipientIds?.map((id) => {
              const p = recipients.get(id);
              if (!p) throw new Error(`message ${m.id} names no principal ${id}`);
              return mentionOf(p.ref);
            }) ?? null,
          scheduleKey: scheduleNumber === null ? null : formatKey("S", scheduleNumber),
          authorMention: authorRef ? mentionOf(authorRef) : null,
          redirectedFromMention: redirectedFromRef ? mentionOf(redirectedFromRef) : null,
        }));
      },
    };
  }
  async pendingMessages(agentId: string) {
    return this.db
      .select()
      .from(messages)
      .where(and(eq(messages.toId, agentId), eq(messages.state, "pending")))
      .orderBy(asc(messages.createdAt), asc(messages.id));
  }
  /**
   * A system notice from `@brownie`. One pending notice of each type per agent: a second one replaces the pending
   * one's body (same row); a written (delivered) one, or one in `inFlightIds`, is never touched.
   *
   * `config_changed` (I2 §7.3) and `report_config_changed` (I7 §8.2) merge instead: the pending body's lines and the new body's are merged into their
   * net change (`mergeChangeLines`: flips that cancel out drop; when nothing is left the pending row is deleted and `{ id, dropped }` names it), sorted, instead
   * of replaced (no other type's body has lines to unite), and the row's `createdAt` moves to now, because it now holds a change newer than any process already
   * running (the runtime holds such rows for the next process). Serialised per agent and type (and subject, for
   * `report_config_changed`: one row per manager and report), so two concurrent merges never create two rows. The
   * merged body keeps the newest header.
   *
   * `viewport_handback` and `viewport_tasks_stopped` always insert: each hand-back is its own notice (viewport spec §5.4),
   * so a second one before the first is delivered keeps the first's pause window, skips and note; likewise each failed
   * Stop and take over's (§5.2), whose row bounds what a later boot lists, so its stopped tasks and skips must reach the
   * agent. Rows are read in `createdAt` order, so two of them reach the agent in the order they happened.
   * So does `project_changed` (projects spec §5): added and then removed are both told.
   */
  createNotice(
    m: NoticeInput & { notice: Exclude<NoticeType, ConfigNoticeType> },
    o?: NoticeOptions,
  ): Promise<MessageRow>;
  createNotice(m: NoticeInput, o?: NoticeOptions): Promise<MessageRow | DroppedNotice>;
  async createNotice(m: NoticeInput, o: NoticeOptions = {}): Promise<MessageRow | DroppedNotice> {
    if (
      m.notice === "viewport_handback" ||
      m.notice === "viewport_tasks_stopped" ||
      m.notice === "project_changed"
    )
      return this.insertNotice(m, this.db);
    const inFlightIds = o.inFlightIds ?? [];
    const pendingOne = and(
      eq(messages.toId, m.toAgentId),
      eq(messages.kind, "system"),
      eq(messages.notice, m.notice),
      eq(messages.state, "pending"),
      m.subjectAgentId
        ? eq(messages.subjectAgentId, m.subjectAgentId)
        : isNull(messages.subjectAgentId),
      ...(inFlightIds.length ? [notInArray(messages.id, inFlightIds)] : []),
    );
    if (m.notice === "config_changed" || m.notice === "report_config_changed")
      return this.db.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${`notice:${m.notice}:${m.toAgentId}:${m.subjectAgentId ?? ""}`}))`,
        );
        const [pending] = await tx
          .select()
          .from(messages)
          .where(pendingOne)
          .orderBy(asc(messages.createdAt), asc(messages.id))
          .limit(1)
          .for("update");
        if (pending) {
          const lines = mergeChangeLines(
            parseConfigNotice(pending.body),
            parseConfigNotice(m.body),
          );
          // Flips that cancel out leave nothing to tell: the pending notice goes, and none is sent (#360).
          if (!lines.length) {
            await tx.delete(messages).where(eq(messages.id, pending.id));
            return { id: pending.id, dropped: true as const };
          }
          const body = renderConfigNotice(lines, m.body.split("\n", 1)[0]);
          const [row] = await tx
            .update(messages)
            .set({ body, createdAt: this.clock() })
            .where(eq(messages.id, pending.id))
            .returning();
          if (!row) throw new Error("update returned no row");
          return row;
        }
        return this.insertNotice(m, tx);
      });
    const [existing] = await this.db
      .update(messages)
      .set({ body: m.body })
      .where(pendingOne)
      .returning();
    if (existing) return existing;
    return this.insertNotice(m, this.db);
  }
  /** The always-insert half of `createNotice`: a new `system` row, inside `tx`. */
  async insertNotice(
    m: { toAgentId: string; notice: NoticeType; body: string; subjectAgentId?: string },
    tx: Exec,
  ): Promise<MessageRow> {
    const [row] = await tx
      .insert(messages)
      .values({
        id: randomUUID(),
        kind: "system",
        notice: m.notice,
        toId: m.toAgentId,
        subjectAgentId: m.subjectAgentId ?? null,
        body: m.body,
        createdAt: this.clock(),
      })
      .returning();
    if (!row) throw new Error("insert returned no row");
    return row;
  }
  /**
   * Pending system notices describe the old session; "Start a new session" drops them. Not a form request's outcome
   * (answered, declined, expired): it is the requester's only copy of the answer and holds in any session.
   */
  async deletePendingNotices(agentId: string): Promise<void> {
    await this.db
      .delete(messages)
      .where(
        and(
          eq(messages.toId, agentId),
          eq(messages.kind, "system"),
          eq(messages.state, "pending"),
          or(isNull(messages.notice), notInArray(messages.notice, [...SESSION_PROOF_NOTICES])),
        ),
      );
  }
  /** Pending items in delivery order (system notices first, then by age), as the joined row. */
  async pendingQueue(agentId: string): Promise<PendingRow[]> {
    return this.joined(this.db).where(
      // A row of a kind since removed from MESSAGE_KINDS is never loaded (nor marked delivered): it stays pending.
      and(
        eq(messages.toId, agentId),
        eq(messages.state, "pending"),
        inArray(messages.kind, [...MESSAGE_KINDS]),
      ),
      [sql`(${messages.kind} = 'system') desc`, asc(messages.createdAt), asc(messages.id)],
    );
  }
  /** `toId`: only rows still addressed to the recipient flip, so a row an End moved to main is never marked by the session. */
  async markDelivered(ids: string[], tx: Exec = this.db, toId?: string) {
    if (ids.length)
      await tx
        .update(messages)
        .set({ state: "delivered", deliveredAt: new Date() })
        .where(and(inArray(messages.id, ids), toId ? eq(messages.toId, toId) : undefined));
  }
  async markPending(ids: string[], tx: Exec = this.db) {
    if (ids.length)
      await tx
        .update(messages)
        .set({
          state: "pending",
          deliveredAt: null,
          deliveredTurnId: null,
          deliveredEventSeq: null,
        })
        .where(inArray(messages.id, ids));
  }
  async setDeliveredTurn(ids: string[], turnId: string, tx: Exec = this.db) {
    if (ids.length)
      await tx.update(messages).set({ deliveredTurnId: turnId }).where(inArray(messages.id, ids));
  }
  /** The recipient's session event that carries the delivered batch (spec §11); written with the batch. */
  async setDeliveredEventSeq(ids: string[], seq: number, tx: Exec = this.db, toId?: string) {
    if (ids.length)
      await tx
        .update(messages)
        .set({ deliveredEventSeq: seq })
        .where(and(inArray(messages.id, ids), toId ? eq(messages.toId, toId) : undefined));
  }
  /** One message row as stored, whatever its state; undefined when there is none. */
  async messageRow(id: string): Promise<MessageRow | undefined> {
    const [r] = await this.db.select().from(messages).where(eq(messages.id, id));
    return r;
  }
  /**
   * U3 §6.4: cancels a message only while nothing has written it (`pending` and no delivery event). False when the
   * row was written, rejected or already cancelled meanwhile.
   */
  async cancelPending(id: string): Promise<boolean> {
    const rows = await this.db
      .update(messages)
      .set({ state: "cancelled" })
      .where(
        and(eq(messages.id, id), eq(messages.state, "pending"), isNull(messages.deliveredEventSeq)),
      )
      .returning({ id: messages.id });
    return rows.length > 0;
  }
  /** U3 §6.4: a cancelled message is pending again. False when it wasn't cancelled. */
  async restoreCancelled(id: string): Promise<boolean> {
    const rows = await this.db
      .update(messages)
      .set({ state: "pending" })
      .where(and(eq(messages.id, id), eq(messages.state, "cancelled")))
      .returning({ id: messages.id });
    return rows.length > 0;
  }
  /**
   * The recipient was archived between the send check and the hand-off: the row tells the truth (spec §7.3). Resolves
   * to the row's human sender when it changed, for their `chat_changed`.
   */
  async markRejected(id: string, tx: Exec = this.db): Promise<string | null> {
    const [row] = await tx
      .update(messages)
      .set({ state: "rejected" })
      .where(and(eq(messages.id, id), eq(messages.state, "pending")))
      .returning({ from: humanSender });
    return row?.from ?? null;
  }

  /** One message with the events that show it on each side (spec §11); from and to rendered as in the inbox. */
  async messageLookup(id: string, viewer: Viewer): Promise<MessageLookup | undefined> {
    const fp = alias(principals, "fp");
    const tp = alias(principals, "tp");
    const [r] = await this.db
      .select({
        m: messages,
        fromHandle: shownHandle(fp),
        fromRef: fp.ref,
        fromKind: fp.kind,
        toHandle: shownHandle(tp),
        toRef: tp.ref,
        toKind: tp.kind,
        scheduleNumber: schedules.number,
      })
      .from(messages)
      .leftJoin(fp, eq(fp.id, messages.fromId))
      .leftJoin(tp, eq(tp.id, messages.toId))
      .leftJoin(schedules, eq(schedules.id, messages.scheduleId))
      .where(and(eq(messages.id, id), inArray(messages.kind, [...MESSAGE_KINDS])));
    if (!r) return undefined;
    const { m } = r;
    // Spec §6.2: a Chief of Staff's action row is its owner's chat only; to anyone else it is no message. Spec §9.3:
    // so is a form request's notice, its addressee's alone.
    if (
      (m.notice === "chat_action" || m.notice === "form_requested") &&
      !(viewer.kind === "human" && viewer.userId === m.toId)
    )
      return undefined;
    // Vis §1: a Chief of Staff the viewer can't see is its owner label, with no handle and no event of its own.
    const hidden = new Map(
      (
        await redactedByRefs(
          this.db,
          [r.fromRef, r.toRef].filter((x): x is string => !!x),
          viewer,
        )
      ).map((p) => [p.ref, p.private.ownerLabel] as const),
    );
    const fromLabel = r.fromRef ? hidden.get(r.fromRef) : undefined;
    const toLabel = r.toRef ? hidden.get(r.toRef) : undefined;
    const out: MessageLookup = {
      id: m.id,
      kind: m.kind as MessageLookup["kind"],
      from:
        m.kind === "scheduled"
          ? "@scheduler"
          : (fromLabel ?? (r.fromHandle ? `@${r.fromHandle}` : "@brownie")),
      fromKind: m.kind === "scheduled" ? "system" : (r.fromKind ?? "system"),
      to: m.toAllHumans ? "everyone" : (toLabel ?? `@${r.toHandle ?? ""}`),
      state: m.state as MessageLookup["state"],
    };
    if (r.scheduleNumber !== null) {
      out.scheduleKey = formatKey("S", r.scheduleNumber);
      if (m.firings) out.firings = m.firings;
      if (m.late) out.late = true;
      if (m.dueAt) out.dueAt = m.dueAt.toISOString();
    }
    if (
      m.state === "delivered" &&
      m.deliveredEventSeq !== null &&
      r.toKind === "agent" &&
      r.toRef &&
      !toLabel
    )
      out.recipientEvent = { agentRef: r.toRef, seq: m.deliveredEventSeq };
    const sender = fromLabel ? undefined : await this.senderEvent(m);
    if (sender) out.senderEvent = sender;
    return out;
  }
  private async senderEvent(m: MessageRow): Promise<{ agentRef: string; seq: number } | undefined> {
    if (!m.fromId || !m.fromToolUseId) return undefined;
    const [row] = await this.db
      .select({ seq: sessionEvents.seq, ref: principals.ref })
      .from(sessionEvents)
      .innerJoin(principals, eq(principals.id, sessionEvents.agentId))
      .where(
        and(
          eq(sessionEvents.agentId, m.fromId),
          eq(sessionEvents.type, "tool_call"),
          sql`${sessionEvents.payload}->>'callId' = ${m.fromToolUseId}`,
        ),
      )
      .limit(1);
    return row ? { agentRef: row.ref, seq: row.seq } : undefined;
  }
}
