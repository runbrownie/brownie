import { z } from "zod";

/**
 * A Chief of Staff's org writes, as its chat shows them (spec §6.2): one verb per kind of change. The sensitive ones
 * (`browser_on` … `permissions_loosened`) come from config writes and carry an effect sentence and a Review link.
 * `session_started`, `session_ended` and `session_restored` are a session's start, end and restore, shown in its parent's
 * Chat (B2, B3 §10). `session_reset` is Start over's marker, derived from the event (never stored as a row): the first
 * row of the fresh conversation's Chat, its subject the ex-main and its `detail` the starter's ref when an agent.
 */
export const ACTION_VERBS = [
  "agent_created",
  "agent_updated",
  "agent_archived",
  "agent_unarchived",
  "agent_restarted",
  "profile_created",
  "profile_updated",
  "profile_deleted",
  "kit_created",
  "kit_updated",
  "kit_deleted",
  "source_added",
  "source_updated",
  "source_removed",
  "secret_renamed",
  "secret_deleted",
  "secret_granted",
  "secret_revoked",
  "credential_assigned",
  "credential_removed",
  "settings_changed",
  "schedule_created",
  "schedule_updated",
  "schedule_cancelled",
  "task_created",
  "task_assigned",
  "task_status",
  "browser_on",
  "browser_off",
  "docker_on",
  "docker_off",
  "unsandboxed",
  "permissions_loosened",
  "session_started",
  "session_ended",
  "session_restored",
  "session_reset",
  "project_created",
  "project_updated",
  "project_agents_added",
  "project_agents_removed",
  "project_archived",
  "project_restored",
] as const;
export type ActionVerb = (typeof ACTION_VERBS)[number];

/** What an action is about: what its subject names and where its link goes. */
export const ACTION_SUBJECT_KINDS = [
  "agent",
  "profile",
  "kit",
  "source",
  "secret",
  "credential",
  "settings",
  "schedule",
  "task",
  "project",
] as const;
export type ActionSubjectKind = (typeof ACTION_SUBJECT_KINDS)[number];

/** The sensitive changes a row can record (spec §6.2): what a config write did to what an agent may do. */
export const SENSITIVE_CHANGES = [
  "browser_on",
  "browser_off",
  "docker_on",
  "docker_off",
  "unsandboxed",
  "secret_granted",
  "secret_revoked",
  "credential_assigned",
  "permissions_loosened",
] as const;
export type SensitiveVerb = (typeof SENSITIVE_CHANGES)[number];

/**
 * Whom a sensitive change reached: an agent (by ref), or a kit (by name) when it reached several of its carriers. An
 * agent's `handle` is its handle when the row was written, kept only when the row's owner could see it then (null for a
 * hidden Chief of Staff, and on rows stored before it), so a client can name an agent that is gone since.
 */
export const actionTargetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("agent"), ref: z.string(), handle: z.string().nullable() }),
  z.object({ kind: z.literal("kit"), name: z.string() }),
]);
export type ActionTarget = z.infer<typeof actionTargetSchema>;

/**
 * One agent added to or removed from a project: its ref, and its handle when the row was written, kept only when the
 * row's owner could see it then.
 */
export const actionAgentSchema = z.object({ ref: z.string(), handle: z.string().nullable() });
export type ActionAgent = z.infer<typeof actionAgentSchema>;

/**
 * A sensitive row's parts, so a client renders it from words and names rather than from the stored sentence:
 * `change` is the sensitive change (a config write's row has it as its verb too; a kit's keeps `kit_updated`),
 * `object` the secret's display name or the credential's name it names (null when it names none), `target` whom it
 * reached, and `count` how many visible carriers a kit's change reached when `target` is the kit (else null). All null
 * on every other row. `handle` is an agent subject's handle when the row was written, kept only when the row's owner
 * could see that agent then (null for a hidden Chief of Staff, for every other subject kind, a failed create's tried
 * handle and rows stored before it), so a client names an agent that is gone since without its ref.
 */
export const actionPartsSchema = z.object({
  handle: z.string().nullable(),
  change: z.enum(SENSITIVE_CHANGES).nullable(),
  object: z.string().nullable(),
  target: actionTargetSchema.nullable(),
  count: z.number().int().nullable(),
});
export type ActionParts = z.infer<typeof actionPartsSchema>;

/**
 * Who acted, on a session's rows in its parent's Chat (B2 §10, Q80): a human (with the name), an agent, or Brownie
 * (the idle end). The web picks the row's wording from it; a Chief of Staff's rows carry none.
 */
export const chatActionActorSchema = z.object({
  kind: z.enum(["human", "agent", "system"]),
  name: z.string().optional(),
});
export type ChatActionActor = z.infer<typeof chatActionActorSchema>;

/**
 * A `chat_action` row's payload (spec §6.2). `subject` is a reference or a name, never a value: an agent's ref, a
 * profile's, kit's or credential's name, a source's repo (or name), a secret's display name, a schedule's
 * or task's key. `effect` is a sensitive change's sentence. `detail` is the second name a sentence needs, never a
 * value: the assignee's ref for `task_assigned` (null when unassigned), the new status (`done`) for `task_status`, the
 * target's ref for `schedule_created`, the Config section a loosening or granting row's Review opens (`secrets`; a
 * narrowing one, Browser turned off or a secret revoked, has none); null for every
 * other verb. `carrierRef` is a kit row's one carrier (the agent whose Config Review opens), absent or null when the
 * change reached several or the row isn't a kit's. `failed` with `reason` (the refusal sentence) is a refused
 * write. `turnId` is the Chief of Staff's turn the write happened in, null when it had none open. `change`, `object`,
 * `target` and `count` are a sensitive row's parts (`actionPartsSchema`); `effect` stays its plain sentence for logs
 * and accessible names. `agents` is who a successful row added to or removed from a project, absent on every other.
 * `projectId` is the id of a successful row's project, which its page is at whatever it is called now; absent on every
 * other row and on one stored without it. Only people get it: nothing an agent reads has it.
 */
export const chatActionSchema = actionPartsSchema.extend({
  verb: z.enum(ACTION_VERBS),
  subjectKind: z.enum(ACTION_SUBJECT_KINDS),
  subject: z.string(),
  effect: z.string().nullable(),
  detail: z.string().nullable(),
  agents: z.array(actionAgentSchema).optional(),
  projectId: z.string().optional(),
  carrierRef: z.string().nullable().optional(),
  failed: z.boolean(),
  reason: z.string().nullable(),
  turnId: z.string().nullable(),
  actor: chatActionActorSchema.optional(),
});
export type ChatAction = z.infer<typeof chatActionSchema>;
