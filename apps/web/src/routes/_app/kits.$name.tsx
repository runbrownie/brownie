import { ApiError } from "@brownie/shared";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, notFound } from "@tanstack/react-router";
import { z } from "zod";
import { BackLink } from "@/components/back-link";
import { PageBody, PageHeader } from "@/components/page-header";
import { ResourceNotFound } from "@/components/route-states";
import { kitQueryOptions } from "@/features/kits/api";
import { KitEditor } from "@/features/kits/kit-editor";
import { libraryQueryOptions } from "@/lib/library";

const rowName = z.string().min(1).max(256).optional().catch(undefined);

export const Route = createFileRoute("/_app/kits/$name")({
  // A deep link's row (DESIGN.md → Rows): `?env=NAME`, `?mcp=NAME` or `?skill=NAME` scrolls to it and
  // tints it.
  validateSearch: z.object({ env: rowName, mcp: rowName, skill: rowName }),
  // Only so the first load shows the pending mark and an unknown name the not-found state.
  loader: async ({ context, params, preload }) => {
    const opts = kitQueryOptions(params.name);
    // The editor chunk starts loading with the data on a real visit; a failed load falls back to the textarea.
    if (!preload) import("@/components/code-editor/code-editor").catch(() => {});
    // The skills picker's list: started now, never waited on, so the picker doesn't fetch on mount.
    void context.queryClient.prefetchQuery(libraryQueryOptions);
    try {
      // A hover warms the cache once; a click always refetches, because kits are rescanned from disk (staleTime 0).
      await (preload
        ? context.queryClient.ensureQueryData(opts)
        : context.queryClient.fetchQuery(opts));
    } catch (e) {
      if (e instanceof ApiError && e.code === "kit_not_found") throw notFound();
      // Anything else: the page shows the error line.
    }
  },
  notFoundComponent: () => (
    <ResourceNotFound title="Kit not found." backTo="/kits" backLabel="Back to kits" />
  ),
  component: KitPage,
});

function KitPage() {
  const { name } = Route.useParams();
  const { env, mcp, skill } = Route.useSearch();
  const { data, isError } = useQuery(kitQueryOptions(name));
  if (!data) {
    return (
      <>
        <PageHeader title={name} documentTitle={`${name} · Library`} />
        <PageBody>
          <BackLink to="/kits" label="Kits" />
          {isError && (
            <p role="alert" className="mt-5 text-sm text-muted-foreground">
              Couldn't load this kit.
            </p>
          )}
        </PageBody>
      </>
    );
  }
  // Seeded once per kit; the draft keeps what is being typed across refetches.
  return <KitEditor key={name} kit={data} target={{ env, mcp, skill }} />;
}
