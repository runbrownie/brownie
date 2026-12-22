import {
  MAX_PRINCIPAL_REFS,
  normaliseRef,
  type PrincipalItem,
  principalsResponseSchema,
  type VisiblePrincipalItem,
} from "@brownie/shared";
import { type QueryClient, queryOptions } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api-fetch";

export interface PrincipalsCache {
  byRef: Map<string, VisiblePrincipalItem>;
  /** Refs the server was asked about and doesn't know. */
  unknown: Set<string>;
  /** Another human's Chief of Staff, which the viewer can't see: its owner label by ref ("Or's Chief of Staff"). */
  ownerLabels?: ReadonlyMap<string, string>;
}

/** The owner labels of the redacted items (vis §5.1): what the attributed sender shows. */
const ownerLabelsOf = (items: readonly PrincipalItem[]): [string, string][] =>
  items.flatMap((p) => (p.private === undefined ? [] : [[p.ref, p.private.ownerLabel]]));

/**
 * A Chief of Staff the viewer can't see comes as a redacted item (vis §5). Until the attributed sender renders it, the
 * cache keeps only full items, so a redacted one reads as nobody.
 */
const visible = (items: readonly PrincipalItem[]): VisiblePrincipalItem[] =>
  items.flatMap((p) => (p.private === undefined ? [p] : []));

/** The handle to print for a ref: "…" while it is only pending, "unknown" once the server said it is nobody. */
export const handleText = (cache: PrincipalsCache, ref: string): string =>
  cache.byRef.get(ref)?.handle ?? (cache.unknown.has(ref) ? "unknown" : "…");

/** Everyone, fetched once; mentions that name someone newer join through `requestPrincipal`'s batches. */
export const principalsQueryOptions = queryOptions({
  queryKey: ["principals"],
  queryFn: async ({ client }): Promise<PrincipalsCache> => {
    const { principals } = await apiFetch("/api/principals", { schema: principalsResponseSchema });
    const byRef = new Map(visible(principals).map((p) => [p.ref, p]));
    // A refetch keeps what was learned to be nobody (the batch won't ask again), unless the list has them now.
    const previous = client.getQueryData<PrincipalsCache>(["principals"]);
    const unknown = new Set([...(previous?.unknown ?? [])].filter((r) => !byRef.has(r)));
    const ownerLabels = new Map([...(previous?.ownerLabels ?? []), ...ownerLabelsOf(principals)]);
    return { byRef, unknown, ...(ownerLabels.size ? { ownerLabels } : {}) };
  },
  staleTime: Number.POSITIVE_INFINITY,
});

/**
 * A list still loading may have been read before the change: once it lands it is fetched again, so the frame isn't
 * lost. (A fetch in flight with no data yet isn't restarted by `invalidateQueries`, so this waits for it.)
 */
function refetchOnceLoaded(qc: QueryClient): void {
  const queryKey = principalsQueryOptions.queryKey;
  const loading = qc.isFetching({ queryKey }) ? qc.fetchQuery(principalsQueryOptions) : undefined;
  void Promise.resolve(loading)
    .catch(() => {})
    .then(() => qc.invalidateQueries({ queryKey }));
}

/** Adds principals (and refs known to be nobody) to a loaded cache; one that hasn't loaded is fetched again instead. */
export function mergePrincipals(
  qc: QueryClient,
  items: VisiblePrincipalItem[],
  unknownRefs: string[] = [],
  labels: [string, string][] = [],
): void {
  if (!qc.getQueryData(principalsQueryOptions.queryKey)) {
    refetchOnceLoaded(qc);
    return;
  }
  qc.setQueryData<PrincipalsCache>(principalsQueryOptions.queryKey, (old) => {
    if (!old) return old;
    const byRef = new Map(old.byRef);
    const unknown = new Set(old.unknown);
    for (const p of items) {
      byRef.set(p.ref, p);
      unknown.delete(p.ref);
    }
    for (const r of unknownRefs) if (!byRef.has(r)) unknown.add(r);
    if (!labels.length) return { ...old, byRef, unknown };
    return { byRef, unknown, ownerLabels: new Map([...(old.ownerLabels ?? []), ...labels]) };
  });
}

/**
 * The queries whose data renders a handle field (their responses carry handles as strings, not refs). A rename or a
 * new principal invalidates each; mounted ones refetch once, the rest when next used. Chats are left out: they read
 * handles through the principals cache. Reconnecting invalidates every non-chat query, so a missed frame is covered.
 */
