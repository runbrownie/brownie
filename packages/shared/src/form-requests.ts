/**
 * Form requests (spec §9): what the server and the card must agree on. The field schema, the `request_form` args, the
 * "looks like a secret" guard, the key a secret field's value is stored under, the existing-secret match that
 * preselects a picker option, and the answer body.
 */
import { z } from "zod";
import {
  ACCESS_BLOCKERS,
  ACCESS_CAPABILITIES,
  accessOutcomeSchema,
  collapsed,
  FORM_REQUEST_KINDS,
  UNSUPPORTED_REASONS,
} from "./access-requests.ts";
import { deleteOutcomeSchema } from "./delete-requests.ts";
import { ENV_NAME, isReservedEnvName } from "./env-names.ts";
import { secretKeySchema } from "./names.ts";
import { fileCountSchema } from "./projects.ts";

export const FORM_MAX_FIELDS = 8;
export const FORM_CHOICE_MIN_OPTIONS = 2;
export const FORM_CHOICE_MAX_OPTIONS = 20;
export const FORM_NOTE_MAX = 500;
export const ANSWER_VALUE_MAX = 10_000;
/** An open request expires this long after it was asked (the server's `dueAt`: `created_at + interval '24 hours'`). */
export const FORM_TTL_HOURS = 24;

/**
 * Design §10.4–10.5 (call 5), the one rule for how a request is asked for: a form whose every field is a secret is
 * counted ("a secret", "2 secrets"); any other is undefined, and the copy says "some details" / "your input". Never a
 * name: the row, the speaker line and the push all read it.
 */
export function secretsAsked(fieldCount: number, secretFieldCount: number): string | undefined {
  if (fieldCount === 0 || secretFieldCount !== fieldCount) return undefined;
  return secretFieldCount === 1 ? "a secret" : `${secretFieldCount} secrets`;
}

/** Answers are keyed by field name, so the names an object key could shadow are refused, on every field type. */
const notShadowing = (n: string) =>
  !(n in Object.prototype) && n !== "__proto__" && n !== "prototype";
const RESERVED_FIELD_NAME = "That field name is reserved.";
const fieldName = z.string().min(1).max(64).refine(notShadowing, RESERVED_FIELD_NAME);
const fieldLabel = z.string().trim().min(1).max(120);
const option = z.string().min(1).max(120);

const textFieldSchema = z
  .object({
    name: fieldName,
    label: fieldLabel,
    type: z.literal("text"),
    required: z.boolean().default(true),
    default: z.string().max(500).optional(),
  })
  .strict();

const choiceFieldSchema = z
  .object({
    name: fieldName,
    label: fieldLabel,
    type: z.literal("choice"),
    required: z.boolean().default(true),
    options: z.array(option).min(FORM_CHOICE_MIN_OPTIONS).max(FORM_CHOICE_MAX_OPTIONS),
    default: option.optional(),
  })
  .strict()
  .superRefine((f, ctx) => {
    if (new Set(f.options).size !== f.options.length)
      ctx.addIssue({ code: "custom", path: ["options"], message: "Options must be distinct." });
    if (f.default !== undefined && !f.options.includes(f.default))
      ctx.addIssue({
        code: "custom",
        path: ["default"],
        message: "The default must be one of the options.",
      });
  });

const secretFieldSchema = z
  .object({
    /** The name the secret is granted under (the name `bwn run` gives the command). */
    name: z
      .string()
      .regex(ENV_NAME, "Not a valid env name.")
      .refine(notShadowing, RESERVED_FIELD_NAME)
      .refine((n) => !isReservedEnvName(n), "That env name is reserved.")
      .refine(
        (n) => secretKeySchema.safeParse(secretKeyFor(n)).success,
        "That env name can't be stored as a secret key (2-40 characters once lowercased, starting with a letter, not ending in _).",
      ),
    label: fieldLabel,
    type: z.literal("secret"),
    required: z.boolean().default(true),
    /** An agent ref: who receives the secret. Whether the requester may name it is the server's check. */
    for: z.string().min(1).max(200).optional(),
  })
  .strict();

/** One field of a form request. `for` exists only on a secret field; a text or choice field refuses it. */
export const formFieldSchema = z.discriminatedUnion("type", [
  textFieldSchema,
  choiceFieldSchema,
  secretFieldSchema,
]);
export type FormField = z.infer<typeof formFieldSchema>;

/**
 * A stored field as a chat entry carries it (spec §9.3): the field schema's shape without its write-time checks, so a
 * request stays readable after a rule tightens. It holds no answer.
 */
