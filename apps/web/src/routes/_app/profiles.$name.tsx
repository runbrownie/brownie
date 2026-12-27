import { ApiError } from "@brownie/shared";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, notFound } from "@tanstack/react-router";
import { BackLink } from "@/components/back-link";
import { PageBody, PageHeader } from "@/components/page-header";
import { ResourceNotFound } from "@/components/route-states";
import { profileConfigQueryOptions } from "@/features/config/api";
import { profileQueryOptions } from "@/features/profiles/api";
import { ProfileEditor } from "@/features/profiles/profile-editor";
import { libraryQueryOptions } from "@/lib/library";

export const Route = createFileRoute("/_app/profiles/$name")({
  // Only so the first load shows the pending mark and an unknown name the not-found state.
  loader: async ({ context, params, preload }) => {
    const opts = profileQueryOptions(params.name);
    // The editor chunk starts loading with the data on a real visit; a hover elsewhere doesn't fetch it.
    // A failed load is the editor's to handle (it falls back to the textarea), not an unhandled rejection.
    if (!preload) import("@/components/code-editor/code-editor").catch(() => {});
    // The skills picker's list: started now, never waited on, so the picker doesn't fetch on mount (R-B1).
    void context.queryClient.prefetchQuery(libraryQueryOptions);
    // The Configuration tab's doc, in parallel with the detail rather than after the editor mounts.
    if (!preload) void context.queryClient.prefetchQuery(profileConfigQueryOptions(params.name));
    try {
      // A hover warms the cache once (ensureQueryData); a click always refetches, because profiles are
      // rescanned from disk (staleTime 0).
      await (preload
        ? context.queryClient.ensureQueryData(opts)
        : context.queryClient.fetchQuery(opts));
    } catch (e) {
      if (e instanceof ApiError && e.code === "profile_not_found") throw notFound();
      // Anything else: the page shows the error line.
    }
  },
  notFoundComponent: () => (
    <ResourceNotFound title="Profile not found." backTo="/profiles" backLabel="Back to profiles" />
  ),
  component: ProfilePage,
});

function ProfilePage() {
  const { name } = Route.useParams();
  const { data, isError } = useQuery(profileQueryOptions(name));
  if (!data) {
    return (
      <>
        <PageHeader title={name} documentTitle={`${name} · Library`} />
        <PageBody>
          <BackLink to="/profiles" label="Profiles" />
          {isError && (
            <p role="alert" className="mt-5 text-sm text-muted-foreground">
              Couldn't load this profile.
            </p>
          )}
        </PageBody>
      </>
    );
  }
  // Seeded once from the loaded files; a refetch must not overwrite what is being typed.
  return <ProfileEditor key={name} profile={data} />;
}
