import type { Project } from "@brownie/shared";
import { type ReactNode, useId, useRef } from "react";
import { flushSync } from "react-dom";
import { ROW_GRID } from "@/components/row-grid";
import { Button } from "@/components/ui/button";

/** How many rows show before "Show all". */
export const ARCHIVED_SHOWN = 5;

/** The archived projects' own group, newest archive first, as the server sends them. */
export function ArchivedProjects({
  projects,
  all,
  onShowAll,
  row,
}: {
  projects: Project[];
  all: boolean;
  onShowAll(): void;
  row(project: Project): ReactNode;
}) {
  const label = useId();
  const list = useRef<HTMLUListElement>(null);
  if (projects.length === 0) return null;
  function showAll() {
    flushSync(onShowAll);
    // The button has gone: on to the first row that it brought.
    const rows = list.current?.querySelectorAll<HTMLElement>("[data-project-id]");
    rows?.[ARCHIVED_SHOWN]?.querySelector("a")?.focus();
  }
  return (
    <>
      <div className={`grid ${ROW_GRID} pt-4 pb-1.5 text-[0.8125rem] text-muted-foreground`}>
        <h2 id={label} className="col-start-2 font-medium">
          Archived · {projects.length}
        </h2>
      </div>
      <ul ref={list} aria-labelledby={label} className="border-y border-border">
        {(all ? projects : projects.slice(0, ARCHIVED_SHOWN)).map(row)}
      </ul>
      {!all && projects.length > ARCHIVED_SHOWN && (
        <div className={`grid ${ROW_GRID} py-1`}>
          {/* Its label sits where the rows' text does. */}
          <div className="col-start-2 -ml-2.5">
            <Button variant="ghost" className="pointer-coarse:h-10" onClick={showAll}>
              Show all {projects.length}
            </Button>
          </div>
        </div>
      )}
    </>
  );
}
