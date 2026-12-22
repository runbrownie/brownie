import { type AgentSummary, backgroundCounts } from "@brownie/shared";
import { mentionOf } from "@brownie/shared/mentions";
import { useQuery } from "@tanstack/react-query";
import { Lock, PanelRight } from "lucide-react";
import {
  type KeyboardEvent,
  type MouseEvent,
  memo,
  type ReactNode,
  useCallback,
  useRef,
  useState,
} from "react";
import { AgentAvatar } from "@/components/agent-avatar";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { AgentMenu } from "@/features/agents/agent-menu";
import { AgentName } from "@/features/agents/agent-tree";
import { FullAccessBadge, useFullAccessLabel } from "@/features/agents/sandbox-risk";
import { useRunnerNotice } from "@/features/runners/runner-notice";
import {
  AGENT_DETAILS_ID,
  AGENT_DETAILS_TOGGLE_ID,
  type AgentDetailsPanel,
} from "@/features/session/agent-details";
import { BackgroundTasks } from "@/features/session/background-tasks";
import {
  BrowserLine,
  backgroundHead,
  backgroundSrCounts,
  canPin,
  type LiveFact,
  LiveLine,
  liveFact,
  PinButton,
  type PinOutcome,
  TasksLineText,
} from "@/features/session/live-line";
import { RecoveryActions } from "@/features/session/recovery-actions";
import { RestartNowButton } from "@/features/session/restart-now-button";
import {
  ArchivedBadge,
  ENDED_LABEL,
  type Holder,
  holderOf,
  StatusBadge,
  StatusBadgeTrigger,
  statusLabel,
} from "@/features/session/status-badge";
import type { StopCrons } from "@/features/session/stop-crons";
import { sessionOf, sessionTooltip } from "@/features/sessions/copy";
import { displayLabel } from "@/features/sessions/label";
import { EndButton, NewSessionButton } from "@/features/sessions/session-button";
import { SessionMark } from "@/features/sessions/session-glyph";
import { useViewportOptional } from "@/features/viewport/viewport-context";
import { sessionQueryOptions } from "@/lib/session";
import { cn } from "@/lib/utils";
import { isTerminated } from "./is-terminated";
import { useAgent, useEndedAgent, useHandle } from "./use-agent-index";
import type { AgentView } from "./view-memory";
import { hasThreeViews, ViewNav, ViewSwitch } from "./view-switch";

const VIEW_TITLE: Record<AgentView, string> = {
  chat: "Chat",
  session: "Session",
  browser: "Browser",
};

/** The header both views share (U3 §11.4, M1): memoized on the agent and stable handlers, so a live
 *  frame, a chat refetch or a `?event=` change (none of which touch these props) never re-renders it. */
const toUserRef = (s: { user: { ref: string } } | null) => s?.user.ref;
const toChiefRef = (s: { user: { chiefOfStaff: { ref: string } | null } } | null) =>
  s?.user.chiefOfStaff?.ref;

