import { z } from "zod";
import { agentLiveShape, agentStatusSchema, queueItemSchema } from "./agents.ts";
import { backgroundSchema, taskEndedSchema } from "./background.ts";
import { ACTION_SUBJECT_KINDS, ACTION_VERBS } from "./chat-actions.ts";
import { sessionEventSchema } from "./events.ts";
import { principalItemSchema } from "./principals.ts";
import { liveCronSchema } from "./schedules.ts";
import { opSchema } from "./tool-ops.ts";

/**
 * What a window shows that a push can be about: an agent's chat, any other page of an agent, a task, or one Inbox
 * item's pane (`/inbox?item=<id>`). The server suppresses a push only for what a visible window shows (Slack model); a
 * page showing none of these is `null`.
 */
export const pushViewSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("chat"), agent: z.string() }),
  z.object({ kind: z.literal("agent"), agent: z.string() }),
  z.object({ kind: z.literal("task"), key: z.string() }),
  z.object({ kind: z.literal("inbox"), item: z.string().min(1).max(200) }),
]);
export type PushView = z.infer<typeof pushViewSchema>;

export const clientMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ping") }),
  z.object({
    type: z.literal("subscribe"),
    /** The agent's ref; every `agent` in this protocol is one. */
    agent: z.string(),
    afterSeq: z.number().int().nonnegative(),
  }),
  z.object({ type: z.literal("unsubscribe"), agent: z.string() }),
  /** U3 §11.3: asks for a `reset` live frame holding the full live state (sent on an offset gap). */
  z.object({ type: z.literal("live_snapshot"), agent: z.string() }),
  /** Whether this window is visible and what it shows; the server skips a push for what a visible window shows. */
  z.object({
    type: z.literal("visibility"),
    visible: z.boolean(),
    view: pushViewSchema.nullable(),
  }),
]);
export type ClientMessage = z.infer<typeof clientMessageSchema>;

export const agentStatusFrameSchema = z.object({
  type: z.literal("agent_status"),
  agent: z.string(),
  status: agentStatusSchema,
  turnOpen: z.boolean(),
  lastError: z.string().optional(),
  restartPending: z.boolean(),
  restartWaitingOn: z.number().int().nonnegative(),
  background: backgroundSchema.optional(),
  ended: z.array(taskEndedSchema).optional(),
  crons: z.array(liveCronSchema).optional(),
  stopCronsPending: z.boolean().optional(),
  ...agentLiveShape,
});
export type AgentStatusFrame = z.infer<typeof agentStatusFrameSchema>;

/** One live text item's growth: `offset` is the item length before `append`, in UTF-16 code units. */
const liveTextSchema = z.object({
  itemKey: z.string(),
  offset: z.number().int().nonnegative(),
  append: z.string(),
  capped: z.boolean().optional(),
});

/** A running subagent's counters, from `task_progress` (U3 §12). */
const progressSchema = z.object({
  callId: z.string(),
  description: z.string(),
  subagentType: z.string(),
  toolUses: z.number(),
  /** Absent when the harness reports none per subagent (Antigravity): the line drops the unit. */
  tokens: z.number().optional(),
  durationMs: z.number(),
  lastTool: z.string().optional(),
});
export type SubagentProgress = z.infer<typeof progressSchema>;

/**
 * Token streaming (U3 §11.3), never stored. An absent field means unchanged, `null` means cleared;
 * `retire` lists item keys removed without a persisted row; `reset` replaces the whole
 * live state with this frame's contents.
 */
export const liveFrameSchema = z.object({
  type: z.literal("live"),
  agent: z.string(),
  texts: z.array(liveTextSchema).optional(),
  retire: z.array(z.string()).optional(),
  toolInput: z
    .object({
      callId: z.string(),
      op: opSchema,
      name: z.string(),
      bytes: z.number(),
      target: z.string().optional(),
      create: z.literal(true).optional(),
    })
    .nullable()
    .optional(),
  thinking: z.object({ tokens: z.number() }).nullable().optional(),
  subagents: z.array(progressSchema).optional(),
  reset: z.literal(true).optional(),
});
export type LiveFrame = z.infer<typeof liveFrameSchema>;

