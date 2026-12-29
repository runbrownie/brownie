import { type Db, schema } from "@brownie/db";
import { type Actor, type FileCount, type Project, typedNameMatches } from "@brownie/shared";
import { and, eq, isNotNull, ne } from "drizzle-orm";
import { z } from "zod";
import { type AclSync, isFolder } from "../drive/acl-sync.ts";
import {
  type CallOptions,
  type DriveClient,
  type DriveEntry,
  DriveError,
  mayLand,
} from "../drive/client.ts";
import { isGuardPath, projectFolder } from "../drive/layout.ts";
import type { FormService } from "../forms/form-service.ts";
import { orAborted } from "../or-aborted.ts";
import {
  countFailed,
  deleteFailed,
  projectDeleting,
  projectNameMismatch,
  projectNotArchived,
  projectNotFound,
} from "./project-errors.ts";
import type { ProjectService } from "./project-service.ts";
import type { ProjectWrites } from "./project-writes.ts";

const { principals, projects, teamSettings } = schema;

type Row = typeof projects.$inferSelect;

/** The limit of one call that changes something. A look has its client's own. */
const CHANGE_TIMEOUT_MS = 2 * 60_000;
/** How long a delete waits for changes from before it. */
const WAIT_MS = 5 * 60_000;
/** The waits before a pass that failed is tried again. For opening a request again, the last one repeats. */
const RETRY_MS = [1000, 2000, 4000, 8000];
/** How long a call without a clear answer may still be carried out. */
const LAND_MS = 60_000;
/** The most files one look answers. */
const COUNT_MAX = 1000;

/** One delete that runs. `step`: what it does now, for the log. */
type Run = {
  id: string;
  place: string;
  /** The folder's id on the drive. It doesn't change any more: nothing makes the folder of a marked project again. */
  folderId: string | null;
  /** Who it is done for: the principal's id, and the ref. */
  person: string;
  by: string;
  /** The request to delete it that was approved, if one was. */
  requestId: string | undefined;
  /** How many files it had, when that is known. */
  files: FileCount | null;
  startedAt: Date;
  step: string;
  /** The ids of the folders of nobody's that were found at the place and logged. */
  nobodys: Set<string | null>;
};

/** What is at the project's place, or in its folder, isn't the project's to delete. Trying again doesn't help. */
class NotOursError extends Error {
  override name = "NotOursError";
  constructor(
    /** What is where, for the log. */
    readonly found: { expectedPath: string; there: object; folder: object },
  ) {
    super(`Something at ${found.expectedPath} isn't the project's.`);
  }
}

/** What a look at all files found, without what Brownie keeps in the folder. Null when the drive stopped early. */
const counted = (found: { paths: string[]; complete: boolean }): FileCount | null =>
  !found.complete && found.paths.length < COUNT_MAX
    ? null
    : { files: found.paths.filter((p) => !isGuardPath(p)).length, more: !found.complete };

const tooLarge = (err: unknown): boolean => err instanceof DriveError && err.code === "too_large";
const within = (p: string, dir: string): boolean => p === dir || p.startsWith(`${dir}/`);

/**
 * Deletes an archived project for good (projects spec §7). `start` marks it in one `AclSync.exclusive` job. The rest runs
 * on the server, outside the queue and the request, in steps that can all be repeated, with no lock and no transaction
 * held while it waits or calls the drive: it waits for earlier changes, removes the folder and its history, and removes
 * the row last. The row keeps the name and the folder taken, so it stays while a call may still land.
 *
 * What runs lives in memory: after a restart the project is marked and its delete doesn't run, so it can be started
 * again. Boot leaves every folder unsettled, and a delete waits for that, so a write from before the restart is over by
 * then too.
 */
export class ProjectDelete {
  /** Also a delete that has stopped and whose request isn't open again yet (`#reopenRequest`). */
  readonly #running = new Map<string, Pick<Run, "startedAt" | "by">>();
  /** What `stop` waits for. */
  readonly #runs = new Set<Promise<void>>();
  /**
   * The projects with a call of a delete that got no clear answer and may still land, each with a mark of the last
   * one. Kept until a delete of the project ends well.
   */
  readonly #landing = new Map<string, symbol>();
  readonly #stop = new AbortController();

