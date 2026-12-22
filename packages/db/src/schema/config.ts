import { sql } from "drizzle-orm";
import { check, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";

/**
 * Config documents (agent settings, MCP config, persona.md, kit and profile definitions). One row per document.
 * `ownerId` is the agent's principal id, or the profile's or kit's name.
 */
export const configDocuments = pgTable(
  "config_documents",
  {
    ownerKind: text("owner_kind").notNull().$type<"agent" | "profile" | "kit">(),
    ownerId: text("owner_id").notNull(),
    name: text("name").notNull(),
    content: text("content").notNull(),
    hash: text("hash").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    primaryKey({ columns: [t.ownerKind, t.ownerId, t.name] }),
    check("config_documents_owner_kind_check", sql`${t.ownerKind} in ('agent','profile','kit')`),
  ],
);
