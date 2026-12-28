import {
  type AgentSummary,
  type AgentsUsage,
  type BrowserState,
  CREDENTIAL_CHANGED,
  DOCKER_TURNED_OFF,
  DOCKER_TURNED_ON,
  type DockerInsideState,
  type RunnerView,
  runnerChangeOf,
  summarizeChanges,
  type UserAdminItem,
} from "@brownie/shared";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { CircleAlert, Copy, RotateCw, X } from "lucide-react";
import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { AgentChip } from "@/components/agent-chip";
import { CopyFailed, CopyIcon, useCopy } from "@/components/copy-feedback";
import { HumanAvatar } from "@/components/human-avatar";
import { Mention } from "@/components/mention/mention";
import { MiddleTruncate } from "@/components/middle-truncate";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { closeInstantly, Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { useAgent, useHandle, useKnownHandle } from "@/features/agents/use-agent-index";
import { CONFIG_PAGE_COPY, RUN_SETTINGS_COPY } from "@/features/config/messages";
import { formatModified } from "@/features/files/format";
import { schedulesListOptions } from "@/features/schedules/api";
import { ScheduleTime } from "@/features/schedules/schedule-time";
import { AllSessionsLink, SessionsSection } from "@/features/sessions/sessions-section";
import { harnessesQueryOptions, usersQueryOptions } from "@/features/settings/api";
import { preloadSheet } from "@/features/sheets/sheet-bodies";
import { openSheet } from "@/features/sheets/sheet-store";
import { agentTasksOptions } from "@/features/tasks/api";
import { STATUS } from "@/features/tasks/status-label";
import { agentsUsageQuery } from "@/features/usage/api";
import { formatCostTotal } from "@/features/usage/format";
import { MOBILE, useMedia, WIDE, XWIDE } from "@/lib/breakpoints";
import { usePref } from "@/lib/prefs";
import { useViewerIsHuman } from "@/lib/session";
import { useShortcut } from "@/lib/shortcuts";
import { canConfigureAgent } from "../agents/can-configure";
import { isTerminated } from "../agents/is-terminated";
import { FullAccessBadge, unsandboxed, useFullAccessLabel } from "../agents/sandbox-risk";
import { runnersQueryOptions } from "../runners/api";
import { MOVE_COPY, RUNNER_COPY, whatsKept } from "../runners/messages";
import { runnerItemLabel } from "../runners/runner-field";
import { NoBreakHyphens, OpenRunnerLink, useRunnerNotice } from "../runners/runner-notice";
import { sessionInfoQueryOptions } from "../sessions/api";
import { ENDED_NOTICE, endedHow, SESSION_CONFIG, SESSION_DETAILS } from "../sessions/copy";
import { startedByLine, wasMainLine } from "../sessions/started-by";
import { AgentProjectsSection } from "./agent-projects-section";
import { agentsListQueryOptions } from "./api";
import { BackgroundTaskRow } from "./background-task-row";
import { CronsSegment } from "./crons-popover";
import { atPhrase, formatTokens } from "./format";
import { canPin, PinButton } from "./live-line";
import { LINK_CLASS } from "./message-block";
import { RestartNowButton } from "./restart-now-button";
import { registerAgentDetailsOpener } from "./session-commands";
import { resetPhrase } from "./status-badge";
import type { StopCrons } from "./stop-crons";
import type { TimelineHandle } from "./timeline";

export const RESTART_WHY =
  "The agent finishes its current turn and background tasks, then restarts with the new settings. Its session is kept. Its crons from this session stop, and it's told which, so it can recreate them. Restart now stops background tasks too (it asks first); otherwise it restarts on its own once they end.";

const MAX_REPORTS = 8;
const MAX_WORK = 5;
/** Past this many characters a description is likely to need the 3-line clamp; jsdom has no layout, so this is a length guess. */
const CLAMP_CHARS = 140;

/** "Terminated by @lead today at 14:32." or, for the inactivity TTL, "Terminated on … after 3 days
 *  without activity." */
export function endedSentence(agent: AgentSummary, now: Date): ReactNode {
  const when = atPhrase(new Date(agent.terminatedAt ?? 0), now);
  const by = agent.terminatedBy;
  if (by === undefined) return `Terminated ${when}.`;
  // null: Brownie ended it (the idle TTL).
  if (by === null) return `Terminated ${when} after 3 days without activity.`;
  return (
    <>
      Terminated by <Mention principalRef={by.ref} /> {when}.
    </>
  );
}

/** What became of the drive folder; `undefined` when there is nothing to say. */
export function workspaceSentence(agent: AgentSummary, now: Date): string | undefined {
  if (agent.workspaceDeletedAt)
    return `Drive folder deleted ${atPhrase(new Date(agent.workspaceDeletedAt), now)}.`;
  if (agent.workspacePinned) return "Drive folder pinned.";
  const grace = agent.workspaceGraceEndsAt;
  if (!grace) return undefined;
  const ends = new Date(grace);
  // The sweep runs every 10 minutes and retries a failing deletion: past the grace it is "due".
  if (ends.getTime() <= now.getTime())
    return `Drive folder due for deletion since ${atPhrase(ends, now).replace(/^on /, "")} unless you pin it.`;
  return `Drive folder will be deleted ${atPhrase(ends, now)} unless you pin it.`;
}

export function WhatsKept({ runner }: { runner: RunnerView | null | undefined }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="xs">
          What's kept?
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 text-[0.8125rem] leading-[1.125rem]">
        <p>{whatsKept(runner)}</p>
      </PopoverContent>
    </Popover>
  );
}

