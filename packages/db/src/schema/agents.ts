import type {
  AccessCapability,
  ChatAction,
  Command,
  FORM_REQUEST_KINDS,
  FormField,
  FormRequestState,
  MessageAttachment,
} from "@brownie/shared";
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigserial,
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { users } from "./auth.ts";
import { principals } from "./principals.ts";
import { projects } from "./projects.ts";
import { runners } from "./runners.ts";
import { schedules } from "./schedules.ts";
import { tasks } from "./tasks.ts";
import { credentials } from "./team.ts";

/** Snapshot of live runtime state, taken every 10 s, used to reap leftovers and report lost work. */
export type RuntimeJournal = {
  /**
   * The runner the process started on (its `runners.id`), recorded at its start: a stop or cleanup follows it, never
   * agent.yaml (whose runner only drives the next start). Absent: unknown, so a cleanup goes through every runner.
   */
  runnerId?: string;
  /** Each process's pid and start time; `comm`, its name, where the journal records names (an SSH Host's). */
  proc?: { pid: number; start: string; comm?: string };
  descendants?: { pid: number; start: string; comm?: string }[];
  tasks: { taskId: string; description: string }[];
  crons: { cronId: string; humanSchedule: string }[];
  /**
   * Task 15b: written before a stop that cuts the open turn short (an interrupted turn's row is already closed), so a
   * boot after a Brownie crash still sends the one `turn_cut_off` nudge. Cleared by the exit that sends it.
   */
  turnWasOpen?: true;
  /** Task 15b: an ambient task was live; the restart's notice says it stopped. */
  ambient?: true;
  takenAt: string;
};

