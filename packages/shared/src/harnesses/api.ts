import { z } from "zod";
import { credentialKindSchema } from "./credential-kind.ts";
import { harnessIdSchema } from "./id.ts";
import type { HarnessCapabilities } from "./index.ts";

export const harnessCapabilitiesSchema = z.object({
  backgroundTasks: z.boolean(),
  monitors: z.boolean(),
  subagents: z.boolean(),
  crons: z.boolean(),
  compaction: z.boolean(),
  slashCommands: z.boolean(),
  interrupt: z.boolean(),
  stopTask: z.boolean(),
  rateLimitSignals: z.boolean(),
  permissionDenials: z.boolean(),
  midTurnInput: z.enum(["tool-boundary", "steer"]),
  selfStartedTurns: z.boolean(),
  sessions: z.boolean(),
});

// Compile-time only: the schema's output and HarnessCapabilities are mutually assignable.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const capabilitiesMatch: Same<
  z.infer<typeof harnessCapabilitiesSchema>,
  HarnessCapabilities
> = true;
void capabilitiesMatch;

/** `GET /api/harnesses`: the harnesses Brownie knows and whether each is installed on this server (spec §6.2). */
export const harnessListSchema = z.object({
  harnesses: z.array(
    z.object({
      id: harnessIdSchema,
      label: z.string(),
      installed: z.boolean(),
      harnessCapabilities: harnessCapabilitiesSchema,
      credentialKinds: z.array(credentialKindSchema),
      /** Present when Local needs the human's acknowledgement; the id goes back as `acknowledgedRisk`. */
      localRisk: z.string().optional(),
    }),
  ),
});

/** The refusal and the Settings note for a harness the server can't run (spec §6.2). */
export const HARNESS_NOT_INSTALLED = (label: string) => `${label} isn't installed on this server.`;
/** Settings' longer note: the server's sentence plus what it costs (agents can't run on that harness). */
export const HARNESS_NOT_INSTALLED_NOTE = (label: string) =>
  `${label} isn't installed on this server, so agents can't run on it.`;

/** One model a harness offers (spec §13.6): `label` and `default` where the harness names them, `efforts` where it has them. */
export const modelInfoSchema = z.object({
  id: z.string(),
  label: z.string().optional(),
  default: z.boolean().optional(),
  efforts: z.array(z.string()).optional(),
  defaultEffort: z.string().optional(),
});
/** `GET /api/harnesses/:id/models`. */
export const harnessModelsSchema = z.object({ models: z.array(modelInfoSchema) });
export type HarnessModel = z.infer<typeof modelInfoSchema>;
