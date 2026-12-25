import {
  type AnyEvent,
  type BackgroundTask,
  monitorEnd,
  type SubagentProgress,
  type TaskEnded,
  type TaskKind,
  type ToolArgs,
} from "@brownie/shared";

type StartedEvent = Extract<AnyEvent, { type: "background_task_started" }>;
type TaskSetEntry = {
  taskId: string;
  kind: TaskKind;
  description?: string;
  ambient?: boolean;
  awaited?: boolean;
};

/** How many tool calls are remembered; the oldest is dropped past this. */
const MAX_TOOL_CALLS = 200;
/** How many tasks dropped by `set` are remembered so their finish event can still end them. */
const MAX_DROPPED = 50;

/** What is remembered of a tool call: where it sits in the log and which operation it is. */
type ToolCall = { seq: number; op: ToolArgs["op"] };

type TrackedTask = {
  kind: TaskKind;
  description: string;
  startedAt: number;
  ambient: boolean;
  awaited: boolean;
  callId?: string;
  eventSeq?: number;
  command?: string;
  commandRedacted?: true;
  persistent?: true;
  endsBy?: string;
  subagentType?: string;
};

/**
 * The server's live view of background work: each harness task joined to the tool call that started it,
 * plus the ended tasks waiting to be published. Plain maps; the runtime feeds it events and asks it questions.
 */
export class BackgroundTasks {
  private readonly tasks = new Map<string, TrackedTask>();
  private readonly toolCalls = new Map<string, ToolCall>();
  private ended: TaskEnded[] = [];
  /** Tasks `set` dropped, taskId -> callId (if any); oldest first, capped at MAX_DROPPED. */
  private readonly dropped = new Map<string, string | undefined>();

  /** Count of all live tasks, ambient and awaited ones included. */
  get size(): number {
    return this.tasks.size;
  }

  /** Remembers a call's position and operation until its background task starts (or the turn ends). */
  toolCall(e: { callId: string; args: ToolArgs }, seq: number): void {
    // Only the calls that can start a task: a subagent's many nested reads and edits must not evict its own call.
    if (e.args.op !== "shell" && e.args.op !== "subagent" && e.args.op !== "other") return;
    this.toolCalls.delete(e.callId); // re-inserting moves it to the newest end
    this.toolCalls.set(e.callId, { seq, op: e.args.op });
    while (this.toolCalls.size > MAX_TOOL_CALLS) {
      const oldest = this.toolCalls.keys().next().value;
      if (oldest === undefined) break;
      this.toolCalls.delete(oldest);
    }
  }

  /** The turn ended: tool calls that never started a task will not get one. */
  endTurn(): void {
    this.toolCalls.clear();
  }

  /** A background task started: claims its tool call for the position and takes what the event says. */
  started(e: StartedEvent, now: number): void {
    const call = e.callId !== undefined ? this.toolCalls.get(e.callId) : undefined;
    if (e.callId !== undefined) this.toolCalls.delete(e.callId);
    const existing = this.tasks.get(e.taskId);
    const startedAt = existing ? Math.min(existing.startedAt, now) : now;
    const task: TrackedTask = {
      kind: e.kind,
      description: e.description ?? existing?.description ?? "",
      startedAt,
      ambient: existing?.ambient ?? false,
      awaited: existing?.awaited ?? false,
    };
    if (e.callId !== undefined) task.callId = e.callId;
    if (call) task.eventSeq = call.seq;
    if (e.command !== undefined) task.command = e.command;
    if (e.commandRedacted) task.commandRedacted = true;
    if (e.monitor) {
      const end = monitorEnd(
        { persistent: e.monitor.persistent, timeout_ms: e.monitor.timeoutMs },
        startedAt,
      );
      if ("persistent" in end) task.persistent = true;
      else task.endsBy = end.endsBy;
    }
    if (e.subagentType !== undefined) task.subagentType = e.subagentType;
    this.tasks.set(e.taskId, task);
  }

