import { z } from "zod";
import { harnessIdSchema } from "./harnesses/index.ts";
import { modelSchema } from "./models.ts";
import { nameSchema } from "./names.ts";
import { acknowledgedRiskSchema, effortSchema } from "./profiles.ts";

/** The sentences a Chief of Staff's locks refuse with (exact, spec §3.2). */
export const CHIEF_LOCKS = {
  reportsTo: "A Chief of Staff always reports to its owner.",
  archive: "A Chief of Staff can't be archived.",
  manages: "A Chief of Staff manages no agents.",
  profile: "A Chief of Staff's role is built in, so it can't be saved as a profile.",
} as const;

/** The refusal for a write to something a Chief of Staff has built in: a file or an `agent.yaml` key (spec §3.4). */
export const chiefBuiltIn = (what: string): string => `A Chief of Staff's ${what} is built in.`;

/** The refusal of a move of a Chief of Staff onto a runner that isn't sandboxed (runners spec §6.3). */
export const CHIEF_SANDBOXED_ONLY = "The Chief of Staff can only move to a sandboxed runner.";

/** The Chief of Staff's display name: create and the onboarding preview apply this one rule. */
export const chiefDisplayNameSchema = z.string().trim().min(1, "Enter a display name.").max(80);

/**
 * `POST /api/me/chief-of-staff` (spec §3.2): the owner is the signed-in human, so the body names none. The runner is
 * not the body's: the team's default runner; `acknowledgedRisk` is required when that one isn't sandboxed.
 */
export const createChiefOfStaffBodySchema = z.object({
  displayName: chiefDisplayNameSchema,
  credential: nameSchema,
  harness: harnessIdSchema.optional(),
  model: modelSchema.optional(),
  effort: effortSchema.optional(),
  acknowledgedRisk: acknowledgedRiskSchema.optional(),
});
export type CreateChiefOfStaffBody = z.infer<typeof createChiefOfStaffBodySchema>;
