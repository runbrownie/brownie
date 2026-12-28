import { ApiError, type Project } from "@brownie/shared";
import type { QueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { dismissToast, notify } from "@/components/ui/toaster";
import { visibleControls } from "@/components/untrusted-text";
import {
  deleteProject,
  projectOptions,
  projectsKey,
  projectsOptions,
} from "@/features/projects/api";
import { serverSaid, showAnswer } from "@/features/projects/archive";

/** A delete that this tab started and that hasn't ended. */
type Started = {
  /** As shown. */
  name: string;
  /** When it was sent, as an ISO time. */
  since: string;
  /**
   * `runs`: the server has said that it started, and its end is read from the project. `unclear`: the request got no
   * clear answer, and the project says whether it started.
   */
  step: "sent" | "unclear" | "runs";
  /** Ends the wait of the dialog it was sent from. */
  resolve(): void;
  reject(err: ApiError): void;
};
type Dialog = {
  /** Counts the openings. */
  n: number;
  open: boolean;
  project: Project;
  /** What it was opened from. */
  from: Element | null;
  /** It closed because the project is gone. */
  gone: boolean;
};
type State = { started: ReadonlyMap<string, Started>; dialog: Dialog | undefined };

// Outside React: a delete goes on after the dialog and the page were left.
let state: State = { started: new Map(), dialog: undefined };
const listeners = new Set<() => void>();

function set(next: Partial<State>) {
  state = { ...state, ...next };
  for (const l of listeners) l();
}
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};
const snapshot = () => state;

export const useDeletes = (): State => useSyncExternalStore(subscribe, snapshot);

/** Since when the project is being deleted: from the moment this tab sent it, or since anybody's runs. */
export function useDeleteSince({ id, deletion }: Project): string | undefined {
  const own = useDeletes().started.get(id)?.since;
  return own ?? (deletion?.state === "running" ? deletion.startedAt : undefined);
}

/** Sign-out: drop everything, and tell nobody how a delete ends. */
export function resetDeletes() {
  set({ started: new Map(), dialog: undefined });
}

/** Opens the delete dialog. On close the focus goes back to `from`. */
export function showDeleteProject(project: Project, from = document.activeElement): void {
  const n = (state.dialog?.n ?? 0) + 1;
  set({ dialog: { n, open: true, project, from, gone: false } });
}

/** Closes this opening of the dialog. What it started goes on. */
export function closeDeleteProject(n: number): void {
  const { dialog } = state;
  if (dialog?.n === n) set({ dialog: { ...dialog, open: false } });
}

function withStarted(id: string, to: Started | undefined): ReadonlyMap<string, Started> {
  const next = new Map(state.started);
  if (to) next.set(id, to);
  else next.delete(id);
  return next;
}

const TRY_AGAIN = "Couldn't delete the project. Try again.";
export const wasRestored = (name: string) => `${name} was restored, so it can't be deleted now.`;
export const wasDeleted = (name: string) => `${name} was already deleted.`;

/** Codes that say the project isn't as the dialog has it. */
const CHANGED = ["project_not_archived", "project_not_found", "project_deleting"];

/** What the open dialog says, and a toast without it. */
function refusal(err: unknown, name: string): { shown: string; toast: string } {
  const code = err instanceof ApiError ? err.code : undefined;
  const text =
    code === "project_not_archived"
      ? wasRestored(name)
      : code === "project_not_found"
        ? wasDeleted(name)
        : serverSaid(err);
  return { shown: text ?? TRY_AGAIN, toast: text ?? `Couldn't delete ${name}. Try again.` };
}

/** It didn't start, or it stopped: said in its dialog if that is open, otherwise in a toast that stays until closed. */
function failed(id: string, { shown, toast }: { shown: string; toast: string }) {
  const it = state.started.get(id);
  if (!it) return;
  const { dialog } = state;
  const inDialog = dialog?.open && dialog.project.id === id;
  set({ started: withStarted(id, undefined) });
  it.reject(new ApiError(409, "delete_failed", shown));
  if (!inDialog) notify({ id: `delete-${id}`, text: toast, durationMs: Number.POSITIVE_INFINITY });
}

/** Whether the server has surely not started it. Any other error can come from a delete that runs. */
export const refused = (err: unknown) =>
  err instanceof ApiError && (err.status < 500 || err.code === "project_drive_failed");

/** Sends a delete. Resolves once the project is gone; rejects with the words for the dialog if it isn't. */
export function startDelete(qc: QueryClient, project: Project, typed: string): Promise<void> {
  const { id } = project;
  const name = visibleControls(project.name);
  return new Promise<void>((resolve, reject) => {
    const it: Started = { name, since: new Date().toISOString(), step: "sent", resolve, reject };
    set({ started: withStarted(id, it) });
    // An earlier failure's isn't true any more.
    dismissToast(`delete-${id}`);
    const here = () => state.started.get(id) === it;
    const sent = async () => {
      try {
        const answer = await deleteProject(id, typed);
        if (here()) await showStarted(qc, answer);
      } catch (err) {
        if (!here()) return;
        if (!refused(err)) {
          set({ started: withStarted(id, { ...it, step: "unclear" }) });
          return;
        }
        // The dialog shows the project as it is now, together with the refusal.
        if (err instanceof ApiError && CHANGED.includes(err.code))
          await qc.invalidateQueries({ queryKey: projectOptions(id).queryKey });
        if (!here()) return;
        failed(id, refusal(err, name));
        void qc.invalidateQueries({ queryKey: projectsKey });
      }
    };
    void sent();
  });
}

/** The server has said that a delete of this tab has started: `answer` is the project since then. */
async function showStarted(qc: QueryClient, answer: Project): Promise<void> {
  const { id } = answer;
  const it = state.started.get(id);
  const { queryKey } = projectOptions(id);
  // Its first read too: one that began before the delete may have an earlier one that stopped.
  await qc.cancelQueries({ queryKey, exact: true });
  if (!it || state.started.get(id) !== it) return;
  qc.setQueryData(queryKey, answer);
  await showAnswer(qc, answer);
  if (state.started.get(id) !== it) return;
  set({ started: withStarted(id, { ...it, step: "runs" }) });
  // It may have ended before the answer was here.
  void qc.invalidateQueries({ queryKey: projectsKey });
}

/** The project, read after a request that got no clear answer. */
export function settleUnclear(qc: QueryClient, now: Project): void {
  const it = state.started.get(now.id);
  if (it?.step !== "unclear") return;
  if (now.deletion) return void showStarted(qc, now);
  failed(now.id, refusal(undefined, it.name));
  void qc.invalidateQueries({ queryKey: projectsKey });
}

/** A delete of this tab has ended. */
export function endDelete(qc: QueryClient, id: string, how: "gone" | "stopped"): void {
  const it = state.started.get(id);
  if (!it) return;
  if (how === "stopped") {
    failed(id, { shown: TRY_AGAIN, toast: `Couldn't finish deleting ${it.name}.` });
    return;
  }
  const { dialog } = state;
  set({
    started: withStarted(id, undefined),
    dialog: dialog?.project.id === id ? { ...dialog, open: false, gone: true } : dialog,
  });
  it.resolve();
  qc.setQueryData(
    projectsOptions.queryKey,
    (list) => list && { ...list, archived: list.archived.filter((p) => p.id !== id) },
  );
  // The same id as a failure's: that one isn't true any more.
  notify({ id: `delete-${id}`, text: `Deleted ${it.name}` });
}
