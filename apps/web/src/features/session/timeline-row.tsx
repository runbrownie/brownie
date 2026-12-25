import {
  type AnyEvent,
  type ServerEvent,
  type SubagentProgress,
  THIS_MACHINE_HOST,
} from "@brownie/shared";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { CircleAlert, CircleX, GitFork, ShieldAlert, TriangleAlert } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Button } from "@/components/ui/button";
import { Isolated, UntrustedCode, UntrustedReason } from "@/components/untrusted-text";
import { useAgentSummary } from "@/features/agents/use-agent-summary";
import { CONFIG_PAGE_COPY } from "@/features/config/messages";
import { usePrincipal } from "@/features/principals/use-principal";
import { NoBreakHyphens, OpenRunnerLink } from "@/features/runners/runner-notice";
import { RESTORED_WAKE, START_OVER } from "@/features/sessions/copy";
import { credentialsQueryOptions } from "@/features/settings/api";
import { TaskBadge } from "@/features/tasks/task-badge";
import { RunnerOffWhy } from "./agent-details";
import { AgentText } from "./agent-text";
import { CommandBlock, CommandOutput } from "./command-rows";
import { CompactionMarker } from "./compaction-marker";
import { ConfigChangedLine } from "./config-changed-line";
import { groupOpen } from "./display-passes";
import { formatDuration, formatDurationShort, formatLastAt, formatTokens } from "./format";
import { formatBy } from "./format-by";
import { MessageBlock } from "./message-block";
import { OutgoingMessage } from "./outgoing-message";
import { PeerLine } from "./peer-line";
import { QuietLine } from "./quiet-line";
import { NoticeRowView, PlanRowView, RetryingRowView, WaitingRowView } from "./quiet-rows";
import { ReportFactRow } from "./report-fact-row";
import { NestedRow } from "./row-chrome";
import { isNoticeKind, type Row } from "./rows";
import { SessionBlock } from "./session-block";
import { Actor, SpawnBlock, TerminateLine, terminatedPhrase } from "./spawn-block";
import { resetPhrase } from "./status-badge";
import { SubagentCard, SubagentOverflow } from "./subagent-card";
import type { RowProgress } from "./timeline-item";
import { ToolCallRow } from "./tool-call-row";
import { WorkGroup } from "./work-group";

const Mono = ({ children }: { children: ReactNode }) => (
  <span className="font-mono">{children}</span>
);
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "Hibernated after 70 minutes idle" … (S5 UI design §3.3), by the hibernate path's reason. */
function hibernatedText(e: Extract<AnyEvent, { type: "hibernated" }>): ReactNode {
  switch (e.reason) {
    case "warm_window":
      return e.idleMinutes === undefined
        ? "Hibernated"
        : `Hibernated after ${plural(e.idleMinutes, "minute", "minutes")} idle`;
    case "crons_stopped":
      return e.by ? (
        <>
          Hibernated: <Actor by={e.by} /> stopped its crons
        </>
      ) : (
        "Hibernated: its crons were stopped"
      );
    case "apply_changes":
      return "Hibernated to apply changes";
    case "shutdown":
      return "Hibernated: the server stopped";
    case "archived":
      return "Stopped: the agent was archived";
    case "moved":
      // A spawned agent stopped by its spawner's move (CPO cl.42): the runner and spawner recorded when it stopped.
      return e.runner && e.by ? (
        <>
          Stopped to move to {e.runner} with <Actor by={e.by} />.
        </>
      ) : (
        "Hibernated"
      );
    default:
      return "Hibernated";
  }
}

/** The S3 start line, refined by why the process started. */
function startedText(e: Extract<AnyEvent, { type: "process_started" }>): string {
  if (e.reason === "crash_recovery") return "Resumed after a crash";
  if (e.reason === "restart" || e.reason === "auth_retry") return "Restarted";
  if (e.reason === "boot_resume") return "Resumed after the server restarted";
  if (e.reason === "unarchived" || e.reason === "ex_main_restore") return RESTORED_WAKE;
  return e.resumed ? "Woke up" : "Started";
}

