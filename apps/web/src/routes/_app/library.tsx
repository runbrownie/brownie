import { createFileRoute, redirect } from "@tanstack/react-router";
import { lastLibraryTab } from "@/features/library/last-tab";

// Library has no page of its own: it opens the tab used last. `replace` keeps Back from bouncing off it.
export const Route = createFileRoute("/_app/library")({
  beforeLoad: () => {
    throw redirect({ to: lastLibraryTab().to, replace: true });
  },
});
