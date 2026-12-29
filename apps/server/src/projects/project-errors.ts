import {
  needsRepair,
  PROJECT_DESCRIPTION_LONG,
  PROJECT_NAME_MESSAGES,
  type ProjectNameProblem,
  shortList,
} from "@brownie/shared";
import { AgentArchivedError } from "../agents/errors.ts";
import { FolderBlockedError, fromDrive } from "../drive/acl-sync.ts";
import { ApiError } from "../errors.ts";
import { NO_AGENT_AT_REF } from "../routes/ref-params.ts";

const NAME_CODES: Record<ProjectNameProblem, string> = {
  empty: "project_name_empty",
  no_letters: "project_name_letters",
  long: "project_name_long",
  invisible: "project_name_invisible",
  unlistable: "project_name_unlistable",
  everyone: "project_name_everyone",
};

export const nameError = (problem: ProjectNameProblem): ApiError =>
  new ApiError(422, NAME_CODES[problem], PROJECT_NAME_MESSAGES[problem]);

export const nameTaken = (by: { id: string; name: string; archived: boolean }): ApiError =>
  new ApiError(
    409,
    "project_name_taken",
    `There's already ${by.archived ? "an archived project" : "a project"} called ${by.name}.`,
    { id: by.id, archived: by.archived },
  );

export const descriptionLong = (): ApiError =>
  new ApiError(422, "project_description_long", PROJECT_DESCRIPTION_LONG);

export const projectNotFound = (message = "Project not found."): ApiError =>
  new ApiError(404, "project_not_found", message);

export const agentNotFound = (): ApiError => new ApiError(404, "agent_not_found", NO_AGENT_AT_REF);

export const agentKind = (chiefOfStaff: boolean): ApiError =>
  new ApiError(
    422,
    "project_agent_kind",
    chiefOfStaff
      ? "Chiefs of Staff can open every project."
      : "Only persistent agents can be assigned.",
  );

export const agentArchived = (handle: string): ApiError =>
  new ApiError(409, "agent_archived", new AgentArchivedError(handle).message);

/** "@dev, @penny and 3 more". */
const handleList = (handles: string[]): string => shortList(handles.map((h) => `@${h}`));

/** What the caller gets when making a project's folder failed with `err`: an error that isn't the drive's stays as it is. */
export const createFailed = (err: unknown): unknown =>
  fromDrive(err)
    ? new ApiError(503, "project_drive_failed", "Couldn't create the project. Try again.")
    : err;

/** As `createFailed`, when Configure's save failed at the project with this folder. */
export function saveFailed(folder: string, err: unknown): unknown {
  if (!fromDrive(err)) return err;
  if (!(err instanceof FolderBlockedError))
    return new ApiError(503, "project_drive_failed", "Couldn't save. Try again.");
  return new ApiError(409, "project_blocked", `Couldn't save. ${needsRepair(folder)}`, {
    folder,
    stillHasAccess: err.stillHasAccess,
  });
}

/** As `createFailed`, when changing who has access failed: adding or removing the agents with these handles. */
export function accessFailed(
  verb: "add" | "remove",
  handles: string[],
  folder: string,
  err: unknown,
): unknown {
  if (!fromDrive(err)) return err;
  const failed = `Couldn't ${verb} ${handleList(handles)}`;
  if (!(err instanceof FolderBlockedError))
    return new ApiError(503, "project_drive_failed", `${failed}. Try again.`);
  const { stillHasAccess } = err;
  const may = verb === "remove" && stillHasAccess ? ", so it may still have access" : "";
  return new ApiError(409, "project_blocked", `${failed}${may}. ${needsRepair(folder)}`, {
    folder,
    stillHasAccess,
  });
}
