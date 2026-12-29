import {
  type AgentSummary,
  ApiError,
  type CreateAgentBody,
  type CreatedAgent,
  shortList,
} from "@brownie/shared";
import { useQueryClient, useSuspenseQueries } from "@tanstack/react-query";
import { Link, useRouter } from "@tanstack/react-router";
import { type FormEvent, useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import { SheetBody } from "@/components/ui/sheet";
import { notify } from "@/components/ui/toaster";
import { visibleControls } from "@/components/untrusted-text";
import { createAgent } from "@/features/agents/api";
import { CreateAgentForm } from "@/features/agents/create-agent-form";
import { useCreateAgentState } from "@/features/agents/use-create-agent-state";
import { useHarnessOptions } from "@/features/harnesses/use-harness-options";
import { profilesQueryOptions } from "@/features/profiles/api";
import { projectsKey } from "@/features/projects/api";
import { RUNNER_COPY } from "@/features/runners/messages";
import { requestComposerFocus } from "@/features/session/session-commands";
import { credentialsQueryOptions, teamSettingsQueryOptions } from "@/features/settings/api";
import {
  clearDraft,
  clearDraftIf,
  clearInlineDrafts,
  draftGeneration,
  peekDraft,
} from "@/features/sheets/drafts";
import { SheetFormFooter } from "@/features/sheets/form-footer";
import type { BodyProps } from "@/features/sheets/sheet-bodies";
import { closeSheet, getSheetState, openSheet } from "@/features/sheets/sheet-store";
import { isMobileNow } from "@/hooks/use-mobile";
import { ARRIVAL_MS } from "@/lib/use-arrival";

type Spec = { kind: "new-agent"; profile?: string; manager?: string };

const SHEET_CONTENT = "[data-slot=sheet-content], [data-slot=drawer-content]";

/**
 * The New agent sheet body (spec §13.1, §17.1): Start from, the harness cards, Model and Effort, the Runner with its Image, the credential, the display name and handle, a manager, its projects, then everything else under More
 * options with a one-line summary of its defaults. It renders once the credentials, profiles and team settings
 * have answered (whether local is allowed decides its fields; the host's skeleton holds until then). Each open is a fresh form instance over the `new-agent` draft.
 */
export default function NewAgentSheet(props: BodyProps<Spec>) {
  useSuspenseQueries({
    queries: [credentialsQueryOptions, profilesQueryOptions, teamSettingsQueryOptions],
  });
  return <NewAgentForm key={props.sheetId} {...props} />;
}

/** The new agent's row in the sidebar, when it is mounted and shown (not in a closed drawer or a collapsed session). */
function visibleRow(ref: string): HTMLElement | null {
  const row = document.querySelector<HTMLElement>(`[data-agent-row="${CSS.escape(ref)}"]`);
  return row && !row.closest("[hidden], [inert], [aria-hidden=true]") ? row : null;
}

/** The tint (DESIGN "Live arrival"): it holds, then fades out and the attribute goes with the transition. */
function tint(row: HTMLElement) {
  row.setAttribute("data-arrived", "");
  setTimeout(() => {
    if (!row.isConnected) return;
    row.setAttribute("data-arrived", "fading");
    row.addEventListener("transitionend", () => row.removeAttribute("data-arrived"), {
      once: true,
    });
    // No transition to end (reduced motion, a detached style): the attribute still goes.
    setTimeout(() => row.removeAttribute("data-arrived"), 600);
  }, ARRIVAL_MS);
}

/** The row once the refreshed list has rendered it; null when it never shows (a closed drawer, a collapsed session). */
async function rowWhenShown(ref: string, tries = 12): Promise<HTMLElement | null> {
  for (let i = 0; i < tries; i++) {
    const row = visibleRow(ref);
    if (row) return row;
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
}

/** Runs once the sheet has left the page, so its focus return can't take focus back from the row. */
async function afterSheetClosed(run: () => void, tries = 40): Promise<void> {
  for (let i = 0; i < tries && document.querySelector(SHEET_CONTENT); i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  run();
}

/**
 * Arrivals still waiting for their row (or for the sheet to leave). The sheet closes on success, so the wait outlives
 * the form and can't be cancelled with it; a test awaits this so one test's toast can't land in the next.
 */
const arrivals = new Set<Promise<void>>();
export const arrivalsSettled = () => Promise.all([...arrivals]).then(() => undefined);

function NewAgentForm({ spec, sheetId }: BodyProps<Spec>) {
  const qc = useQueryClient();
  const router = useRouter();
  const form = useRef<HTMLFormElement>(null);
  const s = useCreateAgentState({ form, spec });
  const { remember } = useHarnessOptions();

  // Focus on open: phones the drawer content (the keyboard doesn't rise mid-slide); desktop Display name. Not when focus is
  // already somewhere in the sheet (the user moved it while the skeleton showed). Once, on mount.
  useEffect(() => {
    const el = form.current;
    const content = el?.closest<HTMLElement>(SHEET_CONTENT);
    const at = document.activeElement;
    // The host parks focus on the panel itself until the body mounts; only focus elsewhere inside it is kept.
    if (!el || (at && at !== content && content?.contains(at))) return;
    if (isMobileNow()) {
      content?.focus({ preventScroll: true });
      return;
    }
    el.querySelector<HTMLElement>("#field-displayName")?.focus({ preventScroll: true });
  }, []);

  const stillOpen = () => getSheetState().parent?.id === sheetId;
  async function create(body: CreateAgentBody) {
    // A late result is judged against what was submitted (the draft now) and the session it was sent in.
    const snapshot = peekDraft("new-agent");
    const generation = draftGeneration();
    let agent: AgentSummary;
    let notAdded: CreatedAgent["notAdded"];
    try {
      ({ agent, notAdded } = await createAgent(body));
    } catch (err) {
      // Before the form reads the error: the list without the project that is gone.
      if (err instanceof ApiError && err.code === "project_not_found")
        await qc.invalidateQueries({ queryKey: projectsKey });
      // Dismissed while creating: the error has no form to land in. The draft is kept for "Open form". Nothing is
      // said after a sign-out: the result belongs to the old session.
      if (!stillOpen() && draftGeneration() === generation)
        notify({
          text:
            err instanceof ApiError
              ? err.message
              : "Couldn't create the agent: can't reach the server.",
          action: { label: "Open form", run: () => openSheet({ kind: "new-agent" }) },
        });
      throw err;
    }
    if (draftGeneration() !== generation) return;
    if (body.projects) void qc.invalidateQueries({ queryKey: projectsKey });
    /** Says which projects it isn't on, in a toast that stays. */
    const sayNotAdded = () => {
      const names = shortList(notAdded.map((p) => visibleControls(p.name)));
      const them = notAdded.length === 1 ? "it" : "them";
      notify({
        text: `@${agent.handle} was created, but couldn't be added to ${names}. Add ${them} in Configure.`,
        durationMs: Number.POSITIVE_INFINITY,
        action: {
          label: "Configure",
          run: () =>
            void router.navigate({
              to: "/agents/$ref/config",
              params: { ref: agent.ref },
              search: { section: "identity" },
            }),
        },
      });
    };
    const open = () => {
      void router.navigate({ to: "/agents/$ref/chat", params: { ref: agent.ref } });
      requestComposerFocus(agent.ref);
    };
    const refreshed = qc.invalidateQueries({ queryKey: ["agents"] });
    let arrival: Promise<void>;
    if (stillOpen()) {
      // The result is the new agent's chat, its composer focused: the sidebar row only takes the tint.
      clearDraft("new-agent");
      clearInlineDrafts("new-agent");
      closeSheet();
      if (body.harness) remember(body.harness);
      open();
      if (notAdded.length > 0) sayNotAdded();
      arrival = refreshed
        .then(() => rowWhenShown(agent.ref))
        .then((row) => {
          if (row?.isConnected) tint(row);
        })
        .finally(() => arrivals.delete(arrival));
    } else {
      // Dismissed while creating: a late success clears the draft only if it still holds the submitted values; a New
      // agent reopened on those untouched values closes, so the same agent can't be created twice. Edits made since
      // are kept. Nothing navigates unasked: the toast's Open does.
      if (
        clearDraftIf("new-agent", snapshot) &&
        getSheetState().parent?.kind === "new-agent" &&
        !getSheetState().child // a stacked child the user opened on it (and its input) stays
      )
        closeSheet();
      arrival = refreshed
        .then(() => afterSheetClosed(() => {}))
        .then(() => {
          // Signed out while the list was refreshing.
          if (draftGeneration() !== generation) return;
          if (notAdded.length > 0) sayNotAdded();
          else notify({ text: `Created @${agent.handle}`, action: { label: "Open", run: open } });
        })
        .finally(() => arrivals.delete(arrival));
    }
    arrivals.add(arrival);
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (s.pending) return;
    void s.submit(create);
  }

  return (
    <CreateAgentForm state={s} formRef={form} onSubmit={onSubmit}>
      <SheetBody className="field-stack scroll-pb-4">
        <fieldset disabled={s.pending} className="field-stack">
          <legend className="sr-only">New agent</legend>
          <CreateAgentForm.StartFrom />
          <CreateAgentForm.Harness />
          <CreateAgentForm.ModelEffort />
          <CreateAgentForm.Runner />
          <CreateAgentForm.Credential />
          <CreateAgentForm.Identity />
          <CreateAgentForm.Manager />
          <CreateAgentForm.Projects />
          <CreateAgentForm.More />
        </fieldset>
      </SheetBody>
      <SheetFormFooter
        submitLabel={s.label}
        pendingLabel="Creating…"
        pending={s.pending}
        restored={s.restored}
        restoredLabel="Draft kept"
        onDiscard={() => {
          s.discard();
          clearInlineDrafts("new-agent");
        }}
        submitClassName="h-auto min-h-8 min-w-32 whitespace-normal [overflow-wrap:anywhere]"
        outcome={s.outcome}
        {...(s.runners?.length === 0
          ? {
              // No runner at all: the one step is to add one. The sheet closes and its draft stays for the next open.
              primary: (
                <Button asChild>
                  <Link to="/settings/runners" onClick={() => closeSheet()}>
                    {RUNNER_COPY.addRunner}
                  </Link>
                </Button>
              ),
            }
          : {})}
      />
    </CreateAgentForm>
  );
}
