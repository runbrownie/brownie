import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { type HarnessHookPayload, harnessHookPayloadSchema } from "@brownie/shared";
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from "fastify";
import { z } from "zod";
import type { BrowserRelay } from "../browser/relay.ts";
import { ensurePrivateDir } from "../runtime-dir.ts";
import { SECRETS_UNAUTHORIZED, type SecretsFetch } from "../secrets/agent-fetch.ts";
import type { GitCredential, GitCredentialInput } from "../secrets/git-credentials.ts";
import { inCidr } from "./bind-hosts.ts";
import type { AgentTokens } from "./tokens.ts";

export const AGENT_BODY_LIMIT = 512 * 1024;
/** `POST /api/harness-hooks`: `bwn hook` caps agy's hook input at the same size (Antigravity spec §5.1). */
export const HARNESS_HOOK_BODY_LIMIT = 256 * 1024;

export interface AgentListenerInput {
  hosts: string[];
  port: number;
  /** The CIDRs a TCP connection's source must be in. The unix socket has no source check. */
  allowedSources: string[];
  /**
   * `BROWNIE_AGENT_SOCKET` (runners spec §9.2): the listener also answers on this unix socket, 0600 in a private
   * folder, which only the Docker relay (the server's own uid) opens.
   */
  socketPath?: string;
  version: string;
  /** This server's id, named by `GET /api/status` so a runner can check it reached the right server. */
  serverId: () => Promise<string>;
  tokens: AgentTokens;
  isEnded(agentId: string): Promise<boolean>;
  mcp: (req: Request, agentId: string) => Promise<Response>;
  /** `POST /api/secrets`: the token's agent's granted secrets, grant-checked against its current config. */
  secrets: (agentId: string) => Promise<SecretsFetch>;
  /** `POST /api/git-credential`: the token's agent's credential for a git host, or undefined (fails closed). */
  gitCredential: (agentId: string, input: GitCredentialInput) => Promise<GitCredential | undefined>;
  /**
   * `POST /api/harness-hooks` (Antigravity spec §5.1): a validated hook for the token's agent's running process. An
   * agent with no runtime or no process drops it.
   */
  harnessHook: (agentId: string, payload: HarnessHookPayload) => void;
  log: FastifyBaseLogger;
  /** The `/browser` WebSocket relay (browser spec §6.4); without it the listener answers no upgrade. */
  relay?: BrowserRelay;
}

declare module "fastify" {
  interface FastifyRequest {
    agentId?: string;
  }
}

/**
 * C2: every route of the agent listener and the credential it takes. Every request first passes the source check
 * (an allowed range, else the socket is destroyed) and the Origin check (a browser gets 403). A GET's HEAD twin goes
 * with it. A route not listed here fails `listener.test.ts` until it is classified.
 */
export const LISTENER_ROUTES: readonly { method: string; url: string; auth: string }[] = [
  { method: "POST", url: "/mcp", auth: "agent token" },
  // The agent's granted secret values for `bwn run` (secret blast radius spec): never cached, never logged.
  { method: "POST", url: "/api/secrets", auth: "agent token" },
  // git's credential for one https host, from the agent's `git:` map: never cached, never logged (runners spec §10.4).
  { method: "POST", url: "/api/git-credential", auth: "agent token" },
  // `bwn hook`'s allowlisted agy hook fields, handed to the token's agent's own process only (Antigravity spec §5.1).
  { method: "POST", url: "/api/harness-hooks", auth: "agent token" },
  // Answers 405 and runs nothing: the MCP transport is POST only.
  { method: "GET", url: "/mcp", auth: "source only" },
  { method: "DELETE", url: "/mcp", auth: "source only" },
  // Brownie's version for the agent's health check: no database read, nothing about any agent.
  { method: "GET", url: "/api/status", auth: "source only" },
];
/** The WebSocket upgrades the listener hands to the relay (not Fastify routes): the relay checks the agent's token. */
export const LISTENER_UPGRADES: readonly { path: string; auth: string }[] = [
  { path: "/browser", auth: "agent token" },
];

const gitCredentialInput = z.object({
  protocol: z.string().max(20),
  host: z.string().min(1).max(300),
  path: z.string().max(2000).optional(),
});

const unauthorized = { error: { code: "unauthorized", message: "Unauthorized" } };
/** The POST routes that take the agent token (the `onRequest` token hook). */
const TOKEN_ROUTES = new Set(["/mcp", "/api/secrets", "/api/git-credential", "/api/harness-hooks"]);

function bearer(header: string | undefined): string | undefined {
  const m = /^Bearer (\S+)$/i.exec(header ?? "");
  return m?.[1];
}

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "te",
  "trailer",
]);
const isHopByHop = (key: string) => HOP_BY_HOP.has(key) || key.startsWith("proxy-");