const waitingText = (n: number) =>
  n > 0 ? ` (waiting on ${n} background ${n === 1 ? "task" : "tasks"})` : "";

/** A "Why?" ghost button with its explanation in a popover; `label` is its distinct accessible name. */
export function Why({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="xs" aria-label={label}>
          Why?
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 text-[0.8125rem] leading-[1.125rem]">
        <p>{children}</p>
      </PopoverContent>
    </Popover>
  );
}

/** Why an agent on a Host runner can't start here (S5 UI design §3.2): Agent details' Runner row and a
 *  timeline error with `fix: "runner"` both offer it. */
export function RunnerOffWhy() {
  return (
    <Why label="Why are Host runners turned off?">
      An operator has to turn on Host runners by setting{" "}
      <code className="font-mono">BROWNIE_ALLOW_HOST_RUNNERS=true</code> on the server. Until then
      this agent can't start.
    </Why>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="grid gap-2 border-b border-border px-4 py-3 text-[0.8125rem] leading-[1.125rem]">
      <h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
      {children}
    </section>
  );
}

function Description({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const clampable = text.length > CLAMP_CHARS;
  return (
    <div className="grid justify-items-start gap-1">
      <p className={`text-muted-foreground whitespace-pre-line ${open ? "" : "line-clamp-3"}`}>
        {text}
      </p>
      {clampable && (
        <Button
          variant="ghost"
          size="xs"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
          className="-ml-2"
        >
          {open ? "Less" : "More"}
        </Button>
      )}
    </div>
  );
}

/** Why messages aren't going out right now (the header's wording, in full). */
function detailText(agent: AgentSummary): ReactNode {
  if (agent.pulling) return "Pulling the image…";
  if (agent.status === "rate_limited")
    return (
      <>
        Paused: credential <span className="font-mono">{agent.credential}</span> is rate-limited
        {resetPhrase(agent)?.joined ?? ""}. Messages wait until then.
      </>
    );
  return null;
}

function Now({
  agent,
  stop,
  onAgent,
}: {
  agent: AgentSummary;
  stop: StopCrons;
  onAgent?: (a: AgentSummary) => void;
}) {
  const terminated = isTerminated(agent);
  const runnerNotice = useRunnerNotice(agent);
  const rows: { key: string; node: ReactNode }[] = [];
  if (terminated) {
    const now = new Date();
    const workspace = workspaceSentence(agent, now);
    const stuck = agent.stuck ? " Its container couldn't be removed; Brownie keeps retrying." : "";
    rows.push({
      key: "terminated",
      node: (
        // The sentence fills its line and each action starts its own (Pin's outcome line sits
        // between them), so the ghost buttons are pulled back by their padding to line up with it.
        <div className="flex flex-wrap items-center gap-x-2 [&>button]:-ml-2">
          <span data-terminated-text className="basis-full">
            {endedSentence(agent, now)}
            {`${workspace ? ` ${workspace}` : ""}${stuck}`}
          </span>
          {canPin(agent) && <PinButton agent={agent} onAgent={onAgent} />}
          <WhatsKept runner={agent.runner} />
        </div>
      ),
    });
  } else {
    if (agent.status === "errored" && runnerNotice)
      rows.push({
        key: "error",
        node: (
          <span className="inline-flex flex-wrap items-baseline gap-x-2">
            <span className="whitespace-pre-line text-destructive">
              <NoBreakHyphens>{runnerNotice.text}</NoBreakHyphens>
            </span>
            <OpenRunnerLink name={runnerNotice.name} />
          </span>
        ),
      });
    else if (agent.status === "errored" && agent.lastError)
      rows.push({
        key: "error",
        node: <span className="whitespace-pre-line text-destructive">{agent.lastError}</span>,
      });
    // A move that waits for the agent's other sessions is a neutral notice, not a failure (CPO clarification 29).
    if (agent.pendingMove)
      rows.push({
        key: "move",
        node: (
          <span className="[overflow-wrap:anywhere]">
            <NoBreakHyphens>{MOVE_COPY.waitsForSessions(agent.pendingMove.to)}</NoBreakHyphens>
          </span>
        ),
      });
    const detail = detailText(agent);
    if (detail) rows.push({ key: "detail", node: <span>{detail}</span> });
    if (agent.restartPending) {
      const changes = agent.restartChanges;
      rows.push({
        key: "restart",
        node: (
          <span className="inline-flex flex-wrap items-center gap-x-1.5">
            <RotateCw aria-hidden="true" className="size-3.5 shrink-0" />
            {changes.length === 1 && changes[0] === CREDENTIAL_CHANGED
              ? `Restart pending: ${CREDENTIAL_CHANGED}`
              : changes.length > 0
                ? `Restarts when idle to apply: ${summarizeChanges(changes)}`
                : "Restarts when idle to apply changes"}
            {waitingText(agent.restartWaitingOn)}
            <Why label="Why does it restart?">{RESTART_WHY}</Why>
            <RestartNowButton agent={agent} />
            {changes.length > 0 && !(changes.length === 1 && changes[0] === CREDENTIAL_CHANGED) && (
              <span className="block basis-full pl-5 [overflow-wrap:anywhere]">
                {changes.map((c) => (
                  <span key={c} className="block">
                    {c}
                  </span>
                ))}
              </span>
            )}
          </span>
        ),
      });
    }
    for (const t of agent.background.tasks)
      rows.push({
        key: t.taskId,
        node: <BackgroundTaskRow task={t} agentRef={agent.ref} />,
      });
    if (agent.harnessCapabilities?.crons && agent.background.crons > 0)
      rows.push({
        key: "crons",
        node: (
          <span>
            Kept awake by <CronsSegment agent={agent} stop={stop} />
          </span>
        ),
      });
  }
  if (rows.length === 0) return null;
  return (
    <Section title="Now">
      {rows.map((r) => (
        <div key={r.key}>{r.node}</div>
      ))}
    </Section>
  );
}

/** A human manager: the initials avatar, their name when the users list has it, and the handle. */
function Human({ handle }: { handle: string }) {
  const select = useCallback(
    (users: UserAdminItem[]) => users.find((u) => u.handle === handle)?.name,
    [handle],
  );
  const name = useQuery({ ...usersQueryOptions, select }).data;
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <HumanAvatar name={name ?? ""} size={16} />
      {name && <span className="min-w-0 truncate">{name}</span>}
      <span className="min-w-0 truncate font-mono text-muted-foreground">@{handle}</span>
    </span>
  );
}

