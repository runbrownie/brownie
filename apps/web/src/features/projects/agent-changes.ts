import { ApiError, type Project, type ProjectAgent } from "@brownie/shared";
import type { Query, QueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { notify } from "@/components/ui/toaster";
import { visibleControls } from "@/components/untrusted-text";
import {
  addProjectAgent,
  projectOptions,
  projectsKey,
  projectsOptions,
  readProject,
  removeProjectAgent,
} from "@/features/projects/api";
import { whyRefused } from "@/features/projects/why-refused";

type Kind = "add" | "remove";
type Named = { ref: string; handle: string; name: string };
/** `text` is the whole sentence; `reason` the part of it that says why, when the server gave one. */
type Failure = { text: string; reason?: string };

/** What is happening to one project's agents, by ref. */
type AgentChanges = {
  /** Sent, and not answered yet. `since` is an ISO time. `had`: the project had the agent when it was sent. */
  running: ReadonlyMap<string, { kind: Kind; handle: string; since: string; had: boolean }>;
  /** The last change that failed, in words. */
  failed: ReadonlyMap<string, Failure & { kind: Kind; handle: string }>;
  /** What came of the newest add, for a live region. */
  said: string;
};

const NONE: AgentChanges = { running: new Map(), failed: new Map(), said: "" };
// Outside React: a change goes on after the panel closed or the page was left, and is there again on return.
const changes = new Map<string, AgentChanges>();
const listeners = new Set<() => void>();
/** The projects whose Agents section is on screen. */
const onScreen = new Set<string>();
let generation = 0;

const stateOf = (id: string) => changes.get(id) ?? NONE;
function set(id: string, patch: Partial<AgentChanges>) {
  changes.set(id, { ...stateOf(id), ...patch });
  for (const l of listeners) l();
}
function without<T>(map: ReadonlyMap<string, T>, refs: Iterable<string>) {
  const next = new Map(map);
  for (const ref of refs) next.delete(ref);
  return next;
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};
export const useAgentChanges = (id: string): AgentChanges =>
  useSyncExternalStore(
    subscribe,
    useCallback(() => stateOf(id), [id]),
  );

/**
 * The project's agents, for its rows and every count. A read can have an agent whose add isn't answered yet, and may
 * still fail: that one is left out.
 */
export function useAnsweredAgents({ id, agents }: Project): ProjectAgent[] {
  const { running } = useAgentChanges(id);
  return useMemo(
    () =>
      agents.filter((a) => {
        const change = running.get(a.ref);
        return change?.kind !== "add" || change.had;
      }),
    [agents, running],
  );
}

/** While `shown`, what comes of a change is told in the section; otherwise a failure is a toast. */
export function useChangesOnScreen(id: string, shown: boolean) {
  useEffect(() => {
    if (!shown) return;
    onScreen.add(id);
    return () => {
      onScreen.delete(id);
      // What was said once isn't there to be read again when the section comes back.
      clearSaid(id);
    };
  }, [id, shown]);
}

/** Forgets what failed once the page is left. What is still on its way stays. */
export function useForgetFailures(id: string) {
  useEffect(() => () => set(id, { failed: NONE.failed, said: "" }), [id]);
}

export const forgetFailures = (id: string, refs: Iterable<string>) =>
  set(id, { failed: without(stateOf(id).failed, refs) });
export const clearSaid = (id: string) => set(id, { said: "" });

/** Sign-out: drop everything, and tell nobody what comes of a change that is still on its way. */
export function resetAgentChanges() {
  generation++;
  changes.clear();
  for (const l of listeners) l();
}

/** The codes whose message already says what failed. */
const WHOLE = new Set(["project_drive_failed", "project_blocked"]);

function failure(kind: Kind, handle: string, err?: unknown): Failure {
  const what = `Couldn't ${kind} @${handle}.`;
  const again = { text: `${what} Try again.` };
  if (!(err instanceof ApiError)) return again;
  const message = visibleControls(err.message);
  if (WHOLE.has(err.code)) {
    if (message === again.text) return again;
    const reason = message.startsWith(`${what} `) ? message.slice(what.length + 1) : message;
    return { text: message, reason };
  }
  return err.status < 500 && err.code !== "validation_error"
    ? { text: `${what} ${message}`, reason: message }
    : again;
}

/** The project with this one change. Changes overlap, so the rest of an answer may be older than what is shown. */
function changed(shown: Project, answer: Project, kind: Kind, ref: string): Project {
  const others = shown.agents.filter((a) => a.ref !== ref);
  if (kind === "remove") return { ...shown, agents: others };
  const added = answer.agents.find((a) => a.ref === ref);
  if (!added) return shown;
  const at = (r: string) => {
    const i = answer.agents.findIndex((a) => a.ref === r);
    return i < 0 ? answer.agents.length : i;
  };
  return { ...shown, agents: [...others, added].sort((a, b) => at(a.ref) - at(b.ref)) };
}

/** Adds the agent. When the server's answer is lost, a project that has the agent now is the answer. */
async function add(id: string, ref: string): Promise<Project> {
  try {
    return await addProjectAgent(id, ref);
  } catch (err) {
    if (err instanceof ApiError) throw err;
    const now = await readProject(id).catch(() => undefined);
    if (now?.agents.some((a) => a.ref === ref)) return now;
    throw err;
  }
}

/** The server refused an add: what was read meanwhile may have the agent, so it goes until the next read. */
async function takeOut(qc: QueryClient, id: string, ref: string) {
  const { queryKey } = projectOptions(id);
  // A first read has nothing to take it out of, and a page may be waiting for it.
  const loaded = { exact: true, predicate: (q: Query) => q.state.data !== undefined };
  await Promise.all([
    qc.cancelQueries({ queryKey, ...loaded }),
    qc.cancelQueries({ queryKey: projectsKey, ...loaded }),
  ]);
  const less = (p: Project) => ({ ...p, agents: p.agents.filter((a) => a.ref !== ref) });
  qc.setQueryData(queryKey, (shown) => shown && less(shown));
  qc.setQueryData(
    projectsOptions.queryKey,
    (list) => list && { ...list, projects: list.projects.map((p) => (p.id === id ? less(p) : p)) },
  );
}

/**
 * Adds an agent to a project, or removes it. Nothing shows as done before the server has answered. An agent whose change
 * is on its way is left alone. `undo`: asked for from a toast, so a failure is one too.
 */
export async function changeAgent(
  qc: QueryClient,
  id: string,
  kind: Kind,
  agent: Named,
  { undo = false } = {},
): Promise<void> {
  const { ref, handle } = agent;
  const { queryKey } = projectOptions(id);
  const now = stateOf(id).running.get(ref);
  if (now) {
    // An add that is on its way already does what Undo asks, and tells what comes of it.
    if (undo && now.kind !== kind) {
      notify({ text: failure(kind, handle).text, durationMs: Number.POSITIVE_INFINITY });
    }
    return;
  }
  const started = generation;
  const hasRow = () => qc.getQueryData(queryKey)?.agents.some((a) => a.ref === ref) ?? false;
  const had = hasRow();
  set(id, {
    running: new Map(stateOf(id).running).set(ref, {
      kind,
      handle,
      since: new Date().toISOString(),
      had,
    }),
    failed: without(stateOf(id).failed, [ref]),
    ...(kind === "add" ? { said: "" } : {}),
  });
  try {
    const answer = await (kind === "add" ? add : removeProjectAgent)(id, ref);
    if (generation !== started) return;
    // A read that began before the answer may still have the old agents.
    await qc.cancelQueries({ queryKey });
    qc.setQueryData(queryKey, (shown) => shown && changed(shown, answer, kind, ref));
    if (kind === "add") {
      if (onScreen.has(id)) set(id, { said: `Added ${agent.name}` });
    } else {
      notify({
        text: `Removed @${handle} from ${visibleControls(answer.name)}`,
        undo: () => changeAgent(qc, id, "add", agent, { undo: true }),
      });
    }
  } catch (refused) {
    if (generation !== started) return;
    const err = await whyRefused(qc, id, refused);
    if (generation !== started) return;
    // Without the server's answer the agent may have access, so a read that has it stays.
    if (kind === "add" && !had && err instanceof ApiError) {
      await takeOut(qc, id, ref);
      if (generation !== started) return;
    }
    const why = failure(kind, handle, err);
    const { text } = why;
    if (undo || !onScreen.has(id) || (kind === "remove" && !hasRow())) {
      notify({ text, durationMs: Number.POSITIVE_INFINITY });
    } else {
      set(id, {
        failed: new Map(stateOf(id).failed).set(ref, { kind, handle, ...why }),
        ...(kind === "add" ? { said: text } : {}),
      });
    }
  } finally {
    if (generation === started) {
      set(id, { running: without(stateOf(id).running, [ref]) });
      void qc.invalidateQueries({ queryKey: projectsKey });
    }
  }
}
