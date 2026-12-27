import type { QueryClient } from "@tanstack/react-query";
import { hostQueryOptions } from "@/lib/host";
import { libraryQueryOptions } from "@/lib/library";

/** The loader of the Skills tab and of every skill page: the skills Library, which their headers read. */
export async function loadSkillsLibrary({
  context: { queryClient: qc },
  preload,
}: {
  context: { queryClient: QueryClient };
  preload: boolean;
}): Promise<void> {
  // Path help reads it when an add sheet opens; not awaited, so a failure never blocks the page.
  void qc.prefetchQuery(hostQueryOptions);
  await Promise.allSettled([
    preload ? qc.ensureQueryData(libraryQueryOptions) : qc.fetchQuery(libraryQueryOptions),
  ]);
}
