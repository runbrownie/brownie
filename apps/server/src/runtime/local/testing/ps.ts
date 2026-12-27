/**
 * What `ps -A -o pid=,ppid=,state=,lstart=` prints (or with `comm=`, for an entry that names one): a row per process in
 * `running`, after init's, which a real listing always has.
 */
export function psListing(
  running: Iterable<
    readonly [pid: number, start: string | { start: string; comm?: string; state?: string }]
  >,
): string {
  let out = "    1     0 Ss Thu Jan  1 00:00:00 1970\n";
  for (const [pid, p] of running) {
    const { start, comm, state } =
      typeof p === "string" ? { start: p, comm: undefined, state: undefined } : p;
    out += `${pid} 1 ${state ?? "S"} ${comm ? `${comm} ` : ""}${start}\n`;
  }
  return out;
}
