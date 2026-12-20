import type { RuntimeJournal } from "@brownie/db";
import { thisMachineRun } from "../../runners/connection/this-machine.ts";
import type { RunnerConnection } from "../../runners/types.ts";

/**
 * One row of `ps -A -o pid=,ppid=,lstart=` (or `pid=,ppid=,comm=,lstart=`). `start` is the start time,
 * whitespace-normalized; `comm` the process's name, when `ps` was asked for it.
 */
export interface PsRow {
  pid: number;
  ppid: number;
  start: string;
  comm?: string;
}

/** A journaled process: its pid and start time, and its name when the journal records names (a remote one). */
type JournaledPid = { pid: number; start: string; comm?: string };

/** The wait between SIGTERM and SIGKILL (spec §12). */
const REAP_WAIT_MS = 3_000;
/**
 * `ps` in a clean env with a C locale, which keeps `lstart` in one format between the snapshot and the reap. `env -i`
 * because the Connection's `run` takes no env.
 */
const PS = ["env", "-i", `PATH=${process.env.PATH ?? "/usr/bin:/bin"}`, "LC_ALL=C", "ps"];
/** `ps` on another machine (an SSH Host): by absolute paths, with the system PATH, never the server's. */
const REMOTE_PS = ["/usr/bin/env", "-i", "PATH=/usr/bin:/bin", "LC_ALL=C", "ps"];
/** `ps` runs inside the agent's job: a hung one must not block the agent. */
const PS_TIMEOUT_MS = 5_000;

/** `lstart` pads single-digit days ("Nov  9"); collapse runs of whitespace so the comparison is exact. */
const norm = (s: string) => s.trim().replace(/\s+/g, " ");

const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(\S.*?)\s*$/;
/** `lstart` in the C locale is five words ("Wed Nov 19 10:00:00 2026"): whatever comes before them is `comm`. */
const LSTART_WORDS = 5;

/** `comm` and `lstart` from the rest of a row: the last five words are the start, any words before them the name. */
function commAndStart(rest: string): { start: string; comm?: string } {
  const words = norm(rest).split(" ");
  if (words.length <= LSTART_WORDS) return { start: words.join(" ") };
  return {
    comm: words.slice(0, -LSTART_WORDS).join(" "),
    start: words.slice(-LSTART_WORDS).join(" "),
  };
}

export function parsePs(out: string): PsRow[] {
  const rows: PsRow[] = [];
  for (const line of out.split("\n")) {
    const m = PS_LINE.exec(line);
    if (!m) continue;
    rows.push({ pid: Number(m[1]), ppid: Number(m[2]), ...commAndStart(m[3] ?? "") });
  }
  return rows;
}

/**
 * Every process under `root` (not `root` itself), breadth first, by parent pid. `setsid` children keep their
 * parent, so they are found; one whose parent already exited was reparented and is only in an earlier snapshot.
 */
export function descendants(rows: PsRow[], root: number): PsRow[] {
  const byParent = new Map<number, PsRow[]>();
  for (const r of rows) {
    const list = byParent.get(r.ppid);
    if (list) list.push(r);
    else byParent.set(r.ppid, [r]);
  }
  const out: PsRow[] = [];
  const seen = new Set<number>([root]);
  const queue = [root];
  for (let pid = queue.shift(); pid !== undefined; pid = queue.shift()) {
    for (const child of byParent.get(pid) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      out.push(child);
      queue.push(child.pid);
    }
  }
  return out;
}

/**
 * A pid we may ever signal: a real process with a start time, never init, never a process group, never the server
 * itself; on another machine (`remote`) only with its name too. An entry of any other shape (a journal file someone
 * edited or a cut-off write left) is never signalled, and never throws.
 */
const signallable = (p: JournaledPid, remote: boolean) =>
  typeof p === "object" &&
  p !== null &&
  Number.isSafeInteger(p.pid) &&
  p.pid > 1 &&
  p.pid !== process.pid &&
  typeof p.start === "string" &&
  p.start.length > 0 &&
  (!remote || (typeof p.comm === "string" && p.comm.length > 0));

