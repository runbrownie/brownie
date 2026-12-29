/**
 * `p`'s outcome, or a rejection with the signal's reason as soon as that aborts. Nothing stops what `p` stands for: it
 * goes on unwatched.
 */
export function orAborted<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort);
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
  });
}
