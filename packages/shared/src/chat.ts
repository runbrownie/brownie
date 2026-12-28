import { z } from "zod";
import {
  ACTION_SUBJECT_KINDS,
  ACTION_VERBS,
  actionAgentSchema,
  actionPartsSchema,
  chatActionActorSchema,
} from "./chat-actions.ts";
import { formRequestViewSchema } from "./form-requests.ts";
import { messageAttachmentSchema } from "./messaging.ts";

/** I1 §6.3: the entries of one human's chat thread with one agent. */
export const CHAT_OUTCOMES = ["no_reply", "stopped", "error"] as const;
export const chatEntrySchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("message"),
    id: z.string(),
    /** The sender principal; its handle comes from the principals cache. */
    from: z.object({ kind: z.enum(["human", "agent"]), ref: z.string() }),
    body: z.string(),
    /** The full recipient list, by principal ref. */
    recipients: z.array(z.object({ ref: z.string() })),
    urgent: z.boolean(),
    createdAt: z.string(),
    state: z.enum(["pending", "delivered", "rejected"]),
    rejectReason: z.string().optional(),
    attachments: z.array(messageAttachmentSchema).optional(),
    clientMessageId: z.string().optional(),
    /** B3 §8.3: the archived session this message was meant for, delivered to its parent (this thread's agent). */
    redirectedFrom: z.object({ ref: z.string() }).optional(),
  }),
  z.object({
    kind: z.literal("turn_outcome"),
    /** The id of the first of your messages in the batch the turn consumed (the working line's key). */
    key: z.string(),
    turnId: z.string(),
    endedAt: z.string(),
    /** The turn's last event in the session, null when it has none. */
    eventSeq: z.number().int().nullable(),
    outcome: z.enum(CHAT_OUTCOMES),
  }),
  /**
   * Spec §6.2: one org write of a Chief of Staff, in its owner's chat (a `chat_action` row). It sits after the next
   * message the Chief of Staff sent in the same turn, or at the turn's end when none followed. `subjectExists` is
   * false when the subject is gone or never existed (a failed create), so the web shows it as plain text. `detail`,
   * `projectId` and `carrierRef` are `ChatAction`'s, as are a sensitive row's parts (`change`, `object`, `target`,
   * `count`).
   */
  actionPartsSchema.extend({
    kind: z.literal("action"),
    id: z.string(),
    turnId: z.string().nullable(),
    verb: z.enum(ACTION_VERBS),
    subjectKind: z.enum(ACTION_SUBJECT_KINDS),
    subject: z.string(),
    subjectExists: z.boolean(),
    effect: z.string().nullable(),
    detail: z.string().nullable(),
    agents: z.array(actionAgentSchema).optional(),
    projectId: z.string().optional(),
    carrierRef: z.string().nullable().optional(),
    /** Who acted, on a session's rows (`ChatAction.actor`); absent on every other row. */
    actor: chatActionActorSchema.optional(),
    failed: z.boolean(),
    reason: z.string().nullable(),
    createdAt: z.string(),
    /**
     * Where the server placed the row, so a client cache keeps that place (a row is made before the message that
     * tells of it, so its own time would put it above): the instant of the entry it sits after (its message, its
     * turn's end, or its own time when it has no turn), or null while its turn runs and no message has come (the
     * bottom of the chat). Entries sort by (instant, rank), rows of one place by (createdAt, id).
     */
    placedAt: z.string().nullable(),
    /** Ties at `placedAt`: 0 among messages (a row with no turn), 1 just after its message, 2 at its turn's end
     *  (before the turn's outcome, whose rank is 3) or at the bottom. A message ranks 0. */
    rank: z.number().int().min(0).max(2),
  }),
  /**
   * Chief of Staff spec §9.3: a form request from the agent to this human, at its own time. Only its addressee's chat
   * holds it. Open, it is the card; resolved, it is the request's only history entry. The title, reason and labels are
   * the agent's own text (plain text only). `answers` (null until answered) never holds a secret's value or key.
   */
  formRequestViewSchema.omit({ kind: true }).extend({
    kind: z.literal("form_request"),
    /** The view's own kind: a `form`, or an `access` (spec §5.6) or `delete_project` request. */
    requestKind: formRequestViewSchema.shape.kind,
  }),
]);
export type ChatEntry = z.infer<typeof chatEntrySchema>;

export const chatPageSchema = z.object({
  /** Oldest first. */
  entries: z.array(chatEntrySchema),
  /** Pass as `before` for the page of older entries; null at the start of the thread. */
  nextCursor: z.string().nullable(),
  /** Set when the page ends before the thread's newest entry (an `around` page). */
  newerCursor: z.string().nullable(),
  working: z.object({ key: z.string(), since: z.string() }).nullable(),
  /**
   * Spec §8: on the newest page of a Chief of Staff's thread with its owner while it holds only the welcome, which
   * starter rows show: "invited" when the owner can see another agent, else "first". Absent everywhere else.
   */
  starters: z.enum(["first", "invited"]).optional(),
});
export type ChatPage = z.infer<typeof chatPageSchema>;

export const chatQuerySchema = z.object({
  before: z.string().min(1).optional(),
  around: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
