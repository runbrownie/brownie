import type { RunnerStatus } from "@brownie/shared";
import { CircleAlert, TriangleAlert } from "lucide-react";
import { failedCount, RUNNER_COPY, warningCount } from "./messages";

/**
 * A runner's status as the list and the runner page show it (design B3): always the word, with its glyph for Ready (a
 * success dot) and Unreachable (the alert glyph); Unavailable is muted text; failed and warning counts follow it.
 */
export function RunnerStatusLine({
  status,
  failed = 0,
  warnings = 0,
}: {
  status: RunnerStatus;
  failed?: number;
  warnings?: number;
}) {
  return (
    <span className="inline-flex items-center gap-1.5 text-[0.8125rem] leading-[1.125rem]">
      {status === "ready" && (
        <>
          <span
            role="img"
            aria-label={RUNNER_COPY.ready}
            className="size-2 shrink-0 rounded-full bg-success"
          />
          <span>{RUNNER_COPY.ready}</span>
        </>
      )}
      {status === "unreachable" && (
        <>
          <CircleAlert
            role="img"
            aria-label={RUNNER_COPY.unreachable}
            className="size-3.5 shrink-0 text-destructive"
          />
          <span>{RUNNER_COPY.unreachable}</span>
        </>
      )}
      {status === "unavailable" && (
        <span className="text-muted-foreground">{RUNNER_COPY.unavailable}</span>
      )}
      {/* Each count is "· glyph N word": the separator comes before the glyph. */}
      {failed > 0 && (
        <>
          <span aria-hidden="true" className="text-muted-foreground">
            ·
          </span>
          <span className="inline-flex items-center gap-1">
            <CircleAlert aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />
            {failedCount(failed)}
          </span>
        </>
      )}
      {warnings > 0 && (
        <>
          <span aria-hidden="true" className="text-muted-foreground">
            ·
          </span>
          <span className="inline-flex items-center gap-1 text-muted-foreground">
            <TriangleAlert aria-hidden="true" className="size-3.5 shrink-0" />
            {warningCount(warnings)}
          </span>
        </>
      )}
    </span>
  );
}
