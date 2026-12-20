import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type FocusEvent, type ReactNode, useLayoutEffect, useRef } from "react";
import {
  FieldNote,
  type HelpLink,
  type InlineLink,
  noteDescribedBy,
} from "@/components/field-note";
import { ReadOnlyLine } from "@/components/read-only-line";
import { Checkbox } from "@/components/ui/checkbox";
import { StaticValue } from "@/features/agents/identity";
import { unsandboxed } from "@/features/agents/sandbox-risk";
import { formatSize } from "@/features/files/format";
import { agentDetailQueryOptions } from "@/features/session/api";
import { useViewerIsHuman } from "@/lib/session";
import { cn } from "@/lib/utils";
import { dockerUsageQueryOptions } from "./api";
import { useBuiltIn } from "./chief-lock";
import {
  type DockerIssue,
  type DockerNote,
  type DockerSectionState,
  dockerSectionState,
} from "./docker-section-state";
import { FIELD_PATHS } from "./fields";
import { MEASURE_BUDGET_MS, useOverBudget } from "./measure";
import { DOCKER_SETTING_COPY as COPY } from "./messages";
import { useRunnerNamed } from "./sandbox-risk-state";
import { useConfigScope, useFieldNote } from "./scope";
import { Section, WrongType } from "./section";
import { isRec, readAt, readString } from "./tolerant";

const DOCKER = ["yaml", "docker"] as const;
const DOCS_LINK: HelpLink = { href: COPY.docsUrl, label: COPY.docsLink };

/**
 * The Docker inside setting (T-11 spec §8.1): a checkbox "Docker inside" with its one note, humans only. A Chief of
 * Staff's own Config shows it as a built-in line, and a read-only page as text. Which control and note show is one
 * pure function (`dockerSectionState`) of the draft, the saved config, the host's Sysbox and the last start.
 */
export function DockerSection() {
  const human = useViewerIsHuman();
  const { asText } = useConfigScope().meta;
  const builtIn = useBuiltIn();
  if (!human) return null;
  return (
    <Section id="docker" title={COPY.title}>
      {builtIn ? <DockerLine /> : asText ? <DockerAsText /> : <DockerForm />}
    </Section>
  );
}

/** The setting as the draft holds it, and as saved; the runner and Sysbox it depends on. */
function useDockerDraft() {
  const s = useConfigScope();
  const runnerNamed = useRunnerNamed();
  const at = readAt(s.state.doc, DOCKER);
  const docker = at.ok && isRec(at.value) ? at.value : undefined;
  const saved = s.state.savedYaml?.docker;
  const runner = readString(readAt(s.state.doc, FIELD_PATHS.runner));
  const named = runnerNamed(runner.ok ? runner.value : undefined, s.state.effective?.values.runner);
  return {
    runnerLabel: named?.label ?? (runner.ok ? runner.value : undefined) ?? "its runner",
    bad: !at.ok || (at.value !== undefined && !isRec(at.value)),
    on: docker?.enabled === true,
    savedOn: isRec(saved) && saved.enabled === true,
    // An unknown runner makes no claim: it reads as sandboxed, as the server's payload does.
    draftSandboxed: !unsandboxed(named),
    // Host facts the payload doesn't carry (a form without them) make no claim.
    sysbox: s.state.host?.sysbox ?? ("unknown" as const),
  };
}

/** The agent's last start's Docker inside problem, from its summary. A profile has no agent, so none. */
function useLastStartIssue(): DockerIssue | undefined {
  const ref = useConfigScope().identity?.agentRef;
  const { data } = useQuery({ ...agentDetailQueryOptions(ref ?? ""), enabled: ref !== undefined });
  const state = data?.agent.dockerInside;
  return state === "no_engine" || state === "failed" ? state : undefined;
}

/** A Chief of Staff's: "Docker inside · Off", a read-only line under the section's note, with no Change. */
function DockerLine() {
  const { on } = useDockerDraft();
  return <ReadOnlyLine label={COPY.label}>{on ? COPY.on : COPY.off}</ReadOnlyLine>;
}

function DockerAsText() {
  const { on } = useDockerDraft();
  return <StaticValue label={COPY.label}>{on ? COPY.on : COPY.off}</StaticValue>;
}

/** The note's tone as FieldNote's slots: an error or a warning replaces the help line. */
function noteSlots(n: DockerNote | null) {
  if (n?.tone === "error") return { error: n.text };
  if (n?.tone === "warning") return { warning: n.text };
  return { help: n?.text };
}

/**
 * The Docker data line (spec §8.1): the agent's Docker data folder, read-only under the note. Agents only: a profile has
 * no agent to measure. Its value slot holds its place while measuring, with no spinner. A size still out after a second,
 * or a failed read, shows a dash that a late size replaces. No folder, no line. With the setting saved off, the data kept
 * gets a muted line that says how to get the space back.
 */
function DockerDataLine({
  agentRef,
  handle,
  savedOn,
}: {
  agentRef: string | undefined;
  handle: string | undefined;
  savedOn: boolean;
}) {
  if (agentRef === undefined || handle === undefined) return null;
  return <DockerDataMeasure agentRef={agentRef} handle={handle} savedOn={savedOn} />;
}

