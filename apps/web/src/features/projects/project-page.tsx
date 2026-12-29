import type { Project } from "@brownie/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { ErrorLine } from "@/components/error-line";
import { PageBody, PageHeader } from "@/components/page-header";
import { inToaster } from "@/components/ui/toaster";
import { EmptyRoot } from "@/features/files/empty-root";
import { useAnsweredAgents, useForgetFailures } from "@/features/projects/agent-changes";
import { EVERYONE_ID, projectOptions } from "@/features/projects/api";
import { useArchive } from "@/features/projects/archive";
import { archiveWait } from "@/features/projects/archive-wait";
import { ArchivedLead } from "@/features/projects/archived-lead";
import { showDeleteProject, useDeleteSince } from "@/features/projects/deletes";
import { EveryonePage } from "@/features/projects/everyone-page";
import { ProjectDetails } from "@/features/projects/project-details";
import { ProjectFiles } from "@/features/projects/project-files";
import { ProjectLead } from "@/features/projects/project-lead";
import { isProjectGone, ProjectNotFound } from "@/features/projects/project-not-found";
import { useProjectEdit } from "@/features/projects/use-project-edit";
import { useProjectPanel } from "@/features/projects/use-project-panel";

type PageProps = {
  id: string;
  path: string;
  /** The address asks for the agents (`?details=agents`). */
  showAgents?: boolean;
  /** They were shown: the address can forget it. */
  onAgentsShown?: () => void;
};

/** The page at `/projects/<id>`: a project's, or Everyone's. */
export function ProjectPage(p: PageProps) {
  if (p.id === EVERYONE_ID) return <EveryonePage path={p.path} />;
  return <OneProjectPage {...p} />;
}

function OneProjectPage({ id, ...page }: PageProps) {
  const { data, error, refetch } = useQuery(projectOptions(id));
  if (!data) {
    if (isProjectGone(error)) return <ProjectNotFound />;
    return (
      <>
        <PageHeader title="Projects" />
        {error && (
          <PageBody>
            <ErrorLine text="Couldn't load this project" onRetry={() => void refetch()} />
          </PageBody>
        )}
      </>
    );
  }
  return <LoadedProjectPage project={data} gone={isProjectGone(error)} {...page} />;
}

/** The files and the details panel. */
function LoadedProjectPage({
  project,
  gone,
  path,
  showAgents = false,
  onAgentsShown,
}: Omit<PageProps, "id"> & {
  project: Project;
  /** It was deleted since. */
  gone: boolean;
}) {
  const area = useRef<HTMLDivElement>(null);
  const panel = useProjectPanel(area);
  const edit = useProjectEdit(project.id, panel, project.archived !== null);
  useForgetFailures(project.id);
  const agents = useAnsweredAgents(project);
  const { openAt } = panel;
  const shown = useRef(onAgentsShown);
  shown.current = onAgentsShown;
  useEffect(() => {
    if (!showAgents) return;
    let left = false;
    // Opening renders at once, which an effect can't do itself.
    queueMicrotask(() => {
      if (left) return;
      openAt("agents", null, { focusSection: true });
      shown.current?.();
    });
    return () => {
      left = true;
    };
  }, [showAgents, openAt]);
  const { pending, since, archive, restore } = useArchive();
  const lead = useLeadFocus(project);
  const deleting = archiveWait("delete", useDeleteSince(project));
  const wait = archiveWait(pending(project.id), since(project.id));
  const archived = project.archived !== null;
  const runArchive = () => archive(project, { after: lead.after(null) });
  // The focus is on what was pressed, which may stay on the page.
  const runRestore = () => restore(project, { after: lead.after(document.activeElement) });
  const folder = `shared/${project.folder}`;
  const beingDeleted = deleting !== undefined;
  return (
    <ProjectFiles
      id={project.id}
      name={project.name}
      folder={beingDeleted ? undefined : folder}
      path={path}
      leadRow={
        archived || gone ? (
          <ArchivedLead
            project={project}
            agents={agents.length}
            gone={gone}
            deleting={deleting}
            pending={wait}
            restoreRef={lead.restoreButton}
            onRestore={runRestore}
            onDelete={(from) => showDeleteProject(project, from)}
          />
        ) : (
          <ProjectLead
            description={project.description}
            agents={agents.length}
            detailsOpen={panel.open}
            status={wait}
            agentsRef={lead.agentsButton}
            onAddDescription={(from) => edit.start("description", from)}
            onShowAgents={(from) => panel.openAt("agents", from)}
          />
        )
      }
      emptyRoot={<EmptyRoot folder={folder} />}
      details={panel}
      onEditDetails={archived ? undefined : (from) => edit.start("name", from)}
      area={area}
      aside={<ProjectDetails project={project} panel={panel} edit={edit} />}
      archived={archived || gone}
      gone={gone}
      closed={
        (beingDeleted || project.deletion) && !gone ? (
          <BeingDeleted running={beingDeleted} />
        ) : undefined
      }
      archive={
        project.deletion || beingDeleted
          ? undefined
          : { archived, held: wait !== undefined, run: archived ? runRestore : runArchive }
      }
      remove={
        archived && !beingDeleted
          ? { held: wait !== undefined, run: () => showDeleteProject(project) }
          : undefined
      }
    />
  );
}

/** In place of the files. A delete that stopped says so in the notice above. */
function BeingDeleted({ running }: { running: boolean }) {
  if (!running) return null;
  return (
    <p className="text-[0.8125rem] leading-[1.125rem] text-muted-foreground">
      Its files are being deleted.
    </p>
  );
}

/**
 * The focus after a restore or an archive, once the lead row it brought is there: restored, the agents button; archived
 * again by a toast's Undo, Restore. Not when the person has moved it elsewhere meanwhile.
 */
function useLeadFocus({ id, archived }: Project) {
  const qc = useQueryClient();
  const agentsButton = useRef<HTMLButtonElement>(null);
  const restoreButton = useRef<HTMLButtonElement>(null);
  const [wanted, setWanted] = useState<{ archived: boolean; from: Element | null }>();
  const isArchived = archived !== null;
  useEffect(() => {
    if (!wanted || wanted.archived !== isArchived) return;
    setWanted(undefined);
    const at = document.activeElement;
    const lost = !at || at === document.body || inToaster(at);
    if (isArchived) {
      if (lost) restoreButton.current?.focus();
    } else if (lost || at === wanted.from) agentsButton.current?.focus();
  }, [wanted, isArchived]);
  /** For when the server has answered. `from`: what was pressed, when the focus is to leave it. */
  const after = (from: Element | null) => () => {
    const now = qc.getQueryData(projectOptions(id).queryKey);
    if (now) setWanted({ archived: now.archived !== null, from });
  };
  return { agentsButton, restoreButton, after };
}
