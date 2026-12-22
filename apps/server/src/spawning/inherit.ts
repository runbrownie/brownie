import type { AgentYaml } from "@brownie/shared";

export type ProjectRef = { id: string; name: string; hostPath: string };
/** What a spawner passes on: the projects it holds. Its credential isn't here: a child follows it live. */
export type SpawnerState = { grants: ProjectRef[] };
/**
 * The child as agent.yaml gives it: the profile copy at a spawn, the child's own effective config at its start. Its
 * `secrets:` aren't here: a spawn grants the profile's own secrets, whatever the spawner holds (spec §9).
 */
export type ChildConfig = Pick<AgentYaml, "projects" | "credential">;
export type Inherited = { grants: ProjectRef[]; dropped: { projects: string[] } };

/**
 * What a child takes from its spawner: its projects, all of them, whatever the child's own config lists. Permissions
 * aren't inherited: a child has exactly its profile's (spec §9.3). Nor is anything refused here: a child runs on its
 * spawner's runner whatever its profile names (runners spec §5.3), so no runner can widen what it reaches. The one
 * owner of the rule.
 */
export function inheritFrom(spawner: SpawnerState, child: ChildConfig): Inherited {
  const held = new Set(spawner.grants.map((g) => g.name));
  return {
    grants: spawner.grants,
    dropped: {
      projects: [...new Set(child.projects.filter((n) => !held.has(n)))].sort(),
    },
  };
}

export function droppedNote(d: { projects: string[] }): string | undefined {
  return d.projects.length
    ? `Not passed on, because you don't hold them: projects ${d.projects.join(", ")}.`
    : undefined;
}
