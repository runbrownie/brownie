import {
  type CreatedProject,
  createdProjectSchema,
  type createProjectSchema,
  lastChangesSchema,
  type Project,
  projectFolderPreviewSchema,
  projectSchema,
  projectsSchema,
  type updateProjectSchema,
} from "@brownie/shared";
import { queryOptions } from "@tanstack/react-query";
import type { z } from "zod";
import { apiFetch } from "@/lib/api-fetch";

/** The id Everyone's folder has where a project has its own. */
export const EVERYONE_ID = "everyone";
export const EVERYONE_NAME = "Everyone";

/** The prefix of everything read about projects but their files: `projects_changed` refetches it. */
export const projectsKey = ["projects"] as const;
/** The prefix of what a file browser reads of one project. */
export const projectFilesKey = (id: string) => ["project-files", id] as const;

export const projectsOptions = queryOptions({
  queryKey: projectsKey,
  queryFn: () => apiFetch("/api/projects", { schema: projectsSchema }),
});

export const readProject = (id: string): Promise<Project> =>
  apiFetch(`/api/projects/${encodeURIComponent(id)}`, { schema: projectSchema });
export const projectOptions = (id: string) =>
  queryOptions({
    queryKey: [...projectsKey, "project", id],
    queryFn: () => readProject(id),
  });

/** When each project's files last changed. Asked apart from the list, because it waits for the drive. */
export const lastChangesOptions = queryOptions({
  queryKey: [...projectsKey, "last-changes"],
  queryFn: () => apiFetch("/api/projects/last-changes", { schema: lastChangesSchema }),
});

/** The folder a project with this name would get now. Refuses the names `createProject` refuses. */
export const previewFolder = async (name: string, signal: AbortSignal): Promise<string> =>
  (
    await apiFetch(`/api/projects/folder?name=${encodeURIComponent(name)}`, {
      schema: projectFolderPreviewSchema,
      signal,
    })
  ).folder;

export const createProject = (body: z.input<typeof createProjectSchema>): Promise<CreatedProject> =>
  apiFetch("/api/projects", { method: "POST", body, schema: createdProjectSchema });

export const updateProject = (
  id: string,
  body: z.input<typeof updateProjectSchema>,
): Promise<Project> =>
  apiFetch(`/api/projects/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body,
    schema: projectSchema,
  });

const agentPath = (id: string, ref: string) =>
  `/api/projects/${encodeURIComponent(id)}/agents/${encodeURIComponent(ref)}`;

/** Both answer with the project once the agent has, or no longer has, access to its folder. */
export const addProjectAgent = (id: string, ref: string): Promise<Project> =>
  apiFetch(agentPath(id, ref), { method: "PUT", schema: projectSchema });
export const removeProjectAgent = (id: string, ref: string): Promise<Project> =>
  apiFetch(agentPath(id, ref), { method: "DELETE", schema: projectSchema });
