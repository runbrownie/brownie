import { needsRepair, type ProjectNameProblem, shortList } from "@brownie/shared";
import { AgentArchivedError } from "../agents/errors.ts";
import { FolderBlockedError, fromDrive } from "../drive/acl-sync.ts";
import { ApiError } from "../errors.ts";
import { NO_AGENT_AT_REF } from "../routes/ref-params.ts";

const NAME_PROBLEMS: Record<ProjectNameProblem, [code: string, message: string]> = {
  empty: ["project_name_empty", "Give the project a name."],
  no_letters: ["project_name_letters", "Use letters or numbers in the name."],
  long: ["project_name_long", "Use 40 characters or fewer."],
  invisible: ["project_name_invisible", "The name has a character that can't be seen. Remove it."],
  unlistable: ["project_name_unlistable", "The name can't contain < or >."],
  everyone: ["project_name_everyone", "Everyone is the folder every agent already shares."],
};

export const nameError = (problem: ProjectNameProblem): ApiError =>
  new ApiError(422, ...NAME_PROBLEMS[problem]);

export const nameTaken = (by: { id: string; name: string; archived: boolean }): ApiError =>
  new ApiError(
    409,
    "project_name_taken",
    `There's already ${by.archived ? "an archived project" : "a project"} called ${by.name}.`,
    { id: by.id, archived: by.archived },
  );

export const descriptionLong = (): ApiError =>
  new ApiError(422, "project_description_long", "Use 300 characters or fewer.");

export const projectNotFound = (message = "No project with this id."): ApiError =>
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
export const handleList = (handles: string[]): string => shortList(handles.map((h) => `@${h}`));

/** What the caller gets when making a project's folder failed with `err`: an error that isn't the drive's stays as it is. */
export const createFailed = (err: unknown): unknown =>
  fromDrive(err)
    ? new ApiError(503, "project_drive_failed", "Couldn't create the project. Try again.")
    : err;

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
