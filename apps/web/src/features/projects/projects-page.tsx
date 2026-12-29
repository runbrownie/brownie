import type { Project, Projects } from "@brownie/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Search } from "lucide-react";
import { type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import { ErrorLine } from "@/components/error-line";
import { PageBody, PageHeader } from "@/components/page-header";
import { ROW_GRID } from "@/components/row-grid";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { inToaster } from "@/components/ui/toaster";
import { visibleControls } from "@/components/untrusted-text";
import { useAnsweredAgents } from "@/features/projects/agent-changes";
import {
  EVERYONE_ID,
  EVERYONE_NAME,
  lastChangesOptions,
  projectsOptions,
} from "@/features/projects/api";
import { useArchive } from "@/features/projects/archive";
import { archiveWait, DeleteStopped } from "@/features/projects/archive-wait";
import { ARCHIVED_SHOWN, ArchivedProjects } from "@/features/projects/archived-projects";
import { showDeleteProject, useDeleteSince, useDeletes } from "@/features/projects/deletes";
import {
  focusInRow,
  PROJECT_ROW_HEIGHT,
  ProjectRow,
  rowControl,
} from "@/features/projects/project-row";
import { ProjectRowMenu } from "@/features/projects/project-row-menu";
import { formatDay } from "@/features/session/format";
import { sheetIntent } from "@/features/sheets/sheet-bodies";
import { openSheet } from "@/features/sheets/sheet-store";

const EVERYONE_LINE = "Every agent and person. For what the whole team needs.";
/** A shorter list is read at a glance. */
const SEARCH_FROM = 8;

/** Everyone, then the projects by name, then the archived ones. */
export function ProjectsPage() {
  const { data, isError, refetch } = useQuery(projectsOptions);
  // Asked apart from the list: it waits for the drive, and the rows don't.
  const changes = useQuery(lastChangesOptions).data?.changes;
  const [query, setQuery] = useState("");
  const [allArchived, setAllArchived] = useState(false);
  const projects = data?.projects ?? [];
  const archived = data?.archived ?? [];
  const searchable = projects.length + archived.length >= SEARCH_FROM;
  const wanted = searchable ? query.trim().toLowerCase() : "";
  const shown = projects
    .filter((p) => matches(p, wanted))
    .sort((a, b) => a.name.localeCompare(b.name));
  const shownArchived = archived.filter((p) => matches(p, wanted));
  const list = useRef<HTMLDivElement>(null);
  const focusRow = useRowFocus({
    list,
    data,
    shownArchived,
    allArchived,
    showAll: () => setAllArchived(true),
  });
  return (
    <>
      <PageHeader title="Projects" actions={<NewProject />} />
      <PageBody>
        <div className="grid grid-cols-[minmax(0,1fr)] gap-3">
          {searchable && <SearchField value={query} onChange={setQuery} />}
          {/* On a phone the last row can be scrolled clear of the toasts too. */}
          <div ref={list} className="-mx-2 max-md:pb-32">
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
                <OneProject
                  key={p.id}
                  project={p}
                  changedAt={changes?.[p.id]}
                  focusRow={focusRow}
                />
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
            ) : projects.length + archived.length === 0 ? (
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
              wanted !== "" &&
              shown.length + shownArchived.length === 0 && (
                <Line>No projects match “{query.trim()}”.</Line>
              )
            )}
            <ArchivedProjects
              projects={shownArchived}
              all={allArchived}
              onShowAll={() => setAllArchived(true)}
              row={(p) => <ArchivedRow key={p.id} project={p} focusRow={focusRow} />}
            />
          </div>
        </div>
      </PageBody>
    </>
  );
}

/** A live project's row. */
function OneProject({
  project,
  changedAt,
  focusRow,
}: {
  project: Project;
  changedAt: string | undefined;
  focusRow(id: string): void;
}) {
  const { id, name, description } = project;
  const agents = useAnsweredAgents(project).length;
  const { pending, since, archive, restore } = useArchive();
  const after = () => focusRow(id);
  return (
    <ProjectRow
      {...{ id, name, description, agents, changedAt }}
      status={archiveWait(pending(id), since(id))}
      actions={
        <ProjectRowMenu
          name={visibleControls(name)}
          archived={false}
          held={pending(id) !== undefined}
          onArchive={() => archive(project, { after })}
          onRestore={() => restore(project, { after })}
        />
      }
    />
  );
}

