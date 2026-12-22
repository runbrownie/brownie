import { sql } from "drizzle-orm";
import {
  check,
  cidr,
  customType,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";

const bytea = customType<{ data: Buffer }>({ dataType: () => "bytea" });

/** How the server reaches an SSH runner back: through the connection's tunnel, or a URL the operator typed. */
export type RunnerServerAddress = { mode: "tunnel" } | { mode: "typed"; url: string };

/** Where agents run (runners spec §6.1). `name` is immutable after creation. */
export const runners = pgTable(
  "runners",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull().unique(),
    connection: text("connection").notNull().$type<"this_machine" | "ssh">(),
    isolation: text("isolation").notNull().$type<"host" | "docker">(),
    sshHost: text("ssh_host"),
    sshPort: integer("ssh_port"),
    sshUser: text("ssh_user"),
    /** The Ed25519 private key, in the vault with the row id as its AAD. */
    sshKeyEnc: bytea("ssh_key_enc"),
    sshPublicKey: text("ssh_public_key"),
    /** Pinned on first connect. */
    sshHostKey: text("ssh_host_key"),
    serverAddress: jsonb("server_address").$type<RunnerServerAddress>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("runners_connection_check", sql`${t.connection} in ('this_machine', 'ssh')`),
    check("runners_isolation_check", sql`${t.isolation} in ('host', 'docker')`),
    // An ssh runner names its host and user; a this_machine runner has no ssh column.
    check(
      "runners_ssh_columns_check",
      sql`(${t.connection} = 'ssh' and ${t.sshHost} is not null and ${t.sshUser} is not null)
        or (${t.connection} = 'this_machine' and ${t.sshHost} is null and ${t.sshPort} is null and ${t.sshUser} is null
          and ${t.sshKeyEnc} is null and ${t.sshPublicKey} is null and ${t.sshHostKey} is null)`,
    ),
  ],
);

/**
 * Each Docker workload's own network's subnet on a runner (runners spec §9.4): a /28 from `BROWNIE_AGENT_SUBNETS`, one
 * per owner, never two owners' alike. Freed when the workload stops (allocated again at its next start) or is removed.
 */
export const workloadSubnets = pgTable(
  "workload_subnets",
  {
    runnerId: uuid("runner_id")
      .notNull()
      .references(() => runners.id, { onDelete: "cascade" }),
    ownerId: text("owner_id").notNull(),
    cidr: cidr("cidr").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.runnerId, t.ownerId] }),
    unique("workload_subnets_runner_cidr_unique").on(t.runnerId, t.cidr),
  ],
);
