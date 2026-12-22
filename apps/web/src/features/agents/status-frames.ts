import type { AgentDetail, AgentSummary, ServerMessage, TaskEnded } from "@brownie/shared";
import type { QueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { agentConfigQueryOptions } from "@/features/config/api";
import { runningQueryKey } from "@/features/session/api";
import { sessionsQueryKey } from "@/features/sessions/api";

/** A hidden tab pauses requestAnimationFrame, so frames flush on a timer there. */
const HIDDEN_FLUSH_MS = 100;

type StatusFrame = Extract<ServerMessage, { type: "agent_status" | "supervisor" }>;
type AgentStatusFrame = Extract<ServerMessage, { type: "agent_status" }>;

let queue: StatusFrame[] = [];
let client: QueryClient | null = null;
let cancelScheduled: (() => void) | null = null;

type EndedListener = { agent: string; onEnded: (e: TaskEnded[]) => void };
/** Every mounted `useTaskEnded`. Module-level: a frame reaches each listener, nothing is stored. */
const endedListeners = new Set<EndedListener>();

/** Calls back with each `agent_status` frame's `ended` for this agent, as the frame is folded: a frame
 *  coalesced over by a later one still delivers its `ended`. */
export function useTaskEnded(agentRef: string, onEnded: (e: TaskEnded[]) => void): void {
  useEffect(() => {
    const listener: EndedListener = { agent: agentRef, onEnded };
    endedListeners.add(listener);
    return () => {
      endedListeners.delete(listener);
    };
  }, [agentRef, onEnded]);
}

/** Queue an `agent_status` or `supervisor` frame (anything else is ignored) and schedule one flush:
 *  every frame that arrives before it is folded into the caches in a single pass. */
export function enqueueStatusFrame(qc: QueryClient, m: ServerMessage): void {
  if (m.type !== "agent_status" && m.type !== "supervisor") return;
  if (client && client !== qc) flushStatusFrames();
  client = qc;
  queue.push(m);
  if (cancelScheduled) return;
  // The timer kind is picked when the first frame arrives; `visibilitychange` covers a tab that is
  // hidden or shown in between.
  if (document.hidden) {
    const t = setTimeout(flushStatusFrames, HIDDEN_FLUSH_MS);
    cancelScheduled = () => clearTimeout(t);
  } else {
    const id = requestAnimationFrame(flushStatusFrames);
    cancelScheduled = () => cancelAnimationFrame(id);
  }
}

/** Apply everything queued now (tests, and the tab becoming visible or hidden). */
export function flushStatusFrames(): void {
  cancelScheduled?.();
  cancelScheduled = null;
  const frames = queue;
  const qc = client;
  queue = [];
  if (qc && frames.length > 0) applyStatusFrames(qc, frames);
}

/** Flush at once when visibility changes, and on teardown (an effect re-run for the same client must
 *  not lose the pending frames; on a real unmount the write is harmless). Returns the cleanup. */
export function installStatusFrameFlush(): () => void {
  document.addEventListener("visibilitychange", flushStatusFrames);
  return () => {
    document.removeEventListener("visibilitychange", flushStatusFrames);
    flushStatusFrames();
    client = null;
  };
}

function patchOf(m: AgentStatusFrame) {
  return {
    status: m.status,
    turnOpen: m.turnOpen,
    // A frame without lastError clears it: the server omits the field once the error is gone.
    lastError: m.lastError,
    restartPending: m.restartPending,
    restartWaitingOn: m.restartWaitingOn,
    // A frame without the list clears it (absent means no pending restart, I2 §7.3).
    restartChanges: m.restartChanges,
    // A frame without the background clears it (no tasks, no crons).
    background: m.background ?? { tasks: [], crons: 0 },
    // The live crons and a pending Stop crons (a frame without them means none).
    crons: m.crons ?? [],
    stopCronsPending: m.stopCronsPending ?? false,
    rateLimitedUntil: m.rateLimitedUntil,
    rateLimitExact: m.rateLimitExact,
    runnerOff: m.runnerOff,
    // A frame without a pending move clears it (absent means none).
    pendingMove: m.pendingMove ?? null,
    errorKind: m.errorKind,
    image: m.image,
    pulling: m.pulling,
    // A frame without a takeover clears it (absent means none).
    takeover: m.takeover ?? null,
    // A frame without a handoff request clears it (absent means none).
    handoff: m.handoff ?? null,
    // A frame without a browser clears it (absent means none: archiving drops it server-side).
    browser: m.browser ?? null,
  };
}
type Patch = ReturnType<typeof patchOf>;

/** Absent and null both mean none (a summary without a takeover against a frame's `null`), so neither
 *  makes a new agent: a frame that changes nothing must keep the object the header and crons read. */
const same = (a: unknown, b: unknown) =>
  Object.is(a, b) || (a == null && b == null) || JSON.stringify(a) === JSON.stringify(b);
/** The agent with the patch applied; the same object when nothing in it changes. */
function patched<T extends object>(a: T, p: Patch): T {
  const cur = a as Record<string, unknown>;
  for (const k of Object.keys(p) as (keyof Patch)[]) if (!same(cur[k], p[k])) return { ...a, ...p };
  return a;
}

/** Fold a batch of frames into the caches: the last `agent_status` per ref wins, the lists are
 *  written once, `["agents"]` is invalidated at most once, and the newest `supervisor` frame sets the
 *  running count. */
export function applyStatusFrames(qc: QueryClient, frames: ServerMessage[]): void {
  const patches = new Map<string, Patch>();
  let supervisor: Extract<ServerMessage, { type: "supervisor" }> | undefined;
  for (const m of frames) {
    if (m.type === "agent_status") {
      // Before the dedupe: a frame that a later one for the same agent overwrites still delivers its `ended`.
      if (m.ended && m.ended.length > 0)
        for (const l of endedListeners) if (l.agent === m.agent) l.onEnded(m.ended);
      patches.set(m.agent, patchOf(m));
    } else if (m.type === "supervisor") supervisor = m;
  }
  if (supervisor) qc.setQueryData(runningQueryKey, { count: supervisor.running });
  if (patches.size === 0) return;

  // Lists are keyed by the archived filter (["agents", "exclude"] ...): read them once, before the
  // write, so "entering terminated" is judged against the state before the batch.
  const before = new Map<string, AgentSummary[]>();
  for (const [, l] of qc.getQueriesData<AgentSummary[]>({ queryKey: ["agents"] }))
    for (const a of l ?? [])
      if (patches.has(a.ref)) before.set(a.ref, [...(before.get(a.ref) ?? []), a]);

  let invalidateLists = false;
  for (const [ref, p] of patches) {
    const rows = before.get(ref);
    if (!rows)
      invalidateLists = true; // not cached yet (frame beat the fetch, or a new agent)
    // Entering terminated moves it from the Active list to the Ended one: refetch both, once.
    else if (p.status === "terminated" && rows.some((a) => a.status !== "terminated"))
      invalidateLists = true;
  }
  if (before.size > 0)
    qc.setQueriesData<AgentSummary[]>({ queryKey: ["agents"] }, (l) => {
      if (!l) return l;
      let out: AgentSummary[] | undefined;
      l.forEach((a, i) => {
        const p = patches.get(a.ref);
        const next = p ? patched(a, p) : a;
        if (next === a) return;
        out ??= [...l];
        out[i] = next;
      });
      return out ?? l;
    });

  for (const [ref, p] of patches) {
    if (qc.getQueryData<AgentDetail>(["agent", ref])) {
      qc.setQueryData<AgentDetail>(["agent", ref], (d) =>
        d ? { ...d, agent: patched(d.agent, p) } : d,
      );
    } else {
      void qc.invalidateQueries({ queryKey: ["agent", ref] });
    }
  }
  if (invalidateLists) void qc.invalidateQueries({ queryKey: ["agents"] });
  // A session's status or activity changed: its parent's Sessions section refetches (only a mounted one fetches).
  const parents = new Set<string>();
  for (const rows of before.values())
    for (const a of rows) if (a.session) parents.add(a.session.parentRef);
  if (invalidateLists) void qc.invalidateQueries({ queryKey: ["sessions"] });
  else for (const p of parents) void qc.invalidateQueries({ queryKey: sessionsQueryKey(p) });
  for (const [ref, p] of patches) refreshConfigStatus(qc, ref, p);
}

/**
 * An open Configuration page's status line (spec §13.3) follows the agent's restarts: a restart requested, applied or
 * dropped. While the line shows, every frame for the agent refetches it (a restart's exit and relaunch end
 * "Changes apply at next start" too); while it doesn't, only a newly pending restart does. Only a mounted page fetches.
 */
function refreshConfigStatus(qc: QueryClient, ref: string, p: Patch): void {
  const { queryKey } = agentConfigQueryOptions(ref);
  const config = qc.getQueryData(queryKey);
  if (!config || (config.status === null && !p.restartPending)) return;
  void qc.invalidateQueries({ queryKey, exact: true });
}
