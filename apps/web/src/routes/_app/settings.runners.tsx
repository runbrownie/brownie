import { createFileRoute } from "@tanstack/react-router";
import { runnersQueryOptions } from "@/features/runners/api";
import { RunnersSection } from "@/features/runners/runners-section";

export const Route = createFileRoute("/_app/settings/runners")({
  loader: async ({ context, preload }) => {
    const qc = context.queryClient;
    await Promise.allSettled([
      preload ? qc.ensureQueryData(runnersQueryOptions) : qc.fetchQuery(runnersQueryOptions),
    ]);
  },
  component: RunnersSection,
});