function lostText(e: Extract<AnyEvent, { type: "background_work_lost" }>): ReactNode {
  const items = [
    ...e.tasks.map((t) => `${t.description ?? t.taskId} (background)`),
    ...e.crons.map((c) => `${c.humanSchedule?.toLowerCase() ?? c.cronId} (cron)`),
  ];
  if (e.reason === "crons_stopped")
    return (
      <>
        Stopped by {e.by ? <Actor by={e.by} /> : "a human"}: {items.join(" · ")}
      </>
    );
  const when = e.reason === "terminated" ? "it was terminated" : "the process stopped";
  return `Lost when ${when}: ${items.join(" · ")}`;
}

/** "Worked 2m 13s · 14 tool calls · $0.42 est." (U3 §5.3); zero counts and sub-cent costs are left out. */
export function footerText(row: Extract<Row, { kind: "turn_footer" }>): string {
  const parts: string[] = [];
  if (row.toolCalls) parts.push(`${row.toolCalls} tool call${row.toolCalls === 1 ? "" : "s"}`);
  if (row.costUsd === null) {
    if (row.tokens > 0)
      parts.push(`${formatTokens(row.tokens)} ${row.tokens === 1 ? "token" : "tokens"}`);
  } else if (row.costUsd >= 0.01) parts.push(`$${row.costUsd.toFixed(2)} est.`);
  const time = formatDuration(row.durationMs);
  const head = row.origin
    ? `Woke for ${row.origin === "cron" ? "a cron" : "a background task"} · ${time}`
    : `Worked ${time}`;
  return [head, ...parts].join(" · ");
}

/** "4m" for a takeover that lasted 4 minutes. */
function heldFor(from: string, to: string): string {
  return formatDurationShort(new Date(to).getTime() - new Date(from).getTime());
}

/** Why an automatic hand-back ended the driver's turn (viewport spec §7). The row can't tell a terminated
 *  agent from an archived one, so agent_ended stays general. */
const HANDBACK_END: Record<
  Exclude<
    Extract<AnyEvent, { type: "viewport_handback" }>["reason"],
    "handed_back" | "cancelled" | "stop_failed"
  >,
  string
> = {
  idle: "no input for 10 minutes",
  disconnected: "their connection dropped",
  server_restart: "Brownie restarted",
  agent_ended: "the agent ended",
};

function handbackText(e: Extract<AnyEvent, { type: "viewport_handback" }>): ReactNode {
  const driver = <Actor by={e.driver} />;
  if (e.reason === "cancelled") return <>{driver} cancelled taking over the browser</>;
  if (e.reason === "stop_failed")
    return <>{driver}'s takeover of the browser didn't go ahead: its background work didn't stop</>;
  if (e.reason === "handed_back")
    return (
      <>
        {driver} handed the browser back after {heldFor(e.from, e.to)}
        {e.note ? (
          <>
            : “<Isolated>{e.note}</Isolated>”
          </>
        ) : null}
      </>
    );
  return (
    <>
      {driver}'s turn at the browser ended: {HANDBACK_END[e.reason]} · {heldFor(e.from, e.to)}
    </>
  );
}

/** What started a turn the takeover interrupted (D33): only what is known, never "a cron or a task" guessed. */
function interruptedCause(e: Extract<AnyEvent, { type: "viewport_turn_interrupted" }>): ReactNode {
  if (e.cause === "cron")
    return e.cron ? (
      <>
        {" "}
        (a cron: <Isolated>{e.cron.humanSchedule}</Isolated>)
      </>
    ) : (
      " (a cron)"
    );
  if (e.cause === "task") return " (a finished task)";
  return null;
}

/** Task names are agent-written: curly-quoted and joined "“a”, “b” and “c”". */
function quotedList(names: string[]): string {
  const q = names.map((n) => `“${n}”`);
  return q.length < 2 ? q.join("") : `${q.slice(0, -1).join(", ")} and ${q[q.length - 1]}`;
}

/** Quiet-line copy, S3 UI design §4.1 and S5 UI design §3.3. Never pids, container ids, exit codes or
 *  signals: those stay in the expandable detail. */