function Org({ agent, canConfigure }: { agent: AgentSummary; canConfigure: boolean }) {
  const agentRef = agent.ref;
  const select = useCallback(
    (l: AgentSummary[]) =>
      // A session reports to its parent but isn't a report: the Sessions section lists it, and `reports` doesn't count it.
      l.filter(
        (a) => a.kind !== "session" && a.reportsTo.kind === "agent" && a.reportsTo.ref === agentRef,
      ),
    [agentRef],
  );
  // A cache read for the reports shown; the list is the sidebar's, never fetched from here.
  const reports = useQuery({
    ...agentsListQueryOptions("exclude"),
    refetchOnMount: false,
    select,
  }).data;
  const shown = reports?.slice(0, MAX_REPORTS) ?? [];
  const sessionParent = agent.kind === "session" ? agent.session?.parentRef : undefined;
  return (
    <Section title="Org">
      <div className="flex flex-wrap items-center gap-x-2 @container">
        {/* The manager is set on Configure's Identity: the label goes there (the chip opens the manager). */}
        {sessionParent ? (
          // A plain label: a session has no Configure, so no manager to set there.
          <span className="text-muted-foreground">{SESSION_DETAILS.orgLabel}</span>
        ) : canConfigure ? (
          <Link
            to="/agents/$ref/config"
            params={{ ref: agentRef }}
            search={{ section: "identity" }}
            className={`text-muted-foreground ${LINK_CLASS}`}
          >
            {agent.kind === "ephemeral" ? "Spawned by" : "Reports to"}
          </Link>
        ) : (
          <span className="text-muted-foreground">
            {agent.kind === "ephemeral" ? "Spawned by" : "Reports to"}
          </span>
        )}
        {sessionParent ? (
          <AgentChip agentRef={sessionParent} link size={16} />
        ) : agent.reportsTo.kind === "agent" ? (
          <AgentChip agentRef={agent.reportsTo.ref} link size={16} />
        ) : (
          <Human handle={agent.reportsTo.handle} />
        )}
      </div>
      {agent.reports > 0 && (
        <ul className="grid gap-1.5 @container">
          {shown.map((r) => (
            <li key={r.ref} className="flex min-w-0">
              <AgentChip agent={r} link size={16} badge />
            </li>
          ))}
        </ul>
      )}
      {agent.reports > MAX_REPORTS && (
        <Link
          to="/agents"
          search={{ focus: agentRef }}
          className={`justify-self-start ${LINK_CLASS}`}
        >
          All {agent.reports} reports
        </Link>
      )}
    </Section>
  );
}

/**
 * A session's own facts (design §4.2), under Org and Projects: who started it and when, then its idle rule while it is live,
 * or how it ended once it has, in the notice's words ("Ended 10 Dec, 19:18 · handed back").
 */