function buildInstance(i: AgentListenerInput, allowed: (addr: string | undefined) => boolean) {
  const app: FastifyInstance = Fastify({
    // The token travels in this header; no log line may carry it.
    loggerInstance: i.log.child({}, { redact: ["req.headers.authorization"] } as never),
    bodyLimit: AGENT_BODY_LIMIT,
    // An open SSE stream (Claude's `subscriptions/listen`) never ends on its own: close() destroys every connection.
    forceCloseConnections: true,
  });
  // Keep the body raw so the MCP SDK parses it itself.
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) =>
    done(null, body),
  );
  app.decorateRequest("agentId", undefined);
  const routes: { method: string; url: string }[] = [];
  app.addHook("onRoute", (r) => {
    for (const method of [r.method].flat()) routes.push({ method, url: r.url });
  });

  // 1. Remote address (the connection is also closed before parsing, see `startAgentListener`).
  app.addHook("onRequest", async (req, reply) => {
    if (!allowed(req.socket.remoteAddress)) {
      req.raw.destroy();
      return reply.hijack();
    }
  });
  // 2. Origin: browsers send one on cross-origin POSTs; Claude's MCP client sends none.
  app.addHook("onRequest", async (req, reply) => {
    if (req.headers.origin !== undefined) {
      return reply
        .code(403)
        .send({ error: { code: "forbidden_origin", message: "Origin not allowed" } });
    }
  });
  // 3. Token, on POST /mcp, /api/secrets, /api/git-credential and /api/harness-hooks.
  app.addHook("onRequest", async (req, reply) => {
    if (req.method !== "POST" || !TOKEN_ROUTES.has(req.routeOptions.url ?? "")) return;
    const id = i.tokens.verify(bearer(req.headers.authorization));
    if (!id || (await i.isEnded(id.agentId))) return reply.code(401).send(unauthorized);
    req.agentId = id.agentId;
  });

  app.get("/api/status", async () => ({ version: i.version, serverId: await i.serverId() }));
  const notAllowed = async (
    _req: unknown,
    reply: { code(n: number): { send(b: unknown): unknown } },
  ) =>
    reply.code(405).send({ error: { code: "method_not_allowed", message: "Method not allowed" } });
  app.get("/mcp", notAllowed);
  app.delete("/mcp", notAllowed);
  // The body is never read or logged; the response carries values, so no cache may keep it. An error echoes nothing.
  app.post("/api/secrets", async (req, reply) => {
    reply.header("cache-control", "no-store");
    const agentId = req.agentId;
    if (!agentId) return reply.code(401).send(unauthorized);
    let r: SecretsFetch;
    try {
      r = await i.secrets(agentId);
    } catch (err) {
      // Only the error's kind: its message isn't ours to vouch for.
      req.log.error({ err: { name: (err as Error)?.name } }, "secrets fetch failed");
      return reply.code(500).send({ error: { code: "internal_error", message: "Internal error" } });
    }
    if (r.ok) return reply.send({ secrets: r.secrets });
    if (r.message === SECRETS_UNAUTHORIZED) return reply.code(401).send(unauthorized);
    return reply.code(409).send({ error: { code: "secret_unavailable", message: r.message } });
  });
  // The body is `{protocol, host, path?}` and the answer carries a token: no cache keeps it, no log line has it.
  app.post("/api/git-credential", async (req, reply) => {
    reply.header("cache-control", "no-store");
    const agentId = req.agentId;
    if (!agentId) return reply.code(401).send(unauthorized);
    let input: GitCredentialInput | undefined;
    try {
      const parsed = gitCredentialInput.safeParse(JSON.parse(String(req.body ?? "")));
      if (parsed.success) input = parsed.data;
    } catch {
      // Not JSON: refused below.
    }
    if (!input)
      return reply
        .code(400)
        .send({ error: { code: "invalid_request", message: "Invalid request" } });
    let cred: GitCredential | undefined;
    try {
      cred = await i.gitCredential(agentId, input);
    } catch (err) {
      req.log.error({ err: { name: (err as Error)?.name } }, "git credential failed");
      return reply.code(500).send({ error: { code: "internal_error", message: "Internal error" } });
    }
    if (!cred)
      return reply
        .code(404)
        .send({ error: { code: "no_credential", message: "No credential for this host" } });
    return reply.send(cred);
  });
  // The body is zod-checked (types and lengths, unknown keys dropped) and goes only to the token's agent: an agent can
  // fake only its own rows. 204 whether or not a process took it.
  app.post("/api/harness-hooks", { bodyLimit: HARNESS_HOOK_BODY_LIMIT }, async (req, reply) => {
    const agentId = req.agentId;
    if (!agentId) return reply.code(401).send(unauthorized);
    let payload: HarnessHookPayload | undefined;
    try {
      const parsed = harnessHookPayloadSchema.safeParse(JSON.parse(String(req.body ?? "")));
      if (parsed.success) payload = parsed.data;
    } catch {
      // Not JSON: refused below.
    }
    if (!payload)
      return reply
        .code(400)
        .send({ error: { code: "invalid_request", message: "Invalid request" } });
    try {
      i.harnessHook(agentId, payload);
    } catch (err) {
      req.log.error({ err: { name: (err as Error)?.name } }, "harness hook failed");
    }
    return reply.code(204).send();
  });
  app.post("/mcp", async (req, reply) => {
    const agentId = req.agentId;
    if (!agentId) return reply.code(401).send(unauthorized);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined || k === "content-length" || k === "host") continue;
      headers.set(k, Array.isArray(v) ? v.join(", ") : v);
    }
    const body = typeof req.body === "string" ? req.body : JSON.stringify(req.body ?? {});
    // The client going away (or close() destroying the socket) aborts the handler's request.
    const ac = new AbortController();
    reply.raw.on("close", () => ac.abort());
    const request = new Request(`http://agent.local${req.url}`, {
      method: "POST",
      headers,
      body,
      signal: ac.signal,
    });
    const res = await i.mcp(request, agentId);
    reply.status(res.status);
    res.headers.forEach((value, key) => {
      // Node frames the response itself: the length and every hop-by-hop header are its own (RFC 9110 §7.6.1).
      if (key !== "content-length" && !isHopByHop(key)) reply.header(key, value);
    });
    // An SSE response may never end (Claude's `subscriptions/listen` waits for its first event, the acknowledgement):
    // stream it. Destroying the Node stream when the response closes cancels the upstream reader.
    if (res.body && res.headers.get("content-type")?.startsWith("text/event-stream")) {
      const stream = Readable.fromWeb(res.body as NodeReadableStream<Uint8Array>);
      reply.raw.on("close", () => stream.destroy());
      return reply.send(stream);
    }
    return reply.send(res.body ? Buffer.from(await res.arrayBuffer()) : null);
  });
  return { app, routes };
}

