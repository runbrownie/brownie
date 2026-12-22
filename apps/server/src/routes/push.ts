import { randomUUID } from "node:crypto";
import { schema } from "@brownie/db";
import {
  pushClosedBodySchema,
  pushDeviceSchema,
  pushDevicesSchema,
  pushDismissableBodySchema,
  pushKeySchema,
  pushSubscribeBodySchema,
  pushTestBodySchema,
} from "@brownie/shared";
import { and, desc, eq, gt } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { signedInUser } from "../auth/scope.ts";
import { ApiError } from "../errors.ts";
import { withTeam } from "../push/sender.ts";
import { vapidKeys } from "../push/vapid.ts";

const idParams = z.object({ id: z.string().min(1) });
const notFound = () =>
  new ApiError(404, "push_subscription_not_found", "That device is not subscribed");

type Row = typeof schema.pushSubscriptions.$inferSelect;
const deviceOf = (r: Row) => ({
  id: r.id,
  endpoint: r.endpoint,
  deviceName: r.deviceName ?? "",
  lastNotifiedAt: r.lastNotifiedAt ? r.lastNotifiedAt.toISOString() : null,
});

/**
 * Web Push device routes (spec §5): the caller's own devices only. A device that is not the caller's is
 * indistinguishable from one that does not exist. Endpoints and keys are never logged.
 */
export const pushRoutes: FastifyPluginAsyncZod = async (app) => {
  const userOf = (req: FastifyRequest) => signedInUser(req).id;
  const { publicKey } = vapidKeys(app.config.secretKey);
  const { pushSubscriptions: subs } = schema;

  app.get("/api/push/key", { schema: { response: { 200: pushKeySchema } } }, async () => ({
    publicKey,
  }));

  app.post(
    "/api/push/subscriptions",
    { schema: { body: pushSubscribeBodySchema, response: { 201: pushDeviceSchema } } },
    async (req, reply) => {
      const userId = userOf(req);
      // The session requireUser found: a subscription belongs to it, so signing out of it stops the pushes.
      const { sessionId } = req;
      if (!sessionId) throw new Error("no session id: this route is outside the auth scope");
      const b = req.body;
      // What is unread now counts as seen BEFORE the row exists: a change in between must never push the
      // waiting items to the new device.
      await app.push.baseline(userId);
      const values = {
        userId,
        sessionId,
        endpoint: b.endpoint,
        p256dh: b.keys.p256dh,
        auth: b.keys.auth,
        deviceName: b.deviceName,
        timeZone: b.timeZone,
      };
      // The endpoint is the browser: the same browser subscribing as another user moves it to them.
      const [row] = await app.db
        .insert(subs)
        .values({ id: randomUUID(), ...values })
        .onConflictDoUpdate({ target: subs.endpoint, set: values })
        .returning();
      if (!row) throw new Error("push subscription upsert returned no row");
      return reply.code(201).send(deviceOf(row));
    },
  );

  app.get(
    "/api/push/subscriptions",
    { schema: { response: { 200: pushDevicesSchema } } },
    async (req) => {
      // Only rows whose session is live, the same rule PushService delivers by: a device bound to an expired
      // session would show as on while nothing is ever sent. The client re-registers a missing one.
      const rows = await app.db
        .select({ sub: subs })
        .from(subs)
        .innerJoin(schema.sessions, eq(schema.sessions.id, subs.sessionId))
        .where(and(eq(subs.userId, userOf(req)), gt(schema.sessions.expiresAt, new Date())))
        .orderBy(desc(subs.createdAt), desc(subs.id));
      return { devices: rows.map((r) => deviceOf(r.sub)) };
    },
  );

  app.delete(
    "/api/push/subscriptions/:id",
    { schema: { params: idParams } },
    async (req, reply) => {
      const gone = await app.db
        .delete(subs)
        .where(and(eq(subs.id, req.params.id), eq(subs.userId, userOf(req))))
        .returning({ id: subs.id });
      if (gone.length === 0) throw notFound();
      return reply.code(204).send();
    },
  );

  // The service worker says it handles a dismiss (an older one would show it as "New activity"). Always 204: a
  // device that is not the caller's is left alone and indistinguishable.
  app.post(
    "/api/push/dismissable",
    { schema: { body: pushDismissableBodySchema } },
    async (req, reply) => {
      await app.db
        .update(subs)
        .set({ dismissable: true })
        .where(and(eq(subs.endpoint, req.body.endpoint), eq(subs.userId, userOf(req))));
      return reply.code(204).send();
    },
  );

  // The service worker (a tap, a swipe) or the page (its tidy-up) closed these notifications on this device: the
  // server sends it no dismiss for them. Always 204: a device that is not the caller's is left alone and
  // indistinguishable.
  app.post("/api/push/closed", { schema: { body: pushClosedBodySchema } }, async (req, reply) => {
    await app.push.closed(userOf(req), req.body.endpoint, req.body.tags);
    return reply.code(204).send();
  });

  // "Send a test": ignores window visibility and never touches last notified.
  app.post("/api/push/test", { schema: { body: pushTestBodySchema } }, async (req, reply) => {
    const [row] = await app.db
      .select()
      .from(subs)
      .where(and(eq(subs.endpoint, req.body.endpoint), eq(subs.userId, userOf(req))));
    if (!row?.p256dh || !row.auth) throw notFound();
    const unread = await app.inbox.unreadCount(userOf(req));
    let status: number;
    try {
      ({ status } = await app.pushSender.send(
        { endpoint: row.endpoint, p256dh: row.p256dh, auth: row.auth },
        {
          ...withTeam("Brownie", app.teamSettings.customName()),
          body: "Test notification",
          tag: "test",
          key: "test",
          newestId: "test",
          url: "/inbox",
          itemIds: [],
          unread,
        },
      ));
    } catch (err) {
      // A network error's message can carry the push service URL: log the error name and the host only.
      let host = "unknown";
      try {
        host = new URL(row.endpoint).host;
      } catch {
        // not a URL
      }
      app.log.warn(
        { host, err: err instanceof Error ? err.name : "error" },
        "web push: test delivery failed",
      );
      throw new ApiError(502, "push_failed", "The push service refused the test notification");
    }
    if (status === 404 || status === 410) {
      await app.db.delete(subs).where(eq(subs.id, row.id));
      throw new ApiError(410, "push_gone", "The push service no longer knows this device");
    }
    if (status < 200 || status >= 300) {
      throw new ApiError(502, "push_failed", "The push service refused the test notification");
    }
    return reply.code(204).send();
  });
};
