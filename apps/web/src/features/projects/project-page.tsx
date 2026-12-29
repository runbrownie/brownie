import type { Project } from "@brownie/shared";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { ErrorLine } from "@/components/error-line";
import { PageBody, PageHeader } from "@/components/page-header";
import { EmptyRoot } from "@/features/files/empty-root";
import { useAnsweredAgents, useForgetFailures } from "@/features/projects/agent-changes";
import { EVERYONE_ID, projectOptions } from "@/features/projects/api";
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
  return <LoadedProjectPage project={data} {...page} />;
}

/** The files and the details panel. */
function LoadedProjectPage({
  project,
  path,
  showAgents = false,
  onAgentsShown,
}: Omit<PageProps, "id"> & { project: Project }) {
  const area = useRef<HTMLDivElement>(null);
  const panel = useProjectPanel(area);
  const edit = useProjectEdit(project.id, panel);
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
  const folder = `shared/${project.folder}`;
  return (
    <ProjectFiles
      id={project.id}
      name={project.name}
      folder={folder}
      path={path}
      leadRow={
        <ProjectLead
          description={project.description}
          agents={agents.length}
          detailsOpen={panel.open}
          onAddDescription={(from) => edit.start("description", from)}
          onShowAgents={(from) => panel.openAt("agents", from)}
        />
      }
      emptyRoot={<EmptyRoot folder={folder} />}
      details={panel}
      onEditDetails={(from) => edit.start("name", from)}
      area={area}
      aside={<ProjectDetails project={project} panel={panel} edit={edit} />}
    />
  );
}