function SessionBlock({ agent }: { agent: AgentSummary }) {
  const info = useQuery(sessionInfoQueryOptions(agent.ref));
  const parentHandle = useHandle(agent.session?.parentRef ?? "");
  const parent = useAgent(agent.session?.parentRef ?? "");
  // An ex-main has no starter (M5): "Was @agent's main until 14 Dec." stands in place of "Started by …".
  const wasMainUntil = agent.session?.wasMainUntil ?? info.data?.wasMainUntil ?? undefined;
  const started = wasMainUntil
    ? wasMainLine(parentHandle, wasMainUntil)
    : info.data
      ? startedByLine(
          info.data.startedBy,
          formatModified(info.data.startedAt, new Date()),
          info.data.startedFrom,
        )
      : undefined;
  const ended =
    agent.archivedAt && agent.session
      ? ENDED_NOTICE.line(
          formatModified(agent.archivedAt, new Date()),
          // An ex-main was not ended by anyone (Start over, or a failed restore, left it): the day alone, as the list says.
          agent.session.wasMainUntil ? "" : endedHow(agent.session, parentHandle),
        )
      : undefined;
  return (
    <Section title="Session">
      {/* The line's height is kept while the brief's facts load; a session nobody started (a refused brief) has none. */}
      {(info.isPending || started) && <p className="min-h-[1.125rem]">{started}</p>}
      <p>{ended ?? SESSION_DETAILS.idle}</p>
      {/* Siblings are one click away: the main's Sessions page, as its own panel's link. */}
      {parent && !parent.chiefOfStaff && parent.sessionCount > 0 && (
        <AllSessionsLink parentRef={parent.ref} count={parent.sessionCount} />
      )}
    </Section>
  );
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Phones: Agent details is a modal drawer. A sheet opened from it would be a second, unstacked Vaul root, and Vaul's
 *  one saved body position would be restored under it (spec §5.3). So the drawer closes at once first, and the sheet
 *  opens over the session alone. */
function openFromDetails(onClose: (() => void) | undefined, open: () => void) {
  const el = document.getElementById(AGENT_DETAILS_ID);
  if (onClose && el?.matches("[data-slot=drawer-content]")) {
    closeInstantly(el);
    flushSync(onClose);
  }
  open();
}

function Work({ agent, onClose }: { agent: AgentSummary; onClose?: (() => void) | undefined }) {
  // Mounted only while Agent details is open, so these fetch only then; no count, nothing to ask.
  const tasks = useQuery({ ...agentTasksOptions(agent.ref), enabled: agent.openTasks > 0 }).data;
  const schedules = useQuery({
    ...schedulesListOptions({ target: agent.ref }),
    enabled: agent.scheduleCount > 0,
  }).data?.schedules;
  if (agent.openTasks === 0 && agent.scheduleCount === 0) return null;
  const now = new Date();
  return (
    <Section title="Work">
      {agent.openTasks > 0 && (
        <div className="grid gap-1">
          <ul className="grid gap-1">
            {tasks?.slice(0, MAX_WORK).map((t) => {
              const S = STATUS[t.status];
              return (
                <li key={t.key} className="flex min-w-0 items-baseline gap-1.5">
                  <S.Icon aria-hidden="true" className={`size-3 shrink-0 self-center ${S.icon}`} />
                  <Link
                    to="/tasks/$key"
                    params={{ key: t.key }}
                    className={`flex min-w-0 items-baseline gap-1.5 ${LINK_CLASS}`}
                  >
                    <span className="shrink-0 font-mono text-foreground">{t.key}</span>
                    <span className="min-w-0 truncate text-foreground">{t.title}</span>
                  </Link>
                  <span className="sr-only">{S.label}</span>
                </li>
              );
            })}
          </ul>
          <Link
            to="/tasks"
            search={{ assignee: agent.ref }}
            className={`justify-self-start ${LINK_CLASS}`}
          >
            All {plural(agent.openTasks, "task", "tasks")}
          </Link>
        </div>
      )}
      {agent.scheduleCount > 0 && (
        <div className="grid gap-1">
          <ul className="grid gap-1">
            {schedules?.slice(0, MAX_WORK).map((s) => (
              <li key={s.key} className="flex min-w-0 items-baseline justify-between gap-2">
                <button
                  type="button"
                  className={`font-mono text-foreground ${LINK_CLASS}`}
                  onPointerEnter={() =>
                    preloadSheet("edit-schedule", { kind: "edit-schedule", key: s.key })
                  }
                  onFocus={() =>
                    preloadSheet("edit-schedule", { kind: "edit-schedule", key: s.key })
                  }
                  onClick={() =>
                    openFromDetails(onClose, () => openSheet({ kind: "edit-schedule", key: s.key }))
                  }
                >
                  {s.key}
                </button>
                <span className="truncate text-muted-foreground">
                  {s.nextRunAt ? (
                    <>
                      Next:{" "}
                      <ScheduleTime at={s.nextRunAt} zone={s.timezone} now={now} showZone={false} />
                    </>
                  ) : (
                    "—"
                  )}
                </span>
              </li>
            ))}
          </ul>
          <Link
            to="/schedules"
            search={{ target: agent.ref }}
            className={`justify-self-start ${LINK_CLASS}`}
          >
            All {plural(agent.scheduleCount, "schedule", "schedules")}
          </Link>
        </div>
      )}
    </Section>
  );
}

function Usage({ agent }: { agent: AgentSummary }) {
  // The 7-day row for this agent: null once loaded without one, undefined while loading. Mounted
  // only while Agent details is open, so the all-agents fetch runs only then.
  const agentRef = agent.ref;
  const select = useCallback(
    (d: AgentsUsage) => d.agents.find((r) => r.ref === agentRef) ?? null,
    [agentRef],
  );
  const usage = useQuery({ ...agentsUsageQuery("rolling7"), select }).data;
  const t = usage && (usage.kind === "ephemeral" ? usage.own : usage.total);
  const cost = t && t.turns > 0 ? formatCostTotal(t, true) : null;
  // No known dollars (a Codex agent): the tokens say what it used; a bare dash says nothing (spec §8.4).
  const line =
    t && cost === "—"
      ? `${formatTokens(t.inputTokens + t.outputTokens)} tokens · 7d`
      : cost
        ? `${cost} · 7d`
        : null;
  return (
    <Section title="Usage">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-muted-foreground tabular-nums">
          {line ?? (usage === undefined ? "" : "No turns in the last 7 days")}
        </span>
        <Link
          to="/agents/$ref/usage"
          params={{ ref: agent.ref }}
          search={{}}
          className={LINK_CLASS}
        >
          Usage
        </Link>
      </div>
    </Section>
  );
}

/**
 * A model or effort, as stored (an alias or an id), or "<Harness> default" (the harness list's label; "Unknown" when it names none) when the agent sets none.
 * "· after this turn" while a restart that applies it is pending: the running process still has the old one.
 */
function ConfigValue({
  resolved,
  pending,
  harness,
}: {
  resolved: AgentSummary["model"];
  pending: boolean;
  harness: string | null | undefined;
}) {
  const list = useQuery(harnessesQueryOptions).data;
  const label = list?.find((h) => h.id === harness)?.label;
  return (
    <>
      {resolved === null ? (
        label ? (
          `${label} default`
        ) : list ? (
          <span className="text-muted-foreground">{RUN_SETTINGS_COPY.unknownHarness}</span>
        ) : null
      ) : (
        <span className="font-mono [overflow-wrap:anywhere]">{resolved}</span>
      )}
      {pending && <span className="text-muted-foreground"> · after this turn</span>}
    </>
  );
}

/** An image reference: mono, truncated in the middle (the registry and the tag both stay), with a Copy button. */
function ImageRef({ reference }: { reference: string }) {
  const { state, instant, copy } = useCopy();
  return (
    <span className="flex min-w-0 items-center gap-1">
      <span title={reference} className="flex min-w-0 font-mono">
        <MiddleTruncate text={reference} keepEnd />
      </span>
      {state === "failed" && <CopyFailed />}
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label={state === "copied" ? "Copied" : `Copy image ${reference}`}
        onClick={(e) => void copy(reference, e.detail === 0)}
      >
        <CopyIcon
          state={state}
          instant={instant}
          idle={<Copy aria-hidden="true" className="size-3.5" />}
        />
      </Button>
    </span>
  );
}

/** The browser's state as Agent details words it (browser spec §8.3, design N1): text only, no dot, no Caramel. */
const BROWSER_WORD: Record<BrowserState, string> = {
  awake: "Awake",
  sleeping: "Sleeping",
  starting: "Starting…",
  unreachable: "Can't reach",
  unsupported: "Unavailable",
};

/**
 * The Browser row (browser spec §8.3, P8): while the setting is on, the state links to the Browser view; "Off" links
 * to the configuration's Browser section for a human viewer (plain text for an agent, and for a Chief of Staff, whose
 * Browser is built in: CoS spec §8). Not in the header (P8).
 */
function BrowserRow({ agent }: { agent: AgentSummary }) {
  const human = useViewerIsHuman();
  return (
    <>
      <dt className="text-muted-foreground">Browser</dt>
      <dd className="min-w-0">
        {agent.browser ? (
          <Link to="/agents/$ref/browser" params={{ ref: agent.ref }} className={LINK_CLASS}>
            {BROWSER_WORD[agent.browser.state]}
          </Link>
        ) : agent.browserUntilRestart ? (
          // The setting is off (the view and a takeover already say so), but the browser runs until the restart that
          // removes it: its state as plain text, and where it goes (#358).
          <>
            {BROWSER_WORD[agent.browserUntilRestart.state]}
            <TurningHint to="off" />
          </>
        ) : !human || agent.chiefOfStaff ? (
          // The setting is for humans (browser spec §8.7): an agent viewer gets no way to it, nor does a Chief of Staff's
          // page, where it is built in.
          "Off"
        ) : (
          <Link
            to="/agents/$ref/config"
            params={{ ref: agent.ref }}
            search={{ section: "browser" }}
            className={LINK_CLASS}
          >
            Off
          </Link>
        )}
      </dd>
    </>
  );
}

/** Where a pending restart takes a setting; undefined when none touches it. */
type TurningTo = "on" | "off" | undefined;

/** The muted "· on after this turn" after a setting's running state (#358): plain text, outside the value's link. */
function TurningHint({ to }: { to: TurningTo }) {
  if (!to) return null;
  // One unit: a narrow column wraps it after the state, never mid-hint.
  return (
    <span className="whitespace-nowrap text-muted-foreground">{` · ${to} after this turn`}</span>
  );
}

/** The Docker inside state as Agent details words it (T-11 §8.2, CPO copy): text only, no dot, no Caramel. */
const DOCKER_WORD: Record<DockerInsideState, string> = {
  off: "Off",
  on: "On",
  no_sysbox: "On · no Sysbox",
  unknown: "On · couldn't check",
  failed: "On · didn't start",
  ignored: "On · ignored on Host runners",
  no_engine: "On · no Docker Engine",
};

/**
 * The Docker inside row (T-11 §8.2), beside the Browser row: "Off" links a person to the configuration's Docker inside
 * section; an agent viewer, and a Chief of Staff (whose settings are built in), get plain text.
 */
function DockerInsideRow({
  agent,
  state,
  pending,
}: {
  agent: AgentSummary;
  state: DockerInsideState;
  pending: TurningTo;
}) {
  const human = useViewerIsHuman();
  return (
    <>
      <dt className="text-muted-foreground">Docker inside</dt>
      <dd className="min-w-0">
        {state !== "off" ? (
          DOCKER_WORD[state]
        ) : !human || agent.chiefOfStaff ? (
          "Off"
        ) : (
          <Link
            to="/agents/$ref/config"
            params={{ ref: agent.ref }}
            search={{ section: "docker" }}
            className={LINK_CLASS}
          >
            Off
          </Link>
        )}
        <TurningHint to={pending} />
      </dd>
    </>
  );
}

/**
 * The runner a pending move leaves and the one it goes to (design E3): the summary names agent.yaml's runner, the
 * target, while the process still runs on the one the restart's runner line comes from. Labels are the runner list's.
 * A move already waiting for the agent's other sessions names both itself (`pendingMove`).
 */
function usePendingMove(
  agent: AgentSummary,
): { from: string; to: string; waitsForSessions?: true } | undefined {
  const change = agent.restartPending ? runnerChangeOf(agent.restartChanges) : undefined;
  const list = useQuery({ ...runnersQueryOptions, enabled: change !== undefined }).data;
  const waiting = agent.pendingMove;
  if (waiting?.from) return { from: waiting.from, to: waiting.to, waitsForSessions: true };
  if (!change) return undefined;
  // A side that names no runner ("default") runs on the team's default.
  const label = (name: string) => {
    const resolved = name === "default" ? (list?.defaultRunner ?? name) : name;
    return list?.runners.find((r) => r.name === resolved)?.label ?? resolved;
  };
  return { from: label(change.from), to: agent.runner?.label ?? label(change.to) };
}

/** The runner's label with its status; one that can't be used links to its page (design F1). */
function RunnerLabel({ runner: named }: { runner: RunnerView }) {
  // The list is the live state: the agent's own view of its runner may predate a runner turned off or unreachable.
  const live = useQuery({
    ...runnersQueryOptions,
    select: (l) => l.runners.find((r) => r.name === named.name),
  }).data;
  const runner = live ? { ...named, status: live.status, label: live.label } : named;
  const text = runnerItemLabel(runner);
  if (runner.status === "ready")
    return (
      <span className="[overflow-wrap:anywhere]">
        <NoBreakHyphens>{text}</NoBreakHyphens>
      </span>
    );
  return (
    <span className="inline-flex items-center gap-1.5 [overflow-wrap:anywhere]">
      <CircleAlert aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />
      <Link to="/settings/runners/$name" params={{ name: runner.name }} className={LINK_CLASS}>
        <NoBreakHyphens>{text}</NoBreakHyphens>
      </Link>
    </span>
  );
}

function Runner({ agent }: { agent: AgentSummary }) {
  const parentHandle = useHandle(agent.session?.parentRef ?? "");
  const move = usePendingMove(agent);
  const riskLabel = useFullAccessLabel(agent.harness, agent.runner);
  // The restart that is pending applies these lines ("model: sonnet → opus"); a row says so only for its own.
  const pendingFor = (field: "model" | "effort") =>
    agent.restartPending && agent.restartChanges.some((l) => l.startsWith(field));
  // A Docker inside change waiting for the restart (#358): the row keeps the running sandbox's state and says where it
  // goes after the turn. Not on a runner that ignores it (Host), which has no Docker inside either way. The Browser row follows the setting as
  // soon as it is saved, except turned off: the browser runs until the restart removes it, so its state stays and says
  // so. Turned on, it is already true (it can be opened and taken over at once): no hint, as the restart line says it.
  const dockerTurning = (state: DockerInsideState): TurningTo => {
    if (!agent.restartPending || state === "ignored") return undefined;
    if (agent.restartChanges.includes(DOCKER_TURNED_ON)) return "on";
    if (agent.restartChanges.includes(DOCKER_TURNED_OFF)) return "off";
    return undefined;
  };
  return (
    <Section title="Runner">
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        {agent.runner && (
          <>
            <dt className="text-muted-foreground">{RUNNER_COPY.label}</dt>
            <dd className="grid min-w-0 gap-0.5">
              {move?.waitsForSessions ? (
                // The Now line already says it waits for the other sessions: the row names only where it runs.
                <span className="[overflow-wrap:anywhere]">
                  <NoBreakHyphens>{move.from}</NoBreakHyphens>
                </span>
              ) : move ? (
                <span className="text-muted-foreground [overflow-wrap:anywhere]">
                  <NoBreakHyphens>{MOVE_COPY.afterTurn(move.from, move.to)}</NoBreakHyphens>
                </span>
              ) : (
                <RunnerLabel runner={agent.runner} />
              )}
              {agent.kind === "ephemeral" && (
                <span className="text-muted-foreground">{RUNNER_COPY.spawned}</span>
              )}
            </dd>
          </>
        )}
        {/* A terminated agent has nothing to configure (AgentMenu hides Configure for it too). */}
        {!isTerminated(agent) && agent.kind !== "session" && (
          <>
            <dt className="text-muted-foreground">Configuration</dt>
            <dd className="min-w-0">
              <Link to="/agents/$ref/config" params={{ ref: agent.ref }} className={LINK_CLASS}>
                {CONFIG_PAGE_COPY.configure}
              </Link>
            </dd>
          </>
        )}
        {agent.credential !== null && (
          <>
            <dt className="text-muted-foreground">Credential</dt>
            <dd className="min-w-0 truncate font-mono">{agent.credential}</dd>
          </>
        )}
        <dt className="text-muted-foreground">Model</dt>
        <dd className="min-w-0">
          <ConfigValue
            resolved={agent.model}
            pending={pendingFor("model")}
            harness={agent.harness}
          />
        </dd>
        <dt className="text-muted-foreground">Effort</dt>
        <dd className="min-w-0">
          <ConfigValue
            resolved={agent.effort}
            pending={pendingFor("effort")}
            harness={agent.harness}
          />
        </dd>
        {agent.runner?.capabilities.image && agent.image && (
          <>
            <dt className="text-muted-foreground">Image</dt>
            <dd className="grid min-w-0 gap-0.5">
              <ImageRef reference={agent.image.running ?? agent.image.next} />
              {agent.pulling && <span className="text-muted-foreground">Pulling…</span>}
              {agent.image.running !== null && agent.image.running !== agent.image.next && (
                <span className="flex min-w-0 items-center gap-1 text-muted-foreground">
                  <span className="shrink-0">Next start:</span>
                  <span className="flex min-w-0 font-mono">
                    <MiddleTruncate text={agent.image.next} keepEnd />
                  </span>
                </span>
              )}
            </dd>
          </>
        )}
        {unsandboxed(agent.runner) && (
          <>
            <dt className="text-muted-foreground">Sandbox</dt>
            <dd className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
              {riskLabel ? <FullAccessBadge /> : null}
              <span>
                Unsandboxed
                {agent.runnerOff && (
                  <span className="text-muted-foreground"> · disabled on this server</span>
                )}
              </span>
              {agent.runnerOff && <RunnerOffWhy />}
            </dd>
          </>
        )}
        {!isTerminated(agent) && <BrowserRow agent={agent} />}
        {agent.dockerInside != null && (
          <DockerInsideRow
            agent={agent}
            state={agent.dockerInside}
            pending={dockerTurning(agent.dockerInside)}
          />
        )}
      </dl>
      {agent.kind === "session" && (
        <p className="text-muted-foreground">{SESSION_DETAILS.shared(parentHandle)}</p>
      )}
    </Section>
  );
}

/**
 * The strip's ghost Configure link (design §5.2): "Configure" on an agent; on a session "Configure @of-cpo", which goes to
 * its main's configuration (a session uses its settings). Nothing until a session's parent is known.
 */
function ConfigureLink({ agent }: { agent: AgentSummary }) {
  const parentRef = agent.session?.parentRef ?? agent.ref;
  const known = useKnownHandle(parentRef);
  const session = agent.kind === "session";
  if (session && known === undefined) return null;
  return (
    <Button variant="ghost" size="sm" asChild className="truncate">
      <Link to="/agents/$ref/config" params={{ ref: parentRef }} data-configure="">
        {session ? SESSION_CONFIG.link(known ?? "") : CONFIG_PAGE_COPY.configure}
      </Link>
    </Button>
  );
}

/**
 * The agent's facts, the same in the in-flow column, the sheet and the drawer (U2 §8.3). Mounted
 * only while open, so its task and schedule queries fire only then.
 */
export function AgentDetails({
  agent,
  stop,
  onClose,
  onAgent,
}: {
  agent: AgentSummary;
  stop: StopCrons;
  /** Shown in the sheet and drawer modes. */
  onClose?: (() => void) | undefined;
  /** A fresh summary from a pin/unpin response. */
  onAgent?: ((a: AgentSummary) => void) | undefined;
}) {
  // Configure is the one way to change an agent (spawned and archived ones open it read-only); a terminated agent's
  // configuration is gone.
  // A session has no Configure of its own (the handle and manager links need one): its parent's is the one, which the
  // strip's link opens.
  const session = agent.kind === "session";
  const canConfigure = !isTerminated(agent) && !session;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-[calc(3rem_+_var(--safe-top))] shrink-0 items-center justify-between gap-2 border-b border-border px-4 pt-[var(--safe-top)]">
        <h2 className="text-sm font-medium">Agent details</h2>
        <div className="flex min-w-0 items-center gap-1">
          {canConfigureAgent(agent) && <ConfigureLink agent={agent} />}
          {onClose && (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Close agent details"
              onClick={onClose}
            >
              <X aria-hidden="true" />
            </Button>
          )}
        </div>
      </div>
      {/* `relative`: absolute descendants (the sr-only full text of a truncated image ref, a task's status label) are
          held and clipped here. Without it they escape to an outer box at their unscrolled place and stretch the page
          (as the Chat, #210). */}
      <div className="relative min-h-0 flex-1 overflow-y-auto">
        <div className="grid gap-1 border-b border-border px-4 py-3 text-[0.8125rem] leading-[1.125rem]">
          <p className="font-mono [overflow-wrap:anywhere]">
            {canConfigure ? (
              <Link
                to="/agents/$ref/config"
                params={{ ref: agent.ref }}
                search={{ section: "identity" }}
                className={LINK_CLASS}
              >
                @{agent.handle}
              </Link>
            ) : (
              <>@{agent.handle}</>
            )}
          </p>
          {agent.description && <Description text={agent.description} />}
        </div>
        <Now agent={agent} stop={stop} onAgent={onAgent} />
        <SessionsSection agent={agent} />
        <Org agent={agent} canConfigure={canConfigure} />
        <AgentProjectsSection agent={agent} canConfigure={canConfigure} />
        {session && <SessionBlock agent={agent} />}
        <Work agent={agent} onClose={onClose} />
        <Usage agent={agent} />
        <Runner agent={agent} />
      </div>
    </div>
  );
}

