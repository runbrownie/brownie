import { randomBytes, randomUUID } from "node:crypto";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import tls from "node:tls";
import { type WebSocket, WebSocketServer } from "ws";

export type CdpCall = { method: string; params: Record<string, unknown>; sessionId?: string };
export type FakeTarget = {
  targetId: string;
  type: string;
  url: string;
  title: string;
  openerId?: string;
  sessionId?: string;
  visible: boolean;
  /** What `Target.attachedToTarget` says; true unless set (auto-attach pauses new targets). */
  waitingForDebugger?: boolean;
};

export type FakeCdpBrowser = {
  readonly port: number;
  /** The forwarder token it accepts. Tests set it to what Brownie wrote (a new one per start). */
  token: string;
  readonly browserId: string;
  /** When false, `/json/version` answers 502, as nginx does before Chromium listens. */
  ready: boolean;
  /** How many times `/json/version` was asked, with any token. */
  readonly versionHits: number;
  /** How many browser WebSockets were opened (upgrades accepted). */
  readonly connections: number;
  /** Browser WebSockets open right now. */
  readonly openSockets: number;
  /** The `Sec-WebSocket-Extensions` the last browser WebSocket asked for (permessage-deflate, say). */
  readonly lastExtensions: string | undefined;
  readonly calls: CdpCall[];
  readonly targets: Map<string, FakeTarget>;
  /** Attaches a new target to every auto-attaching connection (a page, an iframe, a worker...). */
  attachTarget(t?: Partial<FakeTarget>): FakeTarget;
  openPopup(openerId: string, url?: string): FakeTarget;
  closeTarget(targetId: string): void;
  /** Makes this page the one visible page. */
  setVisible(targetId: string): void;
  /** The next call of `method` answers with a CDP error. */
  failNext(method: string): void;
  /** Calls of `method` are recorded and never answered. */
  neverAnswer(method: string): void;
  /** Calls of `method` answer with what `fn` returns; `undefined` leaves that call unanswered. */
  respond(method: string, fn: (call: CdpCall) => object | undefined): void;
  /** Sends an event to every browser WebSocket, on `sessionId` when given (`Page.screencastFrame`, say). */
  emit(method: string, params: object, sessionId?: string): void;
  /**
   * Pauses a request as a browser-level `Fetch.enable` does: `Fetch.requestPaused` to every connection that enabled
   * Fetch without a session. Returns its `requestId`; the answer is the connection's `Fetch.continueRequest` call.
   */
  pauseRequest(
    request: { url: string; headers: Record<string, string> },
    resourceType?: string,
  ): string;
  /** Sends `Fetch.requestPaused` with `params` as they are (a malformed event) to every connection that enabled Fetch. */
  pauseRaw(params: unknown): void;
  /** Runs when `Browser.close` arrives (the harness makes its container exit). */
  onBrowserClose(fn: () => void): void;
  /** Drops every browser WebSocket without a close frame's reason (a crash). */
  dropConnections(): void;
  close(): Promise<void>;
};

const VERSION = "158.0.7000.0";

/** A loopback stream to a port on this machine, as This machine's Connection opens one. */
export const loopback = (port: number): Promise<Duplex> =>
  new Promise((resolve, reject) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.off("error", reject);
      resolve(socket);
    });
    socket.once("error", reject);
  });

/** An endpoint at a port on this machine (a fake forwarder's), reached over loopback. */
export const loopbackEndpoint = (port: number, token: string, wsPath: string) => ({
  host: "127.0.0.1",
  port,
  token,
  wsPath,
  connect: () => loopback(port),
});

/**
 * A browser behind the forwarder, in memory: `/json/version` with the token check, and the browser WebSocket speaking
 * enough `Target.*`, `Emulation.*`, `Network.setUserAgentOverride`, `Fetch.*`, `Browser.*`, `Page.*`, `Input.*` and
 * `Runtime.evaluate` for Brownie's controller. Every call is recorded.
 */
