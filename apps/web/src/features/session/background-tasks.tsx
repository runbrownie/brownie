import { type AgentSummary, backgroundNoun } from "@brownie/shared";
import { CircleAlert, CircleStop } from "lucide-react";
import { type RefObject, useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Drawer, DrawerContent } from "@/components/ui/drawer";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { Spinner } from "@/components/ui/spinner";
import { useIsMobile } from "@/hooks/use-mobile";
import { postInterrupt } from "./api";
import { BackgroundTaskRow } from "./background-task-row";
import { type BackgroundRow, useBackgroundRows } from "./use-background-rows";

/** The title's id: the popover container's `aria-labelledby` points here. */
export const backgroundTitleId = (agentRef: string) => `background-tasks-title-${agentRef}`;

/**
 * The body of the background tasks popover (spec §5.2, §5.4): a pinned title, the rows in a scroll
 * container, and a pinned footer. The one live region announces "Nothing in flight now" when the last
 * row ends; nothing else in the panel is live.
 */
export function BackgroundTasksPanel({
  agent,
  rows,
  allEnded,
  stopAll,
  onNavigate,
}: {
  agent: AgentSummary;
  rows: BackgroundRow[];
  allEnded: boolean;
  /** "Stop all background work"'s state, kept by the container: it outlives the panel closing. */
  stopAll: StopAll;
  /** A row's "View in session" navigated: the popover closes. */
  onNavigate?: () => void;
}) {
  const handle = `@${agent.handle}`;
  const tasks = rows.map((r) => r.task);
  const base = allEnded
    ? "Nothing in flight now"
    : agent.status === "waiting"
      ? `What ${handle} is waiting on`
      : "Running in background";
  // Ten or more tasks: the title repeats the counts.
  const title = !allEnded && rows.length >= 10 ? `${base} · ${backgroundNoun(tasks)}` : base;
  const crons = agent.background.crons;
  return (
    <div className="flex min-w-0 flex-col">
      <h2
        id={backgroundTitleId(agent.ref)}
        className="px-1 pb-2 text-[0.8125rem] leading-[1.125rem] font-medium text-foreground"
      >
        {title}
      </h2>
      <div className="max-h-[min(24rem,60svh)] overflow-y-auto overscroll-contain border-y">
        {rows.map((r) => (
          <BackgroundTaskRow
            key={r.task.taskId}
            task={r.task}
            agentRef={agent.ref}
            ended={r.ended}
            live={r.live}
            onNavigate={onNavigate}
          />
        ))}
      </div>
      <div className="flex flex-col gap-0.5 px-1 pt-2 text-[0.8125rem] leading-[1.125rem] text-muted-foreground">
        {!allEnded && (
          <p>{`Each one wakes ${handle} when it finishes. Servers keep running until stopped.`}</p>
        )}
        {crons > 0 && <p>{`Also kept awake by ${crons} ${crons === 1 ? "cron" : "crons"}.`}</p>}
      </div>
      {/* No per-task stop (spec §4): one action stops it all, with or without an open turn. */}
      {!allEnded &&
        agent.harnessCapabilities?.backgroundTasks === true &&
        agent.harnessCapabilities.stopTask === false && <StopAllBackground {...stopAll} />}
      <p role="status" aria-live="polite" className="sr-only">
        {allEnded ? "Nothing in flight now" : ""}
      </p>
    </div>
  );
}

/** The popover action's copy (spec §16, CPO, final). */
const STOP_ALL = {
  action: "Stop all background work",
  note: "Stops its subagents, commands and timers, including servers it started.",
  stopping: "Stopping…",
  failed: "Couldn't stop background work. Try again.",
} as const;

/** An accepted stop that ended nothing by then can be tried again (Stop's own fallback, U3 §6.1). */
const STOP_FALLBACK_MS = 10_000;

export type StopAll = { phase: "idle" | "stopping" | "failed"; stop(): void };

/**
 * "Stop all background work"'s state (spec §4, §16): one click, no confirm, like Stop. It sends the interrupt, which
 * for a harness with no `stop_task` cancels the session's work (`session/cancel`). It is "stopping" until the tasks end
 * (the panel then drops the action) or the fallback passes, "failed" when the request failed. Kept by the container, so
 * closing and reopening the popover while it stops can't send a second interrupt.
 */
