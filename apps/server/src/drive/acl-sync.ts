import { posix } from "node:path";
import { type Db, schema } from "@brownie/db";
import { and, asc, eq, inArray, isNotNull, isNull, ne, type SQL, sql } from "drizzle-orm";
import { liveAgent } from "../messaging/neighborhood.ts";
import { orAborted } from "../or-aborted.ts";
import { managerChain } from "../principals/manager-chain.ts";
import type { AccountCarrier } from "./account-carriers.ts";
import {
  type AclEntry,
  type DriveClient,
  type DriveEntry,
  DriveError,
  isOutsideFolder,
  noAnswer,
} from "./client.ts";
import { agentsOfDisabledOwners } from "./disabled-owners.ts";
import {
  ACCOUNTS,
  ADMIN_ONLY_ROOTS,
  accountFolder,
  agentFolder,
  agentFolderOf,
  agyAccountFolder,
  agyHomeFolder,
  claudeConfigFolder,
  codexHomeFolder,
  EVERYONE,
  guardOf,
  holdsGeneratedFiles,
  isGeneratedFile,
  isGuardPath,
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
/**
 * `live`: it gets access. Not an archived or a terminated agent, nor, while a person is disabled, their Chief of Staff
 * and what it spawned (projects spec §2.1).
 */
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
 * The jobs that write; the others are made of these. A project's goes by its folder, which never changes and is what a
 * late write lands on, whichever project has the folder by then.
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

/** Who has a shared folder: a project, or `EVERYONE_NAMED`. */
type Named = { id: string; name: string };
const EVERYONE_NAMED: Named = { id: "everyone", name: "Everyone" };

/** Whose folder it is. `deleting`: the project's delete has started, so nobody has the folder any more. */
type Owner = { job: WriteJob; project: Named; deleting: boolean };

/** A folder in `/shared` and the list it must have. */
type SharedFolder = {
  /** The job that writes its list. */
  job: WriteJob;
  project: Named;
  /** Directly in `/shared`: the only path where a list with agents on it is ever written. */
  place: string;
  /** Its id on the drive; null before its first write. */
  id: string | null;
  entries: AclEntry[];
  store(id: string): Promise<unknown>;
};

/** The longest an archived agent stays on its lists while it stops. */
export const STOP_WAIT_MS = 15_000;
const FIRST_RETRY_MS = 1000;
const LONGEST_RETRY_MS = 60_000;
/** How long after a write that worked a list is written again, when an earlier write of it got no answer. */
const SETTLE_MS = 60_000;
/** How often one job tries to have a shared folder at its place with its list, before it fails. */
const TRIES = 3;
/**
 * How many ids below the newest row that a cleanup has seen the next one reads again: the drive numbers a row before its
 * change is saved, so a row can show up after one with a higher id.
 */
const ROWS_AGAIN = 1000;

/** What `exclusive` gives its callback. The calls run one at a time, in the order they were made. */
export interface ProjectLists {
  /**
   * Makes the folder of a new project, with an empty list, its guard and history on, or uses an empty one that is
   * nobody's. A `taken` DriveError for anything else that is there. The folder stays, also when this or the project's save
   * fails.
   */
  create(folder: string): Promise<{ folderId: string }>;
  /**
   * Writes a project's list from the database, without the agents in `without` (and what they spawned), or `empty`. It
   * reads what is committed: never call it inside an open transaction.
   */
  write(projectId: string, o?: { without?: string[]; empty?: boolean }): Promise<void>;
}

/**
 * A shared folder isn't at its place, so its list wasn't written there. Never a refused list or lookup, and never a
 * drive that didn't answer. For Everyone's folder, boot goes on after this one only. `again`: the same job may try again.
 */
class NotAtPlaceError extends Error {
  override name = "NotAtPlaceError";
  constructor(
    message: string,
    readonly again: boolean,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** The folder's list is written, and a file inside it couldn't be given that access. Never stops the boot. */
class FileListsError extends Error {
  override name = "FileListsError";
}

/** For the log: `#closeAway` emptied the folder's list. */
const CLOSED =
  "Brownie emptied the folder's list on purpose. Its agents get access again by themselves once the folder is at its place.";

/** Something else is at a shared folder's place, and stays there until a person sorts it out. */
export class FolderBlockedError extends NotAtPlaceError {
  override name = "FolderBlockedError";
  constructor(
    /** The path where the folder should be. */
    readonly place: string,
    /**
     * The folder was found, and this job couldn't confirm that nobody is on its list. Otherwise it is gone or closed, so
     * its agents have no access.
     */
    readonly stillHasAccess: boolean,
  ) {
    super(`Something else is at ${place}.`, false);
  }
}

/** A shared folder or an account's folder has a link in place of its guard. */
class GuardLinkError extends Error {
  override name = "GuardLinkError";
}

/** The change failed because of the drive or what is on it, not because of the database or a mistake in the code. */
export const fromDrive = (err: unknown): boolean =>
  err instanceof DriveError || err instanceof NotAtPlaceError || err instanceof GuardLinkError;

type Log = { warn(o: object, msg: string): void; error(o: object, msg: string): void };

/**
 * The longest any one drive call in the lists' queue, a start's or a sign-in's list write, or a look into a shared folder
 * for its pages may take (projects spec §2.3), and the longest an undo there waits for the folder to be looked into.
 */
export const ACL_TIMEOUT_MS = 10_000;

/** What is there is the folder with this id. */
export const isFolder = (e: DriveEntry | undefined, id: string | null): boolean =>
  e?.kind === "dir" && id !== null && e.id === id;

/** `p` is `dir` or below it. */
const within = (p: string, dir: string): boolean => p === dir || p.startsWith(`${dir}/`);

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
 * The ACL writes of an org change, or of a Chief of Staff whose owner was disabled or enabled, to `attempt` after its
 * commit: the agent's folder, then (`reports`) every folder below it, then (`shared`) Everyone and every project, the
 * skills and the accounts. Each is a job of its own, so one that fails skips no other.
 */
export function orgChangeJobs(
  agentId: string,
  o: { reports?: boolean; shared?: boolean } = {},
): SyncJob[] {
  return [
    { kind: "agent", agentId },
    ...(o.reports ? [{ kind: "reports", agentId } as const] : []),
    ...(o.shared ? [{ kind: "shared" } as const] : []),
    { kind: "skills" },
    { kind: "accounts" },
  ];
}

/**
 * The ACL writer (spec §7.3): it owns every entry on the drive and writes each carrier's whole list (`PUT /v1/acl`
 * replaces it), with no diffing, so any call converges on the org chart as it is now. Calls run one at a time: each
 * reads the database and then writes, so a later call always writes last. So nothing may wait for a call while it holds
 * a row lock or an open transaction, and nothing in the queue may call a method that queues. What it sets in an agent's
 * folder uses a token for that folder; a refusal there, and some answers about its config folders (`#configAllowed`),
 * are logged and skipped, not retried. The rest uses the admin token.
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
   * minute after it is over, so the next one that works settles it. `link`: one was at the folder's place since, so the
   * late write may land on what it links to, and no answer would say so (`#retryPass`).
   */
  readonly #unsettled = new Map<
    string,
    { timer?: NodeJS.Timeout; last?: boolean; link?: boolean }
  >();
  #waiters: (() => void)[] = [];
  /**
   * By a shared folder's path, of the cleanups that fully worked (`#clearFiles`): the newest row about a list that they
   * have seen, and the ids of those rows that are still read again (`ROWS_AGAIN`).
   */
  readonly #cleared = new Map<string, { newest: number; handled: Set<number> }>();
  /** The jobs whose minute is over and whose second write is in the queue. */
  readonly #due = new Set<WriteJob>();
  /** What was logged about a folder that isn't at its place, so each is logged once. */
  readonly #awayLogged = new Set<string>();
  /**
   * The blocked folders: by the key of each one's job, the id of its project or `everyone`, and the error that said so.
   * Boot finds them again.
   */
  readonly #blockedIds = new Map<string, { id: string; error: FolderBlockedError }>();
  /** While a callback of `exclusive` runs: whose `blocked` changed, to tell once the rows are settled. */
  #untold: Set<string> | undefined;
  /** The `shared` job is in the queue because a shared folder isn't where it should be. */
  #sharedQueued = false;
  /** The `putBack` jobs still in the queue: by a project's id or `everyone`. */
  readonly #puttingBack = new Map<string, Promise<void>>();
  /** The ids of the shared folders whose history this run turned on, since each was last put back. */
  readonly #historyOn = new Set<string>();
  /**
   * By agent, the ids that its generated files' lists were written on and that weren't all seen outside the shared
   * folders yet: its next job looks again.
   */
  readonly #unchecked = new Map<string, Set<string>>();
  /** The archived agents whose lists wait for their stop (`attemptOnceStopped`), each with its longest wait. */
  readonly #stopping = new Map<string, NodeJS.Timeout>();
  #stopped = false;
  /** `syncAll` is writing the shared folders: Everyone's failure stops the start. */
  #starting = false;
  /** The errors that came from a folder's guard, for the log. They reach the caller as they are. */
  readonly #guardErrors = new WeakMap<object, { guard: string; link: boolean }>();

  constructor(
    private readonly d: {
      db: Db;
      drive: DriveClient;
      /**
       * Who has each shared skill (spec §7.3), read fresh at every `syncSkills`; without it no skill ACL is written. The
       * queue waits for it, however many agents it reads: each of its drive calls needs its own limit (`answeredReads`).
       */
      skillCarriers?: () => Promise<SkillCarrier[]>;
      /**
       * Who is on each ChatGPT account (spec §7.3), read fresh at every `syncAccounts`; without it, or while it answers
       * null (not known yet), no account's list is written.
       */
      accountCarriers?: () => Promise<AccountCarrier[] | null>;
      /**
       * `blocked` changed for this id. Called inside the queue: it may not wait for this class. For a change during an
       * `exclusive` callback it is called after that, when what the callback saved or undid can be read.
       */
      blockedChanged?: (id: string) => void;
      /** The same for each Google account (Antigravity). */
      googleCarriers?: () => Promise<AccountCarrier[] | null>;
      /**
       * Called each time the accounts' lists were written or refused, inside the queue; not when the drive didn't answer,
       * since the retry calls it. Never awaited, and it may not throw.
       */
      onAccountsSynced?: () => void;
      log?: Log;
    },
  ) {}

  /**
   * Something else is at the place of this project's folder (its id), or of Everyone's (`everyone`): from the
   * `FolderBlockedError` of a job until one writes the folder's list. No other failure changes it.
   */
  blocked(id: string): boolean {
    return this.#blockError(id) !== undefined;
  }

  #blockError(id: string): FolderBlockedError | undefined {
    return [...this.#blockedIds.values()].find((b) => b.id === id)?.error;
  }

  /**
   * A request found that this project's folder (its id), or Everyone's (`everyone`), isn't at its place: queues the job
   * that puts it back, unless one is waiting already. Resolves once that job has run, whatever came of it: `blocked`
   * says so then.
   */
  putBack(id: string): Promise<void> {
    if (this.#stopped) return Promise.resolve();
    const waiting = this.#puttingBack.get(id);
    if (waiting) return waiting;
    const run = this.#background(async () => {
      this.#puttingBack.delete(id);
      if (this.#stopped) return;
      await this.#run(
        id === EVERYONE_NAMED.id ? { kind: "everyone" } : { kind: "project", projectId: id },
      );
    });
    this.#puttingBack.set(id, run);
    return run;
  }

  /**
   * Whether `ProjectLists.create` would refuse this folder now: something other than an empty folder of nobody's is
   * there. It only reads, and doesn't wait for the queue.
   */
  async isTaken(folder: string): Promise<boolean> {
    const place = projectFolder(folder);
    const there = await this.d.drive.stat(place);
    if (!there) return false;
    return (
      there.kind !== "dir" ||
      (await this.#ownerOf(there.id)) !== undefined ||
      (await this.#holdsSomething(place))
    );
  }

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
   * A write of the agent's lists outside this queue got no answer (a start's, `DrivePrepare`), so it may still land over
   * a newer list: they are written now, and once more a minute after that worked (`#unsettled`). Never rejects.
   */
  rewriteUnanswered(agentId: string): Promise<void> {
    const job = { kind: "agent", agentId } as const;
    this.#unsettle(job);
    return this.attempt([job]);
  }

  /**
   * An archive's jobs, to `attempt` once the agent's process and drive mount have stopped (`stopped` answers true), so
   * what they save until then still arrives; after `STOP_WAIT_MS` at the latest. A later archive of the agent takes the
   * place of one that still waits. If the server stops first, the next boot writes the lists.
   */
  attemptOnceStopped(agentId: string, jobs: SyncJob[], stopped: Promise<boolean>): void {
    if (this.#stopped) return;
    clearTimeout(this.#stopping.get(agentId));
    const go = () => {
      if (this.#stopping.get(agentId) !== timer) return;
      clearTimeout(timer);
      this.#stopping.delete(agentId);
      void this.attempt(jobs);
    };
    const timer = setTimeout(go, STOP_WAIT_MS);
    timer.unref();
    this.#stopping.set(agentId, timer);
    stopped.then(
      (yes) => yes && go(),
      () => {},
    );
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
        const untold = new Set<string>();
        this.#untold = untold;
        try {
          const value = await fn(turn.lists);
          answer = () => resolve(value);
        } catch (err) {
          threw = true;
          answer = () => reject(err);
        }
        this.#untold = undefined;
        for (const id of untold) this.#tellBlocked(id);
        const { folders, silent } = await turn.end(threw);
        // The repair would make the caller wait for a drive that doesn't answer once more.
        if (silent) answer();
        await this.#each(folders.map((folder) => ({ kind: "folder", folder })));
        answer();
      }).catch(reject);
    });
  }

  /**
   * Waits until no earlier write can still land on the project's folder. Never call it inside `exclusive`. It rejects
   * when the app stops first, with the signal's reason once that aborts, and with the `FolderBlockedError` while the
   * folder is blocked.
   */
  async whenSettled(projectId: string, { signal }: { signal?: AbortSignal } = {}): Promise<void> {
    await orAborted(this.#queue, signal);
    for (;;) {
      const [row] = await this.d.db
        .select({ id: projects.id, folder: projects.folder })
        .from(projects)
        .where(eq(projects.id, projectId));
      if (!row) return;
      const blocked = this.#blockError(row.id);
      if (blocked) throw blocked;
      if (!this.#unsettled.has(keyOf({ kind: "folder", folder: row.folder }))) return;
      if (this.#stopped)
        throw new Error("Brownie stopped before the project's folder was settled.");
      await orAborted(new Promise<void>((resolve) => this.#waiters.push(resolve)), signal);
    }
  }

  /** The app's close: nothing is tried again. The next boot writes every list. */
  stop(): void {
    this.#stopped = true;
    clearTimeout(this.#retry);
    this.#retry = undefined;
    for (const u of this.#unsettled.values()) clearTimeout(u.timer);
    for (const timer of this.#stopping.values()) clearTimeout(timer);
    this.#stopping.clear();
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

  /**
   * Every shared skill's folder (`/library/<source id>/<skill>`, `/kits/<kit>/skills/<skill>`): `user:<a>=r` for each
   * live agent whose effective config has it, and an empty list for the rest. After an effective-config, Library or kit
   * change.
   */
  syncSkills(): Promise<void> {
    return this.#now({ kind: "skills" });
  }

  /**
   * Every sign-in account's folder, for each live agent whose effective credential is the account, and no manager (spec
   * §7.3, CPO): `rw` on a ChatGPT account's (`/accounts/chatgpt/<account>`), `r` on a Google account's
   * (`/accounts/antigravity/<account>`). An account folder no credential names gets an empty list. One that
   * is refused skips no other. After an effective-config change, an org change, a Google sign-in and at boot.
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
   * Whether a project's or Everyone's folder is at this path, above it or below it. Nothing of an agent's may be written
   * there. The `shared` job, which puts it back, is then in the queue.
   */
  async hasSharedFolder(path: string): Promise<boolean> {
    const found = await this.d.drive.find([...(await this.#sharedIds())]);
    const there = [...found.values()].find((e) => within(e.path, path) || within(path, e.path));
    if (there) this.#misplaced(there.path, there.id);
    return there !== undefined;
  }

  /**
   * A start wrote the list of one of the agent's generated files, and the drive answered with this id. Whether that is in
   * a shared folder: the list is then removed. If this fails, the agent's lists are written again, which looks again;
   * without an answer as `rewriteUnanswered` does, because the removal may still land.
   */
  async listReachedShared(agentId: string, id: string): Promise<boolean> {
    try {
      return await this.#takeOut([id]);
    } catch (err) {
      this.#checkLater(agentId, [id]);
      if (noAnswer(err)) void this.rewriteUnanswered(agentId);
      else void this.attempt([{ kind: "agent", agentId }]);
      throw err;
    }
  }

  /**
   * After a restore in the shared folder at `place`, however it ended: files in a shared folder always have that folder's
   * access (projects spec §2.3), and a restore can give one a list of its own. Never rejects: what fails is left to the
   * folder's job. With `mayLand` the restore may still be carried out, so the job runs again as after a list write without
   * an answer. Not in the queue, so that the list goes at once.
   */
  async clearRestored(place: string, { mayLand }: { mayLand: boolean }): Promise<void> {
    let job: WriteJob | undefined;
    try {
      job = await this.#jobAt(place);
      if (!job) return;
      if (mayLand) {
        this.#unsettle(job);
        this.#keep(job);
      }
      await this.#clearFiles(place);
    } catch (err) {
      this.#log.error({ err, place }, "Removing the lists of restored files failed");
      if (job) this.#keep(job);
    }
  }

  /**
   * The boot reconcile: the admin-only roots, Everyone, every project, then every agent's folder. It rejects at the
   * first failure, except these, which are retried: a project's, and Everyone's folder that can't be put at its place
   * (`NotAtPlaceError`). A write from before the restart may still land, so each list is written again a minute later,
   * which nobody waits for. The roots' lists are never anything but empty.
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
      this.#starting = true;
      const shared = await this.#run({ kind: "shared" }).finally(() => {
        this.#starting = false;
      });
      const goesOn = (err: unknown) =>
        err instanceof NotAtPlaceError || err instanceof FileListsError;
      if (shared.error !== undefined && !goesOn(shared.error)) throw shared.error;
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
        let parts: WriteJob[];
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
  ): Promise<WriteJob[]> {
    if (job.kind === "reports")
      return (await this.#below(job.agentId)).map((agentId) => ({ kind: "agent", agentId }));
    const rows = await this.d.db
      .select({ folder: projects.folder })
      .from(projects)
      .where(
        job.kind === "project" ? eq(projects.id, job.projectId) : isNull(projects.deleteStartedAt),
      )
      .orderBy(asc(projects.folder));
    const folders = rows.map(({ folder }) => ({ kind: "folder", folder }) as const);
    return job.kind === "project" ? folders : [{ kind: "everyone" }, ...folders];
  }

  /**
   * One job after the other. A failure skips only its own job; once the drive doesn't answer, the rest goes to the
   * retry untried. `errors` has each job's failure at its index; `error` is the first.
   */
  async #each(parts: WriteJob[]): Promise<Outcome & { errors: Record<number, unknown> }> {
    const errors: Record<number, unknown> = {};
    let error: unknown;
    let wrote = false;
    for (const [i, part] of parts.entries()) {
      const one = await this.#one(part);
      wrote ||= one.wrote;
      if (one.error !== undefined) {
        errors[i] = one.error;
        error ??= one.error;
      }
      if (one.silent) {
        for (const rest of parts.slice(i + 1)) this.#keep(rest);
        return { error, errors, wrote, silent: true };
      }
    }
    return { error, errors, wrote, silent: false };
  }

  async #one(job: WriteJob): Promise<Outcome> {
    try {
      await this.#settling(job, () => this.#write(job));
      // After the list is settled: a file that keeps its list holds up no delete (`whenSettled`).
      if (job.kind === "everyone") await this.#clearInJob(EVERYONE);
      if (job.kind === "folder") await this.#clearInJob(projectFolder(job.folder));
      this.#clear(job);
      return { silent: false, wrote: true };
    } catch (err) {
      return this.#fail(job, err);
    }
  }

  #write(job: WriteJob): Promise<void> {
    switch (job.kind) {
      case "agent":
        return this.#agent(job.agentId);
      case "everyone":
        return this.#everyone();
      case "folder":
        return this.#project(job.folder);
      case "skills":
        return this.#skills();
      case "accounts":
        return this.#accounts();
    }
  }

  #fail(job: Job, err: unknown): Outcome {
    // A blocked folder has its own line in the log, once.
    if (!(err instanceof FolderBlockedError))
      this.#log.error({ err, job }, this.#failure(job, err));
    this.#keep(job);
    return { error: err, silent: noAnswer(err), wrote: false };
  }

  #failure(job: Job, err: unknown): string {
    const failed = this.#guardErrors.get(err as object);
    if (!failed) return "Writing the drive's lists failed";
    const { guard, link } = failed;
    const stops = this.#starting && job.kind === "everyone";
    if (link) {
      const why = `${guard} is a link, and Brownie needs a folder there.`;
      return stops
        ? `Brownie can't start: ${why} Remove the link, then start Brownie again.`
        : `${why} Remove the link. Brownie keeps trying.`;
    }
    const why = `drive refused to close ${guard}, a folder Brownie keeps there. Check that Brownie has admin access to the drive`;
    return stops
      ? `Brownie can't start: the ${why}, then start it again.`
      : `The ${why}. Brownie keeps trying.`;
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
      void this.#background(() => this.#retryPass());
    }, this.#retryMs);
    this.#retry.unref();
  }

  /**
   * Every failed job once, up to the first that the drive doesn't answer. After one whose late write may land through a
   * link, every project and Everyone gets its own list again, once in a pass. That doesn't count as something that
   * worked: the next pass would come after a second each time.
   */
  async #retryPass(): Promise<void> {
    this.#retrying = true;
    try {
      let wrote = false;
      let shared = false;
      for (const [key, job] of [...this.#failed]) {
        if (this.#stopped) return;
        // A job earlier in this pass did it.
        if (!this.#failed.has(key)) continue;
        const r = await this.#run(job);
        wrote ||= r.wrote;
        if (r.silent) break;
        if (shared || !this.#failed.has(key) || !this.#unsettled.get(key)?.link) continue;
        if (this.#stopped) return;
        shared = true;
        if ((await this.#run({ kind: "shared" })).silent) break;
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

  /** A job that never rejects: nobody has to wait for it, so nothing it throws may be left unhandled. */
  async #background(fn: () => Promise<unknown>): Promise<void> {
    try {
      await this.#serial(fn);
    } catch (err) {
      this.#log.error({ err }, "Writing the drive's lists failed");
    }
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
      this.#wake();
      // A late write may have reached a folder that has left that path since. If a project has it, this puts it right.
      this.#keep({ kind: "shared" });
      return out;
    }
    u.timer = setTimeout(() => {
      u.timer = undefined;
      u.last = true;
      this.#due.add(job);
      void this.#background(() => this.#second(job));
    }, SETTLE_MS);
    u.timer.unref();
    return out;
  }

  /** An earlier write of the job's lists may still land: the minute starts with the next one that works. */
  #unsettle(job: WriteJob): void {
    const key = keyOf(job);
    const before = this.#unsettled.get(key);
    clearTimeout(before?.timer);
    this.#unsettled.set(key, { link: before?.link });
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
    const { db } = this.d;
    /** Every project folder it wrote or tried to write, and those whose last write failed. */
    const touched = new Set<string>();
    const broken = new Set<string>();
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
        step(() => this.#settling({ kind: "folder", folder }, () => this.#create(folder))),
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

  async #create(folder: string): Promise<{ folderId: string }> {
    const place = projectFolder(folder);
    const taken = () => new DriveError(409, "taken", "The drive already has this folder.");
    if (await this.isTaken(folder)) throw taken();
    const folderId = await this.#emptyFolder(place);
    if (folderId === undefined) throw taken();
    await this.#turnHistoryOn(place, folderId);
    return { folderId };
  }

  async #agent(agentId: string): Promise<void> {
    const [row] = await this.#rows(eq(agents.id, agentId));
    if (row && row.kind !== "session" && !row.gone) await this.#writeAgent(row);
    else await this.#checkWritten(agentId);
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
    try {
      await this.#writeAgentLists(row);
    } catch (err) {
      // Those written before the failure are looked at now, unless the drive doesn't answer: then by the retry.
      if (!noAnswer(err)) await this.#checkWritten(row.id);
      throw err;
    }
    await this.#checkWritten(row.id);
  }

  async #writeAgentLists(row: AgentAclRow & { ref: string } & Partial<Gone>): Promise<void> {
    const { db } = this.d;
    const own = agentFolder(row.ref);
    const drive = this.d.drive.within([own]);
    const entries = await this.#entries(row);
    const shared = await this.#sharedIds();
    let id = "";
    const set = async () => {
      ({ id } = await drive.setAcl(own, entries));
    };
    if (!(await this.#allowed(row.id, own, set))) return;
    if (shared.has(id)) return this.#reachedAnother(own, id);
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
        agyHomeFolder(row.ref, session),
      ]) {
        let files: string[] = [];
        await this.#configAllowed(row.id, folder, async () => {
          // Only the folders a start made: `DrivePrepare` creates the harness's own with history off, and
          // `setAnchor` would create the other harnesses' folders as empty ones. The token decides about a link: one
          // that stays in the agent's folder is set as a folder is, unless it leads to a shared folder. One without a
          // known target is skipped.
          const there = await drive.stat(folder);
          if (there?.kind !== "dir" && there?.kind !== "link") return;
          if (this.#isShared(there, shared)) return;
          if (there.kind === "link") {
            if (there.linkTarget === null) return;
            const target = posix.resolve(posix.dirname(folder), there.linkTarget);
            if (within(target, own) && (await this.hasSharedFolder(target))) return;
          }
          await drive.setAnchor(folder, "off");
          files = await this.#generatedFiles(row.ref, folder, shared);
        });
        for (const file of files)
          await this.#configAllowed(row.id, file, async () =>
            this.#checkLater(row.id, [(await drive.setAcl(file, generated)).id]),
          );
      }
  }

  #checkLater(agentId: string, ids: string[]): void {
    this.#unchecked.set(agentId, new Set([...(this.#unchecked.get(agentId) ?? []), ...ids]));
  }

  /** No list of the agent's generated files stays in a shared folder (`#takeOut`). What fails is left to its next job. */
  async #checkWritten(agentId: string): Promise<void> {
    const ids = [...(this.#unchecked.get(agentId) ?? [])];
    this.#unchecked.delete(agentId);
    try {
      await this.#takeOut(ids);
    } catch (err) {
      this.#checkLater(agentId, ids);
      throw err;
    }
  }

  /**
   * Those of `ids` that are in a shared folder lose their list, so they have that folder's access again (projects spec
   * §2.3: no file in one has a list of its own). `/shared` itself, what is directly in it and the guards must always have
   * a list: theirs is emptied, never removed. A removal goes by path, so the path is checked right before it, and each id
   * is looked up again after it. In an agent's folder it uses a token for that folder. One that is refused skips no
   * other. Answers whether there was any.
   *
   * With `restored`, it is about files only (`#clearFiles`): a restore can give one a list of its own, so this is
   * ordinary, and nothing else is written. Each with a token for the shared folder it is in now.
   */
  async #takeOut(ids: string[], { restored = false } = {}): Promise<boolean> {
    if (ids.length === 0) return false;
    const { drive } = this.d;
    const shared = await this.#sharedIds();
    let reached = false;
    let failed: { err: unknown } | undefined;
    /** Each id still to look up, and its last try. `done`: it needs no other at that path. */
    type Tried = { path: string; done: boolean };
    let left = new Map<string, Tried | undefined>(ids.map((id) => [id, undefined]));
    for (let tries = 0; left.size > 0; tries++) {
      const found = await drive.find([...left.keys(), ...shared]);
      const folders = [...shared].flatMap((id) => found.get(id)?.path ?? []);
      const next = new Map<string, Tried | undefined>();
      for (const [id, last] of left) {
        const path = found.get(id)?.path;
        if (path === undefined || (last?.done && path === last.path)) continue;
        if (![SHARED, ...folders].some((folder) => within(path, folder))) continue;
        reached = true;
        // A shared folder has a list of its own, and would lose its id without one.
        if (shared.has(id)) {
          if (!restored) this.#reachedAnother(path, id);
          continue;
        }
        if (tries === TRIES) throw new Error(`The list of ${path} couldn't be removed.`);
        try {
          const there = await drive.stat(path);
          if (there?.kind === "link" || there?.id !== id) {
            next.set(id, undefined);
            continue;
          }
          // Also a folder that no project has yet, which `shared` doesn't name.
          const keepsList =
            path === SHARED ||
            path.lastIndexOf("/") === SHARED.length ||
            isGuardPath(path) ||
            folders.some((folder) => path === guardOf(folder));
          // A guard that is a file keeps its empty list.
          if (restored && (there.kind !== "file" || keepsList)) continue;
          const folder = restored
            ? path.split("/").slice(0, 3).join("/")
            : path.startsWith("/agents/")
              ? agentFolderOf(path)
              : undefined;
          const own = folder ? drive.within([folder]) : drive;
          const removed = keepsList
            ? (await own.setAcl(path, [])).id === id
            : await own.removeAcl(path);
          // No list there: something else may have been at the path just then, so it is tried once more.
          next.set(id, { path, done: removed || last?.path === path });
          if (!removed || restored) continue;
          this.#log.error(
            { path, id },
            "A generated file's list was written in a shared folder: removed it",
          );
          this.#queueShared();
        } catch (err) {
          if (noAnswer(err)) throw err;
          failed ??= { err };
        }
      }
      left = next;
    }
    if (failed) throw failed.err;
    return reached;
  }

  /**
   * Runs `set` for one path in the agent's folder. False when the drive refused it (or answered with one of `skipped`):
   * it's logged, and the next sync writes it. Any other failure, a drive that doesn't answer among them, is thrown.
   */
  async #allowed(
    agent: string,
    path: string,
    set: () => Promise<unknown>,
    skipped: readonly number[] = [],
  ): Promise<boolean> {
    try {
      await set();
      return true;
    } catch (err) {
      if (!(err instanceof DriveError)) throw err;
      if (!isOutsideFolder(err) && !skipped.includes(err.status)) throw err;
      const { code } = err;
      this.#log.warn({ err, agent, path, code }, "the lists of an agent's folder weren't written");
      return false;
    }
  }

  /**
   * `#allowed` for a config folder or a generated file in it: the drive's answers about the path itself (400, 404, 409)
   * are skipped too.
   */
  #configAllowed(agent: string, path: string, set: () => Promise<unknown>): Promise<boolean> {
    return this.#allowed(agent, path, set, [400, 404, 409]);
  }

  /**
   * The files Brownie generated in one config folder of the agent (`isGeneratedFile`): the folder's own files, and
   * those in the folders that hold some (`holdsGeneratedFiles`). A link never counts, and nothing else is walked
   * (transcripts live here).
   * No file inside a shared folder counts: those get no list of their own (projects spec §2.3).
   */
  async #generatedFiles(ref: string, folder: string, shared: Set<string>): Promise<string[]> {
    const base = agentFolder(ref);
    const out: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      for (const e of await this.d.drive.list(dir)) {
        const rel = e.path.slice(base.length + 1);
        if (e.kind === "file" && isGeneratedFile(rel)) out.push(e.path);
        else if (e.kind === "dir" && holdsGeneratedFiles(rel) && !this.#isShared(e, shared))
          await walk(e.path);
      }
    };
    await walk(folder);
    return out;
  }

  /** The ids of every project's folder and Everyone's. */
  async #sharedIds(): Promise<Set<string>> {
    const rows = await this.d.db.select({ id: projects.folderId }).from(projects);
    return new Set(
      [...rows.map((r) => r.id), await this.#everyoneId()].filter((id) => id !== null),
    );
  }

  /** This is a project's or Everyone's folder, where none belongs. */
  #isShared(e: DriveEntry, shared: Set<string>): boolean {
    if (e.id === null || !shared.has(e.id)) return false;
    this.#misplaced(e.path, e.id);
    return true;
  }

  async #everyoneId(): Promise<string | null> {
    const [row] = await this.d.db.select({ id: teamSettings.everyoneFolderId }).from(teamSettings);
    return row?.id ?? null;
  }

  // mindmount allows at most 1000 entries per ACL, and nothing here enforces it: above 1000 live agents Everyone's write
  // fails. After a change the failure is logged and retried; at boot `syncAll` rejects with it, so boot fails.
  async #everyone(): Promise<void> {
    const live = await this.#liveRows();
    return this.#sharedFolder({
      job: { kind: "everyone" },
      project: EVERYONE_NAMED,
      place: EVERYONE,
      id: await this.#everyoneId(),
      entries: live.map((r) => entry(r, true)),
      store: (id) => this.d.db.update(teamSettings).set({ everyoneFolderId: id }),
    });
  }

  async #clearInJob(place: string): Promise<void> {
    try {
      await this.#clearFiles(place);
    } catch (err) {
      throw new FileListsError(`The lists of files in ${place} weren't removed.`, { cause: err });
    }
  }

  /**
   * Removes the own list of every file in the shared folder that the log has a row about a list for: all rows the first
   * time after a start, then those that no cleanup has handled. The folder itself and its guard keep theirs.
   */
  async #clearFiles(place: string): Promise<void> {
    const before = this.#cleared.get(place);
    const from = before ? before.newest - ROWS_AGAIN : 0;
    let newest = before?.newest ?? 0;
    const read: number[] = [];
    const ids = new Set<string>();
    let cursor: number | undefined;
    do {
      const o = { recursive: true, op: "acl", cursor };
      const page = await this.d.drive.changes(place, o);
      for (const c of page.changes) {
        newest = Math.max(newest, c.id);
        if (c.id <= from) continue;
        read.push(c.id);
        if (before?.handled.has(c.id)) continue;
        if (c.path !== place && c.path !== guardOf(place)) ids.add(c.fileId);
      }
      cursor = page.next;
    } while (cursor !== undefined && cursor > from);
    await this.#takeOut([...ids], { restored: true });
    // Another cleanup of this folder may have ended meanwhile: what each handled stays handled.
    const now = this.#cleared.get(place);
    const last = Math.max(newest, now?.newest ?? 0);
    const handled = [...(now?.handled ?? []), ...read].filter((id) => id > last - ROWS_AGAIN);
    this.#cleared.set(place, { newest: last, handled: new Set(handled) });
  }

  /**
   * The list of the project that has this folder (projects spec §2.1); nobody when it is archived. A project whose delete
   * has started never gets its folder made again. Without a project, or with that one, nobody stays on the list of what
   * is there: an earlier write may have put somebody on it.
   */
  async #project(folder: string, o: { without?: string[]; empty?: boolean } = {}): Promise<void> {
    const { db, drive } = this.d;
    const place = projectFolder(folder);
    const [row] = await db.select().from(projects).where(eq(projects.folder, folder));
    // The project that was blocked is gone or being deleted: its list is never written again.
    const key = keyOf({ kind: "folder", folder });
    if (this.#blockedIds.get(key)?.id !== row?.id || row?.deleteStartedAt) this.#setBlocked(key);
    if (!row || row.deleteStartedAt) {
      // Once it is settled, the delete may be removing the folder: a write would bring it back.
      if (row && !this.#unsettled.has(key)) return;
      const there = await drive.stat(place);
      if (there) await this.#close(place, there, await this.#ownerOf(there.id));
      return;
    }
    const subjects =
      o.empty || row.archivedAt ? [] : await projectSubjects(db, row.id, { without: o.without });
    return this.#sharedFolder({
      job: { kind: "folder", folder },
      project: { id: row.id, name: row.name },
      place,
      id: row.folderId,
      entries: subjects.map((s) => entry(s, true)),
      // Nobody changed the project, so its `updated_at` stays.
      store: (id) =>
        db
          .update(projects)
          .set({ folderId: id, updatedAt: sql`${projects.updatedAt}` })
          .where(eq(projects.id, row.id)),
    });
  }

  /**
   * Writes the folder's list at its place, and nowhere else (projects spec §2.3), after putting the folder there if it
   * isn't. Up to `TRIES` times; without an answer, or when trying again can't help, it ends at once. A job that couldn't
   * put it there empties its list where it is.
   */
  async #sharedFolder(f: SharedFolder): Promise<void> {
    for (let tries = 1; ; tries++) {
      try {
        await this.#atPlace(f);
        this.#setBlocked(keyOf(f.job));
        return;
      } catch (err) {
        if (noAnswer(err)) throw err;
        if (tries < TRIES && !(err instanceof NotAtPlaceError && !err.again)) continue;
        // A blocked folder's is emptied already, and has its own line in the log.
        if (err instanceof FolderBlockedError) this.#setBlocked(keyOf(f.job), f.project.id, err);
        else {
          const { path, open } = await this.#closeAway(f);
          if (path && !open)
            this.#logAway(
              [f.place, path].join("\n"),
              { project: f.project, expectedPath: f.place, folder: { id: f.id, path } },
              `A shared folder isn't at its place, and Brownie couldn't put it there. ${CLOSED}`,
            );
        }
        throw err;
      }
    }
  }

  /** The job's folder is blocked, whose it is and why; without these it isn't. */
  #setBlocked(key: string, id?: string, error?: FolderBlockedError): void {
    const before = this.#blockedIds.get(key)?.id;
    if (id !== undefined && error) this.#blockedIds.set(key, { id, error });
    else this.#blockedIds.delete(key);
    if (before === id) return;
    this.#wake();
    for (const changed of [before, id]) {
      if (changed === undefined) continue;
      if (this.#untold) this.#untold.add(changed);
      else this.#tellBlocked(changed);
    }
  }

  #tellBlocked(id: string): void {
    // The job's outcome is the drive's, whatever the listener does.
    try {
      this.d.blockedChanged?.(id);
    } catch (err) {
      this.#log.error({ err, id }, "Telling that a shared folder's state changed failed");
    }
  }

  async #atPlace(f: SharedFolder): Promise<void> {
    const { drive } = this.d;
    if (!isFolder(await drive.stat(f.place), f.id)) {
      await this.#putAtPlace(f);
      // A list goes to whatever is at the path, so only the id says that the folder is there.
      if (!isFolder(await drive.stat(f.place), f.id))
        throw new NotAtPlaceError("The folder isn't at its place.", true);
    }
    if (!this.#historyOn.has(f.id as string)) await this.#turnHistoryOn(f.place, f.id as string);
    // No agent is ever on the list of a shared folder without its guard.
    if (f.entries.length > 0) await this.#guard(f.place);
    const { id } = await drive.setAcl(f.place, f.entries);
    if (id === f.id) return;
    this.#reachedAnother(f.place, id);
    throw new NotAtPlaceError("The list was written on another folder.", false);
  }

  /**
   * Closes the guard of a shared folder or a ChatGPT account's, and makes it if it isn't there. A file or a
   * folder with contents that already has its name is closed as it is, and does the same.
   */
  async #guard(place: string): Promise<void> {
    const { drive } = this.d;
    const guard = guardOf(place);
    // A list written on a link would go to what it links to.
    if ((await drive.stat(guard))?.kind === "link") {
      const err = new GuardLinkError(`${guard} is a link.`);
      this.#guardErrors.set(err, { guard, link: true });
      throw err;
    }
    try {
      await drive.setAcl(guard, []);
    } catch (err) {
      if (err instanceof DriveError && !noAnswer(err))
        this.#guardErrors.set(err, { guard, link: false });
      throw err;
    }
  }

  /** Something is in the folder besides its guard. A guard is an empty folder, so one that holds something counts. */
  async #holdsSomething(place: string): Promise<boolean> {
    const { drive } = this.d;
    for (const e of await drive.list(place))
      if (e.path !== guardOf(place) || e.kind !== "dir" || (await drive.list(e.path)).length > 0)
        return true;
    return false;
  }

  async #turnHistoryOn(place: string, id: string): Promise<void> {
    await this.d.drive.setAnchor(place, "on");
    this.#historyOn.add(id);
  }

  /** The folder isn't at its place: moves it back if nothing is there, or makes it again if it is gone. */
  async #putAtPlace(f: SharedFolder): Promise<void> {
    const { drive } = this.d;
    const real = f.id === null ? undefined : (await drive.find([f.id])).get(f.id);
    const there = await drive.stat(f.place);
    if (isFolder(there, f.id)) return;
    if (!real) return this.#make(f, there);
    if (there) throw await this.#blocked(f, there, real);
    this.#historyOn.delete(f.id as string);
    try {
      await drive.move(real.path, f.place);
    } catch (err) {
      if (noAnswer(err) || !(err instanceof DriveError)) throw err;
      throw new NotAtPlaceError("The drive refused to move a folder to its place.", true, {
        cause: err,
      });
    }
    // The move went by path, so only the id says what is there now.
    if (isFolder(await drive.stat(f.place), f.id))
      this.#log.warn(
        { project: f.project, from: real.path, to: f.place },
        "A shared folder wasn't at its place: moved it back",
      );
  }

  /** Makes the folder of a project that has none on the drive, or uses an empty one of nobody's that is `there`. */
  async #make(f: SharedFolder, there: DriveEntry | undefined): Promise<void> {
    const { drive } = this.d;
    if (there && (there.kind !== "dir" || (await this.#ownerOf(there.id))))
      throw await this.#blocked(f, there);
    const id = await this.#emptyFolder(f.place);
    if (id === undefined) {
      const now = await drive.stat(f.place);
      if (now) throw await this.#blocked(f, now);
      throw new NotAtPlaceError("The folder left its place while it was being made.", true);
    }
    await this.#turnHistoryOn(f.place, id);
    await f.store(id);
    if (f.id !== null)
      this.#log.warn(
        { project: f.project, folder: f.place },
        there
          ? "A shared folder was gone: the empty one at its place is used from now on"
          : "A shared folder was gone: made it again",
      );
    f.id = id;
  }

  /**
   * An empty list at the place, on the folder that is there or on a new one, and its guard. Its id, or nothing when it
   * isn't empty, is somebody's, or isn't what is at the place. The list goes before the look inside, so no agent can add
   * to it after that.
   */
  async #emptyFolder(place: string): Promise<string | undefined> {
    const { drive } = this.d;
    const { id } = await drive.setAcl(place, []);
    const owned = await this.#ownerOf(id);
    if (owned) this.#reachedAnother(place, id);
    if (owned || (await this.#holdsSomething(place))) return undefined;
    await this.#guard(place);
    // Looked up last, so it was this folder that was looked into and got the guard.
    return isFolder(await drive.stat(place), id) ? id : undefined;
  }

  /**
   * Something else is at the folder's place, where it stays. Both lists are emptied, and the log says once what is
   * where.
   */
  async #blocked(
    f: SharedFolder,
    there: DriveEntry,
    real?: DriveEntry,
  ): Promise<FolderBlockedError> {
    const unsettled = this.#unsettled.get(keyOf(f.job));
    if (unsettled && there.kind === "link") unsettled.link = true;
    const owner = await this.#ownerOf(there.id);
    const id = await this.#close(f.place, there, owner);
    const away = await this.#closeAway(f, real);
    const path = away.path ?? (f.id === null ? "not made yet" : "gone");
    const closed = away.path !== undefined && !away.open;
    const whose = f.project === EVERYONE_NAMED ? "Everyone" : "this project";
    this.#logAway(
      [f.place, there.kind, id, path, closed].join("\n"),
      {
        project: f.project,
        expectedPath: f.place,
        there: { kind: there.kind, id, ...(owner && { owner: owner.project }) },
        folder: { id: f.id, path },
      },
      `Something else is at the place of a shared folder. Agents can't be removed from ${whose} until this is sorted out.${closed ? ` ${CLOSED}` : ""}`,
    );
    return new FolderBlockedError(f.place, away.open);
  }

  #logAway(key: string, o: object, msg: string): void {
    if (this.#awayLogged.has(key)) return;
    this.#awayLogged.add(key);
    this.#log.error(o, msg);
  }

  /**
   * The folder can't be put at its place: nobody stays on its list, wherever it is. An empty list gives nobody access,
   * whatever it reaches, so this one may be written outside the place. It throws only when the drive doesn't answer.
   * Answers where the folder is, if it is anywhere, and whether somebody may still be on its list. `seen`: where it was
   * found before.
   */
  async #closeAway(f: SharedFolder, seen?: DriveEntry): Promise<{ path?: string; open: boolean }> {
    const { drive } = this.d;
    if (f.id === null) return { open: false };
    let path = seen?.path;
    try {
      path = (await drive.find([f.id])).get(f.id)?.path;
      if (path === undefined) return { open: false };
      // A list written on a link would go to what it links to.
      if (path === f.place || !isFolder(await drive.stat(path), f.id)) return { path, open: true };
      const { id } = await this.#emptyAway(path);
      if (id === f.id) return { path, open: false };
      this.#reachedAnother(path, id);
    } catch (err) {
      if (noAnswer(err)) throw err;
      this.#log.error({ err, project: f.project, path }, "Emptying a shared folder's list failed");
    }
    return { path, open: path !== undefined };
  }

  /** Without an answer it may still land. At another shared folder's place, that one's list is then written again. */
  async #emptyAway(path: string): Promise<{ id: string }> {
    try {
      return await this.d.drive.setAcl(path, []);
    } catch (err) {
      const job = noAnswer(err) && (await this.#jobAt(path));
      if (job) {
        this.#unsettle(job);
        this.#keep(job);
      }
      throw err;
    }
  }

  /** The job of the project or Everyone whose folder belongs at this path. */
  async #jobAt(path: string): Promise<WriteJob | undefined> {
    if (path === EVERYONE) return { kind: "everyone" };
    const rows = await this.d.db.select({ folder: projects.folder }).from(projects);
    const row = rows.find(({ folder }) => projectFolder(folder) === path);
    return row && { kind: "folder", folder: row.folder };
  }

  /**
   * Nobody stays on the list of what is at the place and isn't the folder, also when it is another project's folder or
   * Everyone's. That one's own job is tried again: it goes home if its place is free, and gets its list back there.
   * Answers the id of what is there.
   */
  async #close(place: string, there: DriveEntry, owner?: Owner): Promise<string | null> {
    // Before the call: one without an answer may empty the list all the same.
    if (owner && !owner.deleting) this.#keep(owner.job);
    // A list written on a link would go to what it links to.
    if (there.kind === "link") return there.id;
    const { id } = await this.d.drive.setAcl(place, []);
    if (id !== there.id && (await this.#ownerOf(id))) this.#reachedAnother(place, id);
    return id;
  }

  /** Another folder got a list: every project and Everyone gets its own again, right after this job. */
  #reachedAnother(place: string, id: string): void {
    this.#log.error({ place, id }, "A list was written on another folder");
    this.#queueShared();
  }

  /** A shared folder is where an agent's files belong: nothing is written there, and it is put back right after. */
  #misplaced(path: string, id: string | null): void {
    this.#log.error({ path, id }, "A shared folder is among an agent's files");
    this.#queueShared();
  }

  #queueShared(): void {
    if (this.#sharedQueued) return;
    this.#sharedQueued = true;
    void this.#background(async () => {
      this.#sharedQueued = false;
      if (!this.#stopped) await this.#run({ kind: "shared" });
    });
  }

  /** Whose folder has this id. */
  async #ownerOf(id: string | null): Promise<Owner | undefined> {
    if (id === null) return undefined;
    if ((await this.#everyoneId()) === id)
      return { job: { kind: "everyone" }, project: EVERYONE_NAMED, deleting: false };
    const [row] = await this.d.db.select().from(projects).where(eq(projects.folderId, id));
    return (
      row && {
        job: { kind: "folder", folder: row.folder },
        project: { id: row.id, name: row.name },
        deleting: row.deleteStartedAt !== null,
      }
    );
  }

  async #skills(): Promise<void> {
    const { drive, skillCarriers } = this.d;
    if (!skillCarriers) return;
    const live = new Map((await this.#liveRows()).map((r) => [r.ref, r]));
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
    const { accountCarriers, googleCarriers, onAccountsSynced } = this.d;
    const failed: unknown[] = [];
    const log = (err: unknown) =>
      this.#log.error({ err }, this.#failure({ kind: "accounts" }, err));
    const lists = async (write: Promise<void>) => {
      await write.catch((err) => {
        if (noAnswer(err)) throw err;
        failed.push(err);
      });
    };
    try {
      await lists(this.#accountLists("chatgpt", accountCarriers, accountFolder, true, failed));
      await lists(
        this.#accountLists("antigravity", googleCarriers, agyAccountFolder, false, failed),
      );
    } catch (err) {
      // The drive doesn't answer: the job fails with this one, so the refused ones are logged here.
      for (const e of failed) log(e);
      throw err;
    }
    onAccountsSynced?.();
    if (failed.length === 0) return;
    // The job fails with the first, which `#fail` logs.
    for (const e of failed.slice(1)) log(e);
    throw failed[0];
  }

  /**
   * The lists of one kind of account; `write`: its agents write there. What an account's folder was refused goes to
   * `failed`, so it skips no other.
   */
  async #accountLists(
    root: "chatgpt" | "antigravity",
    carriersOf: (() => Promise<AccountCarrier[] | null>) | undefined,
    folderOf: (accountKey: string) => string,
    write: boolean,
    failed: unknown[],
  ): Promise<void> {
    const { drive } = this.d;
    const carriers = await carriersOf?.();
    if (!carriers) return;
    const live = new Map((await this.#liveRows()).map((r) => [r.id, r]));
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
      try {
        // No agent is ever on a list that lets it write in an account's folder without that folder's guard.
        if (write && subjects.length > 0) await this.#guard(folder);
        await drive.setAcl(
          folder,
          subjects.sort((a, b) => (a.principal < b.principal ? -1 : 1)),
        );
      } catch (err) {
        if (noAnswer(err)) throw err;
        failed.push(err);
      }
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

  /** Every agent that gets access; sessions have none of their own. */
  async #liveRows() {
    return (await this.#rows(and(liveAgent, ne(agents.kind, "session")))).filter((r) => r.live);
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
    const disabled = await agentsOfDisabledOwners(this.d.db);
    return rows.map((r) => ({
      id: r.id,
      ref: r.ref,
      kind: r.kind,
      generation: r.generation,
      live: r.archivedAt === null && r.terminatedAt === null && !disabled.has(r.id),
      gone: r.workspaceDeletedAt !== null || r.deletedAt !== null,
    }));
  }
}
