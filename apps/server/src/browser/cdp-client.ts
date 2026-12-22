import http from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket } from "ws";
import type { BrowserEndpoint } from "./manager.ts";

/** The forwarder accepts the TCP connection but never upgrades: the connect fails after this. */
export const HANDSHAKE_TIMEOUT_MS = 5000;

/**
 * Never sent by Brownie (spec §5.1): they make the page observable to detection scripts. `send` throws on these,
 * and on any other `Console.*` or `Debugger.*` method.
 */
export const FORBIDDEN_METHODS: readonly string[] = [
  "Runtime.enable",
  "Console.enable",
  "Log.enable",
  "Debugger.enable",
];

const forbidden = (method: string) =>
  FORBIDDEN_METHODS.includes(method) ||
  method.startsWith("Console.") ||
  method.startsWith("Debugger.");

/** The largest `/json/version` body read: Chromium's is well under 1 KiB. */
const VERSION_BODY_MAX = 64 * 1024;

/**
 * A new stream to the forwarder through the runner's Connection (spec §11), before `signal` aborts: a stream that
 * comes late is ended at once. A bound is `AbortSignal.timeout`, on the real clock: never a timer a test fakes.
 */
export async function openStream(
  e: Pick<BrowserEndpoint, "connect">,
  signal: AbortSignal,
): Promise<Duplex> {
  const opening = e.connect();
  let onAbort = () => {};
  const late = new Promise<never>((_, reject) => {
    onAbort = () => {
      void opening.then(
        (s) => s.destroy(),
        () => {},
      );
      reject(new Error("the forwarder didn't accept the connection in time"));
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([opening, late]);
  } finally {
    signal.removeEventListener("abort", onAbort);
    late.catch(() => {});
  }
}

/**
 * One `/json/version` through the forwarder with the token, over a stream of the runner's Connection: its JSON body.
 * Throws on a non-ok answer, a timeout or a body that isn't JSON.
 */
export async function fetchJsonVersion(
  e: Pick<BrowserEndpoint, "host" | "port" | "token" | "connect">,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const signal = AbortSignal.timeout(timeoutMs);
  const socket = await openStream(e, signal);
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (err: Error | undefined, body?: Record<string, unknown>) => {
      if (done) return;
      done = true;
      socket.destroy();
      if (err) reject(err);
      else resolve(body as Record<string, unknown>);
    };
    const req = http.request(
      {
        host: e.host,
        port: e.port,
        path: "/json/version",
        headers: { authorization: `Bearer ${e.token}`, connection: "close" },
        createConnection: () => socket as never,
        signal,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          finish(new Error(`/json/version answered ${res.statusCode}`));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > VERSION_BODY_MAX) finish(new Error("/json/version answered too much"));
          else chunks.push(c);
        });
        res.on("end", () => {
          try {
            finish(undefined, JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch {
            finish(new Error("/json/version isn't JSON"));
          }
        });
        res.on("error", (err) => finish(err));
        res.on("aborted", () => finish(new Error("/json/version was cut short")));
      },
    );
    req.on("error", (err) => finish(err));
    req.end();
  });
}

export class CdpError extends Error {
  constructor(
    readonly method: string,
    readonly code: number | undefined,
    message: string,
  ) {
    super(`${method}: ${message}`);
    this.name = "CdpError";
  }
}

type Pending = { method: string; resolve: (v: unknown) => void; reject: (e: Error) => void };
// biome-ignore lint/suspicious/noExplicitAny: CDP event params differ per event
type Listener = (params: any, sessionId?: string) => void;

/**
 * One WebSocket to the browser through the forwarder, with flat sessions (`sessionId` on the message). Requests are
 * keyed by ids local to this connection, sent as text frames, never compressed. Sends don't wait on each other, so
 * callers can pipeline.
 */
export class CdpClient {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly closeListeners = new Set<() => void>();
  private closed = false;

