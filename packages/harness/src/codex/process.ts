import { randomUUID } from "node:crypto";
import { boundVersion, type Command, type HarnessEvent } from "@brownie/shared";
import { AsyncQueue } from "../async-queue.ts";
import { renderEnvelopes } from "../envelope.ts";
import type { LiveEvent } from "../live.ts";
import {
  BROWNIE_MCP_SERVER,
  type DriverLog,
  exitWithin,
  MCP_NOT_READY_MSG,
  MCP_READY_TIMEOUT_MS,
  StderrTail,
  silent,
} from "../process-support.ts";
import type { Transport } from "../transport/types.ts";
import {
  type AgentRuntimeSpec,
  type BrownieMessage,
  type ExitInfo,
  type HarnessProcess,
  type HarnessStartOptions,
  ProcessNotRunningError,
} from "../types.ts";
import { type CodexMapper, createCodexMapper } from "./mapper.ts";
import type { ServerNotification } from "./protocol/ServerNotification.ts";
import { RpcClient, RpcError, RpcTimeoutError } from "./rpc.ts";

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null;

/** How long a request to the app-server may take (thread/start pre-connects the Responses API). */
export const REQUEST_TIMEOUT_MS = 60_000;

/** Spec §12.6: the answer to every `request_user_input`. */
export const USER_INPUT_ANSWER =
  "No one can answer here. Use send_message to ask your manager, or decide yourself.";
const QUESTION_NOTICE =
  "Codex asked a question. It was answered automatically: no one can answer here.";
const APPROVAL_NOTICE = "Codex asked for approval and it was declined.";
const UNSHOWN = (type: string) => `Codex sent an event this view doesn't show · ${type}`;

/** Brownie's own command (the composer's `/compact`): Codex has no slash commands. */
export const CODEX_COMMANDS: Command[] = [
  {
    name: "compact",
    description: "Compact the conversation to free up context.",
    argumentHint: "",
  },
];

/** The version in an `initialize` userAgent (`<client>/0.172.0 (Linux …) …`). */
function versionOf(userAgent: unknown): string | undefined {
  if (typeof userAgent !== "string") return undefined;
  return boundVersion(/\/(\d+\.\d+\.\d+[\w.+-]*)/.exec(userAgent)?.[1]);
}

/** Spec §12.1: the rejection a turn kind that can't take input (compaction, review) gives `turn/steer`. The wire
 *  shape of the error is unverified, so the variant name is looked for anywhere in its data or message. */
function isNotSteerable(err: RpcError): boolean {
  let data = "";
  try {
    data = JSON.stringify(err.data) ?? "";
  } catch {}
  return (
    /activeTurnNotSteerable/.test(data) || /activeTurnNotSteerable|not steerable/i.test(err.message)
  );
}

/** One user input on its way into a turn. `settle` resolves its `send` once it is written or held. */
interface Input {
  text: string;
  clientId: string;
  resolve: () => void;
  reject: (e: Error) => void;
}

/**
 * One `codex app-server` (spec §13.3): the handshake, then a thread started or resumed, then turns. A send with no
 * active turn starts one; with one, it steers it. A turn that refuses steering (a compaction) holds the input until it
 * ends. Notifications go through the Codex mapper; server requests are answered here (§12.6).
 */
export class CodexProcess implements HarnessProcess {
  readonly events: AsyncQueue<HarnessEvent> = new AsyncQueue();
  readonly live: AsyncQueue<LiveEvent> = new AsyncQueue();
  harnessVersion: string | undefined;
  private readonly lines = new WeakMap<object, number>();
  private readonly mapper: CodexMapper;
  private readonly rpc: RpcClient;
  private readonly stderr = new StderrTail();
  private readonly ready: Promise<void>;
  private readonly exitPromise: Promise<ExitInfo>;
  private threadId: string | undefined;
  private model: string | undefined;
  private cwd: string;
  private sessionStarted = false;
  /** The own thread's running turn, as the driver knows it (a turn/start answer or a turn/started). */
  private turnId: string | undefined;
  private readonly endedTurns = new Set<string>();
  /** Inputs not yet taken by a request, in order. The head stays here while it is held. */
  private readonly queue: Input[] = [];
  /** The turn that refused the head input: nothing more is sent until it ends. */
  private heldBy: string | undefined;
  private working = false;
  /** #425: the first input's wait for the Brownie MCP server; every input goes after it. */
  private mcpReady: Promise<void> | undefined;
  /** Inputs written and waiting for their `userMessage` item, by client id. */
  private readonly unconfirmed = new Map<string, Input>();
  private stopRequested = false;
  private stopping: Promise<ExitInfo> | undefined;
  private exited: ExitInfo | undefined;

