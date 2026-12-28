import { Link } from "@tanstack/react-router";
import { Folder } from "lucide-react";
import type { ReactNode } from "react";
import { ROW_GRID } from "@/components/row-grid";
import { visibleControls } from "@/components/untrusted-text";
import { formatDay } from "@/features/session/format";

/** A row's height, which its loading skeleton takes too. */
export const PROJECT_ROW_HEIGHT = "min-h-14 py-2 pointer-coarse:min-h-16";

/** Between the parts of a row's second line. */
const JOIN = "\u00a0· ";

/** Where the focus goes on a project's row: to its last button (⋯, or Delete again…), or to its link without one. */
export function rowControl(id: string): HTMLElement | null {
  const rows = [...document.querySelectorAll<HTMLElement>("[data-project-id]")];
  const row = rows.find((r) => r.dataset.projectId === id);
  return [...(row?.querySelectorAll("button") ?? [])].at(-1) ?? row?.querySelector("a") ?? null;
}

/** Focuses a control of a row and scrolls it clear of the toasts: a browser may leave one alone that is in view already. */
export function focusInRow(control: HTMLElement | null | undefined) {
  control?.focus();
  control?.scrollIntoView({ block: "nearest" });
}

/** One project's row, Everyone's included: a link to its page. */
export function ProjectRow({
  id,
  name,
  description,
  agents,
  changedAt,
  note,
  status,
  actions,
}: {
  id: string;
  name: string;
  /** Only its first line shows. */
  description: string;
  /** Everyone's row has no count. */
  agents?: number;
  changedAt: string | undefined;
  /** An archived row's: it stands where the description does, and the row is in muted ink. */
  note?: ReactNode;
  /** What is happening to a live project: it stands where the time does. */
  status?: ReactNode;
  /** Beside the link, never inside it. */
  actions?: ReactNode;
}) {
  const shownName = visibleControls(name);
  const [firstLine = ""] = visibleControls(description).split("\n");
  return (
    <li
      data-project-id={id}
      // On a phone what takes the focus is scrolled clear of the toasts, which are at the bottom.
      className="bwn-row group flex flex-wrap items-center border-b last:border-b-0 max-md:[&_:is(a,button)]:scroll-mb-36"
    >
      <Link
        to="/projects/$id/$"
        params={{ id, _splat: "" }}
        className={`grid min-w-0 flex-1 basis-[min(12rem,100%)] content-center focus-visible:outline-2 focus-visible:-outline-offset-2 ${PROJECT_ROW_HEIGHT} ${ROW_GRID}`}
      >
        <span className="flex h-5 items-center justify-center">
          <Folder aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        </span>
        {/* The time goes under the name when large text leaves no room for both. */}
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-3">
          <span className="flex min-w-24 flex-1">
            <bdi
              title={shownName}
              className={`min-w-0 truncate text-sm font-medium ${note ? "text-muted-foreground" : ""}`}
            >
              {shownName}
            </bdi>
          </span>
          {/* Keeps a line's room while empty, so nothing moves when the time arrives. An archived row never has one. */}
          {!note && (
            <span
              data-slot="last-change"
              className="min-h-5 w-36 max-w-full shrink-0 text-right text-[0.8125rem] text-muted-foreground tabular-nums empty:before:content-['\00a0']"
            >
              {status ?? (changedAt && `Changed ${formatDay(new Date(changedAt), new Date())}`)}
            </span>
          )}
        </span>
        <span
          data-slot="summary"
          // An archived row's line is never cut: it wraps when large text leaves no room.
          className="col-start-2 flex min-w-0 text-[0.8125rem] text-muted-foreground"
        >
          {note ? (
            // One text, so a line that wraps never starts with the "·".
            <span className="min-w-0">
              {note}
              {agents !== undefined && (
                <>
                  {JOIN}
                  <span className="whitespace-nowrap">{agentCount(agents)}</span>
                </>
              )}
            </span>
          ) : firstLine ? (
            <bdi title={firstLine} className="min-w-0 truncate">
              {firstLine}
            </bdi>
          ) : null}
          {!note && agents !== undefined && (
            <span className="shrink-0 whitespace-pre">
              {firstLine && JOIN}
              {agentCount(agents)}
            </span>
          )}
        </span>
      </Link>
      {/* A row with nothing to do keeps the room, so the times stay in one column. */}
      <div className="ml-auto flex min-w-10 shrink-0 items-center justify-end gap-1 pr-1">
        {actions}
      </div>
    </li>
  );
}

export const agentCount = (n: number) =>
  n === 0 ? "No agents" : n === 1 ? "1 agent" : `${n} agents`;