  private constructor(private readonly ws: WebSocket) {
    ws.on("message", (data, isBinary) => {
      if (isBinary) return;
      this.receive(String(data));
    });
    ws.on("error", () => {}); // a close always follows
    ws.on("close", () => this.ended());
  }

  /**
   * Opens the browser-level WebSocket with the forwarder token, over a stream of the runner's Connection (spec §11).
   * Rejects (never pends) on refusal or a stuck connect or handshake.
   */
  static async connect(e: BrowserEndpoint): Promise<CdpClient> {
    const socket = await openStream(e, AbortSignal.timeout(HANDSHAKE_TIMEOUT_MS)).catch(
      (err: Error) => {
        throw new Error(`CDP connect failed: ${err.message}`);
      },
    );
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://${e.host}:${e.port}${e.wsPath}`, {
        headers: { authorization: `Bearer ${e.token}` },
        perMessageDeflate: false,
        handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
        createConnection: () => socket as never,
      });
      const fail = (err?: Error) => {
        ws.off("open", opened);
        ws.terminate();
        // The reason only: the URL and headers carry nothing secret, but stay out of it anyway.
        reject(new Error(`CDP connect failed: ${err?.message ?? "closed"}`));
      };
      const failed = (err: Error) => fail(err);
      const closedEarly = () => fail();
      const opened = () => {
        ws.off("error", failed);
        ws.off("close", closedEarly);
        resolve(new CdpClient(ws));
      };
      ws.once("error", failed);
      ws.once("close", closedEarly);
      ws.once("open", opened);
    });
  }

  /** Sends one command; resolves with its result, rejects on a CDP error or when the connection closes first. */
  send<T = unknown>(method: string, params?: object, sessionId?: string): Promise<T> {
    if (forbidden(method)) throw new Error(`${method} is never sent by Brownie`);
    if (this.closed || this.ws.readyState !== WebSocket.OPEN)
      return Promise.reject(new CdpError(method, undefined, "connection closed"));
    const id = this.nextId++;
    const msg: { id: number; method: string; params?: object; sessionId?: string } = { id, method };
    if (params) msg.params = params;
    if (sessionId) msg.sessionId = sessionId;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { method, resolve: resolve as (v: unknown) => void, reject });
      this.ws.send(JSON.stringify(msg), { binary: false }, (err) => {
        if (!err) return;
        this.pending.delete(id);
        reject(new CdpError(method, undefined, "connection closed"));
      });
    });
  }

  /** Subscribes to an event (`Target.attachedToTarget`, say); the second argument is the session it came on. */
  on(event: string, fn: Listener): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(fn);
    return () => {
      set.delete(fn);
    };
  }

  /** Runs once when the connection ends, for any reason (`close()` included). */
  onClose(fn: () => void): () => void {
    if (this.closed) {
      queueMicrotask(fn);
      return () => {};
    }
    this.closeListeners.add(fn);
    return () => this.closeListeners.delete(fn);
  }

  /** Ends the connection now; pending sends reject. */
  close(): void {
    this.ws.terminate();
    this.ended();
  }

  private receive(text: string) {
    let msg: {
      id?: number;
      method?: string;
      params?: unknown;
      sessionId?: string;
      result?: unknown;
      error?: { code?: number; message?: string };
    };
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof msg.id === "number") {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error)
        p.reject(new CdpError(p.method, msg.error.code, msg.error.message ?? "CDP error"));
      else p.resolve(msg.result ?? {});
      return;
    }
    if (typeof msg.method !== "string") return;
    const set = this.listeners.get(msg.method);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(msg.params ?? {}, msg.sessionId);
      } catch {
        // One listener's bug never stops the others or the connection.
      }
    }
  }

  private ended() {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values())
      p.reject(new CdpError(p.method, undefined, "connection closed"));
    this.pending.clear();
    const fns = [...this.closeListeners];
    this.closeListeners.clear();
    for (const fn of fns) {
      try {
        fn();
      } catch {
        // As for events.
      }
    }
  }
}