export function quietText(e: AnyEvent, interrupted: boolean): ReactNode {
  switch (e.type) {
    case "process_started":
      return startedText(e);
    case "exited":
      return e.expected ? (
        "The process stopped"
      ) : (
        <span className="text-foreground">The process stopped unexpectedly</span>
      );
    case "session_reset":
      // Its own line (`StartedOverLine`): the link and the Chief of Staff's variant.
      return null;
    case "spawned":
      return (
        <>
          Spawned by <Actor by={e.by} /> from profile <Mono>{e.profile}</Mono>
        </>
      );
    case "terminated":
      return <>Terminated {terminatedPhrase(e.by)}</>;
    case "control": {
      const by = <Actor by={e.by} />;
      if (e.cmd === "interrupt") return <>{by} interrupted</>;
      if (e.cmd === "restart") return <>Restarted by {by}</>;
      if (e.cmd === "compact")
        return e.arg ? (
          <>
            {by} asked to compact: {e.arg}
          </>
        ) : (
          <>{by} asked to compact</>
        );
      return <>{by} cleared the session</>;
    }
    case "turn_end":
      return interrupted || e.terminalReason?.startsWith("aborted")
        ? "Turn interrupted"
        : "Turn ended with an error";
    case "delivery_failed":
      return `Not delivered: ${e.reason}. It will be sent again on the next start.`;
    case "compact_failed":
      return e.trigger === "manual" ? `Compact skipped: ${e.error}` : "Auto-compaction skipped";
    case "model_fallback":
      return `Switched to a fallback model: ${e.message}`;
    case "background_task_started":
      return `Background task started: ${e.description ?? e.kind}`;
    case "background_task_finished":
      return `Background task ${e.outcome}: ${e.summary}`;
    case "cron_created":
      return `Cron created: ${e.humanSchedule.toLowerCase()}${e.durable ? " (kept on disk)" : ""}`;
    case "cron_deleted":
      return "Cron deleted";
    case "hibernated":
      return hibernatedText(e);
    case "container":
      return e.action === "recreated" ? (
        "Container re-created: image or mounts changed"
      ) : (
        <>
          Container created (<Mono>{e.image}</Mono>)
        </>
      );
    case "cleanup":
      return e.container
        ? "Stopped the container to clear leftover processes"
        : `Stopped ${plural(e.killedProcesses ?? 0, "leftover process", "leftover processes")}`;
    case "stop_escalated":
      return "The process didn't stop in time, so it was killed";
    case "background_work_lost":
      return lostText(e);
    case "reconciled":
      return "Cleaned up after the server restarted";
    case "rate_limit_paused":
      return (
        <>
          Rate limit reached on credential <Mono>{e.credential}</Mono>. Paused
          {resetPhrase({ rateLimitedUntil: e.until, rateLimitExact: e.exact })?.joined ?? ""}.
        </>
      );
    case "rate_limit_reset":
      return (
        <>
          Rate limit on credential <Mono>{e.credential}</Mono> reset
        </>
      );
    case "restart_pending":
      return "Restart pending: credential changed";
    case "restart_applied":
      return "Restarted to apply the new credential";
    case "mcp_unavailable":
      return "Brownie tools didn't connect in this process, so it can't send messages until it restarts. Messages to it still arrive.";
    case "interrupt_unconfirmed":
      return "The turn didn't confirm the stop within 10 seconds, so held messages were sent anyway.";
    case "viewport_takeover":
      return (
        <>
          <Actor by={e.by} /> took over the browser
          {e.stoppedBackground?.length ? " and stopped its background work" : ""}
        </>
      );
    case "viewport_handback":
      return handbackText(e);
    case "viewport_turn_interrupted":
      return (
        <>
          Stopped a turn it started on its own{interruptedCause(e)}: <Actor by={e.by} /> has the
          browser.
        </>
      );
    case "viewport_tasks_stopped":
      return (
        <>
          <Actor by={e.by} /> stopped {e.tasks.length ? quotedList(e.tasks) : "background tasks"} to
          take over the browser{e.tookOver ? "" : "; the takeover didn't go ahead"}
        </>
      );
    case "handoff_requested":
      // The reason is the agent's own text: plain, bidi-isolated, controls as tokens, never markdown (viewport spec §7).
      return (
        <>
          Asked <Actor by={e.to} /> to take over its browser: <UntrustedReason text={e.reason} />
        </>
      );
    case "viewport_driver_moved":
      return (
        <>
          <Actor by={e.by} /> moved the browser to{" "}
          {e.to ? <Isolated>{e.to}</Isolated> : "another window"}
        </>
      );
    default: {
      // Every Brownie event has its copy above (config_changed has its own line): a new one fails to compile here
      // instead of showing its raw type. A harness event with no case keeps its type as a last resort.
      const harnessEvent:
        | Exclude<typeof e, ServerEvent>
        | Extract<typeof e, { type: "config_changed" }> = e;
      return harnessEvent.type;
    }
  }
}

