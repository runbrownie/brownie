import {
  type AnswerBody,
  ApiError,
  formNotOpenSchema,
  formPickerFeedSchema,
  formRequestResponseSchema,
} from "@brownie/shared";
import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { refreshOpenChat } from "@/features/chat/use-chat";
import { inboxQueryKey, unreadQueryKey } from "@/features/inbox/api";
import { apiFetch } from "@/lib/api-fetch";
import type { NotOpen } from "./form-request-state";

/** Form requests (spec §9.4): the request, its picker feed, its answer and its decline. Addressee only. */

const path = (id: string) => `/api/form-requests/${encodeURIComponent(id)}`;
export const formRequestKey = (id: string) => ["form-request", id] as const;

const fetchFormRequest = (id: string, signal?: AbortSignal) =>
  apiFetch(path(id), { schema: formRequestResponseSchema, ...(signal ? { signal } : {}) }).then(
    (r) => r.request,
  );

const formRequestOptions = (id: string) =>
  queryOptions({
    queryKey: formRequestKey(id),
    queryFn: ({ signal }) => fetchFormRequest(id, signal),
  });

/** One request as its addressee reads it (no values: answers hold text and choice answers and "provided" only). */
export const useFormRequest = (id: string, enabled = true) =>
  useQuery({ ...formRequestOptions(id), enabled });

/** The picker feed: names, keys, counts and env names only, never a value. Always fetched fresh for an open card. */
const pickerFeedOptions = (id: string) =>
  queryOptions({
    queryKey: [...formRequestKey(id), "secrets"] as const,
    queryFn: ({ signal }) =>
      apiFetch(`${path(id)}/secrets`, { schema: formPickerFeedSchema, signal }),
    staleTime: 0,
  });
export const usePickerFeed = (id: string, enabled: boolean) =>
  useQuery({ ...pickerFeedOptions(id), enabled });

/** A 409 `not_open`'s true state and when it resolved, else null. */
export function notOpenOf(e: unknown): NotOpen | null {
  if (!(e instanceof ApiError) || e.status !== 409 || e.code !== "not_open") return null;
  const parsed = formNotOpenSchema.safeParse(e.body);
  if (!parsed.success || parsed.data.state === "open") return null;
  return { state: parsed.data.state, resolvedAt: parsed.data.resolvedAt };
}

/**
 * After an answer or a decline settles: the request's own copy, the Inbox (its item resolves) and its unread count
 * refetch, and an open chat with the requester refreshes, so the card in the other place turns into the same resolved
 * entry without waiting for the server's `chat_changed` frame.
 */
function useSettle(id: string, agentRef: string) {
  const qc = useQueryClient();
  return useCallback(() => {
    void qc.invalidateQueries({ queryKey: formRequestKey(id) });
    for (const key of [inboxQueryKey, unreadQueryKey]) void qc.invalidateQueries({ queryKey: key });
    refreshOpenChat(qc, agentRef);
  }, [qc, id, agentRef]);
}

/**
 * Answer a request (spec §9.4, §9.8). Deliberately not a `useMutation`: a mutation keeps its variables in the query
 * client's mutation cache, and this body can hold a secret's value. The body lives only in the caller's closure for
 * the length of the request; only the response (which never holds a value) reaches the cache.
 */
export function useAnswerForm(id: string, agentRef: string) {
  const qc = useQueryClient();
  const settle = useSettle(id, agentRef);
  return useCallback(
    async (body: AnswerBody) => {
      try {
        const request = await apiFetch(`${path(id)}/answer`, {
          method: "POST",
          body,
          schema: formRequestResponseSchema,
        }).then((r) => r.request);
        qc.setQueryData(formRequestKey(id), request);
        return request;
      } finally {
        settle();
      }
    },
    [qc, id, settle],
  );
}

/** Decline a request with an optional note to the agent (spec §9.4, §9.7). */
export function useDeclineForm(id: string, agentRef: string) {
  const qc = useQueryClient();
  const settle = useSettle(id, agentRef);
  return useMutation({
    mutationFn: (note: string | undefined) =>
      apiFetch(`${path(id)}/decline`, {
        method: "POST",
        body: note === undefined ? {} : { note },
        schema: formRequestResponseSchema,
      }).then((r) => r.request),
    onSuccess: (request) => qc.setQueryData(formRequestKey(id), request),
    onSettled: settle,
  });
}

/**
 * Approve an access request (spec §5.3, §5.6). No body. The response is the resolved view: `approved`, or `already_on`
 * when the setting was on already. A blocker is a 409 `cannot_approve` carrying the human line.
 *
 * Approve a request to delete a project (projects spec §7) with the project's name, as it was typed. The response comes
 * once the delete runs, so the request in it is still open.
 */
export function useApprove(id: string, agentRef: string) {
  const qc = useQueryClient();
  const settle = useSettle(id, agentRef);
  return useMutation({
    mutationFn: (typedName: string | undefined) =>
      apiFetch(`${path(id)}/approve`, {
        method: "POST",
        ...(typedName === undefined ? {} : { body: { name: typedName } }),
        schema: formRequestResponseSchema,
      }).then((r) => r.request),
    onSuccess: (request) => qc.setQueryData(formRequestKey(id), request),
    onSettled: settle,
  });
}
