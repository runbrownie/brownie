/**
 * Requests to delete a project (projects spec §7): form requests of kind `delete_project`. Like `access-requests.ts`,
 * `form-requests.ts` imports this module, so it imports nothing from there.
 */
import { z } from "zod";
import { collapsed } from "./access-requests.ts";
import { projectArg } from "./projects.ts";

export const requestProjectDeletionArgsSchema = z.strictObject({
  project: projectArg,
  reason: collapsed,
});
export type RequestProjectDeletionArgs = z.infer<typeof requestProjectDeletionArgsSchema>;

/** Approved and deleted; or withdrawn, because the project was restored or somebody else deleted it. */
export const deleteOutcomeSchema = z.enum(["approved", "restored", "deleted"]);
export type DeleteOutcome = z.infer<typeof deleteOutcomeSchema>;