type Run = Pick<RunnerConnection, "run">;

async function psOver(connection: Run, remote: boolean): Promise<string> {
  const cmd = remote
    ? [...REMOTE_PS, "-A", "-o", "pid=,ppid=,comm=,lstart="]
    : [...PS, "-A", "-o", "pid=,ppid=,lstart="];
  const r = await connection.run(cmd, { timeoutMs: PS_TIMEOUT_MS });
  if (r.code !== 0)
    throw new Error(r.timedOut ? "ps timed out" : `ps failed: ${r.stderr.trim() || r.code}`);
  return r.stdout;
}

/** The pid's start time, or undefined when it is gone or `ps` failed (then nothing is signalled: fail closed). */
async function startOver(connection: Run, pid: number): Promise<string | undefined> {
  try {
    // `ps -p` exits 1 for a pid that doesn't exist
    const r = await connection.run([...PS, "-o", "lstart=", "-p", String(pid)], {
      timeoutMs: PS_TIMEOUT_MS,
    });
    if (r.code !== 0) return undefined;
    return norm(r.stdout) || undefined;
  } catch {
    return undefined;
  }
}

/** The pid's name and start time (`ps -o pid=,comm=,lstart=`), or undefined when it is gone or `ps` failed. */
async function identityOver(
  connection: Run,
  pid: number,
): Promise<{ start: string; comm?: string } | undefined> {
  try {
    const r = await connection.run([...REMOTE_PS, "-o", "pid=,comm=,lstart=", "-p", String(pid)], {
      timeoutMs: PS_TIMEOUT_MS,
    });
    if (r.code !== 0) return undefined;
    const m = /^\s*(\d+)\s+(\S.*?)\s*$/.exec(r.stdout.split("\n")[0] ?? "");
    if (!m || Number(m[1]) !== pid) return undefined;
    const found = commAndStart(m[2] ?? "");
    return found.comm === undefined ? undefined : found;
  } catch {
    return undefined;
  }
}

/** Signals one pid on another machine through its Connection (`/bin/kill`); throws when it wasn't signalled. */
async function killOver(connection: Run, pid: number, sig: NodeJS.Signals): Promise<void> {
  const r = await connection.run(["/bin/kill", "-s", sig.replace(/^SIG/, ""), "--", String(pid)], {
    timeoutMs: PS_TIMEOUT_MS,
  });
  if (r.code !== 0) throw new Error(`kill ${sig} ${pid} failed: ${r.stderr.trim() || r.code}`);
}

/** A journaled entry as stored: its name only when it has one, so a local entry keeps its pid and start alone. */
const entry = (r: { pid: number; start: string; comm?: string }): JournaledPid => ({
  pid: r.pid,
  start: r.start,
  ...(r.comm !== undefined ? { comm: r.comm } : {}),
});

/**
 * The process journal (spec §12): snapshots the harness's process tree with start times, and reaps it, signalling a
 * journaled pid only while its start time (and its name, when the journal recorded one) still matches: a reused pid
 * is never ours. This machine's local runtime records pid and start time; an SSH Host's (`remote`) records the name
 * too, from `ps -o pid=,comm=,lstart=`, and signals through its Connection.
 */
export class ProcessJournal {
  private readonly ps: () => Promise<string>;
  private readonly identityOf: (
    pid: number,
  ) => Promise<{ start: string; comm?: string } | undefined>;
  private readonly kill: (pid: number, sig: NodeJS.Signals) => unknown;
  private readonly sleep: (ms: number) => Promise<void>;
  /** The harness's expected parent; undefined (remote) when it has none to check. */
  private readonly parentPid: number | undefined;
  /** The processes are on another machine: an entry is reaped only with its name. */
  private readonly remote: boolean;

