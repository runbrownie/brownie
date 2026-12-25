import {
  boundVersion,
  type Command,
  type HarnessEvent,
  type HarnessHookPayload,
} from "@brownie/shared";
import { AsyncQueue } from "../async-queue.ts";
import { renderEnvelopes } from "../envelope.ts";
import { RpcClient, RpcError, RpcTimeoutError } from "../jsonrpc.ts";
import type { LiveEvent } from "../live.ts";
import { type DriverLog, exitWithin, StderrTail, silent } from "../process-support.ts";
import type { Transport } from "../transport/types.ts";
import {
  type AgentRuntimeSpec,
  type BrownieMessage,
  type ExitInfo,
  type HarnessProcess,
  type HarnessStartOptions,
  ProcessNotRunningError,
} from "../types.ts";
import { type AcpMapper, createAcpMapper } from "./mapper.ts";
import type { AcpMcpServer, AcpProfile, AcpTracker, AcpUsage } from "./profile.ts";
import { TurnBook } from "./turns.ts";
import { parsePromptResult, parseSessionUpdate } from "./wire.ts";

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null;

/** How long a session call or the handshake may take. */
export const ACP_REQUEST_TIMEOUT_MS = 60_000;
/** How long `stop()` waits for `session/close` before closing stdin anyway. */
export const ACP_CLOSE_TIMEOUT_MS = 2000;
/** How long `commands()` waits for `available_commands_update` (the `HarnessProcess.commands` contract). */
export const ACP_COMMANDS_WAIT_MS = 5000;
/** A prompt stays open while the agent works or waits on background work: it has no practical timeout. */
const PROMPT_TIMEOUT_MS = 2_147_483_647;
const CLIENT_VERSION = "1";

/** The updates that are the agent doing something: with no turn open, one starts a self-started turn. */
const ACTIVITY = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "plan",
]);

const ENV_REF = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/**
 * The session's MCP servers with `${VAR}` in header and env values filled in from `env`. An unset one becomes empty,
 * and `onUnset` hears its name (once per name).
 */
export function expandMcpServers(
  servers: AcpMcpServer[],
  env: Record<string, string>,
  onUnset: (name: string) => void = () => {},
): AcpMcpServer[] {
  const unset = new Set<string>();
  const expand = (v: string) =>
    v.replace(ENV_REF, (_, k: string) => {
      const value = env[k];
      if (value !== undefined) return value;
      if (!unset.has(k)) {
        unset.add(k);
        onUnset(k);
      }
      return "";
    });
  return servers.map((s) =>
    "type" in s
      ? { ...s, headers: s.headers.map((h) => ({ name: h.name, value: expand(h.value) })) }
      : { ...s, env: s.env.map((e) => ({ name: e.name, value: expand(e.value) })) },
  );
}

/** ACP's prompt-result `usage` (`inputTokens`, `outputTokens`, optional cache and thought figures). */
function usageOf(raw: unknown): AcpUsage | undefined {
  if (!isObject(raw)) return undefined;
  const n = (k: string) => (typeof raw[k] === "number" ? (raw[k] as number) : 0);
  if (typeof raw.inputTokens !== "number" && typeof raw.outputTokens !== "number") return undefined;
  return {
    inputTokens: n("inputTokens"),
    cachedReadTokens: n("cachedReadTokens"),
    cachedWriteTokens: n("cachedWriteTokens"),
    outputTokens: n("outputTokens"),
    thoughtTokens: n("thoughtTokens"),
  };
}

/** `a + b`; either may be missing. */
function plus(a: AcpUsage | undefined, b: AcpUsage | undefined): AcpUsage | undefined {
  if (!a || !b) return a ?? b;
  return {
    ...a,
    model: a.model ?? b.model,
    inputTokens: a.inputTokens + b.inputTokens,
    cachedReadTokens: a.cachedReadTokens + b.cachedReadTokens,
    cachedWriteTokens: a.cachedWriteTokens + b.cachedWriteTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    thoughtTokens: a.thoughtTokens + b.thoughtTokens,
  };
}

