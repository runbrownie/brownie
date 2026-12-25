import {
  type AgentRuntimeSpec,
  AsyncQueue,
  type BrownieMessage,
  type ExitInfo,
  type HarnessDriver,
  type HarnessProcess,
  type HarnessStartOptions,
  type LiveEvent,
  ProcessNotRunningError,
} from "@brownie/harness";
import type {
  Command,
  HarnessEvent,
  HarnessHookPayload,
  TaskKind,
  ToolArgs,
} from "@brownie/shared";
import { generatedFile } from "../../drive/testing/home-drive.ts";

const REMINDER_PREFIX = "Before you go idle:";

export type Write =
  | { kind: "send"; messages: BrownieMessage[] }
  | { kind: "control"; cmd: string; arg?: string }
  | { kind: "raw"; text: string };

/**
 * The handle a start's instruction file (CLAUDE.md or AGENTS.md in its config dir) gives the agent: its own mention,
 * `<@ref|handle>`. Read when the process starts, since the next start rewrites the file. The config dir is on the
 * drive (the test home's fake one), named as the runner shows it.
 */
function handleAtStart(spec: AgentRuntimeSpec): string | undefined {
  const dir = spec.env.CLAUDE_CONFIG_DIR ?? spec.env.CODEX_HOME ?? spec.env.BROWNIE_AGY_HOME;
  if (!dir) return undefined;
  for (const file of ["CLAUDE.md", "AGENTS.md"]) {
    const text = generatedFile(dir, file);
    if (text === undefined) continue;
    const self = text.match(new RegExp(`<@${spec.ref}\\|([^>]+)>`));
    if (self) return self[1];
  }
  return undefined;
}

export class FakeProcess implements HarnessProcess {
  readonly events = new AsyncQueue<HarnessEvent>();
  /** Optional on HarnessProcess (U3 §11.1); tests push partial-message events with `emitLive`. */
  readonly live = new AsyncQueue<LiveEvent>();
  readonly writes: Write[] = [];
  /** The harness hooks handed to it (`HarnessProcess.hook`, Antigravity spec §5.1). */
  readonly hooks: HarnessHookPayload[] = [];
  hook(payload: HarnessHookPayload): void {
    this.hooks.push(payload);
  }
  failWrites = false;
  private done = false;
  /** Its `exited` was emitted: the process is gone. */
  get exited() {
    return this.done;
  }
  readonly pid = 4242;
  /** The handle its instructions gave it at this start (see `handleAtStart`); undefined without them. */
  readonly handle: string | undefined;
  constructor(
    readonly spec: AgentRuntimeSpec,
    readonly opts: HarnessStartOptions,
  ) {
    this.handle = handleAtStart(spec);
  }

  get sent() {
    return this.writes
      .filter((w) => w.kind === "send")
      .map((w) => (w.kind === "send" ? w.messages : []));
  }
  get controls() {
    return this.writes.filter((w) => w.kind === "control");
  }

  /** Stdout line numbers of events emitted with `emitAt` (U3 §11.2); others have none. */
  private readonly lines = new WeakMap<object, number>();
  private lastLine = 0;
  lineOf(event: object): number | undefined {
    return this.lines.get(event);
  }

  emit(...evs: HarnessEvent[]) {
    for (const e of evs) this.events.push(e);
  }
  /** Emits events as if read from stdout line `line`. */
  emitAt(line: number, ...evs: HarnessEvent[]) {
    this.lastLine = Math.max(this.lastLine, line);
    for (const e of evs) {
      this.lines.set(e, line);
      this.events.push(e);
    }
  }
  emitLive(...evs: LiveEvent[]) {
    for (const e of evs) {
      this.lastLine = Math.max(this.lastLine, e.line);
      this.live.push(e);
    }
  }
  /** The `exited` event, on the line after the last one (as ClaudeProcess stamps it). */
  private exitEvent(e: HarnessEvent) {
    this.lines.set(e, this.lastLine + 1);
    return e;
  }
  /** Unexpected exit. */
  exit(code = 1, stderrTail = "") {
    if (this.done) return;
    this.done = true;
    this.events.push(
      this.exitEvent({ type: "exited", code, signal: null, stderrTail, expected: false }),
    );
    this.events.end();
    this.live.end();
  }
  async send(messages: BrownieMessage[]) {
    if (this.done || this.failWrites) throw new ProcessNotRunningError();
    this.writes.push({ kind: "send", messages });
    // What a real agent does with the end-of-loop reminder: it ends the turn with no text and no tool calls.
    // Opt out (`autoEndReminder = false`) in a test that drives that turn itself.
    if (
      this.autoEndReminder &&
      messages.some(
        (m) => m.kind === "system" && m.parts.some((p) => p.body.startsWith(REMINDER_PREFIX)),
      )
    )
      queueMicrotask(() => {
        if (!this.done) this.emit(ev.turn(), ev.end());
      });
  }
  autoEndReminder = true;
  async control(cmd: "compact" | "clear" | "interrupt" | "stop_task", arg?: string) {
    if (this.done || this.failWrites) throw new ProcessNotRunningError();
    this.writes.push({ kind: "control", cmd, ...(arg ? { arg } : {}) });
  }
  /** What `commands()` resolves with (U3 §13.3): set before the start, or undefined (no list). */
  commandList: Command[] | undefined;
  harnessVersion: string | undefined = "2.1.327";
  async commands() {
    return this.commandList;
  }
  async raw(text: string) {
    if (this.done || this.failWrites) throw new ProcessNotRunningError();
    this.writes.push({ kind: "raw", text });
  }
  /** Set by the first `stop()` call. */
  stopped = false;
  /** When true, `stop()` waits for `releaseStop()` before it emits `exited` (a stop grace in progress). */
  holdStop = false;
  /** Overrides what `stop()` resolves with (e.g. `{ timedOut: true }`). */
  stopResult: ExitInfo | undefined;
  /** When false, `stop()` never emits `exited` (a process that didn't stop). */
  emitExitOnStop = true;
  private release: (() => void) | undefined;
  private readonly released = new Promise<void>((r) => {
    this.release = r;
  });
  releaseStop() {
    this.release?.();
  }
  forceKilled = false;
  /** The signals a real process would get, in order: `stop()` ends in SIGTERM, `forceKill()` is SIGKILL. */
  readonly signals: ("SIGTERM" | "SIGKILL")[] = [];
  forceKill = async () => {
    this.forceKilled = true;
    this.signals.push("SIGKILL");
    this.exit(137);
  };
  async stop(): Promise<ExitInfo> {
    // ClaudeProcess.stop: stdin closed, grace, then SIGTERM; idempotent, so one SIGTERM per process.
    if (!this.stopped && !this.done) this.signals.push("SIGTERM");
    this.stopped = true;
    if (this.holdStop) await this.released;
    if (!this.done && this.emitExitOnStop) {
      this.done = true;
      this.events.push(
        this.exitEvent({ type: "exited", code: 0, signal: null, stderrTail: "", expected: true }),
      );
      this.events.end();
      this.live.end();
    }
    return this.stopResult ?? { code: 0, signal: null };
  }
}