  constructor(
    private readonly spec: AgentRuntimeSpec,
    opts: Omit<HarnessStartOptions, "transport">,
    private readonly transport: Transport,
    private readonly log: DriverLog = silent,
  ) {
    const ctx = { agent: spec.ref };
    this.cwd = spec.cwd;
    this.mapper = createCodexMapper({
      onUnmapped: (kind) => log.warn({ ...ctx, kind }, "unmapped codex notification"),
    });
    this.rpc = new RpcClient(transport, log, ctx);
    this.rpc.onNotification((method, params, line) => this.onNotification(method, params, line));
    this.rpc.onServerRequest((method, params, line) => this.onServerRequest(method, params, line));
    const pumpStderr = async () => {
      for await (const line of transport.stderr) {
        log.warn({ ...ctx, line }, "codex stderr");
        this.stderr.push(line);
      }
    };
    this.exitPromise = Promise.all([this.rpc.done, pumpStderr(), transport.exit]).then(
      ([, , x]) => {
        const exitLine = this.rpc.line + 1;
        if (x.spawnError) {
          const message =
            x.spawnError.code === "ENOENT" || x.spawnError.code === "EACCES"
              ? "Codex not found: set BROWNIE_CODEX_BIN or put codex on PATH"
              : `Could not start Codex: ${x.spawnError.message}`;
          this.push({ type: "error", source: "spawn", message }, exitLine);
        }
        const info: ExitInfo = { code: x.code, signal: x.signal };
        this.exited = info;
        this.rpc.close();
        for (const input of this.queue.splice(0)) input.reject(new ProcessNotRunningError());
        this.push(
          {
            type: "exited",
            code: info.code,
            signal: info.signal,
            stderrTail: this.stderr.toString(),
            expected: this.stopRequested,
          },
          exitLine,
        );
        this.events.end();
        this.live.end();
        return info;
      },
    );
    // The driver refuses a Claude snapshot before spawning.
    const fork = opts.fork && "threadId" in opts.fork ? opts.fork : undefined;
    this.ready = this.handshake(fork ? { fork } : { resumeSessionId: opts.resumeSessionId });
    this.ready.catch(() => {});
  }

  get pid() {
    return this.transport.pid;
  }

  /** The stdout line an event delivered by this process came from (U3 §11.2). */
  lineOf(event: object): number | undefined {
    return this.lines.get(event);
  }

  commands(): Promise<Command[] | undefined> {
    return Promise.resolve(CODEX_COMMANDS);
  }

  send(messages: BrownieMessage[]): Promise<void> {
    return this.enqueue(renderEnvelopes(messages));
  }

  /** I1 §5.1 / spec §12.2: the text as typed, through the same turn/start or turn/steer. */
  raw(text: string): Promise<void> {
    return this.enqueue(text);
  }

  async control(
    cmd: "compact" | "clear" | "interrupt" | "stop_task",
    _arg?: string,
  ): Promise<void> {
    if (cmd === "stop_task") throw new Error("stop_task is not supported by Codex");
    if (cmd === "clear") throw new Error("Codex has no clear: start a new session instead");
    await this.whenReady();
    const threadId = this.threadId as string;
    if (cmd === "interrupt") {
      const turnId = this.turnId;
      // Before the turn id is known this is a no-op: the runtime interrupts only after turn_started.
      if (!turnId) return; // nothing is running
      await this.rpc.request("turn/interrupt", { threadId, turnId }, REQUEST_TIMEOUT_MS);
      return;
    }
    // Not held by the first input's MCP wait (#425): a compaction needs no tools, and the runtime only compacts when
    // nothing is in flight.
    // Codex's compaction takes no instructions: a focus argument has nowhere to go.
    this.mapper.markCompactPending();
    try {
      await this.rpc.request("thread/compact/start", { threadId }, REQUEST_TIMEOUT_MS);
    } catch (e) {
      // Nothing started: the next compaction is Codex's own, not this one.
      this.mapper.clearCompactPending();
      throw e;
    }
  }