export const formFieldViewSchema = z.discriminatedUnion("type", [
  z.object({
    name: z.string(),
    label: z.string(),
    type: z.literal("text"),
    required: z.boolean(),
    default: z.string().optional(),
  }),
  z.object({
    name: z.string(),
    label: z.string(),
    type: z.literal("choice"),
    required: z.boolean(),
    options: z.array(z.string()),
    default: z.string().optional(),
  }),
  z.object({
    name: z.string(),
    label: z.string(),
    type: z.literal("secret"),
    required: z.boolean(),
    for: z.string().optional(),
  }),
]);

/** A form request's lifecycle (spec §9.2): `provided` is an answered form whose fields were all secrets. */
export const FORM_REQUEST_STATES = [
  "open",
  "answered",
  "provided",
  "declined",
  "expired",
  "withdrawn",
] as const;
export type FormRequestState = (typeof FORM_REQUEST_STATES)[number];

/**
 * One field's answer as the addressee's chat shows it (spec §9.3): a text or choice value verbatim; a secret only as
 * provided, with the picked secret's display name when an existing one was granted (never a value or key); `null`
 * for a skipped optional field.
 */
export const formAnswerViewSchema = z.union([
  z.strictObject({ value: z.string() }),
  z.strictObject({ provided: z.literal(true), secretName: z.string().optional() }),
  z.null(),
]);

/**
 * A form request as its addressee reads it (spec §9.3, §9.4): the chat entry's body and `GET /api/form-requests/:id`.
 * The title, reason and labels are the agent's own text. `answers` (null until answered) never holds a secret's value
 * or key.
 */
export const formRequestViewSchema = z.object({
  id: z.string(),
  /**
   * `access` for a request_access ask (spec §5.6), `delete_project` for one to delete a project: neither has fields or a
   * title, and the reason is the agent's.
   */
  kind: z.enum(FORM_REQUEST_KINDS),
  /** A form's heading; null for the other kinds. */
  title: z.string().nullable(),
  reason: z.string(),
  fields: z.array(formFieldViewSchema),
  state: z.enum(FORM_REQUEST_STATES),
  answers: z.record(z.string(), formAnswerViewSchema).nullable(),
  /** The addressee's own note to the agent, on a declined request. */
  declineNote: z.string().nullable(),
  createdAt: z.string(),
  resolvedAt: z.string().nullable(),
  /** The capability an access request asks for; null on a form. */
  capability: z.enum(ACCESS_CAPABILITIES).nullable(),
  /** How an access request was resolved: `already_on` when the setting was turned on another way (spec §5.4). */
  outcome: accessOutcomeSchema.nullable(),
  /** Why an open access request can't be approved (spec §5.6); null when it can. */
  blocker: z.enum(ACCESS_BLOCKERS).nullable(),
  /** The reason a browser can't run, with a `browser_unsupported` blocker. */
  unsupported: z.enum(UNSUPPORTED_REASONS).optional(),
  /** The agent's runner as people read it, for the line that names it (CPO clarification 55). */
  unsupportedRunner: z.string().optional(),
  /**
   * Who turned the setting on for an `already_on` access request, or resolved a request to delete a project: a principal,
   * or null for Brownie (a file edit). Null on a form.
   */
  resolvedBy: z.object({ ref: z.string(), handle: z.string(), name: z.string() }).nullable(),
  /** What a request to delete a project is about; null for the other kinds. How its delete goes is the project's to say. */
  deleting: z
    .object({
      /** Null once the project is gone. */
      projectId: z.string().nullable(),
      name: z.string(),
      outcome: deleteOutcomeSchema.nullable(),
      /** How many files were deleted, with `approved`, when it is known. */
      files: fileCountSchema.nullable(),
    })
    .nullable(),
});
export type FormRequestView = z.infer<typeof formRequestViewSchema>;

/**
 * `GET /api/form-requests/:id` (spec §9.4): the request, with its requester's ref. An open request past its 24 hours
 * reads `expired` (resolved at `createdAt` + 24h) before the sweep reaches it.
 */
export const formRequestResponseSchema = z.object({
  request: formRequestViewSchema.extend({ agentRef: z.string() }),
});

/**
 * `GET /api/form-requests/:id/secrets` (spec §9.4): the picker feed. Per secret its key, display name and how many live
 * agents the addressee can see use it. Per secret field (by field name), computed for that field's receiver: the key
 * a new value is stored under, whether that key exists (a new value replaces it), the secret to preselect, and the
 * env name each key is already granted as on the receiver. Never a value, a length or a hint.
 */