export function useStopAll(agentRef: string, inFlight: boolean): StopAll {
  const [phase, setPhase] = useState<StopAll["phase"]>("idle");
  const stopping = phase === "stopping";
  // Everything ended: the next work starts with the action fresh.
  useEffect(() => {
    if (!inFlight) setPhase("idle");
  }, [inFlight]);
  useEffect(() => {
    if (!stopping) return;
    const t = setTimeout(() => setPhase((p) => (p === "stopping" ? "idle" : p)), STOP_FALLBACK_MS);
    return () => clearTimeout(t);
  }, [stopping]);
  const stop = useCallback(() => {
    if (stopping) return;
    setPhase("stopping");
    postInterrupt(agentRef).catch(() => setPhase("failed"));
  }, [agentRef, stopping]);
  return { phase, stop };
}

/** The action: "Stopping…" with a spinner while it stops; a failure is a crimson line under it. */
function StopAllBackground({ phase, stop }: StopAll) {
  const stopping = phase === "stopping";
  return (
    <div className="flex flex-col items-start gap-1 px-1 pt-2 text-[0.8125rem] leading-[1.125rem]">
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-disabled={stopping}
        aria-busy={stopping || undefined}
        onClick={stop}
      >
        {stopping ? <Spinner /> : <CircleStop aria-hidden="true" />}
        {stopping ? STOP_ALL.stopping : STOP_ALL.action}
      </Button>
      <p className="text-muted-foreground">{STOP_ALL.note}</p>
      {phase === "failed" && (
        <p role="alert" className="flex items-center gap-1.5 text-destructive">
          <CircleAlert aria-hidden="true" className="size-3.5 shrink-0" />
          {STOP_ALL.failed}
        </p>
      )}
    </div>
  );
}

const visible = (el: HTMLElement | null): el is HTMLElement =>
  !!el?.isConnected && (typeof el.checkVisibility !== "function" || el.checkVisibility());

/** Where focus goes when the container closes: the trigger, else the header's details toggle (the
 *  trigger is gone or hidden, or the agent was terminated and it left). */
function returnFocus(e: Event, trigger: RefObject<HTMLElement | null>, fallbackId: string) {
  e.preventDefault();
  const next = [trigger.current, document.getElementById(fallbackId)].find(visible);
  next?.focus();
}

/**
 * The container (spec §5.2): a Popover from md up, a bottom Drawer below. There's one controlled
 * `open`, set by the one trigger in the header (the badge, with the tasks line). The popover anchors to
 * the whole header (`anchor`), so it drops just below the 48px bar at any text size and never covers the
 * header's controls; its transform origin is therefore the header's, not the trigger's. A press on the
 * trigger while open is the trigger's own toggle, not an outside dismiss.
 */
export function BackgroundTasks({
  agent,
  open,
  onOpenChange,
  trigger,
  anchor,
  fallbackFocusId,
}: {
  agent: AgentSummary;
  open: boolean;
  onOpenChange(open: boolean): void;
  trigger: RefObject<HTMLElement | null>;
  anchor: RefObject<HTMLElement | null>;
  fallbackFocusId: string;
}) {
  const mobile = useIsMobile();
  const { rows, allEnded } = useBackgroundRows(agent.background, agent.ref, open);
  const onNavigate = useCallback(() => onOpenChange(false), [onOpenChange]);
  const stopAll = useStopAll(agent.ref, agent.background.tasks.length > 0);
  const panel = (
    <BackgroundTasksPanel
      agent={agent}
      rows={rows}
      allEnded={allEnded}
      stopAll={stopAll}
      onNavigate={onNavigate}
    />
  );
  const labelledBy = backgroundTitleId(agent.ref);
  if (mobile)
    return (
      <Drawer open={open} onOpenChange={onOpenChange}>
        <DrawerContent
          role="dialog"
          aria-labelledby={labelledBy}
          aria-describedby={undefined}
          onCloseAutoFocus={(e) => returnFocus(e, trigger, fallbackFocusId)}
          className="max-h-[85svh] px-3 pb-[max(1rem,var(--safe-bottom))]"
        >
          {panel}
        </DrawerContent>
      </Drawer>
    );
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverAnchor virtualRef={anchor as RefObject<HTMLElement>} />
      <PopoverContent
        align="start"
        sideOffset={4}
        role="dialog"
        aria-labelledby={labelledBy}
        collisionPadding={8}
        onInteractOutside={(e) => {
          if ((e.target as Element | null)?.closest?.("[data-background-trigger]"))
            e.preventDefault();
        }}
        onCloseAutoFocus={(e) => returnFocus(e, trigger, fallbackFocusId)}
        className="w-[min(24rem,calc(100vw-2rem))] gap-0 p-2"
      >
        {panel}
      </PopoverContent>
    </Popover>
  );
}
