import type { AgentSummary, Projects } from "@brownie/shared";

/** What a form changes about an agent's projects, by id. */
export type ProjectEdit = { added: readonly string[]; removed: readonly string[] };
export const NO_PROJECT_EDIT: ProjectEdit = { added: [], removed: [] };
/** What a save sends. */
export type ProjectChange = { add: string[]; remove: string[] };

/** The ids of the live projects the agent is assigned to, in the list's order. */
export function projectsOf(list: Projects, agentRef: string): string[] {
  return list.projects.filter((p) => p.agents.some((a) => a.ref === agentRef)).map((p) => p.id);
}

/** What the field shows, and what a save sends. An id that is no live project is in neither. */
export function resolveEdit(
  list: Projects,
  saved: readonly string[],
  e: ProjectEdit,
): { value: string[]; change: ProjectChange } {
  const live = list.projects.map((p) => p.id);
  const had = new Set(saved);
  const added = new Set(e.added);
  const removed = new Set(e.removed);
  return {
    value: live.filter((id) => (had.has(id) || added.has(id)) && !removed.has(id)),
    change: {
      add: live.filter((id) => added.has(id) && !had.has(id)),
      remove: live.filter((id) => removed.has(id) && had.has(id)),
    },
  };
}

/** The edit after the field went from `value` to `next`. `saved` is what the agent has now. */
export function editTo(
  e: ProjectEdit,
  value: readonly string[],
  next: readonly string[],
  saved: readonly string[],
): ProjectEdit {
  let { added, removed } = e;
  for (const id of next.filter((n) => !value.includes(n))) {
    removed = removed.filter((r) => r !== id);
    if (!saved.includes(id)) added = [...added, id];
  }
  for (const id of value.filter((v) => !next.includes(v))) {
    added = added.filter((a) => a !== id);
    if (saved.includes(id)) removed = [...removed, id];
  }
  return { added, removed };
}

/** The projects `had` with `change` made. */
export const withChange = (had: readonly string[], { add, remove }: ProjectChange): string[] =>
  [...new Set([...had, ...add])].filter((id) => !remove.includes(id));

/**
 * `resolveEdit` while nothing says what came of `sent`, a save's change. It is still to be sent, whatever `saved` has,
 * because the list may show it before it is undone. `had` is what the agent may have, for `editTo`.
 */
export function withSent(
  list: Projects,
  saved: readonly string[],
  e: ProjectEdit,
  sent: ProjectChange,
): { had: string[]; value: string[]; change: ProjectChange } {
  const had = [...new Set([...saved, ...sent.remove])];
  const { value, change } = resolveEdit(list, had, e);
  const sure = had.filter((id) => !sent.add.includes(id));
  return { had, value, change: { ...change, add: resolveEdit(list, sure, e).change.add } };
}

/** What is left of the edit `now` once `sent`, the edit as it was when the save began, is saved as `change`. */
export function afterSave(now: ProjectEdit, sent: ProjectEdit, change: ProjectChange): ProjectEdit {
  const takenOut = change.add.filter((id) => !now.added.includes(id));
  const putBack = change.remove.filter((id) => !now.removed.includes(id));
  return {
    added: [...now.added.filter((id) => !sent.added.includes(id)), ...putBack],
    removed: [
      ...now.removed.filter((id) => !sent.removed.includes(id) && !takenOut.includes(id)),
      ...takenOut,
    ],
  };
}

/**
 * The persistent agent a session or a spawned agent belongs to, up through `reportsTo`. A persistent agent is its own.
 * Undefined while an agent on the way isn't known.
 */
export function rootAgent(
  agents: ReadonlyMap<string, AgentSummary>,
  agent: AgentSummary,
): AgentSummary | undefined {
  const seen = new Set<string>();
  let at: AgentSummary | undefined = agent;
  while (at && at.kind !== "persistent") {
    if (at.reportsTo.kind !== "agent" || seen.has(at.ref)) return undefined;
    seen.add(at.ref);
    at = agents.get(at.reportsTo.ref);
  }
  return at;
}
