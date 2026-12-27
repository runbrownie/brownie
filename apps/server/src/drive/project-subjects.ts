import { type Db, schema } from "@brownie/db";
import { notInArray, sql } from "drizzle-orm";
import { liveAgent } from "../messaging/neighborhood.ts";
import { ownerDisabled } from "./disabled-owners.ts";

const { agents, projectAgents } = schema;

/**
 * Projects spec §2.1: the drive subjects that get a live project's folder, by id. They are the assigned persistent
 * agents (minus `without`), every Chief of Staff, and what those spawned, at any depth (at most 32 levels, as
 * `managerChain`). An archived root gives nothing to anyone below it, nor does a Chief of Staff whose owner is disabled,
 * even one that is assigned. The walk stops at a persistent agent, which needs
 * its own assignment. It passes through sessions, which can spawn but use their owner's subject, and through ended
 * agents; neither gets an entry. It doesn't read whether the project is archived: that list is empty, and the caller
 * writes it.
 */
export async function projectSubjects(
  db: Pick<Db, "execute">,
  projectId: string,
  o: { without?: string[] } = {},
): Promise<{ id: string; generation: number }[]> {
  const r = await db.execute(sql`
    with recursive down(id, depth) as (
      select ${agents.id}, 0 from ${agents}
        where ${liveAgent} and ${agents.kind} = 'persistent' and not ${ownerDisabled} and (${agents.chiefOfStaff} or ${agents.id} in (
          select ${projectAgents.agentId} from ${projectAgents}
            where ${projectAgents.projectId} = ${projectId}
              and ${notInArray(projectAgents.agentId, o.without ?? [])}))
      union
      select ${agents.id}, down.depth + 1 from down join ${agents} on ${agents.reportsTo} = down.id
        where ${agents.kind} <> 'persistent' and down.depth < 32)
    select ${agents.id} as id, ${agents.driveGeneration} as generation
      from ${agents} where ${agents.id} in (select id from down)
        and ${liveAgent} and ${agents.kind} <> 'session'
      order by ${agents.id}`);
  return (r as unknown as { id: string; generation: number }[]).map((x) => ({
    id: x.id,
    generation: x.generation,
  }));
}
