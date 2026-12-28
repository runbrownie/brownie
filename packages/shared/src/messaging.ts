import { z } from "zod";
import { ACCESS_CAPABILITIES, accessOutcomeSchema, FORM_REQUEST_KINDS } from "./access-requests.ts";
import { FORM_REQUEST_STATES } from "./form-requests.ts";

export const MESSAGE_KINDS = [
  "message",
  "system",
  "peer_joined",
  "peer_left",
  "task_assigned",
  "task_comment",
  "task_update",
  "scheduled",
] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];
export const FACT_CODES = [
  "turn_failed",
  "denied",
  "crashed",
  "errored",
  "recovered",
  "work_lost",
] as const;
export type FactCode = (typeof FACT_CODES)[number];

const isFactCode = (notice: string | null | undefined): notice is FactCode =>
  (FACT_CODES as readonly string[]).includes(notice ?? "");

/**
 * A fact row (spec §9.1): a `system` row from `@brownie` whose notice is a fact code, about a subject other than its
 * recipient. A notice about the recipient itself is not a fact.
 */
export function isFactRow(row: {
  kind: string;
  notice: string | null;
  subjectAgentId: string | null;
  toId: string | null;
}): boolean {
  return (
    row.kind === "system" &&
    isFactCode(row.notice) &&
    row.subjectAgentId !== null &&
    row.subjectAgentId !== row.toId
  );
}

/** A fact as an envelope (`kind="system"` with `about` and a fact code): the same predicate the server applies to rows. */
export function isFactEnvelope(env: { kind: string; fact?: string; about?: string }): boolean {
  return env.kind === "system" && isFactCode(env.fact) && env.about !== undefined;
}

export const subjectSchema = z.object({
  handle: z.string(),
  displayName: z.string(),
  relation: z.enum(["peer", "report"]),
  left: z
    .union([
      z.object({ reason: z.literal("archived") }),
      z.object({ reason: z.literal("moved"), to: z.string() }),
      z.object({ reason: z.literal("terminated"), by: z.string() }),
    ])
    .optional(),
});