export const AgentHeader = memo(function AgentHeader({
  agent,
  view,
  panel,
  stop,
  onPinOutcome,
  onAgent,
  onTerminateStart,
  onTerminated,
  onLifecycle,
}: {
  agent: AgentSummary;
  view: AgentView;
  panel: AgentDetailsPanel;
  stop: StopCrons;
  onPinOutcome(o: PinOutcome | undefined): void;
  onAgent(a: AgentSummary): void;
  onTerminateStart(): void;
  onTerminated(a: AgentSummary, ok: boolean): void;
  /** Archive, its Undo, or Restore from the menu: the agent refetches. */
  onLifecycle(): void;
}) {
  const selfRef = useQuery({ ...sessionQueryOptions, select: toUserRef }).data;
  const ownChief = useQuery({ ...sessionQueryOptions, select: toChiefRef }).data === agent.ref;
  const holder = holderOf(agent.takeover, selfRef ? mentionOf(selfRef) : undefined);
  const archived = agent.archivedAt !== null;
  const runnerNotice = useRunnerNotice(agent);
  const fact = liveFact(agent, { now: new Date(), runner: runnerNotice });
  // One popover, one trigger (the badge, which carries the tasks line from 640px). It is open for one
  // agent: the header isn't remounted when the route's agent changes, and the next agent starts closed.
  const [openFor, setOpenFor] = useState<string | null>(null);
  const open = openFor === agent.ref;
  const setOpen = useCallback((o: boolean) => setOpenFor(o ? agent.ref : null), [agent.ref]);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const headerRef = useRef<HTMLElement>(null);
  const terminated = isTerminated(agent);
  // A terminated agent's trigger is gone: it closes (focus goes to the header's details toggle).
  if (open && terminated) setOpen(false);
  const triggered = !terminated && (agent.background.tasks.length > 0 || open);
  const tasks = agent.background.tasks;
  const triggerTitle =
    tasks.length === 0
      ? undefined
      : fact?.kind === "tasks"
        ? fact.text
        : backgroundHead(agent.status, backgroundCounts(tasks));
  // Both sizes only when they differ (rate-limited carries its reset time in the long one).
  const longLabel = statusLabel(agent.status, "long", { ...agent, holder });
  // Outside the Browser view the live line of a Paused agent names who has the browser: the badge stays short
  // beside it. An error or a pending restart is the line's fact instead, with the badge it always had.
  const browserLine = holder !== undefined && view !== "browser" && browserFirst(agent, fact);
  const sameLabel = browserLine || longLabel === statusLabel(agent.status, "short", agent);
  // With the three views the header is full: the long label ("Paused · Ada Lovelace has its browser")
  // shows only from a 60rem header (1280px with Agent details closed), and even there it may truncate,
  // its full text in a title, rather than paint over the view switch.
  const threeViews = hasThreeViews(agent, view);
  // An ended session is archived, and its badge says so (design §5.4); a plain archived agent keeps its status.
  const endedSession = agent.kind === "session" && archived && !terminated;
  // A session nobody has written to yet has no state worth a badge (M9): "Hibernated" would only puzzle. It has no first
  // message and is asleep; the badge arrives with its first turn.
  const neverStarted =
    agent.kind === "session" &&
    !archived &&
    agent.status === "hibernated" &&
    agent.session?.firstLine === "";
  const label = displayLabel(agent);
  const badges = endedSession ? (
    <ArchivedBadge label={ENDED_LABEL} />
  ) : sameLabel ? (
    <StatusBadge status={agent.status} size="short" />
  ) : (
    <>
      <span
        className={threeViews ? "flex min-w-0 @max-[60rem]:hidden" : "max-md:hidden"}
        title={threeViews ? longLabel : undefined}
      >
        <StatusBadge
          status={agent.status}
          rateLimitedUntil={agent.rateLimitedUntil}
          rateLimitExact={agent.rateLimitExact}
          holder={holder}
          size="long"
          {...(threeViews ? { className: "min-w-0 shrink", labelClassName: "truncate" } : {})}
        />
      </span>
      <span className={threeViews ? "@min-[60rem]:hidden" : "md:hidden"}>
        <StatusBadge status={agent.status} size="short" />
      </span>
    </>
  );
  // A third header action (Restart / Start a new session, or Pin) beside Agent details and ⋯, each a 40px box on
  // touch: below a 22rem header the avatar gives way so the row stays one line. 22rem is 352px at 100% text and
  // 704px at 200%: a phone at either. The view switch, Configure and the details toggle give way earlier (see
  // AgentActions).
  const actionsMenu = (
    <AgentMenu
      agent={agent}
      context="session"
      stop={stop}
      onOpenDetails={() => panel.setOpen(true)}
      detailsTakeFocus={panel.mode !== "inflow"}
      onTerminateStart={onTerminateStart}
      onTerminated={onTerminated}
      onLifecycle={onLifecycle}
      viewSwitch={view}
    />
  );
  return (
    <PageHeader
      title={label}
      titleFromData
      leading={
        <span data-header-avatar className={"contents @max-[22rem]:hidden"}>
          <AgentAvatar
            agentRef={agent.ref}
            avatarVersion={agent.avatarVersion}
            color={agent.color}
            size={24}
          />
        </span>
      }
      heading={<AgentName agent={agent} />}
      // The title keeps 12ch (and a 4rem floor) before the badges give way; a Chief of Staff's short name keeps its
      // own width instead, so its lock sits right after the name (design §5.3), not out by the status.
      titleClassName={cn(
        "max-w-[45%]",
        ownChief && agent.displayName.length < 12 ? "min-w-0 shrink-0" : "min-w-[12ch]",
      )}
      headerRef={headerRef}
      documentTitle={`${neverStarted ? "" : `${endedSession ? ENDED_LABEL : statusLabel(agent.status, "short")} · `}${label} · ${VIEW_TITLE[view]}`}
      meta={
        <>
          {ownChief && <ChiefLock />}
          {agent.kind === "session" && agent.session && (
            <SessionTag parentRef={agent.session.parentRef} />
          )}
          {neverStarted ? null : triggered ? (
            <StatusBadgeTrigger
              ref={triggerRef}
              open={open}
              onToggle={() => setOpen(!open)}
              title={triggerTitle}
              counts={backgroundSrCounts(agent)}
              line={fact?.kind === "tasks" ? <TasksLineText fact={fact} /> : undefined}
            >
              {badges}
            </StatusBadgeTrigger>
          ) : (
            // The short badge never shrinks; from 60rem the long one may, its words truncating.
            <span
              className={
                threeViews ? "flex shrink-0 @min-[60rem]:min-w-0 @min-[60rem]:shrink" : "shrink-0"
              }
            >
              {badges}
            </span>
          )}
          <FullAccessSubtitle agent={agent} />
          <HeaderLiveLine
            agentRef={agent.ref}
            view={view}
            fact={fact}
            holder={browserFirst(agent, fact) ? holder : undefined}
            pausing={agent.takeover?.phase === "pausing"}
            threeViews={threeViews}
          />
          <BackgroundTasks
            key={agent.ref}
            agent={agent}
            open={open}
            onOpenChange={setOpen}
            trigger={triggerRef}
            anchor={headerRef}
            fallbackFocusId={AGENT_DETAILS_TOGGLE_ID}
          />
          {/* A sibling of the status line, never inside its role="status". */}
          {fact?.kind === "restart" && (
            <RestartNowButton agent={agent} className="shrink-0 max-sm:hidden" />
          )}
        </>
      }
      actions={
        agent.kind === "session" ? (
          <SessionActions
            agent={agent}
            archived={archived}
            panel={panel}
            view={view}
            onLifecycle={onLifecycle}
            actionsMenu={actionsMenu}
          />
        ) : (
          <AgentActions
            agent={agent}
            archived={archived}
            panel={panel}
            view={view}
            onPinOutcome={onPinOutcome}
            onAgent={onAgent}
            actionsMenu={actionsMenu}
          />
        )
      }
    />
  );
});