  /** Close stdin, wait graceMs, SIGTERM, wait termWaitMs (as the Claude process does). Idempotent. */
  stop(opts: { graceMs?: number; termWaitMs?: number } = {}): Promise<ExitInfo> {
    this.stopping ??= this.doStop(opts);
    return this.stopping;
  }

  private async doStop({
    graceMs = 3000,
    termWaitMs = 10_000,
  }: {
    graceMs?: number;
    termWaitMs?: number;
  }): Promise<ExitInfo> {
    if (this.exited) return this.exited;
    this.stopRequested = true;
    this.transport.endInput();
    const winner = await exitWithin(this.exitPromise, graceMs);
    if (winner) return winner;
    await this.transport.terminate();
    const after = await exitWithin(this.exitPromise, termWaitMs);
    if (after) return after;
    this.log.error({ pid: this.transport.pid }, "codex did not exit after SIGTERM");
    return { code: null, signal: null, timedOut: true };
  }

  forceKill(): Promise<void> {
    return this.transport.forceKill();
  }

  private push(e: HarnessEvent, line: number) {
    this.lines.set(e, line);
    this.events.push(e);
  }

  private notice(nativeType: string, text: string, line: number, payload?: unknown) {
    this.push(
      {
        type: "notice",
        harness: "codex",
        nativeType,
        text,
        level: "info",
        ...(payload !== undefined ? { payload } : {}),
      },
      line,
    );
  }

  private async whenReady(): Promise<void> {
    if (this.exited) throw new ProcessNotRunningError();
    try {
      await this.ready;
    } catch {
      throw new ProcessNotRunningError();
    }
  }

  // ---- handshake ------------------------------------------------------------------------------------------------

  /** `fork` (spec §7.5) cuts the source thread after `lastTurnId` into a new thread, which becomes the session. */
  private async handshake(start: {
    resumeSessionId?: string | undefined;
    fork?: { threadId: string; lastTurnId: string };
  }): Promise<void> {
    const { resumeSessionId, fork } = start;
    const failed = (source: "spawn" | "resume", err: unknown): never => {
      // A write or exit failure is the exit's to report (a missing binary); only the server's answers are reported here.
      if (err instanceof RpcError)
        this.push(
          {
            type: "error",
            source,
            message: source === "spawn" ? `Could not start Codex: ${err.message}` : err.message,
            code: String(err.code),
          },
          this.rpc.line,
        );
      else if (err instanceof RpcTimeoutError)
        this.push(
          { type: "error", source, message: `Could not start Codex: ${err.message}` },
          this.rpc.line,
        );
      throw err;
    };
    let init: unknown;
    try {
      init = await this.rpc.request(
        "initialize",
        {
          clientInfo: { name: "brownie", title: "Brownie", version: "1" },
          capabilities: { experimentalApi: false },
        },
        REQUEST_TIMEOUT_MS,
      );
      this.harnessVersion = versionOf(isObject(init) ? init.userAgent : undefined);
      await this.rpc.notify("initialized", {});
    } catch (err) {
      failed("spawn", err);
    }
    const settings = {
      cwd: this.spec.cwd,
      approvalPolicy: "never",
      sandbox: "danger-full-access",
      ...(this.spec.model ? { model: this.spec.model } : {}),
    };
    let thread: unknown;
    try {
      thread = fork
        ? await this.rpc.request(
            "thread/fork",
            { threadId: fork.threadId, lastTurnId: fork.lastTurnId, ...settings },
            REQUEST_TIMEOUT_MS,
          )
        : resumeSessionId
          ? await this.rpc.request(
              "thread/resume",
              { threadId: resumeSessionId, ...settings },
              REQUEST_TIMEOUT_MS,
            )
          : await this.rpc.request("thread/start", settings, REQUEST_TIMEOUT_MS);
    } catch (err) {
      // A fork's failure is a start failure: there is no session of the agent's own to call unrecoverable.
      failed(resumeSessionId && !fork ? "resume" : "spawn", err);
    }
    const r = isObject(thread) ? thread : {};
    const t = isObject(r.thread) ? r.thread : {};
    const id = typeof t.id === "string" ? t.id : resumeSessionId;
    if (!id) {
      this.push(
        { type: "error", source: "spawn", message: "Could not start Codex: no thread id" },
        this.rpc.line,
      );
      throw new Error("no thread id");
    }
    this.threadId = id;
    this.model = typeof r.model === "string" ? r.model : this.spec.model;
    if (typeof r.cwd === "string") this.cwd = r.cwd;
    this.mapper.setThread(id, this.model);
    // F5: a new thread is on disk only after its first turn starts, so its session starts there; a resumed or forked
    // one exists.
    if (resumeSessionId || fork) this.startSession(this.rpc.line);
  }

