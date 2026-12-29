import type { Project } from "@brownie/shared";
import type { ReactNode, Ref } from "react";
import { Button } from "@/components/ui/button";
import { visibleControls } from "@/components/untrusted-text";
import { formatModified } from "@/features/files/format";
import { NO_CHANGES_ID } from "@/features/files/generated-note";
import { PROJECT_WAS_DELETED } from "@/features/files/messages";
import { useAttributedName } from "@/features/principals/use-principal";
import { DeleteStopped } from "@/features/projects/archive-wait";
import { LeadRow } from "@/features/projects/project-lead";

/** Where a live project has its lead row: that it is archived, and Restore; or where its delete is, and Delete again…
 *  once that has stopped. */
export function ArchivedLead({
  project,
  agents,
  gone,
  deleting,
  pending,
  restoreRef,
  onRestore,
  onDelete,
}: {
  project: Project;
  agents: number;
  /** It was deleted, and the page still holds unsaved text. */
  gone: boolean;
  /** What it says while a delete is sent or runs. */
  deleting: ReactNode;
  /** What Restore says while the server is asked. */
  pending: ReactNode;
  restoreRef: Ref<HTMLButtonElement>;
  onRestore(): void;
  onDelete(from: HTMLElement): void;
}) {
  const by = useAttributedName(project.archived?.by ?? null);
  const { archived, deletion } = project;
  const notice = gone
    ? PROJECT_WAS_DELETED
    : (deleting ??
      (deletion ? (
        <DeleteStopped>
          {`${visibleControls(project.name)} was partly deleted, so it can't be restored. Delete it again to finish.`}
        </DeleteStopped>
      ) : (
        archived && archivedText(archived.at, by, agents)
      )));
  const offers = !gone && !deleting;
  return (
    <LeadRow>
      {/* It takes a line of its own where the row has no room, and is never cut. */}
      <p
        id={gone || deletion || deleting ? NO_CHANGES_ID : undefined}
        className="min-w-0 flex-1 basis-[min(20rem,100%)] py-1 [overflow-wrap:anywhere]"
      >
        {notice}
      </p>
      {offers && !deletion && (
        <Button
          ref={restoreRef}
          variant="ghost"
          size="sm"
          className="-ml-2.5 pointer-coarse:h-10"
          aria-disabled={pending ? true : undefined}
          onClick={() => !pending && onRestore()}
        >
          {pending ?? "Restore"}
        </Button>
      )}
      {offers && deletion && (
        <Button
          variant="ghost"
          size="sm"
          className="-ml-2.5 pointer-coarse:h-10"
          onClick={(e) => onDelete(e.currentTarget)}
        >
          Delete again…
        </Button>
      )}
    </LeadRow>
  );
}

function archivedText(at: string, by: string | undefined, agents: number): string {
  const who = agents === 1 ? "Its agent" : `Its ${agents} agents`;
  return [
    `Archived ${formatModified(at, new Date())}${by ? ` by ${by}` : ""}.`,
    ...(agents > 0 ? [`${who} can't open the files now.`] : []),
    "The files stay, read-only.",
  ].join(" ");
}