  constructor(
    d: {
      /** Where `ps` runs (the runner's Connection); this machine by default. */
      connection?: Run;
      /**
       * The processes are on another machine (an SSH Host): `ps` and `kill` run through `connection` with the system
       * PATH, every entry records its name, and the harness's parent isn't checked (it is the remote's own process,
       * found by its pid file).
       */
      remote?: boolean;
      ps?: () => Promise<string>;
      startOf?: (pid: number) => Promise<string | undefined>;
      kill?: (pid: number, sig: NodeJS.Signals) => unknown;
      sleep?: (ms: number) => Promise<void>;
      /** The harness's expected parent: the server, which spawns it directly (the local transport). */
      parentPid?: number;
    } = {},
  ) {
    const connection = d.connection ?? { run: thisMachineRun };
    const remote = d.remote ?? false;
    this.remote = remote;
    this.ps = d.ps ?? (() => psOver(connection, remote));
    const startOf = d.startOf;
    this.identityOf = startOf
      ? async (pid) => {
          const start = await startOf(pid);
          return start === undefined ? undefined : { start };
        }
      : remote
        ? (pid) => identityOver(connection, pid)
        : async (pid) => {
            const start = await startOver(connection, pid);
            return start === undefined ? undefined : { start };
          };
    this.kill =
      d.kill ??
      (remote
        ? (pid, sig) => killOver(connection, pid, sig)
        : (pid, sig) => process.kill(pid, sig));
    this.sleep = d.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.parentPid = remote ? d.parentPid : (d.parentPid ?? process.pid);
  }

  /**
   * The harness process and its descendants now. Throws when its pid isn't running, or isn't the server's child: once the
   * server reaped it its pid may be reused, and a stranger's tree must never be journaled (so never reaped).
   */
  async snapshot(harnessPid: number): Promise<{
    proc: JournaledPid;
    descendants: JournaledPid[];
  }> {
    const rows = parsePs(await this.ps());
    const proc = rows.find((r) => r.pid === harnessPid);
    if (!proc) throw new Error(`process ${harnessPid} is not running`);
    if (this.parentPid !== undefined && proc.ppid !== this.parentPid)
      throw new Error(`process ${harnessPid} is not the server's child (parent ${proc.ppid})`);
    return {
      proc: entry(proc),
      descendants: descendants(rows, harnessPid).map(entry),
    };
  }

  /**
   * SIGTERM every journaled pid whose start time (and name, remote) still matches; 3 s; SIGKILL survivors that still
   * match. Returns how many were signalled.
   */
  async reap(j: Pick<RuntimeJournal, "proc" | "descendants">): Promise<number> {
    const seen = new Set<number>();
    const journaled = [...(j.proc ? [j.proc] : []), ...(j.descendants ?? [])].filter((p) => {
      if (!signallable(p, this.remote) || seen.has(p.pid)) return false;
      seen.add(p.pid);
      return true;
    });
    const signalled: JournaledPid[] = [];
    for (const p of journaled)
      if (await this.matches(p)) if (await this.signal(p.pid, "SIGTERM")) signalled.push(p);
    if (!signalled.length) return 0;
    await this.sleep(REAP_WAIT_MS);
    for (const p of signalled) if (await this.matches(p)) await this.signal(p.pid, "SIGKILL");
    return signalled.length;
  }

  /** The reap rule: the start time matches, and so does the name when the entry recorded one (a missing name fails). */
  private async matches(p: JournaledPid): Promise<boolean> {
    const now = await this.identityOf(p.pid);
    if (now === undefined || norm(now.start) !== norm(p.start)) return false;
    return p.comm === undefined || now.comm === p.comm;
  }

  /** False when the process is already gone (or not ours to signal). */
  private async signal(pid: number, sig: NodeJS.Signals): Promise<boolean> {
    try {
      await this.kill(pid, sig);
      return true;
    } catch {
      return false;
    }
  }
}
