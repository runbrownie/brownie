import { z } from "zod";
import { chiefDisplayNameSchema } from "./chief-of-staff.ts";
import { harnessIdSchema, modelInfoSchema } from "./harnesses/index.ts";
import { nameSchema } from "./names.ts";
import { runnerViewSchema } from "./runners.ts";

/** The name a Chief of Staff starts with (spec §7.5). */
export const CHIEF_OF_STAFF_DEFAULT_NAME = "Chief of Staff";

/** `GET /api/onboarding?credential=&name=`: the credential step 2 will use and the name being previewed. */
export const onboardingQuerySchema = z.object({
  credential: nameSchema,
  /** Blank means "not typed yet" (the default name); anything else must be a valid display name, as create requires. */
  name: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    chiefDisplayNameSchema.optional(),
  ),
});
export type OnboardingQuery = z.infer<typeof onboardingQuerySchema>;

/**
 * `GET /api/onboarding` (spec §7.5): the face to be kept (`chief.ref`, known before creation), the handle `name` resolves
 * to (suffix included), and what the credential can run with. Never anything of the credential's value.
 */
export const onboardingSchema = z.object({
  chief: z.object({ ref: z.string() }),
  defaultName: z.literal(CHIEF_OF_STAFF_DEFAULT_NAME),
  handle: z.string(),
  options: z.object({
    /** The installed harnesses this credential can run. */
    harnesses: z.array(harnessIdSchema),
    /** The first harness's models, each with its efforts where it has them. None is picked: unset, the harness's own
     *  default model runs, as an agent created with no model does. */
    models: z.array(modelInfoSchema),
    /** The harness's own efforts (a model that lists its own, as Codex's do, carries them in `models`). */
    efforts: z.array(z.string()),
    /**
     * The runner the Chief of Staff will get: the team's default, else This machine (Docker). One that isn't ready
     * makes create refuse 409 `docker_unavailable` with its reason; the preview itself still answers.
     */
    runner: runnerViewSchema,
  }),
});
export type Onboarding = z.infer<typeof onboardingSchema>;
