import { ApiError } from "@brownie/shared";
import { ResourceNotFound } from "@/components/route-states";

export const isProjectGone = (error: unknown) =>
  error instanceof ApiError && error.code === "project_not_found";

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