export const agents = pgTable(
  "agents",
  {
    id: text("id")
      .primaryKey()
      .references(() => principals.id),
    displayName: text("display_name").notNull(),
    description: text("description").notNull().default(""),
    sessionId: text("session_id"),
    /** Only 'hibernated' | 'errored' are stored; working/idle are derived in memory. */
    status: text("status").notNull().default("hibernated"),
    kind: text("kind").notNull().default("persistent"),
    /** A session's name as given or generated (at most 24 characters); null for any other kind and for an unnamed session. */
    sessionName: text("session_name"),
    /** A session's starter: the principal that started it; null for any other kind. */
    startedBy: text("started_by").references(() => principals.id),
    /** Where a session was started from: 'main' (a fork of main) or 'empty'; null for any other kind. */
    startedFrom: text("started_from"),
    /** The time until which a session was main, set when its main was ended; null otherwise. */
    wasMainUntil: timestamp("was_main_until", { withTimezone: true }),
    /** The manager: a human or an agent principal. An ephemeral agent's is its spawner (an agent, app-enforced). */
    reportsTo: text("reports_to")
      .notNull()
      .references(() => principals.id, { onDelete: "restrict" }),
    /** Run state: the credential the current or last process started on; what it *should* use is its agent.yaml. */
    startedCredentialId: text("started_credential_id").references(() => credentials.id, {
      onDelete: "set null",
    }),
    /** I2 §11: identity colour 1..12 (`AVATAR_HUES`), null = Auto (seeded from the ref). Identity, not configuration. */
    color: smallint("color"),
    lastError: text("last_error"),
    errorKind: text("error_kind"),
    attempting: boolean("attempting").notNull().default(false),
    /**
     * S6 §9.1 (R4): the current errored episode's `errored` fact was forwarded (to its manager). Set once
     * per episode; cleared with the error. Read at boot so a restart never reports one episode twice.
     */
    erroredReported: boolean("errored_reported").notNull().default(false),
    runtimeJournal: jsonb("runtime_journal").$type<RuntimeJournal>(),
    /** The runner its workload is on (null until it first starts); a runner with agents can't be deleted. */
    workloadRunnerId: uuid("workload_runner_id").references(() => runners.id, {
      onDelete: "restrict",
    }),
    rateLimitNoticeOwed: boolean("rate_limit_notice_owed").notNull().default(false),
    /**
     * T-11 §6.7 (Q7): the Docker inside fallback the agent was last told of ("no_sysbox", "unknown", "no_engine" or
     * "failed"); null after a start that wasn't one. Read at each start, so a Brownie restart never tells it twice.
     */
    dockerInsideNotified: text("docker_inside_notified"),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    /**
     * B3 Q71, Q113: who archived it (an agent or a human); null when Brownie did (a session's idle end) and on rows
     * archived before this column. Cleared on unarchive.
     */
    archivedBy: text("archived_by").references(() => principals.id),
    /** B3 Q75: a session archived by its parent's archive (the cascade). Cleared on unarchive. */
    archivedWithParent: boolean("archived_with_parent").notNull().default(false),
    /**
     * B3 §8.5 (Q112): a deleted session, kept as a tombstone (archived, its handle `~<ref>`) so what others hold still
     * names it. Set by `DELETE /api/agents/:ref` only.
     */
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    terminatedAt: timestamp("terminated_at", { withTimezone: true }),
    /** Who ended it: the spawner or a human; null when Brownie did (the idle TTL). */
    terminatedBy: text("terminated_by").references(() => principals.id),
    /**
     * The human's private Chief of Staff: one per owner (`reports_to`), always persistent. Its powers and its
     * privacy come from `actsAsHuman` and `visibleAgents`, not from this flag alone. It must never move into
     * `agent.yaml`, since a Chief of Staff writes config files (ADR 0025).
     */
    chiefOfStaff: boolean("chief_of_staff").notNull().default(false),
    /** §10: the agent that last wrote `description` (the manager who set it); null when nobody did. */
    descriptionBy: text("description_by").references((): AnyPgColumn => agents.id, {
      onDelete: "set null",
    }),
    /**
     * Runners spec §6.6: the drive subject's generation (`<id>.g<n>`). A move bumps it and the ACLs are rewritten, so an
     * older workload token matches no entry: the stand-in for token revocation, which the drive lacks.
     */
    driveGeneration: integer("drive_generation").notNull().default(0),
    workspacePinned: boolean("workspace_pinned").notNull().default(false),
    workspaceDeletedAt: timestamp("workspace_deleted_at", { withTimezone: true }),
    /** S7 §10.2: the last process start, turn end or delivered batch; read by the TTL sweep. */
    lastActivityAt: timestamp("last_activity_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    // The literal 1..12 mirrors AVATAR_COUNT (packages/shared/src/avatar.ts); a SQL CHECK can't import it.
    check("agents_color", sql`${t.color} IS NULL OR ${t.color} BETWEEN 1 AND 12`),
    check("agents_kind", sql`${t.kind} IN ('persistent','ephemeral','session')`),
    check(
      "agents_started_from",
      sql`${t.startedFrom} IS NULL OR ${t.startedFrom} IN ('main','empty')`,
    ),
    check(
      "agents_session_started",
      sql`${t.kind} <> 'session' OR ${t.startedBy} IS NOT NULL OR ${t.wasMainUntil} IS NOT NULL`,
    ),
    check(
      "agents_terminated_ephemeral",
      sql`${t.kind} = 'ephemeral' OR (${t.terminatedAt} IS NULL AND ${t.terminatedBy} IS NULL)`,
    ),
    check(
      "agents_chief_of_staff_persistent",
      sql`NOT ${t.chiefOfStaff} OR ${t.kind} = 'persistent'`,
    ),
    // One Chief of Staff per human: the owner is `reports_to`, and the partial index refuses a second.
    uniqueIndex("agents_chief_of_staff_owner_unique").on(t.reportsTo).where(sql`${t.chiefOfStaff}`),
    index("agents_spawned_idx").on(t.reportsTo, t.createdAt).where(sql`${t.kind} = 'ephemeral'`),
    // The Ended list (Task 16): newest end first, limit 200. Sessions have their own list (B3 §8.5).
    index("agents_ended_idx")
      .on(sql`coalesce(${t.terminatedAt}, ${t.archivedAt}) desc`)
      .where(
        sql`${t.kind} <> 'session' and (${t.terminatedAt} is not null or ${t.archivedAt} is not null)`,
      ),
  ],
);

/**
 * U3 §13.3: the command list of the agent's last process start (`initialize`). A side table, never a column on
 * `agents`: agent rows are read wholesale (`select().from(agents)`), and a ~60 KB list must not ride along.
 */
export const agentCommands = pgTable("agent_commands", {
  agentId: text("agent_id")
    .primaryKey()
    .references(() => agents.id, { onDelete: "cascade" }),
  commands: jsonb("commands").$type<Command[]>().notNull(),
  harnessVersion: text("harness_version"),
  at: timestamp("at", { withTimezone: true }).notNull(),
});

export const turns = pgTable(
  "turns",
  {
    id: text("id").primaryKey(),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    originKind: text("origin_kind"),
    model: text("model"),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    cachedInputTokens: integer("cached_input_tokens"),
    cacheWriteTokens: integer("cache_write_tokens"),
    reasoningTokens: integer("reasoning_tokens"),
    // Null when the harness reports no cost (a turn's cost may be unknown).
    costUsd: numeric("cost_usd", { precision: 12, scale: 6, mode: "number" }),
    isError: boolean("is_error"),
    terminalReason: text("terminal_reason"),
    // I1 §6.3: the seq of the turn's last event (its `turn_end` for a normal close); null when it has none.
    endEventSeq: integer("end_event_seq"),
    taskId: text("task_id").references(() => tasks.id, { onDelete: "set null" }),
    credentialId: text("credential_id").references(() => credentials.id, { onDelete: "set null" }),
  },
  (t) => [
    index("turns_agent_started_idx").on(t.agentId, t.startedAt),
    index("turns_task_idx").on(t.taskId).where(sql`${t.taskId} is not null`),
    index("turns_credential_started_idx").on(t.credentialId, t.startedAt),
    index("turns_started_idx").on(t.startedAt),
  ],
);

export const sessionEvents = pgTable(
  "session_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    turnId: text("turn_id").references(() => turns.id, { onDelete: "set null" }),
    type: text("type").notNull(),
    payload: jsonb("payload").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("session_events_agent_seq_unique").on(t.agentId, t.seq),
    // S7 §8: an agent's `terminated` event, found without reading its whole log (boot's crash-window query and
    // `ensureTerminatedEvent`). At most one row per terminated agent.
    index("session_events_terminated_idx").on(t.agentId).where(sql`${t.type} = 'terminated'`),
    // Viewport spec §5.7: an agent's takeover and hand-back rows, so boot finds each agent's last one (an open takeover)
    // in one query without reading every log.
    index("session_events_viewport_idx")
      .on(t.agentId, t.seq)
      .where(sql`${t.type} in ('viewport_takeover', 'viewport_handback')`),
    // Loop guard: an agent's operator input, read by the window count without scanning its whole log.
    index("session_events_operator_input_idx")
      .on(t.agentId, t.at)
      .where(sql`${t.type} = 'operator_input'`),
    // A tool_call row found by its call id (the sender-event lookup), without scanning the agent's log.
    index("session_events_call_idx")
      .on(t.agentId, sql`(payload->>'callId')`)
      .where(sql`${t.type} = 'tool_call'`),
    // A tool_result row found by its call id (read_session's outcomes across pages), likewise.
    index("session_events_result_idx")
      .on(t.agentId, sql`(payload->>'callId')`)
      .where(sql`${t.type} = 'tool_result'`),
  ],
);