export async function createFakeCdpBrowser(
  o: {
    /** Serve TLS with this key and certificate, as the browser image's forwarder does; plain HTTP without. */
    tls?: { key: string; cert: string };
  } = {},
): Promise<FakeCdpBrowser> {
  const browserId = randomUUID();
  const calls: CdpCall[] = [];
  const targets = new Map<string, FakeTarget>();
  const failing = new Set<string>();
  const silent = new Set<string>();
  const responders = new Map<string, (call: CdpCall) => object | undefined>();
  const closeHooks: (() => void)[] = [];
  const sockets = new Set<WebSocket>();
  /** Sockets that asked for browser-level auto-attach. */
  const autoAttach = new Set<WebSocket>();
  /** Sockets that enabled Fetch at browser level. */
  const fetching = new Set<WebSocket>();
  let requestSeq = 0;
  let versionHits = 0;
  let connections = 0;
  let lastExtensions: string | undefined;
  let sessionSeq = 0;
  let worldSeq = 0;

  const state = {
    token: randomBytes(32).toString("base64url"),
    ready: true,
  };

  const send = (ws: WebSocket, msg: object) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  };
  const broadcast = (method: string, params: object) => {
    for (const ws of sockets) send(ws, { method, params });
  };
  const info = (t: FakeTarget) => ({
    targetId: t.targetId,
    type: t.type,
    url: t.url,
    title: t.title,
    attached: t.sessionId !== undefined,
    ...(t.openerId ? { openerId: t.openerId } : {}),
    browserContextId: "default",
  });
  const attachTo = (ws: WebSocket, t: FakeTarget) => {
    t.sessionId ??= `s${++sessionSeq}`;
    send(ws, {
      method: "Target.attachedToTarget",
      params: {
        sessionId: t.sessionId,
        targetInfo: info(t),
        waitingForDebugger: t.waitingForDebugger ?? true,
      },
    });
  };
  const addTarget = (p: Partial<FakeTarget>): FakeTarget => {
    const t: FakeTarget = {
      targetId: p.targetId ?? randomUUID().replaceAll("-", "").toUpperCase(),
      type: p.type ?? "page",
      url: p.url ?? "about:blank",
      title: p.title ?? "",
      openerId: p.openerId,
      visible: p.visible ?? false,
      waitingForDebugger: p.waitingForDebugger,
    };
    targets.set(t.targetId, t);
    broadcast("Target.targetCreated", { targetInfo: info(t) });
    for (const ws of autoAttach) attachTo(ws, t);
    return t;
  };
  const setVisible = (targetId: string) => {
    for (const t of targets.values()) if (t.type === "page") t.visible = t.targetId === targetId;
  };
  const closeTarget = (targetId: string) => {
    const t = targets.get(targetId);
    if (!t) return;
    targets.delete(targetId);
    if (t.sessionId) broadcast("Target.detachedFromTarget", { sessionId: t.sessionId, targetId });
    broadcast("Target.targetDestroyed", { targetId });
  };
  const bySession = (sessionId?: string) =>
    [...targets.values()].find((t) => t.sessionId === sessionId);

  addTarget({ url: "about:blank", visible: true });

  const answer = (ws: WebSocket, call: CdpCall): object => {
    const p = call.params;
    switch (call.method) {
      case "Target.setAutoAttach":
        if (!call.sessionId && p.autoAttach) {
          autoAttach.add(ws);
          // Browser-level auto-attach also attaches every existing target (F1), after the reply.
          setImmediate(() => {
            for (const t of targets.values()) attachTo(ws, t);
          });
        }
        return {};
      case "Fetch.enable":
        if (!call.sessionId) fetching.add(ws);
        return {};
      case "Fetch.disable":
        if (!call.sessionId) fetching.delete(ws);
        return {};
      case "Target.setDiscoverTargets":
        setImmediate(() => {
          for (const t of targets.values())
            send(ws, { method: "Target.targetCreated", params: { targetInfo: info(t) } });
        });
        return {};
      case "Target.getTargets":
        return { targetInfos: [...targets.values()].map(info) };
      case "Target.createTarget": {
        const t = addTarget({ url: String(p.url ?? "about:blank") });
        setVisible(t.targetId);
        return { targetId: t.targetId };
      }
      case "Target.activateTarget":
        setVisible(String(p.targetId));
        return {};
      case "Target.closeTarget":
        setImmediate(() => closeTarget(String(p.targetId)));
        return { success: true };
      case "Browser.getVersion":
        return {
          protocolVersion: "1.3",
          product: `Chrome/${VERSION}`,
          revision: "@0",
          userAgent: `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36`,
          jsVersion: "15.8",
        };
      case "Browser.close":
        setImmediate(() => {
          for (const fn of closeHooks) fn();
          for (const s of sockets) s.close();
        });
        return {};
      case "Page.createIsolatedWorld":
        return { executionContextId: ++worldSeq };
      case "Page.navigate":
        return { frameId: bySession(call.sessionId)?.targetId ?? "F" };
      case "Runtime.evaluate": {
        const t = bySession(call.sessionId);
        const expr = String(p.expression ?? "");
        if (expr.includes("visibilityState"))
          return { result: { type: "string", value: t?.visible ? "visible" : "hidden" } };
        return { result: { type: "undefined" } };
      }
      default:
        // Emulation.*, Network.setUserAgentOverride, Fetch.*, Input.*, Runtime.runIfWaitingForDebugger, the rest.
        return {};
    }
  };

  const server = http.createServer((req, res) => {
    if (req.url === "/json/version") versionHits++;
    if (req.headers.authorization !== `Bearer ${state.token}`) {
      res.writeHead(401).end();
      return;
    }
    if (req.url === "/json/version") {
      if (!state.ready) {
        res.writeHead(502).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          Browser: `Chrome/${VERSION}`,
          "Protocol-Version": "1.3",
          "User-Agent": "Mozilla/5.0",
          webSocketDebuggerUrl: `ws://127.0.0.1:9222/devtools/browser/${browserId}`,
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  server.on("upgrade", (req, socket, head) => {
    if (
      req.headers.authorization !== `Bearer ${state.token}` ||
      req.url !== `/devtools/browser/${browserId}`
    ) {
      socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      connections++;
      lastExtensions = req.headers["sec-websocket-extensions"];
      sockets.add(ws);
      ws.on("close", () => {
        sockets.delete(ws);
        autoAttach.delete(ws);
        fetching.delete(ws);
      });
      ws.on("message", (data) => {
        const msg = JSON.parse(String(data)) as {
          id: number;
          method: string;
          params?: Record<string, unknown>;
          sessionId?: string;
        };
        const call: CdpCall = {
          method: msg.method,
          params: msg.params ?? {},
          ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
        };
        calls.push(call);
        if (silent.has(msg.method)) return;
        const reply = msg.sessionId ? { id: msg.id, sessionId: msg.sessionId } : { id: msg.id };
        if (failing.delete(msg.method)) {
          send(ws, { ...reply, error: { code: -32000, message: `${msg.method} failed` } });
          return;
        }
        const custom = responders.get(msg.method);
        if (custom) {
          const result = custom(call);
          if (result !== undefined) send(ws, { ...reply, result });
          return;
        }
        send(ws, { ...reply, result: answer(ws, call) });
      });
    });
  });

  // With TLS, the port is a TLS front whose sockets the HTTP server serves.
  const front = o.tls
    ? tls.createServer({ key: o.tls.key, cert: o.tls.cert }, (s) => server.emit("connection", s))
    : server;
  front.on("tlsClientError", () => {});
  await new Promise<void>((resolve) => front.listen(0, "127.0.0.1", resolve));
  const port = (front.address() as AddressInfo).port;

  return {
    port,
    get token() {
      return state.token;
    },
    set token(v: string) {
      state.token = v;
    },
    browserId,
    get ready() {
      return state.ready;
    },
    set ready(v: boolean) {
      state.ready = v;
    },
    get versionHits() {
      return versionHits;
    },
    get connections() {
      return connections;
    },
    get openSockets() {
      return sockets.size;
    },
    get lastExtensions() {
      return lastExtensions;
    },
    calls,
    targets,
    attachTarget: (t = {}) => addTarget(t),
    openPopup: (openerId, url = "about:blank") => {
      const t = addTarget({ url, openerId });
      setVisible(t.targetId);
      return t;
    },
    closeTarget,
    setVisible,
    failNext: (m) => void failing.add(m),
    neverAnswer: (m) => void silent.add(m),
    respond: (m, fn) => void responders.set(m, fn),
    emit: (method, params, sessionId) => {
      for (const ws of sockets)
        send(ws, sessionId ? { method, params, sessionId } : { method, params });
    },
    pauseRequest: (request, resourceType = "Document") => {
      const requestId = `interception-job-${++requestSeq}.0`;
      for (const ws of fetching)
        send(ws, {
          method: "Fetch.requestPaused",
          params: {
            requestId,
            request: {
              method: "GET",
              initialPriority: "VeryHigh",
              referrerPolicy: "strict-origin-when-cross-origin",
              ...request,
            },
            frameId: "F",
            resourceType,
          },
        });
      return requestId;
    },
    pauseRaw: (params) => {
      for (const ws of fetching) send(ws, { method: "Fetch.requestPaused", params });
    },
    onBrowserClose: (fn) => void closeHooks.push(fn),
    dropConnections: () => {
      for (const s of sockets) s.terminate();
    },
    close: async () => {
      for (const s of sockets) s.terminate();
      wss.close();
      server.closeAllConnections();
      if (front !== server) await new Promise<void>((resolve) => front.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
