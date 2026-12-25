import type { SubagentProgress } from "@brownie/shared";
import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { Markdown } from "@/components/markdown/markdown";
import { WorkingEyes } from "@/components/working-eyes";
import { runInstant } from "@/lib/run-instant";
import { childrenOf } from "./display-passes";
import { formatDuration, formatTokens } from "./format";
import type { Row, SubagentRow, ToolRow } from "./rows";
import { SubagentProgressLine } from "./subagent-progress-line";
import { denialText } from "./tool-call-row";

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

const CHIP: Record<SubagentRow["state"], string> = {
  running: "Running",
  done: "Done",
  failed: "Failed",
  background: "In background",
  stopped: "Stopped",
};

const nonBlank = (v: string | undefined): string | undefined => (v?.trim() ? v : undefined);

/** The newest tool call in a transcript (folded runs included): what the live line says it is doing. */
function newestTool(rows: readonly Row[]): ToolRow | undefined {
  let best: ToolRow | undefined;
  const walk = (list: readonly Row[]) => {
    for (const r of list) {
      if (r.kind === "tool" && (!best || r.seq > best.seq)) best = r;
      walk(childrenOf(r));
    }
  };
  walk(rows);
  return best;
}

/** What the subagent answered: the finished background task's summary for an async call (never its
 *  launch notice), else the call's result. A denied call says why; a launch whose child never joined says
 *  how the launch went (its error). */
function resultText(row: SubagentRow): string | undefined {
  if (row.denial) return denialText(row.denial.reason);
  if (row.async && !unjoined(row)) return row.summary || undefined;
  return row.result?.text || undefined;
}

/** A launch (D37) whose child never joined: no child's figures or note, only the launch's own result. */
const unjoined = (row: SubagentRow) => row.child !== undefined && row.child.taskId === undefined;

/** Where a result would sit, for a harness that reports no subagent text (spec §5, CPO). */
const NO_TEXT_NOTE = "Antigravity doesn't report what subagents write.";

