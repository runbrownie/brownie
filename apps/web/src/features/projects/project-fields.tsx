import { PROJECT_DESCRIPTION_LONG, PROJECT_DESCRIPTION_MAX } from "@brownie/shared";
import { withoutMentionLabels } from "@brownie/shared/mentions";
import { CircleAlert } from "lucide-react";
import type { FocusEvent, ReactNode } from "react";
import { FieldNote, noteDescribedBy } from "@/components/field-note";
import { FieldShell } from "@/components/field-shell";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { UntrustedReason, visibleControls } from "@/components/untrusted-text";
import { useFolderPreview } from "@/features/projects/use-folder-preview";
import { cn } from "@/lib/utils";

export type ProjectValues = { name: string; description: string };
export type ProjectField = keyof ProjectValues;

const DESCRIPTION_HELP = "Agents read this to know what the project is for.";
const COUNTER_FROM = 240;

/** As the server counts it. */
const lengthOf = (description: string) => [...withoutMentionLabels(description).trim()].length;

export const descriptionProblem = (description: string): string | undefined =>
  lengthOf(description) > PROJECT_DESCRIPTION_MAX ? PROJECT_DESCRIPTION_LONG : undefined;

/** The muted word after an optional field's label. */
export const Optional = ({ className }: { className?: string }) => (
  <span className={cn("font-normal text-muted-foreground", className)}>Optional</span>
);

/** A project's name, with the line about its folder, and its description. */
export function ProjectFields({
  value,
  onChange,
  onLeave,
  onNameRefused,
  onNameNotRefused,
  paused,
  errors,
  folder,
}: {
  value: ProjectValues;
  onChange(value: ProjectValues): void;
  /** A field lost the focus. */
  onLeave?(field: ProjectField, e: FocusEvent): void;
  /** The server wouldn't take this name (cleaned), as it answered while the folder was asked for. */
  onNameRefused?(name: string, message: string): void;
  /** The folder of this name (cleaned) was asked for, and the answer didn't refuse it. */
  onNameNotRefused?(name: string): void;
  /** The folder isn't asked for, and an answer on its way is dropped. */
  paused?: boolean;
  errors: { name?: ReactNode; description?: string };
  /** The folder of a project that exists. Without it, the line shows the one the name would get. */
  folder?: string;
}) {
  const preview = useFolderPreview(folder === undefined ? value.name : undefined, {
    ...(paused === undefined ? {} : { paused }),
    onRefused: onNameRefused,
    onNotRefused: onNameNotRefused,
  });
  // The New project sheet can be open over a project's own form: their fields never share an id.
  const id = folder === undefined ? "project" : "edit-project";
  return (
    <>
      <FieldShell
        name={`${id}-name`}
        label="Name"
        // A name in it is the server's text: never read as markup.
        error={
          typeof errors.name === "string" ? <UntrustedReason text={errors.name} /> : errors.name
        }
        help={
          folder === undefined ? (
            <>
              Folder <FolderPath folder={preview.folder} stale={preview.stale} /> · set when you
              create it, never changes.
            </>
          ) : (
            <>
              Folder <FolderPath folder={folder} stale={false} />
            </>
          )
        }
      >
        {(a) => (
          <Input
            id={a.id}
            name="name"
            autoComplete="off"
            dir="auto"
            className="h-9"
            value={value.name}
            aria-invalid={a.invalid || undefined}
            aria-describedby={a.describedBy}
            onChange={(e) => onChange({ ...value, name: e.target.value })}
            onBlur={(e) => onLeave?.("name", e)}
          />
        )}
      </FieldShell>
      <Description
        name={`${id}-description`}
        value={value}
        onChange={onChange}
        onLeave={onLeave}
        error={errors.description}
      />
    </>
  );
}

function FolderPath({ folder, stale }: { folder: string | undefined; stale: boolean }) {
  return (
    <bdi
      data-stale={stale || undefined}
      className={cn(
        "font-mono [overflow-wrap:anywhere]",
        folder !== undefined && !stale && "text-foreground",
      )}
    >
      shared/{folder === undefined ? "…" : visibleControls(folder)}
    </bdi>
  );
}

function Description({
  name,
  value,
  onChange,
  onLeave,
  error,
}: {
  name: string;
  value: ProjectValues;
  onChange(value: ProjectValues): void;
  onLeave: ((field: ProjectField, e: FocusEvent) => void) | undefined;
  error: string | undefined;
}) {
  const length = lengthOf(value.description);
  const over = length > PROJECT_DESCRIPTION_MAX;
  const id = `field-${name}`;
  return (
    <FieldShell
      name={name}
      label={
        <>
          Description <Optional />
        </>
      }
      noNote
      below={
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <FieldNote id={id} help={DESCRIPTION_HELP} error={error} />
          </div>
          {length >= COUNTER_FROM && (
            <span
              id={`${id}-count`}
              className={cn(
                "-mt-0.5 flex shrink-0 items-center gap-1 text-[0.8125rem] leading-[1.125rem] tabular-nums",
                over ? "text-destructive" : "text-muted-foreground",
              )}
            >
              {over && <CircleAlert aria-hidden="true" className="size-3.5" />}
              {`${length} / ${PROJECT_DESCRIPTION_MAX}`}
            </span>
          )}
        </div>
      }
    >
      {(a) => (
        <Textarea
          id={a.id}
          name="description"
          rows={3}
          dir="auto"
          className="max-h-60 min-h-[calc(3lh+1.125rem)]"
          value={value.description}
          aria-invalid={error ? true : undefined}
          aria-describedby={[
            noteDescribedBy(id, { help: DESCRIPTION_HELP, error }),
            length >= COUNTER_FROM && `${id}-count`,
          ]
            .filter(Boolean)
            .join(" ")}
          onChange={(e) => onChange({ ...value, description: e.target.value })}
          onBlur={(e) => onLeave?.("description", e)}
        />
      )}
    </FieldShell>
  );
}
