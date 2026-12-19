import { randomUUID } from "node:crypto";
import { type Db, schema, type UploadRow } from "@brownie/db";
import type { MessageAttachment } from "@brownie/shared";
import { and, count, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import type { RuntimeLog } from "../agents/agent-runtime.ts";
import { ownerRef } from "../agents/workspace-owner.ts";
import type { DriveClient } from "../drive/client.ts";
import { onRunner } from "../drive/folders.ts";
import { type AgentRecord, agentRecords } from "../principals/principal-store.ts";
import { SYSTEM } from "../principals/viewer.ts";
import { type RunnerRegistry, UNKNOWN_RUNNER } from "../runners/registry.ts";
import type { KeyedMutex } from "../workspace/lock.ts";
import { storedUploadName } from "./names.ts";
import { type Refusal, type Sniffed, sniffType } from "./sniff.ts";
import { UploadStore } from "./store.ts";

const { uploads } = schema;

/** U3 §13.5 (Q42): an upload never attached to a sent message is deleted after this long. */
export const UNSENT_TTL_MS = 24 * 3_600_000;

export type UploadInfo = {
  uploadId: string;
  kind: MessageAttachment["kind"];
  bytes: number;
  width?: number;
  height?: number;
  name: string;
};
export const uploadInfo = (r: UploadRow): UploadInfo => ({
  uploadId: r.id,
  kind: r.kind,
  bytes: r.bytes,
  ...(r.width !== null ? { width: r.width } : {}),
  ...(r.height !== null ? { height: r.height } : {}),
  name: r.originalName,
});

/** Review M1/m3: per (agent, uploader) unsent caps; concurrent streams per (agent, uploader) and per agent. */
export const MAX_UNSENT_FILES = 20;
export const MAX_UNSENT_BYTES = 200 * 1024 * 1024;
export const MAX_IN_FLIGHT_PER_UPLOADER = 3;
export const MAX_IN_FLIGHT_PER_AGENT = 6;

/** Too many unsent uploads, or too many streaming at once (429 `too_many_uploads`). */
export class UploadLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UploadLimitError";
  }
}

/** The agent ended while the upload streamed: its partial file was deleted. */
export class UploadAgentEndedError extends Error {
  constructor(
    readonly code: "agent_archived" | "agent_terminated",
    message: string,
  ) {
    super(message);
    this.name = "UploadAgentEndedError";
  }
}

export interface UploadServiceDeps {
  db: Db;
  /** The drive the uploads are files on. */
  drive: DriveClient;
  /** The workspace lock: a terminated agent's workspace is deleted under it. */
  lock: KeyedMutex;
  log: RuntimeLog;
  /**
   * The runner the agent's workspace runs on, as the session code reads it (`cwdOf`): the running process's, else its
   * agent.yaml's; undefined while that doesn't parse.
   */
  runnerOf: (agentId: string) => Promise<string | undefined>;
  /** The live runners: where the drive is mounted on an agent's runner. */
  runners: Pick<RunnerRegistry, "get">;
  now?: () => Date;
}

/** Upload rows plus their files on the drive, in each agent's `uploads/` folder (U3 §13.5, runners spec §7.7). */
export class UploadService {
  private readonly store: UploadStore;
  constructor(private readonly d: UploadServiceDeps) {
    this.store = new UploadStore(d.drive);
  }
  /** Streams under way per agent id. */
  private readonly inFlight = new Map<string, number>();

  private now(): Date {
    return this.d.now?.() ?? new Date();
  }
  /** The ref the agent's workdir and workspace lock are named by (spec §4.4): its workspace owner's. */
  private async ref(agentId: string) {
    const [a] = await this.d.db
      .select({
        id: schema.agents.id,
        kind: schema.agents.kind,
        reportsTo: schema.agents.reportsTo,
      })
      .from(schema.agents)
      .where(eq(schema.agents.id, agentId));
    if (!a) throw new Error(`No principal ${agentId}`);
    return ownerRef(this.d.db, a);
  }

