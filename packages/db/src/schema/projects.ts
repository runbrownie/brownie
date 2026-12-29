import { sql } from "drizzle-orm";
import { check, index, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { agents } from "./agents.ts";
import { principals } from "./principals.ts";

const ts = (n: string) => timestamp(n, { withTimezone: true });

/** Projects spec §3. A null `*_by` means Brownie. */
export const projects = pgTable(
  "projects",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** As typed, trimmed and in NFC (§3.1). */
    name: text("name").notNull(),
    /** The name in its comparison form (`projectNameKey`). */
    nameKey: text("name_key").notNull().unique(),
    /** Made from the name once, never changed. */
    folder: text("folder").notNull().unique(),
    /** The folder's id on the drive (§2.3): two projects never have one folder. */
    folderId: uuid("folder_id").unique(),
    description: text("description").notNull().default(""),
    createdBy: text("created_by").references(() => principals.id),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at")
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    archivedAt: ts("archived_at"),
    archivedBy: text("archived_by").references(() => principals.id),
    /** Set before the first destructive step of a delete (§7). */
    deleteStartedAt: ts("delete_started_at"),
  },
  (t) => [
    check("projects_name_length", sql`char_length(${t.name}) BETWEEN 1 AND 40`),
    check("projects_description_length", sql`char_length(${t.description}) <= 300`),
    check("projects_folder_not_everyone", sql`${t.folder} <> 'everyone'`),
    check(
      "projects_delete_archived",
      sql`${t.deleteStartedAt} IS NULL OR ${t.archivedAt} IS NOT NULL`,
    ),
  ],
);

export const projectAgents = pgTable(
  "project_agents",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id),
    addedBy: text("added_by"),
    addedAt: ts("added_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.agentId] }),
    index("project_agents_agent").on(t.agentId),
  ],
);

export type ProjectRow = typeof projects.$inferSelect;
export type ProjectAgentRow = typeof projectAgents.$inferSelect;
