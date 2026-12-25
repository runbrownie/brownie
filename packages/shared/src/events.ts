import { z } from "zod";
import { taskKindSchema } from "./background.ts";
import { harnessIdSchema } from "./harnesses/id.ts";
import { envelopeSchema } from "./messaging.ts";
import { planStepsSchema, toolArgsSchema, toolDetailSchema } from "./tool-ops.ts";

/** The call a result or a nested event belongs to (a subagent's tool use names its parent). */
const parent = { parentCallId: z.string().optional() };
/**
 * The reconcile key (U3 §11.1): one stored item's key, which live text uses too. A harness adapter
 * builds it from its own ids, so the event model never names a harness's message layout.
 */
const itemKey = { itemKey: z.string().optional() };
/** A harness's own record of the event, kept as it arrived. Adapters may set it (reserved: the Claude adapter keeps `name` and `input` for now). */
const native = {
  native: z.object({ type: z.string(), payload: z.unknown().optional() }).optional(),
};

export const harnessEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("session_started"),
    sessionId: z.string(),
    model: z.string(),
    cwd: z.string(),
    harness: harnessIdSchema,
    harnessVersion: z.string(),
    mcpServers: z.array(z.object({ name: z.string(), status: z.string() })).optional(),
  }),
  z.object({ type: z.literal("turn_started") }),
  z.object({
    type: z.literal("message_in"),
    messages: z.array(envelopeSchema),
  }),
  z.object({ type: z.literal("assistant_text"), text: z.string(), ...itemKey, ...parent }),
  /** The operation is `args.op`: one discriminator, so `args` must match it (refused otherwise). */
  z.object({
    type: z.literal("tool_call"),
    callId: z.string(),
    name: z.string(),
    input: z.unknown(),
    args: toolArgsSchema,
    ...itemKey,
    ...parent,
    ...native,
  }),
  z.object({
    type: z.literal("tool_result"),
    callId: z.string(),
    isError: z.boolean(),
    text: z.string(),
    detail: toolDetailSchema.optional(),
    ...parent,
    ...native,
  }),
  /** The adapter has taken the user's input (a message or a command) into the turn. */
  z.object({ type: z.literal("input_accepted") }),
  z.object({ type: z.literal("plan_updated"), steps: planStepsSchema }),
  z.object({
    type: z.literal("waiting"),
    reason: z.enum(["sleep", "subagents"]),
    durationMs: z.number().optional(),
  }),
  z.object({
    type: z.literal("retrying"),
    attempt: z.number(),
    max: z.number().optional(),
    message: z.string(),
  }),
  /** Something the harness said that has no neutral event; `nativeType` names it in the harness. */
  z.object({
    type: z.literal("notice"),
    harness: harnessIdSchema,
    nativeType: z.string(),
    text: z.string(),
    level: z.enum(["info", "warning"]),
    payload: z.unknown().optional(),
  }),
  z.object({
    type: z.literal("background_task_started"),
    taskId: z.string(),
    callId: z.string().optional(),
    kind: taskKindSchema,
    description: z.string().optional(),
    subagentType: z.string().optional(),
    /** Antigravity (D27): the child joined while several calls waited, so which call is its own isn't known. */
    uncertain: z.literal(true).optional(),
    command: z.string().optional(),
    commandRedacted: z.literal(true).optional(),
    monitor: z
      .object({ persistent: z.boolean().optional(), timeoutMs: z.number().optional() })
      .optional(),
  }),
  z.object({
    type: z.literal("background_task_finished"),
    taskId: z.string(),
    outcome: z.enum(["completed", "failed", "stopped"]),
    summary: z.string(),
    /** A subagent's totals from `task_notification` (U3 §9.1). */
    usage: z
      .object({ toolUses: z.number(), tokens: z.number(), durationMs: z.number() })
      .optional(),
  }),
  z.object({
    type: z.literal("background_tasks"),
    tasks: z.array(
      z.object({
        taskId: z.string(),
        kind: taskKindSchema,
        description: z.string().optional(),
        ambient: z.boolean().optional(),
        awaited: z.boolean().optional(),
      }),
    ),
  }),
  z.object({
    type: z.literal("cron_created"),
    cronId: z.string(),
    recurring: z.boolean(),
    humanSchedule: z.string(),
    nextFireAt: z.number(),
    durable: z.boolean().optional(),
  }),
  z.object({ type: z.literal("cron_deleted"), cronId: z.string() }),
  z.object({
    type: z.literal("permission_denied"),
    callId: z.string().optional(),
    toolName: z.string(),
    reasonType: z.string(),
    reason: z.string(),
  }),
  z.object({
    type: z.literal("compacted"),
    trigger: z.enum(["manual", "auto"]),
    /** Both or neither: Antigravity reports them only when the context shrank (spec §4, D36). */
    preTokens: z.number().optional(),
    postTokens: z.number().optional(),
    summary: z.string().optional(),
  }),
  z.object({
    type: z.literal("compact_failed"),
    trigger: z.enum(["manual", "auto"]),
    error: z.string(),
  }),
  z.object({ type: z.literal("model_fallback"), message: z.string() }),
  /** I1 §5.1: raw input written to Claude as typed (text or a slash command); the audit record of who sent it. */
  z.object({
    type: z.literal("operator_input"),
    text: z.string(),
    by: z.string(),
    /** Who typed it: a human, or an agent (`send_command`, which has no `clientMessageId`). */
    byKind: z.enum(["human", "agent"]),
    clientMessageId: z.string().optional(),
    entryId: z.string(),
  }),
  /** U3 §13.3: the text a local command (`/context`, `/usage` and its aliases) printed. */
  z.object({ type: z.literal("command_output"), command: z.string(), text: z.string() }),
  z.object({
    type: z.literal("usage"),
    model: z.string(),
    inputTokens: z.number(),
    cachedInputTokens: z.number(),
    cacheWriteTokens: z.number().optional(),
    outputTokens: z.number(),
    reasoningTokens: z.number().optional(),
    /** `null` when the harness reports no cost (a subscription, or a harness that never prices). */
    costUsd: z.number().nullable(),
    durationMs: z.number(),
    numTurns: z.number().optional(),
    apiErrorStatus: z.number().int().optional(),
  }),
  z.object({
    type: z.literal("rate_limited"),
    status: z.string(),
    resetsAt: z.number(),
    rateLimitType: z.string(),
    utilization: z.number().optional(),
  }),
  z.object({
    type: z.literal("rate_limit_status"),
    status: z.enum(["allowed", "allowed_warning", "rejected"]),
    rateLimitType: z.string().optional(),
    utilization: z.number().optional(),
    resetsAt: z.number().optional(),
  }),
  z.object({
    type: z.literal("turn_end"),
    isError: z.boolean(),
    terminalReason: z.string().optional(),
    originKind: z.string().optional(),
    command: z.string().optional(),
    apiErrorStatus: z.number().optional(),
    numTurns: z.number().optional(),
    /** What a later fork cuts after (ACP: the turn's last messageId). */
    cutId: z.string().max(200).optional(),
    /** The context size at the turn's end, for a later fork's §7.7 figure. */
    context: z
      .object({
        tokens: z.number().int().nonnegative(),
        window: z.number().int().positive().optional(),
      })
      .optional(),
  }),
  z.object({
    type: z.literal("error"),
    source: z.enum(["api", "refusal", "spawn", "resume"]),
    message: z.string(),
    detail: z.string().optional(),
    code: z.string().optional(),
    fix: z.enum(["credentials", "secrets", "credential", "runner", "config"]).optional(),
    /** Set by the server on a credential's fault (`fix: "credentials"`): the credential the process ran on, so the row
     *  names the one that failed even after the agent moves to another. Absent when it couldn't be read. */
    credential: z.object({ name: z.string(), kind: z.string() }).optional(),
  }),
  z.object({
    type: z.literal("exited"),
    code: z.number().nullable(),
    signal: z.string().nullable(),
    stderrTail: z.string(),
    expected: z.boolean(),
  }),
]);
export type HarnessEvent = z.infer<typeof harnessEventSchema>;