export type AgentDetailsMode = "inflow" | "overlay" | "drawer";
export type AgentDetailsPanel = {
  open: boolean;
  toggle: () => void;
  setOpen: (open: boolean) => void;
  mode: AgentDetailsMode;
  /** The session's timeline: every open or close takes its scroll anchor first (spec §8.1, Q24),
   *  whatever asked for it (`]`, the header toggle, the ⋯ menu, the panel's own close). */
  timeline: RefObject<TimelineHandle | null>;
};

/** "closed" once the human closed Agent details at ≥1280px; it then stays closed there. */
export const AGENT_DETAILS_PREF = "bwn-agent-details";
/** The in-flow column's and the sheet's id, for the header toggle's `aria-controls`. */
export const AGENT_DETAILS_ID = "agent-details";
export const AGENT_DETAILS_TOGGLE_ID = "agent-details-toggle";
const parseOpenPref = (raw: string) => (raw === "open" || raw === "closed" ? raw : undefined);
/** The open modal is Agent details' own drawer. */
const ownsDetails = (modal: Element) => modal.id === AGENT_DETAILS_ID;

/**
 * Where Agent details shows and whether it is open (U2 §8.1). ≥1280: in-flow, open unless the human
 * closed it there (remembered); 1024–1279: in-flow, closed on each visit; 768–1023: a peek sheet
 * under the header; below, the bottom drawer. Called once per session page, above the per-agent
 * view, so an open panel stays open when the human switches agents; a closed one starts each agent
 * at its width's default. A sheet opened below 1024px stays a sheet until it closes (the U1 latch).
 * `]` toggles it while the page is mounted.
 */