export class FakeDriver implements HarnessDriver {
  readonly starts: FakeProcess[] = [];
  /** Each new process's `commands()` answer (U3 §13.3); undefined = no list. */
  commandList: Command[] | undefined;
  /** New processes end an end-of-loop reminder's turn themselves; false for a test that drives that turn. */
  autoEndReminder = true;
  start(spec: AgentRuntimeSpec, opts: HarnessStartOptions) {
    const p = new FakeProcess(spec, opts);
    p.commandList = this.commandList;
    p.autoEndReminder = this.autoEndReminder;
    this.starts.push(p);
    return p;
  }
  /** The processes started for the agent with this handle (as its instructions named it at that start). */
  startsOf(handle: string): FakeProcess[] {
    return this.starts.filter((p) => p.handle === handle);
  }
  get last(): FakeProcess {
    const p = this.starts.at(-1);
    if (!p) throw new Error("no process started");
    return p;
  }
}

/** Shorthands for scripted turns. */
export const ev = {
  session: (sessionId = "sess-1"): HarnessEvent => ({
    type: "session_started",
    sessionId,
    model: "m",
    cwd: "/w",
    harness: "claude",
    harnessVersion: "2.1.327",
  }),
  turn: (): HarnessEvent => ({ type: "turn_started" }),
  text: (text: string): HarnessEvent => ({ type: "assistant_text", text }),
  usage: (): HarnessEvent => ({
    type: "usage",
    model: "m",
    inputTokens: 1,
    outputTokens: 1,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0.01,
    durationMs: 1,
    numTurns: 1,
  }),
  end: (over: Partial<Extract<HarnessEvent, { type: "turn_end" }>> = {}): HarnessEvent => ({
    type: "turn_end",
    isError: false,
    terminalReason: "completed",
    numTurns: 1,
    ...over,
  }),
  /** A whole first turn: session_started, turn_started, usage, turn_end. */
  fullTurn: (sessionId = "sess-1"): HarnessEvent[] => [
    ev.session(sessionId),
    ev.turn(),
    ev.usage(),
    ev.end(),
  ],
  background: (
    tasks: {
      taskId: string;
      kind?: TaskKind;
      ambient?: boolean;
      awaited?: boolean;
      description?: string;
    }[],
  ): HarnessEvent => ({
    type: "background_tasks",
    tasks: tasks.map((t) => ({ kind: "shell" as const, ...t })),
  }),
  /** A tool call (a Bash, subagent, monitor… use) that may start a background task. */
  toolCall: (callId: string, args: ToolArgs, name = "Bash"): HarnessEvent => ({
    type: "tool_call",
    callId,
    name,
    input: {},
    args,
  }),
  /** A top-level tool result: the boundary after which the adapter reports `input_accepted`. */
  toolResult: (callId: string, text = "ok"): HarnessEvent => ({
    type: "tool_result",
    callId,
    isError: false,
    text,
  }),
  /** The adapter took the input written so far into the turn. */
  inputAccepted: (): HarnessEvent => ({ type: "input_accepted" }),
  taskStarted: (
    taskId: string,
    o: { callId?: string; kind?: TaskKind; description?: string; subagentType?: string } = {},
  ): HarnessEvent => ({
    type: "background_task_started",
    taskId,
    kind: o.kind ?? "shell",
    ...(o.callId !== undefined ? { callId: o.callId } : {}),
    ...(o.description !== undefined ? { description: o.description } : {}),
    ...(o.subagentType !== undefined ? { subagentType: o.subagentType } : {}),
  }),
  taskFinished: (
    taskId: string,
    outcome: "completed" | "failed" | "stopped" = "completed",
  ): HarnessEvent => ({
    type: "background_task_finished",
    taskId,
    outcome,
    summary: "",
  }),
  cron: (
    cronId: string,
    o: { recurring?: boolean; humanSchedule?: string; inMs?: number } = {},
  ): HarnessEvent => ({
    type: "cron_created",
    cronId,
    recurring: o.recurring ?? true,
    humanSchedule: o.humanSchedule ?? "every 5 minutes",
    nextFireAt: Date.now() + (o.inMs ?? 300_000),
  }),
};
