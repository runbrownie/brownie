import { ApiError, MAY_STILL_HAVE_ACCESS, type Project, type Projects } from "@brownie/shared";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { dismissToast, type Notification, notify } from "@/components/ui/toaster";
import { visibleControls } from "@/components/untrusted-text";
import {
  archiveProject,
  projectOptions,
  projectsKey,
  projectsOptions,
  restoreProject,
} from "@/features/projects/api";

type Kind = "archive" | "restore";
/** Sent, and not answered yet. `since` is an ISO time. */
type Running = { kind: Kind; since: string };
type Then = { after?: (() => void) | undefined };

// Outside React: a change goes on after the page was left, and is there again on return.
let running: ReadonlyMap<string, Running> = new Map();
const listeners = new Set<() => void>();
let generation = 0;

function set(id: string, change: Running | undefined) {
  const next = new Map(running);
  if (change) next.set(id, change);
  else next.delete(id);
  running = next;
  for (const l of listeners) l();
}
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};
const snapshot = () => running;

/** Each project's toast, by project. A `warning` says that its agents may still have access. */
const toasts = { news: new Map<string, string>(), warning: new Map<string, string>() };
let shown = 0;

/** Takes back the project's toast of this kind. */
function dismiss(id: string, kind: keyof typeof toasts) {
  const last = toasts[kind].get(id);
  if (last) dismissToast(last);
  toasts[kind].delete(id);
}

/** The project's new toast, in place of the one before. Beside news, an earlier warning stays. */
function tell(id: string, kind: keyof typeof toasts, toast: Omit<Notification, "id">) {
  dismiss(id, "news");
  if (kind === "warning") dismiss(id, "warning");
  const own = `archive-${id}-${++shown}`;
  toasts[kind].set(id, own);
  notify({ ...toast, id: own });
}

/** Sign-out: drop everything, and tell nobody what comes of a change that is still on its way. */
export function resetArchive() {
  generation++;
  running = new Map();
  toasts.news.clear();
  toasts.warning.clear();
  for (const l of listeners) l();
}

/** The project moves to the group the server's answer puts it in. */
export async function showAnswer(qc: QueryClient, answer: Project) {
  const { queryKey } = projectOptions(answer.id);
  // A read that began before the answer may still have the project where it was.
  const loaded = { exact: true, predicate: (q: { state: { data: unknown } }) => !!q.state.data };
  await Promise.all([
    qc.cancelQueries({ queryKey, ...loaded }),
    qc.cancelQueries({ queryKey: projectsOptions.queryKey, ...loaded }),
  ]);
  qc.setQueryData(queryKey, (shown) => shown && answer);
  qc.setQueryData(projectsOptions.queryKey, (list) => list && moved(list, answer));
}

function moved(list: Projects, to: Project): Projects {
  const others = (ps: Project[]) => ps.filter((p) => p.id !== to.id);
  const at = (p: Project) => p.archived?.at ?? "";
  // The newest archive first, as the server sends them.
  const newest = (ps: Project[]) => ps.sort((a, b) => at(b).localeCompare(at(a)));
  return to.archived
    ? { ...list, projects: others(list.projects), archived: newest([to, ...others(list.archived)]) }
    : { ...list, projects: [...others(list.projects), to], archived: others(list.archived) };
}

function told(kind: Kind, { name, agents }: Project): string {
  const done = `${kind === "archive" ? "Archived" : "Restored"} ${visibleControls(name)}`;
  const n = agents.length;
  if (n === 0) return done;
  const who = n === 1 ? "Its agent" : `Its ${n} agents`;
  return `${done}. ${who} ${kind === "archive" ? "can't open it now." : "can open it again."}`;
}

/** The server's own words, unless it only says that something broke. */
export function serverSaid(err: unknown): string | undefined {
  const said =
    err instanceof ApiError &&
    (err.code === "project_drive_failed" || (err.status < 500 && err.code !== "validation_error"));
  return said ? visibleControls(err.message) : undefined;
}

async function change(qc: QueryClient, kind: Kind, project: Project, then: Then): Promise<void> {
  const { id } = project;
  if (running.has(id)) return;
  const started = generation;
  set(id, { kind, since: new Date().toISOString() });
  try {
    const answer = await (kind === "archive" ? archiveProject : restoreProject)(id);
    if (generation !== started) return;
    await showAnswer(qc, answer);
    const opposite = kind === "archive" ? "restore" : "archive";
    // Now none of them has access.
    if (kind === "archive") dismiss(id, "warning");
    tell(id, "news", {
      text: told(kind, answer),
      undo: () => change(qc, opposite, answer, then),
    });
  } catch (err) {
    if (generation !== started) return;
    const text = serverSaid(err) ?? `Couldn't ${kind} ${visibleControls(project.name)}. Try again.`;
    // Access that may remain is not something to miss: only closing it or a later archive takes it away.
    if (text.includes(MAY_STILL_HAVE_ACCESS))
      tell(id, "warning", { text, durationMs: Number.POSITIVE_INFINITY });
    else tell(id, "news", { text });
  } finally {
    if (generation === started) {
      set(id, undefined);
      void qc.invalidateQueries({ queryKey: projectsKey });
      then.after?.();
    }
  }
}

/** Archive and restore, from a row, a page or a toast's Undo. One at a time for each project. */
export function useArchive(): {
  pending(id: string): Kind | undefined;
  /** When what is pending was sent, as an ISO time. */
  since(id: string): string | undefined;
  archive(p: Project, o?: Then): void;
  restore(p: Project, o?: Then): void;
} {
  const qc = useQueryClient();
  const now = useSyncExternalStore(subscribe, snapshot);
  const pending = useCallback((id: string) => now.get(id)?.kind, [now]);
  const since = useCallback((id: string) => now.get(id)?.since, [now]);
  return useMemo(
    () => ({
      pending,
      since,
      archive: (p: Project, o: Then = {}) => void change(qc, "archive", p, o),
      restore: (p: Project, o: Then = {}) => void change(qc, "restore", p, o),
    }),
    [qc, pending, since],
  );
}