function DockerDataMeasure({
  agentRef,
  handle,
  savedOn,
}: {
  agentRef: string;
  handle: string;
  savedOn: boolean;
}) {
  const { data, isError } = useQuery(dockerUsageQueryOptions(agentRef));
  const overBudget = useOverBudget(MEASURE_BUDGET_MS);
  // The server's answer when there is no folder: no line at all.
  if (data && !("bytes" in data)) return null;
  // `bytes: null` is the server's "not measured in time".
  const bytes = data?.bytes;
  const unmeasured = isError || bytes === null || (bytes === undefined && overBudget);
  let value: ReactNode = null;
  if (unmeasured)
    value = (
      <span role="img" aria-label={COPY.notMeasured} title={COPY.notMeasured}>
        —
      </span>
    );
  else if (bytes !== undefined) value = formatSize(bytes);
  // The folder is known only once answered: then the data is kept, and a saved-off setting says how to reclaim it.
  const kept = data !== undefined;
  return (
    <>
      <ReadOnlyLine label={COPY.dataLabel}>
        <span className="inline-block min-w-[5ch] tabular-nums">{value}</span>
      </ReadOnlyLine>
      {kept && !savedOn ? (
        <p className="text-sm text-muted-foreground">{COPY.reclaim(`@${handle}`)}</p>
      ) : null}
    </>
  );
}

/**
 * Focus is never moved by the control swaps (spec §8.1). The one swap that unmounts the focused control, the checkbox
 * becoming the read-only line after a save or a discard, sends focus to the section's heading instead of the page.
 * Held and enabled are the same element, so they keep focus themselves.
 */
function useFocusToHeadingWhenControlGoes(control: DockerSectionState["control"]) {
  const box = useRef<HTMLDivElement>(null);
  const focused = useRef(false);
  const before = useRef(control);
  useLayoutEffect(() => {
    if (before.current !== "readonly" && control === "readonly" && focused.current)
      box.current?.closest("section")?.querySelector("h2")?.focus();
    if (control === "readonly") focused.current = false;
    before.current = control;
  }, [control]);
  return {
    ref: box,
    onFocus: () => {
      focused.current = true;
    },
    onBlur: (e: FocusEvent) => {
      // A removed element may blur on its way out; only a blur that leaves a live control is the user moving on.
      if (e.target.isConnected) focused.current = false;
    },
  };
}

function DockerForm() {
  const s = useConfigScope();
  const d = useDockerDraft();
  const issue = useLastStartIssue();
  const note = useFieldNote("dockerEnabled");
  const state = dockerSectionState({
    draftSandboxed: d.draftSandboxed,
    savedOn: d.savedOn,
    draftOn: d.on,
    sysbox: d.sysbox,
    runnerLabel: d.runnerLabel,
    issue,
    error: note.error,
    warning: note.warning,
    handle: s.identity?.saved.handle,
  });
  const focus = useFocusToHeadingWhenControlGoes(state.control);
  if (d.bad) return <WrongType field="dockerEnabled" label={COPY.label} />;
  const slots = noteSlots(state.note);
  const agentRef = s.identity?.agentRef;
  const warningLink: InlineLink | undefined =
    state.note?.inlineLink === "run" && agentRef !== undefined
      ? {
          label: COPY.noEngineLink,
          render: (label) => (
            <Link
              to="/agents/$ref/config"
              params={{ ref: agentRef }}
              search={{ section: "run-settings" }}
              className="text-foreground underline decoration-foreground/40 underline-offset-2 hover:decoration-signal pointer-coarse:inline-block pointer-coarse:min-h-6"
            >
              {label}
            </Link>
          ),
        }
      : undefined;
  const noteProps = {
    ...slots,
    helpLink: state.note?.link === "docs" ? DOCS_LINK : undefined,
    warningLink,
  };
  const id = "field-dockerEnabled";
  const { readOnly } = s.meta;
  if (state.control === "readonly")
    return (
      <div data-field="" className="grid min-w-0 gap-1.5" {...focus}>
        <ReadOnlyLine label={COPY.label} describedBy={noteDescribedBy(id, slots)}>
          {COPY.off}
        </ReadOnlyLine>
        <FieldNote id={id} {...noteProps} />
        <DockerDataLine
          agentRef={s.identity?.agentRef}
          handle={s.identity?.saved.handle}
          savedOn={d.savedOn}
        />
      </div>
    );
  const held = state.control === "held";
  return (
    <div data-field="" className="grid min-w-0 gap-1.5" {...focus}>
      <div className="flex min-h-7 items-center gap-2">
        <Checkbox
          id={id}
          name="dockerEnabled"
          checked={d.on}
          held={held}
          disabled={readOnly}
          aria-describedby={noteDescribedBy(id, slots)}
          aria-invalid={note.error ? true : undefined}
          onCheckedChange={(c) =>
            // Off removes the key (the default is off), as Browser does.
            s.actions.update(FIELD_PATHS.dockerEnabled, () => (c === true ? true : undefined))
          }
        />
        <label
          htmlFor={id}
          className={cn(
            "text-[0.8125rem] font-medium leading-none",
            held && "text-muted-foreground",
          )}
        >
          {COPY.label}
        </label>
      </div>
      <FieldNote id={id} {...noteProps} />
      <DockerDataLine
        agentRef={s.identity?.agentRef}
        handle={s.identity?.saved.handle}
        savedOn={d.savedOn}
      />
    </div>
  );
}