const LOCK_LABEL = "Only you can message this agent";

/**
 * A header tag's tooltip trigger: keyboard focus opens the tooltip (Radix), Escape closes it, and a tap opens it on
 * touch (the trigger's own click would close it). The trigger is a tab stop with the focus ring.
 */
function useTagTip() {
  const [open, setOpen] = useState(false);
  const trigger = {
    tabIndex: 0,
    onClick: (e: MouseEvent) => {
      e.preventDefault();
      setOpen(true);
    },
    onKeyDown: (e: KeyboardEvent) => {
      if (e.key === "Escape" && open) setOpen(false);
    },
  };
  return { open, setOpen, trigger };
}

/**
 * Design §5.3: your Chief of Staff's 12px muted lock right after its name, saying why nobody else is in its chat. The tooltip shows on
 * hover on fine pointers or keyboard focus; on touch a tap shows it (a 40px hit area), as touch has no hover.
 */
function ChiefLock() {
  const { open, setOpen, trigger } = useTagTip();
  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger asChild>
        <span
          role="img"
          aria-label={LOCK_LABEL}
          data-chief-lock
          // Close to the name it qualifies, set apart from the status that follows.
          className="hit-40 relative ml-1.5 mr-1.5 inline-flex shrink-0 items-center rounded-sm text-muted-foreground"
          {...trigger}
        >
          <Lock aria-hidden="true" className="size-3" />
        </span>
      </TooltipTrigger>
      <TooltipContent>{LOCK_LABEL}</TooltipContent>
    </Tooltip>
  );
}

/**
 * A session's glyph right after its name (design §2.5): an image named "Session of <parent>", the tooltip "Session of
 * @<handle>". On hover on fine pointers or keyboard focus; on touch a tap shows it, as ChiefLock does.
 */
