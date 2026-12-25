import { type CredentialSummary, credentialUsableBy } from "@brownie/shared";
import { useQuery } from "@tanstack/react-query";
import { useCallback } from "react";
import { sessionQueryOptions } from "@/lib/session";

/**
 * T-23 spec §16 M3 (CPO 8): a picker's `select` over the credentials list, leaving out a Google sign-in the signed-in
 * person didn't add (Settings › Credentials lists them all). The server refuses saving or starting on one anyway.
 */
export function usePickableCredentials(): (list: CredentialSummary[]) => CredentialSummary[] {
  const me = useQuery(sessionQueryOptions).data?.user.id ?? null;
  return useCallback((list) => list.filter((c) => credentialUsableBy(c, me)), [me]);
}
