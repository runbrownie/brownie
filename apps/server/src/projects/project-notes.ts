import { type Db, schema } from "@brownie/db";
import type { Actor } from "@brownie/shared";
import { mentionOf } from "@brownie/shared/mentions";
import { and, eq, ne } from "drizzle-orm";
import type { EventStore } from "../agents/event-store.ts";
import { notices } from "../agents/notices.ts";
import type { AclSync } from "../drive/acl-sync.ts";
import { onRunner } from "../drive/folders.ts";
import { projectFolder } from "../drive/layout.ts";
import { withThoseAlong } from "../drive/project-subjects.ts";
import { liveAgent } from "../messaging/neighborhood.ts";

const { agents, projectAgents } = schema;

export type ProjectTold = { id: string; name: string; folder: string; description: string };

type Reader = {
  /** The project's folder as the reader's runner shows it. */
  folder: string;
  host: boolean;
  /** Set for a session and a spawned agent: the mention of the agent they belong to. */
  via?: string;
};

/**
 * The ids of the agents assigned to a project that have access while it is live. Every Chief of Staff has it without
 * being assigned, so none is here.
 */
export async function assignedAgents(db: Pick<Db, "select">, projectId: string): Promise<string[]> {
  const rows = await db
    .select({ id: agents.id })
    .from(projectAgents)
    .innerJoin(agents, eq(agents.id, projectAgents.agentId))
    .where(
      and(
        eq(projectAgents.projectId, projectId),
        liveAgent,
        eq(agents.kind, "persistent"),
        ne(agents.chiefOfStaff, true),
      ),
    );
  return rows.map((r) => r.id);
}

/**
 * Projects spec §5: the notes about one project, to the agents concerned and to their sessions and spawned agents. Each
 * is a passive row of its own, so it wakes nobody. A mention is stored by ref and rendered for its reader at delivery.
 * Called once a change is made, so nothing here throws. The notes are written one change after the other, in the order
 * asked for, so nobody reads "removed" before "added".
 */
export class ProjectNotes {
  /** The last change to tell. It never waits for the drive's queue, so a change that waits for it can't be stuck. */
  #last: Promise<void> = Promise.resolve();

  constructor(
    private readonly d: {
      db: Db;
      acl: Pick<AclSync, "exclusive">;
      store: Pick<EventStore, "createNotice">;
      /** Hands the row to a loaded runtime, without waking it. Not waited for: that runtime may be busy. */
      adopt(agentId: string, rowId: string): Promise<void>;
      /** Where the agent sees the drive, and whether that is on a Host runner. */
      place(agentId: string): Promise<{ driveRoot: string; host: boolean }>;
      log: { warn(o: object, msg: string): void };
    },
  ) {}

  /** Until the notes asked for so far are written. A `changed` still in the drive's queue isn't waited for. */
  idle(): Promise<void> {
    return this.#last;
  }

  added(by: Actor, project: ProjectTold, agentIds: string[]): Promise<void> {
    return this.#tell(project, agentIds, (reader) =>
      notices.projectAdded({
        ...reader,
        name: project.name,
        by: mentionOf(by.ref),
        description: project.description,
      }),
    );
  }

  removed(by: Actor, project: ProjectTold, agentIds: string[]): Promise<void> {
    return this.#tell(project, agentIds, (reader) =>
      notices.projectRemoved({ ...reader, name: project.name, by: mentionOf(by.ref) }),
    );
  }

  archived(by: Actor, project: ProjectTold, agentIds: string[]): Promise<void> {
    return this.#tell(project, agentIds, ({ folder, host }) =>
      notices.projectArchived({ name: project.name, by: mentionOf(by.ref), folder, host }),
    );
  }

  restored(by: Actor, project: ProjectTold, agentIds: string[]): Promise<void> {
    return this.#tell(project, agentIds, ({ folder }) =>
      notices.projectRestored({ name: project.name, by: mentionOf(by.ref), folder }),
    );
  }

  /**
   * A new name or description, to the agents assigned to the project. They are read in the drive's queue: until an add's
   * job is over, its agents have rows and may still lose them, and they must not hear of the project then (§2.4). So it
   * takes as long as the drive does, and may not be waited for inside the queue.
   */
  async changed(
    project: ProjectTold,
    before: { name: string; description: string },
  ): Promise<void> {
    const change = {
      name: before.name,
      ...(project.name === before.name ? {} : { newName: project.name }),
      ...(project.description === before.description
        ? {}
        : { newDescription: project.description }),
    };
    try {
      const ids = await this.d.acl.exclusive(() => assignedAgents(this.d.db, project.id));
      await this.#tell(project, ids, (reader) =>
        notices.projectChanged({ ...change, folder: reader.folder }),
      );
    } catch (err) {
      this.d.log.warn({ err, project: project.id }, "Telling agents about a project failed");
    }
  }

  #tell(project: ProjectTold, agentIds: string[], body: (reader: Reader) => string): Promise<void> {
    // `#write` never rejects, so one that fails doesn't stop the next.
    this.#last = this.#last.then(() => this.#write(project, agentIds, body));
    return this.#last;
  }

  async #write(
    project: ProjectTold,
    agentIds: string[],
    body: (reader: Reader) => string,
  ): Promise<void> {
    try {
      for (const to of await withThoseAlong(this.d.db, agentIds)) {
        try {
          const { driveRoot, host } = await this.d.place(to.id);
          const row = await this.d.store.createNotice({
            toAgentId: to.id,
            notice: "project_changed",
            body: body({
              folder: onRunner(driveRoot, projectFolder(project.folder)),
              host,
              ...(to.own ? {} : { via: mentionOf(to.ref) }),
            }),
          });
          void this.d.adopt(to.id, row.id).catch((err: unknown) => {
            this.d.log.warn({ err, agent: to.id }, "Handing over a note about a project failed");
          });
        } catch (err) {
          this.d.log.warn(
            { err, agent: to.id, project: project.id },
            "Telling an agent about a project failed",
          );
        }
      }
    } catch (err) {
      this.d.log.warn({ err, project: project.id }, "Telling agents about a project failed");
    }
  }
}