export const HANDLE_QUERY_KEYS = [
  ["agents"], // agent lists: handle, reportsTo, spawner
  ["agent"], // an agent's detail: handle, reportsTo, spawner
  ["inbox"], // rows: sender, subject, mentioned and held-by handles
  ["tasks"], // lists, details, search and per-agent: creator, assignee, comment authors
  ["schedules"], // lists and details: target, creator, owner
  ["usage"], // per-agent and per-credential rows: handle, spawner
  ["users"], // the admin list: each person's handle
  ["credentials"], // rows: usedBy and archivedUsedBy agent handles
  ["secrets"], // rows: usedBy and archivedUsedBy agent handles
  ["session"], // the signed-in person's own handle (`/api/me`)
  ["profiles"], // lists and details: the agents that may spawn each profile
  ["library"], // skills and sources: the agents and people that use a skill
] as const;

/** `principal_updated`: patches the principals cache with the item and refreshes every query that shows handles. */
export function applyPrincipalUpdated(qc: QueryClient, item: PrincipalItem): void {
  mergePrincipals(qc, visible([item]));
  for (const queryKey of HANDLE_QUERY_KEYS) void qc.invalidateQueries({ queryKey });
}

/** The ref of the principal with this handle, from the loaded cache (a send's optimistic entry names refs). */
export function refOfHandle(qc: QueryClient, handle: string): string | undefined {
  const cache = qc.getQueryData<PrincipalsCache>(principalsQueryOptions.queryKey);
  if (!cache) return undefined;
  for (const p of cache.byRef.values()) if (p.handle === handle) return p.ref;
  return undefined;
}

interface Batch {
  queued: Set<string>;
  /** Asked for already: not asked again while the answer is pending or after it came back. */
  asked: Set<string>;
  scheduled: boolean;
}
const batches = new WeakMap<QueryClient, Batch>();

/**
 * Asks the server for a ref the loaded cache lacks. Refs requested in the same animation frame go out as one
 * `?refs=` request; the answer is merged, and a ref the server left out becomes unknown.
 */
export function requestPrincipal(qc: QueryClient, rawRef: string): void {
  const ref = normaliseRef(rawRef);
  if (!ref) return;
  const b = batches.get(qc) ?? { queued: new Set(), asked: new Set(), scheduled: false };
  batches.set(qc, b);
  if (b.asked.has(ref)) return;
  b.asked.add(ref);
  b.queued.add(ref);
  if (b.scheduled) return;
  b.scheduled = true;
  const batch = b;
  requestAnimationFrame(() => {
    batch.scheduled = false;
    const all = [...batch.queued];
    batch.queued.clear();
    for (let i = 0; i < all.length; i += MAX_PRINCIPAL_REFS) {
      const refs = all.slice(i, i + MAX_PRINCIPAL_REFS);
      void apiFetch(`/api/principals?refs=${refs.join(",")}`, { schema: principalsResponseSchema })
        .then(({ principals }) => {
          const items = visible(principals);
          const found = new Set(items.map((p) => p.ref));
          mergePrincipals(
            qc,
            items,
            refs.filter((r) => !found.has(r)),
            ownerLabelsOf(principals),
          );
        })
        .catch(() => {
          // Still pending: a later mount asks again.
          for (const r of refs) batch.asked.delete(r);
        });
    }
  });
}

/**
 * Asks the server about these refs now, whether or not the cache has loaded (a toast due on a cold cache), and merges
 * the answer like a batch. Returns the handles of the principals the viewer can see and the owner labels of the hidden
 * ones (vis §5): a hidden Chief of Staff's handle never comes back.
 */
export async function lookupPrincipals(
  qc: QueryClient,
  rawRefs: readonly string[],
): Promise<{ handles: Map<string, string>; ownerLabels: Map<string, string> }> {
  const refs = [...new Set(rawRefs.flatMap((r) => normaliseRef(r) ?? []))].slice(
    0,
    MAX_PRINCIPAL_REFS,
  );
  if (!refs.length) return { handles: new Map(), ownerLabels: new Map() };
  const { principals } = await apiFetch(`/api/principals?refs=${refs.join(",")}`, {
    schema: principalsResponseSchema,
  });
  const items = visible(principals);
  const labels = ownerLabelsOf(principals);
  const found = new Set(items.map((p) => p.ref));
  mergePrincipals(
    qc,
    items,
    refs.filter((r) => !found.has(r)),
    labels,
  );
  return { handles: new Map(items.map((p) => [p.ref, p.handle])), ownerLabels: new Map(labels) };
}
