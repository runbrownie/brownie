import { type Db, schema } from "@brownie/db";
import { type Burst, burstsOf, burstUrl, viewShows } from "@brownie/shared";
import { and, desc, eq, gt, inArray, isNotNull, isNull, lt, notInArray, or } from "drizzle-orm";
import type { AgentService } from "../agents/agent-service.ts";
import type { EventBus } from "../agents/event-bus.ts";
import type { InboxStore } from "../inbox/inbox-store.ts";
import { notifyPage } from "./notify-page.ts";
import type { Presence } from "./presence.ts";
import {
  type DismissPayload,
  PUSH_TTL_S,
  type PushSender,
  type PushTarget,
  withTeam,
} from "./sender.ts";

type Log = {
  warn(o: object, msg?: string): void;
  error(o: object, msg?: string): void;
};
type Deps = {
  db: Db;
  inbox: InboxStore;
  agents: AgentService;
  bus: EventBus;
  presence: Presence;
  sender: PushSender;
  now: () => Date;
  log: Log;
  /** The team's name when it isn't the default, else null: a custom name leads every push title. */
  teamName: () => string | null;
  /** Timers for the dismiss batching; the real ones when absent. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
};

/** Reads that close notifications elsewhere are gathered this long, so one reading session sends one dismiss. */
export const DISMISS_DELAY_MS = 60_000;
/** A dismiss's JSON stays under this, well inside the Web Push payload limit (~4 KB after encryption). */
export const DISMISS_MAX_BYTES = 3072;
const DAY_MS = 86_400_000;
/** Dismissed deliveries are carried for the push TTL (a newer dismiss replaces an undelivered one), plus a margin. */
const CARRY_MS = PUSH_TTL_S * 1000 + 3_600_000;
/** Bursts gone this long are pruned: an Undo needs minutes, and `record` reads every row on each Inbox change. */
const GONE_KEEP_MS = 7 * DAY_MS;
/** Deliveries never dismissed this long are pruned (their notification is long stale). */
const UNDISMISSED_KEEP_MS = 30 * DAY_MS;

/** Apple's push service (iOS and Safari): it revokes a subscription after three pushes that show nothing. */
const isApple = (endpoint: string): boolean => {
  try {
    const host = new URL(endpoint).host;
    return host === "push.apple.com" || host.endsWith(".push.apple.com");
  } catch {
    return true; // unknown: never risk it
  }
};

/** The host of a push endpoint: the only part of it that is ever logged. */
const hostOf = (endpoint: string): string => {
  try {
    return new URL(endpoint).host;
  } catch {
    return "unknown";
  }
};

/**
 * Pushes a user's new notification bursts to all their devices, except a burst that one of their visible windows
 * shows (spec §5, Slack model): that one is suppressed on every device. A burst is new when any of its ids was not
 * seen before; what was sent or suppressed is recorded as seen either way, so a later id pushes again.
 *
 * A burst that goes (read or resolved, on any device and by any path) is dismissed on the devices that were shown it,
 * after DISMISS_DELAY_MS: a silent push the worker answers by closing those notifications. Not on Apple's push service
 * (it revokes a subscription that shows nothing), not on a device with a visible window (it tidies itself), and not
 * on a device that reported the notification closed (tapped, swiped away or tidied by its page: `closed`). A
 * dismiss is sent at high urgency, like a notification: a sleeping Android phone defers a low one for hours. There is
 * no daily cap. The trade-off: Chrome lets a push that shows nothing pass silently only within a small budget, unless
 * another of our notifications is still on screen; past it Chrome shows its own "site updated in the background"
 * notice. We accept that. A burst that comes back (an Undo) is not new: it never pushes again.
 */
export class PushService {
  private unsubscribe: (() => void) | undefined;
  private stopped = false;
  /** Users with a run in flight, and those that asked for another run meanwhile (at most one trailing run). */
  private readonly active = new Set<string>();
  private readonly trailing = new Set<string>();
  private readonly flights = new Set<Promise<void>>();
  /** Users with a dismiss flush waiting for its delay, and those whose delay is over (flushed after their run). */
  private readonly dismissTimers = new Map<string, unknown>();
  private readonly flushDue = new Set<string>();

  constructor(private readonly d: Deps) {}

  start(): void {
    this.stopped = false;
    if (this.unsubscribe) return;
    this.unsubscribe = this.d.bus.tap((userId, m) => {
      if (m.type !== "inbox_changed") return;
      if (userId !== null) this.schedule(userId);
      else this.track(this.scheduleAll());
    });
    this.track(this.armPending());
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    for (const t of this.dismissTimers.values()) (this.d.clearTimer ?? clearTimeout)(t as never);
    this.dismissTimers.clear();
    this.flushDue.clear();
    await this.idle();
  }

  /** Resolves when no run is in flight or queued. */
  async idle(): Promise<void> {
    while (this.flights.size > 0) await Promise.allSettled([...this.flights]);
  }

  /** What is unread now counts as seen: a device that subscribes is not sent what was already waiting. */
  async baseline(userId: string): Promise<void> {
    const page = await notifyPage(this.d, userId);
    await this.record(userId, live(burstsOf(page)));
  }

  async run(userId: string): Promise<void> {
    const { db, now } = this.d;
    const subs = await db
      .select({
        id: schema.pushSubscriptions.id,
        endpoint: schema.pushSubscriptions.endpoint,
        p256dh: schema.pushSubscriptions.p256dh,
        auth: schema.pushSubscriptions.auth,
        timeZone: schema.pushSubscriptions.timeZone,
      })
      .from(schema.pushSubscriptions)
      .innerJoin(schema.sessions, eq(schema.sessions.id, schema.pushSubscriptions.sessionId))
      .where(
        and(eq(schema.pushSubscriptions.userId, userId), gt(schema.sessions.expiresAt, now())),
      );
    if (subs.length === 0) return;

    const page = await notifyPage(this.d, userId);
    const zones = [...new Set(subs.map((s) => s.timeZone))];
    const copy = new Map(
      zones.map((zone) => [
        zone,
        new Map(
          live(
            burstsOf(page, {
              now: now().getTime(),
              ...(zone ? { timeZone: zone } : {}),
            }),
          ).map((b) => [b.key, b]),
        ),
      ]),
    );
    // Ids and keys do not depend on the zone: any zone's list says which bursts are new.
    const { fresh, gone } = await this.record(userId, [
      ...(copy.values().next().value?.values() ?? []),
    ]);
    if (gone) this.armDismiss(userId);
    const views = this.d.presence.visibleViews(userId);
    const due = fresh.filter(
      ({ shownOn }) => shownOn === undefined || !views.some((v) => viewShows(v, shownOn)),
    );
    if (due.length === 0) return;

    // Read once per run: every push of the run carries the same count.
    const unread = await this.d.inbox.unreadCount(userId);
    const team = this.d.teamName();
    const sends = due.flatMap((burst) =>
      subs.flatMap((sub) => {
        const b = copy.get(sub.timeZone)?.get(burst.key);
        return b && sub.p256dh && sub.auth ? [{ sub, b }] : [];
      }),
    );
    await Promise.allSettled(
      sends.map(async ({ sub, b }) => {
        const target = {
          endpoint: sub.endpoint,
          p256dh: sub.p256dh as string,
          auth: sub.auth as string,
        };
        const payload = {
          ...withTeam(b.title, team),
          body: b.body,
          tag: b.tag,
          key: b.key,
          newestId: b.newestId,
          url: burstUrl(b.open),
          itemIds: b.itemIds,
          unread,
        };
        if (!(await this.deliver(sub.id, target, payload))) return;
        const at = now();
        await db
          .update(schema.pushSubscriptions)
          .set({ lastNotifiedAt: at })
          .where(eq(schema.pushSubscriptions.id, sub.id));
        const shown = { key: b.key, newestId: b.newestId, sentAt: at, dismissedAt: null };
        await db
          .insert(schema.pushDeliveries)
          .values({ subscriptionId: sub.id, tag: b.tag, ...shown })
          .onConflictDoUpdate({
            target: [schema.pushDeliveries.subscriptionId, schema.pushDeliveries.tag],
            set: shown,
          });
      }),
    );
  }

  /**
   * Sends each of the user's devices a dismiss for the notifications it was shown whose bursts have gone. Runs in the
   * user's run queue, after a run, DISMISS_DELAY_MS after a run saw a burst go; tests call it directly.
   */
  async flushDismisses(userId: string): Promise<void> {
    const { db, now } = this.d;
    const { pushDeliveries: dl, pushSubscriptions: ps, pushBursts: pb, sessions } = schema;
    const at = now();
    // Undismissed deliveries whose burst is gone (or pruned), on devices whose session is live.
    const due = await db
      .select({
        tag: dl.tag,
        id: ps.id,
        endpoint: ps.endpoint,
        p256dh: ps.p256dh,
        auth: ps.auth,
        sessionId: ps.sessionId,
        dismissable: ps.dismissable,
      })
      .from(dl)
      .innerJoin(ps, eq(ps.id, dl.subscriptionId))
      .innerJoin(sessions, eq(sessions.id, ps.sessionId))
      .leftJoin(pb, and(eq(pb.userId, ps.userId), eq(pb.key, dl.key)))
      .where(
        and(
          eq(ps.userId, userId),
          gt(sessions.expiresAt, at),
          isNull(dl.dismissedAt),
          or(isNull(pb.key), isNotNull(pb.goneAt)),
        ),
      );
    const bySub = new Map<string, { sub: (typeof due)[number]; tags: string[] }>();
    for (const d of due) {
      const entry = bySub.get(d.id) ?? { sub: d, tags: [] };
      entry.tags.push(d.tag);
      bySub.set(d.id, entry);
    }
    const inUse = this.d.presence.visibleSessions(userId);
    // Read when the flush builds its payloads, not when the read happened: the count as it is now.
    let unread: number | undefined;
    for (const { sub, tags } of bySub.values()) {
      const markDismissed = (done: string[]) =>
        db
          .update(dl)
          .set({ dismissedAt: at })
          .where(and(eq(dl.subscriptionId, sub.id), inArray(dl.tag, done)));
      // Never dismissed here, so marked done: an Apple device or an older worker never gets one, and a device in use
      // closes its own notifications when the inbox changes.
      const skip = !sub.dismissable || isApple(sub.endpoint) || inUse.has(sub.sessionId);
      if (skip || !sub.p256dh || !sub.auth) {
        await markDismissed(tags);
        continue;
      }
      // The due tags, and what was dismissed on this device in the last day except bursts live again (an Undo):
      // those are on screen.
      const carried = await db
        .select({ tag: dl.tag, newestId: dl.newestId })
        .from(dl)
        .leftJoin(pb, and(eq(pb.userId, userId), eq(pb.key, dl.key)))
        .where(
          and(
            eq(dl.subscriptionId, sub.id),
            or(inArray(dl.tag, tags), gt(dl.dismissedAt, ago(at, CARRY_MS))),
            or(isNull(pb.key), isNotNull(pb.goneAt)),
          ),
        )
        .orderBy(desc(dl.dismissedAt), desc(dl.sentAt));
      const target = { endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth };
      unread ??= await this.d.inbox.unreadCount(userId);
      const payload = dismissOf(carried, new Set(tags), unread);
      const sent = await this.deliver(sub.id, target, payload, {
        urgency: "high",
        topic: "dismiss",
      });
      // A refused or failed send stays due: the next flush (the next read, or a restart) sends it again.
      if (!sent) continue;
      // Only what the payload carried is done; due tags past its size limit go in another flush.
      const carriedTags = new Set(payload.tags.map(([t]) => t));
      const done = tags.filter((t) => carriedTags.has(t));
      if (done.length > 0) await markDismissed(done);
      if (done.length > 0 && done.length < tags.length) this.armDismiss(userId);
    }
  }

  /**
   * The device with this endpoint (the user's own; any other is left alone) no longer shows these notifications: one
   * was tapped or swiped away, or a page of that device closed it. Each counts as dismissed, so no dismiss goes to
   * that device for it: one that shows nothing there would only spend Chrome's silent-push budget. Only while the
   * delivery still shows that newest id: a report about a notification a newer push replaced leaves the newer one due.
   */
  async closed(userId: string, endpoint: string, tags: [string, string][]): Promise<void> {
    const { pushDeliveries: dl, pushSubscriptions: ps } = schema;
    const device = this.d.db
      .select({ id: ps.id })
      .from(ps)
      .where(and(eq(ps.userId, userId), eq(ps.endpoint, endpoint)));
    await this.d.db
      .update(dl)
      .set({ dismissedAt: this.d.now() })
      .where(
        and(
          inArray(dl.subscriptionId, device),
          isNull(dl.dismissedAt),
          or(...tags.map(([tag, newestId]) => and(eq(dl.tag, tag), eq(dl.newestId, newestId)))),
        ),
      );
  }

  /** Sends one push; true when the push service took it. A 404 or 410 deletes the subscription. Never throws. */
  private async deliver(
    subscriptionId: string,
    target: PushTarget,
    payload: Parameters<PushSender["send"]>[1],
    options?: Parameters<PushSender["send"]>[2],
  ): Promise<boolean> {
    try {
      const { status } = await this.d.sender.send(target, payload, options);
      if (status === 404 || status === 410) {
        await this.d.db
          .delete(schema.pushSubscriptions)
          .where(eq(schema.pushSubscriptions.id, subscriptionId));
        return false;
      }
      if (status >= 200 && status < 300) return true;
      this.d.log.warn({ status, host: hostOf(target.endpoint) }, "web push: delivery refused");
    } catch (err) {
      this.d.log.warn(
        { host: hostOf(target.endpoint), err: err instanceof Error ? err.name : "error" },
        "web push: delivery failed",
      );
    }
    return false;
  }

  /**
   * One flush per user per DISMISS_DELAY_MS: later reads join the one already waiting. The flush runs in the user's
   * run queue, so it never overlaps a run (which could push the same tag again meanwhile).
   */
  private armDismiss(userId: string): void {
    if (this.stopped || this.dismissTimers.has(userId)) return;
    const timer = (this.d.setTimer ?? setTimeout)(() => {
      this.dismissTimers.delete(userId);
      this.flushDue.add(userId);
      this.schedule(userId);
    }, DISMISS_DELAY_MS);
    this.dismissTimers.set(userId, timer);
  }

  /** At start, arms a flush for every user with a dismiss still due (a restart lost its timer). */
  private async armPending(): Promise<void> {
    const { pushDeliveries: dl, pushSubscriptions: ps, pushBursts: pb } = schema;
    try {
      const rows = await this.d.db
        .selectDistinct({ userId: ps.userId })
        .from(dl)
        .innerJoin(ps, eq(ps.id, dl.subscriptionId))
        .leftJoin(pb, and(eq(pb.userId, ps.userId), eq(pb.key, dl.key)))
        .where(and(isNull(dl.dismissedAt), or(isNull(pb.key), isNotNull(pb.goneAt))));
      for (const r of rows) this.armDismiss(r.userId);
    } catch (err) {
      this.d.log.error({ err }, "web push: listing due dismisses failed");
    }
  }

  /**
   * Writes each live burst's ids as seen and marks the bursts that are gone, in one transaction. A gone row is kept
   * for GONE_KEEP_MS, so a burst that comes back with the same ids (an Undo) is not new and never pushes again.
   * Returns the bursts with an id not seen before (all of them when the key has no row) and whether any burst went.
   * Also prunes what is too old to matter.
   */
  private async record(
    userId: string,
    bursts: Burst[],
  ): Promise<{ fresh: Burst[]; gone: boolean }> {
    const { pushBursts, pushDeliveries: dl, pushSubscriptions: ps } = schema;
    const at = this.d.now();
    return this.d.db.transaction(async (tx) => {
      const rows = await tx.select().from(pushBursts).where(eq(pushBursts.userId, userId));
      const seen = new Map(rows.map((r) => [r.key, new Set(r.seenIds)]));
      const fresh = bursts.filter((b) => {
        const known = seen.get(b.key);
        return !known || idsOf(b).some((id) => !known.has(id));
      });
      for (const b of bursts) {
        await tx
          .insert(pushBursts)
          .values({ userId, key: b.key, seenIds: idsOf(b) })
          .onConflictDoUpdate({
            target: [pushBursts.userId, pushBursts.key],
            set: { seenIds: idsOf(b), goneAt: null },
          });
      }
      const keys = bursts.map((b) => b.key);
      const gone = await tx
        .update(pushBursts)
        .set({ goneAt: at })
        .where(
          and(
            eq(pushBursts.userId, userId),
            isNull(pushBursts.goneAt),
            keys.length > 0 ? notInArray(pushBursts.key, keys) : undefined,
          ),
        )
        .returning({ key: pushBursts.key });
      await tx
        .delete(pushBursts)
        .where(and(eq(pushBursts.userId, userId), lt(pushBursts.goneAt, ago(at, GONE_KEEP_MS))));
      const mine = tx.select({ id: ps.id }).from(ps).where(eq(ps.userId, userId));
      await tx
        .delete(dl)
        .where(
          and(
            inArray(dl.subscriptionId, mine),
            or(lt(dl.dismissedAt, ago(at, CARRY_MS)), lt(dl.sentAt, ago(at, UNDISMISSED_KEEP_MS))),
          ),
        );
      return { fresh, gone: gone.length > 0 };
    });
  }

  /** One run in flight per user, plus one trailing run for what changed meanwhile. */
  private schedule(userId: string): void {
    if (this.stopped) return;
    if (this.active.has(userId)) {
      this.trailing.add(userId);
      return;
    }
    this.active.add(userId);
    this.track(
      (async () => {
        try {
          do {
            this.trailing.delete(userId);
            try {
              await this.run(userId);
            } catch (err) {
              this.d.log.error({ err, userId }, "web push: run failed");
            }
            if (this.flushDue.delete(userId)) {
              try {
                await this.flushDismisses(userId);
              } catch (err) {
                this.d.log.error({ err, userId }, "web push: dismiss failed");
              }
            }
          } while ((this.trailing.has(userId) || this.flushDue.has(userId)) && !this.stopped);
        } finally {
          this.active.delete(userId);
          this.trailing.delete(userId);
        }
      })(),
    );
  }

  private async scheduleAll(): Promise<void> {
    try {
      const rows = await this.d.db
        .selectDistinct({ userId: schema.pushSubscriptions.userId })
        .from(schema.pushSubscriptions);
      for (const r of rows) this.schedule(r.userId);
    } catch (err) {
      this.d.log.error({ err }, "web push: listing subscribed users failed");
    }
  }

  private track(p: Promise<void>): void {
    this.flights.add(p);
    void p.finally(() => this.flights.delete(p));
  }
}

const live = (bursts: Burst[]): Burst[] => bursts.filter((b) => !b.resolved);
const ago = (at: Date, ms: number) => new Date(at.getTime() - ms);

/**
 * The dismiss for a device: what just went first, then what was dismissed in the last day (a newer dismiss replaces
 * an undelivered older one, so each carries the older tags), newest first, cut to DISMISS_MAX_BYTES.
 */
function dismissOf(
  carried: { tag: string; newestId: string }[],
  now: Set<string>,
  unread: number,
): DismissPayload {
  const ordered = [
    ...carried.filter((c) => now.has(c.tag)),
    ...carried.filter((c) => !now.has(c.tag)),
  ];
  const out: DismissPayload = { type: "dismiss", tags: [], unread };
  const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));
  let size = bytes(out);
  for (const c of ordered) {
    const add = bytes([c.tag, c.newestId]) + 1; // and its comma
    if (size + add > DISMISS_MAX_BYTES) break;
    out.tags.push([c.tag, c.newestId]);
    size += add;
  }
  return out;
}
const idsOf = (b: Burst): string[] => [...new Set([...b.itemIds, b.newestId])];
