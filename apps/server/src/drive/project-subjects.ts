import { type Db, schema } from "@brownie/db";
import { inArray, notInArray, sql } from "drizzle-orm";
import { liveAgent } from "../messaging/neighborhood.ts";
import { ownerDisabled } from "./disabled-owners.ts";

const { agents, principals, projectAgents, projects } = schema;

type Subject = { id: string; generation: number };

/**
 * Who has a live project themselves (projects spec §2.1), as the end of a query over `projects` and `agents`: its
 * assigned persistent agents (minus `without`) and every Chief of Staff. Not an archived one, and not a Chief of Staff
 * whose owner is disabled, even one that is assigned. What these spawned has the same projects: `subjectsByProject`
 * walks down to it, `projectsOfAgent` up from it.
 */
const havingProjects = (without: string[] = []) => sql`
  from ${projects} join ${agents} on (${agents.chiefOfStaff} or exists (
    select 1 from ${projectAgents}
      where ${projectAgents.projectId} = ${projects.id} and ${projectAgents.agentId} = ${agents.id}
        and ${notInArray(projectAgents.agentId, without)}))
  where ${projects.archivedAt} is null
    and ${liveAgent} and ${agents.kind} = 'persistent' and not ${ownerDisabled}`;

/**
 * Projects spec §2.1: the drive subjects that get each project's folder, by id. They are the agents that have the
 * project (`havingProjects`) and what those spawned, at any depth (at most 32 levels, as `managerChain`). The walk stops
 * at a persistent agent, which needs its own assignment. It passes through sessions, which can spawn but use their
 * owner's subject, and through ended agents; neither gets an entry. Every id asked for is in the answer: an archived
 * project, or one that doesn't exist, has nobody.
 */
export async function subjectsByProject(
  db: Pick<Db, "execute">,
  projectIds: string[],
  o: { without?: string[] } = {},
): Promise<Map<string, Subject[]>> {
  const out = new Map<string, Subject[]>(projectIds.map((id) => [id, []]));
  if (out.size === 0) return out;
  const r = await db.execute(sql`
    with recursive having_it(project, root) as (
      select ${projects.id}, ${agents.id} ${havingProjects(o.without)}
        and ${inArray(projects.id, [...out.keys()])}),
    down(root, id, depth) as (
      select distinct root, root, 0 from having_it
      union
      select down.root, ${agents.id}, down.depth + 1 from down join ${agents} on ${agents.reportsTo} = down.id
        where ${agents.kind} <> 'persistent' and down.depth < 32)
    select having_it.project as project, ${agents.id} as id, ${agents.driveGeneration} as generation
      from having_it join down on down.root = having_it.root join ${agents} on ${agents.id} = down.id
      where ${liveAgent} and ${agents.kind} <> 'session'
      order by ${agents.id}`);
  for (const x of r as unknown as (Subject & { project: string })[])
    out.get(x.project)?.push({ id: x.id, generation: x.generation });
  return out;
}

/** `subjectsByProject` for one project, without the agents in `without` (and what they spawned). */
export async function projectSubjects(
  db: Pick<Db, "execute">,
  projectId: string,
  o: { without?: string[] } = {},
): Promise<Subject[]> {
  return (await subjectsByProject(db, [projectId], o)).get(projectId) ?? [];
}

/**
 * The live projects an agent has, by name: `subjectsByProject` read from the agent's side. A spawned agent and a session
 * have those of the first persistent agent above them, through sessions and ended agents. An ended agent has none.
 */
export async function projectsOfAgent(
  db: Pick<Db, "execute">,
  agentId: string,
): Promise<{ id: string; name: string; folder: string; description: string }[]> {
  const r = await db.execute(sql`
    with recursive up(id, depth) as (
      select ${agents.id}, 0 from ${agents} where ${agents.id} = ${agentId} and ${liveAgent}
      union
      select ${agents.reportsTo}, up.depth + 1 from up join ${agents} on ${agents.id} = up.id
        where ${agents.kind} <> 'persistent' and up.depth < 32)
    select ${projects.id} as id, ${projects.name} as name, ${projects.folder} as folder,
        ${projects.description} as description
      ${havingProjects()} and ${agents.id} in (select id from up)
      order by ${projects.nameKey}`);
  return (r as unknown as { id: string; name: string; folder: string; description: string }[]).map(
    ({ id, name, folder, description }) => ({ id, name, folder, description }),
  );
}

/**
 * The live sessions and spawned agents that each of these agents brings along to its projects, by its id: the walk of
 * `subjectsByProject`, with the sessions counted. An agent with none has no entry.
 */
export async function broughtAlong(
  db: Pick<Db, "execute">,
  agentIds: string[],
): Promise<Map<string, { sessions: number; spawned: number }>> {
  if (agentIds.length === 0) return new Map();
  const r = await db.execute(sql`
    with recursive down(root, id, depth) as (
      select ${agents.id}, ${agents.id}, 0 from ${agents} where ${inArray(agents.id, agentIds)}
      union
      select down.root, ${agents.id}, down.depth + 1 from down join ${agents} on ${agents.reportsTo} = down.id
        where ${agents.kind} <> 'persistent' and down.depth < 32)
    select down.root as root,
        (count(*) filter (where ${agents.kind} = 'session'))::int as sessions,
        (count(*) filter (where ${agents.kind} = 'ephemeral'))::int as spawned
      from down join ${agents} on ${agents.id} = down.id
      where down.depth > 0 and ${liveAgent}
      group by down.root`);
  return new Map(
    (r as unknown as { root: string; sessions: number; spawned: number }[]).map(
      ({ root, sessions, spawned }) => [root, { sessions, spawned }],
    ),
  );
}

/**
 * These agents and the live sessions and spawned agents they bring along (the walk of `subjectsByProject`, with the
 * sessions), each once. `ref` is the given agent's; `own` marks that agent itself.
 */
export async function withThoseAlong(
  db: Pick<Db, "execute">,
  agentIds: string[],
): Promise<{ id: string; ref: string; own: boolean }[]> {
  if (agentIds.length === 0) return [];
  const r = await db.execute(sql`
    with recursive down(root, id, depth) as (
      select ${agents.id}, ${agents.id}, 0 from ${agents} where ${inArray(agents.id, agentIds)}
      union
      select down.root, ${agents.id}, down.depth + 1 from down join ${agents} on ${agents.reportsTo} = down.id
        where ${agents.kind} <> 'persistent' and down.depth < 32)
    select down.id as id, ${principals.ref} as ref, down.depth = 0 as own
      from down join ${agents} on ${agents.id} = down.id join ${principals} on ${principals.id} = down.root
      where ${liveAgent}
      order by down.depth, down.id`);
  return r as unknown as { id: string; ref: string; own: boolean }[];
}
