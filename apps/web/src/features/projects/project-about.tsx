import {
  ApiError,
  cleanProjectName,
  folderMatchesName,
  PROJECT_NAME_MESSAGES,
  type Project,
  projectNameProblem,
} from "@brownie/shared";
import { useQueryClient } from "@tanstack/react-query";
import { Copy } from "lucide-react";
import {
  type FocusEvent,
  type FormEvent,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { CopyFailed, CopyIcon, useCopy } from "@/components/copy-feedback";
import { FormOutcome, useOutcome } from "@/components/forms/form-outcome";
import { useFieldErrors } from "@/components/forms/use-field-errors";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { notify } from "@/components/ui/toaster";
import { visibleControls } from "@/components/untrusted-text";
import { useOwnerLabel, usePrincipal } from "@/features/principals/use-principal";
import { projectOptions, projectsKey, updateProject } from "@/features/projects/api";
import {
  descriptionProblem,
  type ProjectField,
  ProjectFields,
  type ProjectValues,
} from "@/features/projects/project-fields";
import { isNameRefusal } from "@/features/projects/use-folder-preview";
import {
  editDraftKey,
  type ProjectEdit,
  type SaveFailed,
} from "@/features/projects/use-project-edit";
import { projectDetailsPanel, sectionId } from "@/features/projects/use-project-panel";
import { formatDay } from "@/features/session/format";
import { clearDraftIf, draftGeneration, peekDraft, useSheetDraft } from "@/features/sheets/drafts";
import { cn } from "@/lib/utils";

const RENAMED = "The folder keeps its first name, so paths agents wrote down still work.";
const FIELDS: readonly ProjectField[] = ["name", "description"];

/** What a project is, and the form that changes it, in one place. */
export function ProjectAbout({
  project,
  edit,
  drawer,
}: {
  project: Project;
  edit: ProjectEdit;
  drawer: boolean;
}) {
  const heading = useId();
  const editButton = useRef<HTMLButtonElement>(null);
  const { editing } = edit;
  const wasEditing = useRef(editing);
  useLayoutEffect(() => {
    if (wasEditing.current && !editing) {
      const at = document.activeElement;
      // The form took the focus along, or it is on the panel's own controls: never from elsewhere on the page.
      if (!at || at === document.body || projectDetailsPanel()?.contains(at)) {
        editButton.current?.focus();
      }
    }
    wasEditing.current = editing;
  }, [editing]);
  return (
    <section
      id={sectionId("about")}
      aria-labelledby={heading}
      className="grid gap-3 border-b px-4 py-3 text-[0.8125rem] leading-[1.125rem]"
    >
      <h3 id={heading} className="text-xs font-medium text-muted-foreground">
        About
      </h3>
      {editing ? (
        <EditForm project={project} edit={edit} drawer={drawer} />
      ) : (
        <Facts project={project} editButton={editButton} onEdit={edit.start} />
      )}
    </section>
  );
}

function Facts({
  project,
  editButton,
  onEdit,
}: {
  project: Project;
  editButton: RefObject<HTMLButtonElement | null>;
  onEdit: ProjectEdit["start"];
}) {
  const description = visibleControls(project.description);
  const created = formatDay(new Date(project.createdAt), new Date());
  return (
    <>
      <div className="grid min-w-0 justify-items-start gap-1">
        {description ? (
          <p dir="auto" className="w-full whitespace-pre-line [overflow-wrap:anywhere]">
            {description}
          </p>
        ) : (
          <p className="text-muted-foreground">No description.</p>
        )}
        <Button
          ref={editButton}
          variant="ghost"
          size="sm"
          className="-ml-2.5"
          onClick={(e) => onEdit("name", e.currentTarget)}
        >
          Edit details
        </Button>
      </div>
      <Folder path={`shared/${project.folder}`} />
      {!folderMatchesName(project.folder, project.name) && (
        <p className="text-muted-foreground">{RENAMED}</p>
      )}
      <p className="text-muted-foreground [overflow-wrap:anywhere]">
        {project.createdBy ? (
          <CreatedBy by={project.createdBy} on={created} />
        ) : (
          `Created ${created}`
        )}
      </p>
    </>
  );
}

function CreatedBy({ by, on }: { by: string; on: string }) {
  const { principal } = usePrincipal(by);
  const ownerLabel = useOwnerLabel(by);
  const who = principal
    ? principal.kind === "human"
      ? visibleControls(principal.name)
      : `@${principal.handle}`
    : ownerLabel;
  return who ? `Created by ${who} · ${on}` : `Created ${on}`;
}

function Folder({ path }: { path: string }) {
  const { state, instant, copy } = useCopy();
  return (
    <div className="flex min-w-0 items-start gap-2">
      <span className="shrink-0 text-muted-foreground">Folder</span>
      <span className="min-w-0 flex-1">
        <bdi className="font-mono [overflow-wrap:anywhere]">{visibleControls(path)}</bdi>
        {state === "failed" && <CopyFailed className="ml-1" />}
      </span>
      <Button
        variant="ghost"
        size="icon-xs"
        className="-my-1 shrink-0"
        aria-label={state === "copied" ? "Copied" : "Copy path"}
        onClick={(e) => void copy(path, e.detail === 0)}
      >
        <CopyIcon
          state={state}
          instant={instant}
          idle={<Copy aria-hidden="true" className="size-3.5" />}
        />
      </Button>
    </div>
  );
}

/** Only the fields that were changed: the others follow the project, whoever changes it. */
type Draft = { values: Partial<ProjectValues>; base: Record<string, never> };
const untouched = (): Draft => ({ values: {}, base: {} });

/** The server's reason when it has one the person can act on. */
const reasonOf = (err: unknown): string =>
  err instanceof ApiError && err.status < 500 && err.code !== "validation_error"
    ? visibleControls(err.message)
    : "Try again.";

/** The changes the server hasn't got. */
function changesOf(project: Project, typed: Partial<ProjectValues>): Partial<ProjectValues> {
  const name = typed.name === undefined ? project.name : cleanProjectName(typed.name);
  const description = typed.description?.trim() ?? project.description;
  return {
    ...(name !== project.name && { name }),
    ...(description !== project.description && { description }),
  };
}

/**
 * With large text or a phone's keyboard there may be no room for the whole form: what shows is the focused field, its
 * label and its note included.
 */
const reveal = (el: Element | null) =>
  el?.closest("[data-field]")?.scrollIntoView({ block: "nearest" });

function EditForm({
  project,
  edit,
  drawer,
}: {
  project: Project;
  edit: ProjectEdit;
  drawer: boolean;
}) {
  const key = editDraftKey(project.id);
  const draft = useSheetDraft<Draft>(key, untouched);
  const [typed, setTyped] = useState(draft.start.values);
  const pending = edit.saving;
  const o = useOutcome();
  const form = useRef<HTMLFormElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const qc = useQueryClient();
  const shown = useRef(false);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  const value: ProjectValues = {
    name: typed.name ?? project.name,
    description: typed.description ?? project.description,
  };
  const f = useFieldErrors<ProjectField>({
    form,
    fields: FIELDS,
    checks: {
      name: () => {
        const problem = projectNameProblem(value.name);
        return problem && PROJECT_NAME_MESSAGES[problem];
      },
      description: () => descriptionProblem(value.description),
    },
  });

  function change(next: ProjectValues) {
    const field = next.name !== value.name ? "name" : "description";
    const { [field]: _, ...rest } = typed;
    const values = next[field] === project[field] ? rest : { ...rest, [field]: next[field] };
    setTyped(values);
    draft.save({ values, base: {} });
    f.change(field);
  }

  const failed: SaveFailed = (err, done, held) => {
    if (isNameRefusal(err)) {
      // Enabled again in the commit that focuses the field.
      done();
      f.server({ name: err.message });
    } else if (err instanceof ApiError && err.code === "project_description_long") {
      done();
      f.server({ description: err.message });
    } else {
      flushSync(() => {
        done();
        o.fail(`Couldn't save. ${reasonOf(err)}`);
      });
      // A disabled field loses the focus: it gets it back, unless the focus has gone somewhere since.
      const at = document.activeElement;
      if (!at || at === document.body || at === projectDetailsPanel()) {
        (held?.isConnected ? held : saveButton.current)?.focus();
      }
    }
  };
  const latestFailed = useRef(failed);
  latestFailed.current = failed;
  useLayoutEffect(() => {
    const own: SaveFailed = (...args) => latestFailed.current(...args);
    edit.form.current = own;
    return () => {
      if (edit.form.current === own) edit.form.current = null;
    };
  }, [edit.form]);

  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const onResize = () => {
      if (form.current?.contains(document.activeElement)) reveal(document.activeElement);
    };
    viewport.addEventListener("resize", onResize);
    return () => viewport.removeEventListener("resize", onResize);
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (pending) return;
    o.clear();
    if (!f.submit()) return;
    const body = changesOf(project, typed);
    if (Object.keys(body).length === 0) {
      edit.end();
      return;
    }
    const at = document.activeElement;
    const held = at instanceof HTMLElement && form.current?.contains(at) ? at : null;
    const done = edit.beginSave();
    if (!done) return;
    const generation = draftGeneration();
    const sent = peekDraft(key);
    try {
      const saved = await updateProject(project.id, body);
      if (draftGeneration() !== generation) return;
      qc.setQueryData(projectOptions(project.id).queryKey, saved);
      void qc.invalidateQueries({ queryKey: projectsKey });
      // A form opened again meanwhile keeps what was typed since.
      if (clearDraftIf(key, sent) || shown.current) edit.end();
    } catch (err) {
      if (draftGeneration() !== generation) return;
      if (edit.form.current) edit.form.current(err, done, held);
      else {
        const name = visibleControls(project.name);
        notify({ text: `Couldn't save the details of ${name}. ${reasonOf(err)}` });
      }
    } finally {
      done();
    }
  }

  return (
    <form
      ref={form}
      aria-label="Edit details"
      onSubmit={submit}
      onFocus={(e: FocusEvent<HTMLFormElement>) => reveal(e.target)}
      noValidate
      className="grid min-w-0 gap-3"
    >
      <fieldset disabled={pending} className="field-stack">
        <ProjectFields
          value={value}
          errors={f.errors}
          folder={project.folder}
          onChange={change}
          onLeave={f.blur}
        />
      </fieldset>
      <div
        className={cn(
          "grid gap-2",
          // In the drawer they stay in view, above the phone's keyboard, while the fields scroll under them; not where
          // they would leave the fields no room (large text, a phone on its side).
          drawer &&
            "-mx-4 border-t bg-card px-4 pt-2 pb-3 [@media(min-height:30rem)]:sticky [@media(min-height:30rem)]:bottom-0",
        )}
      >
        <FormOutcome outcome={o.outcome} pending={pending ? "Saving…" : undefined} />
        <div className={drawer ? "grid gap-2" : "flex flex-wrap gap-2"}>
          <Button ref={saveButton} type="submit" aria-disabled={pending || undefined}>
            {pending && <Spinner />}
            {pending ? "Saving…" : "Save"}
          </Button>
          <Button
            type="button"
            variant="ghost"
            aria-disabled={pending || undefined}
            // Cancelling doesn't count as leaving a field (DESIGN.md Validation).
            data-skip-validate
            onClick={() => {
              if (!pending) edit.end();
            }}
          >
            Cancel
          </Button>
        </div>
      </div>
    </form>
  );
}
