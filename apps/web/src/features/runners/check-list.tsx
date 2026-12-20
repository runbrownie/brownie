import type { RunnerCheckDto } from "@brownie/shared";
import { CircleAlert, CircleCheck, ExternalLink, TriangleAlert } from "lucide-react";
import { createContext, type ReactNode, use, useState } from "react";
import { CodeText } from "@/components/code-text";
import { CopyButton } from "@/components/copy-feedback";
import { Spinner } from "@/components/ui/spinner";
import { formatClockTime } from "@/features/session/format";
import { linkClass, smallClass } from "@/features/settings/shared";
import { RUNNER_PAGE_COPY as COPY, checkName } from "./messages";

type CheckListState = {
  checks: readonly RunnerCheckDto[];
  checking: boolean;
  lastCheckedAt: string | null;
};

const CheckListContext = createContext<CheckListState | null>(null);

function useCheckList(): CheckListState {
  const ctx = use(CheckListContext);
  if (!ctx) throw new Error("CheckList parts must sit inside <CheckList>");
  return ctx;
}

/**
 * A runner's checks (design C3): the rows in the server's order, never re-sorted, so nothing moves as results land.
 * The rows' copy is the server's (C4, CPO clarifications 10 and 35) and is rendered as is.
 */
function CheckListRoot({ children, ...state }: CheckListState & { children: ReactNode }) {
  return <CheckListContext value={state}>{children}</CheckListContext>;
}

const summaryOf = (checks: readonly RunnerCheckDto[], at: string) =>
  COPY.summary(
    checks.filter((c) => c.status === "failed").length,
    checks.filter((c) => c.status === "warning").length,
    formatClockTime(at, new Date()),
  );

/**
 * A polite region that says "2 failed · 1 warning · Checked 14:32" once when a run ends, never per row and not for
 * the rows the page opened with. Nothing is drawn: the page's status line already carries "Last checked 14:32".
 */
function CheckListAnnouncer() {
  const { checks, checking, lastCheckedAt } = useCheckList();
  const summary = lastCheckedAt && checks.length > 0 ? summaryOf(checks, lastCheckedAt) : null;
  const [wasChecking, setWasChecking] = useState(checking);
  const [announced, setAnnounced] = useState("");
  if (wasChecking !== checking) {
    setWasChecking(checking);
    if (!checking) setAnnounced(summary ?? "");
  }
  return (
    <p role="status" aria-live="polite" className="sr-only">
      {announced}
    </p>
  );
}

/** The rows, each at least 32px; a passed row is its word and name only. */
function CheckListRows() {
  const { checks, checking } = useCheckList();
  if (checks.length === 0) return null;
  return (
    <ul aria-label={COPY.checks} className="grid divide-y divide-border border-y border-border">
      {checks.map((c) => (
        <CheckRow key={c.id} check={c} checking={checking} />
      ))}
    </ul>
  );
}

const STATUS_GLYPH = {
  ok: (
    <CircleCheck role="img" aria-label={COPY.check.ok} className="size-3.5 shrink-0 text-success" />
  ),
  warning: (
    <TriangleAlert
      role="img"
      aria-label={COPY.check.warning}
      className="size-3.5 shrink-0 text-warning"
    />
  ),
  failed: (
    <CircleAlert
      role="img"
      aria-label={COPY.check.failed}
      className="size-3.5 shrink-0 text-destructive"
    />
  ),
} as const;

function CheckRow({ check, checking }: { check: RunnerCheckDto; checking: boolean }) {
  // The row always leads with the check's name. The server's `title` is the name only when the row passed; a warning or
  // failed row's `title` is the result's sentence, which goes below.
  const known = checkName(check.id);
  const name = known ?? check.title;
  const sentence = known && check.status !== "ok" ? check.title : undefined;
  return (
    <li className="grid min-h-8 gap-1 px-2 py-1.5">
      <span className="flex min-w-0 items-start gap-x-2">
        {/* The status slot keeps its width whether it shows a result or Checking…, so nothing shifts. */}
        <span className={`${smallClass} inline-flex w-24 shrink-0 items-center gap-1.5`}>
          {checking ? (
            <>
              <Spinner size="text" />
              <span>{COPY.check.checking}</span>
            </>
          ) : (
            <>
              {STATUS_GLYPH[check.status]}
              <span>{COPY.check[check.status]}</span>
            </>
          )}
        </span>
        <span className="min-w-0 text-sm [overflow-wrap:anywhere]">{name}</span>
      </span>
      {!checking && check.status !== "ok" && <CheckFix check={check} sentence={sentence} />}
    </li>
  );
}

/** A warning or failed row's second part at 13px: the result's sentence, the fix, its command with a Copy button, the command's note, the docs link. */
function CheckFix({ check, sentence }: { check: RunnerCheckDto; sentence: string | undefined }) {
  if (!sentence && !check.fix && !check.command && !check.link) return null;
  return (
    <div className={`${smallClass} grid min-w-0 gap-1 pl-26 text-muted-foreground`}>
      {sentence && <p className="[overflow-wrap:anywhere]">{sentence}</p>}
      {check.fix && (
        <p className="[overflow-wrap:anywhere]">
          <CodeText text={check.fix} />
        </p>
      )}
      {check.command && <CommandBlock command={check.command} />}
      {check.commandNote && <p>{check.commandNote}</p>}
      {check.link && (
        <a
          href={check.link.url}
          target="_blank"
          rel="noreferrer"
          className={`${linkClass} w-fit text-foreground`}
        >
          {check.link.text}
          <ExternalLink aria-hidden="true" className="ml-0.5 inline size-3" />
          <span className="sr-only">(opens in new tab)</span>
        </a>
      )}
    </div>
  );
}

/** A command on a code plate with the code block's Copy button. */
function CommandBlock({ command }: { command: string }) {
  return (
    <div className="group/code relative min-w-0">
      <pre className="overflow-x-auto rounded-md border border-code-border bg-code py-1.5 pr-9 pl-2.5 font-mono text-[0.8125rem] whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]">
        <code>{command}</code>
      </pre>
      <CopyButton text={command} />
    </div>
  );
}

export const CheckList = Object.assign(CheckListRoot, {
  Announcer: CheckListAnnouncer,
  Rows: CheckListRows,
});