/** A typed union: S3 adds frames here; a later `assistant_delta` frame fits without other changes. */
export const serverMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), userId: z.string() }),
  z.object({ type: z.literal("pong") }),
  z.object({ type: z.literal("error"), code: z.string(), message: z.string() }),
  z.object({ type: z.literal("session_event"), agent: z.string(), event: sessionEventSchema }),
  z.object({ type: z.literal("queue"), agent: z.string(), items: z.array(queueItemSchema) }),
  agentStatusFrameSchema,
  liveFrameSchema,
  z.object({ type: z.literal("resync"), agent: z.string() }),
  /** I1 §5.3: the agent's stored command list changed (named apart from Claude's own `system/commands_changed`). */
  z.object({ type: z.literal("agent_commands_changed"), agent: z.string() }),
  z.object({ type: z.literal("supervisor"), running: z.number().int() }),
  z.object({ type: z.literal("inbox_changed") }),
  /** I1 §6.5: per user; their chat with this agent (a message created or changed state, a batch written, a turn started or closed). */
  z.object({ type: z.literal("chat_changed"), agent: z.string() }),
  /** S8: after any task commit (create, change, comment); the list and an open detail page refetch when their key is listed. */
  z.object({ type: z.literal("tasks_changed"), keys: z.array(z.string()) }),
  /** After any change to a project, or to whether one is blocked; the id `everyone` stands for Everyone. */
  z.object({ type: z.literal("projects_changed"), ids: z.array(z.string()) }),
  /** S9: after any schedule commit; the Schedules page, an open edit page and the strip's count refetch. */
  z.object({ type: z.literal("schedules_changed") }),
  /** S10: team settings, users and invites, and the images list changed. */
  z.object({ type: z.literal("settings_changed") }),
  z.object({ type: z.literal("users_changed") }),
  /** A principal was created or its handle, name or state changed: the full item, so the web patches its principals cache. */
  z.object({ type: z.literal("principal_updated"), principal: principalItemSchema }),
  /**
   * I5 §9.5: the Library (skill sources) changed; the Library pages refetch. `addFailed` is
   * the repo of a background GitHub add that failed and whose row was removed: the spec (§10.4) asks for a toast
   * but has no frame for it, so this one optional field carries it.
   */
  z.object({ type: z.literal("library_changed"), addFailed: z.string().optional() }),
  /**
   * I2 §7.2: an agent's effective config changed (one frame per affected agent). Names only: the change lines are in the agent's `config_changed` event.
   */
  z.object({
    type: z.literal("config_changed"),
    agent: z.string().optional(),
  }),
  /**
   * I7 §8.3, spec §6.2: an agent changed the org. Published only for agent actors (a human's own action already toasts
   * in their browser); `by` is the actor's ref, `subject` the action's subject (an agent's ref, a profile's name, a
   * task's key: `subjectKind` says which). A plain agent's frame goes to everyone for `agent_created`,
   * `agent_archived`, `agent_unarchived` and `profile_created` only. A Chief of Staff's goes to its owner for every
   * verb, and to everyone else for those four only, unless its subject is a Chief of Staff (itself included).
   * `detail` is the action's second name when it has one (`ChatAction.detail`: a task's new status, an assignee's or a
   * schedule's target's ref), so a toast can say "moved T-12 to Done"; absent otherwise. Never a value. `agents` is the
   * refs of the agents added to or removed from a project, so a toast can name them. `projectId` is a project's id, so
   * a toast can open its page.
   */
  z.object({
    type: z.literal("org_action"),
    action: z.enum(ACTION_VERBS),
    subjectKind: z.enum(ACTION_SUBJECT_KINDS),
    by: z.string(),
    subject: z.string(),
    detail: z.string().optional(),
    agents: z.array(z.string()).optional(),
    projectId: z.string().optional(),
  }),
]);
export type ServerMessage = z.infer<typeof serverMessageSchema>;
