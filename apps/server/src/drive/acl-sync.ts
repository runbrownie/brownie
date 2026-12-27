import { type Db, schema } from "@brownie/db";
import { and, asc, eq, inArray, isNull, ne, type SQL, sql } from "drizzle-orm";
import { liveAgent } from "../messaging/neighborhood.ts";
import { managerChain } from "../principals/manager-chain.ts";
import type { AccountCarrier } from "./account-carriers.ts";
import { type AclEntry, type DriveClient, DriveError, isOutsideFolder } from "./client.ts";
import {
  ACCOUNTS,
  ADMIN_ONLY_ROOTS,
  accountFolder,
  agentFolder,
  agyAccountFolder,
  claudeConfigFolder,
  codexHomeFolder,
  isGeneratedFile,
  KITS,
  LIBRARY,
  TEAM,
} from "./layout.ts";
import { subjectOf } from "./tokens.ts";

const { agents, principals } = schema;

/** A shared skill's drive folder and the refs of the agents whose effective config has it (`skill-carriers.ts`). */
export type SkillCarrier = { folder: string; refs: string[] };

type Subject = { id: string; generation: number };
type AgentAclRow = Subject & { live: boolean };
/** An agent whose folder is gone (its workspace deleted, or a deleted session): writing its ACL would bring it back. */
type Gone = { gone: boolean };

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
  acl:
    | (Pick<AclSync, "syncAgent" | "syncReportsOf" | "syncTeam"> &
        Partial<Pick<AclSync, "syncSkills" | "syncAccounts">>)
    | undefined,
  log: { error(o: object, msg: string): void },
  agentId: string,
  o: { reports?: boolean; team?: boolean } = {},
): Promise<void> {
  if (!acl) return;
  try {
    await acl.syncAgent(agentId);
    if (o.reports) await acl.syncReportsOf(agentId);
    if (o.team) await acl.syncTeam();
    await acl.syncSkills?.();
    await acl.syncAccounts?.();
  } catch (err) {
    log.error({ err, agent: agentId }, "Writing the drive's ACLs failed");
  }
}

/**
 * The ACL writer (spec §7.3): it owns every entry on the drive and writes each carrier's whole list (`PUT /v1/acl`
 * replaces it), with no diffing, so any call converges on the org chart as it is now. Calls run one at a time: each
 * reads the database and then writes, so a later call always writes last. What it sets in an agent's folder uses a
 * token for that folder; a refusal there, and some answers about its config folders (`#configAllowed`), are logged and
 * skipped. The rest uses the admin token.
 *
 * Sessions have no folder of their own: a session works in its owner's folder under the owner's subject.
 */