export function useAgentDetailsPanel(agentRef: string): AgentDetailsPanel {
  const xwide = useMedia(XWIDE);
  const wide = useMedia(WIDE);
  const mobile = useMedia(MOBILE);
  const [pref, setPref] = usePref<"open" | "closed">(AGENT_DETAILS_PREF, "open", parseOpenPref);
  const [state, setState] = useState<{ agentRef: string; open: boolean; sheet: boolean } | null>(
    null,
  );
  const byWidth: AgentDetailsMode = wide ? "inflow" : mobile ? "drawer" : "overlay";
  const fallback = xwide && pref === "open";
  // Derived, never reset by an effect: the state applies to its own agentRef, or follows to the next one
  // while open.
  const carried = state !== null && (state.agentRef === agentRef || state.open);
  const open = carried ? state.open : fallback;
  const latched = open && carried && state.sheet && byWidth === "inflow";
  const mode: AgentDetailsMode = latched ? "overlay" : byWidth;

  const latest = useRef({ agentRef, open, xwide, fallback, mode });
  latest.current = { agentRef, open, xwide, fallback, mode };
  const timeline = useRef<TimelineHandle>(null);
  const setOpen = useCallback(
    (next: boolean) => {
      const c = latest.current;
      // Before the column resizes the timeline, so the top row keeps its place.
      timeline.current?.captureAnchor();
      setState({ agentRef: c.agentRef, open: next, sheet: c.mode !== "inflow" });
      // Remembered only for the column where it is open by default (not a latched sheet).
      if (c.xwide && c.mode === "inflow") setPref(next ? "open" : "closed");
    },
    [setPref],
  );
  const toggle = useCallback(() => setOpen(!latest.current.open), [setOpen]);
  useEffect(() => registerAgentDetailsOpener(() => setOpen(true)), [setOpen]);
  useShortcut(
    "]",
    () => {
      const c = latest.current;
      // A key that closes an overlay closes it at once, however it opened (§16.8).
      if (c.open && c.mode !== "inflow")
        closeInstantly(document.getElementById(AGENT_DETAILS_ID), () => setOpen(false));
      else toggle();
    },
    // The phone drawer is modal, and `]` still closes it (§8.1: at every width).
    { allowInModal: ownsDetails },
  );
  return useMemo(() => ({ open, toggle, setOpen, mode, timeline }), [open, toggle, setOpen, mode]);
}

