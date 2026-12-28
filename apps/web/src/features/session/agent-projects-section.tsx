import type { AgentSummary, Project, Projects } from "@brownie/shared";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Folder } from "lucide-react";
import { type ReactNode, useCallback } from "react";
import { visibleControls } from "@/components/untrusted-text";
import { isTerminated } from "@/features/agents/is-terminated";
import { agentIndex, useHandle } from "@/features/agents/use-agent-index";
import { projectsOf, rootAgent } from "@/features/projects/agent-projects";
import { projectsOptions } from "@/features/projects/api";
import { useViewerIsHuman } from "@/lib/session";
import { agentsListQueryOptions } from "./api";
import { LINK_CLASS } from "./message-block";

const MAX_PROJECTS = 10;

/**
 * Agent details' Projects: the agent's own, or "Same as @dev" for a session or a spawned agent. No section without a
 * project, for a Chief of Staff and what belongs to it, for an ended agent, and while the list isn't there.
 */
export function AgentProjectsSection({
  agent,
  canConfigure,
}: {
  agent: AgentSummary;
  canConfigure: boolean;
}) {
  if (agent.chiefOfStaff || agent.archivedAt || isTerminated(agent)) return null;
  return agent.kind === "persistent" ? (
    <OwnProjects agentRef={agent.ref} canConfigure={canConfigure} />
  ) : (
    <SameProjects agent={agent} />
  );
}

/** The agent's live projects, by name as the list has them. None until the list has been read. */
function useProjectsOf(agentRef: string): Project[] {
  const select = useCallback(
    (list: Projects) => {
      const ids = new Set(projectsOf(list, agentRef));
      return list.projects.filter((p) => ids.has(p.id));
    },
    [agentRef],
  );
  const { data } = useQuery({ ...projectsOptions, select });
  return data ?? [];
}

function OwnProjects({ agentRef, canConfigure }: { agentRef: string; canConfigure: boolean }) {
  const projects = useProjectsOf(agentRef);
  const human = useViewerIsHuman();
  if (projects.length === 0) return null;
  const more = projects.length - MAX_PROJECTS;
  return (
    <Section>
      <ul className="grid gap-1 pointer-coarse:gap-0">
        {projects.slice(0, MAX_PROJECTS).map((p) => {
          const name = visibleControls(p.name);
          return (
            <li key={p.id} className="min-w-0">
              <Link
                to="/projects/$id/$"
                params={{ id: p.id, _splat: "" }}
                className="-mx-1.5 flex min-h-8 items-center gap-1.5 rounded-md px-1.5 py-1 hover:bg-muted/50 focus-visible:outline-offset-[-2px] pointer-coarse:min-h-10"
              >
                <Folder aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                <bdi title={name} className="min-w-0 truncate">
                  {name}
                </bdi>
              </Link>
            </li>
          );
        })}
      </ul>
      {more > 0 &&
        (canConfigure && human ? (
          <Link
            to="/agents/$ref/config"
            params={{ ref: agentRef }}
            search={{ section: "identity" }}
            className={`justify-self-start pointer-coarse:flex pointer-coarse:min-h-12 pointer-coarse:items-center ${LINK_CLASS}`}
          >
            and {more} more
          </Link>
        ) : (
          <p className="text-muted-foreground">and {more} more</p>
        ))}
    </Section>
  );
}

/** A session and a spawned agent have their persistent agent's projects, and follow it. */
function SameProjects({ agent }: { agent: AgentSummary }) {
  const select = useCallback((list: AgentSummary[]) => rootAgent(agentIndex(list), agent), [agent]);
  // The list is the sidebar's, never fetched from here.
  const root = useQuery({
    ...agentsListQueryOptions("exclude"),
    refetchOnMount: false,
    select,
  }).data;
  if (!root || root.chiefOfStaff) return null;
  return <SameAs agentRef={root.ref} />;
}

function SameAs({ agentRef }: { agentRef: string }) {
  const projects = useProjectsOf(agentRef);
  const handle = useHandle(agentRef);
  if (projects.length === 0) return null;
  return (
    <Section>
      <p className="[overflow-wrap:anywhere]">
        Same as{" "}
        <Link to="/agents/$ref/chat" params={{ ref: agentRef }} className={LINK_CLASS}>
          @{handle}
        </Link>
      </p>
    </Section>
  );
}

function Section({ children }: { children: ReactNode }) {
  return (
    <section className="grid grid-cols-[minmax(0,1fr)] gap-2 border-b border-border px-4 py-3 text-[0.8125rem] leading-[1.125rem]">
      <h3 className="text-xs font-medium text-muted-foreground">Projects</h3>
      {children}
    </section>
  );
}