function ArchivedRow({ project, focusRow }: { project: Project; focusRow(id: string): void }) {
  const { id, name, description, archived, deletion } = project;
  const agents = useAnsweredAgents(project).length;
  const { pending, since, archive, restore } = useArchive();
  const deleting = useDeleteSince(project);
  useFocusAfterFailure(id, deleting !== undefined);
  const wait = archiveWait("delete", deleting) ?? archiveWait(pending(id), since(id));
  const held = wait !== undefined;
  const after = () => focusRow(id);
  const shownName = visibleControls(name);
  const note =
    wait ??
    (deletion ? (
      <DeleteStopped>Couldn't finish deleting</DeleteStopped>
    ) : (
      archived && `Archived ${formatDay(new Date(archived.at), new Date())}`
    ));
  return (
    <ProjectRow
      {...{ id, name, description, agents, note }}
      changedAt={undefined}
      actions={
        // A project being deleted, or partly deleted, can't be restored.
        deleting !== undefined ? null : deletion ? (
          <Button
            variant="ghost"
            size="sm"
            // As wide a room after it as Restore's ⋯ takes, so both end at the same place.
            className="mr-8 pointer-coarse:h-10"
            aria-label={`Delete again ${shownName}`}
            aria-disabled={held || undefined}
            onClick={(e) => !held && showDeleteProject(project, e.currentTarget)}
          >
            Delete again…
          </Button>
        ) : (
          <>
            <Button
              variant="ghost"
              size="sm"
              className="pointer-coarse:h-10"
              aria-label={`Restore ${shownName}`}
              aria-disabled={held || undefined}
              onClick={() => !held && restore(project, { after })}
            >
              Restore
            </Button>
            <ProjectRowMenu
              name={shownName}
              archived
              held={held}
              onArchive={() => archive(project, { after })}
              onRestore={() => restore(project, { after })}
              onDelete={() => showDeleteProject(project)}
            />
          </>
        )
      }
    />
  );
}

/** After this person's delete has failed, the focus goes from the row's link to the button that is back. */
function useFocusAfterFailure(id: string, deleting: boolean) {
  const own = useDeletes().started.has(id);
  const sent = useRef(false);
  useEffect(() => {
    if (own) sent.current = true;
    if (deleting || !sent.current) return;
    sent.current = false;
    const at = document.activeElement;
    const row = at?.closest<HTMLElement>("[data-project-id]");
    if (at === document.body || row?.dataset.projectId === id) focusInRow(rowControl(id));
  }, [own, deleting, id]);
}

/**
 * Focus for a row that was archived or restored, once it is drawn in the group the server put it in. The group of
 * archived ones opens if the row would be hidden there.
 */
function useRowFocus({
  list,
  data,
  shownArchived,
  allArchived,
  showAll,
}: {
  list: RefObject<HTMLDivElement | null>;
  data: Projects | undefined;
  shownArchived: Project[];
  allArchived: boolean;
  showAll(): void;
}): (id: string) => void {
  const qc = useQueryClient();
  const [wanted, setWanted] = useState<{ id: string; archived: boolean }>();
  useEffect(() => {
    if (!wanted) return;
    const group = wanted.archived ? data?.archived : data?.projects;
    if (!group?.some((p) => p.id === wanted.id)) return;
    if (!allArchived && shownArchived.findIndex((p) => p.id === wanted.id) >= ARCHIVED_SHOWN) {
      showAll();
      return;
    }
    const rows = list.current?.querySelectorAll<HTMLElement>("[data-project-id]") ?? [];
    const row = [...rows].find((r) => r.dataset.projectId === wanted.id);
    // A slow answer doesn't take focus from where the person has since moved.
    const at = document.activeElement;
    if (at === document.body || row?.contains(at) || inToaster(at))
      focusInRow(row?.querySelector("a"));
    setWanted(undefined);
  }, [wanted, data, shownArchived, allArchived, showAll, list]);
  return (id) => {
    const now = qc.getQueryData(projectsOptions.queryKey);
    if (now) setWanted({ id, archived: now.archived.some((p) => p.id === id) });
  };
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
