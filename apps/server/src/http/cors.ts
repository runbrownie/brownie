import type { FastifyInstance, FastifyReply } from "fastify";
import { isClientOrigin } from "../auth/origins.ts";

/**
 * The shell contract's routes (spec §4.2, §5.2): the only routes an allowed Brownie app may call cross-origin.
 * Discovery (`GET /api/shell`) is not here: `corsHook` answers any origin with `*` and no credentials.
 */
export const CONTRACT_CORS_ROUTES: readonly string[] = [
  "/api/shell/unread",
  "/api/shell/claim",
  "/api/push/key",
  "/api/push/subscriptions",
  "/api/push/subscriptions/:id",
  "/api/push/test",
  "/api/push/dismissable",
  "/api/push/closed",
  "/api/inbox/:id/read",
  "/api/auth/sign-out",
];

/** Each route pattern as an exact path match, a `:param` standing for one non-empty segment. */
const CONTRACT_PATHS: readonly RegExp[] = CONTRACT_CORS_ROUTES.map(
  (route) =>
    new RegExp(
      `^${route
        .split("/")
        .map((seg) => (seg.startsWith(":") ? "[^/]+" : seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
        .join("/")}$`,
    ),
);

/**
 * Whether a request path (query dropped) is a contract route. Matched on the raw path, not the route's URL: an
 * `OPTIONS` preflight has no route, and sign-out is served by the `/api/auth/*` catch-all. A variant the router
 * would normalize (`//`, a trailing slash, an encoded segment) doesn't match: it gets no grant.
 */
export function isContractPath(url: string): boolean {
  const q = url.indexOf("?");
  const path = q === -1 ? url : url.slice(0, q);
  return CONTRACT_PATHS.some((re) => re.test(path));
}

function addVaryOrigin(reply: FastifyReply): void {
  const vary = reply.getHeader("vary");
  const list =
    vary === undefined
      ? []
      : String(vary)
          .split(",")
          .map((v) => v.trim());
  if (!list.some((v) => v.toLowerCase() === "origin" || v === "*"))
    reply.header("vary", [...list, "Origin"].filter(Boolean).join(", "));
}

/**
 * CORS for the contract routes only (spec §4.2): a request from an allowed Brownie app (`isClientOrigin`) to a
 * contract route gets `Access-Control-Allow-Origin: <origin>`, and its preflight is answered here with 204. Never
 * `Allow-Credentials`: the shell sends a bearer token, no cookies. Every other route and origin gets no CORS headers.
 * Registered before `authScope`, so a preflight never meets the session check and a 401 stays readable.
 */
export function corsHook(app: FastifyInstance): void {
  app.addHook("onRequest", async (req, reply) => {
    if ((req.method === "GET" || req.method === "HEAD") && req.url.split("?")[0] === "/api/shell") {
      reply.header("access-control-allow-origin", "*").header("cache-control", "no-store");
      addVaryOrigin(reply);
      return;
    }
    const origin = req.headers.origin;
    if (!isClientOrigin(app.config, origin) || !isContractPath(req.url)) return;
    reply.header("access-control-allow-origin", origin);
    addVaryOrigin(reply);
    if (req.method === "OPTIONS") {
      reply
        .header("access-control-allow-methods", "GET, POST, DELETE")
        .header("access-control-allow-headers", "authorization, content-type")
        .header("access-control-max-age", "600");
      return reply.code(204).send();
    }
    reply.header("access-control-expose-headers", "set-auth-token");
  });
}