/**
 * The 768–1023 peek sheet and the phone drawer. It lives above the per-agent view (which remounts
 * for each agent), so switching agents swaps its content in place: the view portals `AgentDetails`
 * into the node handed to `onHost`.
 */
export function AgentDetailsSheet({
  panel,
  onHost,
}: {
  panel: AgentDetailsPanel;
  onHost: (node: HTMLDivElement | null) => void;
}) {
  return (
    <Sheet open={panel.open && panel.mode !== "inflow"} onOpenChange={panel.setOpen} modal={false}>
      <SheetContent
        id={AGENT_DETAILS_ID}
        width="panel"
        inset="below-header"
        keepFocus={false}
        aria-describedby={undefined}
        className="bg-card"
        returnFocus={() => document.getElementById(AGENT_DETAILS_TOGGLE_ID)}
        // A non-modal peek: closed while focus is elsewhere on the page (Esc in the composer), focus
        // stays there rather than jumping to the toggle. Only focus that was inside goes back to it.
        onCloseAutoFocus={(e) => {
          const at = document.activeElement;
          const inside = document.getElementById(AGENT_DETAILS_ID)?.contains(at);
          if (at && at !== document.body && !inside) e.preventDefault();
        }}
      >
        {/* The dialog's name; the visible strip inside repeats it as a heading. */}
        <SheetTitle className="sr-only">Agent details</SheetTitle>
        <div ref={onHost} className="flex min-h-0 flex-1 flex-col" />
      </SheetContent>
    </Sheet>
  );
}