/** The listener's source check (spec §5.1): a remote address inside one of the allowed ranges. */
export function sourceAllowed(allowedSources: string[], addr: string | undefined): boolean {
  return addr !== undefined && allowedSources.some((c) => inCidr(addr, c));
}

/**
 * The agent listener (spec §5.1): one small Fastify instance per bind address, same routes and hooks, and one on the
 * agent socket. A TCP connection must come from an allowed source; the socket's own mode (0600, the server's uid) is
 * its check.
 */
export async function startAgentListener(i: AgentListenerInput): Promise<{
  port: number;
  hosts: string[];
  /** The unix socket it answers on, when `socketPath` was given. */
  socketPath?: string;
  /** Every Fastify route each bound instance has (they are built alike), for the auth classification test. */
  routes: readonly { method: string; url: string }[];
  close(): Promise<void>;
}> {
  const allowed = (addr: string | undefined) => sourceAllowed(i.allowedSources, addr);
  const started: FastifyInstance[] = [];
  const bound: string[] = [];
  const closeAll = async () => {
    // Upgraded sockets are no longer the HTTP server's to close: the relay ends them first.
    i.relay?.closeAll();
    await Promise.all(started.map((a) => a.close()));
  };
  let port = i.port;
  let routes: readonly { method: string; url: string }[] = [];
  const instance = (check: (addr: string | undefined) => boolean) => {
    const { app, routes: built } = buildInstance(i, check);
    routes = built;
    // Refuse a foreign source before a single byte is parsed.
    app.server.on("connection", (socket) => {
      if (!check(socket.remoteAddress)) socket.destroy();
    });
    // Every WebSocket upgrade goes to the relay, which answers 404 off `/browser`; the source check holds here too.
    const relay = i.relay;
    if (relay)
      app.server.on("upgrade", (req, socket, head) => {
        if (!check(req.socket.remoteAddress)) socket.destroy();
        else relay.handleUpgrade(req, socket, head);
      });
    return app;
  };
  try {
    for (const host of i.hosts) {
      const app = instance(allowed);
      try {
        await app.listen({ host, port });
      } catch (err) {
        await app.close().catch(() => undefined);
        throw new Error(
          `agent listener could not bind ${host}:${port}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      started.push(app);
      bound.push(host);
      const addr = app.server.address();
      if (port === 0 && addr && typeof addr === "object") port = addr.port;
    }
    if (i.socketPath) {
      // A unix socket has no remote address: whoever can open the 0600 file is the server's own uid (the relay).
      const app = instance(() => true);
      try {
        await listenOnSocket(app, i.socketPath);
      } catch (err) {
        await app.close().catch(() => undefined);
        throw new Error(
          `agent listener could not listen on ${i.socketPath}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      started.push(app);
    }
    if (started.length === 0) throw new Error("agent listener bound no address");
  } catch (err) {
    await closeAll();
    throw err;
  }
  return {
    port,
    hosts: bound,
    ...(i.socketPath ? { socketPath: i.socketPath } : {}),
    routes,
    close: closeAll,
  };
}

/**
 * Listens on a unix socket in a private folder (0700, ours: in a shared temp folder another user could otherwise own
 * it and swap the socket), the file 0600. A socket file a crashed server left is replaced.
 */
async function listenOnSocket(app: FastifyInstance, socketPath: string): Promise<void> {
  await ensurePrivateDir(path.dirname(socketPath));
  try {
    if (fs.lstatSync(socketPath).isSocket()) fs.rmSync(socketPath);
  } catch {
    // none there
  }
  await app.listen({ path: socketPath });
  fs.chmodSync(socketPath, 0o600);
}