  constructor(
    private readonly d: {
      db: Db;
      acl: Pick<AclSync, "exclusive" | "whenSettled">;
      writes: Pick<ProjectWrites, "quiet">;
      projects: Pick<ProjectService, "get">;
      /** The agents' requests to delete a project. */
      requests: Pick<
        FormService,
        "startApproving" | "clearApproving" | "settleDeleted" | "withdrawRestored"
      >;
      /** Makes the changes, as the person who deletes. */
      drive: Pick<DriveClient, "as">;
      /** Only looks. Its calls have a limit of their own, because some are made in the lists' queue. */
      looker: Pick<DriveClient, "stat" | "list" | "find" | "glob" | "lastChangeId">;
      log: { warn(o: object, msg: string): void; error(o: object, msg: string): void };
      /** This project's delete started or ended, well or not. */
      changed: (ids: string[]) => void;
    },
  ) {}

  /**
   * The delete of this project that runs now; `by` is a principal's ref. One that has stopped counts until the request
   * it came from is open again.
   */
  running(id: string): { startedAt: Date; by: string } | undefined {
    return this.#running.get(id);
  }

  /**
   * Answers once the delete is marked and running. If a step before that fails, nothing is marked. `requestId`: the
   * agent's request that `by` approves with it.
   */
  start(
    by: Actor,
    id: string,
    typedName: string,
    o: { requestId?: string } = {},
  ): Promise<Project> {
    const { db, acl, looker, requests, log } = this.d;
    return acl.exclusive(async (lists) => {
      this.#stop.signal.throwIfAborted();
      const project = await this.#stored(id);
      if (!project.archivedAt) {
        // The server stopped between the restore and this.
        if (o.requestId) await requests.withdrawRestored(project.id, null);
        throw projectNotArchived(project.name);
      }
      if (this.#running.has(project.id)) throw projectDeleting(project.name);
      if (!typedNameMatches(typedName, project.name)) throw projectNameMismatch();
      const [person] = await db
        .select({ id: principals.id })
        .from(principals)
        .where(eq(principals.ref, by.ref));
      if (!person) throw new Error("Who deletes the project wasn't found.");
      const place = projectFolder(project.folder);
      let files: FileCount | null = null;
      try {
        // Once it is marked its list isn't written any more, so a look proves that the drive answers.
        if (project.deleteStartedAt) await looker.stat(place);
        else {
          await lists.write(project.id);
          files = counted(await looker.glob(place, "**"));
        }
      } catch (err) {
        const told = deleteFailed(project, err);
        if (told !== err)
          log.warn({ err, project: project.id }, "Starting a project's delete failed");
        throw told;
      }
      const { folderId } = await this.#mark(project.id, typedName, o.requestId).catch(
        async (err) => {
          // It may be saved all the same, when only the answer was lost.
          if (o.requestId && !(await this.#reopened(project.id)))
            this.#reopenOutside(project.id, by.ref);
          throw err;
        },
      );

      const run: Run = {
        id: project.id,
        place,
        folderId,
        person: person.id,
        by: by.ref,
        requestId: o.requestId,
        files,
        startedAt: new Date(),
        step: "",
        nobodys: new Set(),
      };
      this.#running.set(run.id, run);
      this.#changed(run.id);
      try {
        // Before the run starts, which may remove the row.
        return await this.d.projects.get(run.id);
      } finally {
        this.#watch(this.#run(run));
      }
    });
  }

  /** `stop` waits for this one, which never rejects. */
  #watch(run: Promise<void>): void {
    const ended = run.finally(() => this.#runs.delete(ended));
    this.#runs.add(ended);
  }

  /** How many files an archived project has, without what Brownie keeps in the folder. */
  async countFiles(id: string): Promise<FileCount> {
    const { folder } = await this.#archived(id);
    try {
      const files = counted(await this.d.looker.glob(projectFolder(folder), "**"));
      if (!files) throw new DriveError(504, "incomplete", "The drive didn't count all files.");
      return files;
    } catch (err) {
      const told = countFailed(err);
      if (told !== err) this.d.log.warn({ err, project: id }, "Counting a project's files failed");
      throw told;
    }
  }

  /** The app's close: aborts what runs and waits for it to stop. None starts afterwards. */
  async stop(): Promise<void> {
    this.#stop.abort(new Error("Brownie is stopping."));
    await Promise.all(this.#runs);
  }

  async #stored(id: string): Promise<Row> {
    if (!z.guid().safeParse(id).success) throw projectNotFound();
    const [row] = await this.d.db.select().from(projects).where(eq(projects.id, id));
    if (!row) throw projectNotFound();
    return row;
  }

  async #archived(id: string): Promise<Row> {
    const row = await this.#stored(id);
    if (!row.archivedAt) throw projectNotArchived(row.name);
    return row;
  }

  /**
   * Saves that the delete has started, which is never taken back, and that the request is being approved. Its row is as
   * it is then.
   */
  #mark(id: string, typedName: string, requestId: string | undefined): Promise<Row> {
    return this.d.db.transaction(async (tx) => {
      const [row] = await tx.select().from(projects).where(eq(projects.id, id)).for("update");
      if (!row) throw projectNotFound();
      if (!row.archivedAt) throw projectNotArchived(row.name);
      if (!typedNameMatches(typedName, row.name)) throw projectNameMismatch();
      // The app may have stopped since the job began.
      this.#stop.signal.throwIfAborted();
      if (requestId) await this.d.requests.startApproving(tx, requestId, id);
      if (!row.deleteStartedAt)
        await tx.update(projects).set({ deleteStartedAt: new Date() }).where(eq(projects.id, id));
      return row;
    });
  }

