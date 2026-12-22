import { createFileRoute } from "@tanstack/react-router";
import { runnerQueryOptions } from "@/features/runners/api";
import { RunnerPageView } from "@/features/runners/runner-page";

export const Route = createFileRoute("/_app/settings/runners/$name")({
  // A hover warms the cache; a visit refetches, because a runner's status and checks change on the server.
  loader: async ({ context, params, preload }) => {
    const opts = runnerQueryOptions(params.name);
    await Promise.allSettled([
      preload ? context.queryClient.ensureQueryData(opts) : context.queryClient.fetchQuery(opts),
    ]);
  },
  component: RunnerPage,
});

/** The runner page (design B4): deep-linked from "<runner> is unreachable". */
function RunnerPage() {
  const { name } = Route.useParams();
  return <RunnerPageView name={name} />;
}