/**
 * Also hand-written in migration 0002, not declared here: the checks `messages_sender_kind_check`, `messages_state_check`
 * and `messages_recipient_check`, the `(task_id, comment_id)` foreign key to `task_comments` (`messages_task_comment_fk`),
 * and the partial indexes `messages_task_idx` and `messages_schedule_idx`. Change them with a hand-written migration.
 */
export const messages = pgTable(
  "messages",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull().default("message"),
    // The sender principal (an agent or a human); null = Brownie, a notice or a scheduled firing.
    fromId: text("from_id").references(() => principals.id),
    notice: text("notice"),
    subjectAgentId: text("subject_agent_id").references((): AnyPgColumn => agents.id),
    // A report's fact that came from an event in the report's own session: that event's seq (the web's deep link).
    // Null for every other row, and for a fact with no source event (a boot-time crashed or work_lost).
    subjectSeq: integer("subject_seq"),
    // I3: the credential a `system` notice is about; deleting the credential deletes its notices.
    subjectCredentialId: text("subject_credential_id").references(
      (): AnyPgColumn => credentials.id,
      {
        onDelete: "cascade",
      },
    ),
    // The recipient principal; an agent for the agent-only kinds, a human or an agent for messages.
    toId: text("to_id").references(() => principals.id, { onDelete: "cascade" }),
    toAllHumans: boolean("to_all_humans").notNull().default(false),
    // B3 §8.3: the archived session this row was meant for, delivered to its parent (`to_id`) instead. Null otherwise.
    redirectedFrom: text("redirected_from").references((): AnyPgColumn => agents.id),
    fromToolUseId: text("from_tool_use_id"),
    deliveredEventSeq: integer("delivered_event_seq"),
    // I1: the full recipient list of a `kind='message'` row, as principal ids (a fan-out writes one row per recipient).
    recipientIds: text("recipient_ids").array(),
    body: text("body").notNull(),
    urgent: boolean("urgent").notNull().default(false),
    state: text("state").notNull().default("pending"),
    // Loop guard: the open loop hold this message is parked under (state 'loop_held').
    loopHoldId: text("loop_hold_id").references((): AnyPgColumn => loopHolds.id),
    // Viewport spec §6.2: the handoff request a `handoff_requested` notice is about (like `loop_hold_id`).
    handoffRequestId: text("handoff_request_id").references((): AnyPgColumn => handoffRequests.id),
    // Chief of Staff spec §9.2: the form request a `form_requested` notice is about (as `handoff_request_id`).
    formRequestId: text("form_request_id").references((): AnyPgColumn => formRequests.id),
    deliveredTurnId: text("delivered_turn_id").references(() => turns.id, { onDelete: "set null" }),
    // S8: task messages. (task_id, comment_id) is a composite foreign key to task_comments, added in SQL.
    taskId: text("task_id").references((): AnyPgColumn => tasks.id),
    commentId: text("comment_id"),
    // S9: scheduled rows. They carry their author (the schedule's body author can change after the firing).
    scheduleId: text("schedule_id").references((): AnyPgColumn => schedules.id),
    authorId: text("author_id").references(() => principals.id),
    dueAt: timestamp("due_at", { withTimezone: true }),
    firings: integer("firings"),
    late: boolean("late"),
    // U3: the sender's optimistic-row id; idempotent per sender forever.
    clientMessageId: text("client_message_id"),
    // U3 §13.5: the confirmed uploads, for the envelope's UI field (the body carries the `[attached: …]` lines).
    attachments: jsonb("attachments").$type<MessageAttachment[]>(),
    // Chief of Staff spec §6.2: a `chat_action` row's payload (a Chief of Staff's org write, shown in its owner's chat).
    action: jsonb("action").$type<ChatAction>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  },
  (t) => [
    index("messages_to_state_idx").on(t.toId, t.state, t.createdAt),
    // Loop guard: a schedule holds at most one undelivered row per agent, whether it is pending or loop_held.
    uniqueIndex("messages_schedule_pending_idx")
      .on(t.scheduleId, t.toId)
      .where(sql`${t.state} IN ('pending','loop_held') AND ${t.scheduleId} IS NOT NULL`),
    index("messages_from_idx").on(t.fromId, t.createdAt),
    // S10: turn attribution reads a closing turn's delivered messages.
    index("messages_delivered_turn_idx")
      .on(t.deliveredTurnId)
      .where(sql`${t.deliveredTurnId} is not null`),
    uniqueIndex("messages_client_id_unique")
      .on(t.fromId, t.clientMessageId, t.toId)
      .where(sql`${t.clientMessageId} is not null`),
    // I1 §6.3: the chat thread, one direction per scan (to, from), newest first by (created_at, id).
    index("messages_chat_in_idx")
      .on(t.toId, t.fromId, t.createdAt)
      .where(sql`${t.kind} = 'message'`),
    // Chief of Staff spec §6.2: a chat page's action rows, one range per (agent, owner) by time.
    index("messages_chat_action_idx")
      .on(t.fromId, t.toId, t.createdAt)
      .where(sql`${t.notice} = 'chat_action'`),
    // I8: Resume's flip and the inbox's hold counts look rows up by hold.
    index("messages_loop_hold_idx").on(t.loopHoldId).where(sql`${t.loopHoldId} is not null`),
    check("messages_recipients", sql`${t.kind} <> 'message' OR ${t.recipientIds} IS NOT NULL`),
    check(
      "messages_handoff_request",
      sql`${t.handoffRequestId} IS NULL OR (${t.kind} = 'system' AND ${t.notice} = 'handoff_requested')`,
    ),
    check(
      "messages_form_request",
      sql`${t.formRequestId} IS NULL OR (${t.kind} = 'system' AND ${t.notice} = 'form_requested')`,
    ),
    check(
      "messages_action",
      sql`${t.action} IS NULL OR (${t.kind} = 'system' AND ${t.notice} = 'chat_action')`,
    ),
  ],
);