  /** Never rejects. */
  async #run(run: Run): Promise<void> {
    const { log } = this.d;
    const { id } = run;
    /** Tells the agents that asked, once the project is gone. */
    let tell = async () => {};
    try {
      run.step = "waiting for earlier changes";
      await this.#earlierChanges(id);
      run.step = "deleting its folder";
      await this.#deleteFolder(run);
      run.step = "removing the project";
      tell = await this.#removeRow(run);
      this.#landing.delete(id);
    } catch (err) {
      const { step } = run;
      if (this.#stop.signal.aborted)
        log.warn({ project: id, step }, "Brownie stopped while it deleted a project");
      else {
        const found = err instanceof NotOursError ? err.found : {};
        log.error({ err, project: id, step, ...found }, "Deleting a project failed");
      }
      // Before it reads as stopped, so whoever sees that can approve or decline.
      if (run.requestId && !(await this.#reopened(id))) await this.#reopenRequest(id);
    }
    this.#ended(id);
    await tell();
  }

  #ended(id: string): void {
    this.#running.delete(id);
    this.#changed(id);
  }

  /** One try to open the approved request of a delete that has stopped. Whether it worked; never rejects. */
  async #reopened(id: string): Promise<boolean> {
    try {
      await this.d.requests.clearApproving(id);
      return true;
    } catch (err) {
      this.d.log.error({ err, project: id }, "Opening a request to delete a project again failed");
      return false;
    }
  }

  /**
   * After a first try that failed: tries again until one works or the app stops, and then the next boot does it. The
   * project stays in `#running` meanwhile, so no new approval's mark can be cleared. Never rejects.
   */
  async #reopenRequest(id: string): Promise<void> {
    for (let n = 0; ; n++) {
      try {
        await this.#wait(RETRY_MS[Math.min(n, RETRY_MS.length - 1)] as number);
      } catch {
        return;
      }
      if (await this.#reopened(id)) return;
    }
  }

