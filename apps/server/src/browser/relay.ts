import { type IncomingMessage, STATUS_CODES } from "node:http";
import type { Duplex } from "node:stream";
import type { FastifyBaseLogger } from "fastify";
import { type RawData, WebSocket, WebSocketServer } from "ws";
import type { AgentTokens } from "../mcp/tokens.ts";
import { openStream } from "./cdp-client.ts";
import {
  type BrowserEndpoint,
  type BrowserManager,
  BrowserStartError,
  type BrowserState,
  browserErrorCode,
} from "./manager.ts";

/** Agent → browser frames (agent-browser's `upload` sends paths, not content). */
export const CLIENT_MAX_PAYLOAD = 16 * 1024 * 1024;
/** Browser → agent frames (screenshots). */
export const UPSTREAM_MAX_PAYLOAD = 256 * 1024 * 1024;
/** The forwarder's handshake; past it the upgrade answers 502. */
const UPSTREAM_HANDSHAKE_MS = 2000;
/** How long a closed relay socket may take to answer the close frame before it is terminated. */
const CLOSE_GRACE_MS = 1000;

export type RelayReason =
  | "bad_request"
  | "not_found"
  | "origin"
  | "unauthorized"
  | "setting_off"
  | "cut"
  | "starting"
  | "start_failed";

/**
 * Spec §6.4: one code per meaning. agent-browser prints only the status and its standard text, so the code is what
 * reaches the agent; the body is for logs and curl.
 */
export function relayStatus(reason: RelayReason): { code: number; text: string; body: string } {
  const code = {
    bad_request: 400,
    not_found: 404,
    origin: 403,
    unauthorized: 401,
    setting_off: 403,
    cut: 423,
    starting: 504,
    start_failed: 502,
  }[reason];
  const body = {
    bad_request: "Bad WebSocket handshake",
    not_found: "Not found",
    origin: "Origin not allowed",
    unauthorized: "Unauthorized",
    setting_off: "Turn on the Browser setting first",
    cut: "A person has this browser",
    starting: "The browser is still starting",
    start_failed: "The browser couldn't start",
  }[reason];
  return { code, text: STATUS_CODES[code] ?? "Error", body };
}

/** States in which no relay connection can stand: its browser is gone or its controller dropped. */
const CLOSING_STATES: ReadonlySet<BrowserState> = new Set([
  "sleeping",
  "off",
  "unsupported",
  "unreachable",
]);

type Pair = { client: WebSocket; upstream: WebSocket };

/** The checks `ws`'s `handleUpgrade` makes: one it would refuse never gets token, start or upstream work. */
function validHandshake(req: IncomingMessage): boolean {
  const version = Number(req.headers["sec-websocket-version"]);
  return (
    req.headers.upgrade?.toLowerCase() === "websocket" &&
    /^[+/0-9A-Za-z]{22}==$/.test(req.headers["sec-websocket-key"] ?? "") &&
    (version === 13 || version === 8)
  );
}

function bearer(header: string | undefined): string | undefined {
  return /^Bearer (\S+)$/i.exec(header ?? "")?.[1];
}

/** A code `ws` may send in a close frame; 1005/1006/1015 are local-only. */
const sendable = (code: number) =>
  (code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) ||
  (code >= 3000 && code <= 4999);

/**
 * The agent's CDP connection to its own browser (spec §6.4): `GET /browser` upgrades on the agent listener, checked
 * with the agent's per-process token, then piped to the forwarder. Message bodies and tokens are never logged.
 */