/** Expandable detail for quiet lines that carry one (exit code and stderr tail, the raw auto-compact
 *  error). */
function quietDetail(e: AnyEvent): string | undefined {
  if (e.type === "exited" && !e.expected) {
    const how = e.code !== null ? `Exit code ${e.code}` : `Signal ${e.signal ?? "unknown"}`;
    return e.stderrTail ? `${how}\n${e.stderrTail}` : how;
  }
  if (e.type === "compact_failed" && e.trigger === "auto") return e.error;
  if (e.type === "mcp_unavailable") return e.status;
  return undefined;
}

const WARN = new Set([
  "delivery_failed",
  "compact_failed",
  "stop_escalated",
  "background_work_lost",
  "rate_limit_paused",
  "restart_pending",
  "mcp_unavailable",
  "interrupt_unconfirmed",
  "viewport_turn_interrupted",
  "viewport_tasks_stopped",
]);

function quietIcon(e: AnyEvent): ReactNode {
  // One crash is red once: the unexpected exit, never a separate crimson error row.
  if (e.type === "exited" && !e.expected)
    return <CircleAlert aria-hidden="true" className="text-destructive" />;
  if (e.type === "spawned") return <GitFork aria-hidden="true" />;
  if (e.type === "terminated") return <CircleX aria-hidden="true" />;
  if (e.type === "viewport_tasks_stopped" && e.tookOver) return undefined; // an upgrade's stop: the takeover went ahead
  // A takeover that didn't go ahead because its stop failed: a failure, like the stop row beside it.
  if (e.type === "viewport_handback" && e.reason === "stop_failed")
    return <TriangleAlert aria-hidden="true" />;
  return WARN.has(e.type) ? <TriangleAlert aria-hidden="true" /> : undefined;
}

const FIX_LINK =
  "text-[0.8125rem] leading-[1.125rem] text-foreground underline underline-offset-4 decoration-muted-foreground hover:decoration-ring";

/**
 * A runner error's way out: the agent's runner page, or (on this machine's Host runner, which is unavailable only when
 * Host runners are off) how to turn them on. A past row keeps its words and its way out: it never reads the runner's
 * status today, which only the live surfaces (the header, Now) show.
 */
function RunnerFix({ agentRef }: { agentRef: string }) {
  const runner = useAgentSummary(agentRef, { refetchOnMount: false })?.runner;
  if (runner && runner.name !== THIS_MACHINE_HOST) return <OpenRunnerLink name={runner.name} />;
  return <RunnerOffWhy />;
}

