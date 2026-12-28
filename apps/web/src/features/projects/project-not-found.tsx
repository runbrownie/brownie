import { ApiError } from "@brownie/shared";
import { ResourceNotFound } from "@/components/route-states";
import { PROJECT_WAS_DELETED } from "@/features/files/messages";

export const isProjectGone = (error: unknown) =>
  error instanceof ApiError && error.code === "project_not_found";

/** For a page that has shown the project. */
export function ProjectDeleted() {
  return (
    <ResourceNotFound
      title={PROJECT_WAS_DELETED}
      detail={null}
      backTo="/projects"
      backLabel="Back to projects"
    />
  );
}

export function ProjectNotFound() {
  return (
    <ResourceNotFound
      title="Project not found."
      detail={null}
      backTo="/projects"
      backLabel="Back to projects"
    />
  );
}
