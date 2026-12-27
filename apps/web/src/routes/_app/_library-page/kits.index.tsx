import { useQuery } from "@tanstack/react-query";
import { createFileRoute, useLocation, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { InlineOutcome } from "@/components/inline-outcome";
import { PageBody } from "@/components/page-header";
import { clearedKitState, deletedKitFrom, kitsQueryOptions } from "@/features/kits/api";
import { KitList } from "@/features/kits/kit-list";

export const Route = createFileRoute("/_app/_library-page/kits/")({
  component: KitsPage,
});

function KitsPage() {
  const { data, isError } = useQuery(kitsQueryOptions);
  const fromState = useLocation({ select: (l) => deletedKitFrom(l.state) });
  const navigate = useNavigate();
  // Read the one-shot notice, then clear it from the history entry so a reload or Back doesn't repeat it (as
  // Profiles). It is set from an effect so the always-mounted live region announces it.
  const [deleted, setDeleted] = useState<string>();
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per arrival
  useEffect(() => {
    if (!fromState) return;
    setDeleted(fromState);
    void navigate({ to: "/kits", replace: true, state: clearedKitState() });
  }, [fromState]);
  return (
    <PageBody>
      <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
        <div role="status" aria-live="polite" className="empty:hidden">
          {deleted && <InlineOutcome tone="success">Deleted {deleted}.</InlineOutcome>}
        </div>
        {isError && !data && (
          <p role="alert" className="text-sm text-muted-foreground">
            Couldn't load kits.
          </p>
        )}
        {data && <KitList kits={data.kits} />}
      </div>
    </PageBody>
  );
}