/** The write failed because the process's stdin is gone: the exit reports it, not the prompt. */
function pipeGone(err: unknown): boolean {
  if (err instanceof ProcessNotRunningError) return true;
  const code = isObject(err) ? err.code : undefined;
  return (
    code === "EPIPE" || code === "ERR_STREAM_DESTROYED" || code === "ERR_STREAM_WRITE_AFTER_END"
  );
}

/** `a - b`, never below zero: a prompt's usage is cumulative, so a turn after a Waiting stop counts only its own part. */
function minus(a: AcpUsage, b: AcpUsage | undefined): AcpUsage {
  if (!b) return a;
  const d = (k: Exclude<keyof AcpUsage, "model">) => Math.max(0, a[k] - b[k]);
  return {
    ...a,
    inputTokens: d("inputTokens"),
    cachedReadTokens: d("cachedReadTokens"),
    cachedWriteTokens: d("cachedWriteTokens"),
    outputTokens: d("outputTokens"),
    thoughtTokens: d("thoughtTokens"),
  };
}

type TurnEndFields = {
  isError: boolean;
  terminalReason?: string;
  originKind?: string;
  command?: string;
  usage?: AcpUsage;
};

/**
 * One ACP agent process (spec §4): the handshake, then a session made, resumed or forked, then prompts. A send while a
 * turn runs is another `session/prompt` that steers it; `TurnBook` decides which answer ends the turn. A turn also ends
 * on the agent's own `Stop` hook while background work holds the prompt open (Waiting), and starts on an update with no
 * turn open (a wake-up). Everything harness-specific comes from the profile.
 */
export class AcpProcess implements HarnessProcess {
  readonly events: AsyncQueue<HarnessEvent> = new AsyncQueue();
  readonly live: AsyncQueue<LiveEvent> = new AsyncQueue();
  harnessVersion: string | undefined;
  private readonly lines = new WeakMap<object, number>();
  private readonly tracker: AcpTracker;
  private readonly mapper: AcpMapper;
  private readonly book = new TurnBook();
  private readonly rpc: RpcClient;
  private readonly stderr = new StderrTail();
  private readonly ready: Promise<void>;
  private readonly exitPromise: Promise<ExitInfo>;
  private readonly ctx: { agent: string };
  private sessionId: string | undefined;
  private sessionStarted = false;
  private nextPromptId = 0;
  /** Sends go out one after another, in order. */
  private chain: Promise<void> = Promise.resolve();
  private turnStartedAt = 0;
  /** The `/compact` prompt in flight and the context size before it (when known). */
  private compact: { promptId: number; preTokens: number | undefined } | undefined;
  /** By prompt: the usage already reported by a turn that ended while that prompt stayed open (Waiting). */
  private readonly promptBase = new Map<number, AcpUsage>();
  /** Usage of prompts taken over during the open turn (each prompt's usage is its own): added at the turn's end. */
  private carried: AcpUsage | undefined;
  /** A turn_started went out and its turn_end has not. */
  private turnOpen = false;
  private commandWaiters: ((c: Command[] | undefined) => void)[] = [];
  private stopRequested = false;
  private stopping: Promise<ExitInfo> | undefined;
  private exited: ExitInfo | undefined;

