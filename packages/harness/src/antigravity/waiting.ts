import type { HarnessEvent, HarnessHookPayload, TaskKind } from "@brownie/shared";
import { nextRun } from "@brownie/shared";
import type { AcpToolCall, AcpTracker } from "../acp/profile.ts";
import type { LiveEventBody } from "../live.ts";
import { AgySubagents } from "./hooks.ts";
import { splitAgyCallId } from "./tools.ts";

/**
 * Spec §5: Antigravity's Waiting, background tasks and crons, from its tool calls and hooks (the table is the contract).
 * Shells and timers hold agy's prompt open; daemons and crons don't; subagents do until their child's `Stop`.
 */

type Shell = {
  command: string;
  daemon: boolean;
  /** `WaitMsBeforeAsync`: past it, a still-running call went to the background. */
  thresholdMs?: number;
  /** When it last went `in_progress`. */
  runningSince?: number;
  started: boolean;
};

type Input = Record<string, unknown>;

const asInput = (raw: unknown): Input =>
  raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Input) : {};

/** croner's next run in ms, in this process's zone (agy runs here), or 0 when the expression won't parse. */
function nextFireAt(expr: string, now: number): number {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return nextRun(expr, zone, new Date(now))?.getTime() ?? 0;
  } catch {
    return 0;
  }
}

/** Every string a `manage_task` input carries, nested arrays included: one of them names the task. */
function stringsOf(raw: unknown): string[] {
  const out: string[] = [];
  for (const v of Object.values(asInput(raw))) {
    if (typeof v === "string") out.push(v);
    else if (Array.isArray(v)) for (const x of v) if (typeof x === "string") out.push(x);
  }
  return out;
}

export class AgyTracker implements AcpTracker {
  private readonly subagents: AgySubagents;
  /** Call ids seen and not yet ended, to tell a call's first sighting from its updates. */
  private readonly seen = new Map<string, AcpToolCall["status"]>();
  private readonly shells = new Map<string, Shell>();
  /** Open one-shot timers, callId → duration, oldest first. */
  private readonly timers = new Map<string, number>();
  private readonly crons = new Set<string>();
  /** The open tasks, for `background_tasks` snapshots. */
  private readonly tasks = new Map<string, { kind: TaskKind; description?: string }>();
  /** What finished last ("background_task" or "cron"), until a self turn reads it or a user turn starts. */
  private wake: string | undefined;

  constructor(private readonly now: () => number = Date.now) {
    this.subagents = new AgySubagents(now);
  }

  onTool(call: AcpToolCall, _parentCallId: string | undefined): HarnessEvent[] {
    const id = call.toolCallId;
    const first = !this.seen.has(id);
    const prev = this.seen.get(id);
    const ended = call.status === "completed" || call.status === "failed";
    const input = asInput(call.rawInput);
    // A child's own shells and timers hold the child, not this session's prompt.
    const child = splitAgyCallId(id) !== undefined;
    const events: HarnessEvent[] = [];
    switch (call.name) {
      case "run_command":
        if (!child) events.push(...this.shell(id, call.status, prev, first, input));
        break;
      case "schedule":
        if (!child) events.push(...this.schedule(id, call.status, first, input));
        break;
      case "invoke_subagent":
        if (call.status === "failed") this.subagents.invokeFailed(id);
        else events.push(...this.subagents.invoke(id, call.rawInput));
        break;
      case "manage_subagents":
        if (call.status === "completed")
          events.push(...this.subagents.kill(input.Action, input.ConversationIds));
        break;
      case "manage_task":
        if (call.status === "completed" && input.Action === "kill")
          events.push(...this.kill(input));
        break;
      default:
        break;
    }
    if (ended) this.seen.delete(id);
    else this.seen.set(id, call.status);
    events.push(...this.promote(false));
    return this.settle(events);
  }

  onHook(p: HarnessHookPayload): {
    events: HarnessEvent[];
    live: LiveEventBody[];
    ownStop: boolean;
  } {
    const { events, live } = this.subagents.hook(p);
    const ownStop = p.hookEventName === "Stop" && p.conversationId === p.rootConversationId;
    // The agent stopped with them still running: they went to the background.
    events.push(...this.promote(ownStop));
    return { events: this.settle(events), live, ownStop };
  }

  waitState(): { holds: boolean; event?: Extract<HarnessEvent, { type: "waiting" }> } {
    const shell = [...this.shells.values()].some((s) => s.started && !s.daemon);
    if (this.subagents.holds())
      return { holds: true, event: { type: "waiting", reason: "subagents" } };
    const timer = [...this.timers.values()].at(-1);
    if (timer !== undefined)
      return { holds: true, event: { type: "waiting", reason: "sleep", durationMs: timer } };
    return { holds: shell };
  }

  /** Read once per self turn: consumed, so the next self turn never inherits a stale origin. */
  wakeOrigin(): string | undefined {
    const wake = this.wake;
    this.wake = undefined;
    return wake;
  }

