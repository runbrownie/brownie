import { randomUUID } from "node:crypto";
import { type Db, schema } from "@brownie/db";
import { and, asc, eq, inArray, isNotNull, isNull, ne, type SQL, sql } from "drizzle-orm";
import { liveAgent } from "../messaging/neighborhood.ts";
import { managerChain } from "../principals/manager-chain.ts";
import type { AccountCarrier } from "./account-carriers.ts";
import {
  type AclEntry,
  type DriveClient,
  type DriveEntry,
  DriveError,
  noAnswer,
} from "./client.ts";
import {
  ACCOUNTS,
  ADMIN_ONLY_ROOTS,
  accountFolder,
  agentFolder,
  claudeConfigFolder,
  codexHomeFolder,
  EVERYONE,
  isGeneratedFile,
  KITS,
  LIBRARY,
  projectFolder,
  SHARED,
} from "./layout.ts";
import { projectSubjects } from "./project-subjects.ts";
import { subjectOf } from "./tokens.ts";

const { agents, principals, projects, teamSettings } = schema;

/** A shared skill's drive folder and the refs of the agents whose effective config has it (`skill-carriers.ts`). */
export type SkillCarrier = { folder: string; refs: string[] };

type Subject = { id: string; generation: number };
type AgentAclRow = Subject & { live: boolean };
/** An agent whose folder is gone (its workspace deleted, or a deleted session): writing its ACL would bring it back. */
type Gone = { gone: boolean };

/** What a caller asks to be written. `reports`: every agent below this one. `shared`: Everyone and every project. */
export type SyncJob =
  | { kind: "agent"; agentId: string }
  | { kind: "reports"; agentId: string }
  | { kind: "shared" }
  | { kind: "project"; projectId: string }
  | { kind: "skills" }
  | { kind: "accounts" };

/**
 * The jobs that write; the others are made of these. `asides`: what was set aside in `/shared` (`#asides`). A project's goes by its folder, which never changes and is what
 * a late write lands on, whichever project has the folder by then.
 */
type WriteJob =
  | Exclude<SyncJob, { kind: "reports" | "shared" | "project" }>
  | { kind: "everyone" }
  | { kind: "folder"; folder: string }
  | { kind: "asides" };
type Job = SyncJob | WriteJob;

const keyOf = (j: Job): string => {
  if ("agentId" in j) return `${j.kind}:${j.agentId}`;
  if ("projectId" in j) return `${j.kind}:${j.projectId}`;
  return "folder" in j ? `${j.kind}:${j.folder}` : j.kind;
};

/** How a job went. `silent`: the drive didn't answer, so nothing else should be tried now. `wrote`: something worked. */
type Outcome = { error?: unknown; silent: boolean; wrote: boolean };

/** Where the drive has the folder with this id; no `entry` when it is gone. */
type Found = { id: string; entry?: DriveEntry };

/** A folder in `/shared` and the list it must have. */
type SharedFolder = {
  job: WriteJob;
  /** The project's id, or `everyone`, for the log. */
  project: string;
  /** Directly in `/shared`: the only path its list is ever written at. */
  place: string;
  /** Its id on the drive; null before its first write. */
  id: string | null;
  entries: AclEntry[];
  store(id: string): Promise<unknown>;
};

const FIRST_RETRY_MS = 1000;
const LONGEST_RETRY_MS = 60_000;
/** How long after a write that worked a list is written again, when an earlier write of it got no answer. */
const SETTLE_MS = 60_000;
/**
 * The longest a job waits for who carries what, as long as for one drive call: that is read through clients that have no
 * time limit of their own.
 */
const CARRIERS_MS = 10_000;
/** How often one job tries to have a shared folder at its place with its list, before it fails. */
const TRIES = 3;

/** What `exclusive` gives its callback. The calls run one at a time, in the order they were made. */
export interface ProjectLists {
  /** Makes the folder of a new project, with an empty list and history on. A `taken` DriveError when it's there. */
  create(folder: string): Promise<{ folderId: string }>;
  /** Removes a folder that `create` made in this callback. */
  discard(folder: string): Promise<void>;
  /**
   * Writes a project's list from the database, without the agents in `without` (and what they spawned), or `empty`. It
   * reads what is committed: never call it inside an open transaction.
   */
  write(projectId: string, o?: { without?: string[]; empty?: boolean }): Promise<void>;
}

/**
 * What a job has left to finish. `ids`: folders that aren't its own and that a list of it reached, or that left its
 * place before their list was emptied. `unsure`: those of them that weren't looked at yet, so it isn't known whether a
 * link led there (`#reached`). `asides`: by the path it was taken to, what was set aside. Those are looked at until the
 * job settles, because the move may land late.
 */
type Astray = { ids: Set<string>; unsure: Set<string>; asides: Map<string, Aside> };

type Aside = {
  /** For which project, for the log. */
  project: string;
  /** Where it goes back to if it holds something; without it, it stays. */
  back?: string;
  /** Set for what was taken from outside `/shared`: the folder it must be, and where it was (`#returnWrong`). */
  outside?: { id: string; from: string };
};

/**
 * A shared folder couldn't be put at its place: the drive refused a move (`cause`), or something else was there. Never a
 * refused list or lookup, and never a drive that didn't answer. For Everyone's folder, boot goes on after this one only.
 */
class NotAtPlaceError extends Error {
  override name = "NotAtPlaceError";
}