  constructor(
    private readonly profile: AcpProfile,
    private readonly spec: AgentRuntimeSpec,
    opts: Omit<HarnessStartOptions, "transport">,
    private readonly transport: Transport,
    private readonly log: DriverLog = silent,
  ) {
    this.ctx = { agent: spec.ref };
    this.tracker = profile.createTracker();
    this.mapper = createAcpMapper(profile, this.tracker);
    this.rpc = new RpcClient(transport, log, this.ctx, { jsonrpc: true, label: profile.harness });
    this.rpc.onNotification((method, params, line) => this.onNotification(method, params, line));
    this.rpc.onServerRequest((method, params) => this.onServerRequest(method, params));
    const pumpStderr = async () => {
      for await (const line of transport.stderr) {
        log.warn({ ...this.ctx, line }, `${profile.harness} stderr`);
        this.stderr.push(line);
      }
    };
    this.exitPromise = Promise.all([this.rpc.done, pumpStderr(), transport.exit]).then(
      ([, , x]) => {
        const exitLine = this.rpc.line + 1;
        if (x.spawnError)
          this.push(
            {
              type: "error",
              source: "spawn",
              message: x.spawnError.refusal
                ? x.spawnError.message
                : `Could not start ${profile.label}: ${x.spawnError.message}`,
            },
            exitLine,
          );
        const info: ExitInfo = { code: x.code, signal: x.signal };
        this.exited = info;
        this.rpc.close();
        // No turn is left open: the runtime closes an open turn on `exited`.
        for (const e of this.mapper.flush()) this.push(e, exitLine);
        for (const l of this.mapper.stopThinking()) this.live.push({ ...l, line: exitLine });
        this.book.closeAll();
        this.turnOpen = false;
        this.carried = undefined;
        for (const e of this.tracker.onStop()) this.push(e, exitLine);
        for (const w of this.commandWaiters.splice(0)) w(undefined);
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
    // The driver refuses a fork point that isn't a session's before spawning.
    const fork = opts.fork && "sessionId" in opts.fork ? opts.fork : undefined;
    this.ready = this.handshake(fork, opts.resumeSessionId);
    this.ready.catch(() => {});
  }

  get pid() {
    return this.transport.pid;
  }

  lineOf(event: object): number | undefined {
    return this.lines.get(event);
  }

  /** The list from `available_commands_update`, once it came; undefined after ACP_COMMANDS_WAIT_MS or an exit. */
  commands(): Promise<Command[] | undefined> {
    const now = this.mapper.commands();
    if (now) return Promise.resolve(now);
    if (this.exited) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const waiter = (c: Command[] | undefined) => {
        clearTimeout(timer);
        resolve(c);
      };
      const timer = setTimeout(() => {
        this.commandWaiters = this.commandWaiters.filter((w) => w !== waiter);
        resolve(undefined);
      }, ACP_COMMANDS_WAIT_MS);
      this.commandWaiters.push(waiter);
    });
  }

  send(messages: BrownieMessage[]): Promise<void> {
    return this.enqueue(renderEnvelopes(messages));
  }

  /** The text as typed, as one prompt (a slash command goes as `/<name> args`). */
  raw(text: string): Promise<void> {
    return this.enqueue(text);
  }

  async control(cmd: "compact" | "clear" | "interrupt" | "stop_task", arg?: string): Promise<void> {
    if (cmd === "stop_task") throw new Error(`stop_task is not supported by ${this.profile.label}`);
    if (cmd === "clear")
      throw new Error(`${this.profile.label} has no clear: start a new session instead`);
    if (cmd === "compact") return this.enqueue(arg ? `/compact ${arg}` : "/compact", true);
    await this.whenReady();
    const line = this.rpc.line;
    await this.rpc.notify("session/cancel", { sessionId: this.sessionId });
    for (const e of this.tracker.onStop()) this.push(e, line);
    // With a prompt open, its `cancelled` answer ends the turn. A turn with none (a pushed wake-up) ends here.
    if (!this.book.promptOpen) {
      const self = this.book.turn === "self";
      if (this.book.closeAll()) {
        for (const e of this.mapper.flush()) this.push(e, line);
        this.endTurn({ isError: true, terminalReason: "aborted", ...this.origin(self) }, line);
      }
      this.promptBase.clear();
    }
  }

  /** Spec §5.1: a hook for this process. The tracker's events first; then the agent's own Stop may end the turn. */
  hook(payload: HarnessHookPayload): void {
    if (this.exited) return;
    const line = this.rpc.line;
    const { events, live, ownStop } = this.tracker.onHook(payload);
    for (const e of events) this.push(e, line);
    for (const l of live ?? []) this.live.push({ ...l, line });
    if (!ownStop) return;
    const self = this.book.turn === "self";
    const wait = this.tracker.waitState();
    if (!this.book.stopHook(wait.holds)) return;
    for (const e of this.mapper.flush()) this.push(e, line);
    const prompt = this.book.latest;
    const usage = this.endTurn(
      { isError: false, ...this.origin(self) },
      line,
      prompt === undefined ? undefined : this.promptBase.get(prompt),
    );
    // The prompt stays open behind the wait: its later usage includes what was just reported.
    if (prompt !== undefined && usage) this.promptBase.set(prompt, usage);
    if (wait.event) this.push(wait.event, line);
  }

