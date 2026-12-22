import { createFileRoute } from "@tanstack/react-router";
import { loadTeamFiles } from "@/features/files/team-files-loader";
import { TeamFilesPage } from "@/features/files/team-files-page";

export const Route = createFileRoute("/_app/files/$")({
  loader: ({ context, params, preload }) =>
    loadTeamFiles(context.queryClient, params._splat ?? "", preload),
  component: FilesRoute,
});

function FilesRoute() {
  const params = Route.useParams();
  return <TeamFilesPage path={params._splat ?? ""} />;
}