  private startSession(line: number) {
    if (this.sessionStarted || !this.threadId) return;
    this.sessionStarted = true;
    // The server reads "connected"/"pending" for the Brownie server, so Codex's startup statuses are translated.
    // None seen yet (a resume answers before any arrive): omit the field rather than claim a state.
    const mcp = this.mapper.mcpServers().map((m) => ({
      name: m.name,
      status: m.status === "ready" ? "connected" : m.status === "starting" ? "pending" : "failed",
    }));
    this.push(
      {
        type: "session_started",
        sessionId: this.threadId,
        model: this.model ?? "",
        cwd: this.cwd,
        harness: "codex",
        harnessVersion: this.harnessVersion ?? "",
        ...(mcp.length ? { mcpServers: mcp } : {}),
      },
      line,
    );
  }

  // ---- input ----------------------------------------------------------------------------------------------------

  private enqueue(text: string): Promise<void> {
    if (this.exited) return Promise.reject(new ProcessNotRunningError());
    return new Promise((resolve, reject) => {
      let settled = false;
      const once =
        <A extends unknown[]>(f: (...a: A) => void) =>
        (...a: A) => {
          if (settled) return;
          settled = true;
          f(...a);
        };
      const input: Input = {
        text,
        clientId: randomUUID(),
        resolve: once(resolve),
        reject: once(reject),
      };
      this.queue.push(input);
      // Behind a held input, it is held too.
      if (this.heldBy) input.resolve();
      this.work();
    });
  }

  private work() {
    if (this.working || this.heldBy || this.exited || this.queue.length === 0) return;
    this.working = true;
    void this.drain().finally(() => {
      this.working = false;
      this.work();
    });
  }

  private async drain(): Promise<void> {
    try {
      await this.whenReady();
    } catch (err) {
      for (const input of this.queue.splice(0)) input.reject(err as Error);
      return;
    }
    await this.brownieMcpReady();
    while (this.queue.length > 0 && !this.heldBy && !this.exited) {
      const input = this.queue[0] as Input;
      try {
        if ((await this.deliver(input)) === "held") return;
      } catch (err) {
        this.unconfirmed.delete(input.clientId);
        this.log.warn({ agent: this.spec.ref, err }, "codex refused an input");
        input.reject(err instanceof Error ? err : new Error(String(err)));
      }
      this.queue.shift();
    }
  }

  /**
   * #425: a turn doesn't wait for the thread's MCP servers, so a first turn can run without Brownie's tools. Asked once,
   * before the first input: with the thread and the server's name, Codex answers once that connection is up or has
   * failed, and at once when there is no such server. An error answer goes on; no answer within MCP_READY_TIMEOUT_MS
   * goes on, logged. Never rejects.
   */
  private brownieMcpReady(): Promise<void> {
    this.mcpReady ??= this.rpc
      .request(
        "mcpServerStatus/list",
        { threadId: this.threadId, serverName: BROWNIE_MCP_SERVER, detail: "toolsAndAuthOnly" },
        MCP_READY_TIMEOUT_MS,
      )
      .then(
        () => {},
        (err) => {
          if (err instanceof RpcTimeoutError)
            this.log.warn(
              { agent: this.spec.ref, waitedMs: MCP_READY_TIMEOUT_MS },
              MCP_NOT_READY_MSG,
            );
          else this.log.debug({ agent: this.spec.ref, err }, "no Brownie MCP server status");
        },
      );
    return this.mcpReady;
  }

