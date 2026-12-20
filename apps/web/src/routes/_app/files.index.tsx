import { createFileRoute } from "@tanstack/react-router";
import { loadTeamFiles } from "@/features/files/team-files-loader";
import { TeamFilesPage } from "@/features/files/team-files-page";

export const Route = createFileRoute("/_app/files/")({
  loader: ({ context, preload }) => loadTeamFiles(context.queryClient, "", preload),
  component: () => <TeamFilesPage path="" />,
});
