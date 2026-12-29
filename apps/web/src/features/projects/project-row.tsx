import { Link } from "@tanstack/react-router";
import { Folder } from "lucide-react";
import { ROW_GRID } from "@/components/row-grid";
import { visibleControls } from "@/components/untrusted-text";
import { formatDay } from "@/features/session/format";

/** A row's height, which its loading skeleton takes too. */
export const PROJECT_ROW_HEIGHT = "min-h-14 py-2 pointer-coarse:min-h-16";

/** One project's row, Everyone's included: a link to its page. */
export function ProjectRow({
  id,
  name,
  description,
  agents,
  changedAt,
}: {
  id: string;
  name: string;
  /** Only its first line shows. */
  description: string;
  /** Everyone's row has no count. */
  agents?: number;
  changedAt: string | undefined;
}) {
  const shownName = visibleControls(name);
  const [firstLine = ""] = visibleControls(description).split("\n");
  return (
    <li className="border-b last:border-b-0">
      <Link
        to="/projects/$id/$"
        params={{ id, _splat: "" }}
        className={`bwn-row grid content-center focus-visible:outline-2 ${PROJECT_ROW_HEIGHT} ${ROW_GRID}`}
      >
        <span className="flex h-5 items-center justify-center">
          <Folder aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        </span>
        {/* The time goes under the name when large text leaves no room for both. */}
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-3">
          <span className="flex min-w-24 flex-1">
            <bdi title={shownName} className="min-w-0 truncate text-sm font-medium">
              {shownName}
            </bdi>
          </span>
          {/* Keeps a line's room while empty, so nothing moves when the time arrives. */}
          <span
            data-slot="last-change"
            className="min-h-5 w-36 max-w-full shrink-0 text-right text-[0.8125rem] text-muted-foreground tabular-nums empty:before:content-['\00a0']"
          >
            {changedAt && `Changed ${formatDay(new Date(changedAt), new Date())}`}
          </span>
        </span>
        <span
          data-slot="summary"
          className="col-start-2 flex min-w-0 text-[0.8125rem] text-muted-foreground"
        >
          {firstLine && (
            <bdi title={firstLine} className="min-w-0 truncate">
              {firstLine}
            </bdi>
          )}
          {agents !== undefined && (
            <span className="shrink-0 whitespace-pre">
              {firstLine && " · "}
              {agentCount(agents)}
            </span>
          )}
        </span>
      </Link>
    </li>
  );
}

export const agentCount = (n: number) =>
  n === 0 ? "No agents" : n === 1 ? "1 agent" : `${n} agents`;
