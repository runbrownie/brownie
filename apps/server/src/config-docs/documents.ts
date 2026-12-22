import { createHash } from "node:crypto";
import { type Db, schema } from "@brownie/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { ApiError } from "../errors.ts";

export const CONFIG_STALE =
  "This configuration changed since you opened it. Reload to see the change.";

const { configDocuments } = schema;

/** agent: its principal id; profile or kit: its name. */
export type DocOwner = { kind: "agent" | "profile" | "kit"; id: string };

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** The transaction a write's hook runs in. */
export type DocsTx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * An index's row written with the documents, so the two commit together. `prepare` runs before the transaction over
 * the owner's documents as the write will leave them (it may read the database through the pool and the disk: the
 * Library, the trees); `commit` runs inside the transaction with only `tx`, so a write never waits on a second pool
 * connection while it holds one and the owner's locks. Any of the owner's documents changed between the two is
 * CONFIG_STALE and nothing is written. A throw rolls both back.
 */
export type AfterWrite<T> = {
  prepare: (docs: Map<string, string>) => Promise<T>;
  commit: (tx: DocsTx, prepared: T) => Promise<void>;
};

const stale = () => new ApiError(409, "config_stale", CONFIG_STALE);

/** The owner serialised on an advisory lock: FOR UPDATE can't lock a row that doesn't exist yet. */
const lockOwner = (tx: DocsTx, o: DocOwner) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`${o.kind}:${o.id}`}))`);

/** The config documents in Postgres: one row per (owner, name), written atomically per owner. */
export class ConfigDocuments {
  constructor(private readonly db: Db) {}

  hashOf(content: string): string {
    return sha256(content);
  }

  async read(o: DocOwner): Promise<Map<string, { content: string; hash: string }>> {
    const rows = await this.db
      .select()
      .from(configDocuments)
      .where(and(eq(configDocuments.ownerKind, o.kind), eq(configDocuments.ownerId, o.id)));
    return new Map(rows.map((r) => [r.name, { content: r.content, hash: r.hash }]));
  }

  /**
   * Writes the files in one transaction; `null` deletes. When `base` is given, each named document's current hash
   * must equal it (null: the document must not exist), else CONFIG_STALE and nothing is written.
   * Returns the new hash of every written document. `after` writes a row with them (`AfterWrite`).
   */
  async write<T>(
    o: DocOwner,
    files: Record<string, string | null>,
    base?: Record<string, string | null>,
    after?: AfterWrite<T>,
  ): Promise<Record<string, string>> {
    const names = Object.keys(files);
    let seen: Map<string, string> | undefined;
    let prepared: T | undefined;
    if (after) {
      const before = await this.read(o);
      seen = new Map([...before].map(([n, d]) => [n, d.hash]));
      const next = new Map([...before].map(([n, d]) => [n, d.content]));
      for (const name of names) {
        const content = files[name];
        if (content == null) next.delete(name);
        else next.set(name, content);
      }
      prepared = await after.prepare(next);
    }
    return this.db.transaction(async (tx) => {
      await lockOwner(tx, o);
      const locked = await tx
        .select({
          name: configDocuments.name,
          hash: configDocuments.hash,
          content: configDocuments.content,
        })
        .from(configDocuments)
        .where(and(eq(configDocuments.ownerKind, o.kind), eq(configDocuments.ownerId, o.id)))
        .for("update");
      const current = new Map(locked.map((r) => [r.name, r.hash]));
      if (base) {
        for (const [name, hash] of Object.entries(base))
          if ((current.get(name) ?? null) !== hash) throw stale();
      }
      // What `prepare` parsed must still be the owner's documents.
      if (seen && (seen.size !== current.size || [...seen].some(([n, h]) => current.get(n) !== h)))
        throw stale();
      const hashes: Record<string, string> = {};
      const removed = names.filter((n) => files[n] === null);
      if (removed.length > 0) {
        await tx
          .delete(configDocuments)
          .where(
            and(
              eq(configDocuments.ownerKind, o.kind),
              eq(configDocuments.ownerId, o.id),
              inArray(configDocuments.name, removed),
            ),
          );
      }
      for (const name of names) {
        const content = files[name];
        if (content == null) continue;
        const hash = sha256(content);
        hashes[name] = hash;
        await tx
          .insert(configDocuments)
          .values({ ownerKind: o.kind, ownerId: o.id, name, content, hash })
          .onConflictDoUpdate({
            target: [configDocuments.ownerKind, configDocuments.ownerId, configDocuments.name],
            set: { content, hash, updatedAt: new Date() },
          });
      }
      if (after) await after.commit(tx, prepared as T);
      return hashes;
    });
  }

  /** Deletes every document of the owner, under the owner's lock as `write`; `after` runs in the same transaction. */
  async removeOwner(o: DocOwner, after?: (tx: DocsTx) => Promise<void>): Promise<void> {
    await this.db.transaction(async (tx) => {
      await lockOwner(tx, o);
      await tx
        .delete(configDocuments)
        .where(and(eq(configDocuments.ownerKind, o.kind), eq(configDocuments.ownerId, o.id)));
      await after?.(tx);
    });
  }

  async owners(kind: DocOwner["kind"]): Promise<string[]> {
    const rows = await this.db
      .selectDistinct({ id: configDocuments.ownerId })
      .from(configDocuments)
      .where(eq(configDocuments.ownerKind, kind))
      .orderBy(configDocuments.ownerId);
    return rows.map((r) => r.id);
  }
}
