import { z } from "zod";
import { strict } from "./config-base.ts";
import { credentialKindSchema } from "./harnesses/credential-kind.ts";
import { HARNESSES, harnessIdSchema } from "./harnesses/index.ts";
import { hasUnsafeText, nameSchema, secretKeySchema } from "./names.ts";
import { rateLimitStateSchema } from "./usage.ts";

export { type CredentialKind, credentialKindSchema } from "./harnesses/credential-kind.ts";

const secretValue = (max: number) => z.string().trim().min(1, "Enter a value.").max(max);

export const credentialSummarySchema = z.object({
  name: z.string(),
  harness: harnessIdSchema,
  kind: credentialKindSchema,
  lastVerifiedAt: z.string().nullable(),
  lastError: z.string().nullable(),
  expiresAt: z.string().nullable(),
  rejected: z.boolean(),
  usedBy: z.array(z.string()),
  archivedUsedBy: z.array(z.string()),
  /** How many profiles name it (a delete is refused while any does). */
  profilesUsing: z.number().int().nonnegative(),
  rateLimit: rateLimitStateSchema.nullable(),
  pausedUntil: z.string().optional(),
  pauseExact: z.boolean().optional(),
  /** The id of the human who added it; null for one added before this was recorded, or whose adder was deleted. */
  createdBy: z.string().nullable(),
  /** ISO time it was added: onboarding preselects the viewer's newest. */
  createdAt: z.string(),
});
export type CredentialSummary = z.infer<typeof credentialSummarySchema>;
export const credentialsListSchema = z.object({ credentials: z.array(credentialSummarySchema) });
export const createCredentialBodySchema = z
  .object({
    name: nameSchema,
    harness: harnessIdSchema,
    kind: credentialKindSchema,
    value: secretValue(4096),
  })
  .superRefine((b, ctx) => {
    if (!HARNESSES[b.harness].credentialKinds.includes(b.kind))
      ctx.addIssue({
        code: "custom",
        path: ["kind"],
        message: `${HARNESSES[b.harness].label} has no ${b.kind} credentials.`,
      });
  });
export const replaceCredentialValueBodySchema = z.object({ value: secretValue(4096) });
export const credentialResponseSchema = z.object({ credential: credentialSummarySchema });

const secretDisplayNameText = z.string().trim().min(1).max(80);
/** A display name a principal sets: no control or bidi character, since it is quoted in sentences others read. */
export const secretDisplayNameSchema = secretDisplayNameText.refine(
  (s) => !hasUnsafeText(s),
  "A secret's name can't contain control or text-direction characters.",
);
const secretValueSchema = z
  .string()
  .min(1, "Enter a value.")
  .max(64 * 1024);

export const secretSummarySchema = z.object({
  key: secretKeySchema,
  // A row stored before the rule above still lists.
  displayName: secretDisplayNameText,
  updatedAt: z.string(),
  usedBy: z.object({
    /** The kits whose `secrets:` map names the key. */
    kits: z.array(z.string()),
    /** The profiles that map it themselves or carry one of those kits. */
    profiles: z.array(z.string()),
    /** Every non-terminated agent (archived marked) mapping it or carrying one of those kits. */
    agents: z.array(z.object({ handle: z.string(), archived: z.boolean() })),
  }),
  /**
   * Chief of Staff spec §9.8: who last provided its value through a form (that human's name) and when. Absent when no
   * form did, or that human was deleted.
   */
  provided: z.object({ by: z.string(), at: z.string() }).optional(),
});
export type SecretSummary = z.infer<typeof secretSummarySchema>;
export const secretsListSchema = z.object({ secrets: z.array(secretSummarySchema) });
export const createSecretBodySchema = strict({
  key: secretKeySchema,
  displayName: secretDisplayNameSchema,
  value: secretValueSchema,
});
export const patchSecretBodySchema = strict({ displayName: secretDisplayNameSchema });
export const replaceSecretValueBodySchema = z.object({ value: secretValueSchema });
export const secretKeyParamsSchema = z.object({ key: secretKeySchema });

