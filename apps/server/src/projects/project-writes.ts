import { DriveError, mayLand } from "../drive/client.ts";

/** How long a change that got no clear answer may still be carried out. */
const SETTLE_MS = 60_000;

/**
 * Whether `err` is, or comes from, a failure of the drive after which the change may still land. What the server refuses
 * itself never asked the drive to change anything.
 */
export function mayStillLand(err: unknown): boolean {
  for (let e = err; e instanceof Error; e = e.cause) if (e instanceof DriveError) return mayLand(e);
  return false;
}

/** The changes Brownie makes in projects' folders, counted, so that a delete can wait for them. */
export class ProjectWrites {
  readonly #now: () => number;
  readonly #settleMs: number;
  readonly #running = new Map<string, number>();
  /** Until when a change that got no clear answer may still land. */
  readonly #landing = new Map<string, number>();
  /** Who waits for a project to have no change running. */
  readonly #idle = new Map<string, Set<() => void>>();

  constructor(d: { now?: () => number; settleMs?: number }) {
    this.#now = d.now ?? (() => Date.now());
    this.#settleMs = d.settleMs ?? SETTLE_MS;
  }

  /** Counts `fn` until it settles. One that ends without a clear answer may still land for `settleMs`. */
  async during<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    // A UUID in capitals names the same project.
    const id = projectId.toLowerCase();
    this.#running.set(id, (this.#running.get(id) ?? 0) + 1);
    try {
      return await fn();
    } catch (err) {
      if (mayStillLand(err)) this.#landing.set(id, this.#now() + this.#settleMs);
      throw err;
    } finally {
      const left = (this.#running.get(id) ?? 1) - 1;
      if (left > 0) this.#running.set(id, left);
      else {
        this.#running.delete(id);
        for (const wake of this.#idle.get(id) ?? []) wake();
        this.#idle.delete(id);
      }
    }
  }

  /** Until nothing runs and nothing can still land. Rejects with the signal's reason. */
  async quiet(projectId: string, signal: AbortSignal): Promise<void> {
    const id = projectId.toLowerCase();
    for (;;) {
      signal.throwIfAborted();
      if (this.#running.has(id)) {
        await unlessAborted(signal, (wake) => {
          const waiting = this.#idle.get(id) ?? new Set();
          this.#idle.set(id, waiting.add(wake));
          return () => waiting.delete(wake);
        });
        continue;
      }
      const left = (this.#landing.get(id) ?? 0) - this.#now();
      if (left <= 0) {
        this.#landing.delete(id);
        return;
      }
      await unlessAborted(signal, (wake) => {
        const timer = setTimeout(wake, left);
        return () => clearTimeout(timer);
      });
    }
  }
}

/** Resolves when `start`'s callback is called or the signal aborts. What `start` returns undoes it. */
function unlessAborted(signal: AbortSignal, start: (wake: () => void) => () => void) {
  return new Promise<void>((resolve) => {
    const wake = () => {
      stop();
      signal.removeEventListener("abort", wake);
      resolve();
    };
    const stop = start(wake);
    signal.addEventListener("abort", wake);
  });
}