/** One item of `message_in.messages[]`. */
/** U3 §13.5: a confirmed upload on a message, for the UI's chips (the model reads only the `[attached: …]` line). */
export const messageAttachmentSchema = z.object({
  uploadId: z.string(),
  name: z.string(),
  kind: z.enum(["image", "text", "file"]),
  /** The file's size: the UI previews an image automatically only when it is small. */
  bytes: z.number().int().nonnegative(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
});
export type MessageAttachment = z.infer<typeof messageAttachmentSchema>;

export const envelopeSchema = z.object({
  id: z.string(),
  from: z.string(),
  fromKind: z.enum(["human", "agent", "system"]),
  kind: z.enum(MESSAGE_KINDS),
  to: z.array(z.string()).optional(),
  urgent: z.boolean(),
  body: z.string(),
  taskKey: z.string().optional(),
  taskTitle: z.string().optional(),
  commentId: z.string().optional(),
  /** S9 `scheduled` rows: the schedule's key, its author, when it was due (zone offset), runs covered, delayed. */
  scheduleKey: z.string().optional(),
  by: z.string().optional(),
  /** UI-only: what `by` is (a human or an agent). Never rendered into the model's text. */
  byKind: z.enum(["human", "agent"]).optional(),
  due: z.string().optional(),
  firings: z.number().int().positive().optional(),
  late: z.boolean().optional(),
  ids: z.array(z.string()).optional(),
  about: z.string().optional(),
  parts: z.array(z.object({ id: z.string(), body: z.string(), createdAt: z.string() })),
  fact: z.string().optional(),
  subject: subjectSchema.optional(),
  /** UI-only: a report's fact that came from an event in the report's session: that event's seq. Never rendered into the model's text. */
  subjectSeq: z.number().int().optional(),
  /** UI-only: a `system` notice's kind (the end-of-loop `reminder`): the UI keys on it, never on prose. Never rendered into the model's text. */
  notice: z.string().optional(),
  /** UI-only: the sender's optimistic-row id. Never rendered into the model's text. */
  clientMessageId: z.string().optional(),
  /** UI-only (U3 §13.5): the message's confirmed uploads. Never rendered into the model's text. */
  attachments: z.array(messageAttachmentSchema).optional(),
  /**
   * B3 §8.3: the archived session this was meant for, delivered to its parent instead, as a mention. The model reads it
   * as the envelope's `for` and the body's "(for <@session>, archived)" note; the UI shows its own mark.
   */
  redirectedFrom: z.string().optional(),
});
export type Envelope = z.infer<typeof envelopeSchema>;

/** `notice` is a Brownie notice (an agent errored, ...); `credential` is a Brownie fact about a credential; a chat message is the Chat's, never an item (I1 §6.7). */
export const INBOX_KINDS = ["notice", "mention", "task_event", "credential"] as const;
/** The credential kinds that are an account sign-in, whose sign-in can be lost (runners spec §10.3, T-23 spec §8). */
export const SIGN_IN_KINDS = ["chatgpt", "google"] as const;
export type SignInKind = (typeof SIGN_IN_KINDS)[number];
export const isSignInKind = (kind: string | null | undefined): kind is SignInKind =>
  (SIGN_IN_KINDS as readonly string[]).includes(kind ?? "");

/**
 * Runners spec §10.3, T-23 spec §16 M6: the notice of a lost sign-in, per credential kind (`<kind>_sign_in_lost`), on
 * the account's one `credential` Inbox item and on each affected agent's quiet notice row (its `nativeType`).
 */
export const signInLostNotice = (kind: SignInKind) => `${kind}_sign_in_lost` as const;

/** The kind whose lost-sign-in notice `notice` is; undefined for any other notice. */
export function signInLostKind(notice: string | null | undefined): SignInKind | undefined {
  return SIGN_IN_KINDS.find((k) => notice === signInLostNotice(k));
}

/** Who a lost sign-in is with, and the harness its agents can't run (ChatGPT's copy unchanged; Google's is the CPO's). */
const SIGN_IN_OF: Record<SignInKind, { account: string; harness: string }> = {
  chatgpt: { account: "ChatGPT", harness: "Codex" },
  google: { account: "Google", harness: "Antigravity" },
};

/** The lost sign-in's line, naming the credential: "Google sign-in for {name} expired". */
export const signInLostTitle = (kind: SignInKind, name: string): string =>
  `${SIGN_IN_OF[kind].account} sign-in for ${name} expired`;

/** The Inbox item's body: how many agents are on the account. */
export const signInLostBody = (kind: SignInKind, agents: number): string =>
  `${agents} ${agents === 1 ? "agent" : "agents"} can't run ${SIGN_IN_OF[kind].harness} until you sign in again.`;

/** The push's title: it names no account (a lock screen). */
export const signInLostPush = (kind: SignInKind): string =>
  `${SIGN_IN_OF[kind].account} sign-in expired`;
export const loopHoldSchema = z.object({
  id: z.string(),
  agents: z.tuple([
    z.object({
      ref: z.string(),
      handle: z.string(),
      status: z.enum(["live", "terminated", "archived"]),
    }),
    z.object({
      ref: z.string(),
      handle: z.string(),
      status: z.enum(["live", "terminated", "archived"]),
    }),
  ]),
  /** Rows still `loop_held` on this hold. */
  waiting: z.number().int(),
  /** Rows whose state is neither `loop_held` nor `rejected`. */
  sentOn: z.number().int(),
  resumedAt: z.string().nullable(),
  /** The resuming human. */
  resumedBy: z.object({ ref: z.string(), handle: z.string() }).nullable(),
});
export const resumeLoopHoldResponseSchema = z.object({ sentOn: z.number().int() });

/** A `handoff_requested` notice's request (viewport spec §6.3): its state is the `handoff_requests` row's, never a hand-back row's. `reason` is the agent's own text: plain text only. */
export const handoffInfoSchema = z.object({
  id: z.string(),
  reason: z.string(),
  state: z.enum(["open", "handed_back", "replaced", "ended", "expired"]),
  /** Who resolved it; absent while open and for Brownie's own resolutions (a restart, an idle hand-back). */
  resolvedBy: z.object({ ref: z.string(), handle: z.string() }).optional(),
  /** When it was resolved; the request time while open. */
  at: z.string(),
  /** Browser spec §11: when a same-person request last updated it in place; absent when never updated. */
  updatedAt: z.string().optional(),
  /** Browser spec §11: when it expires (24 h after it was made or last updated); only while open. */
  expiresAt: z.string().optional(),
});

/**
 * A `form_requested` notice's request (Chief of Staff spec §9.3), only ever on its addressee's item. `title` is the
 * agent's own text: plain text, never in a push. The counts pick the row's line and the push body (`secretsAsked`:
 * "Asked for 2 secrets" when every field is a secret).
 */
export const formInfoSchema = z.object({
  id: z.string(),
  kind: z.enum(FORM_REQUEST_KINDS),
  capability: z.enum(ACCESS_CAPABILITIES).nullable(),
  state: z.enum(FORM_REQUEST_STATES),
  title: z.string().nullable(),
  fieldCount: z.number().int(),
  secretFieldCount: z.number().int(),
  resolvedAt: z.string().nullable(),
  /** An access request's outcome and the agent's reason, for the row (spec §5.6). */
  outcome: accessOutcomeSchema.nullable(),
  reason: z.string().nullable(),
  /** The project a request to delete one is about, for its resolved row; null for the other kinds. Never in a push. */
  projectName: z.string().nullable(),
});

export const inboxItemSchema = z.object({
  id: z.string(),
  messageId: z.string(),
  kind: z.enum(INBOX_KINDS),
  read: z.boolean(),
  /** The default list would not show this item now (only seen in the `all` view, or opened by id). */
  hidden: z.literal(true).optional(),
  /** A request still waiting for an answer, though read. */
  waiting: z.literal(true).optional(),
  /** An agent or a human by principal; `system` for Brownie's own items. */
  from: z.union([
    z.object({
      kind: z.enum(["agent", "human"]),
      ref: z.string(),
      handle: z.string(),
      /** B4 Q117: a deleted session; `handle` is then its stored display name, which the web marks. */
      deleted: z.literal(true).optional(),
    }),
    z.object({ kind: z.literal("system") }),
    /** Vis §5: a Chief of Staff the viewer can't see: the ref and the owner label, never a handle or name. */
    z.strictObject({
      kind: z.literal("agent"),
      ref: z.string(),
      private: z.strictObject({ ownerLabel: z.string() }),
    }),
  ]),
  /** The agent a notice is about: its handle, or for a Chief of Staff the viewer can't see its ref and owner label. */
  about: z
    .union([
      z.string(),
      z.strictObject({ ref: z.string(), private: z.strictObject({ ownerLabel: z.string() }) }),
    ])
    .optional(),
  to: z.string(),
  preview: z.string(),
  urgent: z.boolean(),
  createdAt: z.string(),
  /**
   * B4 Q117, Q132: the item's agent (its sender, or the subject of a Brownie notice; `about` is then its stored name)
   * is a deleted session. A session link then opens `parentRef`'s Chat; with no `parentRef` (a parent the viewer can't
   * see) the row has no link. Never a 404.
   */
  deleted: z.literal(true).optional(),
  parentRef: z.string().optional(),
  /** The task a mention or task event is about, with its current title. */
  task: z.object({ key: z.string(), title: z.string() }).optional(),
  /** An @brownie notice's type (`agent_errored`, `loop_held`, ...), so the UI never parses the preview. */
  notice: z.string().optional(),
  /** A task event's notice, so the UI never parses the preview. */
  fact: z.enum(["done", "cancelled"]).optional(),
  /** The credential a `credential` item is about. */
  credential: z
    .object({ name: z.string(), expiresAt: z.string().nullable(), current: z.boolean() })
    .optional(),
  /** A `loop_held` notice's hold (I8 §6.4); `status` is live, so the pane can say who ended. */
  loopHold: loopHoldSchema.optional(),
  /** A `handoff_requested` notice's request. */
  handoff: handoffInfoSchema.optional(),
  /** A `form_requested` notice's request. */
  form: formInfoSchema.optional(),
  link: z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("session"),
      agentRef: z.string(),
      seq: z.number().int().optional(),
    }),
    z.object({ kind: z.literal("task"), key: z.string(), commentId: z.string().optional() }),
    z.object({ kind: z.literal("credential"), name: z.string() }),
  ]),
});
export type InboxItem = z.infer<typeof inboxItemSchema>;
export const inboxItemResponseSchema = z.object({ item: inboxItemSchema });
export const readAllBodySchema = z.object({ upTo: z.string().min(1) });
export const undoReadAllBodySchema = z.object({ readAt: z.string().min(1) });
export const readAllResponseSchema = z.object({ readAt: z.string(), count: z.number().int() });
export const undoReadAllResponseSchema = z.object({ count: z.number().int() });
export const unreadCountSchema = z.object({
  count: z.number().int().nonnegative(),
  byAgent: z.record(z.string(), z.number().int().nonnegative()).default({}),
});
export const readFromBodySchema = z.object({ upTo: z.string().min(1) });
export const readFromResponseSchema = z.object({ marked: z.number().int(), readAt: z.string() });
export const eventRefSchema = z.object({ agentRef: z.string(), seq: z.number().int() });
export const messageLookupSchema = z.object({
  id: z.string(),
  kind: z.enum(MESSAGE_KINDS),
  from: z.string(),
  fromKind: z.enum(["human", "agent", "system"]),
  to: z.string(),
  state: z.enum(["pending", "loop_held", "delivered", "rejected", "cancelled"]),
  recipientEvent: eventRefSchema.optional(),
  senderEvent: eventRefSchema.optional(),
  scheduleKey: z.string().optional(),
  firings: z.number().int().positive().optional(),
  late: z.boolean().optional(),
  dueAt: z.string().optional(),
});