  /**
   * The uploads' paths as the agent's runner shows them (`<driveRoot>/agents/<ref>/uploads/<stored>`), on the runner
   * its workspace runs on now (a running process keeps the runner it started on); or why they can't be shown.
   */
  async attachedPaths(agentId: string, rows: UploadRow[]): Promise<string[] | { refused: string }> {
    const ref = await this.ref(agentId);
    const name = await this.d.runnerOf(agentId);
    if (name === undefined)
      return { refused: "This agent's config has errors; fix it before sending files." };
    const runner = this.d.runners.get(name);
    if (!runner) return { refused: UNKNOWN_RUNNER(name) };
    const { driveRoot } = runner.isolation.paths(ref);
    return rows.map((r) => onRunner(driveRoot, r.storedPath));
  }

  /**
   * Streams `source` into the agent's `uploads/` folder on the drive, then records the row. An empty file returns the
   * refusal; over the limit throws `UploadTooLargeError` (or the drive's own 413); an agent that ended meanwhile loses
   * the file and throws `UploadAgentEndedError`.
   */
  async create(
    agent: AgentRecord,
    uploaderId: string,
    name: string,
    source: AsyncIterable<Buffer | Uint8Array>,
  ): Promise<UploadInfo | Refusal> {
    const [unsent] = await this.d.db
      .select({ n: count(), bytes: sql<string>`coalesce(sum(${uploads.bytes}), 0)` })
      .from(uploads)
      .where(
        and(
          eq(uploads.agentId, agent.id),
          eq(uploads.uploaderId, uploaderId),
          isNull(uploads.messageId),
        ),
      );
    if ((unsent?.n ?? 0) >= MAX_UNSENT_FILES || Number(unsent?.bytes ?? 0) >= MAX_UNSENT_BYTES)
      throw new UploadLimitError(
        "Too many files are waiting to be sent; send or remove some first.",
      );
    // Review m3: slots per (agent, uploader) under a per-agent total, so one slow uploader can't hold them all.
    const mine = `${agent.id}:${uploaderId}`;
    if (
      (this.inFlight.get(mine) ?? 0) >= MAX_IN_FLIGHT_PER_UPLOADER ||
      (this.inFlight.get(agent.id) ?? 0) >= MAX_IN_FLIGHT_PER_AGENT
    )
      throw new UploadLimitError("Too many uploads at once; wait for one to finish.");
    const bump = (key: string, by: number) => {
      const n = (this.inFlight.get(key) ?? 0) + by;
      if (n > 0) this.inFlight.set(key, n);
      else this.inFlight.delete(key);
    };
    bump(mine, 1);
    bump(agent.id, 1);
    try {
      return await this.createLocked(agent, uploaderId, name, source);
    } finally {
      bump(mine, -1);
      bump(agent.id, -1);
    }
  }

  private async createLocked(
    agent: AgentRecord,
    uploaderId: string,
    name: string,
    source: AsyncIterable<Buffer | Uint8Array>,
  ): Promise<UploadInfo | Refusal> {
    const id = randomUUID();
    const at = this.now();
    const written = await this.store.write(await this.ref(agent.id), source, {
      storedName: storedUploadName(at, id, name),
    });
    if ("status" in written) return written;
    let row: UploadRow;
    try {
      row = await this.d.lock.run(await this.ref(agent.id), async () => {
        // Re-read under the lock, by the id of the row the route already resolved with its viewer.
        const [now] = await agentRecords(this.d.db, SYSTEM, eq(schema.agents.id, agent.id));
        if (!now || now.archivedAt || now.terminatedAt || now.workspaceDeletedAt)
          throw now?.archivedAt && !now.terminatedAt
            ? new UploadAgentEndedError("agent_archived", `@${agent.handle} is archived.`)
            : new UploadAgentEndedError("agent_terminated", `@${agent.handle} was terminated.`);
        const s = written.sniffed;
        const [r] = await this.d.db
          .insert(uploads)
          .values({
            id,
            agentId: agent.id,
            uploaderId,
            storedPath: written.path,
            originalName: name,
            kind: s.kind,
            bytes: written.bytes,
            sha256: written.sha256,
            width: s.kind === "image" ? s.width : null,
            height: s.kind === "image" ? s.height : null,
            createdAt: at,
          })
          .returning();
        if (!r) throw new Error("the upload insert returned no row");
        return r;
      });
    } catch (err) {
      // Review I2: no file without a row (the row sweep would never find it).
      await this.store.remove(written.path).catch(() => {});
      throw err;
    }
    return uploadInfo(row);
  }

