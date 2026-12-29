import { normaliseRef, type VisiblePrincipalItem } from "@brownie/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo } from "react";
import { visibleControls } from "@/components/untrusted-text";
import { handleText, principalsQueryOptions, requestPrincipal } from "./api";

export type PrincipalLookup =
  | { status: "pending"; principal?: undefined }
  | { status: "unknown"; principal?: undefined }
  | { status: "found"; principal: VisiblePrincipalItem };

/** One principal by ref; re-renders only when that entry changes. A ref the cache lacks is fetched in a batch. */
export function usePrincipal(rawRef: string): PrincipalLookup {
  // The cache is keyed by canonical refs; a ref that can't be one is nobody.
  const ref = normaliseRef(rawRef) ?? rawRef;
  const qc = useQueryClient();
  const { data } = useQuery({
    ...principalsQueryOptions,
    select: (c): PrincipalLookup => {
      const principal = c.byRef.get(ref);
      if (principal) return { status: "found", principal };
      return { status: c.unknown.has(ref) || !normaliseRef(ref) ? "unknown" : "pending" };
    },
  });
  const status = data?.status;
  useEffect(() => {
    if (status === "pending") requestPrincipal(qc, ref);
  }, [qc, ref, status]);
  return data ?? { status: "pending" };
}

/**
 * A Chief of Staff the viewer can't see: its owner label ("Or's Chief of Staff") from the principals cache, never its
 * handle (vis §5.1). Undefined for everyone else. `usePrincipal` reads such a ref as unknown; this is what the attributed
 * sender shows instead.
 */
export function useOwnerLabel(rawRef: string): string | undefined {
  const ref = normaliseRef(rawRef) ?? rawRef;
  const { data } = useQuery({ ...principalsQueryOptions, select: (c) => c.ownerLabels?.get(ref) });
  return data;
}

/**
 * Whom a sentence names, by the attributed-sender rule: a person's name, an agent's `@handle`, or the owner label of a
 * Chief of Staff the viewer can't see. Undefined for nobody, and while it isn't known.
 */
export function useAttributedName(ref: string | null): string | undefined {
  const { principal } = usePrincipal(ref ?? "");
  const ownerLabel = useOwnerLabel(ref ?? "");
  if (!principal) return ownerLabel;
  return principal.kind === "human" ? visibleControls(principal.name) : `@${principal.handle}`;
}

/** For rendering mentions as plain text: the handle of a ref the cache knows. */
export function usePrincipalLookup(): (ref: string) => { ref: string; handle: string } | undefined {
  const { data } = useQuery(principalsQueryOptions);
  const byRef = data?.byRef;
  return useCallback(
    (ref) => {
      const p = byRef?.get(ref);
      return p && { ref: p.ref, handle: p.handle };
    },
    [byRef],
  );
}

/** The ref of whoever holds a handle, from the loaded cache: for a server list that names agents by handle. */
export function useRefOfHandle(): (handle: string) => string | undefined {
  const { data } = useQuery(principalsQueryOptions);
  const byHandle = useMemo(
    () => new Map([...(data?.byRef.values() ?? [])].map((p) => [p.handle, p.ref])),
    [data],
  );
  return useCallback((handle) => byHandle.get(handle), [byHandle]);
}

/** For rendering a ref as `@handle` text: "…" while it is pending, "unknown" once the cache confirms nobody has it. */
export function useHandleText(): (ref: string) => string {
  const { data } = useQuery(principalsQueryOptions);
  return useCallback((ref) => (data ? handleText(data, ref) : "…"), [data]);
}
