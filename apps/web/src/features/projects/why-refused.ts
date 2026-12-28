import { ApiError } from "@brownie/shared";
import type { QueryClient } from "@tanstack/react-query";
import { PROJECT_WAS_ARCHIVED } from "@/features/files/messages";
import { projectOptions, readProject } from "@/features/projects/api";
import { isProjectGone } from "@/features/projects/project-not-found";

/** To a change of its details or its agents, an archived project answers as one that doesn't exist: reading it tells
 *  them apart. */
export async function whyRefused(qc: QueryClient, id: string, err: unknown): Promise<unknown> {
  if (!isProjectGone(err)) return err;
  const now = await readProject(id).catch(() => undefined);
  if (!now?.archived) return err;
  // The page is the archived one from here on.
  qc.setQueryData(projectOptions(id).queryKey, now);
  return new ApiError(409, "project_archived", PROJECT_WAS_ARCHIVED);
}