  /** The same for a start that failed, which doesn't wait for it: a start is in the lists' queue. */
  #reopenOutside(id: string, by: string): void {
    this.#running.set(id, { startedAt: new Date(), by });
    this.#changed(id);
    this.#watch(this.#reopenRequest(id).then(() => this.#ended(id)));
  }

  /** Until no change from before the delete runs or may still land. */
  async #earlierChanges(id: string): Promise<void> {
    const limit = new AbortController();
    const timer = setTimeout(
      () => limit.abort(new Error("Earlier changes of the project didn't end in time.")),
      WAIT_MS,
    );
    const signal = AbortSignal.any([this.#stop.signal, limit.signal]);
    try {
      await this.d.writes.quiet(id, signal);
      await this.d.acl.whenSettled(id, { signal });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Nothing of the folder is left, and nothing can still land there. After a pass that worked, a call without a clear
   * answer, of this delete or an earlier one, gets a minute to land, and one more pass removes what it left.
   */
  async #deleteFolder(run: Run): Promise<void> {
    for (let landed: symbol | undefined; ; ) {
      await this.#passes(run);
      const last = this.#landing.get(run.id);
      if (last === landed) return;
      landed = last;
      await this.#wait(LAND_MS);
    }
  }

  async #passes(run: Run): Promise<void> {
    for (const wait of RETRY_MS) {
      try {
        return await this.#pass(run);
      } catch (err) {
        if (this.#stop.signal.aborted || err instanceof NotOursError) throw err;
      }
      await this.#wait(wait);
    }
    await this.#pass(run);
  }

  async #pass(run: Run): Promise<void> {
    const { place } = run;
    await this.#atPlace(run);
    await this.#purge(run);
    // Checked again before the removal.
    await this.#atPlace(run);
    await this.#removeFolder(run, place);
    // The drive keeps a file's present version until the file is gone.
    await this.#purge(run);
    if ((await this.#there(place)) || (await this.#own(run)))
      throw new Error("Something of the project's folder is still there.");
  }

  /**
   * The project's folder is at its place before anything is deleted, and no other project's folder nor Everyone's is in
   * it. Once it is gone, a folder of nobody's counts as the project's: a late write made it. That is logged once for each
   * such folder.
   */
  async #atPlace(run: Run): Promise<void> {
    const { place, folderId } = run;
    let own = await this.#own(run);
    let there = await this.#there(place);
    if (own && own.path !== place && !there) {
      const from = own.path;
      await this.#change(run, (drive, o) => drive.move(from, place, o), [from]);
      own = await this.#own(run);
      there = await this.#there(place);
    }
    // It was removed between the two looks, by a call that landed late: the next pass sees it gone.
    if (own?.path === place && !there)
      throw new Error("The project's folder went while it was looked at.");
    const other = await this.#othersIn(run);
    const ours = !there || isFolder(there, folderId) || (!own && there.kind === "dir");
    const away = own !== undefined && !isFolder(there, folderId);
    if (ours && !away && !other) {
      if (there && !isFolder(there, folderId) && !run.nobodys.has(there.id)) {
        run.nobodys.add(there.id);
        this.d.log.warn(
          { project: run.id, folderId: there.id, path: place },
          "Deleting a folder of no project, which is at a deleted project's place",
        );
      }
      return;
    }
    throw new NotOursError({
      expectedPath: place,
      there: other ?? { kind: there?.kind, id: there?.id, path: there?.path },
      folder: { id: folderId, path: own?.path ?? "gone" },
    });
  }

  #there(place: string): Promise<DriveEntry | undefined> {
    return this.#look((drive) => drive.stat(place));
  }

  /** The project's own folder, found by its id. */
  async #own({ folderId }: Run): Promise<DriveEntry | undefined> {
    if (folderId === null) return undefined;
    return (await this.#look((drive) => drive.find([folderId]))).get(folderId);
  }

  /** Another project's folder, or Everyone's, that is at the place or below it. */
  async #othersIn(run: Run): Promise<object | undefined> {
    const { db } = this.d;
    const rows = await db
      .select({ id: projects.id, name: projects.name, folderId: projects.folderId })
      .from(projects)
      .where(and(ne(projects.id, run.id), isNotNull(projects.folderId)));
    const [team] = await db.select({ id: teamSettings.everyoneFolderId }).from(teamSettings);
    const owners = new Map(rows.map((r) => [r.folderId as string, { id: r.id, name: r.name }]));
    if (team?.id) owners.set(team.id, { id: "everyone", name: "Everyone" });
    if (owners.size === 0) return undefined;
    const found = await this.#look((drive) => drive.find([...owners.keys()]));
    for (const [id, e] of found)
      if (within(e.path, run.place))
        return { kind: e.kind, id, path: e.path, owner: owners.get(id) };
    return undefined;
  }

  /** Every past version at the place. Over the drive's limit, the oldest go first. */
  async #purge(run: Run): Promise<void> {
    if (await this.#purged(run)) return;
    const stop = { signal: this.#stop.signal };
    const newest = await this.#look((drive) => drive.lastChangeId(run.place, stop));
    await this.#purgeBefore(run, 0, (newest ?? 0) + 1);
    // Without a change to stop at, for what came since.
    await this.#change(run, (drive, o) => drive.purge(run.place, o));
  }

  /**
   * Those of the changes with an id below `to`; none is left of one below `from`. By change and not by time: a
   * folder's removal adds a version for each of its files at almost the same moment, each with a change of its own.
   */
  async #purgeBefore(run: Run, from: number, to: number): Promise<void> {
    if (await this.#purged(run, to)) return;
    if (to - from <= 1)
      throw new Error("The drive refused to remove the versions of a single change.");
    const middle = Math.floor((from + to) / 2);
    await this.#purgeBefore(run, from, middle);
    await this.#purgeBefore(run, middle, to);
  }

  /** False when there are more than the drive removes in one call: then it removed none. */
  async #purged(run: Run, before?: number): Promise<boolean> {
    try {
      await this.#change(run, (drive, o) => drive.purge(run.place, { ...o, before }));
      return true;
    } catch (err) {
      if (tooLarge(err)) return false;
      throw err;
    }
  }

  /**
   * `path`: the place or a folder below it. Over the drive's limit, it is emptied from below first, which can
   * take long: what is at the place is looked at again before each folder, the files and the last call.
   */
  async #removeFolder(run: Run, path: string): Promise<void> {
    const remove = () => this.#change(run, (drive, o) => drive.removeFolder(path, o));
    try {
      return await remove();
    } catch (err) {
      if (!tooLarge(err)) throw err;
    }
    const entries = await this.#look((drive) => drive.list(path));
    for (const e of entries) {
      if (e.kind !== "dir") continue;
      await this.#atPlace(run);
      await this.#removeFolder(run, e.path);
    }
    await this.#atPlace(run);
    for (const e of entries) {
      if (e.kind === "file") await this.#change(run, (drive, o) => drive.remove(e.path, o));
      // The link itself, never what it leads to.
      if (e.kind === "link") await this.#change(run, (drive, o) => drive.unlink(e.path, o));
    }
    await this.#atPlace(run);
    await remove();
  }

  /**
   * The row goes last. Its assignments go with it, and the requests to delete it are settled. Answers what tells their
   * agents.
   */
  #removeRow({ id, requestId, person, files }: Run): Promise<() => Promise<void>> {
    return this.d.acl.exclusive(async () => {
      this.#stop.signal.throwIfAborted();
      return this.d.db.transaction(async (tx) => {
        const marked = and(eq(projects.id, id), isNotNull(projects.deleteStartedAt));
        const [row] = await tx
          .select({ id: projects.id })
          .from(projects)
          .where(marked)
          .for("update");
        if (!row) throw new Error("The project that is being deleted wasn't found.");
        // Before the row goes: the requests lose the project's id with it.
        const tell = await this.d.requests.settleDeleted(tx, id, { requestId, by: person, files });
        await tx.delete(projects).where(marked);
        return tell;
      });
    });
  }

  /**
   * One change on the drive, as the person, with a token for the place and `also`. Without a clear answer it may still
   * land (`#landing`).
   */
  async #change(
    run: Run,
    call: (drive: DriveClient, o: CallOptions) => Promise<void>,
    also: string[] = [],
  ): Promise<void> {
    const { signal } = this.#stop;
    signal.throwIfAborted();
    const drive = this.d.drive.as(run.person).within([run.place, ...also]);
    try {
      await call(drive, { timeoutMs: CHANGE_TIMEOUT_MS, signal });
    } catch (err) {
      if (mayLand(err) || signal.aborted) this.#landing.set(run.id, Symbol());
      throw err;
    }
  }

  /** A look changes nothing, so a stop doesn't wait for its answer. */
  #look<T>(call: (drive: (typeof this.d)["looker"]) => Promise<T>): Promise<T> {
    const { signal } = this.#stop;
    signal.throwIfAborted();
    return orAborted(call(this.d.looker), signal);
  }

  async #wait(ms: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const over = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    });
    await orAborted(over, this.#stop.signal).finally(() => clearTimeout(timer));
  }

  #changed(id: string): void {
    // The delete goes on, whatever the listener does.
    try {
      this.d.changed([id]);
    } catch (err) {
      this.d.log.error({ err, project: id }, "Telling that a project changed failed");
    }
  }
}
