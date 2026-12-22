import { type Db, schema } from "@brownie/db";
import { and, asc, eq, inArray, isNull, ne, type SQL, sql } from "drizzle-orm";
import { liveAgent } from "../messaging/neighborhood.ts";
import { managerChain } from "../principals/manager-chain.ts";
import type { AclEntry, DriveClient } from "./client.ts";
import {
  ADMIN_ONLY_ROOTS,
  agentFolder,
  claudeConfigFolder,
  codexHomeFolder,
  TEAM,
} from "./layout.ts";
import { subjectOf } from "./tokens.ts";

const { agents, principals } = schema;

type Subject = { id: string; generation: number };
type AgentAclRow = Subject & { live: boolean };

const entry = (s: Subject, write: boolean): AclEntry => ({
  principal: `user:${subjectOf(s.id, s.generation)}`,
  write,
});

/**
 * Runners spec §7.3: an agent's folder is `rw` for the agent while it is live, and `r` for every live manager up its
 * chain (`chain`, nearest first, as `managerChain` reads it). An ended agent keeps no entry of its own, so its old
 * token reads nothing; its managers still read what it left. Each entry names the current subject (`<id>.g<n>`).
 */
export function aclFor(row: AgentAclRow, chain: Subject[]): AclEntry[] {
  const managers = chain.filter((m) => m.id !== row.id).map((m) => entry(m, false));
  return row.live ? [entry(row, true), ...managers] : managers;
}

/**
 * An org change's ACL writes, after its commit: the agent's folder, then (`reports`) every folder below it, then
 * (`team`) `/team`. The change is committed, so a drive failure never fails it: it is logged, and the boot's `syncAll`
 * writes the same lists again.
 */
export async function syncAfterOrgChange(
  acl: Pick<AclSync, "syncAgent" | "syncReportsOf" | "syncTeam"> | undefined,
  log: { error(o: object, msg: string): void },
  agentId: string,
  o: { reports?: boolean; team?: boolean } = {},
): Promise<void> {
  if (!acl) return;
  try {
    await acl.syncAgent(agentId);
    if (o.reports) await acl.syncReportsOf(agentId);
    if (o.team) await acl.syncTeam();
  } catch (err) {
    log.error({ err, agent: agentId }, "Writing the drive's ACLs failed");
  }
}

/**
 * The ACL writer (spec §7.3): it owns every entry on the drive and writes each carrier's whole list with the admin
 * token (`PUT /v1/acl` replaces it), with no diffing, so any call converges on the org chart as it is now. Calls run
 * one at a time: each reads the database and then writes, so a later call always writes last.
 *
 * Sessions have no folder of their own: a session works in its owner's folder under the owner's subject.
 */
export class AclSync {
  #queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly d: { db: Db; drive: DriveClient }) {}

  /** The agent's folder ACL and its config folders' anchors (history off). */
  syncAgent(agentId: string): Promise<void> {
    return this.#serial(() => this.#agent(agentId));
  }

  /** Every agent below this one (its chain names it): after a move, an end or a generation bump of this agent. */
  syncReportsOf(agentId: string): Promise<void> {
    return this.#serial(async () => {
      for (const id of await this.#below(agentId)) await this.#agent(id);
    });
  }

  /** `/team`: every live agent's current subject `rw`, listed explicitly, with history on. */
  syncTeam(): Promise<void> {
    return this.#serial(() => this.#team());
  }

  /** The boot reconcile: the admin-only roots, `/team`, then every agent's folder. */
  syncAll(): Promise<void> {
    return this.#serial(async () => {
      for (const root of ADMIN_ONLY_ROOTS) await this.d.drive.setAcl(root, []);
      await this.#team();
      for (const r of await this.#rows(ne(agents.kind, "session"))) await this.#write(r);
    });
  }

  #serial(fn: () => Promise<void>): Promise<void> {
    const run = this.#queue.catch(() => {}).then(fn);
    this.#queue = run;
    return run;
  }

  async #agent(agentId: string): Promise<void> {
    const [row] = await this.#rows(eq(agents.id, agentId));
    if (row && row.kind !== "session") await this.#write(row);
  }

  async #write(row: AgentAclRow & { ref: string }): Promise<void> {
    const { db, drive } = this.d;
    const ids = [...new Set(await managerChain(db, row.id))];
    const managers = new Map(
      (ids.length ? await this.#rows(inArray(agents.id, ids)) : []).map((m) => [m.id, m]),
    );
    // A session in the chain (it spawned this agent) is its owner, who is next in the chain.
    const chain = ids.flatMap((id) => {
      const m = managers.get(id);
      return m?.live && m.kind !== "session" ? [m] : [];
    });
    await drive.setAcl(agentFolder(row.ref), aclFor(row, chain));
    const sessions = await db
      .select({ ref: principals.ref })
      .from(agents)
      .innerJoin(principals, eq(principals.id, agents.id))
      .where(
        and(eq(agents.reportsTo, row.id), eq(agents.kind, "session"), isNull(agents.deletedAt)),
      )
      .orderBy(asc(principals.ref));
    for (const session of [undefined, ...sessions.map((s) => s.ref)]) {
      await drive.setAnchor(claudeConfigFolder(row.ref, session), "off");
      await drive.setAnchor(codexHomeFolder(row.ref, session), "off");
    }
  }

  // rc.1 allows at most 1000 entries per ACL, and nothing here enforces it: above
  // 1000 live agents the `/team` write fails. After a change the failure is logged; at boot `syncAll` doesn't catch it,
  // so boot fails.
  async #team(): Promise<void> {
    const live = await this.#rows(and(liveAgent, ne(agents.kind, "session")) as SQL);
    await this.d.drive.setAcl(
      TEAM,
      live.map((r) => entry(r, true)),
    );
    await this.d.drive.setAnchor(TEAM, "on");
  }

  /** The agents below `agentId`, at any depth (at most 32 levels, as `managerChain`). */
  async #below(agentId: string): Promise<string[]> {
    const r = await this.d.db.execute(sql`
      with recursive down(id, depth) as (
        select id, 1 from agents where reports_to = ${agentId}
        union
        select a.id, down.depth + 1 from down join agents a on a.reports_to = down.id where down.depth < 32)
      select distinct id from down where id <> ${agentId} order by id`);
    return (r as unknown as { id: string }[]).map((x) => x.id);
  }

  async #rows(where: SQL | undefined) {
    const rows = await this.d.db
      .select({
        id: agents.id,
        ref: principals.ref,
        kind: agents.kind,
        generation: agents.driveGeneration,
        archivedAt: agents.archivedAt,
        terminatedAt: agents.terminatedAt,
      })
      .from(agents)
      .innerJoin(principals, eq(principals.id, agents.id))
      .where(where)
      .orderBy(asc(agents.id));
    return rows.map((r) => ({
      id: r.id,
      ref: r.ref,
      kind: r.kind,
      generation: r.generation,
      live: r.archivedAt === null && r.terminatedAt === null,
    }));
  }
}