type Log = { warn(o: object, msg: string): void; error(o: object, msg: string): void };

const directlyInShared = (path: string): boolean =>
  path.startsWith(`${SHARED}/`) && path.lastIndexOf("/") === SHARED.length;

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
 * (`team`) the shared folders, the skills and the accounts. Each is a job of its own, so one that fails skips no other.
 * The change is committed, so a drive failure never fails it: it is logged and retried.
 */
export async function syncAfterOrgChange(
  acl: Pick<AclSync, "attempt"> | undefined,
  agentId: string,
  o: { reports?: boolean; team?: boolean } = {},
): Promise<void> {
  await acl?.attempt([
    { kind: "agent", agentId },
    ...(o.reports ? [{ kind: "reports", agentId } as const] : []),
    ...(o.team ? [{ kind: "shared" } as const] : []),
    { kind: "skills" },
    { kind: "accounts" },
  ]);
}

/**
 * The ACL writer (spec §7.3): it owns every entry on the drive and writes each carrier's whole list with the admin
 * token (`PUT /v1/acl` replaces it), with no diffing, so any call converges on the org chart as it is now. Calls run
 * one at a time: each reads the database and then writes, so a later call always writes last. So nothing may wait for a
 * call while it holds a row lock or an open transaction, and nothing in the queue may call a method that queues.
 *
 * Projects spec §2.3: what fails is tried again until it works (`#failed`). A write that got no answer may still land
 * over a newer one, so its list is written once more a minute after the next write that works (`#unsettled`). A restart
 * forgets those, so at boot that goes for every list.
 *
 * Sessions have no folder of their own: a session works in its owner's folder under the owner's subject.
 */
