import type { AnyEvent } from "@brownie/shared";
import { ChevronRight } from "lucide-react";
import { formatTokens } from "./format";
import { CodePlate, instantOnKeyboard } from "./quiet-line";

/** A full-width rule with a centred label; expandable to the summary when there is one. */
export function CompactionMarker({
  event,
  rowProps,
}: {
  event: Extract<AnyEvent, { type: "compacted" }>;
  rowProps: Record<string, unknown>;
}) {
  // Sizes are optional (Antigravity sends them only when the context shrank, D36): without them, or with a size that
  // didn't fall, the label has no figures, never "0 → 0" or a rising size.
  const { preTokens: pre, postTokens: post } = event;
  const label =
    pre === undefined || post === undefined || post >= pre
      ? `Compacted (${event.trigger})`
      : `Compacted (${event.trigger}) · ${formatTokens(pre)} → ${formatTokens(post)} tokens`;
  const line = (
    <span className="flex items-center gap-3 text-[0.8125rem] leading-[1.125rem] text-muted-foreground">
      <span aria-hidden="true" className="h-px flex-1 bg-border" />
      {label}
      <span aria-hidden="true" className="h-px flex-1 bg-border" />
    </span>
  );
  if (!event.summary) return <div {...rowProps}>{line}</div>;
  return (
    <details className="group">
      {/* biome-ignore lint/a11y/noStaticElementInteractions: a <summary> is the native disclosure button. */}
      <summary
        {...rowProps}
        onClick={instantOnKeyboard}
        className="flex cursor-pointer list-none items-center gap-1.5"
      >
        <ChevronRight
          aria-hidden="true"
          className="size-3.5 text-muted-foreground shrink-0 transition-transform duration-150 ease-(--ease-out) group-open:rotate-90 motion-reduce:transition-none"
        />
        <span className="min-w-0 flex-1">{line}</span>
      </summary>
      <CodePlate>{event.summary}</CodePlate>
    </details>
  );
}