/** "12 tool calls · 41s · 23k tokens" from persisted figures only; undefined when there are none. */
function figuresText(row: SubagentRow): string | undefined {
  const parts: string[] = [];
  if (row.toolUses !== undefined) parts.push(plural(row.toolUses, "tool call", "tool calls"));
  if (row.durationMs !== undefined) parts.push(formatDuration(row.durationMs));
  if (row.tokens !== undefined) parts.push(`${formatTokens(row.tokens)} tokens`);
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/**
 * An `Agent`/`Task` call (U3 §12, Q19, Q30): a header row ("Subagent · type · description" and a state
 * chip), then, indented behind a 1px neutral rule (no fill, no box), the live line while it runs, the
 * result's first lines once done, and, expanded, the prompt, the transcript and the result last, then
 * the persisted figures. The tool bodies in the transcript are the only plates.
 */
export function SubagentCard({
  row,
  expanded,
  onToggle,
  rowProps,
  progress,
  children,
}: {
  row: SubagentRow;
  expanded: boolean;
  onToggle(): void;
  rowProps: Record<string, unknown>;
  progress: SubagentProgress | undefined;
  /** The transcript's rows, rendered by the timeline. */
  children?: ReactNode;
}) {
  const args = row.call.args.op === "subagent" ? row.call.args : undefined;
  // An uncertain child (D27) names nothing: which call it belongs to isn't known, so no Role, type or prompt.
  const named = row.child?.uncertain ? undefined : args;
  // A launched child (D37) has no default type: its harness sends none for `self`.
  const type = nonBlank(named?.subagentType) ?? (row.child ? undefined : "general-purpose");
  const description = nonBlank(named?.description) ?? (row.child ? undefined : row.call.name);
  const prompt = nonBlank(named?.prompt);
  const chip = row.denial ? "Denied" : CHIP[row.state];
  // A denied call never ran: no live line, its denial instead.
  const busy = !row.denial && (row.state === "running" || row.state === "background");
  // Cards are never numbered (that would claim a pairing): an absent part leaves no empty segment.
  const parts = [type, description].filter((p) => p !== undefined);
  return (
    <div data-subagent>
      <button
        type="button"
        aria-expanded={expanded}
        // "in this session": never read as a Brownie spawn block (U3 §12).
        aria-label={["Subagent in this session", ...parts, chip].join(" · ")}
        onClick={(e) => {
          // A keyboard-triggered click (Enter/Space) has detail 0: it toggles without the transition.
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
        <span className="flex min-w-0 flex-1 items-baseline">
          <span className="shrink-0 font-medium">
            Subagent<span className="sr-only"> in this session</span>
          </span>
          {type !== undefined && (
            <>
              <span className="shrink-0 whitespace-pre text-muted-foreground"> · </span>
              <span className="min-w-0 shrink-[2] truncate text-muted-foreground">{type}</span>
            </>
          )}
          {description !== undefined && (
            <>
              <span className="shrink-0 whitespace-pre text-muted-foreground"> · </span>
              <span className="min-w-0 flex-1 truncate">{description}</span>
            </>
          )}
        </span>
        <span
          data-subagent-chip
          className="flex shrink-0 items-center gap-1.5 text-[0.8125rem] text-muted-foreground"
        >
          {row.state === "running" && !row.denial && (
            <span aria-hidden="true" className="inline-flex size-3 items-center justify-center">
              <WorkingEyes />
            </span>
          )}
          {chip}
        </span>
      </button>
      <div
        data-subagent-body
        className="mt-1 ml-3 space-y-2 border-l border-border pl-4 empty:hidden"
      >
        {busy && progress && (
          <SubagentProgressLine progress={progress} tool={newestTool(row.children)} />
        )}
        <SubagentBody row={row} busy={busy} expanded={expanded} prompt={prompt}>
          {children}
        </SubagentBody>
      </div>
    </div>
  );
}

type BodyProps = {
  rowKey: string;
  expanded: boolean;
  prompt: string | undefined;
  /** The persisted figures, once it stopped running. */
  figures: string | undefined;
  /** The transcript's rows. */
  children?: ReactNode;
};

/**
 * The card's body under its live line, picked from the card's data: the result (`ResultBody`), or, for a joined
 * launched child whose harness reports no subagent text (no result once it ended), the figures and the note
 * (`FiguresBody`). A launch whose child never joined (it failed, was denied or stopped) shows its own result.
 */
function SubagentBody({
  row,
  busy,
  expanded,
  prompt,
  children,
}: {
  row: SubagentRow;
  busy: boolean;
  expanded: boolean;
  prompt: string | undefined;
  children?: ReactNode;
}) {
  const result = busy ? undefined : resultText(row);
  const figures = busy ? undefined : figuresText(row);
  const props = { rowKey: row.key, expanded, prompt, figures, children };
  if (!busy && row.child?.taskId !== undefined && result === undefined)
    return <FiguresBody {...props} />;
  return <ResultBody {...props} result={result} />;
}

/** The result's first 3 lines collapsed; expanded, the prompt, the transcript and the result last. */
function ResultBody({
  rowKey,
  expanded,
  prompt,
  figures,
  result,
  children,
}: BodyProps & { result: string | undefined }) {
  const preview = result?.split("\n").slice(0, 3).join("\n");
  return (
    <>
      {!expanded && preview && (
        <p
          data-subagent-preview
          className="line-clamp-3 text-[0.8125rem] leading-[1.125rem] whitespace-pre-line text-muted-foreground [overflow-wrap:anywhere]"
        >
          {preview}
        </p>
      )}
      {expanded && (
        // Its controls belong to the header (`rowOf`): tab order, Esc, focus and scroll anchor.
        <div data-row-body={rowKey} className="space-y-3">
          {prompt && <Markdown source={prompt} variant="work" />}
          {children && <div className="space-y-2">{children}</div>}
          {result && <Markdown source={result} variant="work" />}
        </div>
      )}
      <Figures text={figures} />
    </>
  );
}

/** No subagent text (spec §5, M2): the figures collapsed; expanded, the prompt, the tool rows and the note. */
function FiguresBody({ rowKey, expanded, prompt, figures, children }: BodyProps) {
  return (
    <>
      {expanded && (
        <div data-row-body={rowKey} className="space-y-3">
          {prompt && <Markdown source={prompt} variant="work" />}
          {children && <div className="space-y-2">{children}</div>}
          <p className="text-[0.8125rem] leading-[1.125rem] text-muted-foreground">
            {NO_TEXT_NOTE}
          </p>
        </div>
      )}
      <Figures text={figures} />
    </>
  );
}

function Figures({ text }: { text: string | undefined }) {
  if (!text) return null;
  return (
    <p
      data-subagent-footer
      className="text-[0.8125rem] leading-[1.125rem] text-muted-foreground tabular-nums"
    >
      {text}
    </p>
  );
}

/** "+2 more subagents · 1 running" (U3 §12, Q40): the 4th and later parallel subagents, expanding in
 *  place below the three cards. */
export function SubagentOverflow({
  count,
  running,
  open,
  onToggle,
  rowProps,
  children,
}: {
  count: number;
  running: number;
  open: boolean;
  onToggle(): void;
  rowProps: Record<string, unknown>;
  children?: ReactNode;
}) {
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        // Named like the cards: subagents of this session, never Brownie spawns (U3 §12).
        aria-label={`+${plural(count, "more subagent", "more subagents")} in this session${running > 0 ? ` · ${running} running` : ""}`}
        onClick={(e) => {
          if (e.detail === 0) runInstant(onToggle);
          else onToggle();
        }}
        {...rowProps}
        className="bwn-row flex min-h-8 w-full min-w-0 items-start gap-2 rounded-md px-1 py-1.5 text-left text-sm leading-5"
      >
        <ChevronRight
          aria-hidden="true"
          className={`mt-0.5 size-4 shrink-0 transition-transform duration-150 ease-(--ease-out) motion-reduce:transition-none ${open ? "rotate-90" : ""}`}
        />
        <span className="min-w-0 flex-1 tabular-nums [overflow-wrap:anywhere]">
          {`+${plural(count, "more subagent", "more subagents")}`}
          {running > 0 && <span className="text-muted-foreground">{` · ${running} running`}</span>}
        </span>
      </button>
      {open && <div className="mt-2 space-y-2 pl-6">{children}</div>}
    </div>
  );
}
