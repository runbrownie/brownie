import { z } from "zod";
import { credentialKindSchema } from "./harnesses/credential-kind.ts";
import { harnessIdSchema } from "./harnesses/id.ts";

export const USAGE_DAYS = [7, 30, 90] as const;
export type UsageDays = (typeof USAGE_DAYS)[number];
export const usageDaysSchema = z.coerce
  .number()
  .pipe(z.union([z.literal(7), z.literal(30), z.literal(90)]));

export const totalsSchema = z.object({
  /** The summed cost of the turns that report one; null when none of the summed turns does. */
  costUsd: z.number().nullable(),
  /** False when any summed turn has no cost (a harness that reports none), so `costUsd` is a lower bound. */
  costComplete: z.boolean(),
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  cacheWriteTokens: z.number().int(),
  cachedInputTokens: z.number().int(),
  turns: z.number().int(),
});
export type Totals = z.infer<typeof totalsSchema>;

export const dayUsageSchema = totalsSchema.extend({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});
export type DayUsage = z.infer<typeof dayUsageSchema>;
export const dailyUsageSchema = z.object({ timezone: z.string(), days: z.array(dayUsageSchema) });
export type DailyUsage = z.infer<typeof dailyUsageSchema>;

const agentKind = z.enum(["persistent", "ephemeral", "session"]);
export const agentUsageRowSchema = z.object({
  ref: z.string(),
  handle: z.string(),
  /** B4 Q117: a deleted session; `handle` is then its stored display name, which the web marks. */
  deleted: z.literal(true).optional(),
  displayName: z.string(),
  kind: agentKind,
  spawner: z
    .object({ ref: z.string(), handle: z.string(), deleted: z.literal(true).optional() })
    .optional(),
  archived: z.boolean(),
  terminated: z.boolean(),
  own: totalsSchema,
  spawned: totalsSchema.optional(),
  total: totalsSchema,
});
export type AgentUsageRow = z.infer<typeof agentUsageRowSchema>;

/**
 * Vis §8: the spend of the Chiefs of Staff the reader can't see, as one anonymous line so totals stay complete. Strict:
 * it carries no ref, handle or name, only the fixed label.
 */
export const CHIEFS_OF_STAFF_LABEL = "Chiefs of Staff";
const chiefsLabel = z.literal(CHIEFS_OF_STAFF_LABEL);
export const chiefsOfStaffUsageSchema = z.strictObject({ label: chiefsLabel, total: totalsSchema });
export type ChiefsOfStaffUsage = z.infer<typeof chiefsOfStaffUsageSchema>;

export const agentsUsageSchema = z.object({
  agents: z.array(agentUsageRowSchema),
  /** Present when hidden Chiefs of Staff spent in the window: the rows plus this line sum to the team's total. */
  chiefsOfStaff: chiefsOfStaffUsageSchema.optional(),
});
export type AgentsUsage = z.infer<typeof agentsUsageSchema>;

export const rateLimitStateSchema = z.object({
  status: z.enum(["allowed", "allowed_warning", "rejected"]),
  type: z.string().nullable(),
  utilization: z.number().nullable(),
  resetsAt: z.string().nullable(),
  observedAt: z.string(),
});
export type RateLimitState = z.infer<typeof rateLimitStateSchema>;

export const credentialUsageRowSchema = z.object({
  name: z.string(),
  /** The harness it is for: one that reports no rate limits shows "Not reported" (T-23 §16 M8). */
  harness: harnessIdSchema,
  kind: credentialKindSchema,
  totals: totalsSchema,
  agents: z.array(
    z.object({
      ref: z.string(),
      handle: z.string(),
      deleted: z.literal(true).optional(),
      costUsd: z.number().nullable(),
    }),
  ),
  /** The hidden Chiefs of Staff's spend on this credential (vis §8), present when there is any. */
  chiefsOfStaff: z.strictObject({ label: chiefsLabel, costUsd: z.number().nullable() }).optional(),
  rateLimit: rateLimitStateSchema.nullable(),
  pausedUntil: z.string().optional(),
  pauseExact: z.boolean().optional(),
});
export type CredentialUsageRow = z.infer<typeof credentialUsageRowSchema>;
export const credentialsUsageSchema = z.object({
  credentials: z.array(credentialUsageRowSchema),
  unattributed: totalsSchema,
});
export type CredentialsUsage = z.infer<typeof credentialsUsageSchema>;

export const agentUsageSchema = z.object({
  agent: z.object({
    ref: z.string(),
    handle: z.string(),
    /** B4 Q117: a deleted session; `handle` is then its stored display name, which the web marks. */
    deleted: z.literal(true).optional(),
    displayName: z.string(),
    kind: agentKind,
  }),
  timezone: z.string(),
  total: totalsSchema,
  own: totalsSchema,
  daily: z.array(dayUsageSchema),
  /** `model` is null for turns that never reported one; the UI labels it. */
  byModel: z.array(totalsSchema.extend({ model: z.string().nullable() })),
  byTask: z.array(totalsSchema.extend({ key: z.string(), title: z.string() })),
  spawned: z.array(
    totalsSchema.extend({
      ref: z.string(),
      handle: z.string(),
      /** B4 Q117: a deleted session; `handle` is then its stored display name, which the web marks. */
      deleted: z.literal(true).optional(),
      displayName: z.string(),
      terminated: z.boolean(),
    }),
  ),
});
export type AgentUsage = z.infer<typeof agentUsageSchema>;

export const taskUsageSchema = z
  .object({ costUsd: z.number().nullable(), costComplete: z.boolean(), turns: z.number().int() })
  .nullable();