  /** The agent's upload with this id, or undefined. */
  async get(agentId: string, id: string): Promise<UploadRow | undefined> {
    const [r] = await this.d.db
      .select()
      .from(uploads)
      .where(and(eq(uploads.id, id), eq(uploads.agentId, agentId)));
    return r;
  }

  /** The rows with these ids (any agent, any sender: the caller checks). */
  async byIds(ids: string[]): Promise<UploadRow[]> {
    if (!ids.length) return [];
    return this.d.db.select().from(uploads).where(inArray(uploads.id, ids));
  }

  /**
   * The stored bytes and their sniffed type; `gone` when the workspace no longer exists (review M5), `changed` when the
   * file is missing or isn't what was uploaded.
   */
  async read(
    agent: AgentRecord,
    r: UploadRow,
  ): Promise<{ data: Buffer; mime: Sniffed["mime"] } | "gone" | "changed"> {
    if (agent.workspaceDeletedAt) return "gone";
    const data = await this.store
      .read(r.storedPath, { bytes: r.bytes, sha256: r.sha256 })
      .catch(() => undefined);
    if (!data) return "changed";
    const s = sniffType(data);
    if ("status" in s || s.kind !== r.kind) return "changed";
    return { data, mime: s.mime };
  }

  /**
   * Deletes an unsent upload by its uploader: the row first (so a send can't claim it after its file is gone), then
   * the file. Returns what stopped it otherwise.
   */
  async removeUnsent(
    agentId: string,
    r: UploadRow,
    userId: string,
  ): Promise<"removed" | "not_uploader" | "already_sent"> {
    if (r.uploaderId !== userId) return "not_uploader";
    const gone = await this.d.db
      .delete(uploads)
      .where(and(eq(uploads.id, r.id), eq(uploads.uploaderId, userId), isNull(uploads.messageId)))
      .returning({ id: uploads.id });
    if (!gone.length) return "already_sent";
    await this.removeFile(agentId, r.storedPath);
    return "removed";
  }

  private async removeFile(agentId: string, rel: string) {
    try {
      await this.store.remove(rel);
    } catch (err) {
      this.d.log.warn({ err, agent: agentId, path: rel }, "deleting an upload's file failed");
    }
  }

  /** Q42: unsent uploads older than 24 hours lose their row and file. Returns how many. */
  async sweepUnsent(now = this.now()): Promise<number> {
    const cutoff = new Date(now.getTime() - UNSENT_TTL_MS);
    const old = await this.d.db
      .select({ id: uploads.id, storedPath: uploads.storedPath, agentId: uploads.agentId })
      .from(uploads)
      .innerJoin(schema.agents, eq(schema.agents.id, uploads.agentId))
      .where(and(isNull(uploads.messageId), lt(uploads.createdAt, cutoff)));
    let n = 0;
    for (const r of old) {
      const gone = await this.d.db
        .delete(uploads)
        .where(and(eq(uploads.id, r.id), isNull(uploads.messageId)))
        .returning({ id: uploads.id });
      if (!gone.length) continue; // sent meanwhile
      await this.removeFile(r.agentId, r.storedPath);
      n++;
    }
    // Review M2: files no row references (a crash before the insert, a failed delete).
    const live = await this.d.db
      .select({ id: schema.agents.id, handle: schema.principals.handle })
      .from(schema.agents)
      .innerJoin(schema.principals, eq(schema.principals.id, schema.agents.id))
      .where(isNull(schema.agents.workspaceDeletedAt));
    for (const a of live) {
      try {
        const rows = await this.d.db
          .select({ id: uploads.id })
          .from(uploads)
          .where(eq(uploads.agentId, a.id));
        n += await this.store.sweepFiles(await this.ref(a.id), {
          known: new Set(rows.map((r) => r.id)),
          orphanBefore: cutoff,
        });
      } catch (err) {
        this.d.log.warn({ err, agent: a.handle }, "sweeping an agent's upload files failed");
      }
    }
    return n;
  }
}
