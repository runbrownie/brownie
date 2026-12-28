import type { DriveClient, FileChange } from "../drive/client.ts";

const KINDS: FileChange[] = ["create", "write", "edit", "move", "delete", "restore"];
const AT_ONCE = 4;
/** The longest the answer waits for one folder, and for all of them. */
const FOLDER_LIMIT_MS = 5000;
const LIMIT_MS = 10_000;

const tookTooLong = () => new Error("The drive took too long.");

/**
 * `ask`'s answer, unless it takes longer than `FOLDER_LIMIT_MS` or `all` aborts first. The signal `ask` gets aborts then,
 * and once there is an answer or a failure.
 */
async function inTime<T>(all: AbortSignal, ask: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const own = new AbortController();
  const stop = () => own.abort(tookTooLong());
  const timer = setTimeout(stop, FOLDER_LIMIT_MS);
  all.addEventListener("abort", stop);
  const late = new Promise<never>((_, reject) => {
    own.signal.addEventListener("abort", () => reject(own.signal.reason));
  });
  try {
    return await Promise.race([ask(own.signal), late]);
  } finally {
    clearTimeout(timer);
    all.removeEventListener("abort", stop);
    own.abort();
  }
}

/**
 * When a file in each folder last changed, by the folder's `id`. A folder without a change, or whose time the drive
 * doesn't give in time, is left out. The answer takes no longer than `LIMIT_MS`.
 */
export async function lastChanges(
  d: { drive: Pick<DriveClient, "lastChange">; log: { warn(o: object, msg: string): void } },
  folders: { id: string; path: string }[],
): Promise<Record<string, string>> {
  const changes: Record<string, string> = {};
  const queue = [...folders];
  const all = new AbortController();
  const timer = setTimeout(() => all.abort(), LIMIT_MS);
  let answered = 0;
  let failure: unknown;
  const worker = async () => {
    while (!all.signal.aborted) {
      const f = queue.shift();
      if (f === undefined) return;
      try {
        const at = await inTime(all.signal, (signal) =>
          d.drive.lastChange(f.path, KINDS, { signal }),
        );
        answered++;
        if (at !== undefined) changes[f.id] = at;
      } catch (err) {
        failure ??= err;
      }
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, worker));
  clearTimeout(timer);
  const leftOut = folders.length - answered;
  if (leftOut > 0)
    d.log.warn({ err: failure, leftOut }, "Reading shared folders' last changes left some out");
  return changes;
}
