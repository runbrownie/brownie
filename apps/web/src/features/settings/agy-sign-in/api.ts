import { agyAttemptResponseSchema, agySignInStatusSchema } from "@brownie/shared";
import { queryOptions } from "@tanstack/react-query";
import { z } from "zod";
import { apiFetch } from "@/lib/api-fetch";

// Spec §8, §16 S2: Antigravity's Google sign-in, at `/api/agy-sign-in` (never under /api/credentials, D19). One
// attempt per user on the server, so no attempt id travels: start, code, view and cancel all name the caller's own.

export const agySignInQueryOptions = queryOptions({
  queryKey: ["agy-sign-in"],
  staleTime: 2_000,
  // A failed GET reads as available at once (Start's own answer decides), not after the app's retries.
  retry: false,
  queryFn: ({ signal }) => apiFetch("/api/agy-sign-in", { schema: agySignInStatusSchema, signal }),
});

/** `replace`: the Google credential to sign in again. */
export const startAgySignIn = (body: { replace?: string }) =>
  apiFetch("/api/agy-sign-in", {
    method: "POST",
    body,
    schema: agyAttemptResponseSchema,
  }).then((r) => r.attempt);

/** The pasted code or callback URL, as given. Answers with the outcome, or `checking` while agy still works. */
export const submitAgySignInCode = (code: string) =>
  apiFetch("/api/agy-sign-in/code", {
    method: "POST",
    body: { code },
    schema: agyAttemptResponseSchema,
  }).then((r) => r.attempt);

export const cancelAgySignIn = () =>
  apiFetch("/api/agy-sign-in", { method: "DELETE", schema: z.undefined() });
