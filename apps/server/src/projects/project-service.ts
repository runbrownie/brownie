import { type Db, schema } from "@brownie/db";
import {
  type ActionVerb,
  type Actor,
  type CreatedProject,
  cleanProjectName,
  nothingVisible,
  PROJECT_DESCRIPTION_MAX,
  type Project,
  type Projects,
  projectFolderOf,
  projectNameKey,
  projectNameProblem,
} from "@brownie/shared";
import { withoutMentionLabels } from "@brownie/shared/mentions";
import { and, asc, desc, eq, inArray, isNull, ne, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { storedRunner } from "../agents/config-store.ts";
import type { OrgActionsPort } from "../chief-of-staff/org-actions.ts";
import { pgCode } from "../db-errors.ts";
import type { AclSync } from "../drive/acl-sync.ts";
import { type DriveClient, DriveError } from "../drive/client.ts";
import { broughtAlong, projectsOfAgent, subjectsByProject } from "../drive/project-subjects.ts";
import { ApiError } from "../errors.ts";
import type { FormService } from "../forms/form-service.ts";
import { liveAgent } from "../messaging/neighborhood.ts";
import {
  accessFailed,
  agentArchived,
  agentKind,
  agentNotFound,
  archiveFailed,
  createFailed,
  descriptionLong,
  nameError,
  nameTaken,
  projectDeleting,
  projectNotArchived,
  projectNotFound,
  projectPartlyDeleted,
  restoreFailed,
  saveFailed,
} from "./project-errors.ts";
import { assignedAgents, type ProjectNotes, type ProjectTold } from "./project-notes.ts";
import { writeReadme } from "./project-readme.ts";
import type { ProjectWrites } from "./project-writes.ts";

const { agents, configDocuments, principals, projectAgents, projects, runners } = schema;

/** The ids of the projects an agent is added to and removed from. */
export type ProjectChange = { add: string[]; remove: string[] };

type Named = { id: string; ref: string; handle: string };
type Row = typeof projects.$inferSelect;

/** The actor's principal id: a person's actor has only the ref. */
const idOf = (by: Actor) =>
  sql<string>`(select ${principals.id} from ${principals} where ${principals.ref} = ${by.ref})`;

const unique = (ids: string[]) => [...new Set(ids)];

function checkedName(raw: string): string {
  const problem = projectNameProblem(raw);
  if (problem) throw nameError(problem);
  return cleanProjectName(raw);
}

/**
 * Trimmed, without what Postgres can't store, and with mentions by ref alone: every agent on it reads one text. Empty when
 * nothing in it can be seen. The length is in code points, as the table's check counts.
 */
function checkedDescription(raw: string): string {
  const text = withoutMentionLabels(raw.replaceAll("\0", "")).trim();
  if ([...text].length > PROJECT_DESCRIPTION_MAX) throw descriptionLong();
  return nothingVisible(text) ? "" : text;
}

const noneNamed = (name: string) => projectNotFound(`No project named ${cleanProjectName(name)}.`);

/**
 * The one place that changes a project (projects spec §2.3, §5). What changes who has access runs as one
 * `AclSync.exclusive` job, so no other list is written between the drive and the save: access is taken away on the drive
 * first and then saved, and given by the save first and then on the drive, with the save undone if that fails. A saved
 * project is never undone. Every statement or short transaction in a job commits by itself: nothing may hold a
 * transaction or a row lock while it waits for the queue or the drive.
 *
 * Only `list`, `get`, `findByName`, `archivedByName` and `folder` read an archived project, and only `restore` changes
 * one: for the rest it is no project. Its name and its folder still count as taken.
 */
export class ProjectService {
  constructor(
    private readonly d: {
      db: Db;
      acl: Pick<AclSync, "attempt" | "blocked" | "exclusive" | "isTaken">;
      /** Writes a new project's README, as its creator. */
      drive: Pick<DriveClient, "as">;
      /** Counts the README's write as a change of the project. */
      writes: Pick<ProjectWrites, "during">;
      /** Tells the agents concerned. Never throws. Never waited for inside a job: `changed` waits for the queue. */
      notes: Pick<ProjectNotes, "added" | "removed" | "changed" | "archived" | "restored">;
      /** The delete of this project that runs in this process; `by` is a principal's ref. */
      deleting: (id: string) => { startedAt: Date; by: string } | undefined;
      /** The agents' requests to delete a project. */
      requests?: Pick<FormService, "withdrawRestored">;
      log: { warn(o: object, msg: string): void; error(o: object, msg: string): void };
      /**
       * These projects changed. After the job, and never for a change that did nothing. A change of an agent's projects,
       * or a restore, that was saved and then undone is told too.
       */
      changed?: (ids: string[]) => void;
      /** A Chief of Staff's changes are recorded here, each once it is made. */
      actions?: OrgActionsPort;
    },
  ) {}

  async list(): Promise<Projects> {
    const all = await this.#read();
    return {
      projects: all.filter((p) => p.archived === null),
      archived: all.filter((p) => p.archived !== null),
      everyone: { blocked: this.d.acl.blocked("everyone") },
    };
  }

  /** A live or an archived project. */
  async get(id: string): Promise<Project> {
    const { id: known } = await this.#stored(id);
    const [project] = await this.#read(eq(projects.id, known));
    if (!project) throw projectNotFound();
    return project;
  }

  /**
   * The folder of a live or an archived project, as it is stored now: its id on the drive can change (projects spec
   * §2.3). Refuses a project whose delete has started.
   */
  async folder(
    id: string,
  ): Promise<{ id: string; folder: string; folderId: string | null; archived: boolean }> {
    const row = await this.#stored(id);
    if (row.deleteStartedAt) throw this.#deleteRefusal(row);
    const { id: known, folder, folderId, archivedAt } = row;
    return { id: known, folder, folderId, archived: archivedAt !== null };
  }

  /** Every live project's folder. */
  async folders(): Promise<{ id: string; folder: string }[]> {
    return this.d.db
      .select({ id: projects.id, folder: projects.folder })
      .from(projects)
      .where(isNull(projects.archivedAt));
  }

  /** A live or an archived project. */
  async findByName(name: string): Promise<Project> {
    return this.#named(name);
  }

  async byName(name: string): Promise<Project> {
    const project = await this.#named(name);
    if (project.archived) throw noneNamed(name);
    return project;
  }

  async archivedByName(name: string): Promise<Project> {
    const project = await this.#named(name);
    if (!project.archived) throw projectNotArchived(project.name);
    return project;
  }

  /** The live projects an agent, a session included, can open. */
  async ofAgent(
    agentId: string,
  ): Promise<
    { id: string; name: string; folder: string; description: string; blocked: boolean }[]
  > {
    return (await projectsOfAgent(this.d.db, agentId)).map((p) => ({
      ...p,
      blocked: this.d.acl.blocked(p.id),
    }));
  }

  /** The folder a project with this name would get now. Refuses what `create` refuses. */
  async previewFolder(raw: string): Promise<string> {
    const name = checkedName(raw);
    await this.#checkNameFree(name);
    const used = await this.#usedFolders();
    for (let n = 1; ; n++) {
      const folder = projectFolderOf(name, n);
      if (used.has(folder)) continue;
      const taken = await this.d.acl.isTaken(folder).catch((err) => {
        throw this.#told(err, createFailed(err));
      });
      if (!taken) return folder;
    }
  }

  async create(
    by: Actor,
    i: { name: string; description?: string; agentIds?: string[] },
  ): Promise<CreatedProject> {
    const { db, acl } = this.d;
    const name = checkedName(i.name);
    const description = checkedDescription(i.description ?? "");
    const picked = await this.#assignable(i.agentIds ?? []);
    // Again in the queue; here it answers without waiting for the drive.
    await this.#checkNameFree(name);

    const { id, folder, failed } = await acl.exclusive(async (lists) => {
      // Before a folder is made for it.
      await this.#checkNameFree(name);
      const { folder, folderId } = await this.#makeFolder(name, lists.create);
      const [row] = await this.#savingName(name, () =>
        db
          .insert(projects)
          .values({
            name,
            nameKey: projectNameKey(name),
            folder,
            folderId,
            description,
            createdBy: idOf(by),
          })
          .returning({ id: projects.id }),
      );
      if (!row) throw new Error("The project wasn't saved.");
      // Saved, so from here on nothing may throw.
      try {
        await lists.write(row.id);
        return { id: row.id, folder, failed: undefined };
      } catch (err) {
        return { id: row.id, folder, failed: { err } };
      }
    });

    let added = failed === undefined;
    if (failed) {
      this.d.log.warn({ err: failed.err, project: id }, "Writing a new project's list failed");
      void acl.attempt([{ kind: "project", projectId: id }]);
    } else {
      // Not after a failed list: the folder may not be at its place, and a write there would make another.
      await this.#writeReadme(by, { id, name, folder, description });
      if (picked.length > 0) {
        try {
          const done = await this.#add(
            by,
            id,
            picked.map((a) => a.id),
          );
          if (done) await this.d.notes.added(by, done.project, done.ids);
        } catch (err) {
          added = false;
          this.d.log.warn({ err, project: id }, "Adding a new project's agents failed");
        }
      }
    }
    this.#changed([id]);
    await this.#acted(by, "project_created", { id, name });
    // The project is saved, even if this read fails.
    const project = await this.get(id);
    // An add that failed and couldn't be undone leaves its agents on the project.
    const on = new Set(project.agents.map((a) => a.ref));
    const notAdded = added ? [] : picked.map((a) => a.ref).filter((ref) => !on.has(ref));
    return { project, notAdded };
  }

  /** The folder never changes, so this needs neither the queue nor the drive. */
  async update(
    by: Actor,
    id: string,
    i: { name?: string; description?: string },
  ): Promise<Project> {
    const name = i.name === undefined ? undefined : checkedName(i.name);
    const description = i.description === undefined ? undefined : checkedDescription(i.description);
    const { id: known } = await this.#live(id);
    const save = () =>
      this.d.db.transaction(async (tx) => {
        const [row] = await tx
          .select()
          .from(projects)
          .where(and(eq(projects.id, known), isNull(projects.archivedAt)))
          .for("update");
        if (!row) throw projectNotFound();
        const next = { name: name ?? row.name, description: description ?? row.description };
        if (next.name === row.name && next.description === row.description) return undefined;
        await tx
          .update(projects)
          .set({ ...next, nameKey: projectNameKey(next.name) })
          .where(eq(projects.id, known));
        const before = { name: row.name, description: row.description };
        return { before, after: { id: known, folder: row.folder, ...next } };
      });
    const saved = name === undefined ? await save() : await this.#savingName(name, save);
    if (saved !== undefined) {
      this.#changed([known]);
      // It waits for the queue, and this answer doesn't.
      void this.d.notes.changed(saved.after, saved.before);
      await this.#acted(by, "project_updated", saved.after);
    }
    return this.get(known);
  }

  /** All of them or none. One that is assigned already stays as it is. */
  async addAgents(by: Actor, id: string, agentIds: string[]): Promise<Project> {
    let stayed: string | undefined;
    const added = await this.#add(by, id, agentIds, (project) => {
      stayed = project;
    }).catch((err) => {
      if (stayed) this.#changed([stayed]);
      throw err;
    });
    if (added) {
      this.#changed([added.project.id]);
      await this.d.notes.added(by, added.project, added.ids);
      await this.#acted(by, "project_agents_added", added.project, added.refs);
    }
    return this.get(id);
  }

  /**
   * Nobody but people has access afterwards, Chiefs of Staff included. Its agents stay assigned. One that is archived
   * already stays as it is. Requests to delete it from before its last restore are withdrawn.
   */
  async archive(by: Actor, id: string): Promise<Project> {
    const { db, acl } = this.d;
    const archived = await acl.exclusive(async (lists) => {
      const project = await this.#stored(id);
      if (project.archivedAt) return;
      const agentIds = await assignedAgents(db, project.id);
      try {
        await lists.write(project.id, { empty: true });
      } catch (err) {
        throw this.#told(err, archiveFailed(project, agentIds.length > 0, err));
      }
      // Those that an earlier restore left open; who restored it isn't known any more. While the project is live,
      // nobody can ask for more.
      await this.#withdrawRequests(project.id, null);
      // If this fails, `exclusive` puts everybody back on the list. A rename doesn't wait for the queue, so the name is
      // the one stored now.
      const [saved] = await db
        .update(projects)
        .set({ archivedAt: new Date(), archivedBy: idOf(by) })
        .where(and(eq(projects.id, project.id), isNull(projects.archivedAt)))
        .returning();
      if (!saved) throw new Error("The project's archive wasn't saved.");
      return { project: saved, agentIds };
    });
    if (archived) {
      this.#changed([archived.project.id]);
      await this.d.notes.archived(by, archived.project, archived.agentIds);
      await this.#acted(by, "project_archived", archived.project);
    }
    return this.get(id);
  }

  /**
   * Those who would have access if it had never been archived get it, as they are now. A live project stays as it is, and
   * one whose delete has started can't be restored. The requests to delete it are withdrawn once its list is written.
   */
  async restore(by: Actor, id: string): Promise<Project> {
    const { db, acl, log } = this.d;
    /** Set once the project is saved as live, which a page may read before the save is undone. */
    let saved: string | undefined;
    const restored = await acl
      .exclusive(async (lists) => {
        const project = await this.#stored(id);
        if (!project.archivedAt) return;
        if (project.deleteStartedAt) throw this.#deleteRefusal(project);
        const write = async () => {
          try {
            await lists.write(project.id);
          } catch (err) {
            throw this.#told(err, restoreFailed(project, err));
          }
        };
        const agentIds = await assignedAgents(db, project.id);
        // As in `#add`: a known block is refused before anything is saved, unless the folder has been repaired since.
        if (acl.blocked(project.id)) await write();
        const row = eq(projects.id, project.id);
        const [before] = await db
          // As text, which keeps its microseconds.
          .select({ archivedAt: sql<string>`${projects.archivedAt}::text` })
          .from(projects)
          .where(row);
        if (!before) throw projectNotFound();
        await db.update(projects).set({ archivedAt: null, archivedBy: null }).where(row);
        saved = project.id;
        try {
          await write();
        } catch (err) {
          // Before `exclusive` writes the list again from the database.
          await db
            .update(projects)
            .set({
              archivedAt: sql`${before.archivedAt}::timestamptz`,
              archivedBy: project.archivedBy,
            })
            .where(row)
            .catch((undo) => {
              log.error(
                { err: undo, cause: err, project: project.id },
                "A project stays restored, though restoring it failed",
              );
              throw undo;
            });
          throw err;
        }
        // If this fails, approving one of them finds out that the project is live, and the next archive withdraws them.
        await this.#withdrawRequests(project.id, by);
        return { project, agentIds };
      })
      .catch((err) => {
        if (saved) this.#changed([saved]);
        throw err;
      });
    if (restored) {
      this.#changed([restored.project.id]);
      await this.d.notes.restored(by, restored.project, restored.agentIds);
      await this.#acted(by, "project_restored", restored.project);
    }
    return this.get(id);
  }

  /** The open requests to delete a project that was restored. A failure is logged: what was saved stands. */
  async #withdrawRequests(id: string, by: Actor | null): Promise<void> {
    try {
      await this.d.requests?.withdrawRestored(id, by);
    } catch (err) {
      this.d.log.error({ err, project: id }, "Withdrawing the requests to delete a project failed");
    }
  }

  /** The live projects with these ids, each once and in this order. Refuses the first id of no live project. */
  async named(ids: string[]): Promise<{ id: string; name: string }[]> {
    return (await this.#liveAll(ids)).map(({ id, name }) => ({ id, name }));
  }

  /**
   * `addNewAgent` for a caller that still has to read the new agent's row. Never throws: the agent exists by now, so
   * when the row can't be read the answer is all of them.
   */
  async addCreatedAgent(
    by: Actor,
    read: () => Promise<{ id: string } | undefined>,
    to: { id: string; name: string }[],
  ): Promise<{ id: string; name: string }[]> {
    if (to.length === 0) return [];
    try {
      const row = await read();
      if (row) return this.addNewAgent(by, row.id, to);
      this.d.log.warn({}, "A new agent's row wasn't found, so it wasn't added to projects");
    } catch (err) {
      this.d.log.warn({ err }, "Reading a new agent failed, so it wasn't added to projects");
    }
    return to;
  }

  /**
   * Adds an agent that was just created to each of these, in order. Never throws: the answer is those it couldn't be
   * added to. After a drive failure the rest aren't tried, because each try could wait for the drive's whole limit.
   */
  async addNewAgent(
    by: Actor,
    agentId: string,
    to: { id: string; name: string }[],
  ): Promise<{ id: string; name: string }[]> {
    const { db, log } = this.d;
    const failed: { id: string; name: string }[] = [];
    let driveFailed = false;
    for (const project of to) {
      if (!driveFailed) {
        try {
          await this.addAgents(by, project.id, [agentId]);
          continue;
        } catch (err) {
          driveFailed = err instanceof ApiError && err.code === "project_drive_failed";
          log.warn({ err, project: project.id }, "Adding a new agent to a project failed");
        }
      }
      failed.push(project);
    }
    if (failed.length === 0) return failed;
    // An add that failed and couldn't be undone, or that only failed to answer, leaves the agent on the project.
    try {
      const rows = await db
        .select({ id: projectAgents.projectId })
        .from(projectAgents)
        .where(eq(projectAgents.agentId, agentId));
      return failed.filter((p) => !rows.some((r) => r.id === p.id));
    } catch (err) {
      log.warn({ err }, "Reading a new agent's projects failed");
      return failed;
    }
  }

  /** An agent that has access without being assigned stays as it is: that is a success, not an error. */
  async removeAgent(by: Actor, id: string, agentId: string): Promise<Project> {
    const { db, acl } = this.d;
    const removed = await acl.exclusive(async (lists) => {
      const project = await this.#live(id);
      const assignment = and(
        eq(projectAgents.projectId, project.id),
        eq(projectAgents.agentId, agentId),
      );
      const [agent] = await db
        .select({ ref: principals.ref, handle: principals.handle })
        .from(projectAgents)
        .innerJoin(principals, eq(principals.id, projectAgents.agentId))
        .where(assignment);
      if (!agent) return;
      try {
        await lists.write(project.id, { without: [agentId] });
      } catch (err) {
        throw this.#told(err, accessFailed("remove", [agent.handle], project.folder, err));
      }
      // If this fails, `exclusive` puts the agent back on the list.
      await db.delete(projectAgents).where(assignment);
      return { project, refs: [agent.ref] };
    });
    if (removed) {
      this.#changed([removed.project.id]);
      await this.d.notes.removed(by, removed.project, [agentId]);
      await this.#acted(by, "project_agents_removed", removed.project, removed.refs);
    }
    return this.get(id);
  }

  /**
   * All of it or none, in one job. What is already so stays as it is, as in `addAgents` and `removeAgent`. Answers the
   * projects that changed, as they are now; `undefined` when that read failed, because the change is made all the same.
   */
  async changeForAgent(
    by: Actor,
    agentId: string,
    change: ProjectChange,
  ): Promise<Project[] | undefined> {
    let saved: string[] | undefined;
    const done = await this.#changeForAgent(by, agentId, change, (ids) => {
      saved = ids;
    }).catch((err) => {
      // A page may have read the save, so it is told even when the change is undone.
      if (saved) this.#changed(saved);
      throw err;
    });
    if (!done) return [];
    const { ref, added, removed } = done;
    const ids = [...removed, ...added].map((p) => p.id);
    this.#changed(ids);
    // All asked for before the first wait, so no other change's note comes between them.
    await Promise.all([
      ...removed.map((p) => this.d.notes.removed(by, p, [agentId])),
      ...added.map((p) => this.d.notes.added(by, p, [agentId])),
    ]);
    for (const p of removed) await this.#acted(by, "project_agents_removed", p, [ref]);
    for (const p of added) await this.#acted(by, "project_agents_added", p, [ref]);
    try {
      return await this.#read(and(inArray(projects.id, ids), isNull(projects.archivedAt)));
    } catch (err) {
      this.d.log.warn({ err, projects: ids }, "Reading an agent's changed projects failed");
      return undefined;
    }
  }

  /** What changed, if anything did. `saved` gets the ids once the rows are saved. */
  #changeForAgent(
    by: Actor,
    agentId: string,
    change: ProjectChange,
    saved: (projects: string[]) => void,
  ): Promise<{ ref: string; added: Row[]; removed: Row[] } | undefined> {
    const { db, acl, log } = this.d;
    return acl.exclusive(async (lists) => {
      const wanted = await this.#liveAll(change.add);
      const unwanted = await this.#liveAll(change.remove);
      if (wanted.length > 0) await this.#assignable([agentId]);
      const [agent] = await db
        .select({ ref: principals.ref })
        .from(principals)
        .where(eq(principals.id, agentId));
      const rows = await db
        .select({ id: projectAgents.projectId })
        .from(projectAgents)
        .where(eq(projectAgents.agentId, agentId));
      const on = new Set(rows.map((r) => r.id));
      const added = wanted.filter((p) => !on.has(p.id));
      const removed = unwanted.filter((p) => on.has(p.id));
      if (!agent || added.length + removed.length === 0) return;

      const write = async (p: Row, o?: { without: string[] }) => {
        try {
          await lists.write(p.id, o);
        } catch (err) {
          throw this.#told(err, saveFailed(p.folder, err));
        }
      };
      // As in `#add`: a known block is refused before anything is saved, unless the folder has been repaired since.
      for (const p of added) if (acl.blocked(p.id)) await write(p);
      for (const p of removed) await write(p, { without: [agentId] });
      const assignedTo = (of: Row[]) =>
        and(
          eq(projectAgents.agentId, agentId),
          inArray(
            projectAgents.projectId,
            of.map((p) => p.id),
          ),
        );
      // If this fails, `exclusive` puts the agent back on the lists.
      const before = await db.transaction(async (tx) => {
        const gone = await tx
          .delete(projectAgents)
          .where(assignedTo(removed))
          .returning({
            projectId: projectAgents.projectId,
            agentId: projectAgents.agentId,
            addedBy: projectAgents.addedBy,
            // As text, which keeps its microseconds.
            addedAt: sql<string>`${projectAgents.addedAt}::text`,
          });
        if (added.length > 0)
          await tx
            .insert(projectAgents)
            .values(added.map((p) => ({ projectId: p.id, agentId, addedBy: idOf(by) })));
        return gone.map((r) => ({ ...r, addedAt: sql`${r.addedAt}::timestamptz` }));
      });
      const ids = [...removed, ...added].map((p) => p.id);
      saved(ids);
      try {
        for (const p of added) await write(p);
      } catch (err) {
        // Before `exclusive` writes the lists again from the database.
        await db
          .transaction(async (tx) => {
            await tx.delete(projectAgents).where(assignedTo(added));
            if (before.length > 0) await tx.insert(projectAgents).values(before);
          })
          .catch((undo) => {
            log.error(
              { err: undo, cause: err, projects: ids },
              "An agent's projects stay changed, though it failed",
            );
            throw undo;
          });
        throw err;
      }
      return { ref: agent.ref, added, removed };
    });
  }

  /**
   * The project as stored, and who was added, if anybody was. `stayed` gets the id if the add failed and
   * couldn't be undone.
   */
  #add(
    by: Actor,
    id: string,
    agentIds: string[],
    stayed?: (project: string) => void,
  ): Promise<{ project: ProjectTold; ids: string[]; refs: string[] } | undefined> {
    const { db, acl, log } = this.d;
    return acl.exclusive(async (lists) => {
      const project = await this.#live(id);
      const asked = await this.#assignable(agentIds);
      const there = await db
        .select({ id: projectAgents.agentId })
        .from(projectAgents)
        .where(eq(projectAgents.projectId, project.id));
      const wanted = asked.filter((a) => !there.some((r) => r.id === a.id));
      if (wanted.length === 0) return;
      // Once saved, an agent can see the project, so a known block is refused before that. Its list is written as it
      // is, because the folder may have been repaired since, and only a write finds out.
      if (acl.blocked(project.id)) {
        try {
          await lists.write(project.id);
        } catch (err) {
          const handles = wanted.map((a) => a.handle);
          throw this.#told(err, accessFailed("add", handles, project.folder, err));
        }
      }
      const rows = await db
        .insert(projectAgents)
        .values(wanted.map((a) => ({ projectId: project.id, agentId: a.id, addedBy: idOf(by) })))
        .onConflictDoNothing()
        .returning({ id: projectAgents.agentId });
      if (rows.length === 0) return;
      const added = new Set(rows.map((r) => r.id));
      const joined = wanted.filter((a) => added.has(a.id));
      try {
        await lists.write(project.id);
        return { project, ids: [...added], refs: joined.map((a) => a.ref) };
      } catch (err) {
        // Before `exclusive` writes the list again from the database.
        await db
          .delete(projectAgents)
          .where(
            and(
              eq(projectAgents.projectId, project.id),
              inArray(projectAgents.agentId, [...added]),
            ),
          )
          .catch((undo) => {
            log.error({ err, project: project.id }, "Agents stay assigned, though adding failed");
            stayed?.(project.id);
            throw undo;
          });
        const handles = joined.map((a) => a.handle);
        throw this.#told(err, accessFailed("add", handles, project.folder, err));
      }
    });
  }

  /** A project without its README is still a project. */
  async #writeReadme(by: Actor, project: ProjectTold): Promise<void> {
    try {
      const [who] = await this.d.db
        .select({ id: principals.id })
        .from(principals)
        .where(eq(principals.ref, by.ref));
      if (!who) throw new Error("The project's creator wasn't found.");
      await this.d.writes.during(project.id, async () => {
        // Read once the write is counted, as a change of the files does.
        if ((await this.folder(project.id)).archived) return;
        await writeReadme(this.d.drive.as(who.id), project);
      });
    } catch (err) {
      this.d.log.warn({ err, project: project.id }, "Writing a new project's README failed");
    }
  }

  /** The first folder for the name that no project has and that the drive has free. */
  async #makeFolder(
    name: string,
    make: (folder: string) => Promise<{ folderId: string }>,
  ): Promise<{ folder: string; folderId: string }> {
    const used = await this.#usedFolders();
    for (let n = 1; ; n++) {
      const folder = projectFolderOf(name, n);
      if (used.has(folder)) continue;
      try {
        return { folder, ...(await make(folder)) };
      } catch (err) {
        if (err instanceof DriveError && err.code === "taken") continue;
        throw this.#told(err, createFailed(err));
      }
    }
  }

  /** Every project's folder, the archived ones' included. */
  async #usedFolders(): Promise<Set<string>> {
    const rows = await this.d.db.select({ folder: projects.folder }).from(projects);
    return new Set(rows.map((r) => r.folder));
  }

  /** The project's row, live or archived. An id of another shape is no project, not a database error. */
  async #stored(id: string): Promise<Row> {
    if (!z.guid().safeParse(id).success) throw projectNotFound();
    const [row] = await this.d.db.select().from(projects).where(eq(projects.id, id));
    if (!row) throw projectNotFound();
    return row;
  }

  /** The live project's row. */
  async #live(id: string): Promise<Row> {
    const row = await this.#stored(id);
    if (row.archivedAt) throw projectNotFound();
    return row;
  }

  /** The project with this name, live or archived. */
  async #named(name: string): Promise<Project> {
    const [project] = await this.#read(eq(projects.nameKey, projectNameKey(name)));
    if (!project) throw noneNamed(name);
    return project;
  }

  /** The live projects with these ids, each once and in this order. */
  async #liveAll(ids: string[]): Promise<Row[]> {
    const found = new Map<string, Row>();
    for (const id of ids) {
      const row = await this.#live(id);
      found.set(row.id, row);
    }
    return [...found.values()];
  }

  async #checkNameFree(name: string): Promise<void> {
    const [row] = await this.d.db
      .select({ id: projects.id, name: projects.name, archivedAt: projects.archivedAt })
      .from(projects)
      .where(eq(projects.nameKey, projectNameKey(name)));
    if (row) throw nameTaken({ id: row.id, name: row.name, archived: row.archivedAt !== null });
  }

  /** `save` stores a project under this name. Somebody else may take it until then, which only the index can tell. */
  async #savingName<T>(name: string, save: () => Promise<T>): Promise<T> {
    try {
      return await save();
    } catch (err) {
      if (pgCode(err, "23505")) await this.#checkNameFree(name);
      throw err;
    }
  }

  /** These agents, each once and in this order. Throws for the first one that can't be assigned. */
  async #assignable(agentIds: string[]): Promise<Named[]> {
    const ids = unique(agentIds);
    if (ids.length === 0) return [];
    const rows = await this.d.db
      .select({
        id: agents.id,
        ref: principals.ref,
        handle: principals.handle,
        kind: agents.kind,
        chiefOfStaff: agents.chiefOfStaff,
        archivedAt: agents.archivedAt,
      })
      .from(agents)
      .innerJoin(principals, eq(principals.id, agents.id))
      .where(inArray(agents.id, ids));
    const byId = new Map(rows.map((r) => [r.id, r]));
    return ids.map((id) => {
      const a = byId.get(id);
      if (!a) throw agentNotFound();
      if (a.chiefOfStaff || a.kind !== "persistent") throw agentKind(a.chiefOfStaff);
      if (a.archivedAt) throw agentArchived(a.handle);
      return { id: a.id, ref: a.ref, handle: a.handle };
    });
  }

  /**
   * The live projects by name, then the archived ones, the newest archive first, each as the app and the tools see it:
   * the same queries for one as for all.
   */
  async #read(where?: SQL): Promise<Project[]> {
    const { db, acl } = this.d;
    const archiver = alias(principals, "archiver");
    const rows = await db
      .select({ project: projects, createdBy: principals.ref, archivedBy: archiver.ref })
      .from(projects)
      .leftJoin(principals, eq(principals.id, projects.createdBy))
      .leftJoin(archiver, eq(archiver.id, projects.archivedBy))
      .where(where)
      // Descending, Postgres puts the nulls first.
      .orderBy(desc(projects.archivedAt), asc(projects.nameKey));
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.project.id);
    const assigned = await db
      .select({ projectId: projectAgents.projectId, id: agents.id, ref: principals.ref })
      .from(projectAgents)
      .innerJoin(agents, eq(agents.id, projectAgents.agentId))
      .innerJoin(principals, eq(principals.id, agents.id))
      .where(
        and(
          inArray(projectAgents.projectId, ids),
          liveAgent,
          eq(agents.kind, "persistent"),
          ne(agents.chiefOfStaff, true),
        ),
      )
      .orderBy(asc(principals.handle));
    const along = await broughtAlong(db, unique(assigned.map((a) => a.id)));
    const subjects = await subjectsByProject(db, ids);
    // An archived project's agents aren't among its subjects.
    const onHost = await this.#onHost(
      unique([...assigned, ...[...subjects.values()].flat()].map((a) => a.id)),
    );
    return rows.map(({ project: p, createdBy, archivedBy }) => ({
      id: p.id,
      name: p.name,
      folder: p.folder,
      description: p.description,
      agents: assigned
        .filter((a) => a.projectId === p.id)
        .map((a) => ({
          ref: a.ref,
          ...(along.get(a.id) ?? { sessions: 0, spawned: 0 }),
          host: onHost.has(a.id),
        })),
      hostAccess: (subjects.get(p.id) ?? []).some((s) => onHost.has(s.id)),
      blocked: acl.blocked(p.id),
      createdBy,
      createdAt: p.createdAt.toISOString(),
      archived: p.archivedAt ? { at: p.archivedAt.toISOString(), by: archivedBy } : null,
      deletion: this.#deletion(p),
    }));
  }

  /** What refuses a project whose delete has started. */
  #deleteRefusal(p: Row): ApiError {
    return this.d.deleting(p.id) ? projectDeleting(p.name) : projectPartlyDeleted(p.name);
  }

  /** A delete that has started and doesn't run in this process has stopped, whatever stopped it. */
  #deletion(p: Row): Project["deletion"] {
    if (!p.deleteStartedAt) return null;
    const running = this.d.deleting(p.id);
    if (running)
      return { state: "running", startedAt: running.startedAt.toISOString(), by: running.by };
    return { state: "stopped" };
  }

  /** Those of the agents whose next start is on a Host runner, or whose workload is on one now. */
  async #onHost(agentIds: string[]): Promise<Set<string>> {
    if (agentIds.length === 0) return new Set();
    const { db } = this.d;
    const hosts = await db
      .select({ id: runners.id, name: runners.name })
      .from(runners)
      .where(eq(runners.isolation, "host"));
    const [ids, names] = [new Set(hosts.map((h) => h.id)), new Set(hosts.map((h) => h.name))];
    const rows = await db
      .select({ id: agents.id, now: agents.workloadRunnerId, yaml: configDocuments.content })
      .from(agents)
      .leftJoin(
        configDocuments,
        and(
          eq(configDocuments.ownerKind, "agent"),
          eq(configDocuments.ownerId, agents.id),
          eq(configDocuments.name, "agent.yaml"),
        ),
      )
      .where(inArray(agents.id, agentIds));
    return new Set(
      rows
        .filter((r) => (r.now && ids.has(r.now)) || names.has(storedRunner(r.yaml) ?? ""))
        .map((r) => r.id),
    );
  }

  /** What the caller is told in place of `err`. The log keeps the drive's own error, which that leaves out. */
  #told(err: unknown, told: unknown): unknown {
    if (told !== err) this.d.log.warn({ err }, "A change of a project failed on the drive");
    return told;
  }

  /** `agents`: the refs of those added or removed. Never throws (`OrgActions.emit`). */
  async #acted(
    by: Actor,
    verb: ActionVerb,
    project: { id: string; name: string },
    agents?: string[],
  ): Promise<void> {
    await this.d.actions?.emit(by, {
      verb,
      subjectKind: "project",
      subject: project.name,
      projectId: project.id,
      ...(agents ? { agents } : {}),
    });
  }

  #changed(ids: string[]): void {
    // The change is made, whatever the listener does.
    try {
      this.d.changed?.(ids);
    } catch (err) {
      this.d.log.error({ err, projects: ids }, "Telling that projects changed failed");
    }
  }
}
