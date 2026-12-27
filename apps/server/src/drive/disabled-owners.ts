import { type Db, schema } from "@brownie/db";
import { sql } from "drizzle-orm";

const { agents, users } = schema;

/** This agent is a Chief of Staff whose owner (the person it reports to) is disabled. */
export const ownerDisabled = sql`(${agents.chiefOfStaff} and exists (
  select 1 from ${users} where ${users.id} = ${agents.reportsTo} and ${users.disabledAt} is not null))`;

/**
 * Projects spec §2.1: every Chief of Staff whose owner is disabled, and what it spawned, at any depth. They are on no
 * list on the drive. The walk is `projectSubjects`': at most 32 levels, through sessions and ended agents, and it stops
 * at a persistent agent, which keeps its access.
 */
export async function agentsOfDisabledOwners(db: Pick<Db, "execute">): Promise<Set<string>> {
  const r = await db.execute(sql`
    with recursive down(id, depth) as (
      select ${agents.id}, 0 from ${agents} where ${ownerDisabled}
      union
      select ${agents.id}, down.depth + 1 from down join ${agents} on ${agents.reportsTo} = down.id
        where ${agents.kind} <> 'persistent' and down.depth < 32)
    select distinct id from down`);
  return new Set((r as unknown as { id: string }[]).map((x) => x.id));
}
