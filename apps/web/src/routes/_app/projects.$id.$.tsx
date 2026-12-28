import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { z } from "zod";
import { loadProject } from "@/features/projects/project-loader";
import { ProjectPage } from "@/features/projects/project-page";

export const Route = createFileRoute("/_app/projects/$id/$")({
  // `?details=agents` opens the details panel on the project's agents, once. `?view=versions` shows the open file's
  // earlier versions, `version` one of them; `?view=deleted` is the deleted files'.
  validateSearch: z.object({
    details: z.literal("agents").optional().catch(undefined),
    view: z.enum(["versions", "deleted"]).optional().catch(undefined),
    version: z.number().int().optional().catch(undefined),
  }),
  loader: ({ context, params, preload }) =>
    loadProject(context.queryClient, params.id, params._splat ?? "", preload),
  component: ProjectRoute,
});

function ProjectRoute() {
  const { id, _splat } = Route.useParams();
  const { details } = Route.useSearch();
  const navigate = useNavigate();
  const path = _splat ?? "";
  // Keyed by project: another project's page never starts from this one's draft, editor and uploads.
  return (
    <ProjectPage
      key={id}
      id={id}
      path={path}
      showAgents={details === "agents"}
      onAgentsShown={() =>
        void navigate({
          to: "/projects/$id/$",
          params: { id, _splat: path },
          search: {},
          replace: true,
        })
      }
    />
  );
}
