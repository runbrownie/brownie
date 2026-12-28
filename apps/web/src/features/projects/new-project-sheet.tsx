import {
  ApiError,
  type CreatedProject,
  cleanProjectName,
  PROJECT_NAME_MESSAGES,
  projectNameProblem,
  shortList,
} from "@brownie/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { Plus, X } from "lucide-react";
import { type FormEvent, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { AgentChip } from "@/components/agent-chip";
import { FieldShell } from "@/components/field-shell";
import { useOutcome } from "@/components/forms/form-outcome";
import { skippedLeave, useFieldErrors } from "@/components/forms/use-field-errors";
import { Button } from "@/components/ui/button";
import { SheetBody } from "@/components/ui/sheet";
import { notify } from "@/components/ui/toaster";
import { visibleControls } from "@/components/untrusted-text";
import { useHandle } from "@/features/agents/use-agent-index";
import { usePrincipalLookup } from "@/features/principals/use-principal";
import { AccessWarning } from "@/features/projects/access-warning";
import { AgentsPicker, type Assignable, useAssignable } from "@/features/projects/agents-picker";
import { createProject, projectOptions, projectsKey } from "@/features/projects/api";
import {
  descriptionProblem,
  Optional,
  type ProjectField,
  ProjectFields,
  type ProjectValues,
} from "@/features/projects/project-fields";
import { isNameRefusal } from "@/features/projects/use-folder-preview";
import {
  clearDraft,
  clearDraftIf,
  draftGeneration,
  peekDraft,
  useSheetDraft,
} from "@/features/sheets/drafts";
import { useFocusOnOpen } from "@/features/sheets/focus-on-open";
import { SheetFormFooter } from "@/features/sheets/form-footer";
import type { BodyProps } from "@/features/sheets/sheet-bodies";
import { closeSheet, getSheetState, openSheet } from "@/features/sheets/sheet-store";

const NEW_PROJECT = { kind: "new-project" } as const;
const FIELDS: readonly ProjectField[] = ["name", "description"];
const ADD_ID = "new-project-add-agent";
const HOST_LINE_ID = "new-project-host";

type Values = ProjectValues & { agents: string[] };
const blank = (): Values => ({ name: "", description: "", agents: [] });

/** The server's reason when it has one the person can act on. */
const failureText = (err: unknown): string =>
  err instanceof ApiError && err.status < 500 && err.code !== "validation_error"
    ? `Couldn't create the project. ${visibleControls(err.message)}`
    : "Couldn't create the project. Try again.";

/**
 * The New project sheet. A success opens the project's page. A result that arrives after the sheet was closed is a toast,
 * and never a navigation; it clears the draft only if that still holds what was sent, as New task's does.
 */
export default function NewProjectSheet({ sheetId, close }: BodyProps<typeof NEW_PROJECT>) {
  const draft = useSheetDraft<Values>("new-project", blank);
  const [v, setV] = useState<Values>(draft.start);
  const [restored, setRestored] = useState(draft.restored);
  const [pending, setPending] = useState(false);
  /** The name in the field, when the newest answer about its folder refused it. */
  const [refused, setRefused] = useState<{ name: string; message: string }>();
  const o = useOutcome();
  const inFlight = useRef(false);
  /** The Name field was left and not changed since. */
  const nameLeft = useRef(false);
  const form = useRef<HTMLFormElement>(null);
  useFocusOnOpen(form);
  const qc = useQueryClient();
  const router = useRouter();
  const lookup = usePrincipalLookup();
  const { agents } = useAssignable();

  // The latest values, so two updates in one event never build on a stale closure.
  const latest = useRef(v);
  const update = (patch: Partial<Values>) => {
    latest.current = { ...latest.current, ...patch };
    setV(latest.current);
    draft.save(latest.current);
  };

  const f = useFieldErrors<ProjectField>({
    form,
    fields: FIELDS,
    checks: {
      name: () => {
        const problem = projectNameProblem(v.name);
        if (problem) return PROJECT_NAME_MESSAGES[problem];
        return refused?.name === cleanProjectName(v.name) ? refused.message : undefined;
      },
      description: () => descriptionProblem(v.description),
    },
  });

  const openProject = (id: string) =>
    void router.navigate({ to: "/projects/$id/$", params: { id, _splat: "" } });

  function done({ project, notAdded }: CreatedProject, sent: unknown) {
    qc.setQueryData(projectOptions(project.id).queryKey, project);
    void qc.invalidateQueries({ queryKey: projectsKey });
    const here = getSheetState().parent?.id === sheetId;
    if (here) {
      clearDraft("new-project");
      close();
      openProject(project.id);
    } else if (
      clearDraftIf("new-project", sent) &&
      getSheetState().parent?.kind === "new-project"
    ) {
      closeSheet();
    }
    const name = visibleControls(project.name);
    if (notAdded.length > 0) {
      const names = notAdded.map((ref) => {
        const handle = lookup(ref)?.handle ?? agents.find((a) => a.ref === ref)?.handle;
        return handle === undefined ? "an agent" : `@${handle}`;
      });
      notify({
        text: `${name} was created, but ${shortList(names)} couldn't be added. Add them in Project details.`,
        durationMs: Number.POSITIVE_INFINITY,
        action: {
          label: "Project details",
          run: () =>
            router.history.push(`/projects/${encodeURIComponent(project.id)}/?details=agents`),
        },
      });
    } else if (!here) {
      notify({
        text: `Created ${name}.`,
        action: { label: "Open", run: () => openProject(project.id) },
      });
    }
  }

  function failed(err: unknown) {
    if (getSheetState().parent?.id !== sheetId) {
      notify({
        text: failureText(err),
        action: { label: "Open form", run: () => openSheet(NEW_PROJECT) },
      });
      return;
    }
    // Enabled again in the commit that focuses the field.
    setPending(false);
    if (isNameRefusal(err)) f.server({ name: err.message });
    else if (err instanceof ApiError && err.code === "project_description_long")
      f.server({ description: err.message });
    else o.fail(failureText(err));
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    // A ref, not `pending`: a second Enter can arrive before the first one's state has rendered.
    if (inFlight.current) return;
    inFlight.current = true;
    o.clear();
    try {
      if (!f.submit()) return;
      setPending(true);
      const generation = draftGeneration();
      const sent = peekDraft("new-project");
      const { name, description, agents: refs } = latest.current;
      let created: CreatedProject;
      try {
        created = await createProject({
          name: cleanProjectName(name),
          description: description.trim(),
          agents: refs,
        });
      } catch (err) {
        if (draftGeneration() === generation) failed(err);
        return;
      }
      if (draftGeneration() === generation) done(created, sent);
    } finally {
      setPending(false);
      inFlight.current = false;
    }
  }

  return (
    <form
      ref={form}
      aria-label="New project"
      onSubmit={submit}
      noValidate
      className="flex min-h-0 flex-1 flex-col"
    >
      <SheetBody className="field-stack">
        <fieldset disabled={pending} className="field-stack">
          <ProjectFields
            value={v}
            paused={pending}
            errors={f.errors}
            onChange={(next) => {
              const field = next.name !== v.name ? "name" : "description";
              if (field === "name") {
                nameLeft.current = false;
                if (cleanProjectName(next.name) !== refused?.name) setRefused(undefined);
              }
              update({ [field]: next[field] });
              f.change(field);
            }}
            onLeave={(field, e) => {
              if (field === "name") nameLeft.current = !skippedLeave(e);
              f.blur(field, e);
            }}
            onNameRefused={(name, message) => {
              setRefused({ name, message });
              // The field was left before the answer came: say it now.
              if (nameLeft.current) f.set("name", message);
            }}
            onNameNotRefused={() => setRefused(undefined)}
          />
          <AgentsField
            picked={v.agents}
            agents={agents}
            onChange={(next) => update({ agents: next })}
          />
          <p className="text-[0.8125rem] leading-[1.125rem] text-muted-foreground">
            Starts with a short README.md in its folder.
          </p>
        </fieldset>
      </SheetBody>
      <SheetFormFooter
        outcome={o.outcome}
        submitLabel="Create project"
        pendingLabel="Creating…"
        pending={pending}
        restored={restored}
        onDiscard={() => {
          draft.clear();
          latest.current = blank();
          setV(latest.current);
          nameLeft.current = false;
          setRefused(undefined);
          f.reset();
          o.clear();
          setRestored(false);
        }}
      />
    </form>
  );
}

function AgentsField({
  picked,
  agents,
  onChange,
}: {
  picked: string[];
  agents: Assignable[];
  onChange(picked: string[]): void;
}) {
  const chips = useRef<HTMLUListElement>(null);
  const hosts = agents.filter((a) => a.host && picked.includes(a.ref));
  const [host] = hosts;
  const remove = (ref: string) => {
    const at = picked.indexOf(ref);
    flushSync(() => onChange(picked.filter((p) => p !== ref)));
    // The next chip's button, else the previous one's, else Add.
    const left = chips.current?.querySelectorAll("button");
    const next = left?.[Math.min(at, left.length - 1)] ?? document.getElementById(ADD_ID);
    next?.focus();
  };
  return (
    <FieldShell
      name="project-agents"
      legend
      label={
        <>
          Agents <Optional className="ml-1" />
        </>
      }
      help="They can read and write the project's folder. People and Chiefs of Staff can always open it."
      describedBy={host && HOST_LINE_ID}
      legendAction={() => (
        <AgentsPicker
          picked={picked}
          onPick={(ref) => {
            if (!picked.includes(ref)) onChange([...picked, ref]);
          }}
          label="Add agents"
          trigger={
            <Button type="button" variant="ghost" inForm id={ADD_ID} aria-label="Add agents">
              <Plus aria-hidden="true" data-icon="inline-start" />
              Add
            </Button>
          }
        />
      )}
      below={
        host && (
          <AccessWarning id={HOST_LINE_ID}>
            {hosts.length === 1
              ? `@${host.handle} runs on a Host runner: other agents on that machine can open this project's files too.`
              : "Some of these agents run on a Host runner: other agents on those machines can open this project's files too."}
          </AccessWarning>
        )
      }
    >
      {() =>
        picked.length > 0 && (
          <ul ref={chips} aria-label="Picked agents" className="flex min-w-0 flex-wrap gap-1.5">
            {picked.map((ref) => (
              <PickedAgent key={ref} agentRef={ref} onRemove={() => remove(ref)} />
            ))}
          </ul>
        )
      }
    </FieldShell>
  );
}

function PickedAgent({ agentRef, onRemove }: { agentRef: string; onRemove(): void }) {
  const handle = useHandle(agentRef);
  return (
    <li className="inline-flex max-w-full min-w-0 items-center rounded-md border border-input pl-1.5 text-sm">
      <AgentChip agentRef={agentRef} size={16} inline handleInTooltip />
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        inForm
        aria-label={`Remove @${handle}`}
        className="shrink-0 text-muted-foreground"
        onClick={onRemove}
      >
        <X aria-hidden="true" />
      </Button>
    </li>
  );
}