/** Where an error's `fix` points (spec §15, UI design §4.4). */
function FixLink({
  fix,
  agentRef,
  spawned,
}: {
  fix: NonNullable<Extract<AnyEvent, { type: "error" }>["fix"]>;
  agentRef: string;
  spawned?: boolean;
}) {
  // A spawned agent's configuration is fixed (the server drops these fixes for it, spec §8): never link to a page
  // that can only show it read-only.
  if (spawned && (fix === "credential" || fix === "config")) return null;
  const cls = FIX_LINK;
  // A missing credential: Configure, at the Run settings section (§13.3a).
  if (fix === "credential")
    return (
      <Link
        to="/agents/$ref/config"
        params={{ ref: agentRef }}
        search={{ section: "run-settings" }}
        className={cls}
      >
        {CONFIG_PAGE_COPY.configure}
      </Link>
    );
  // Nothing to link to: an operator has to allow Host runners (S5 UI design §3.2). The row
  // explains how, as Agent details' Runner section does.
  if (fix === "runner") return <RunnerFix agentRef={agentRef} />;
  // The agent's own configuration files (one that fails its schema, a skill that doesn't resolve).
  if (fix === "config")
    return (
      <Link to="/agents/$ref/config" params={{ ref: agentRef }} className={cls}>
        {CONFIG_PAGE_COPY.configure}
      </Link>
    );
  const target = {
    credentials: { to: "/settings/credentials", label: "Credentials" },
    secrets: { to: "/settings/secrets", label: "Secrets" },
  } as const;
  const { to, label } = target[fix];
  return (
    <Link to={to} className={cls}>
      Open Settings → {label}
    </Link>
  );
}

type ErrorEvent = Extract<AnyEvent, { type: "error" }>;

/** Antigravity's credential refusals (spec §6): the driver's codes, with agy's own text as the message. */
const AGY_REFUSALS = new Set(["agy_out_of_quota", "agy_sign_in", "agy_key_rejected"]);
const isAgyRefusal = (e: ErrorEvent) => e.code !== undefined && AGY_REFUSALS.has(e.code);

/** Brownie's sentence for an Antigravity refusal (spec §6, CPO, final), as the server words it for the agent; undefined
 *  while the credential it needs is unknown. */
function agyRefusalSentence(
  code: string | undefined,
  name: string | undefined,
  kind: string | undefined,
): string | undefined {
  if (code === "agy_key_rejected") return "Google rejected this key.";
  if (name === undefined) return undefined;
  if (code === "agy_out_of_quota") return `Antigravity credential ${name} is out of quota.`;
  // A lost Google sign-in needs signing in again; for a key, agy's "Authentication required" is Google's rejection.
  if (code === "agy_sign_in" && kind !== undefined)
    return kind === "google"
      ? `Antigravity credential ${name} needs you to sign in again.`
      : "Google rejected this key.";
  return undefined;
}

/**
 * An Antigravity refusal (spec §16 S9): the header is Brownie's sentence, never agy's "⚠" text, which is untrusted and
 * waits behind Show details. Its way out is the agent's credential in Settings › Credentials (`?credential=`).
 */
