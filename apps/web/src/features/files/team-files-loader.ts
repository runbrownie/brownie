import type { QueryClient } from "@tanstack/react-query";
import { folderQuery, openFileQuery } from "@/features/files/api";
import { ancestorsOf } from "@/features/files/paths";
import { teamRoot } from "@/features/files/team-root";

/** What Team files' routes load: only so the first visit shows the pending mark; every failure (a missing path) is the
 *  page's own state. */
export async function loadTeamFiles(queryClient: QueryClient, path: string, preload: boolean) {
  // A hover or focus on a link reads nothing: the file's content (up to 1 MiB) is for a visit.
  if (preload) return;
  import("@/components/code-editor/code-editor").catch(() => {});
  for (const ancestor of ancestorsOf(path)) {
    void queryClient.prefetchQuery(folderQuery(teamRoot, ancestor));
  }
  try {
    // Always fresh: the editor opens on the disk as it is now.
    await queryClient.fetchQuery(openFileQuery(teamRoot, path));
  } catch {
    // The page shows it.
  }
}
