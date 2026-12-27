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
 * The jobs that write; the others are made of these. A project's goes by its folder, which never changes and is what
 * a late write lands on, whichever project has the folder by then.
 */
type WriteJob =
  | Exclude<SyncJob, { kind: "reports" | "shared" | "project" }>
  | { kind: "everyone" }
  | { kind: "folder"; folder: string };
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
 * The folders that a job's writes and removals may have reached and that aren't its own. `paths`: where a write without
 * an answer may still land, until the job settles. `ids`: those still to be corrected. `asides`: by the path that a
 * removal took a folder to, the folder it meant and where that was (`#finishRemoval`).
 */
type Astray = {
  paths: Set<string>;
  ids: Set<string>;
  asides: Map<string, { id: string; from: string }>;
};

type Log = { warn(o: object, msg: string): void; error(o: object, msg: string): void };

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
 * (`team`) the shared folders. The change is committed, so a drive failure never fails it: it is logged, and the boot's `syncAll`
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
  /** By place: where its folder is (null: gone) while it can't be at its place, so that is logged once. */
  readonly #blocked = new Map<string, string | null>();
  /** The folders of no project whose list was emptied, so each is logged once. */
  readonly #emptied = new Set<string>();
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
   * The boot reconcile: the admin-only roots, Everyone, every project, then every agent's folder. It rejects at the
   * first failure, except a project's, which is retried. A write from before the restart may still land, so each list is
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
      if (shared.error !== undefined) throw shared.error;
      // `shared` leaves these out. They get no list, but their delete waits until they are settled.
      for (const { folder, deleting } of folders)
        if (deleting) await this.#one({ kind: "folder", folder });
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
      if (await this.#settling(job, () => this.#write(job, found))) {
        this.#clear(job);
        return { silent: false, wrote: true };
      }
      // The list is right, but the folder isn't at its place (logged there).
      this.#keep(job);
      return { silent: false, wrote: false };
    } catch (err) {
      return this.#fail(job, err);
    }
  }

  /** False when the list is written and the folder can't be put at its place yet. */
  async #write(job: WriteJob, found?: Found): Promise<boolean> {
    switch (job.kind) {
      case "agent":
        await this.#agent(job.agentId);
        return true;
      case "everyone":
        return this.#everyone(found);
      case "folder":
        return this.#project(job.folder, {}, found);
      case "skills":
        await this.#skills();
        return true;
      case "accounts":
        await this.#accounts();
        return true;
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
          const job = { kind: "folder", folder } as const;
          const placed = await this.#settling(job, () => this.#project(folder, o));
          broken.delete(folder);
          if (!placed) this.#keep(job);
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
      const done = await this.#emptyList(job, id, true);
      if (done && !done.removed)
        this.#log.warn(
          { job, folder: done.at, id },
          "A folder that was made for a project couldn't be removed again: emptied its list",
        );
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
  async #everyone(found?: Found): Promise<boolean> {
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
  ): Promise<boolean> {
    const { db } = this.d;
    const job = { kind: "folder", folder } as const;
    const [row] = await db.select().from(projects).where(eq(projects.folder, folder));
    if (!row || row.deleteStartedAt) {
      await this.#correct(job);
      return true;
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
   * Writes the list where the folder is (projects spec §2.3), then puts the folder at its place. A folder that is gone is
   * made again, or the one at its place is used. False: the list is right wherever the folder is, but the folder can't be
   * at its place yet, which is logged and tried again. Last, it corrects the folders that its writes may have reached
   * instead (`#astray`).
   */
  async #sharedFolder(f: SharedFolder, found?: Found): Promise<boolean> {
    const placed = await this.#placed(f, found);
    await this.#correct(f.job);
    if (placed) this.#blocked.delete(f.place);
    return placed;
  }

  async #placed(f: SharedFolder, found?: Found): Promise<boolean> {
    if (f.id === null) return this.#makeFolder(f);
    const at = found?.id === f.id ? found.entry : (await this.d.drive.find([f.id])).get(f.id);
    if (!at) return this.#makeFolder(f);
    await this.#writeList(f, at.path, f.id);
    if (at.path === f.place) return true;
    if (!(await this.#moveBack(f, f.id, at.path))) return this.#isBlocked(f, at.path);
    this.#log.warn(
      { project: f.project, from: at.path, to: f.place },
      "A shared folder wasn't at its place: wrote its list and moved it back",
    );
    return true;
  }

  /** Writes the folder's list at `path`. When another folder is there by now, that one is corrected and this fails. */
  async #writeList(f: SharedFolder, path: string, id: string): Promise<void> {
    const got = await this.#put(f.job, path, f.entries);
    if (got === id) return;
    this.#left(f.job).ids.add(got);
    await this.#correct(f.job);
    throw new Error("The folder wasn't there any more when its list was written.");
  }

  /** False when something else keeps the place, or the drive refuses for any other reason: the list is right already. */
  async #moveBack(f: SharedFolder, id: string, from: string): Promise<boolean> {
    const { drive } = this.d;
    await this.#finishRemovals(f.job, from);
    const move = async () => {
      try {
        await drive.move(from, f.place);
        return true;
      } catch (err) {
        if (!(err instanceof DriveError) || noAnswer(err)) throw err;
        return false;
      }
    };
    if (!(await move()) && !((await this.#freePlace(f)) && (await move()))) return false;
    // The move went by path, so only the id says what is there now.
    return (await drive.find([id])).get(id)?.path === f.place;
  }

  /**
   * Makes the folder of a project that has none on the drive. One that is at its place already is used with all it holds,
   * unless it is somebody else's: only the server can put anything there, so its files were written for this project.
   */
  async #makeFolder(f: SharedFolder): Promise<boolean> {
    const { drive } = this.d;
    await this.#finishRemovals(f.job);
    const there = await drive.stat(f.place);
    // A folder without an id has never had a list, so it is nobody else's.
    const usable = there?.kind === "dir" && (there.id === null || !(await this.#ownerOf(there.id)));
    if (there && !usable && !(await this.#freePlace(f))) return this.#isBlocked(f, null);
    // Nobody gets in before it is known to be at the place and nobody else's, and stored.
    const id = await this.#put(f.job, f.place, []);
    const owner = await this.#ownerOf(id);
    if (owner) {
      this.#left(f.job).ids.add(id);
      await this.#correct(f.job);
    }
    if (owner || (await drive.find([id])).get(id)?.path !== f.place)
      throw new Error("Something else came to the folder's place while it was being made.");
    await drive.setAnchor(f.place, "on");
    await f.store(id);
    if (f.id !== null)
      this.#log.warn(
        { project: f.project, folder: f.place },
        there
          ? "A shared folder was gone: the one at its place is used from now on, with its files"
          : "A shared folder was gone: made it again",
      );
    await this.#writeList(f, f.place, id);
    return true;
  }

  /** Logged once for each place the folder is at (`at`, null when it is gone), not at every retry. */
  #isBlocked(f: SharedFolder, at: string | null): false {
    if (this.#blocked.get(f.place) !== at) {
      this.#blocked.set(f.place, at);
      this.#log.warn(
        { project: f.project, at, place: f.place },
        at === null
          ? "A shared folder is gone and can't be made again: something else is at its place"
          : "A shared folder isn't at its place and can't be put back yet: wrote its list where it is",
      );
    }
    return false;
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

  /** Makes room for the folder, if what is at its place belongs to nobody and holds nothing. True when it is free. */
  async #freePlace(f: SharedFolder): Promise<boolean> {
    const { drive } = this.d;
    const there = await drive.stat(f.place);
    if (!there) return true;
    // A link has no list, nor has a folder without an id. What belongs to another project is that project's job.
    if (there.kind === "link" || there.id === null || (await this.#ownerOf(there.id))) return false;
    this.#left(f.job).ids.add(there.id);
    await this.#correct(f.job);
    return !(await drive.stat(f.place));
  }

  #left(job: WriteJob): Astray {
    const key = keyOf(job);
    const left = this.#astray.get(key) ?? { paths: new Set(), ids: new Set(), asides: new Map() };
    this.#astray.set(key, left);
    return left;
  }

  /** Writes a list, answers with the id of what got it, and remembers the path when there is no answer. */
  async #put(job: WriteJob, path: string, entries: AclEntry[]): Promise<string> {
    try {
      return (await this.d.drive.setAcl(path, entries)).id;
    } catch (err) {
      if (noAnswer(err)) this.#left(job).paths.add(path);
      throw err;
    }
  }

  /** Puts right the list of every folder that the job's writes reached, or may have reached, instead of its own. */
  async #correct(job: WriteJob): Promise<void> {
    const left = this.#astray.get(keyOf(job));
    if (!left) return;
    await this.#finishRemovals(job);
    for (const path of left.paths) {
      const there = await this.d.drive.stat(path);
      if (there && there.kind !== "link" && there.id !== null) left.ids.add(there.id);
    }
    for (const id of left.ids) {
      const owner = await this.#ownerOf(id);
      if (!owner || owner.deleting) {
        const done = await this.#emptyList(job, id, !owner);
        if (done && !this.#emptied.has(id)) {
          this.#emptied.add(id);
          this.#log.warn(
            { job, folder: done.at, id, removed: done.removed },
            "A folder that belongs to no project was where one was expected: emptied its list",
          );
        }
      } else if (keyOf(owner.job) !== keyOf(job)) this.#keep(owner.job);
      left.ids.delete(id);
    }
  }

  /**
   * Nobody keeps access to a folder that no project has. What it holds is left alone; with `remove`, a folder that holds
   * nothing goes. Undefined when there is no such folder.
   */
  async #emptyList(
    job: WriteJob,
    id: string,
    remove: boolean,
  ): Promise<{ at: string; removed: boolean } | undefined> {
    const at = (await this.d.drive.find([id])).get(id);
    if (!at) return;
    const got = await this.#put(job, at.path, []);
    if (got !== id) {
      this.#left(job).ids.add(got);
      throw new Error("The folder wasn't there any more when its list was emptied.");
    }
    const removed = remove && at.kind === "dir" && (await this.#removeEmpty(job, id, at.path));
    return { at: at.path, removed };
  }

  /**
   * The drive removes a folder by its path, with all it holds, and may do so late. So the folder first goes to a path
   * nothing else ever has, and only what is seen to be empty there is removed. Without an answer on the way, the job's
   * next run goes on from there.
   */
  async #removeEmpty(job: WriteJob, id: string, path: string): Promise<boolean> {
    const { drive } = this.d;
    const { asides } = this.#left(job);
    const aside = `${SHARED}/.${randomUUID()}`;
    try {
      if ((await drive.list(path)).length > 0) return false;
      asides.set(aside, { id, from: path });
      await drive.move(path, aside);
    } catch (err) {
      if (noAnswer(err) || !(err instanceof DriveError)) throw err;
      // Refused: its list is empty, which is what counts.
      asides.delete(aside);
      return false;
    }
    return this.#finishRemoval(job, aside);
  }

  /** The job's removals that aren't known to be over, but for the one at `except`. */
  async #finishRemovals(job: WriteJob, except?: string): Promise<void> {
    for (const aside of [...(this.#astray.get(keyOf(job))?.asides.keys() ?? [])])
      if (aside !== except) await this.#finishRemoval(job, aside);
  }

  /**
   * Removes the folder that was taken to `aside` if it is the one that was meant and holds nothing. Anything else goes
   * back to where it was. True when it is removed.
   */
  async #finishRemoval(job: WriteJob, aside: string): Promise<boolean> {
    const { drive } = this.d;
    const { asides } = this.#left(job);
    const meant = asides.get(aside);
    if (!meant) return false;
    let removed = false;
    try {
      const there = await drive.stat(aside);
      if (there) {
        removed = there.id === meant.id && (await drive.list(aside)).length === 0;
        if (removed) await drive.removeFolder(aside);
        else {
          const owner = there.id === null ? undefined : await this.#ownerOf(there.id);
          // Its own job puts it at its place if this can't.
          if (owner && keyOf(owner.job) !== keyOf(job)) this.#keep(owner.job);
          await drive.move(aside, meant.from);
        }
      }
    } catch (err) {
      if (noAnswer(err) || !(err instanceof DriveError)) throw err;
      this.#log.warn(
        { err, job, folder: aside, from: meant.from },
        "A folder that was being removed couldn't be removed or put back",
      );
      return false;
    }
    // Until the job settles, the move there may still land.
    if (!this.#unsettled.has(keyOf(job))) asides.delete(aside);
    return removed;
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
