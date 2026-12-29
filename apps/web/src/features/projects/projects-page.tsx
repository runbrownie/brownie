import type { Project } from "@brownie/shared";
import { useQuery } from "@tanstack/react-query";
import { Plus, Search } from "lucide-react";
import { type ReactNode, useState } from "react";
import { ErrorLine } from "@/components/error-line";
import { PageBody, PageHeader } from "@/components/page-header";
import { ROW_GRID } from "@/components/row-grid";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAnsweredAgents } from "@/features/projects/agent-changes";
import {
  EVERYONE_ID,
  EVERYONE_NAME,
  lastChangesOptions,
  projectsOptions,
} from "@/features/projects/api";
import { PROJECT_ROW_HEIGHT, ProjectRow } from "@/features/projects/project-row";
import { sheetIntent } from "@/features/sheets/sheet-bodies";
import { openSheet } from "@/features/sheets/sheet-store";

const EVERYONE_LINE = "Every agent and person. For what the whole team needs.";
/** A shorter list is read at a glance. */
const SEARCH_FROM = 8;

/** Everyone, then the projects by name. */
export function ProjectsPage() {
  const { data, isError, refetch } = useQuery(projectsOptions);
  // Asked apart from the list: it waits for the drive, and the rows don't.
  const changes = useQuery(lastChangesOptions).data?.changes;
  const [query, setQuery] = useState("");
  const projects = data?.projects ?? [];
  const searchable = projects.length >= SEARCH_FROM;
  const wanted = searchable ? query.trim().toLowerCase() : "";
  const shown = projects
    .filter((p) => matches(p, wanted))
    .sort((a, b) => a.name.localeCompare(b.name));
  return (
    <>
      <PageHeader title="Projects" actions={<NewProject />} />
      <PageBody>
        <div className="grid grid-cols-[minmax(0,1fr)] gap-3">
          {searchable && <SearchField value={query} onChange={setQuery} />}
          <div className="-mx-2">
            {/* Without the search field over it, the header's own line is its top. */}
            <ul
              aria-label="Projects"
              className={`border-b border-border ${searchable ? "border-t" : ""}`}
            >
              <ProjectRow
                id={EVERYONE_ID}
                name={EVERYONE_NAME}
                description={EVERYONE_LINE}
                changedAt={changes?.[EVERYONE_ID]}
              />
              {shown.map((p) => (
                <OneProject key={p.id} project={p} changedAt={changes?.[p.id]} />
              ))}
            </ul>
            {!data ? (
              isError ? (
                <div className="py-3">
                  <ErrorLine inRows text="Couldn't load projects" onRetry={() => void refetch()} />
                </div>
              ) : (
                <Skeletons />
              )
            ) : projects.length === 0 ? (
              <>
                <Line>No projects yet. A project is a group of agents with a shared folder.</Line>
                <div className={`grid ${ROW_GRID}`}>
                  {/* Its label sits where the rows' text does. */}
                  <div className="col-start-2 -ml-2.5">
                    <NewProject ghost />
                  </div>
                </div>
              </>
            ) : (
              shown.length === 0 && <Line>No projects match “{query.trim()}”.</Line>
            )}
          </div>
        </div>
      </PageBody>
    </>
  );
}

function OneProject({ project, changedAt }: { project: Project; changedAt: string | undefined }) {
  const { id, name, description } = project;
  const agents = useAnsweredAgents(project).length;
  return <ProjectRow {...{ id, name, description, agents, changedAt }} />;
}

const intent = sheetIntent("new-project");

function NewProject({ ghost = false }: { ghost?: boolean }) {
  return (
    <Button
      variant={ghost ? "ghost" : "default"}
      onClick={() => openSheet({ kind: "new-project" })}
      {...intent}
    >
      {ghost ? (
        "New project"
      ) : (
        <>
          {/* Large text on a phone leaves no room for the words beside the title. */}
          <Plus aria-hidden="true" className="hidden @max-[16rem]:block" />
          <span className="@max-[16rem]:sr-only">New project</span>
        </>
      )}
    </Button>
  );
}

function matches(p: Project, wanted: string): boolean {
  return [p.name, p.description].some((text) => text.toLowerCase().includes(wanted));
}

function SearchField({ value, onChange }: { value: string; onChange(value: string): void }) {
  return (
    <div className="relative w-full md:max-w-96">
      <Search
        aria-hidden="true"
        className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
      />
      <Input
        type="search"
        aria-label="Search projects"
        placeholder="Search projects"
        value={value}
        autoComplete="off"
        className="pl-8"
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== "Escape" || value === "") return;
          e.preventDefault();
          onChange("");
        }}
      />
    </div>
  );
}

/** A line under the rows, its text where theirs is. */
function Line({ children }: { children: ReactNode }) {
  return (
    <div className={`grid ${ROW_GRID} py-3 text-sm text-muted-foreground`}>
      <p className="col-start-2 min-w-0 [overflow-wrap:anywhere]">{children}</p>
    </div>
  );
}

/** Static rows at a row's own height. */
function Skeletons() {
  return (
    <div data-testid="projects-loading" aria-hidden="true">
      {[0, 1, 2].map((i) => (
        <div
          key={i}
          className={`grid content-center gap-y-1.5 border-b border-border ${PROJECT_ROW_HEIGHT} ${ROW_GRID}`}
        >
          <span className="col-start-2 h-3.5 w-1/4 rounded-sm bg-muted" />
          <span className="col-start-2 h-3 w-2/3 rounded-sm bg-muted" />
        </div>
      ))}
    </div>
  );
}