function SessionTag({ parentRef }: { parentRef: string }) {
  const { open, setOpen, trigger } = useTagTip();
  const handle = useHandle(parentRef);
  const live = useAgent(parentRef);
  const ended = useEndedAgent(parentRef);
  const parentName = (live ?? ended)?.displayName ?? `@${handle}`;
  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger asChild>
        {/* The focusable tag is the image itself, named as ChiefLock is; the mark inside is hidden (no image nested
            in an image). */}
        <span
          role="img"
          aria-label={sessionOf(parentName)}
          data-session-tag
          className="hit-40 relative ml-1.5 mr-1.5 inline-flex shrink-0 items-center rounded-sm"
          {...trigger}
        >
          <span aria-hidden="true" className="contents">
            <SessionMark parentName={parentName} />
          </span>
        </span>
      </TooltipTrigger>
      <TooltipContent>{sessionTooltip(handle)}</TooltipContent>
    </Tooltip>
  );
}

/** "Codex · Host ⚠ full access" for a run on a runner that isn't sandboxed and widens access (spec §17.1a): plain Geist, a standing fact. */
function FullAccessSubtitle({ agent }: { agent: AgentSummary }) {
  const label = useFullAccessLabel(agent.harness, agent.runner);
  if (!label) return null;
  return (
    <span className="min-w-0 truncate text-[0.8125rem] text-muted-foreground">
      {label} · <FullAccessBadge inline />
    </span>
  );
}

/**
 * The width budget (T-13 S1), from the controls' rendered widths (Chromium, Geist, 2026-12-15). Container queries see
 * the header's content box: the viewport less the sidebar (240px from 768px), Agent details when open (320px) and the
 * header's padding (32px, 48px from 768px). So 1280px with details open is 672px (42rem), 768px is 480px (30rem).
 *
 * Measured: the 2-view switch 97, the 3-view nav 100 as icons (below 52rem, its own) and 270 labelled, New session 129,
 * End 70, Agent details and ⋯ 32 and 28 (40 each on touch), 8px gaps (4px on touch). Each literal is the smallest
 * quarter-rem past the width where the row first has no overlap in a sweep of viewports (Playwright), with 4px for touch.
 * Configure is not in the bar (design §5.2): it is the ⋯ menu's first item and the Agent details strip's link. The slot
 * holds New session on an agent's own header and End on a session's, and each gives way into ⋯ at its own width.
 * - An agent's New session fits from 528px (33.25rem); with three views it keeps that.
 * - On an agent's header that is Errored (Restart beside it, and a live line from 48rem) New session keeps the earlier,
 *   wider thresholds in `ERRORED`: 44.25rem (and from 52rem to 55rem with three views).
 * - A session's End stays until 35.5rem.
 * - Agent details and the views keep their thresholds (30rem, 36rem with three views), on every header: an agent's, a live
 *   session's and an ended session's (which has only the toggle).
 * Below them the controls give way and the ⋯ menu carries them, so the name keeps its 12ch and the row never pushes the
 * page sideways. A literal per case, for Tailwind.
 */
const GIVE_WAY = {
  details: { two: "@max-[30rem]:hidden", three: "@max-[36rem]:hidden" },
  newSession: { two: "@max-[33.25rem]:hidden", three: "@max-[33.25rem]:hidden" },
  end: { two: "@max-[35.5rem]:hidden", three: "@max-[35.5rem]:hidden" },
} as const;
const ERRORED = {
  newSession: {
    two: "@max-[44.25rem]:hidden",
    three: "@max-[44.25rem]:hidden @min-[52rem]:@max-[55rem]:hidden",
  },
} as const;
const giveWayOf = (
  threeViews: boolean,
  control: keyof typeof GIVE_WAY,
  errored = false,
): string => {
  const table: Record<string, { two: string; three: string }> =
    errored && control in ERRORED ? ERRORED : GIVE_WAY;
  return (table[control] as { two: string; three: string })[threeViews ? "three" : "two"];
};

function AgentActions({
  agent,
  archived,
  panel,
  view,
  actionsMenu,
  onPinOutcome,
  onAgent,
}: {
  agent: AgentSummary;
  archived: boolean;
  panel: AgentDetailsPanel;
  view: AgentView;
  actionsMenu: ReactNode;
  onPinOutcome(o: PinOutcome | undefined): void;
  onAgent(a: AgentSummary): void;
}) {
  // Compact, Stop crons and Terminate are in the ⋯ menu (U2 §8.2), and so is Configure (design §5.2); the header keeps
  // what can't wait (Pin, Restart) and New session. Stop sits in the composer, where the turn is (U3 §6.1, §14). A
  // terminated agent's session is read-only for good.
  const live = !archived && agent.status !== "terminated";
  const threeViews = hasThreeViews(agent, view);
  const giveWay = giveWayOf(threeViews, "details");
  return (
    <>
      {agent.status === "terminated" && canPin(agent) && (
        <PinButton agent={agent} onAgent={onAgent} onOutcome={onPinOutcome} header />
      )}
      {live && <RecoveryActions agent={agent} />}
      {view === "browser" || threeViews ? (
        <ViewNav agentRef={agent.ref} view={view} />
      ) : (
        <ViewSwitch agentRef={agent.ref} view={view} inMenu />
      )}
      {live && agent.sessions && (
        <NewSessionButton
          agent={agent}
          giveWay={giveWayOf(threeViews, "newSession", agent.status === "errored")}
        />
      )}
      <DetailsToggle panel={panel} giveWay={giveWay} />
      {actionsMenu}
    </>
  );
}

