import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { type Db, schema } from "@brownie/db";
import type { AgentConfigFile } from "@brownie/shared";
import { eq } from "drizzle-orm";
import { ConfigDocuments } from "../../config-docs/documents.ts";
import { seedTestPrincipal, testManagerUserId } from "../../test/principals.ts";
import { KeyedMutex } from "../../workspace/lock.ts";
import { agentConfigDir } from "../../workspace/paths.ts";
import { AgentConfigStore } from "../config-store.ts";

/** An `AgentConfigStore` on this database's documents and this home's agent folders. */
export const testConfigStore = (db: Db, brownieHome: string, lock = new KeyedMutex()) =>
  new AgentConfigStore({ db, docs: new ConfigDocuments(db), brownieHome, lock });

/**
 * Writes (or, with null, deletes) the agent's config documents as they are, past the store's checks: for a test that
 * seeds a state no write through the store would make. The agent is named by its ref.
 */
export async function setAgentDocs(
  db: Db,
  ref: string,
  files: Record<string, string | null>,
): Promise<void> {
  const [p] = await db
    .select({ id: schema.principals.id })
    .from(schema.principals)
    .where(eq(schema.principals.ref, ref));
  if (!p) throw new Error(`no principal with ref ${ref}`);
  await new ConfigDocuments(db).write({ kind: "agent", id: p.id }, files);
}

/** An agent's config document, named by its ref and the document's name. */
export type DocAt = { ref: string; name: AgentConfigFile };

/** An agent's config document in this database, for `agentDoc` and `setAgentDoc`. */
export const docAt = (db: Db, ref: string, name: AgentConfigFile) => ({ db, ref, name });

/** The document's text, as a test reads a file: absent throws. */
export async function agentDoc(at: DocAt & { db: Db }): Promise<string> {
  const { db } = at;
  const [p] = await db
    .select({ id: schema.principals.id })
    .from(schema.principals)
    .where(eq(schema.principals.ref, at.ref));
  const doc = p && (await new ConfigDocuments(db).read({ kind: "agent", id: p.id })).get(at.name);
  if (!doc) throw new Error(`no ${at.name} for agent ${at.ref}`);
  return doc.content;
}

/** Writes (null: deletes) the document as it is, past the save path's checks (a hand edit). */
export const setAgentDoc = (at: DocAt & { db: Db }, content: string | null) =>
  setAgentDocs(at.db, at.ref, { [at.name]: content });

/**
 * An agent row and its `agent.yaml` document (and its `config/` folder under `brownieHome`), for tests of what reads
 * agent config. Given a `reportsTo` (its spawner) or terminated, the agent is a spawned one.
 */
export async function seedConfigAgent(
  db: Db,
  brownieHome: string,
  a: {
    handle: string;
    /** The agent.yaml text (default `harness: claude\nrunner: this-machine-host`); `null` writes no document. */
    yaml?: string | null;
    archived?: boolean;
    terminated?: boolean;
    kind?: "persistent" | "ephemeral" | "session";
    reportsTo?: string;
  },
): Promise<{ id: string; ref: string; handle: string }> {
  const id = randomUUID();
  const { ref } = await seedTestPrincipal(db, "agent", a.handle, id);
  const kind = a.kind ?? (a.terminated || a.reportsTo ? "ephemeral" : "persistent");
  await db.insert(schema.agents).values({
    id,
    displayName: a.handle,
    kind,
    reportsTo: a.reportsTo ?? (await testManagerUserId(db)),
    startedBy: kind === "session" ? await testManagerUserId(db) : null,
    archivedAt: a.archived ? new Date() : null,
    terminatedAt: a.terminated ? new Date() : null,
  });
  const yaml = a.yaml === undefined ? "harness: claude\nrunner: this-machine-host\n" : a.yaml;
  mkdirSync(agentConfigDir(brownieHome, ref), { recursive: true });
  if (yaml !== null)
    await new ConfigDocuments(db).write({ kind: "agent", id }, { "agent.yaml": yaml });
  return { id, ref, handle: a.handle };
}
