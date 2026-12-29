import { useIsFetching, useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { readAgain } from "@/features/files/history-api";
import { useFileRoot } from "@/features/files/root";

export type Refresh = { refreshing: boolean; refresh(): void };

/** Refresh for a root that can change under you: it refetches everything the root reads, and whatever else the root
 *  names (a skill's detail). */
export function useRefresh(): Refresh {
  const root = useFileRoot();
  const qc = useQueryClient();
  const [pressed, setPressed] = useState(false);
  const fetching = useIsFetching({ queryKey: root.key }) > 0;
  const refreshing = pressed && fetching;
  return {
    refreshing,
    refresh() {
      if (refreshing) return;
      setPressed(true);
      const keys = [root.key, ...(root.alsoRefresh ?? [])];
      void Promise.all(keys.map((queryKey) => readAgain(qc, queryKey).looked)).finally(() =>
        setPressed(false),
      );
    },
  };
}

/** Refresh's icon and label, wherever it is offered. */
export const refreshFace = (refreshing: boolean) => ({
  icon: refreshing ? <Spinner /> : <RefreshCw aria-hidden="true" />,
  label: refreshing ? "Refreshing…" : "Refresh",
});

/** The header's button for a Refresh that the page holds. */
export function HeaderRefresh({ refreshing, refresh }: Refresh) {
  const { icon, label } = refreshFace(refreshing);
  return (
    <Button variant="ghost" size="sm" aria-disabled={refreshing || undefined} onClick={refresh}>
      {icon}
      <span className="@max-[40rem]:sr-only">{label}</span>
    </Button>
  );
}

/** The header's Refresh. */
export function RefreshButton() {
  return <HeaderRefresh {...useRefresh()} />;
}