export class BrowserRelay {
  private readonly wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: CLIENT_MAX_PAYLOAD,
  });
  /** One registry for every listener instance: the agent's open relay connections. */
  private readonly open = new Map<string, Set<Pair>>();
  /** Bumped by every `closeAgent`: an upgrade that straddles one is refused instead of outliving it. */
  private readonly epochs = new Map<string, number>();
  /** Client sockets still between the request and the upgrade (destroyed on `closeAll`). */
  private readonly pending = new Set<Duplex>();

  constructor(
    private readonly d: {
      tokens: AgentTokens;
      isEnded(agentId: string): Promise<boolean>;
      browserOn(agentId: string): Promise<boolean>;
      manager: BrowserManager;
      log: FastifyBaseLogger;
    },
  ) {
    d.tokens.onRevoke((id) => this.closeAgent(id));
    d.manager.onCut((id) => this.closeAgent(id));
    d.manager.onChange((id, s) => {
      if (CLOSING_STATES.has(s.state)) this.closeAgent(id);
    });
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on("error", () => socket.destroy());
    this.pending.add(socket);
    socket.once("close", () => this.pending.delete(socket));
    this.upgrade(req, socket, head).catch((err: unknown) => {
      this.d.log.error({ code: browserErrorCode(err) }, "browser relay upgrade failed");
      this.refuse(socket, "start_failed");
    });
  }

  /** Closes the agent's relay connections (cut, process ended, browser asleep or dropped). */
  closeAgent(agentId: string): void {
    this.epochs.set(agentId, (this.epochs.get(agentId) ?? 0) + 1);
    const set = this.open.get(agentId);
    if (!set) return;
    this.open.delete(agentId);
    for (const p of set) {
      p.client.close(1001, "browser connection closed");
      p.upstream.close();
      // A peer that never answers the close frame doesn't hold the socket for ws's 30 s.
      setTimeout(() => {
        p.client.terminate();
        p.upstream.terminate();
      }, CLOSE_GRACE_MS).unref();
    }
    this.d.log.info({ agent: agentId, count: set.size }, "browser relay closed");
  }

  /** The server shutting down: every connection and pending upgrade ends now. */
  closeAll(): void {
    for (const socket of this.pending) socket.destroy();
    this.pending.clear();
    for (const [agentId, set] of this.open) {
      this.epochs.set(agentId, (this.epochs.get(agentId) ?? 0) + 1);
      for (const p of set) {
        p.client.terminate();
        p.upstream.terminate();
      }
    }
    this.open.clear();
  }

  private async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    // The listener's gates first (spec §6.2): a page always sends an Origin on a WebSocket, an agent never does.
    if (req.headers.origin !== undefined) return this.refuse(socket, "origin");
    const url = new URL(req.url ?? "/", "http://agent.local");
    if (req.method !== "GET" || url.pathname !== "/browser")
      return this.refuse(socket, "not_found");
    if (!validHandshake(req)) return this.refuse(socket, "bad_request");

    const token = bearer(req.headers.authorization);
    const id = this.d.tokens.verify(token);
    if (!id) return this.refuse(socket, "unauthorized");
    const agentId = id.agentId;
    // Before the first await: a revoke, cut, sleep or drop during any of them is seen below.
    const epoch = this.epochs.get(agentId) ?? 0;
    if (await this.d.isEnded(agentId)) return this.refuse(socket, "unauthorized");
    if (!(await this.d.browserOn(agentId))) return this.refuse(socket, "setting_off");
    // Review Focus 5: a cut agent retrying stays cheap, refused before any start, Docker call or upstream work.
    if (this.d.manager.isCut(agentId)) return this.refuse(socket, "cut", agentId);

    let endpoint: Awaited<ReturnType<BrowserManager["ensureAwake"]>>;
    try {
      endpoint = await this.d.manager.ensureAwake(agentId, "agent");
    } catch (err) {
      const starting = err instanceof BrowserStartError && err.code === "start_timeout";
      return this.refuse(socket, starting ? "starting" : "start_failed", agentId);
    }
    const stale = this.stale(agentId, epoch, token);
    if (stale) return this.refuse(socket, stale, agentId);
    if (!socket.readable || !socket.writable) return void socket.destroy();

    // The agent leaving (or half-closing) mid-connect ends the upstream at once, not at its handshake timeout.
    const abort = new AbortController();
    const leave = () => abort.abort();
    socket.once("close", leave);
    socket.once("end", leave);
    let upstream: WebSocket;
    try {
      upstream = await this.connectUpstream(endpoint, abort.signal);
    } catch {
      if (abort.signal.aborted) return void socket.destroy();
      return this.refuse(socket, "start_failed", agentId);
    } finally {
      socket.off("close", leave);
      socket.off("end", leave);
    }
    const late = this.stale(agentId, epoch, token);
    if (late) {
      upstream.terminate();
      return this.refuse(socket, late, agentId);
    }
    if (socket.destroyed || !socket.readable || !socket.writable) {
      upstream.terminate();
      return void socket.destroy();
    }
    this.pending.delete(socket);
    let piped = false;
    this.wss.handleUpgrade(req, socket, head, (client) => {
      piped = true;
      this.pipe(agentId, client, upstream);
    });
    // ws refused it after all (its server closed, the socket gone): the upstream never outlives the request.
    if (!piped) upstream.terminate();
  }

  /**
   * Why an upgrade that began at `epoch` can't stand now: the token revoked or its process ended (401), a cut (423),
   * or a sleep or drop since (504, try again). Undefined when nothing changed.
   */
  private stale(
    agentId: string,
    epoch: number,
    token: string | undefined,
  ): RelayReason | undefined {
    if (this.d.tokens.verify(token)?.agentId !== agentId) return "unauthorized";
    if (this.d.manager.isCut(agentId)) return "cut";
    if ((this.epochs.get(agentId) ?? 0) !== epoch) return "starting";
    return undefined;
  }

  /** The upstream WebSocket, over a stream of the agent's runner's Connection to the forwarder (runners spec §11). */
  private async connectUpstream(e: BrowserEndpoint, signal: AbortSignal): Promise<WebSocket> {
    if (signal.aborted) throw new Error("client left");
    const stream = await openStream(
      e,
      AbortSignal.any([signal, AbortSignal.timeout(UPSTREAM_HANDSHAKE_MS)]),
    );
    return new Promise<WebSocket>((resolve, reject) => {
      if (signal.aborted) {
        stream.destroy();
        return reject(new Error("client left"));
      }
      const ws = new WebSocket(`ws://${e.host}:${e.port}${e.wsPath}`, {
        headers: { authorization: `Bearer ${e.token}` },
        perMessageDeflate: false,
        maxPayload: UPSTREAM_MAX_PAYLOAD,
        handshakeTimeout: UPSTREAM_HANDSHAKE_MS,
        createConnection: () => stream as never,
      });
      const fail = () => {
        signal.removeEventListener("abort", fail);
        ws.terminate();
        stream.destroy();
        reject(new Error("upstream refused"));
      };
      signal.addEventListener("abort", fail, { once: true });
      ws.once("open", () => {
        signal.removeEventListener("abort", fail);
        ws.off("error", fail);
        ws.off("unexpected-response", fail);
        resolve(ws);
      });
      ws.once("error", fail);
      ws.once("unexpected-response", fail);
    });
  }

  private pipe(agentId: string, client: WebSocket, upstream: WebSocket) {
    const pair: Pair = { client, upstream };
    let set = this.open.get(agentId);
    if (!set) {
      set = new Set();
      this.open.set(agentId, set);
    }
    set.add(pair);
    this.d.log.info({ agent: agentId }, "browser relay opened");

    client.on("message", (data: RawData, isBinary) => {
      if (upstream.readyState === upstream.OPEN) upstream.send(data, { binary: isBinary });
    });
    upstream.on("message", (data: RawData, isBinary) => {
      if (client.readyState === client.OPEN) client.send(data, { binary: isBinary });
    });
    const forget = () => {
      const s = this.open.get(agentId);
      s?.delete(pair);
      if (s?.size === 0) this.open.delete(agentId);
    };
    client.on("close", (code) => {
      forget();
      upstream.close(sendable(code) ? code : 1000);
    });
    upstream.on("close", (code) => {
      forget();
      client.close(sendable(code) ? code : 1011);
    });
    // Errors (an oversized frame, a reset) end in close; never let them throw.
    client.on("error", () => client.terminate());
    upstream.on("error", () => upstream.terminate());
  }

  private refuse(socket: Duplex, reason: RelayReason, agentId?: string): void {
    this.pending.delete(socket);
    const { code, text, body } = relayStatus(reason);
    if (reason !== "not_found" && reason !== "origin")
      this.d.log.debug({ agent: agentId, code: reason }, "browser relay refused");
    if (socket.destroyed) return;
    socket.end(
      `HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    );
  }
}