  /** A user turn starts: what finished before it was seen in that turn, and woke nothing. */
  turnStarted(self: boolean): void {
    if (!self) this.wake = undefined;
    this.subagents.turnStarted();
  }

  onStop(): HarnessEvent[] {
    const events: HarnessEvent[] = [];
    for (const [id, s] of this.shells)
      if (s.started)
        events.push({
          type: "background_task_finished",
          taskId: id,
          outcome: "stopped",
          summary: "",
        });
    this.shells.clear();
    this.timers.clear();
    events.push(...this.subagents.stopAll());
    for (const cronId of this.crons) events.push({ type: "cron_deleted", cronId });
    this.crons.clear();
    return this.settle(events);
  }

  parentOf(childConversationId: string): string | undefined {
    return this.subagents.parentOf(childConversationId);
  }

  private shell(
    id: string,
    status: AcpToolCall["status"],
    prev: AcpToolCall["status"],
    first: boolean,
    input: Input,
  ): HarnessEvent[] {
    const ended = status === "completed" || status === "failed";
    const known = this.shells.get(id);
    if (!known) {
      const daemon = input.IsDaemon === true;
      const wait = typeof input.WaitMsBeforeAsync === "number" ? input.WaitMsBeforeAsync : 0;
      if (!first || ended || (!daemon && wait <= 0)) return [];
      const s: Shell = {
        command: typeof input.CommandLine === "string" ? input.CommandLine : "",
        daemon,
        started: false,
      };
      if (wait > 0) s.thresholdMs = wait;
      if (status === "in_progress") s.runningSince = this.now();
      this.shells.set(id, s);
      return [];
    }
    if (ended) {
      this.shells.delete(id);
      // Ended before it went to the background: a foreground call, no task.
      if (!known.started) return [];
      return [
        {
          type: "background_task_finished",
          taskId: id,
          outcome: status === "completed" ? "completed" : "failed",
          summary: "",
        },
      ];
    }
    if (status === "in_progress" && prev !== "in_progress") known.runningSince = this.now();
    return [];
  }

  /** Starts the shells that went to the background: past their threshold, or all of them at the agent's own Stop. */
  private promote(all: boolean): HarnessEvent[] {
    const out: HarnessEvent[] = [];
    const now = this.now();
    for (const [id, s] of this.shells) {
      if (s.started) continue;
      const past =
        s.runningSince !== undefined &&
        s.thresholdMs !== undefined &&
        now - s.runningSince >= s.thresholdMs;
      if (!all && !past) continue;
      s.started = true;
      out.push({
        type: "background_task_started",
        taskId: id,
        callId: id,
        kind: "shell",
        command: s.command,
        ...(s.daemon ? { monitor: { persistent: true } } : {}),
      });
    }
    return out;
  }

  private schedule(
    id: string,
    status: AcpToolCall["status"],
    first: boolean,
    input: Input,
  ): HarnessEvent[] {
    const ended = status === "completed" || status === "failed";
    if (ended) {
      const timer = this.timers.delete(id);
      const cron = this.crons.delete(id);
      if ((timer || cron) && status === "completed") this.wake = "cron";
      return cron ? [{ type: "cron_deleted", cronId: id }] : [];
    }
    if (!first) return [];
    if (typeof input.CronExpression === "string") {
      this.crons.add(id);
      return [
        {
          type: "cron_created",
          cronId: id,
          recurring: input.MaxIterations !== 1,
          humanSchedule: input.CronExpression,
          nextFireAt: nextFireAt(input.CronExpression, this.now()),
        },
      ];
    }
    if (typeof input.DurationSeconds === "number")
      this.timers.set(id, input.DurationSeconds * 1000);
    return [];
  }

  /** `manage_task kill`: the shell it names (by its call id) ends `stopped`. */
  private kill(input: Input): HarnessEvent[] {
    const out: HarnessEvent[] = [];
    for (const name of stringsOf(input)) {
      const s = this.shells.get(name);
      if (!s) continue;
      this.shells.delete(name);
      if (s.started)
        out.push({
          type: "background_task_finished",
          taskId: name,
          outcome: "stopped",
          summary: "",
        });
    }
    return out;
  }

  /** Keeps the open-task list, notes what finished last, and appends a snapshot after any start or finish. */
  private settle(events: HarnessEvent[]): HarnessEvent[] {
    let changed = false;
    for (const e of events) {
      if (e.type === "background_task_started") {
        this.tasks.set(e.taskId, {
          kind: e.kind,
          ...(e.kind === "agent" && e.description !== undefined
            ? { description: e.description }
            : {}),
        });
        changed = true;
      } else if (e.type === "background_task_finished") {
        this.tasks.delete(e.taskId);
        if (e.outcome !== "stopped") this.wake = "background_task";
        changed = true;
      }
    }
    if (changed)
      events.push({
        type: "background_tasks",
        tasks: [...this.tasks].map(([taskId, t]) => ({ taskId, ...t })),
      });
    return events;
  }
}
