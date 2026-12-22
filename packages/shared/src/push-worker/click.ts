import { checkedPath, sameOriginPath } from "./notifications.ts";
import { withTimeout } from "./timeout.ts";
import type { WorkerEnv } from "./types.ts";

/** How long a click waits for the environment's `exists` before it opens the page without marking anything read. */
export const EXISTS_TIMEOUT_MS = 1500;

/**
 * Where a click goes. The notification's path is checked first, and only a same-origin path gets the base prefixed
 * as a string (never a URL built from an origin). A refused or missing path goes to the environment's fallback as
 * given (it names a page of the app, not of this base), else to the base's root.
 */
export async function clickTarget(env: WorkerEnv, url: unknown): Promise<string> {
  const path = checkedPath(url);
  if (path !== null) return env.base + path;
  if (!env.fallbackUrl) return `${env.base}/`;
  return fallback(env);
}

/** The fallback as given (checked to be a same-origin path), else the app's root. */
async function fallback(env: WorkerEnv): Promise<string> {
  if (!env.fallbackUrl) return "/";
  try {
    return sameOriginPath(await env.fallbackUrl());
  } catch {
    return "/";
  }
}

/**
 * Whether the environment's workspace is still there: "yes", "no" (a failing check counts as gone), or "unknown"
 * when the check doesn't settle within EXISTS_TIMEOUT_MS (a store that won't open).
 */
async function stillThere(env: WorkerEnv): Promise<"yes" | "no" | "unknown"> {
  const exists = env.exists;
  if (!exists) return "yes";
  try {
    const there = await withTimeout(() => exists(), EXISTS_TIMEOUT_MS);
    if (there === undefined) return "unknown";
    return there === true ? "yes" : "no";
  } catch {
    return "no";
  }
}

/** Marks the items read through the environment's API. Never fails: a refusal (an expired token) is ignored. */
export function markRead(env: WorkerEnv, ids: string[]): Promise<unknown> {
  return Promise.all(
    ids.map((id) =>
      Promise.resolve()
        .then(() => env.api(`/api/inbox/${encodeURIComponent(id)}/read`, { method: "POST" }))
        .catch(() => {}),
    ),
  );
}

/** The `[tag, newestId]` a shown burst notification carries; null for the test one and the fallback (no burst). */
function shownPair(n: Notification): [string, string] | null {
  const data: unknown = n.data;
  if (typeof data !== "object" || data === null) return null;
  const { key, newestId } = data as { key?: unknown; newestId?: unknown };
  if (typeof key !== "string" || !key || key === "test") return null;
  if (typeof newestId !== "string" || !newestId || !n.tag) return null;
  return [n.tag, newestId];
}

/**
 * Tells the server these notifications are no longer shown on this browser (tapped or swiped away), so it sends this
 * subscription no dismiss for them: one that has nothing to close would only spend Chrome's silent-push budget, which
 * every workspace of the shell's one origin shares. Never fails.
 */
export async function reportClosed(
  scope: ServiceWorkerGlobalScope,
  env: WorkerEnv,
  notifications: Notification[],
): Promise<void> {
  try {
    const tags = notifications.map(shownPair).filter((p): p is [string, string] => p !== null);
    if (tags.length === 0) return;
    const sub = await scope.registration.pushManager?.getSubscription();
    if (!sub) return;
    await env.api("/api/push/closed", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ endpoint: sub.endpoint, tags }),
    });
  } catch {}
}

/** Routes an open window of this origin to the url (the page listens for "open"), else opens one. */
export async function focusOrOpen(scope: ServiceWorkerGlobalScope, url: string): Promise<unknown> {
  const windows = await scope.clients.matchAll({ type: "window", includeUncontrolled: true });
  const existing = windows.find((client) => client.url.startsWith(scope.location.origin));
  if (!existing) return scope.clients.openWindow(url);
  existing.postMessage({ type: "open", url });
  return existing.focus();
}

export function onNotificationClick(
  scope: ServiceWorkerGlobalScope,
  env: WorkerEnv,
  event: NotificationEvent,
): void {
  event.notification.close();
  const data: unknown = event.notification.data ?? {};
  const { url, itemIds } = (typeof data === "object" && data !== null ? data : {}) as {
    url?: unknown;
    itemIds?: unknown;
  };
  const ids = Array.isArray(itemIds)
    ? itemIds.filter((id): id is string => typeof id === "string")
    : [];
  event.waitUntil(
    stillThere(env).then((there) => {
      // A workspace removed (say, while offline) has no page to open and no token to mark anything read with: the
      // click opens the app instead.
      if (there === "no") return fallback(env).then((to) => focusOrOpen(scope, to));
      const open = clickTarget(env, url).then((to) => focusOrOpen(scope, to));
      // Unknown (the store didn't answer): the page still opens in the workspace's own scope (the app routes a
      // workspace that is gone), but nothing is marked read, as the token comes from that same store.
      return there === "yes"
        ? Promise.all([markRead(env, ids), reportClosed(scope, env, [event.notification]), open])
        : open;
    }),
  );
}
