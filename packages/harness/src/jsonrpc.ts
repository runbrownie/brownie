import type { DriverLog } from "./process-support.ts";
import type { Transport } from "./transport/types.ts";
import { ProcessNotRunningError } from "./types.ts";

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null;
const silent: DriverLog = { debug() {}, warn() {}, error() {} };

/** A JSON-RPC error answer: the peer's code, message and data. */
export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "RpcError";
  }
}

/** No answer within the request's timeout. */
export class RpcTimeoutError extends Error {
  constructor(method: string, ms: number) {
    super(`${method} timed out after ${ms} ms`);
    this.name = "RpcTimeoutError";
  }
}

type RequestId = string | number;
type Pending = { resolve: (r: unknown) => void; reject: (e: Error) => void };

/**
 * JSON-RPC over a Transport: one JSON object per line. `codex app-server` speaks it without a `"jsonrpc"` member (F1);
 * ACP agents need `"jsonrpc": "2.0"` on every object (`opts.jsonrpc`).
 * It reads stdout from construction until the transport ends (`done`), and numbers each non-empty line (`line`), so
 * the process can stamp its events. Callbacks run synchronously, in line order.
 */
export class RpcClient {
  private nextId = 0;
  private readonly pending = new Map<RequestId, Pending>();
  private notificationCb: ((method: string, params: unknown, line: number) => void) | undefined;
  private serverRequestCb:
    | ((method: string, params: unknown, line: number) => Promise<unknown>)
    | undefined;
  private closed = false;
  /** Non-empty stdout lines read so far. */
  line = 0;
  /** Resolves once stdout has ended and every line was handled. */
  readonly done: Promise<void>;

  constructor(
    private readonly transport: Transport,
    private readonly log: DriverLog = silent,
    private readonly ctx: object = {},
    private readonly opts: { jsonrpc?: boolean; label?: string } = {},
  ) {
    this.done = this.pump();
  }

  /** Resolves with the result; rejects with RpcError, RpcTimeoutError, or the write's error (ProcessNotRunningError). */
  request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    return this.call(method, params, timeoutMs).result;
  }

  /** A request whose write is awaitable on its own: `written` settles once the line is written (or failed to be). */
  call(
    method: string,
    params: unknown,
    timeoutMs: number,
  ): { written: Promise<void>; result: Promise<unknown> } {
    if (this.closed) {
      const gone = Promise.reject(new ProcessNotRunningError());
      gone.catch(() => {});
      return { written: gone, result: Promise.reject(new ProcessNotRunningError()) };
    }
    const id = ++this.nextId;
    let written!: Promise<void>;
    const result = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(
        () => done(() => reject(new RpcTimeoutError(method, timeoutMs))),
        timeoutMs,
      );
      const done = (settle: () => void) => {
        clearTimeout(timer);
        this.pending.delete(id);
        settle();
      };
      this.pending.set(id, {
        resolve: (r) => done(() => resolve(r)),
        reject: (e) => done(() => reject(e)),
      });
      written = this.write({ id, method, params });
      written.catch((err: Error) => this.pending.get(id)?.reject(err));
    });
    return { written, result };
  }

  notify(method: string, params: unknown): Promise<void> {
    return this.write({ method, params });
  }

  onNotification(cb: (method: string, params: unknown, line: number) => void): void {
    this.notificationCb = cb;
  }

  /** `cb` answers a server request: its value is the result, an RpcError its error answer. */
  onServerRequest(cb: (method: string, params: unknown, line: number) => Promise<unknown>): void {
    this.serverRequestCb = cb;
  }

  /** The process is gone: every open request rejects with ProcessNotRunningError, and so does every later one. */
  close(): void {
    this.closed = true;
    for (const p of [...this.pending.values()]) p.reject(new ProcessNotRunningError());
  }

  private write(obj: unknown): Promise<void> {
    if (this.closed) return Promise.reject(new ProcessNotRunningError());
    const out = this.opts.jsonrpc ? { jsonrpc: "2.0", ...(obj as object) } : obj;
    return this.transport.write(JSON.stringify(out));
  }

  private async pump(): Promise<void> {
    for await (const raw of this.transport.stdout) {
      if (!raw.trim()) continue;
      const line = ++this.line;
      let msg: unknown;
      try {
        msg = JSON.parse(raw);
      } catch {
        this.log.warn({ ...this.ctx, line: raw.slice(0, 500) }, "non-JSON stdout line");
        continue;
      }
      try {
        this.dispatch(msg, line, raw);
      } catch (err) {
        // A handler bug must not stop the pump: `exited` has to be sent.
        this.log.warn(
          { ...this.ctx, err, line: raw.slice(0, 500) },
          "could not handle stdout line",
        );
      }
    }
  }

  private dispatch(msg: unknown, line: number, raw: string) {
    if (!isObject(msg)) {
      this.log.warn({ ...this.ctx, line: raw.slice(0, 500) }, "stdout line is not an object");
      return;
    }
    const method = typeof msg.method === "string" ? msg.method : undefined;
    const id = msg.id as RequestId | undefined;
    if (method === undefined) {
      const pending = id !== undefined ? this.pending.get(id) : undefined;
      if (!pending) {
        this.log.warn({ ...this.ctx, line: raw.slice(0, 500) }, "answer to no open request");
        return;
      }
      if (isObject(msg.error)) {
        const e = msg.error;
        pending.reject(
          new RpcError(
            typeof e.code === "number" ? e.code : 0,
            typeof e.message === "string" ? e.message : "",
            e.data,
          ),
        );
      } else pending.resolve(msg.result);
      return;
    }
    // Deltas are many a turn: kept out of the debug log, as Claude's partial messages are.
    if (!/delta$/i.test(method))
      this.log.debug({ ...this.ctx, line: raw }, `${this.opts.label ?? "codex"} stdout`);
    if (id === undefined) {
      this.notificationCb?.(method, msg.params, line);
      return;
    }
    this.answer(id, method, msg.params, line);
  }

  private answer(id: RequestId, method: string, params: unknown, line: number) {
    const handled = this.serverRequestCb
      ? this.serverRequestCb(method, params, line)
      : Promise.reject(new RpcError(-32601, "not supported by this host"));
    handled
      .then(
        (result) => this.write({ id, result }),
        (err: unknown) => {
          const e =
            err instanceof RpcError
              ? { code: err.code, message: err.message }
              : { code: -32603, message: "internal error" };
          return this.write({ id, error: e });
        },
      )
      .catch((err: unknown) =>
        this.log.warn({ ...this.ctx, err, method }, "could not answer a server request"),
      );
  }
}