export const handbackReasonSchema = z.enum([
  "handed_back",
  "cancelled",
  "idle",
  "disconnected",
  "server_restart",
  "agent_ended",
]);
export type HandbackReason = z.infer<typeof handbackReasonSchema>;

/** Appended by the server, never produced by a driver. */
export const serverEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("process_started"),
    resumed: z.boolean(),
    reason: z
      .enum([
        "message",
        "compact",
        "crash_recovery",
        "restart",
        "auth_retry",
        "reset",
        "boot",
        "boot_resume",
        "rate_limit_reset",
        "viewport_handback",
        "queued_items",
        "apply_changes",
        "fact",
        "agent_message",
        "reminder",
        "spawned",
        "task_message",
        "scheduled",
        "raw",
        "unarchived",
        "ex_main_restore",
      ])
      .optional(),
  }),
  z.object({
    type: z.literal("control"),
    cmd: z.enum(["compact", "interrupt", "clear", "restart"]),
    arg: z.string().optional(),
    by: z.string(),
  }),
  z.object({
    type: z.literal("delivery_failed"),
    messageIds: z.array(z.string()),
    reason: z.string(),
  }),
  z.object({
    type: z.literal("session_reset"),
    by: z.string(),
    /**
     * Start over: the ref of the ended session that now holds the earlier conversation (the row's Open link). Absent on
     * the rows Reset session wrote before Start over: they stay (no data migration) and must still load.
     */
    endedSession: z.string().optional(),
  }),
  /**
   * I2 §7.3: the agent's configuration changed (a save or a hand edit of its config files). `changes` are `describeChanges`
   * lines, which never carry a secret value.
   */
  z.object({
    type: z.literal("config_changed"),
    by: z.string(),
    changes: z.array(z.string()),
    /** An approved access request (spec §5.3): the requester's ref, when a human turned a capability on at its ask. */
    requestedBy: z.string().optional(),
  }),
  z.object({ type: z.literal("spawned"), by: z.string(), profile: z.string() }),
  z.object({ type: z.literal("terminated"), by: z.string() }),
  z.object({
    type: z.literal("hibernated"),
    reason: z.string(),
    idleMinutes: z.number().optional(),
    /**
     * `crons_stopped`: the human who stopped the crons (`@handle`). `moved`: the spawner whose move stopped this
     * spawned agent (its mention), recorded when the stop began.
     */
    by: z.string().optional(),
    /** `moved`: the runner the spawned agent moves to with its spawner, its name when the stop began. */
    runner: z.string().optional(),
  }),
  z.object({
    type: z.literal("container"),
    action: z.enum(["created", "recreated", "started"]),
    image: z.string(),
    imageId: z.string(),
    harnessVersion: z.string().optional(),
  }),
  z.object({
    type: z.literal("cleanup"),
    killedProcesses: z.number().int().nonnegative().optional(),
    // "removed": a Restart's last resort after the container stop failed again (spec §9.6).
    container: z.enum(["stopped", "removed"]).optional(),
  }),
  z.object({ type: z.literal("stop_escalated"), how: z.enum(["sigkill", "container_stop"]) }),
  z.object({
    type: z.literal("background_work_lost"),
    reason: z.enum([
      "crash",
      "apply_changes",
      "shutdown",
      "archived",
      "restart",
      "server_restarted",
      "terminated",
      "crons_stopped",
      "moved",
    ]),
    by: z.string().optional(),
    tasks: z.array(z.object({ taskId: z.string(), description: z.string().optional() })),
    crons: z.array(z.object({ cronId: z.string(), humanSchedule: z.string().optional() })),
  }),
  z.object({
    type: z.literal("reconciled"),
    killedProcesses: z.number().int().nonnegative(),
    stoppedContainer: z.boolean(),
  }),
  z.object({
    type: z.literal("rate_limit_paused"),
    credential: z.string(),
    until: z.string(),
    exact: z.boolean(),
  }),
  z.object({ type: z.literal("rate_limit_reset"), credential: z.string() }),
  // A credential replace asked this agent to restart and it could not yet / the restart has now applied it.
  z.object({ type: z.literal("restart_pending"), cause: z.literal("credential") }),
  z.object({ type: z.literal("restart_applied"), cause: z.literal("credential") }),
  z.object({ type: z.literal("mcp_unavailable"), status: z.string() }),
  z.object({ type: z.literal("interrupt_unconfirmed") }),
  // Viewport spec §6.1: `to` is the human's `<@ref>`; `reason` is the agent's own text, shown as plain text only.
  z.object({
    type: z.literal("handoff_requested"),
    to: z.string(),
    reason: z.string().max(500),
  }),
  z.object({
    type: z.literal("viewport_takeover"),
    by: z.string(),
    device: z.string().optional(),
    requestId: z.string().optional(),
    stoppedBackground: z.array(z.string()).optional(),
  }),
  z.object({
    type: z.literal("viewport_handback"),
    by: z.string(),
    driver: z.string(),
    from: z.string(),
    to: z.string(),
    /**
     * Also `stop_failed`, row only: an upgraded takeover whose stop failed, or a fresh one that skipped turns and wrote no
     * `viewport_tasks_stopped` row (no `viewport_takeover` before it), closed by the runtime (viewport spec §5.2).
     */
    reason: z.enum([...handbackReasonSchema.options, "stop_failed"]),
    note: z.string().max(500).optional(),
    requestId: z.string().optional(),
  }),
  z.object({
    type: z.literal("viewport_turn_interrupted"),
    cause: z.enum(["cron", "task", "unknown"]),
    by: z.string(),
    cron: z.object({ id: z.string(), humanSchedule: z.string() }).optional(),
  }),
  z.object({
    type: z.literal("viewport_tasks_stopped"),
    by: z.string(),
    tasks: z.array(z.string()),
    /** Set by the writer: true only for an upgrade's stop that reached held (viewport spec §5.2, §7). */
    tookOver: z.boolean(),
  }),
  // "Drive here" (viewport spec §4.2): the driver moved the drive to another of their own sockets.
  z.object({
    type: z.literal("viewport_driver_moved"),
    by: z.string(),
    from: z.string().max(60).optional(),
    to: z.string().max(60).optional(),
  }),
]);

export type ServerEvent = z.infer<typeof serverEventSchema>;

export const anyEventSchema = z.discriminatedUnion("type", [
  ...harnessEventSchema.options,
  ...serverEventSchema.options,
]);
export type AnyEvent = z.infer<typeof anyEventSchema>;

export const sessionEventSchema = z.object({
  seq: z.number().int().positive(),
  agentRef: z.string(),
  turnId: z.string().nullable(),
  at: z.string(),
  event: anyEventSchema,
  /** field path → original UTF-8 byte length, for strings cut at the 64 KiB cap */
  truncated: z.record(z.string(), z.number()).optional(),
});
export type SessionEvent = z.infer<typeof sessionEventSchema>;
