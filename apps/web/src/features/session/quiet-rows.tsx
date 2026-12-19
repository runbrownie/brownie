import { SIGN_IN_LOST_NOTICE } from "@brownie/shared";
import { Link } from "@tanstack/react-router";
import { ChevronRight, TriangleAlert } from "lucide-react";
import { UntrustedCode, UntrustedProse } from "@/components/untrusted-text";
import { runInstant } from "@/lib/run-instant";
import { formatDuration, formatLastAt } from "./format";
import { QuietLine } from "./quiet-line";
import type { Row } from "./rows";
import { PlanSteps } from "./tools/todo";

// Quiet rows (spec §17.5): muted lines for what a harness does that is not a tool call. None has the
// working eyes or a spinner, and none animates: plain components with no effects, so a long timeline
// of them costs nothing between changes.

type RetryingRow = Extract<Row, { kind: "retrying" }>;
type WaitingRow = Extract<Row, { kind: "waiting" }>;
type NoticeRowData = Extract<Row, { kind: "notice" }>;
type PlanRowData = Extract<Row, { kind: "plan" }>;

const lastAt = (iso: string) => formatLastAt(new Date(iso), new Date());

/** "Retrying (2/5)…" while the retries go on, "Retried 2 times · last 19:32" (the last one's time) once
 *  anything else follows. The harness's own message is the row's detail. */
export function retryingText(row: RetryingRow): string {
  if (!row.settled)
    return `Retrying (${row.attempt}${row.max !== undefined ? `/${row.max}` : ""})…`;
  return `Retried ${row.count} ${row.count === 1 ? "time" : "times"} · last ${lastAt(row.lastAt)}`;
}

export function RetryingRowView({
  row,
  rowProps,
}: {
  row: RetryingRow;
  rowProps?: Record<string, unknown>;
}) {
  return (
    <QuietLine rowProps={rowProps} detail={row.message || undefined} plain>
      {retryingText(row)}
    </QuietLine>
  );
}

/** "Waiting on subagents", "Sleeping 30s": static text. */
export function waitingText(row: WaitingRow): string {
  if (row.reason === "subagents") return "Waiting on subagents";
  return row.durationMs === undefined ? "Sleeping" : `Sleeping ${formatDuration(row.durationMs)}`;
}

export function WaitingRowView({
  row,
  rowProps,
}: {
  row: WaitingRow;
  rowProps?: Record<string, unknown>;
}) {
  return <QuietLine rowProps={rowProps}>{waitingText(row)}</QuietLine>;
}

/** The notice's raw form: its payload as text (a string as it is, anything else as JSON), or the
 *  event itself when the harness sent none. */
export function noticeRaw(row: NoticeRowData): string {
  const { payload } = row.event;
  if (typeof payload === "string") return payload;
  return JSON.stringify(payload ?? row.event, null, 2);
}

/** A notice: muted text that wraps and never truncates, at least 32px high; a warning pairs its icon
 *  with the word "Warning". Its disclosure (only when the harness sent a payload) shows that payload as untrusted text. Identical
 *  consecutive notices read "3 times · last 19:32". */
export function NoticeRowView({
  row,
  expanded,
  onToggle,
  rowProps,
}: {
  row: NoticeRowData;
  expanded: boolean;
  onToggle(): void;
  rowProps?: Record<string, unknown>;
}) {
  const { text, level } = row.event;
  const hasPayload = row.event.payload !== undefined;
  const content = (
    <>
      {level === "warning" && (
        <>
          <TriangleAlert aria-hidden="true" className="mt-px size-3.5 shrink-0 text-warning" />
          <span className="shrink-0 text-foreground">Warning</span>
        </>
      )}
      <span className="min-w-0 [overflow-wrap:anywhere]">
        <UntrustedProse text={text} />
        {row.count !== undefined && row.lastAt !== undefined && (
          <span className="tabular-nums">{` · ${row.count} times · last ${lastAt(row.lastAt)}`}</span>
        )}
        {/* Runners spec §10.3: a lost ChatGPT sign-in's notice links to where it is signed in again. */}
        {row.event.nativeType === SIGN_IN_LOST_NOTICE && (
          <>
            {" · "}
            <Link
              to="/settings/credentials"
              className="whitespace-nowrap text-foreground underline underline-offset-4 decoration-muted-foreground hover:decoration-ring"
            >
              Open Settings → Credentials
            </Link>
          </>
        )}
      </span>
    </>
  );
  const rowClass =
    "bwn-row flex min-h-8 w-full min-w-0 items-start gap-1.5 rounded-md px-1 py-1.5 text-left text-[0.8125rem] leading-[1.125rem] text-muted-foreground";
  return (
    <div>
      {hasPayload ? (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={(e) => {
            // A keyboard-triggered click (Enter/Space) toggles without the chevron's transition.
            if (e.detail === 0) runInstant(onToggle);
            else onToggle();
          }}
          {...rowProps}
          className={rowClass}
        >
          <ChevronRight
            aria-hidden="true"
            className={`mt-px size-3.5 shrink-0 transition-transform duration-150 ease-(--ease-out) motion-reduce:transition-none ${expanded ? "rotate-90" : ""}`}
          />
          {content}
        </button>
      ) : (
        // No native payload: nothing to disclose, so a plain quiet line (the ⋯ menu's View raw
        // still opens the standard raw event below).
        <div {...rowProps} className={`${rowClass} pl-[1.375rem]`}>
          {content}
        </div>
      )}
      {expanded && (
        // Its controls belong to the row above (`rowOf`): the body carries the row's key.
        <div data-row-body={row.key} className="mt-1 pl-6">
          <UntrustedCode text={noticeRaw(row)} />
        </div>
      )}
    </div>
  );
}

/** "Updated plan · 3/7 done", with the checklist behind it: the same list a plan call shows. */
export function PlanRowView({
  row,
  expanded,
  onToggle,
  rowProps,
}: {
  row: PlanRowData;
  expanded: boolean;
  onToggle(): void;
  rowProps?: Record<string, unknown>;
}) {
  const steps = row.steps.filter((t) => t.text.trim());
  const done = steps.filter((t) => t.status === "completed").length;
  return (
    <div>
      <button
        type="button"
        aria-expanded={expanded}
        onClick={(e) => {
          if (e.detail === 0) runInstant(onToggle);
          else onToggle();
        }}
        {...rowProps}
        className="bwn-row flex min-h-8 w-full min-w-0 items-start gap-2 rounded-md px-1 py-1.5 text-left text-sm leading-5"
      >
        <ChevronRight
          aria-hidden="true"
          className={`mt-0.5 size-4 shrink-0 transition-transform duration-150 ease-(--ease-out) motion-reduce:transition-none ${expanded ? "rotate-90" : ""}`}
        />
        <span className="min-w-0 flex-1 truncate">
          Updated plan
          {steps.length > 0 && (
            <span className="text-muted-foreground">
              {" "}
              · {done}/{steps.length} done
            </span>
          )}
        </span>
      </button>
      {expanded && (
        <div data-row-body={row.key} className="mt-1 pl-6">
          <PlanSteps steps={steps} />
        </div>
      )}
    </div>
  );
}