export class AclSync {
  /** Never rejects: a job's failure is its caller's. */
  #queue: Promise<void> = Promise.resolve();
  /** The jobs to try again, the longest untried first. One timer serves them all. */
  readonly #failed = new Map<string, Job>();
  #retry: NodeJS.Timeout | undefined;
  #retryMs = FIRST_RETRY_MS;
  #retrying = false;
  /**
   * The lists that a write without an answer may still land on. No `timer`: waiting for a write that works. `last`: the
   * minute after it is over, so the next one that works settles it.
   */
  readonly #unsettled = new Map<string, { timer?: NodeJS.Timeout; last?: boolean }>();
  #waiters: (() => void)[] = [];
  /** The jobs whose minute is over and whose second write is in the queue. */
  readonly #due = new Set<WriteJob>();
  /** By job. */
  readonly #astray = new Map<string, Astray>();
  /** The folders of no project that were kept, by path and id, so each is logged once. */
  readonly #kept = new Set<string>();
  #stopped = false;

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
      log?: Log;
    },
  ) {}

  /**
   * Runs each job in the queue on its own, after the jobs before it. Never rejects: a failure is logged and tried again
   * until it works. Once the drive doesn't answer, the jobs left go straight to the retry. No jobs: it waits for the
   * queue so far.
   */
  async attempt(jobs: SyncJob[]): Promise<void> {
    let silent = false;
    await Promise.allSettled([
      this.#queue,
      ...jobs.map((job) =>
        this.#serial(async () => {
          if (silent) this.#keep(job);
          else silent = (await this.#run(job)).silent;
        }),
      ),
    ]);
  }

  /**
   * One queue job that changes the drive and the database together: no other list is written while `fn` runs. If `fn`
   * throws, every project it wrote or tried to write is written again from the database, and retried if that fails. So
   * `fn` undoes its own rows before it throws. `fn` may not call this class: it would wait for itself.
   */
  exclusive<T>(fn: (lists: ProjectLists) => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.#serial(async () => {
        const turn = this.#turn();
        let answer: () => void;
        let threw = false;
        try {
          const value = await fn(turn.lists);
          answer = () => resolve(value);
        } catch (err) {
          threw = true;
          answer = () => reject(err);
        }
        const { folders, silent } = await turn.end(threw);
        // The repair would make the caller wait for a drive that doesn't answer once more.
        if (silent) answer();
        await this.#each(folders.map((folder) => ({ job: { kind: "folder", folder } })));
        answer();
      }).catch(reject);
    });
  }

  /**
   * Waits until no earlier write can still land on the project's folder. Never call it inside `exclusive`. It rejects
   * when the app stops first.
   */
  async whenSettled(projectId: string): Promise<void> {
    await this.#queue;
    for (;;) {
      const [row] = await this.d.db
        .select({ folder: projects.folder })
        .from(projects)
        .where(eq(projects.id, projectId));
      if (!row || !this.#unsettled.has(keyOf({ kind: "folder", folder: row.folder }))) return;
      if (this.#stopped)
        throw new Error("Brownie stopped before the project's folder was settled.");
      await new Promise<void>((resolve) => this.#waiters.push(resolve));
    }
  }

  /** The app's close: nothing is tried again. The next boot writes every list. */
  stop(): void {
    this.#stopped = true;
    clearTimeout(this.#retry);
    this.#retry = undefined;
    for (const u of this.#unsettled.values()) clearTimeout(u.timer);
    this.#wake();
  }

  /**
   * The agent's folder ACL, its config folders' anchors (history off), and the carrier of every file Brownie generated
   * in them (`generatedAcl`), so a re-parent or an end reaches those files as it does the folder.
   */
  syncAgent(agentId: string): Promise<void> {
    return this.#now({ kind: "agent", agentId });
  }

  /** Every agent below this one (its chain names it): after a move, an end or a generation bump of this agent. */
  syncReportsOf(agentId: string): Promise<void> {
    return this.#now({ kind: "reports", agentId });
  }

  /** The `shared` job: rejects when Everyone's list fails. A project that fails is retried on its own. */
  syncTeam(): Promise<void> {
    return this.#now({ kind: "shared" });
  }

  /**
   * Every shared skill's folder (`/library/<source id>/<skill>`, `/kits/<kit>/skills/<skill>`): `user:<a>=r` for each
   * live agent whose effective config has it, and an empty list for the rest. After an effective-config, Library or kit
   * change.
   */
  syncSkills(): Promise<void> {
    return this.#now({ kind: "skills" });
  }

  /**
   * Every ChatGPT account's folder (`/accounts/chatgpt/<account>`): `user:<a>=rw` for each live agent whose effective
   * credential is the account, and no manager (spec §7.3, CPO). An account folder no credential names gets an empty
   * list. After an effective-config change, an org change and at boot.
   */
  syncAccounts(): Promise<void> {
    return this.#now({ kind: "accounts" });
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

  /**
   * The boot reconcile: the admin-only roots, Everyone, every project, what was set aside, then every agent's folder. It rejects at the
   * first failure, except these, which are retried: a project's, one of what was set aside, and Everyone's folder that
   * can't be put at its place (`NotAtPlaceError`). A write from before the restart may still land, so each list is
   * written again a minute later, which nobody waits for. The roots' lists are never anything but empty.
   */
  syncAll(): Promise<void> {
    return this.#serial(async () => {
      for (const root of ADMIN_ONLY_ROOTS) await this.d.drive.setAcl(root, []);
      // The live sign-ins keep no history (spec §7.3).
      await this.d.drive.setAnchor(ACCOUNTS, "off");
      const first = <T>(job: WriteJob, write: () => Promise<T>) => {
        this.#unsettle(job);
        return this.#settling(job, write);
      };
      const folders = await this.d.db
        .select({ folder: projects.folder, deleting: isNotNull(projects.deleteStartedAt) })
        .from(projects);
      this.#unsettle({ kind: "everyone" });
      for (const { folder } of folders) this.#unsettle({ kind: "folder", folder });
      const shared = await this.#run({ kind: "shared" });
      if (shared.error !== undefined && !(shared.error instanceof NotAtPlaceError))
        throw shared.error;
      // `shared` leaves these out. They get no list, but their delete waits until they are settled.
      for (const { folder, deleting } of folders)
        if (deleting) await this.#one({ kind: "folder", folder });
      this.#unsettle({ kind: "asides" });
      await this.#one({ kind: "asides" });
      for (const r of await this.#rows(ne(agents.kind, "session")))
        if (!r.gone) await first({ kind: "agent", agentId: r.id }, () => this.#writeAgent(r));
      await first({ kind: "skills" }, () => this.#skills());
      await first({ kind: "accounts" }, () => this.#accounts());
    });
  }

  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn);
    this.#queue = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  /** One job for a caller that wants its failure; it is retried all the same. */
  #now(job: SyncJob): Promise<void> {
    return this.#serial(async () => {
      const { error } = await this.#run(job);
      if (error !== undefined) throw error;
    });
  }

  // From here on, everything runs inside the queue, and nothing may wait for a method that queues.

  async #run(job: Job): Promise<Outcome> {
    switch (job.kind) {
      case "reports":
      case "shared":
      case "project": {
        let parts: { job: WriteJob; found?: Found }[];
        try {
          parts = await this.#parts(job);
        } catch (err) {
          return this.#fail(job, err);
        }
        this.#clear(job);
        const all = await this.#each(parts);
        // `shared` fails with Everyone, its first part, and never with a project.
        return job.kind === "shared" ? { ...all, error: all.errors[0] } : all;
      }
      default:
        return this.#one(job);
    }
  }

  async #parts(
    job: Extract<SyncJob, { kind: "reports" | "shared" | "project" }>,
  ): Promise<{ job: WriteJob; found?: Found }[]> {
    const { db, drive } = this.d;
    if (job.kind === "reports")
      return (await this.#below(job.agentId)).map((agentId) => ({
        job: { kind: "agent", agentId },
      }));
    const rows = await db
      .select({ folder: projects.folder, id: projects.folderId })
      .from(projects)
      .where(
        job.kind === "project" ? eq(projects.id, job.projectId) : isNull(projects.deleteStartedAt),
      )
      .orderBy(asc(projects.folder));
    const folders = rows.map((r) => ({
      job: { kind: "folder", folder: r.folder } as const,
      id: r.id,
    }));
    if (job.kind === "project") return folders.map((f) => ({ job: f.job }));
    const all = [{ job: { kind: "everyone" } as const, id: await this.#everyoneId() }, ...folders];
    // One call for every folder.
    const at = await drive.find(all.flatMap((f) => f.id ?? []));
    return all.map((f) => ({
      job: f.job,
      ...(f.id === null ? {} : { found: { id: f.id, entry: at.get(f.id) } }),
    }));
  }

  /**
   * One job after the other. A failure skips only its own job; once the drive doesn't answer, the rest goes to the
   * retry untried. `errors` has each job's failure at its index; `error` is the first.
   */
  async #each(
    parts: { job: WriteJob; found?: Found }[],
  ): Promise<Outcome & { errors: Record<number, unknown> }> {
    const errors: Record<number, unknown> = {};
    let error: unknown;
    let wrote = false;
    for (const [i, part] of parts.entries()) {
      const one = await this.#one(part.job, part.found);
      wrote ||= one.wrote;
      if (one.error !== undefined) {
        errors[i] = one.error;
        error ??= one.error;
      }
      if (one.silent) {
        for (const rest of parts.slice(i + 1)) this.#keep(rest.job);
        return { error, errors, wrote, silent: true };
      }
    }
    return { error, errors, wrote, silent: false };
  }

  async #one(job: WriteJob, found?: Found): Promise<Outcome> {
    try {
      await this.#settling(job, () => this.#write(job, found));
      this.#clear(job);
      return { silent: false, wrote: true };
    } catch (err) {
      return this.#fail(job, err);
    }
  }

  #write(job: WriteJob, found?: Found): Promise<void> {
    switch (job.kind) {
      case "agent":
        return this.#agent(job.agentId);
      case "everyone":
        return this.#everyone(found);
      case "folder":
        return this.#project(job.folder, {}, found);
      case "asides":
        return this.#asides();
      case "skills":
        return this.#skills();
      case "accounts":
        return this.#accounts();
    }
  }

  #fail(job: Job, err: unknown): Outcome {
    this.#log.error({ err, job }, "Writing the drive's lists failed");
    this.#keep(job);
    return { error: err, silent: noAnswer(err), wrote: false };
  }

  get #log(): Log {
    return this.d.log ?? console;
  }

  /** Puts the job at the end of the ones to try again, so one that never works can't keep the others from their turn. */
  #keep(job: Job): void {
    const key = keyOf(job);
    this.#failed.delete(key);
    this.#failed.set(key, job);
    this.#planRetry();
  }

  #clear(job: Job): void {
    if (!this.#failed.delete(keyOf(job)) || this.#failed.size > 0) return;
    clearTimeout(this.#retry);
    this.#retry = undefined;
    this.#retryMs = FIRST_RETRY_MS;
  }

  #planRetry(): void {
    if (this.#stopped || this.#retrying || this.#retry || this.#failed.size === 0) return;
    this.#retry = setTimeout(() => {
      this.#retry = undefined;
      this.#background(() => this.#retryPass());
    }, this.#retryMs);
    this.#retry.unref();
  }

  /** Every failed job once, up to the first that the drive doesn't answer. */
  async #retryPass(): Promise<void> {
    this.#retrying = true;
    try {
      let wrote = false;
      for (const [key, job] of [...this.#failed]) {
        if (this.#stopped) return;
        // A job earlier in this pass did it.
        if (!this.#failed.has(key)) continue;
        const r = await this.#run(job);
        wrote ||= r.wrote;
        if (r.silent) break;
      }
      this.#retryMs =
        wrote || this.#failed.size === 0
          ? FIRST_RETRY_MS
          : Math.min(this.#retryMs * 2, LONGEST_RETRY_MS);
    } finally {
      this.#retrying = false;
      this.#planRetry();
    }
  }

  /** A timer's job: nobody waits for it, so nothing it throws may be left unhandled. */
  #background(fn: () => Promise<unknown>): void {
    this.#serial(fn).catch((err) => this.#log.error({ err }, "Writing the drive's lists failed"));
  }

  /** Runs a write of the job's lists, and follows whether an earlier one may still land (`#unsettled`). */
  async #settling<T>(job: WriteJob, write: () => Promise<T>): Promise<T> {
    const key = keyOf(job);
    let out: T;
    try {
      out = await write();
    } catch (err) {
      if (noAnswer(err)) this.#unsettle(job);
      throw err;
    }
    const u = this.#unsettled.get(key);
    if (!u || u.timer || this.#stopped) return out;
    if (u.last) {
      this.#unsettled.delete(key);
      this.#astray.delete(key);
      this.#wake();
      // A late write may have reached a folder that has left that path since. If a project has it, this puts it right.
      this.#keep({ kind: "shared" });
      return out;
    }
    u.timer = setTimeout(() => {
      u.timer = undefined;
      u.last = true;
      this.#due.add(job);
      this.#background(() => this.#second(job));
    }, SETTLE_MS);
    u.timer.unref();
    return out;
  }

  /** An earlier write of the job's lists may still land: the minute starts with the next one that works. */
  #unsettle(job: WriteJob): void {
    const key = keyOf(job);
    clearTimeout(this.#unsettled.get(key)?.timer);
    this.#unsettled.set(key, {});
  }

  /** The second write. Once the drive doesn't answer, the others that are due go to the retry, so they hold up nothing. */
  async #second(job: WriteJob): Promise<void> {
    if (this.#stopped || !this.#due.delete(job)) return;
    if (!(await this.#one(job)).silent) return;
    for (const other of this.#due) this.#keep(other);
    this.#due.clear();
  }

  #wake(): void {
    for (const resolve of this.#waiters.splice(0)) resolve();
  }

  /** One `exclusive` callback's lists, and what it leaves to repair once it is over. */
  #turn() {
    const { db, drive } = this.d;
    /** Every project folder it wrote or tried to write, and those whose last write failed. */
    const touched = new Set<string>();
    const broken = new Set<string>();
    /** By folder, its id. */
    const made = new Map<string, string>();
    let silent = false;
    let open = true;
    let last: Promise<void> = Promise.resolve();
    // Not async: the promise the callback gets is the one handled here, so one it drops can't go unhandled.
    const step = <T>(run: () => Promise<T>): Promise<T> => {
      if (!open) throw new Error("This exclusive job is over.");
      const out = last.then(run);
      last = out.then(
        () => {},
        (err) => {
          silent ||= noAnswer(err);
        },
      );
      return out;
    };
    const lists: ProjectLists = {
      create: (folder) =>
        step(() =>
          this.#settling({ kind: "folder", folder }, async () => {
            const place = projectFolder(folder);
            if (await drive.stat(place))
              throw new DriveError(409, "taken", "The drive already has this folder.");
            const { id } = await drive.setAcl(place, []);
            try {
              await drive.setAnchor(place, "on");
            } catch (err) {
              // Left there, it would only keep its name taken.
              if (!noAnswer(err))
                await this.#undoMake(folder, id).catch((e) => {
                  if (noAnswer(e)) throw e;
                });
              throw err;
            }
            made.set(folder, id);
            return { folderId: id };
          }),
        ),
      discard: (folder) =>
        step(async () => {
          const id = made.get(folder);
          if (id === undefined) throw new Error("This exclusive job didn't make that folder.");
          await this.#settling({ kind: "folder", folder }, () => this.#undoMake(folder, id));
          made.delete(folder);
        }),
      write: (projectId, o = {}) =>
        step(async () => {
          const [row] = await db
            .select({ folder: projects.folder })
            .from(projects)
            .where(eq(projects.id, projectId));
          if (!row) throw new Error(`There is no project ${projectId}.`);
          const { folder } = row;
          touched.add(folder);
          broken.add(folder);
          await this.#settling({ kind: "folder", folder }, () => this.#project(folder, o));
          broken.delete(folder);
        }),
    };
    return {
      lists,
      /** Waits for what the callback didn't wait for; from then on `lists` refuses. */
      async end(threw: boolean): Promise<{ folders: string[]; silent: boolean }> {
        open = false;
        await last;
        return { folders: [...(threw ? touched : broken)], silent };
      },
    };
  }

  /**
   * Removes a folder that `create` made, as a stray one: its list goes first, and it stays if it holds something by now.
   * When this fails, the retry does it, once no project has the folder.
   */
  async #undoMake(folder: string, id: string): Promise<void> {
    const job = { kind: "folder", folder } as const;
    try {
      await this.#close(job, folder, id);
      await this.#finishAsides(job);
    } catch (err) {
      this.#left(job).ids.add(id);
      this.#keep(job);
      throw err;
    }
  }

  async #agent(agentId: string): Promise<void> {
    const [row] = await this.#rows(eq(agents.id, agentId));
    if (row && row.kind !== "session" && !row.gone) await this.#writeAgent(row);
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

  async #writeAgent(row: AgentAclRow & { ref: string } & Partial<Gone>): Promise<void> {
    const { db, drive } = this.d;
    const entries = await this.#entries(row);
    await drive.setAcl(agentFolder(row.ref), entries);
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
        // Only the folders a start made: `DrivePrepare` creates the harness's own with history off, and
        // `setAnchor` would create the other harness's folder as an empty one.
        if (!(await drive.stat(folder))) continue;
        await drive.setAnchor(folder, "off");
        for (const file of await this.#generatedFiles(row.ref, folder))
          await drive.setAcl(file, generated);
      }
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

  async #everyoneId(): Promise<string | null> {
    const [row] = await this.d.db.select({ id: teamSettings.everyoneFolderId }).from(teamSettings);
    return row?.id ?? null;
  }

  // rc.1 allows at most 1000 entries per ACL, and nothing here enforces it: above 1000 live agents Everyone's write
  // fails. After a change the failure is logged and retried; at boot `syncAll` rejects with it, so boot fails.
  async #everyone(found?: Found): Promise<void> {
    const live = await this.#rows(and(liveAgent, ne(agents.kind, "session")) as SQL);
    return this.#sharedFolder(
      {
        job: { kind: "everyone" },
        project: "everyone",
        place: EVERYONE,
        id: await this.#everyoneId(),
        entries: live.map((r) => entry(r, true)),
        store: (id) => this.d.db.update(teamSettings).set({ everyoneFolderId: id }),
      },
      found,
    );
  }

  /**
   * The list of the project that has this folder (projects spec §2.1); nobody when it is archived. Nothing without one,
   * or once its delete has started: a write would bring the folder back.
   */
  async #project(
    folder: string,
    o: { without?: string[]; empty?: boolean } = {},
    found?: Found,
  ): Promise<void> {
    const { db, drive } = this.d;
    const job = { kind: "folder", folder } as const;
    const [row] = await db.select().from(projects).where(eq(projects.folder, folder));
    if (!row || row.deleteStartedAt) {
      // A late write may have made a folder there, or reached one.
      const there = this.#unsettled.has(keyOf(job)) && (await drive.stat(projectFolder(folder)));
      if (there && there.kind !== "link" && there.id !== null) this.#left(job).ids.add(there.id);
      await this.#sortReached(job, folder, projectFolder(folder));
      return this.#finish(job, folder);
    }
    const subjects =
      o.empty || row.archivedAt ? [] : await projectSubjects(db, row.id, { without: o.without });
    return this.#sharedFolder(
      {
        job,
        project: row.id,
        place: projectFolder(folder),
        id: row.folderId,
        entries: subjects.map((s) => entry(s, true)),
        // Nobody changed the project, so its `updated_at` stays.
        store: (id) =>
          db
            .update(projects)
            .set({ folderId: id, updatedAt: sql`${projects.updatedAt}` })
            .where(eq(projects.id, row.id)),
      },
      found,
    );
  }

  /**
   * Puts the folder at its place and writes its list there, and nowhere else (projects spec §2.3). The whole of it is
   * tried up to `TRIES` times; without an answer it ends at once. Then it finishes what this left.
   */
  async #sharedFolder(f: SharedFolder, found?: Found): Promise<void> {
    let failure: unknown;
    for (let tries = 1; tries <= TRIES; tries++) {
      try {
        await this.#atPlace(f, tries === 1 ? found : undefined);
        failure = undefined;
        break;
      } catch (err) {
        if (noAnswer(err)) throw err;
        failure = err;
      }
    }
    await this.#finish(f.job, f.project);
    if (failure !== undefined) throw failure;
  }

  async #atPlace(f: SharedFolder, found?: Found): Promise<void> {
    const { drive } = this.d;
    // Before anything is moved: a link has to be where it was.
    await this.#sortReached(f.job, f.project, f.place);
    // An earlier lookup only counts if it says the folder is at its place: anything may be at another path by now.
    let at =
      found?.id === f.id && found?.entry?.path === f.place ? found.entry : await this.#where(f.id);
    // What was at its place may have held it.
    if (at && at.path !== f.place && (await this.#clearPlace(f))) at = await this.#where(f.id);
    if (!at) return this.#makeFolder(f);
    if (at.path !== f.place) {
      await this.#placing(drive.move(at.path, f.place));
      // The move went by path, so only the id says what is there now.
      if ((await drive.stat(f.place))?.id !== f.id) {
        await this.#clearPlace(f);
        throw new NotAtPlaceError("Something else was moved to the folder's place.");
      }
      this.#log.warn(
        { project: f.project, from: at.path, to: f.place },
        "A shared folder wasn't at its place: moved it back",
      );
    }
    await this.#writeList(f);
  }

  async #where(id: string | null): Promise<DriveEntry | undefined> {
    return id === null ? undefined : (await this.d.drive.find([id])).get(id);
  }

  /** Writes the list at the folder's place, where the folder was just seen. Fails when another folder got it. */
  async #writeList(f: SharedFolder): Promise<void> {
    const { id } = await this.d.drive.setAcl(f.place, f.entries);
    if (id === f.id) return;
    await this.#reached(f, id);
    throw new NotAtPlaceError("The folder wasn't there any more when its list was written.");
  }

  /** A move that a shared folder needs to be at its place. */
  async #placing(move: Promise<unknown>): Promise<void> {
    try {
      await move;
    } catch (err) {
      if (noAnswer(err) || !(err instanceof DriveError)) throw err;
      throw new NotAtPlaceError("The drive refused a move that puts a folder at its place.", {
        cause: err,
      });
    }
  }

  /** Another folder got the list. Its id is on record before anything else can fail. */
  #reached(f: SharedFolder, id: string): Promise<void> {
    this.#left(f.job).unsure.add(id);
    return this.#sortReached(f.job, f.project, f.place);
  }

  /** What a link at the place links to isn't moved: it was never in `/shared`. Anything else that got the list is. */
  async #sortReached(job: WriteJob, project: string, place: string): Promise<void> {
    const left = this.#left(job);
    for (const id of left.unsure) {
      if ((await this.d.drive.stat(place))?.kind !== "link") left.ids.add(id);
      else
        this.#log.error(
          { project, place, id },
          "There is a link at a shared folder's place, and what it links to got the folder's list",
        );
      left.unsure.delete(id);
    }
  }

  /**
   * Sets aside what is at the folder's place and isn't the folder. Its list is emptied first, so that it is closed
   * wherever it is, unless it is another project's or Everyone's: that one keeps its list, and its own job puts it back.
   * False when there was nothing.
   */
  async #clearPlace(f: SharedFolder): Promise<boolean> {
    const { drive } = this.d;
    const there = await drive.stat(f.place);
    if (!there || (there.id !== null && there.id === f.id)) return false;
    const owner = there.id === null ? undefined : await this.#ownerOf(there.id);
    if (owner && !owner.deleting) this.#keep(owner.job);
    // A list written on a link would go to what it links to.
    else if (there.kind !== "link") {
      const { ids } = this.#left(f.job);
      if (there.id !== null) ids.add(there.id);
      const { id } = await drive.setAcl(f.place, []);
      if (id === there.id) ids.delete(id);
      else ids.add(id);
    }
    await this.#placing(this.#setAside(f.job, f.place, { project: f.project }));
    return true;
  }

  /**
   * Makes the folder of a project that has none on the drive. A folder of nobody's that is at its place already is only
   * used if it holds nothing: whose files those are isn't known. Anything else there is set aside, with what it holds.
   */
  async #makeFolder(f: SharedFolder): Promise<void> {
    const { drive } = this.d;
    let there = await drive.stat(f.place);
    // A folder without an id has never had a list, so it is nobody else's.
    if (there && (there.kind !== "dir" || (there.id !== null && (await this.#ownerOf(there.id))))) {
      await this.#clearPlace(f);
      there = undefined;
    }
    // Nobody gets in before it is known to be at the place, nobody else's and empty, and stored.
    const { id } = await drive.setAcl(f.place, []);
    const holds = (await drive.list(f.place)).length > 0;
    // Looked up after the list, so it was this folder that was looked into.
    if ((await this.#ownerOf(id)) || (await drive.stat(f.place))?.id !== id) {
      await this.#reached(f, id);
      throw new NotAtPlaceError(
        "Something else came to the folder's place while it was being made.",
      );
    }
    if (holds) {
      await this.#clearPlace(f);
      // The next try makes it (`TRIES`).
      throw new NotAtPlaceError("There were files at the folder's place: they were set aside.");
    }
    await drive.setAnchor(f.place, "on");
    await f.store(id);
    if (f.id !== null)
      this.#log.warn(
        { project: f.project, folder: f.place },
        there
          ? "A shared folder was gone: the empty one at its place is used from now on"
          : "A shared folder was gone: made it again",
      );
    f.id = id;
    await this.#writeList(f);
  }

  /** Whose folder has this id. `deleting`: a project whose delete has started, so nobody has it any more. */
  async #ownerOf(id: string): Promise<{ job: WriteJob; deleting: boolean } | undefined> {
    if ((await this.#everyoneId()) === id) return { job: { kind: "everyone" }, deleting: false };
    const [row] = await this.d.db
      .select({ folder: projects.folder, deleteStartedAt: projects.deleteStartedAt })
      .from(projects)
      .where(eq(projects.folderId, id));
    return row && { job: { kind: "folder", folder: row.folder }, deleting: !!row.deleteStartedAt };
  }

  #left(job: WriteJob): Astray {
    const key = keyOf(job);
    const left = this.#astray.get(key) ?? { ids: new Set(), unsure: new Set(), asides: new Map() };
    this.#astray.set(key, left);
    return left;
  }

  /** What the job left: what it set aside, then the folders that got a list and aren't its own. */
  async #finish(job: WriteJob, project: string): Promise<void> {
    await this.#finishAsides(job);
    const ids = this.#astray.get(keyOf(job))?.ids ?? [];
    for (const id of ids) {
      const owner = await this.#ownerOf(id);
      if (!owner || owner.deleting) await this.#close(job, project, id, !owner);
      else if (keyOf(owner.job) !== keyOf(job)) this.#keep(owner.job);
      this.#left(job).ids.delete(id);
    }
    await this.#finishAsides(job);
  }

  /**
   * Nobody keeps access to a folder that no project has. What it holds is left alone; with `remove`, one that holds
   * nothing is set aside, to be removed there. No list is written outside `/shared`, so from there it is set aside first,
   * and closed there; if something else was taken instead, it is looked up again (`TRIES`). Fails unless its list is
   * known to be empty, so that its id stays and the retry looks for it again.
   */
  async #close(job: WriteJob, project: string, id: string, remove = true): Promise<void> {
    const { drive } = this.d;
    let at = await this.#where(id);
    for (let tries = 1; at && at.kind !== "link" && !directlyInShared(at.path); tries++) {
      const o = { project, outside: { id, from: at.path } };
      const aside = await this.#setAside(job, at.path, o);
      // The move went by path, so only the id says what was moved.
      const moved = await drive.stat(aside);
      if (moved?.id === id) return this.#empty(job, aside, id);
      await this.#finishAside(job, aside, o);
      const owner = moved?.id ? await this.#ownerOf(moved.id) : undefined;
      // Only this job puts it back, so it has to run again.
      if (owner && !owner.deleting && keyOf(owner.job) === keyOf(job))
        throw new NotAtPlaceError("The folder itself was set aside instead of another one.");
      if (tries === TRIES) throw new Error("Something else was set aside instead of the folder.");
      at = await this.#where(id);
    }
    if (!at || at.kind === "link") return;
    await this.#empty(job, at.path, id);
    if (remove && at.kind === "dir" && (await drive.list(at.path)).length === 0) {
      try {
        await this.#setAside(job, at.path, { project, back: at.path });
        return;
      } catch (err) {
        // Refused: its list is empty, which is what counts.
        if (noAnswer(err) || !(err instanceof DriveError)) throw err;
      }
    }
    this.#logKept(
      { project, folder: at.path, id },
      "A folder that belongs to no project had a list: emptied it, and kept the folder",
    );
  }

  /** Empties the list of the folder with this id, which was just seen at the path. Fails when another folder got it. */
  async #empty(job: WriteJob, at: string, id: string): Promise<void> {
    const { id: got } = await this.d.drive.setAcl(at, []);
    if (got === id) return;
    this.#left(job).ids.add(got);
    throw new Error("The folder wasn't there any more when its list was emptied.");
  }

  #logKept(o: { project: string; folder: string; id: string | null }, msg: string): void {
    const key = `${o.folder} ${o.id}`;
    if (this.#kept.has(key)) return;
    this.#kept.add(key);
    this.#log.warn(o, msg);
  }

  /**
   * Moves what is at `from` to a path in `/shared` that nothing else ever has. The drive removes a folder by its path,
   * with all it holds, and may do so late, so only there is anything removed (`#finishAside`). Answers the path.
   */
  async #setAside(job: WriteJob, from: string, o: Aside): Promise<string> {
    const { asides } = this.#left(job);
    const aside = `${SHARED}/.${randomUUID()}`;
    asides.set(aside, o);
    try {
      await this.d.drive.move(from, aside);
    } catch (err) {
      if (!noAnswer(err)) asides.delete(aside);
      throw err;
    }
    return aside;
  }

  async #finishAsides(job: WriteJob): Promise<void> {
    for (const [aside, o] of [...(this.#astray.get(keyOf(job))?.asides ?? [])])
      await this.#finishAside(job, aside, o);
  }

  /**
   * Looks at what was set aside. Another project's folder, or Everyone's, is its own job's. What was taken from outside
   * `/shared` by mistake goes back. Anything else has an empty list; it is removed if it holds nothing, and else goes back
   * or stays, with a line in the log.
   */
  async #finishAside(job: WriteJob, aside: string, o: Aside): Promise<void> {
    const { project, back, outside } = o;
    const { drive } = this.d;
    const there = await drive.stat(aside);
    if (there) {
      const owner = there.id === null ? undefined : await this.#ownerOf(there.id);
      if (owner && !owner.deleting) {
        if (keyOf(owner.job) !== keyOf(job)) this.#keep(owner.job);
      } else if (outside && there.id !== outside.id) {
        await this.#returnWrong(aside, there, project, outside.from);
        // The move there has landed, so nothing else can.
        this.#left(job).asides.delete(aside);
        return;
      } else {
        const link = there.kind === "link";
        const id = link ? there.id : (await drive.setAcl(aside, [])).id;
        const empty = !owner && there.kind === "dir" && (await drive.list(aside)).length === 0;
        try {
          if (empty) await drive.removeFolder(aside);
          else if (back) await drive.move(aside, back);
          else
            this.#logKept(
              { project, folder: aside, id },
              "Something else was at a shared folder's place: moved it to a hidden path in /shared, with nobody on its list",
            );
        } catch (err) {
          if (noAnswer(err) || !(err instanceof DriveError)) throw err;
          // Nobody is on its list. The job's next run tries again.
          this.#log.warn(
            { err, project, folder: aside, id },
            "A folder that was set aside couldn't be removed or put back",
          );
          return;
        }
      }
    }
    // Until the job settles, the move there may still land.
    if (!this.#unsettled.has(keyOf(job))) this.#left(job).asides.delete(aside);
  }

  /**
   * Takes back what was set aside from outside `/shared` instead of another folder. It may be anybody's, so its list
   * stays as it is. If the drive refuses that, it stays at the hidden path with all it holds, and nobody on its list.
   */
  async #returnWrong(
    aside: string,
    there: DriveEntry,
    project: string,
    from: string,
  ): Promise<void> {
    const { drive } = this.d;
    try {
      await drive.move(aside, from);
    } catch (err) {
      if (noAnswer(err) || !(err instanceof DriveError)) throw err;
      // A list written on a link would go to what it links to.
      const id = there.kind === "link" ? there.id : (await drive.setAcl(aside, [])).id;
      this.#log.warn(
        { err, project, from, folder: aside, id },
        "Something else was set aside instead of a folder and couldn't go back: kept it, with nobody on its list",
      );
    }
  }

  /** Nobody has access to what was set aside, unless it is a project's or Everyone's: their own jobs put those back. */
  async #asides(): Promise<void> {
    const { drive } = this.d;
    for (const e of await drive.list(SHARED)) {
      if (!e.name.startsWith(".") || e.kind === "link") continue;
      const owner = e.id === null ? undefined : await this.#ownerOf(e.id);
      if (!owner || owner.deleting) await drive.setAcl(e.path, []);
    }
  }

  async #skills(): Promise<void> {
    const { drive, skillCarriers } = this.d;
    if (!skillCarriers) return;
    const live = new Map(
      (await this.#rows(and(liveAgent, ne(agents.kind, "session")) as SQL)).map((r) => [r.ref, r]),
    );
    const byFolder = new Map<string, Set<string>>();
    for (const c of await this.#limited(skillCarriers())) {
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
    const { drive, accountCarriers } = this.d;
    if (!accountCarriers) return;
    const carriers = await this.#limited(accountCarriers());
    if (!carriers) return;
    const live = new Map(
      (await this.#rows(and(liveAgent, ne(agents.kind, "session")) as SQL)).map((r) => [r.id, r]),
    );
    const byFolder = new Map<string, Set<string>>();
    for (const c of carriers)
      byFolder.set(accountFolder(c.accountKey), new Set(c.agents.map((a) => a.id)));
    for (const e of await drive.list(`${ACCOUNTS}/chatgpt`))
      if (e.kind === "dir" && !byFolder.has(e.path)) byFolder.set(e.path, new Set());
    for (const [folder, ids] of byFolder) {
      const subjects = [...ids].flatMap((id) => {
        const r = live.get(id);
        return r ? [entry(r, true)] : [];
      });
      await drive.setAcl(
        folder,
        subjects.sort((a, b) => (a.principal < b.principal ? -1 : 1)),
      );
    }
  }

  /** A read the queue must not wait for forever. Giving it up is safe: it writes nothing. */
  #limited<T>(read: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new DriveError(504, "timeout", "The drive didn't answer in time.")),
        CARRIERS_MS,
      );
    });
    return Promise.race([read, late]).finally(() => clearTimeout(timer));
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