export const projectSummarySchema = z.object({
  name: z.string(),
  hostPath: z.string(),
  grantedTo: z.array(z.string()),
  archivedGrantedTo: z.array(z.string()),
});
export type ProjectSummary = z.infer<typeof projectSummarySchema>;
export const projectsListSchema = z.object({ projects: z.array(projectSummarySchema) });
export const createProjectBodySchema = z.object({
  name: nameSchema,
  hostPath: z.string().trim().min(1),
});
export const patchProjectBodySchema = z.object({ hostPath: z.string().trim().min(1) });
export const projectResponseSchema = z.object({ project: projectSummarySchema });

export const TEAM_BOUNDS = {
  warmWindowMinutes: [1, 1440],
  loopGuardMessages: [2, 1000],
  loopGuardWindowMinutes: [1, 1440],
} as const;

const bounded = ([lo, hi]: readonly [number, number]) => {
  const msg = `Enter a whole number from ${lo} to ${hi}.`;
  // The type error too (a string, null): every rejection of the field is the §12.10 sentence.
  return z.number({ error: msg }).int(msg).min(lo, msg).max(hi, msg);
};

export const TEAM_NAME_MAX = 40;
export const DEFAULT_TEAM_NAME = "Brownie";

/** The team's display name: trimmed, short, and free of control and bidi characters (it is quoted where others read). */
export const teamNameSchema = z
  .string()
  .trim()
  .max(TEAM_NAME_MAX, `Use ${TEAM_NAME_MAX} characters or fewer.`)
  .refine((s) => !hasUnsafeText(s), "The name can't contain control or text-direction characters.");

/** The name to show for a stored one: empty (or only spaces) is the default, which is never stored. */
export const displayTeamName = (stored: string): string => stored.trim() || DEFAULT_TEAM_NAME;

/** The stored name when the team was given one other than the default, else null (a push's title leads with it). */
export const customTeamName = (stored: string): string | null => {
  const name = displayTeamName(stored);
  return name === DEFAULT_TEAM_NAME ? null : name;
};

/** The values stored in `team_settings.settings`; a missing key reads as its default. */
export const teamSettingsValuesSchema = z.object({
  /** `""` is the default name (see `displayTeamName`). */
  name: teamNameSchema.default(""),
  warmWindowMinutes: bounded(TEAM_BOUNDS.warmWindowMinutes).default(70),
  loopGuardMessages: bounded(TEAM_BOUNDS.loopGuardMessages).default(10),
  loopGuardWindowMinutes: bounded(TEAM_BOUNDS.loopGuardWindowMinutes).default(10),
  /** The runner new agents start on (a runner's name); unset until the team picks one. */
  defaultRunner: nameSchema.optional(),
});
export type TeamSettingsValues = z.infer<typeof teamSettingsValuesSchema>;

/**
 * Reads the stored object key by key: a missing, hand-edited or out-of-range key reads as its default, so one bad
 * key never stops Brownie from booting. Unknown keys are ignored. (PATCH stays strict.)
 */
export function readTeamSettingsValues(raw: unknown): TeamSettingsValues {
  const stored: Record<string, unknown> =
    typeof raw === "object" && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const defaults = teamSettingsValuesSchema.parse({});
  const read = <K extends keyof TeamSettingsValues>(k: K): TeamSettingsValues[K] => {
    const r = teamSettingsValuesSchema.shape[k].safeParse(stored[k]);
    return (r.success ? r.data : defaults[k]) as TeamSettingsValues[K];
  };
  return {
    name: read("name"),
    warmWindowMinutes: read("warmWindowMinutes"),
    loopGuardMessages: read("loopGuardMessages"),
    loopGuardWindowMinutes: read("loopGuardWindowMinutes"),
    defaultRunner: read("defaultRunner"),
  };
}

export const teamSettingsSchema = teamSettingsValuesSchema.extend({
  updatedAt: z.string().nullable(),
  /** The @handle of the last editor. */
  updatedBy: z.string().nullable(),
});
export type TeamSettingsDto = z.infer<typeof teamSettingsSchema>;

/** Strict: an unknown field is refused. */
export const patchTeamSettingsSchema = z.strictObject({
  name: teamNameSchema.optional(),
  warmWindowMinutes: bounded(TEAM_BOUNDS.warmWindowMinutes).optional(),
  loopGuardMessages: bounded(TEAM_BOUNDS.loopGuardMessages).optional(),
  loopGuardWindowMinutes: bounded(TEAM_BOUNDS.loopGuardWindowMinutes).optional(),
});
export type PatchTeamSettings = z.infer<typeof patchTeamSettingsSchema>;
