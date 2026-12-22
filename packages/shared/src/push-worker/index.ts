// Brownie's service worker logic, shared by the server's own worker and the shell's: offline caching, Web Push
// (show, dismiss, close older, the unread count) and notification clicks. Each worker entry calls installWorker
// with its environment; the entry is bundled into one self-contained classic script (no imports) at /sw.js.
import { onNotificationClick, reportClosed } from "./click.ts";
import {
  closeOlder,
  describe,
  dismiss,
  dismissal,
  FALLBACK_OPTIONS,
  FALLBACK_TITLE,
  readPayload,
  unreadCount,
} from "./notifications.ts";
import { dropOtherCaches, onFetch, precache } from "./offline.ts";
import { withTimeout } from "./timeout.ts";
import type { Payload, WorkerEnv } from "./types.ts";

export type { NotificationData, OfflineConfig, WorkerEnv } from "./types.ts";

/** How long a push waits for the environment's title and icon before it shows the payload's title and the brand icon. */
export const ENV_TIMEOUT_MS = 1500;

export function installWorker(scope: ServiceWorkerGlobalScope, env: WorkerEnv): void {
  scope.addEventListener("install", (event) => {
    event.waitUntil(precache(scope, env.offline).then(() => scope.skipWaiting()));
  });

  scope.addEventListener("activate", (event) => {
    event.waitUntil(
      Promise.all([
        dropOtherCaches(scope, env.offline).then(() => scope.clients.claim()),
        env.push ? reportDismissable(scope, env) : undefined,
      ]),
    );
  });

  scope.addEventListener("fetch", (event) => onFetch(scope, env.offline, event));

  if (!env.push) return;

  scope.addEventListener("message", (event) => {
    const data: unknown = event.data;
    if (
      typeof data === "object" &&
      data !== null &&
      "type" in data &&
      data.type === "report-dismissable"
    )
      event.waitUntil(reportDismissable(scope, env));
  });

  // Web Push. Every push but a dismiss ends in a visible notification (showPush); a dismiss shows nothing, and the
  // server never sends one to Apple's push service.
  scope.addEventListener("push", (event) => {
    const payload = readPayload(event.data);
    const pairs = dismissal(payload);
    const counted = updateUnread(env, payload);
    if (pairs) {
      event.waitUntil(Promise.all([dismiss(scope.registration, pairs).catch(() => {}), counted]));
      return;
    }
    event.waitUntil(Promise.all([showPush(scope.registration, env, payload), counted]));
  });

  scope.addEventListener("notificationclick", (event) => onNotificationClick(scope, env, event));

  // Swiped away (a close by the user: Chrome fires none for close() or a replacement). Nothing is left to dismiss.
  scope.addEventListener("notificationclose", (event) =>
    event.waitUntil(reportClosed(scope, env, [event.notification])),
  );
}

// Tells the server this worker handles a dismiss push, for this browser's subscription. Only a worker that does
// gets one (an older worker would show it as "New activity"). On activate, and whenever the app asks (after it
// subscribes, and on each load). Never fails.
async function reportDismissable(scope: ServiceWorkerGlobalScope, env: WorkerEnv): Promise<void> {
  try {
    const manager: PushManager | undefined = scope.registration.pushManager;
    if (!manager) return;
    const sub = await manager.getSubscription();
    if (!sub) return;
    await env.api("/api/push/dismissable", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ endpoint: sub.endpoint }),
    });
  } catch {}
}

/** Hands the payload's unread count to the environment, best effort: it never fails and never delays showing. */
async function updateUnread(env: WorkerEnv, payload: Payload): Promise<void> {
  const count = unreadCount(payload);
  if (count === null || !env.unread) return;
  try {
    await env.unread(count);
  } catch {}
}

// A notification push must always end in a visible notification: iOS revokes subscriptions that don't show one.
// So every failure falls back rather than skipping it: bad JSON shows the fallback text, a failing environment
// title or icon (or one that doesn't settle within ENV_TIMEOUT_MS) shows the payload's title and the brand icon, and
// a rejected showNotification (say, an icon that won't load) is retried with the fallback.
async function showPush(
  registration: ServiceWorkerRegistration,
  env: WorkerEnv,
  payload: Payload,
): Promise<void> {
  const fallback = () => registration.showNotification(FALLBACK_TITLE, FALLBACK_OPTIONS);
  let described: ReturnType<typeof describe>;
  try {
    described = describe(payload);
  } catch {
    return fallback();
  }
  const { title, team, options } = described;
  const fromEnv = async <T>(get: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await withTimeout(get, ENV_TIMEOUT_MS);
    } catch {
      return undefined;
    }
  };
  const [envTitle, envIcon] = await Promise.all([
    fromEnv(() => env.title({ title, team })),
    fromEnv(async () => (env.icon ? env.icon() : null)),
  ]);
  const shownTitle = typeof envTitle === "string" && envTitle ? envTitle : title;
  if (typeof envIcon === "string" && envIcon) options.icon = envIcon;
  try {
    await registration.showNotification(shownTitle, options);
  } catch {
    return fallback();
  }
  await closeOlder(registration, options).catch(() => {});
}
