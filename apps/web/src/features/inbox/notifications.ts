import { burstsOf, inboxPageSchema } from "@brownie/shared";
import { useEffect } from "react";
import { z } from "zod";
import { pushIsOn, usePushState } from "@/features/notifications/push-state";
import { apiFetch } from "@/lib/api-fetch";
import { askWorkerToReport, serviceWorkerReady } from "@/lib/service-worker";

/**
 * Push is the one delivery path (the worker shows the notification). This device only tidies up: it closes the
 * notifications of bursts that are gone (read here or elsewhere, or resolved) or replaced (a different tag), and tells
 * the server, so it sends this device no dismiss for them (one with nothing to close spends Chrome's silent-push
 * budget).
 * One fetch in flight; a frame during it schedules one trailing fetch.
 */
let inFlight = false;
let trailing = false;

async function closeStale(): Promise<void> {
  const page = await apiFetch("/api/inbox?unread=true&notify=true", { schema: inboxPageSchema });
  if (!pushIsOn()) return;
  const live = new Map(
    burstsOf({ chats: page.chats ?? [], items: page.items })
      .filter((b) => !b.resolved)
      .map((b) => [b.key, b.tag]),
  );
  const reg = await serviceWorkerReady();
  if (!reg) return;
  const closed: [string, string][] = [];
  for (const n of await reg.getNotifications()) {
    const { key, newestId } = (n.data ?? {}) as { key?: unknown; newestId?: unknown };
    // The test notification, and one with no burst key (the worker's fallback), are not bursts.
    if (typeof key !== "string" || key === "" || key === "test") continue;
    if (live.get(key) === n.tag) continue;
    n.close();
    // Within the route's limits, so one odd notification never fails the whole report.
    if (
      typeof newestId === "string" &&
      newestId &&
      newestId.length <= 128 &&
      n.tag &&
      n.tag.length <= 512
    )
      closed.push([n.tag, newestId]);
  }
  if (closed.length === 0) return;
  const sub = await reg.pushManager.getSubscription();
  if (!sub) return;
  await apiFetch("/api/push/closed", {
    method: "POST",
    body: { endpoint: sub.endpoint, tags: closed.slice(0, 200) },
    schema: z.undefined(),
  });
}

async function run(): Promise<void> {
  inFlight = true;
  try {
    await closeStale();
  } catch {
    // The next frame tries again.
  } finally {
    inFlight = false;
    if (trailing) {
      trailing = false;
      void run();
    }
  }
}

/** A cheap guard first: with the switch off nothing is fetched. */
function requestRefresh() {
  if (!pushIsOn()) return;
  if (inFlight) trailing = true;
  else void run();
}

/**
 * The app shell's half: tidy at load and whenever the switch turns on, then after each `inbox_changed`. At those
 * same moments the worker is asked to report that it handles a dismiss (a new subscription, or a new worker).
 */
export function useInboxNotifier() {
  const { kind } = usePushState();
  useEffect(() => {
    if (kind !== "on") return;
    requestRefresh();
    askWorkerToReport();
  }, [kind]);
  return requestRefresh;
}