export const formPickerFeedSchema = z.object({
  secrets: z.array(
    z.strictObject({ key: z.string(), displayName: z.string(), usedBy: z.number().int().min(0) }),
  ),
  fields: z.record(
    z.string(),
    z.strictObject({
      newValueKey: z.string(),
      replaces: z.boolean(),
      preselect: z.string().nullable(),
      /** Secret key → the env name the receiving agent's agent.yaml already maps to it. */
      grantedAs: z.record(z.string(), z.string()),
    }),
  ),
});
export type FormPickerFeed = z.infer<typeof formPickerFeedSchema>;

/** A request that's no longer open (spec §9.4): 409 `not_open` with these. */
export const formNotOpenSchema = z.object({
  state: z.enum(FORM_REQUEST_STATES),
  resolvedAt: z.string(),
});

/**
 * `request_form` args (spec §9.1). Duplicate field names are refused here; that also covers a duplicate secret
 * `(for, name)`, which has the same name. `for` reachability is the server's.
 */
export const requestFormArgsSchema = z
  .object({
    title: z.string().trim().min(1).max(80),
    reason: collapsed,
    fields: z
      .array(formFieldSchema)
      .min(1)
      .max(FORM_MAX_FIELDS)
      .superRefine((fields, ctx) => {
        const seen = new Set<string>();
        const keys = new Set<string>();
        fields.forEach((f, i) => {
          if (f.type === "secret") {
            const key = secretKeyFor(f.name);
            if (keys.has(key) && !seen.has(f.name))
              ctx.addIssue({
                code: "custom",
                path: [i, "name"],
                message: "Two secret fields would be stored under the same key.",
              });
            keys.add(key);
          }
          if (seen.has(f.name))
            ctx.addIssue({
              code: "custom",
              path: [i, "name"],
              message: "Field names must be distinct.",
            });
          seen.add(f.name);
        });
      }),
  })
  .strict();
export type RequestFormArgs = z.infer<typeof requestFormArgsSchema>;

const SECRET_WORDS = /password|passphrase|token|api ?key|secret|private ?key|credential/;

/** Whether a field name or label reads like a secret (spec §9.5): case-insensitive, `_`, `-` and spaces alike. Never blocks. */
export function looksSecret(s: string): boolean {
  return SECRET_WORDS.test(s.toLowerCase().replace(/[_\-\s]+/g, " "));
}

/** The key a secret field's new value is stored under: `GH_TOKEN` → `gh-token`. */
export function secretKeyFor(env: string): string {
  return env.toLowerCase().replace(/_/g, "-");
}

/** The key of the secret to preselect: one whose key is `secretKeyFor(name)` first, else whose display name equals the label. */
export function matchExistingSecret(
  field: { name: string; label: string },
  secrets: { key: string; displayName: string }[],
): string | null {
  const key = secretKeyFor(field.name);
  if (secrets.some((s) => s.key === key)) return key;
  const label = field.label.trim().toLowerCase();
  return secrets.find((s) => s.displayName.trim().toLowerCase() === label)?.key ?? null;
}

const secretAnswerSchema = z
  .object({
    secret: z.discriminatedUnion("mode", [
      z.object({ mode: z.literal("new"), value: z.string().min(1).max(ANSWER_VALUE_MAX) }).strict(),
      z.object({ mode: z.literal("existing"), key: secretKeySchema }).strict(),
    ]),
  })
  .strict();

/** `POST /api/form-requests/:id/answer` (spec §9.4): a value, a secret choice, or `null` to skip an optional field. */
export const answerBodySchema = z
  .object({
    answers: z
      .record(
        z.string(),
        z.union([
          z.object({ value: z.string().max(ANSWER_VALUE_MAX) }).strict(),
          secretAnswerSchema,
          z.null(),
        ]),
      )
      .refine((a) => Object.keys(a).length <= FORM_MAX_FIELDS, "Too many answers."),
  })
  .strict();
export type AnswerBody = z.infer<typeof answerBodySchema>;

/**
 * `POST /api/form-requests/:id/approve`. `name`: the project's name, typed to confirm, for a request to delete one. An
 * access request needs no body.
 */
export const approveBodySchema = z.strictObject({ name: z.string().optional() }).nullish();

/** A decline's note, at most this many characters (spec §9.4). */
export const DECLINE_NOTE_MAX = 500;

/**
 * `POST /api/form-requests/:id/decline` (spec §9.4): an optional note to the agent; over 500 characters is a 400. The
 * note is kept as typed (the requester reads it word for word); one that is only whitespace is no note.
 */
export const declineBodySchema = z
  .object({ note: z.string().max(DECLINE_NOTE_MAX, "At most 500 characters.").optional() })
  .strict();
export type DeclineBody = z.infer<typeof declineBodySchema>;