/**
 * A session's actions (a variant of AgentActions, not a flag on it): the views, then End on a live session, in the slot
 * New session has on main. An ended session has neither; its notice carries Restore.
 */
function SessionActions({
  agent,
  archived,
  panel,
  view,
  actionsMenu,
  onLifecycle,
}: {
  agent: AgentSummary;
  archived: boolean;
  panel: AgentDetailsPanel;
  view: AgentView;
  actionsMenu: ReactNode;
  onLifecycle(): void;
}) {
  const live = !archived && agent.status !== "terminated";
  const threeViews = hasThreeViews(agent, view);
  return (
    <>
      {live && <RecoveryActions agent={agent} />}
      {view === "browser" || threeViews ? (
        <ViewNav agentRef={agent.ref} view={view} />
      ) : (
        <ViewSwitch agentRef={agent.ref} view={view} inMenu />
      )}
      {live && (
        <EndButton
          agent={agent}
          giveWay={giveWayOf(threeViews, "end", agent.status === "errored")}
          onChanged={onLifecycle}
        />
      )}
      {/* An ended session has only this: the agent's thresholds, like every header's toggle. */}
      <DetailsToggle panel={panel} giveWay={giveWayOf(threeViews, "details")} />
      {actionsMenu}
    </>
  );
}

function DetailsToggle({ panel, giveWay }: { panel: AgentDetailsPanel; giveWay: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          id={AGENT_DETAILS_TOGGLE_ID}
          variant="ghost"
          size="icon"
          className={giveWay}
          aria-label="Agent details"
          aria-expanded={panel.open}
          aria-controls={AGENT_DETAILS_ID}
          onClick={panel.toggle}
        >
          <PanelRight aria-hidden="true" />
        </Button>
      </TooltipTrigger>
      <TooltipContent>Agent details</TooltipContent>
    </Tooltip>
  );
}

/** Whether a Paused agent's live line names who has its browser: errored and restart facts win (spec §8.1). */
const browserFirst = (agent: AgentSummary, fact: LiveFact | null) =>
  agent.status === "paused" && fact?.kind !== "restart" && fact?.kind !== "queued";

/** The header's live line. While a human has the agent's browser (`holder`, given only when that line
 *  wins) it says who, outside the Browser view (spec §8.1): "You have the browser · Return" while this
 *  window drives, "Taking the browser · Open browser" while your takeover is pausing, else "<name> has the
 *  browser · Open browser". Its own component, so a viewport state change renders only this line, never
 *  the header. */
function HeaderLiveLine({
  agentRef,
  view,
  fact,
  holder,
  pausing,
  threeViews,
}: {
  agentRef: string;
  view: AgentView;
  fact: LiveFact | null;
  holder: Holder | undefined;
  /** The takeover hasn't paused the agent yet. */
  pausing: boolean;
  threeViews: boolean;
}) {
  const vp = useViewportOptional();
  const own = vp?.state.you === "driver";
  if (view !== "browser" && holder) {
    if (own && vp.state.phase === "driving")
      return <BrowserLine agentRef={agentRef} text="You have the browser" link="Return" />;
    // This window's own phase when it is the driver; the agent's takeover for your other window.
    const taking = own ? vp.state.phase === "pausing" : pausing;
    return (
      <BrowserLine
        agentRef={agentRef}
        text={
          !holder.self
            ? `${holder.name} has the browser`
            : taking
              ? "Taking the browser"
              : "You have the browser"
        }
        link="Open browser"
      />
    );
  }
  return (
    <LiveLine
      fact={fact}
      sessionOf={view === "chat" ? agentRef : undefined}
      threeViews={threeViews}
    />
  );
}
