import { Link } from "@tanstack/react-router";
import { Users } from "lucide-react";
import { type ReactNode, type Ref, useRef } from "react";
import { Button } from "@/components/ui/button";
import { visibleControls } from "@/components/untrusted-text";
import { useNarrow } from "@/features/files/use-drill";
import { agentCount } from "@/features/projects/project-row";
import { PROJECT_DETAILS_ID } from "@/features/projects/use-project-panel";

/** Below this much row the description goes. */
const DESCRIPTION_FROM_REM = 20;

/** The one-line row under a project's header, Everyone's too: the way back, then what the page puts there. */
export function LeadRow({
  rowRef,
  children,
}: {
  rowRef?: Ref<HTMLDivElement>;
  children: ReactNode;
}) {
  return (
    <div className="shrink-0 border-b px-4 text-[0.8125rem] leading-[1.125rem] text-muted-foreground md:px-6">
      <div ref={rowRef} className="flex min-h-10 flex-wrap items-center gap-x-3">
        <Link
          to="/projects"
          className="flex min-h-10 shrink-0 items-center hover:text-foreground hover:underline"
        >
          ← Projects
        </Link>
        {children}
      </div>
    </div>
  );
}

/** A project's lead row: its description and how many agents it has. */
export function ProjectLead({
  description,
  agents,
  detailsOpen,
  status,
  agentsRef,
  onAddDescription,
  onShowAgents,
}: {
  description: string;
  agents: number;
  /** The Project details panel, which the count opens. */
  detailsOpen: boolean;
  /** What is happening to the project: it takes the description's place, on a narrow row too. */
  status?: ReactNode;
  agentsRef?: Ref<HTMLButtonElement>;
  onAddDescription(from: HTMLElement): void;
  onShowAgents(from: HTMLElement): void;
}) {
  const row = useRef<HTMLDivElement>(null);
  const narrow = useNarrow(row, DESCRIPTION_FROM_REM);
  const text = visibleControls(description);
  return (
    <LeadRow rowRef={row}>
      <span role="status" className={status ? "min-w-0 flex-1" : "sr-only"}>
        {status}
      </span>
      {!narrow &&
        !status &&
        (text ? (
          <bdi title={text} className="min-w-0 flex-1 truncate">
            {text}
          </bdi>
        ) : (
          <Button variant="ghost" size="sm" onClick={(e) => onAddDescription(e.currentTarget)}>
            Add a description
          </Button>
        ))}
      <Button
        ref={agentsRef}
        variant="ghost"
        size="sm"
        className="ml-auto shrink-0"
        aria-expanded={detailsOpen}
        aria-controls={PROJECT_DETAILS_ID}
        onClick={(e) => onShowAgents(e.currentTarget)}
      >
        <Users aria-hidden="true" data-icon="inline-start" />
        {agentCount(agents)}
      </Button>
    </LeadRow>
  );
}