  /** Writes one input: a steer into the running turn, else a new turn. "held" when the running turn refused it. */
  private async deliver(input: Input): Promise<"sent" | "held"> {
    const threadId = this.threadId as string;
    const base = {
      threadId,
      input: [{ type: "text", text: input.text, text_elements: [] }],
      clientUserMessageId: input.clientId,
    };
    // Registered before the write: its userMessage may be read before the answer's continuation runs.
    this.unconfirmed.set(input.clientId, input);
    const turnId = this.turnId;
    if (turnId) {
      try {
        await this.rpc.request(
          "turn/steer",
          { ...base, expectedTurnId: turnId },
          REQUEST_TIMEOUT_MS,
        );
        input.resolve();
        return "sent";
      } catch (err) {
        if (!(err instanceof RpcError)) throw err;
        if (isNotSteerable(err) && this.turnId === turnId) {
          this.heldBy = turnId;
          input.resolve();
          return "held";
        }
        // The turn ended while we asked (or the server has another): a turn/start starts one, or joins it (F7).
      }
    }
    const r = await this.rpc.request(
      "turn/start",
      { ...base, ...(this.spec.effort ? { effort: this.spec.effort } : {}) },
      REQUEST_TIMEOUT_MS,
    );
    const id =
      isObject(r) && isObject(r.turn) && typeof r.turn.id === "string" ? r.turn.id : undefined;
    if (id && !this.endedTurns.has(id)) this.turnId = id;
    input.resolve();
    return "sent";
  }

  /** The `userMessage` item of an input: matched by the client id Codex echoes, else by its text. */
  private accept(item: Json, line: number) {
    let input: Input | undefined;
    if (typeof item.clientId === "string") input = this.unconfirmed.get(item.clientId);
    if (!input) {
      const text = Array.isArray(item.content)
        ? item.content
            .map((c) => (isObject(c) && typeof c.text === "string" ? c.text : ""))
            .join("")
        : undefined;
      input = [...this.unconfirmed.values()].find((i) => i.text === text);
    }
    if (!input) return;
    this.unconfirmed.delete(input.clientId);
    this.push({ type: "input_accepted" }, line);
  }

  private release() {
    this.heldBy = undefined;
    this.work();
  }

  // ---- notifications and server requests ------------------------------------------------------------------------

  private onNotification(method: string, params: unknown, line: number) {
    const p = isObject(params) ? params : {};
    const own = this.threadId !== undefined && p.threadId === this.threadId;
    const turn = isObject(p.turn) && typeof p.turn.id === "string" ? p.turn.id : undefined;
    if (own && method === "turn/started") {
      this.startSession(line);
      if (turn && !this.endedTurns.has(turn)) this.turnId = turn;
    }
    let mapped: ReturnType<CodexMapper["map"]> = { events: [], live: [] };
    try {
      mapped = this.mapper.map({ method, params } as ServerNotification, line);
    } catch (err) {
      this.log.warn({ agent: this.spec.ref, err, method }, "could not map codex notification");
    }
    if (
      own &&
      (method === "item/started" || method === "item/completed") &&
      isObject(p.item) &&
      p.item.type === "userMessage"
    )
      this.accept(p.item, line);
    for (const e of mapped.events) this.push(e, line);
    for (const l of mapped.live) this.live.push(l);
    if (own && method === "turn/completed" && turn) {
      this.endedTurns.add(turn);
      if (this.turnId === turn) this.turnId = undefined;
      if (this.heldBy === turn) this.release();
    }
    // A new turn means the held one is over, even if its end was never reported.
    if (own && method === "turn/started" && this.heldBy && turn !== this.heldBy) this.release();
  }

  private onServerRequest(method: string, params: unknown, line: number): Promise<unknown> {
    if (method === "item/tool/requestUserInput") {
      const questions = isObject(params) && Array.isArray(params.questions) ? params.questions : [];
      const answers = Object.fromEntries(
        questions
          .filter((q): q is Json => isObject(q) && typeof q.id === "string")
          .map((q) => [q.id as string, { answers: [USER_INPUT_ANSWER] }]),
      );
      this.notice(method, QUESTION_NOTICE, line, params);
      return Promise.resolve({ answers });
    }
    if (method.endsWith("/requestApproval")) {
      this.notice(method, APPROVAL_NOTICE, line, params);
      // A permissions request is declined by granting nothing; the others take a decision.
      return Promise.resolve(
        method === "item/permissions/requestApproval"
          ? { permissions: {}, scope: "turn" }
          : { decision: "decline" },
      );
    }
    this.notice(method, UNSHOWN(method), line, params);
    return Promise.reject(new RpcError(-32601, "not supported by this host"));
  }
}
