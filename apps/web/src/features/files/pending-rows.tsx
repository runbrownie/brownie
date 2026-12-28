import type { ApiError } from "@brownie/shared";
import { File } from "lucide-react";
import { Button } from "@/components/ui/button";
import { visibleControls } from "@/components/untrusted-text";
import { type Pending, useChanges } from "@/features/files/changes";
import { RefusedChange } from "@/features/files/files-unavailable";
import { formatSize } from "@/features/files/format";

function Row({ row }: { row: Pending }) {
  const changes = useChanges();
  if (!changes) return null;
  const { actions, state } = changes;
  const { status } = row;
  const percent =
    status.kind === "sending"
      ? Math.min(100, Math.round((status.sent / Math.max(1, row.file.size)) * 100))
      : 0;
  return (
    <li className="grid gap-1 border-b px-2 py-1.5 text-[0.8125rem] leading-[1.125rem]">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 sm:flex-nowrap">
        <File aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        {status.kind === "clash" ? (
          <span className="min-w-0 flex-1 break-words">{visibleControls(row.name)} exists</span>
        ) : (
          <span className="min-w-0 flex-1 break-words">{visibleControls(row.name)}</span>
        )}
        <span className="shrink-0 text-muted-foreground tabular-nums">
          {status.kind === "sending" ? `${percent}%` : formatSize(row.file.size)}
        </span>
        {status.kind === "clash" && (
          // Below sm the actions take their own line under the sentence, so the name keeps its room.
          <div className="flex basis-full flex-wrap items-center gap-2 pl-6 sm:basis-auto sm:flex-nowrap sm:pl-0">
            {state.canChange && (
              <>
                <Button variant="ghost" size="sm" onClick={() => actions.replace(row.id)}>
                  Replace
                </Button>
                <Button variant="ghost" size="sm" onClick={() => actions.keepBoth(row.id)}>
                  Keep both
                </Button>
              </>
            )}
            <Button variant="ghost" size="sm" onClick={() => actions.dismiss(row.id)}>
              Skip
            </Button>
          </div>
        )}
        {status.kind === "failed" && (
          <Button variant="ghost" size="sm" onClick={() => actions.dismiss(row.id)}>
            Remove
          </Button>
        )}
      </div>
      {status.kind === "sending" && (
        <div
          role="progressbar"
          aria-label={`Uploading ${row.name}`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          className="h-1.5 overflow-hidden rounded-full bg-muted"
        >
          <div className="h-full bg-foreground" style={{ width: `${percent}%` }} />
        </div>
      )}
      {status.kind === "failed" && <p className="pl-6 text-destructive">{status.reason}</p>}
    </li>
  );
}

/** Files added together that none of could be changed for now: one line for all of them. */
function RefusedRow({ rows, error }: { rows: readonly Pending[]; error: ApiError }) {
  const changes = useChanges();
  const what = rows.length === 1 ? visibleControls(rows[0]?.name ?? "") : `${rows.length} files`;
  return (
    <li className="flex flex-wrap items-start gap-x-2 border-b px-2 py-1.5 text-[0.8125rem] leading-[1.125rem] sm:flex-nowrap">
      <File aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
      <p className="min-w-0 flex-1 text-destructive [overflow-wrap:anywhere]">
        <RefusedChange what={`Couldn't upload ${what}.`} error={error} />
      </p>
      {/* Below sm it takes its own line, so the sentence keeps its room. */}
      <div className="basis-full pl-3.5 sm:basis-auto sm:pl-0">
        <Button
          variant="ghost"
          size="sm"
          onClick={() => changes?.actions.dismiss(...rows.map((r) => r.id))}
        >
          Dismiss
        </Button>
      </div>
    </li>
  );
}

/** What is on its way into `folder`, at the top of its listing. */
export function PendingRows({ folder }: { folder: string }) {
  const changes = useChanges();
  const mine = changes?.state.pending.filter((p) => p.folder === folder) ?? [];
  if (mine.length === 0) return null;
  return (
    <ul aria-label="Uploads" className="grid max-w-3xl">
      {mine.map((row) => {
        if (row.status.kind !== "refused") return <Row key={row.id} row={row} />;
        const refused = mine.filter((p) => p.batch === row.batch && p.status.kind === "refused");
        // The first of them stands for all.
        return refused[0] === row ? (
          <RefusedRow key={`batch-${row.batch}`} rows={refused} error={row.status.error} />
        ) : null;
      })}
    </ul>
  );
}