function AgyRefusalRow({
  row,
  agentRef,
  rowProps,
  fallback,
}: {
  row: Extract<Row, { kind: "error" }>;
  agentRef: string;
  rowProps: Record<string, unknown>;
  /** The stored row, while the sentence's credential is unknown (none resolves, or still loading). */
  fallback: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const name = useAgentSummary(agentRef, { refetchOnMount: false })?.credential ?? undefined;
  const kind = useQuery({
    ...credentialsQueryOptions,
    enabled: row.event.code === "agy_sign_in" && name !== undefined,
    select: (list) => list.find((c) => c.name === name)?.kind,
  }).data;
  const sentence = agyRefusalSentence(row.event.code, name, kind);
  if (sentence === undefined) return fallback;
  return (
    <div {...rowProps} className="space-y-1">
      <p className="flex items-center gap-1.5 text-sm">
        <CircleAlert aria-hidden="true" className="size-4 shrink-0 text-destructive" />
        <span className="min-w-0">
          {sentence}
          {row.count !== undefined && row.lastAt !== undefined && (
            <span className="text-muted-foreground tabular-nums">
              {` · ${row.count} times · last ${formatLastAt(new Date(row.lastAt), new Date())}`}
            </span>
          )}
        </span>
      </p>
      <p className="text-[0.8125rem] leading-[1.125rem] text-muted-foreground">
        {name !== undefined && (
          <>
            <Link to="/settings/credentials" search={{ credential: name }} className={FIX_LINK}>
              Open Settings → Credentials
            </Link>
            {" · "}
          </>
        )}
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
          className="underline-offset-4 hover:underline"
        >
          {open ? "Hide details" : "Show details"}
        </button>
      </p>
      {open && <UntrustedCode text={row.event.message} />}
    </div>
  );
}

/** Who started over: a person by their display name in plain text, an agent (or a word) as `Actor` does. */
function Starter({ by }: { by: string }) {
  const b = formatBy(by);
  const found = usePrincipal(b.kind === "mention" ? b.ref : "");
  if (found.status === "found" && found.principal.kind === "human" && !found.principal.deleted)
    return <UntrustedReason text={found.principal.name} />;
  return <Actor by={by} />;
}

/**
 * The fresh conversation's first row after Start over (design §6.2): who did it, where the earlier conversation went and
 * a ghost Open it. A Chief of Staff's says it is kept, where another agent's says it is under Sessions. A row Reset session wrote
 * before Start over has no ended session (its conversation was dropped): it says only who started over.
 */
function StartedOverLine({
  by,
  chiefOfStaff,
  endedSession,
  rowProps,
}: {
  by: string;
  chiefOfStaff?: boolean;
  endedSession: string | undefined;
  rowProps?: Record<string, unknown>;
}) {
  // Neutral (no tail) until the agent's kind is known.
  const tail = endedSession
    ? START_OVER.row(chiefOfStaff === undefined ? undefined : chiefOfStaff ? "chief" : "other")
    : "";
  return (
    <QuietLine rowProps={rowProps}>
      Started over by <Starter by={by} />.{tail && ` ${tail}`}
      {endedSession && (
        <>
          {" "}
          <Button variant="ghost" size="xs" asChild>
            <Link to="/agents/$ref/chat" params={{ ref: endedSession }}>
              {START_OVER.openIt}
            </Link>
          </Button>
        </>
      )}
    </QuietLine>
  );
}

export interface TimelineRowProps {
  agentRef: string;
  /** The session's agent is a spawned one (no edit page). */
  spawned?: boolean;
  /** The session's agent is a Chief of Staff; undefined while unknown. */
  chiefOfStaff?: boolean;
  row: Row;
  expanded: ReadonlySet<string>;
  /** Flips a row's key; for a group, `inner` names its calls: closing it collapses them too. */
  toggle(key: string, inner?: readonly string[]): void;
  rowProps(row: Row): Record<string, unknown>;
  failedIds: ReadonlySet<string>;
  interruptedEnds: ReadonlySet<number>;
  /** A tool row's time, in its own line on hover or focus (U3 §7.5): a top-level row's or a folded
   *  run's call's, never a tool's nested children's. */
  toolTime?: string;
  /** The row is a folded run's call (`NestedRow`): its time follows its own box's hover and focus. */
  nested?: boolean;
  /** Live progress: a subagent card's entry, or an overflow row's children's (U3 §12). */
  progress?: RowProgress;
}

export function TimelineRow(props: TimelineRowProps) {
  const { row, expanded, toggle, rowProps, failedIds, interruptedEnds } = props;
  // Rows nested under this one never take its progress.
  const inner = { ...props, progress: undefined };
  const rp = rowProps(row);
  switch (row.kind) {
    case "message":
      return (
        <div {...rp}>
          <MessageBlock
            from={row.message.from}
            fromKind={row.message.fromKind}
            // `task_assigned` and `task_update` are from Brownie; a `task_comment` is from its author.
            system={isNoticeKind(row.message.kind)}
            body={row.message.body}
            urgent={row.message.urgent}
            at={row.at}
            failed={failedIds.has(row.message.id)}
            attachments={row.message.attachments}
            agentRef={props.agentRef}
            redirectedFrom={row.message.redirectedFrom}
            {...(row.message.kind === "scheduled" && row.message.scheduleKey
              ? {
                  scheduled: {
                    key: row.message.scheduleKey,
                    by: row.message.by,
                    byKind: row.message.byKind,
                    due: row.message.due,
                    late: row.message.late,
                    firings: row.message.firings,
                  },
                }
              : {})}
            badge={
              row.message.taskKey ? (
                <TaskBadge
                  taskKey={row.message.taskKey}
                  title={row.message.taskTitle}
                  link={{
                    comment:
                      row.message.kind === "task_comment" ? row.message.commentId : undefined,
                  }}
                />
              ) : undefined
            }
          />
        </div>
      );
    case "report_fact":
      return <ReportFactRow row={row} rowProps={rp} />;
    case "peer":
      return <PeerLine envelope={row.envelope} rowProps={rp} />;
    case "outgoing":
      return (
        <OutgoingMessage
          row={row}
          showCall={expanded.has(row.key)}
          onToggleCall={() => toggle(row.key)}
          rowProps={rp}
        />
      );
    case "spawn":
      return (
        <SpawnBlock
          agentRef={props.agentRef}
          row={row}
          showCall={expanded.has(row.key)}
          onToggleCall={() => toggle(row.key)}
          rowProps={rp}
        />
      );
    case "session":
      return (
        <SessionBlock
          agentRef={props.agentRef}
          row={row}
          showCall={expanded.has(row.key)}
          onToggleCall={() => toggle(row.key)}
          rowProps={rp}
        />
      );
    case "terminate":
      return <TerminateLine row={row} rowProps={rp} />;
    case "text":
      return (
        <div {...rp}>
          <AgentText
            text={row.text}
            live={row.live === true}
            capped={row.capped === true}
            head={row.head}
            at={row.at}
          />
        </div>
      );
    case "tool":
      return (
        <ToolCallRow
          row={row}
          expanded={expanded.has(row.key)}
          onToggle={() => toggle(row.key)}
          rowProps={rp}
          time={props.toolTime}
          nested={props.nested}
        >
          {row.children.map((c) => (
            <TimelineRow key={c.key} {...inner} toolTime={undefined} nested={false} row={c} />
          ))}
        </ToolCallRow>
      );
    case "subagent":
      return (
        <SubagentCard
          row={row}
          expanded={expanded.has(row.key)}
          onToggle={() => toggle(row.key)}
          rowProps={rp}
          progress={
            Array.isArray(props.progress) ? undefined : (props.progress as SubagentProgress)
          }
        >
          {row.children.map((c) => (
            // Each nested row keeps its own ⋯ and gutter time (U3 §7.5), one plate deep.
            <NestedRow
              key={c.key}
              row={c}
              agentRef={props.agentRef}
              focusable={rowProps(c).tabIndex === 0}
              callShown={expanded.has(c.key)}
              onToggleCall={() => toggle(c.key)}
            >
              <TimelineRow
                {...inner}
                row={c}
                toolTime={c.kind === "tool" ? c.at : undefined}
                nested={c.kind === "tool"}
              />
            </NestedRow>
          ))}
        </SubagentCard>
      );
    case "subagent_overflow": {
      const open = groupOpen(row, expanded);
      const list = Array.isArray(props.progress) ? props.progress : undefined;
      return (
        <SubagentOverflow
          count={row.children.length}
          running={row.running}
          open={open}
          onToggle={() =>
            toggle(
              row.key,
              row.children.map((c) => c.key),
            )
          }
          rowProps={rp}
        >
          {open &&
            row.children.map((c, i) => (
              <NestedRow
                key={c.key}
                row={c}
                agentRef={props.agentRef}
                focusable={rowProps(c).tabIndex === 0}
                callShown={expanded.has(c.key)}
                onToggleCall={() => toggle(c.key)}
              >
                <TimelineRow {...inner} row={c} progress={list?.[i]} />
              </NestedRow>
            ))}
        </SubagentOverflow>
      );
    }
    case "work_group": {
      const open = groupOpen(row, expanded);
      return (
        <WorkGroup
          row={row}
          open={open}
          onToggle={() =>
            toggle(
              row.key,
              row.children.map((c) => c.key),
            )
          }
          rowProps={rp}
        >
          {open &&
            row.children.map((c) => (
              // Each call keeps its own ⋯ (U3 §7.5) and, like a top-level tool row, its time in its
              // own line; its tab stop is rowProps'.
              <NestedRow
                key={c.key}
                row={c}
                agentRef={props.agentRef}
                focusable={rowProps(c).tabIndex === 0}
                callShown={expanded.has(c.key)}
                onToggleCall={() => toggle(c.key)}
              >
                <TimelineRow {...inner} row={c} toolTime={c.at} nested />
              </NestedRow>
            ))}
        </WorkGroup>
      );
    }
    case "orphan_result":
      return <QuietLine rowProps={rp}>Result for an earlier call</QuietLine>;
    case "compaction":
      return <CompactionMarker event={row.event} rowProps={rp} />;
    case "error": {
      const stored = (
        <div {...rp} className="space-y-1">
          <p className="flex items-center gap-1.5 text-sm">
            <CircleAlert aria-hidden="true" className="size-4 shrink-0 text-destructive" />
            <span className="min-w-0">
              {row.event.fix === "runner" ? (
                <NoBreakHyphens>{row.event.message}</NoBreakHyphens>
              ) : (
                row.event.message
              )}
              {row.count !== undefined && row.lastAt !== undefined && (
                <span className="text-muted-foreground tabular-nums">
                  {` · ${row.count} times · last ${formatLastAt(new Date(row.lastAt), new Date())}`}
                </span>
              )}
              {row.event.fix === "runner" && (
                // The runner's way out is a unit of the sentence line (DESIGN's inline-unit rule), not its own line.
                <>
                  {" · "}
                  <FixLink fix="runner" agentRef={props.agentRef} spawned={props.spawned} />
                </>
              )}
            </span>
          </p>
          {row.event.fix && row.event.fix !== "runner" && (
            <p>
              <FixLink fix={row.event.fix} agentRef={props.agentRef} spawned={props.spawned} />
            </p>
          )}
          {row.event.detail && (
            <p className="font-mono text-[0.8125rem] leading-[1.125rem] text-muted-foreground [overflow-wrap:anywhere]">
              {row.event.detail}
            </p>
          )}
        </div>
      );
      if (isAgyRefusal(row.event))
        return (
          <AgyRefusalRow row={row} agentRef={props.agentRef} rowProps={rp} fallback={stored} />
        );
      return stored;
    }
    case "denied":
      return (
        <QuietLine
          rowProps={rp}
          icon={<ShieldAlert aria-hidden="true" />}
          detail={row.event.reason}
        >
          <span className="flex min-w-0 gap-1.5">
            <span className="shrink-0 text-foreground">Denied: {row.event.toolName}</span>
            <span className="truncate">{row.event.reason}</span>
          </span>
        </QuietLine>
      );
    case "turn_footer":
      return <QuietLine rowProps={rp}>{footerText(row)}</QuietLine>;
    case "notice":
      return (
        <NoticeRowView
          row={row}
          expanded={expanded.has(row.key)}
          onToggle={() => toggle(row.key)}
          rowProps={rp}
        />
      );
    case "retrying":
      return <RetryingRowView row={row} rowProps={rp} />;
    case "waiting":
      return <WaitingRowView row={row} rowProps={rp} />;
    case "plan":
      return (
        <PlanRowView
          row={row}
          expanded={expanded.has(row.key)}
          onToggle={() => toggle(row.key)}
          rowProps={rp}
        />
      );
    case "command":
      return (
        <div {...rp}>
          <CommandBlock
            by={row.by}
            fromKind={row.fromKind}
            text={row.text}
            at={row.at}
            pending={row.pending}
          />
        </div>
      );
    case "command_output":
      return <CommandOutput command={row.command} text={row.text} rowProps={rp} />;
    case "quiet":
      if (row.event.type === "config_changed")
        return (
          <ConfigChangedLine
            by={row.event.by}
            changes={row.event.changes}
            requestedBy={row.event.requestedBy}
            rowProps={rp}
          />
        );
      if (row.event.type === "session_reset")
        return (
          <StartedOverLine
            by={row.event.by}
            chiefOfStaff={props.chiefOfStaff}
            endedSession={row.event.endedSession}
            rowProps={rp}
          />
        );
      return (
        <QuietLine rowProps={rp} icon={quietIcon(row.event)} detail={quietDetail(row.event)}>
          {quietText(row.event, interruptedEnds.has(row.seq))}
        </QuietLine>
      );
  }
}
