/**
 * The Library's purges (spec §9.4): staged checkouts older than an hour, soft-deleted sources past their Undo
 * window (their `/library/<id>` folder on the drive and the row), and drive folders no source row names. Everything
 * runs under `libraryLock`.
 */
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { DriveClient } from "../drive/client.ts";
import { LIBRARY } from "../drive/layout.ts";
import { UNDO_MS } from "./common.ts";
import { HOST_SOURCE, sourceFolder } from "./drive-sync.ts";
import { removeTree } from "./git-fetch.ts";
import { LIBRARY_KEY, libraryLock } from "./locks.ts";
import type { SourcesService, SourcesStore } from "./sources-service.ts";

const PREVIEW_MAX_AGE_MS = 60 * 60 * 1000;
const HOURLY_MS = 60 * 60 * 1000;

export interface SweepDeps {
  sources: SourcesService;
  store: SourcesStore;
  drive: DriveClient;
  now?: () => Date;
  undoMs?: number;
  /** Called after rows were purged (the `library_changed` frame). */
  publish?: () => void;
  log: (message: string, err: unknown) => void;
}

export class LibrarySweep {
  private readonly now: () => Date;
  private readonly undoMs: number;
  private timers = new Set<NodeJS.Timeout>();
  private running = new Set<Promise<void>>();
  private stopped = false;

  constructor(private readonly d: SweepDeps) {
    this.now = d.now ?? (() => new Date());
    this.undoMs = d.undoMs ?? UNDO_MS;
  }

  start(): void {
    this.stopped = false;
    const t = setInterval(() => this.run(() => this.purge()), HOURLY_MS);
    t.unref();
    this.timers.add(t);
  }

  /** A one-shot purge `ms` from now: the end of an Undo window (spec §9.4). */
  purgeAfter(ms: number): void {
    if (this.stopped) return;
    const t = setTimeout(() => {
      this.timers.delete(t);
      this.run(() => this.purge());
    }, ms + 250);
    t.unref();
    this.timers.add(t);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const t of this.timers) {
      clearInterval(t);
      clearTimeout(t);
    }
    this.timers.clear();
    await Promise.allSettled([...this.running]);
  }

  private run(fn: () => Promise<void>): void {
    const p = fn()
      .catch((e) => this.d.log("library purge failed", e))
      .finally(() => this.running.delete(p));
    this.running.add(p);
  }

  /** Boot: no Undo survives a restart and no preview's metadata does, so everything of both goes. */
  async bootPurge(): Promise<void> {
    await this.purge({ boot: true });
    this.d.sources.repairInBackground();
  }

  async purge(o: { boot?: boolean } = {}): Promise<void> {
    const changed = await libraryLock.run(LIBRARY_KEY, async () => {
      await this.purgePreviews(o.boot === true);
      const rows = await this.d.sources.rows();
      let any = false;
      const now = this.now().getTime();
      for (const s of rows) {
        if (s.deletedAt === null) continue;
        if (!o.boot && s.deletedAt.getTime() + this.undoMs > now) continue;
        // One row that can't be removed doesn't stop the rest; the next timer retries it.
        try {
          await this.d.drive.removeFolder(sourceFolder(s.id));
          await this.d.store.delete(s.id);
          any = true;
        } catch (e) {
          this.d.log(`purging source ${s.id} failed`, e);
        }
      }
      await this.purgeCaches();
      return any;
    });
    if (changed) this.d.publish?.();
    this.d.sources.dropOldPreviewMeta();
  }

  private async purgePreviews(all: boolean): Promise<void> {
    const root = this.d.sources.previewRoot;
    const cutoff = this.now().getTime() - PREVIEW_MAX_AGE_MS;
    for (const name of await readdir(root).catch(() => [] as string[])) {
      const p = path.join(root, name);
      const st = await stat(p).catch(() => undefined);
      if (!st || !(all || st.mtimeMs < cutoff)) continue;
      await removeTree(p).catch((e) => this.d.log(`removing preview ${name} failed`, e));
    }
  }

  /** Drive folders of sources whose row is gone (a failed add, a purge cut short). The host mirror stays. */
  private async purgeCaches(): Promise<void> {
    const ids = new Set((await this.d.sources.rows()).map((s) => s.id));
    for (const e of await this.d.drive.list(LIBRARY)) {
      if (e.kind !== "dir" || e.name === HOST_SOURCE || ids.has(e.name)) continue;
      await this.d.drive
        .removeFolder(e.path)
        .catch((err) => this.d.log(`removing library folder ${e.name} failed`, err));
    }
  }
}
