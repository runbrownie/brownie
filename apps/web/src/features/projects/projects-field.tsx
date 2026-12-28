import { type Project, shortList } from "@brownie/shared";
import { useQuery } from "@tanstack/react-query";
import { Folder, Plus } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef } from "react";
import { ErrorLine } from "@/components/error-line";
import { FieldShell } from "@/components/field-shell";
import { Button } from "@/components/ui/button";
import { visibleControls } from "@/components/untrusted-text";
import { AccessWarning } from "@/features/projects/access-warning";
import { projectsOptions } from "@/features/projects/api";
import { PickedChip, PickedChips } from "@/features/projects/picked-chips";
import { Optional } from "@/features/projects/project-fields";
import { ProjectsPicker } from "@/features/projects/projects-picker";
import type { Arrival } from "@/lib/use-arrival";

/** The folders that need repair; `who` may lose access to them until then. */
function repairNote(blocked: readonly Project[], who: string): string {
  const folders = blocked.map((p) => `shared/${visibleControls(p.folder)}`);
  const subject =
    folders.length === 1
      ? `The folder ${folders[0]} needs`
      : `The folders ${shortList(folders)} need`;
  return `${subject} repair on the drive. Until then, ${who} may not have access.`;
}

/**
 * An agent's projects, as a form's field. Drawn only when a live project exists. It holds no edit of its own: a chip
 * comes and goes with `value`.
 */
export function ProjectsField({
  value,
  onChange,
  handle,
  host,
  error,
  disabled,
  onNewProject,
  arrived,
}: {
  value: readonly string[];
  onChange(next: string[]): void;
  /** Without it, the lines say "This agent". */
  handle?: string | undefined;
  /** It runs, or will run, on a Host runner. */
  host: boolean;
  error?: string | undefined;
  disabled?: boolean | undefined;
  /** Configure only: the picker's last row, New project…. Without it the field says Optional. */
  onNewProject?: (() => void) | undefined;
  /** The chip that holds the arrival tint. */
  arrived?: { id: string; arrival: Arrival; onEnd(): void } | undefined;
}): ReactNode {
  const { data, errorUpdateCount, refetch } = useQuery(projectsOptions);
  const name = `projects-${useId()}`;
  // The id FieldShell gives the field.
  const addId = `field-${name}`;
  const retried = useRef(false);
  // Retry leaves with the focus once the list is there.
  useEffect(() => {
    if (!data || !retried.current) return;
    retried.current = false;
    if (document.activeElement === document.body) document.getElementById(addId)?.focus();
  }, [data, addId]);

  const label = onNewProject ? (
    "Projects"
  ) : (
    <>
      Projects <Optional className="ml-1" />
    </>
  );

  if (!data) {
    // Not `isError`: a retry clears it while it runs.
    if (errorUpdateCount === 0) return null;
    return (
      <FieldShell name={name} legend label={label} noNote>
        {() => (
          <ErrorLine
            text="Couldn't load the list."
            onRetry={() => {
              retried.current = true;
              void refetch();
            }}
          />
        )}
      </FieldShell>
    );
  }
  const { projects } = data;
  if (projects.length === 0) return null;

  const picked = projects.filter((p) => value.includes(p.id));
  const blocked = picked.filter((p) => p.blocked);
  const names = new Map(picked.map((p) => [p.id, visibleControls(p.name)]));
  const notes: { id: string; text: string }[] = [];
  if (blocked.length > 0) {
    const who = handle ? `@${handle}` : "this agent";
    notes.push({ id: `${addId}-blocked`, text: repairNote(blocked, who) });
  }
  if (host && picked.length > 0) {
    const who = handle ? `@${handle}` : "This agent";
    notes.push({
      id: `${addId}-host`,
      text: `${who} runs on a Host runner: other agents on that machine can open these projects' files too.`,
    });
  }
  const help = `${handle ? `@${handle}` : "This agent"} can read and write these projects' folders and Everyone. People and Chiefs of Staff can open every project.`;

  return (
    <FieldShell
      name={name}
      legend
      label={label}
      error={error}
      // The notes take the help's place, and its line.
      help={notes.length > 0 ? undefined : help}
      noNote={notes.length > 0 && !error}
      describedBy={notes.map((n) => n.id).join(" ") || undefined}
      legendAction={({ describedBy }) => (
        <ProjectsPicker
          projects={projects}
          picked={value}
          onPick={(id) => {
            if (!value.includes(id)) onChange([...value, id]);
          }}
          onNewProject={onNewProject}
          addId={addId}
          trigger={
            <Button
              type="button"
              variant="ghost"
              inForm
              id={addId}
              aria-label="Add projects"
              aria-describedby={describedBy}
              disabled={disabled}
            >
              <Plus aria-hidden="true" data-icon="inline-start" />
              Add
            </Button>
          }
        />
      )}
      below={notes.map((n) => (
        <AccessWarning key={n.id} id={n.id}>
          {n.text}
        </AccessWarning>
      ))}
    >
      {() => (
        <PickedChips
          label="Picked projects"
          picked={picked.map((p) => p.id)}
          addId={addId}
          // An id that is no live project stays as the caller has it.
          onChange={(left) => onChange(value.filter((id) => !names.has(id) || left.includes(id)))}
        >
          {(id, remove) => (
            <PickedChip
              key={id}
              value={id}
              removeLabel={`Remove ${names.get(id)}`}
              onRemove={remove}
              disabled={disabled}
              arrival={arrived?.id === id ? arrived.arrival : undefined}
              onArrivedEnd={arrived?.onEnd}
            >
              <Folder aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
              <span dir="auto" className="ml-1.5 min-w-0 [overflow-wrap:anywhere]">
                {names.get(id)}
              </span>
            </PickedChip>
          )}
        </PickedChips>
      )}
    </FieldShell>
  );
}
