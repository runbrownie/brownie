import type { QueryClient } from "@tanstack/react-query";
import { folderQuery, openFileQuery } from "@/features/files/api";
import { ancestorsOf } from "@/features/files/paths";
import { EVERYONE_ID, EVERYONE_NAME, projectOptions } from "@/features/projects/api";
import { projectRoot } from "@/features/projects/project-root";

/** What a project's routes load, Everyone's included: only so the first visit shows the pending mark; every failure (a
 *  missing path) is the page's own state. */
export async function loadProject(
  queryClient: QueryClient,
  id: string,
  path: string,
  preload: boolean,
) {
  // A hover or focus on a link reads nothing: the file's content (up to 1 MiB) is for a visit.
  if (preload) return;
  import("@/components/code-editor/code-editor").catch(() => {});
  try {
    // Not from a cache that a change has made stale: a delete may have started.
    const project =
      id === EVERYONE_ID ? undefined : await queryClient.fetchQuery(projectOptions(id));
    // Its files are gone or going.
    if (project?.deletion) return;
    const root = projectRoot({ id, label: project?.name ?? EVERYONE_NAME });
    for (const ancestor of ancestorsOf(path)) {
      void queryClient.prefetchQuery(folderQuery(root, ancestor));
    }
    // Always fresh: the editor opens on the disk as it is now.
    await queryClient.fetchQuery(openFileQuery(root, path));
  } catch {
    // The page shows it.
  }
}
