import { runnerListSchema } from "@brownie/shared";
import { queryOptions } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api-fetch";

/** `GET /api/runners`: every runner with its status, and the runner a new agent gets when nothing names one. */
export const runnersQueryOptions = queryOptions({
  queryKey: ["runners"],
  // No WebSocket event invalidates it: a runner's status changes on the server, so refetch on focus and mount.
  staleTime: 0,
  queryFn: () => apiFetch("/api/runners", { schema: runnerListSchema }),
});