/**
 * Viewport spec §6.2: an agent asks a human to take over its browser (`request_handoff`). At most one open request per
 * agent; a new one resolves the old as `replaced`, a hand-back as `handed_back` (never a cancelled or `stop_failed`
 * one), archive and terminate as `agent_ended`. `reason` is the agent's own text: shown as plain text only, never in a
 * push. The open row is the one truth for the runtime's busy pin (D38).
 */
export const handoffRequests = pgTable(
  "handoff_requests",
  {
    id: text("id").primaryKey(),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    reason: text("reason").notNull(),
    /** The Inbox item's message; set in the request's transaction, right after the insert. */
    messageId: text("message_id").references((): AnyPgColumn => messages.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    /** Browser spec §11: when a request to the same person last updated it in place; restarts the 24 h expiry. */
    updatedAt: timestamp("updated_at", { withTimezone: true }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    /** The principal who resolved it (the replacing agent, the human who handed back); null for Brownie. */
    resolvedBy: text("resolved_by").references(() => principals.id),
    resolution: text("resolution"),
  },
  (t) => [
    uniqueIndex("handoff_requests_open_unique").on(t.agentId).where(sql`${t.resolvedAt} is null`),
    check(
      "handoff_requests_resolution",
      sql`${t.resolution} IS NULL OR ${t.resolution} IN ('handed_back','replaced','agent_ended','expired')`,
    ),
    check("handoff_requests_resolved", sql`(${t.resolvedAt} IS NULL) = (${t.resolution} IS NULL)`),
    check("handoff_requests_reason", sql`char_length(${t.reason}) BETWEEN 1 AND 500`),
  ],
);
export type HandoffRequestRow = typeof handoffRequests.$inferSelect;

/**
 * A text or choice answer's value, or a secret field's choice: never a secret's value (spec §9.2). Keyed by field
 * name; `null` is a skipped optional field.
 */
export type FormAnswer = { value: string } | { mode: "new" | "existing"; secretKey: string } | null;

/**
 * Chief of Staff spec §9: an agent asks the first human up its reporting line for details (`request_form`). Several
 * may be open per agent. The title, reason and labels are the agent's own text: shown as plain text only, never in a
 * push. A secret field's `for` holds the receiving agent's ref, absent for the requester itself. No secret value is
 * ever stored here.
 */
export const formRequests = pgTable(
  "form_requests",
  {
    id: text("id").primaryKey(),
    /** The requester. */
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id),
    /** The addressee: the only human who can see or answer it. */
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /**
     * `form` asks for details; `access` asks a human to turn a capability on (`request_access`); `delete_project` asks
     * to delete an archived project (projects spec §7).
     */
    kind: text("kind").$type<(typeof FORM_REQUEST_KINDS)[number]>().notNull().default("form"),
    /** The capability an access request asks for; null for a form. */
    capability: text("capability").$type<AccessCapability>(),
    /** The project a `delete_project` request is about; null once it is gone. */
    projectId: uuid("project_id").references((): AnyPgColumn => projects.id, {
      onDelete: "set null",
    }),
    /** Its name, which outlives it. An archived project isn't renamed. */
    projectName: text("project_name"),
    /** Set while the delete that approving started runs: the request can't expire, be declined or be withdrawn then. */
    approvingSince: timestamp("approving_since", { withTimezone: true }),
    /** A form's heading; null for the other kinds. */
    title: text("title"),
    reason: text("reason").notNull(),
    fields: jsonb("fields").$type<FormField[]>().notNull(),
    state: text("state").$type<FormRequestState>().notNull().default("open"),
    answers: jsonb("answers").$type<Record<string, FormAnswer>>(),
    declineNote: text("decline_note"),
    /** The Inbox item's message; set in the request's transaction, right after the insert. */
    messageId: text("message_id").references((): AnyPgColumn => messages.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    /** The principal who resolved it (the addressee, or the human who ended the requester); null for Brownie. */
    resolvedBy: text("resolved_by").references(() => principals.id),
  },
  (t) => [
    // The expiry sweep, withdrawal and the push's oldest open request per agent read open rows only.
    index("form_requests_open_idx").on(t.agentId, t.createdAt).where(sql`${t.state} = 'open'`),
    // One open access request per agent and capability: the tool refuses a second one; this backs it under races.
    uniqueIndex("form_requests_open_access_idx")
      .on(t.agentId, t.capability)
      .where(sql`${t.kind} = 'access' AND ${t.state} = 'open'`),
    // One open request per agent and project. By project first, for the reads of the open requests about one.
    uniqueIndex("form_requests_open_deletion_idx")
      .on(t.projectId, t.agentId)
      .where(sql`${t.kind} = 'delete_project' AND ${t.state} = 'open'`),
    check("form_requests_kind", sql`${t.kind} IN ('form','access','delete_project')`),
    check(
      "form_requests_capability",
      sql`${t.capability} IS NULL OR ${t.capability} IN ('browser','docker')`,
    ),
    check(
      "form_requests_kind_shape",
      sql`(${t.kind} = 'form' AND ${t.capability} IS NULL AND ${t.title} IS NOT NULL
          AND ${t.projectId} IS NULL AND ${t.projectName} IS NULL)
        OR (${t.kind} = 'access' AND ${t.capability} IS NOT NULL AND ${t.title} IS NULL
          AND ${t.fields} = '[]'::jsonb AND ${t.state} <> 'provided'
          AND ${t.projectId} IS NULL AND ${t.projectName} IS NULL)
        OR (${t.kind} = 'delete_project' AND ${t.projectName} IS NOT NULL AND ${t.capability} IS NULL
          AND ${t.title} IS NULL AND ${t.fields} = '[]'::jsonb AND ${t.state} <> 'provided')`,
    ),
    check(
      "form_requests_approving",
      sql`${t.approvingSince} IS NULL OR (${t.kind} = 'delete_project' AND ${t.state} = 'open')`,
    ),
    check(
      "form_requests_state",
      sql`${t.state} IN ('open','answered','provided','declined','expired','withdrawn')`,
    ),
    check("form_requests_resolved", sql`(${t.state} = 'open') = (${t.resolvedAt} IS NULL)`),
    check("form_requests_title", sql`char_length(${t.title}) BETWEEN 1 AND 80`),
    check("form_requests_reason", sql`char_length(${t.reason}) BETWEEN 1 AND 500`),
    check(
      "form_requests_decline_note",
      sql`${t.declineNote} IS NULL OR (${t.state} = 'declined' AND char_length(${t.declineNote}) <= 500)`,
    ),
  ],
);
export type FormRequestRow = typeof formRequests.$inferSelect;

/** Loop guard: a held agent pair. At most one open hold per pair; resuming sets resumedAt. */
export const loopHolds = pgTable(
  "loop_holds",
  {
    id: text("id").primaryKey(),
    agentA: text("agent_a")
      .notNull()
      .references(() => agents.id),
    agentB: text("agent_b")
      .notNull()
      .references(() => agents.id),
    openedAt: timestamp("opened_at", { withTimezone: true }).notNull(),
    resumedAt: timestamp("resumed_at", { withTimezone: true }),
    resumedBy: text("resumed_by").references(() => users.id),
  },
  (t) => [
    check("loop_holds_order", sql`${t.agentA} < ${t.agentB}`),
    uniqueIndex("loop_holds_open_unique").on(t.agentA, t.agentB).where(sql`${t.resumedAt} is null`),
  ],
);

/** `inbox_items_kind_check` (the allowed `kind` values) is hand-written in migration 0002, not declared here. */
export const inboxItems = pgTable(
  "inbox_items",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind").notNull().$type<"message" | "mention" | "task_event" | "credential">(),
    messageId: text("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    readAt: timestamp("read_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("inbox_items_user_message_unique").on(t.userId, t.messageId),
    index("inbox_items_user_created_idx").on(t.userId, t.createdAt.desc()),
    // S8: the unread count.
    index("inbox_items_unread_idx").on(t.userId).where(sql`${t.readAt} is null`),
  ],
);
export type InboxItemRow = typeof inboxItems.$inferSelect;

/**
 * U3 §13.5: a file a human uploaded into an agent's workspace (`.brownie/uploads/<stored>`). `message_id` is null until
 * the message carrying it is sent; an unsent row older than 24 hours is swept with its file.
 */
export const uploads = pgTable(
  "uploads",
  {
    id: text("id").primaryKey(),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    uploaderId: text("uploader_id")
      .notNull()
      .references(() => users.id),
    /** Relative to the agent's workdir: `.brownie/uploads/<yyyymmdd>-<id>-<safe>`. */
    storedPath: text("stored_path").notNull(),
    originalName: text("original_name").notNull(),
    kind: text("kind").notNull().$type<"image" | "text" | "file">(),
    bytes: integer("bytes").notNull(),
    sha256: text("sha256").notNull(),
    width: integer("width"),
    height: integer("height"),
    messageId: text("message_id").references(() => messages.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("uploads_message_idx").on(t.messageId),
    // The 24h sweep reads unsent rows by age.
    index("uploads_unsent_idx").on(t.createdAt).where(sql`${t.messageId} is null`),
  ],
);
export type UploadRow = typeof uploads.$inferSelect;

export type AgentRow = typeof agents.$inferSelect;
export type TurnRow = typeof turns.$inferSelect;
export type SessionEventRow = typeof sessionEvents.$inferSelect;
export type MessageRow = typeof messages.$inferSelect;