export class AclSync {
  #queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly d: {
      db: Db;
      drive: DriveClient;
      /** Who has each shared skill (spec §7.3), read fresh at every `syncSkills`; without it no skill ACL is written. */
      skillCarriers?: () => Promise<SkillCarrier[]>;
      /**
       * Who is on each ChatGPT account (spec §7.3), read fresh at every `syncAccounts`; without it, or while it answers
       * null (not known yet), no account's list is written.
       */
      accountCarriers?: () => Promise<AccountCarrier[] | null>;
      /** The same for each Google account (Antigravity). */
      googleCarriers?: () => Promise<AccountCarrier[] | null>;
      /**
       * Called after every `syncAccounts` has settled, also a failed one, outside the queue. It must not be awaited work,
       * since a caller of `syncAccounts` may hold a workspace lock.
       */
      onAccountsSynced?: () => void;
      log?: { warn(o: object, msg: string): void };
    },
  ) {}

  /**
   * The agent's folder ACL, its config folders' anchors (history off), and the carrier of every file Brownie generated
   * in them (`generatedAcl`), so a re-parent or an end reaches those files as it does the folder.
   */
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

  /**
   * Every shared skill's folder (`/library/<source id>/<skill>`, `/kits/<kit>/skills/<skill>`): `user:<a>=r` for each
   * live agent whose effective config has it, and an empty list for the rest. After an effective-config, Library or kit
   * change.
   */
  syncSkills(): Promise<void> {
    return this.#serial(() => this.#skills());
  }

  /**
   * Every sign-in account's folder, for each live agent whose effective credential is the account, and no manager (spec
   * §7.3, CPO): `rw` on a ChatGPT account's (`/accounts/chatgpt/<account>`), `r` on a Google account's
   * (`/accounts/antigravity/<account>`). An account folder no credential names gets an empty list. After an
   * effective-config change, an org change, a Google sign-in and at boot.
   */
  syncAccounts(): Promise<void> {
    return this.#serial(() => this.#accounts()).finally(() => this.d.onAccountsSynced?.());
  }

  /**
   * A generated file's carrier (spec §7.3, §7.6): the agent and every live manager up its chain read it, and nobody but
   * the server writes it. Read fresh at each start; an ended agent's lists only its managers.
   */
  async generatedAcl(agentId: string): Promise<AclEntry[]> {
    const [row] = await this.#rows(eq(agents.id, agentId));
    if (!row) return [];
    return (await this.#entries(row)).map((e) => ({ ...e, write: false }));
  }

  /** The boot reconcile: the admin-only roots, `/team`, then every agent's folder. */
  syncAll(): Promise<void> {
    return this.#serial(async () => {
      for (const root of ADMIN_ONLY_ROOTS) await this.d.drive.setAcl(root, []);
      // The live sign-ins keep no history (spec §7.3).
      await this.d.drive.setAnchor(ACCOUNTS, "off");
      await this.#team();
      for (const r of await this.#rows(ne(agents.kind, "session")))
        if (!r.gone) await this.#write(r);
      await this.#skills();
      await this.#accounts();
    });
  }

  #serial(fn: () => Promise<void>): Promise<void> {
    const run = this.#queue.catch(() => {}).then(fn);
    this.#queue = run;
    return run;
  }

  async #agent(agentId: string): Promise<void> {
    const [row] = await this.#rows(eq(agents.id, agentId));
    if (row && row.kind !== "session" && !row.gone) await this.#write(row);
  }

  /** The agent folder's list: the agent `rw` while live, every live manager up its chain `r`. */
  async #entries(row: AgentAclRow): Promise<AclEntry[]> {
    const { db } = this.d;
    const ids = [...new Set(await managerChain(db, row.id))];
    const managers = new Map(
      (ids.length ? await this.#rows(inArray(agents.id, ids)) : []).map((m) => [m.id, m]),
    );
    // A session in the chain (it spawned this agent) is its owner, who is next in the chain.
    const chain = ids.flatMap((id) => {
      const m = managers.get(id);
      return m?.live && m.kind !== "session" ? [m] : [];
    });
    return aclFor(row, chain);
  }

  async #write(row: AgentAclRow & { ref: string } & Partial<Gone>): Promise<void> {
    const { db } = this.d;
    const own = agentFolder(row.ref);
    const drive = this.d.drive.within([own]);
    const entries = await this.#entries(row);
    if (!(await this.#allowed(row.id, own, () => drive.setAcl(own, entries)))) return;
    const sessions = await db
      .select({ ref: principals.ref })
      .from(agents)
      .innerJoin(principals, eq(principals.id, agents.id))
      .where(
        and(eq(agents.reportsTo, row.id), eq(agents.kind, "session"), isNull(agents.deletedAt)),
      )
      .orderBy(asc(principals.ref));
    const generated = entries.map((e) => ({ ...e, write: false }));
    for (const session of [undefined, ...sessions.map((s) => s.ref)])
      for (const folder of [
        claudeConfigFolder(row.ref, session),
        codexHomeFolder(row.ref, session),
      ]) {
        let files: string[] = [];
        await this.#configAllowed(row.id, folder, async () => {
          // Only the folders a start made: `DrivePrepare` creates the harness's own with history off, and
          // `setAnchor` would create the other harness's folder as an empty one. The token decides about a link: one
          // that stays in the agent's folder is set as a folder is.
          const kind = (await drive.stat(folder))?.kind;
          if (kind !== "dir" && kind !== "link") return;
          await drive.setAnchor(folder, "off");
          files = await this.#generatedFiles(row.ref, folder);
        });
        for (const file of files)
          await this.#configAllowed(row.id, file, () => drive.setAcl(file, generated));
      }
  }

  /**
   * Runs `set` for one path in the agent's folder. False when the drive refused it (or answered with one of `skipped`):
   * it's logged, and the next sync retries.
   */
  async #allowed(
    agent: string,
    path: string,
    set: () => Promise<void>,
    skipped: readonly number[] = [],
  ): Promise<boolean> {
    try {
      await set();
      return true;
    } catch (err) {
      if (!(err instanceof DriveError)) throw err;
      if (!isOutsideFolder(err) && !skipped.includes(err.status)) throw err;
      const { code } = err;
      this.d.log?.warn(
        { err, agent, path, code },
        "the lists of an agent's folder weren't written",
      );
      return false;
    }
  }

  /**
   * `#allowed` for a config folder or a generated file in it: the drive's answers about the path itself (400, 404, 409)
   * are skipped too.
   */
  #configAllowed(agent: string, path: string, set: () => Promise<void>): Promise<boolean> {
    return this.#allowed(agent, path, set, [400, 404, 409]);
  }

  /**
   * The files Brownie generated in one config folder of the agent (`isGeneratedFile`): the folder's own files, and
   * everything in a Codex home's `rules/`. A link never counts, and nothing else is walked (transcripts live here).
   */
  async #generatedFiles(ref: string, folder: string): Promise<string[]> {
    const base = agentFolder(ref);
    const out: string[] = [];
    const walk = async (dir: string, deep: boolean): Promise<void> => {
      for (const e of await this.d.drive.list(dir)) {
        if (e.kind === "file" && isGeneratedFile(e.path.slice(base.length + 1))) out.push(e.path);
        else if (e.kind === "dir" && (deep || e.name === "rules")) await walk(e.path, true);
      }
    };
    await walk(folder, false);
    return out;
  }

  // mindmount allows at most 1000 entries per ACL, and nothing here enforces it: above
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

  async #skills(): Promise<void> {
    const { drive, skillCarriers } = this.d;
    if (!skillCarriers) return;
    const live = new Map(
      (await this.#rows(and(liveAgent, ne(agents.kind, "session")) as SQL)).map((r) => [r.ref, r]),
    );
    const byFolder = new Map<string, Set<string>>();
    for (const c of await skillCarriers()) {
      const set = byFolder.get(c.folder) ?? new Set<string>();
      for (const ref of c.refs) set.add(ref);
      byFolder.set(c.folder, set);
    }
    for (const folder of await this.#skillFolders())
      if (!byFolder.has(folder)) byFolder.set(folder, new Set());
    for (const [folder, refs] of byFolder) {
      const subjects = [...refs].flatMap((ref) => {
        const r = live.get(ref);
        return r ? [entry(r, false)] : [];
      });
      await drive.setAcl(
        folder,
        subjects.sort((a, b) => (a.principal < b.principal ? -1 : 1)),
      );
    }
  }

  async #accounts(): Promise<void> {
    const { accountCarriers, googleCarriers } = this.d;
    await this.#accountLists("chatgpt", accountCarriers, accountFolder, true);
    await this.#accountLists("antigravity", googleCarriers, agyAccountFolder, false);
  }

  async #accountLists(
    root: "chatgpt" | "antigravity",
    carriersOf: (() => Promise<AccountCarrier[] | null>) | undefined,
    folderOf: (accountKey: string) => string,
    write: boolean,
  ): Promise<void> {
    const { drive } = this.d;
    const carriers = await carriersOf?.();
    if (!carriers) return;
    const live = new Map(
      (await this.#rows(and(liveAgent, ne(agents.kind, "session")) as SQL)).map((r) => [r.id, r]),
    );
    const byFolder = new Map<string, Set<string>>();
    for (const c of carriers)
      byFolder.set(folderOf(c.accountKey), new Set(c.agents.map((a) => a.id)));
    for (const e of await drive.list(`${ACCOUNTS}/${root}`))
      if (e.kind === "dir" && !byFolder.has(e.path)) byFolder.set(e.path, new Set());
    for (const [folder, ids] of byFolder) {
      const subjects = [...ids].flatMap((id) => {
        const r = live.get(id);
        return r ? [entry(r, write)] : [];
      });
      await drive.setAcl(
        folder,
        subjects.sort((a, b) => (a.principal < b.principal ? -1 : 1)),
      );
    }
  }

  /** Every skill folder on the drive: the Library's and the kits'. */
  async #skillFolders(): Promise<string[]> {
    const { drive } = this.d;
    const out: string[] = [];
    for (const source of await drive.list(LIBRARY))
      if (source.kind === "dir")
        for (const skill of await drive.list(source.path))
          if (skill.kind === "dir") out.push(skill.path);
    for (const kit of await drive.list(KITS))
      if (kit.kind === "dir")
        for (const skill of await drive.list(`${kit.path}/skills`))
          if (skill.kind === "dir") out.push(skill.path);
    return out;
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
        workspaceDeletedAt: agents.workspaceDeletedAt,
        deletedAt: agents.deletedAt,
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
      gone: r.workspaceDeletedAt !== null || r.deletedAt !== null,
    }));
  }
}
