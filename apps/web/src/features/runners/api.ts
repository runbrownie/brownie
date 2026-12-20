import { runnerConnectResultSchema, runnerDetailSchema, runnerListSchema } from "@brownie/shared";
import { queryOptions } from "@tanstack/react-query";
import { z } from "zod";
import { apiFetch } from "@/lib/api-fetch";

/** `GET /api/runners`: every runner with its status, and the runner a new agent gets when nothing names one. */
export const runnersQueryOptions = queryOptions({
  queryKey: ["runners"],
  // No WebSocket event invalidates it: a runner's status changes on the server, so refetch on focus and mount.
  staleTime: 0,
  queryFn: () => apiFetch("/api/runners", { schema: runnerListSchema }),
});

/** While a check runs, the page reads its detail this often until `checking` is false (the run is the server's). */
const CHECK_POLL_MS = 1500;

export const runnerQueryKey = (name: string) => ["runners", name] as const;

/** `GET /api/runners/:name`: the runner's status, its last check's rows, its connection, and what names it. */
export const runnerQueryOptions = (name: string) =>
  queryOptions({
    queryKey: runnerQueryKey(name),
    staleTime: 0,
    queryFn: () =>
      apiFetch(`/api/runners/${encodeURIComponent(name)}?agentsOffset=0`, {
        schema: runnerDetailSchema,
      }),
    refetchInterval: (q) => (q.state.data?.checking ? CHECK_POLL_MS : false),
  });

/** The next five agents that name the runner (`Show N more`). */
export const fetchRunnerAgents = (name: string, offset: number) =>
  apiFetch(`/api/runners/${encodeURIComponent(name)}?agentsOffset=${offset}`, {
    schema: runnerDetailSchema,
  }).then((d) => d.agents);

/** `POST /api/runners/:name/check`: starts a check in the background (202). */
export const startRunnerCheck = (name: string) =>
  apiFetch(`/api/runners/${encodeURIComponent(name)}/check`, {
    method: "POST",
    schema: z.object({ checking: z.boolean() }),
  });

/**
 * `POST /api/runners/:name/repin`: trusts the host's changed key, the one with this SHA256 (409 when the host now offers
 * another), with the person's acknowledgement; answers how the connect ended.
 */
export const repinHostKey = (name: string, sha256: string) =>
  apiFetch(`/api/runners/${encodeURIComponent(name)}/repin`, {
    method: "POST",
    body: { sha256, acknowledged: true },
    schema: runnerConnectResultSchema,
  });

/** `DELETE /api/runners/:name`: 409 `runner_in_use` while an agent, a profile or a kit names it. */
export const deleteRunner = (name: string) =>
  apiFetch(`/api/runners/${encodeURIComponent(name)}`, { method: "DELETE", schema: z.undefined() });
