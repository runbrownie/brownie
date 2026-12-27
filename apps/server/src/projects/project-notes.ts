import { type Db, schema } from "@brownie/db";
import type { Actor } from "@brownie/shared";
import { mentionOf } from "@brownie/shared/mentions";
import { and, eq, ne } from "drizzle-orm";
import type { EventStore } from "../agents/event-store.ts";
import { notices } from "../agents/notices.ts";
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
 * Projects spec §5: the notes about one project, to the agents concerned and to their sessions and spawned agents. Each
 * is a passive row of its own, so it wakes nobody. A mention is stored by ref and rendered for its reader at delivery.
 * Called once a change is made, so nothing here throws.
 */
export class ProjectNotes {
  constructor(
    private readonly d: {
      db: Db;
      store: Pick<EventStore, "createNotice">;
      /** Hands the row to a loaded runtime, without waking it. Not waited for: that runtime may be busy. */
      adopt(agentId: string, rowId: string): Promise<void>;
      /** Where the agent sees the drive, and whether that is on a Host runner. */
      place(agentId: string): Promise<{ driveRoot: string; host: boolean }>;
      log: { warn(o: object, msg: string): void };
    },
  ) {}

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

  /** A new name or description, to the agents assigned to the project. */
  changed(project: ProjectTold, before: { name: string; description: string }): Promise<void> {
    const change = {
      name: before.name,
      ...(project.name === before.name ? {} : { newName: project.name }),
      ...(project.description === before.description
        ? {}
        : { newDescription: project.description }),
    };
    return this.#tell(
      project,
      async () => {
        const rows = await this.d.db
          .select({ id: agents.id })
          .from(projectAgents)
          .innerJoin(agents, eq(agents.id, projectAgents.agentId))
          .where(
            and(
              eq(projectAgents.projectId, project.id),
              liveAgent,
              eq(agents.kind, "persistent"),
              ne(agents.chiefOfStaff, true),
            ),
          );
        return rows.map((r) => r.id);
      },
      (reader) => notices.projectChanged({ ...change, folder: reader.folder }),
    );
  }

  async #tell(
    project: ProjectTold,
    agentIds: string[] | (() => Promise<string[]>),
    body: (reader: Reader) => string,
  ): Promise<void> {
    try {
      const ids = typeof agentIds === "function" ? await agentIds() : agentIds;
      for (const to of await withThoseAlong(this.d.db, ids)) {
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
