import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { useEffect } from "react";
import { afterDeleteOptions, projectOptions } from "@/features/projects/api";
import { endDelete, settleUnclear, useDeletes } from "@/features/projects/deletes";
import { isProjectGone } from "@/features/projects/project-not-found";

/** What had the focus may have gone with the page: then the new page's content takes it. */
function keepFocus() {
  if (document.activeElement === document.body) document.getElementById("content")?.focus();
}

/** Follows the deletes that this tab started, and says how each ended. In the app shell. */
export function DeleteWatch() {
  const { started } = useDeletes();
  return [...started].map(([id, { step, since }]) => {
    if (step === "sent") return null;
    return <Follow key={id} id={id} unclear={step === "unclear" ? since : undefined} />;
  });
}

/**
 * Reads the project until its delete has ended. `projects_changed` and a reconnect read it again.
 * `unclear`: when the delete was sent, while it isn't known whether it started.
 */
function Follow({ id, unclear }: { id: string; unclear: string | undefined }) {
  const qc = useQueryClient();
  const router = useRouter();
  const { data, error } = useQuery(
    unclear === undefined ? projectOptions(id) : afterDeleteOptions(id, unclear),
  );
  const gone = isProjectGone(error);
  const stopped = data?.deletion?.state === "stopped";
  useEffect(() => {
    if (gone) {
      endDelete(qc, id, "gone");
      const onItsPage = router.state.matches.some(
        (m) => m.routeId === "/_app/projects/$id/$" && (m.params as { id?: string }).id === id,
      );
      // A page with unsaved text asks first.
      if (onItsPage) void router.navigate({ to: "/projects", replace: true }).then(keepFocus);
    } else if (unclear !== undefined) {
      if (data) settleUnclear(qc, data);
    } else if (stopped) endDelete(qc, id, "stopped");
  }, [gone, stopped, unclear, data, qc, id, router]);
  return null;
}