  /**
   * Replaces the live set. Known tasks keep their details and start time; new ones start now.
   * Tasks left out are dropped WITHOUT a TaskEnded (the runtime calls `finished` when their end event arrives);
   * they are remembered briefly so that later `finished` still ends them.
   */
  set(tasks: readonly TaskSetEntry[], now: number): void {
    const next = new Map<string, TrackedTask>();
    for (const t of tasks) {
      const known = this.tasks.get(t.taskId);
      if (known) {
        known.ambient = Boolean(t.ambient);
        known.awaited = Boolean(t.awaited);
        if (known.description === "" && t.description) known.description = t.description;
        next.set(t.taskId, known);
        continue;
      }
      next.set(t.taskId, {
        kind: t.kind,
        description: t.description ?? "",
        startedAt: now,
        ambient: Boolean(t.ambient),
        awaited: Boolean(t.awaited),
      });
    }
    for (const [id, task] of this.tasks) {
      if (next.has(id)) continue;
      this.dropped.delete(id);
      this.dropped.set(id, task.callId);
    }
    while (this.dropped.size > MAX_DROPPED) {
      const oldest = this.dropped.keys().next().value;
      if (oldest === undefined) break;
      this.dropped.delete(oldest);
    }
    this.tasks.clear();
    for (const [id, task] of next) this.tasks.set(id, task);
  }

  /** A background task finished: queues its outcome and returns the tool call that launched it, if known. */
  finished(e: { taskId: string; outcome: TaskEnded["outcome"] }, now: number): string | undefined {
    const task = this.tasks.get(e.taskId);
    let callId: string | undefined;
    if (task) {
      this.tasks.delete(e.taskId);
      callId = task.callId;
    } else if (this.dropped.has(e.taskId)) {
      callId = this.dropped.get(e.taskId);
      this.dropped.delete(e.taskId);
    } else return undefined; // already finished, or never seen
    this.ended.push({
      taskId: e.taskId,
      outcome: e.outcome,
      at: new Date(now).toISOString(),
    });
    return callId;
  }

  takeEnded(): TaskEnded[] {
    const out = this.ended;
    this.ended = [];
    return out;
  }

  /** The live tasks to show: not ambient, and not awaited while the turn is open. Oldest first. */
  view(
    progressOf: (callId: string) => SubagentProgress | undefined,
    turnOpen: boolean,
  ): BackgroundTask[] {
    return this.visible(turnOpen).map(([taskId, t]) => {
      const out: BackgroundTask = {
        taskId,
        kind: t.kind,
        description: t.description,
        startedAt: new Date(t.startedAt).toISOString(),
      };
      if (t.callId !== undefined) out.callId = t.callId;
      if (t.eventSeq !== undefined) out.eventSeq = t.eventSeq;
      if (t.command !== undefined) out.command = t.command;
      if (t.commandRedacted) out.commandRedacted = true;
      if (t.persistent) out.persistent = true;
      if (t.endsBy !== undefined) out.endsBy = t.endsBy;
      if (t.subagentType !== undefined) out.subagentType = t.subagentType;
      if (t.kind === "agent" && t.callId !== undefined) {
        // A launched child's progress is under its task key (Antigravity, D37), anything else's under its call.
        const p = progressOf(taskId) ?? progressOf(t.callId);
        if (p) {
          out.progress = { toolUses: p.toolUses };
          if (p.tokens !== undefined) out.progress.tokens = p.tokens;
          if (p.lastTool !== undefined) out.progress.lastTool = p.lastTool;
        }
      }
      return out;
    });
  }

  /** Status input: a subagent is running and counts toward `working`/`waiting`. */
  agentTasks(turnOpen: boolean): boolean {
    return this.visible(turnOpen).some(([, t]) => t.kind === "agent");
  }

  /** Status input: a non-subagent task is running. */
  otherTasks(turnOpen: boolean): boolean {
    return this.visible(turnOpen).some(([, t]) => t.kind !== "agent");
  }

  /** True when this call launched a subagent: a remembered subagent call or a live agent task. */
  isAgentCall(callId: string): boolean {
    if (this.toolCalls.get(callId)?.op === "subagent") return true;
    for (const t of this.tasks.values()) if (t.kind === "agent" && t.callId === callId) return true;
    return false;
  }

  /** A live ambient task exists. */
  ambientLive(): boolean {
    for (const t of this.tasks.values()) if (t.ambient) return true;
    return false;
  }

  /** Live non-ambient tasks, awaited ones included (as `busy()` counts them). */
  nonAmbient(): number {
    let n = 0;
    for (const t of this.tasks.values()) if (!t.ambient) n += 1;
    return n;
  }

  clear(): void {
    this.tasks.clear();
    this.dropped.clear();
    this.toolCalls.clear();
    this.ended = [];
  }

  /** Non-ambient tasks that are not held back by an open turn, oldest first (stable for equal times). */
  private visible(turnOpen: boolean): [string, TrackedTask][] {
    return [...this.tasks]
      .filter(([, t]) => !t.ambient && !(t.awaited && turnOpen))
      .sort(([, a], [, b]) => a.startedAt - b.startedAt);
  }
}