  /** `session/close`, then close stdin, wait graceMs, SIGTERM, wait termWaitMs. Idempotent. */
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
    if (this.sessionId)
      await this.rpc
        .request("session/close", { sessionId: this.sessionId }, ACP_CLOSE_TIMEOUT_MS)
        .catch(() => {});
    if (this.exited) return this.exited;
    this.transport.endInput();
    const winner = await exitWithin(this.exitPromise, graceMs);
    if (winner) return winner;
    await this.transport.terminate();
    const after = await exitWithin(this.exitPromise, termWaitMs);
    if (after) return after;
    this.log.error(
      { ...this.ctx, pid: this.transport.pid },
      `${this.profile.harness} did not exit after SIGTERM`,
    );
    return { code: null, signal: null, timedOut: true };
  }

  forceKill(): Promise<void> {
    return this.transport.forceKill();
  }

  private push(e: HarnessEvent, line: number) {
    this.lines.set(e, line);
    this.events.push(e);
  }

  private async whenReady(): Promise<void> {
    if (this.exited) throw new ProcessNotRunningError();
    try {
      await this.ready;
    } catch {
      throw new ProcessNotRunningError();
    }
    if (this.exited) throw new ProcessNotRunningError();
  }

  // ---- handshake ------------------------------------------------------------------------------------------------

  private async handshake(
    fork: { sessionId: string; messageId: string } | undefined,
    resumeSessionId: string | undefined,
  ): Promise<void> {
    const { profile, spec } = this;
    const call = (method: string, params: unknown) =>
      this.rpc.request(method, params, ACP_REQUEST_TIMEOUT_MS);
    try {
      const init = await call("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "brownie", version: CLIENT_VERSION },
      });
      const agentInfo = isObject(init) && isObject(init.agentInfo) ? init.agentInfo : {};
      this.harnessVersion = boundVersion(agentInfo.version);
      await profile.afterInitialize?.(call, spec);
    } catch (err) {
      this.startFailed("spawn", err);
    }
    const meta = profile.sessionMeta?.(spec);
    const base = {
      cwd: spec.cwd,
      mcpServers: expandMcpServers(spec.sessionMcpServers ?? [], spec.env, (variable) =>
        this.log.warn(
          { ...this.ctx, variable },
          "an MCP server value refers to an unset variable: it is left empty",
        ),
      ),
    };
    const during = fork ? "fork" : resumeSessionId ? "resume" : "new";
    let result: unknown;
    try {
      if (fork)
        result = await call("session/fork", {
          sessionId: fork.sessionId,
          ...base,
          _meta: { ...meta, ...profile.forkMeta(fork.messageId) },
        });
      else if (resumeSessionId) {
        const params = { sessionId: resumeSessionId, ...base, ...(meta ? { _meta: meta } : {}) };
        try {
          result = await call("session/resume", params);
        } catch (err) {
          if (!(err instanceof RpcError && profile.retryResume?.(err))) throw err;
          this.log.warn({ ...this.ctx, code: err.code }, "session/resume failed: retrying once");
          result = await call("session/resume", params);
        }
      } else result = await call("session/new", { ...base, ...(meta ? { _meta: meta } : {}) });
    } catch (err) {
      if (err instanceof RpcError) this.push(profile.classifyRpcError(err, during), this.rpc.line);
      else this.startFailed(during === "resume" ? "resume" : "spawn", err);
      throw err;
    }
    const id =
      during === "resume"
        ? resumeSessionId
        : isObject(result) && typeof result.sessionId === "string"
          ? result.sessionId
          : undefined;
    if (!id) {
      this.push(
        {
          type: "error",
          source: "spawn",
          message: `Could not start ${profile.label}: no session id`,
        },
        this.rpc.line,
      );
      throw new Error("no session id");
    }
    this.sessionId = id;
    for (const [configId, value] of profile.configOptions(spec)) {
      try {
        await call("session/set_config_option", { sessionId: id, configId, value });
      } catch (err) {
        if (!(err instanceof RpcError)) throw err;
        // A value the agent refuses leaves its default: the session still works.
        this.log.warn(
          { ...this.ctx, configId, code: err.code, message: err.message },
          "session/set_config_option was refused",
        );
      }
    }
    this.sessionStarted = true;
    this.push(
      {
        type: "session_started",
        sessionId: id,
        model: spec.model ?? "",
        cwd: spec.cwd,
        harness: profile.harness,
        harnessVersion: this.harnessVersion ?? "",
      },
      this.rpc.line,
    );
  }

  /** A start failure the server answered (or timed out on) is reported here; a write or exit failure is the exit's. */
  private startFailed(source: "spawn" | "resume", err: unknown): never {
    if (err instanceof RpcError || err instanceof RpcTimeoutError)
      this.push(
        {
          type: "error",
          source,
          message: `Could not start ${this.profile.label}: ${err.message}`,
          ...(err instanceof RpcError ? { code: String(err.code) } : {}),
        },
        this.rpc.line,
      );
    throw err;
  }

  // ---- prompts and turns ----------------------------------------------------------------------------------------

  private enqueue(text: string, compact = false): Promise<void> {
    if (this.exited) return Promise.reject(new ProcessNotRunningError());
    const sent = this.chain.then(() => this.deliver(text, compact));
    this.chain = sent.catch(() => {});
    return sent;
  }

  /** Writes one prompt; resolves once it is written, not on its answer. */
  private async deliver(text: string, compact: boolean): Promise<void> {
    await this.whenReady();
    const line = this.rpc.line;
    const id = ++this.nextPromptId;
    const self = this.book.turn === "self";
    const { startsTurn, selfClosed } = this.book.prompt(id);
    if (selfClosed) {
      // A self-started turn whose Stop never came closes on this prompt.
      for (const e of this.mapper.flush()) this.push(e, line);
      this.endTurn({ isError: false, ...this.origin(self) }, line);
    }
    if (startsTurn) {
      this.tracker.turnStarted?.(false);
      this.startTurn(line);
    }
    if (compact) this.compact = { promptId: id, preTokens: this.mapper.context()?.tokens };
    const { written, result } = this.rpc.call(
      "session/prompt",
      { sessionId: this.sessionId, prompt: [{ type: "text", text }] },
      PROMPT_TIMEOUT_MS,
    );
    result
      .then(
        (r) => this.settled(id, () => this.answered(id, r)),
        (err: unknown) => this.settled(id, () => this.failed(id, err)),
      )
      .catch((err: unknown) => this.log.error({ ...this.ctx, err }, "session/prompt answer lost"));
    if (!compact) this.push({ type: "input_accepted" }, line);
    try {
      await written;
    } catch (err) {
      throw pipeGone(err) ? new ProcessNotRunningError() : err;
    }
  }

  /**
   * Runs a prompt's answer handler. Should it throw, the prompt still counts as resolved and a turn it left without
   * a turn_end gets one, so no turn stays open.
   */
  private settled(id: number, handle: () => void) {
    try {
      handle();
    } catch (err) {
      this.log.error({ ...this.ctx, err }, "could not handle a session/prompt answer");
      if (this.exited) return;
      const line = this.rpc.line;
      const self = this.book.turn === "self";
      this.book.resolved(id);
      this.promptBase.delete(id);
      if (this.compact?.promptId === id) this.compact = undefined;
      // The turn goes on only when the book still holds it (taken over by a newer prompt).
      if (!this.turnOpen || this.book.turn !== "none") return;
      try {
        this.endTurn({ isError: true, terminalReason: "error", ...this.origin(self) }, line);
      } catch (again) {
        this.log.error({ ...this.ctx, err: again }, "could not end the turn");
      }
      if (this.turnOpen) {
        this.turnOpen = false;
        this.carried = undefined;
        this.push({ type: "turn_end", isError: true, terminalReason: "error" }, line);
      }
    }
  }

  private answered(id: number, raw: unknown) {
    if (this.exited) return;
    const line = this.rpc.line;
    const self = this.book.turn === "self";
    const verdict = this.book.resolved(id);
    const compact = this.compact?.promptId === id ? this.compact : undefined;
    if (compact) this.compact = undefined;
    const base = this.promptBase.get(id);
    this.promptBase.delete(id);
    const r = parsePromptResult(raw) ?? { stopReason: "end_turn" };
    // An older prompt answered while a newer one is open: the turn goes on under the newer one, and its usage (less
    // what a Waiting stop already reported) counts in that turn.
    if (verdict === "taken_over") {
      const own = usageOf(r.usage);
      if (own) this.carried = plus(this.carried, minus(own, base));
      return;
    }
    for (const e of this.mapper.flush()) this.push(e, line);
    if (verdict === "nothing") return;
    const cancelled = r.stopReason === "cancelled";
    let refusal: HarnessEvent | undefined;
    if (!cancelled) {
      const text = this.mapper.lastText();
      refusal = this.profile.classifyFinal(text, r.usage !== undefined);
      if (!refusal && r.stopReason === "refusal")
        refusal = {
          type: "error",
          source: "refusal",
          message: text.trim() || `${this.profile.label} refused to answer.`,
        };
    }
    if (refusal) this.push(refusal, line);
    if (compact && !refusal && !cancelled) {
      // Spec §4 (D36): the sizes only when the context shrank; otherwise the marker carries no figures.
      const pre = compact.preTokens;
      const post = this.mapper.context()?.tokens;
      const shrank = pre !== undefined && post !== undefined && post < pre;
      this.push(
        {
          type: "compacted",
          trigger: "manual",
          ...(shrank ? { preTokens: pre, postTokens: post } : {}),
        },
        line,
      );
    }
    const usage = usageOf(r.usage) ?? this.mapper.turnUsage();
    this.endTurn(
      {
        isError: cancelled || refusal !== undefined,
        // An interrupt's end reads as Brownie's other harnesses' (`aborted`).
        terminalReason: cancelled ? "aborted" : r.stopReason,
        ...this.origin(self),
        ...(compact ? { command: "compact" } : {}),
        ...(usage ? { usage } : {}),
      },
      line,
      base,
    );
  }

  private failed(id: number, err: unknown) {
    // A crash: the exit reports it.
    if (this.exited || pipeGone(err)) return;
    const line = this.rpc.line;
    const self = this.book.turn === "self";
    const verdict = this.book.resolved(id);
    const compact = this.compact?.promptId === id ? this.compact : undefined;
    if (compact) this.compact = undefined;
    const base = this.promptBase.get(id);
    this.promptBase.delete(id);
    this.log.warn({ ...this.ctx, err }, "session/prompt failed");
    if (verdict === "taken_over") return;
    for (const e of this.mapper.flush()) this.push(e, line);
    if (verdict === "nothing") return;
    const message = err instanceof Error ? err.message : String(err);
    if (compact) this.push({ type: "compact_failed", trigger: "manual", error: message }, line);
    else
      this.push(
        {
          type: "error",
          source: "api",
          message,
          ...(err instanceof RpcError ? { code: String(err.code) } : {}),
        },
        line,
      );
    this.endTurn(
      {
        isError: true,
        terminalReason: "error",
        ...this.origin(self),
        ...(compact ? { command: "compact" } : {}),
      },
      line,
      base,
    );
  }

  private origin(self: boolean): { originKind?: string } {
    const kind = self ? this.tracker.wakeOrigin() : undefined;
    return kind ? { originKind: kind } : {};
  }

  private startTurn(line: number) {
    this.turnStartedAt = Date.now();
    this.turnOpen = true;
    this.push({ type: "turn_started" }, line);
  }

  /**
   * `usage` (when any is known) then `turn_end`, once; the mapper's turn state resets after. The usage is the prompt's
   * so far, less `base` (what a Waiting stop inside the same prompt already reported), plus the usage of prompts
   * taken over during the turn; the prompt's own cumulative figure is returned.
   */
  private endTurn(f: TurnEndFields, line: number, base?: AcpUsage): AcpUsage | undefined {
    const total = f.usage ?? this.mapper.turnUsage();
    const usage = plus(total && minus(total, base), this.carried);
    this.carried = undefined;
    if (usage)
      this.push(
        {
          type: "usage",
          model: usage.model ?? this.spec.model ?? "",
          inputTokens: usage.inputTokens,
          cachedInputTokens: usage.cachedReadTokens,
          cacheWriteTokens: usage.cachedWriteTokens,
          outputTokens: usage.outputTokens,
          reasoningTokens: usage.thoughtTokens,
          costUsd: null,
          durationMs: Math.max(0, Date.now() - this.turnStartedAt),
        },
        line,
      );
    for (const l of this.mapper.stopThinking()) this.live.push({ ...l, line });
    const cutId = this.mapper.lastMessageId();
    const ctx = this.mapper.context();
    this.push(
      {
        type: "turn_end",
        isError: f.isError,
        ...(f.terminalReason ? { terminalReason: f.terminalReason } : {}),
        ...(f.originKind ? { originKind: f.originKind } : {}),
        ...(f.command ? { command: f.command } : {}),
        ...(cutId ? { cutId } : {}),
        ...(ctx
          ? {
              context: {
                tokens: Math.max(0, Math.round(ctx.tokens)),
                ...(ctx.window > 0 ? { window: Math.round(ctx.window) } : {}),
              },
            }
          : {}),
      },
      line,
    );
    this.turnOpen = false;
    this.mapper.resetTurn();
    return total;
  }

  // ---- notifications and server requests ------------------------------------------------------------------------

  private onNotification(method: string, params: unknown, line: number) {
    if (method !== "session/update") {
      this.log.debug({ ...this.ctx, method }, "unhandled ACP notification");
      return;
    }
    const parsed = parseSessionUpdate(params);
    if (!parsed) {
      this.log.warn({ ...this.ctx }, "session/update not shaped like one");
      return;
    }
    if (this.sessionId && parsed.sessionId && parsed.sessionId !== this.sessionId) return;
    const kind = parsed.update.sessionUpdate;
    // Before session_started the updates are the handshake's (commands, config), not a wake-up.
    if (this.sessionStarted && ACTIVITY.has(kind) && this.book.update().startsSelfTurn) {
      this.tracker.turnStarted?.(true);
      this.startTurn(line);
    }
    let mapped: ReturnType<AcpMapper["update"]> = { events: [], live: [] };
    try {
      mapped = this.mapper.update(parsed.update, line, this.sessionId ?? parsed.sessionId);
    } catch (err) {
      this.log.warn({ ...this.ctx, err, kind }, "could not map session/update");
    }
    for (const e of mapped.events) this.push(e, line);
    for (const l of mapped.live) this.live.push({ ...l, line });
    if (kind === "available_commands_update") {
      const commands = this.mapper.commands();
      for (const w of this.commandWaiters.splice(0)) w(commands);
    }
  }

  private onServerRequest(method: string, params: unknown): Promise<unknown> {
    if (method === "session/request_permission") {
      const options = isObject(params) && Array.isArray(params.options) ? params.options : [];
      const once = options.find(
        (o): o is Json => isObject(o) && o.kind === "allow_once" && typeof o.optionId === "string",
      );
      // Never an "always" grant: with no one-time option the request is cancelled.
      return Promise.resolve(
        once
          ? { outcome: { outcome: "selected", optionId: once.optionId } }
          : { outcome: { outcome: "cancelled" } },
      );
    }
    if (/elicit/i.test(method)) return Promise.resolve({ outcome: { outcome: "cancelled" } });
    this.log.debug({ ...this.ctx, method }, "unsupported ACP request");
    return Promise.reject(new RpcError(-32601, "not supported by this host"));
  }
}
