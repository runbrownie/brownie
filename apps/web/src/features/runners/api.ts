import {
  type AddRunnerInput,
  addedRunnerSchema,
  offeredHostKeySchema,
  rekeyedRunnerSchema,
  runnerConnectResultSchema,
  runnerDetailSchema,
  runnerListSchema,
} from "@brownie/shared";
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

const runnerPath = (name: string) => `/api/runners/${encodeURIComponent(name)}`;

/** `POST /api/runners`: adds an SSH runner (201 with its name and the public key to authorize). */
export const addRunner = (input: AddRunnerInput) =>
  apiFetch("/api/runners", { method: "POST", body: input, schema: addedRunnerSchema });

/** `POST /api/runners/:name/host-key`: the key the host offers now (502 `runner_unreachable` in the connect failures' words). */
export const fetchHostKey = (name: string) =>
  apiFetch(`${runnerPath(name)}/host-key`, { method: "POST", schema: offeredHostKeySchema });

/** `POST /api/runners/:name/trust`: pins the key with this SHA256 (the one shown) and connects. */
export const trustHostKey = (name: string, sha256: string) =>
  apiFetch(`${runnerPath(name)}/trust`, {
    method: "POST",
    body: { sha256 },
    schema: runnerConnectResultSchema,
  });

/** `POST /api/runners/:name/connect`: connects with the host key already pinned (409 when none is). */
export const connectRunner = (name: string) =>
  apiFetch(`${runnerPath(name)}/connect`, { method: "POST", schema: runnerConnectResultSchema });

/** `POST /api/runners/:name/rekey`: a fresh key replaces the old one; the runner reads Not connected. */
export const rekeyRunner = (name: string) =>
  apiFetch(`${runnerPath(name)}/rekey`, { method: "POST", schema: rekeyedRunnerSchema });
