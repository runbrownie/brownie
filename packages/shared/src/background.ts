import { z } from "zod";

/** What a background task is, as the UI words it: a subagent, a shell command, a monitor, or anything else. */
export const taskKindSchema = z.enum(["agent", "shell", "monitor", "other"]);
export type TaskKind = z.infer<typeof taskKindSchema>;

const TASK_NOUN: Record<TaskKind, [singular: string, plural: string]> = {
  agent: ["subagent", "subagents"],
  shell: ["shell", "shells"],
  monitor: ["monitor", "monitors"],
  other: ["task", "tasks"],
};

export const backgroundTaskSchema = z.object({
  taskId: z.string(),
  kind: taskKindSchema,
  description: z.string(),
  startedAt: z.string(),
  callId: z.string().optional(),
  eventSeq: z.number().int().nonnegative().optional(),
  command: z.string().optional(),
  commandRedacted: z.literal(true).optional(),
  persistent: z.literal(true).optional(),
  endsBy: z.string().optional(),
  subagentType: z.string().optional(),
  progress: z
    .object({
      toolUses: z.number(),
      /** Absent when the harness reports none per subagent (Antigravity). */
      tokens: z.number().optional(),
      lastTool: z.string().optional(),
    })
    .optional(),
});
export type BackgroundTask = z.infer<typeof backgroundTaskSchema>;

/** An agent's open background work: its tasks and its live in-session crons. */
export const backgroundSchema = z.object({
  tasks: z.array(backgroundTaskSchema),
  crons: z.number().int().nonnegative(),
});
export type Background = z.infer<typeof backgroundSchema>;

export const taskEndedSchema = z.object({
  taskId: z.string(),
  outcome: z.enum(["completed", "failed", "stopped"]),
  at: z.string(),
});
export type TaskEnded = z.infer<typeof taskEndedSchema>;

/** "1 subagent, 2 shells, 1 monitor, 1 task": each kind present, in that order; "" for none. */
export function backgroundCounts(tasks: readonly Pick<BackgroundTask, "kind">[]): string {
  return taskKindSchema.options
    .map((kind) => {
      const n = tasks.filter((t) => t.kind === kind).length;
      if (n === 0) return null;
      const [singular, plural] = TASK_NOUN[kind];
      return `${n} ${n === 1 ? singular : plural}`;
    })
    .filter((part) => part !== null)
    .join(", ");
}

/** "2 shells" when every task is one kind, otherwise "3 tasks". */
export function backgroundNoun(tasks: readonly Pick<BackgroundTask, "kind">[]): string {
  const kinds = new Set(tasks.map((t) => t.kind));
  const [kind] = kinds;
  if (kinds.size === 1 && kind !== undefined) {
    const n = tasks.length;
    const [singular, plural] = TASK_NOUN[kind];
    return `${n} ${n === 1 ? singular : plural}`;
  }
  return `${tasks.length} tasks`;
}

const MONITOR_DEFAULT_MS = 5 * 60 * 1000;
const MONITOR_MAX_MS = 60 * 60 * 1000;

/** When a monitor stops: never (persistent), or at its timeout (five minutes by default, at most an hour). */
export function monitorEnd(
  input: { persistent?: unknown; timeout_ms?: unknown },
  startedAt: number,
): { persistent: true } | { endsBy: string } {
  if (input.persistent === true) return { persistent: true };
  const requested = typeof input.timeout_ms === "number" ? input.timeout_ms : Number.NaN;
  const timeout =
    Number.isFinite(requested) && requested > 0
      ? Math.min(requested, MONITOR_MAX_MS)
      : MONITOR_DEFAULT_MS;
  return { endsBy: new Date(startedAt + timeout).toISOString() };
}

/**
 * A websocket URL without its credentials, query or fragment, for display.
 * `redacted` says something was removed. An unparsable URL is dropped entirely, never echoed.
 */
export function redactWsUrl(url: string): { url: string; redacted: boolean } {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { url: "", redacted: true };
  }
  const redacted =
    parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "";
  return { url: `${parsed.protocol}//${parsed.host}${parsed.pathname}`, redacted };
}
