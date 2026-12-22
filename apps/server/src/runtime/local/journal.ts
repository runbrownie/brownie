import type { RuntimeJournal } from "@brownie/db";
import { thisMachineRun } from "../../runners/connection/this-machine.ts";
import type { RunnerConnection } from "../../runners/types.ts";

/** One row of `ps -A -o pid=,ppid=,lstart=`. `start` is the start time, whitespace-normalized. */
export interface PsRow {
  pid: number;
  ppid: number;
  start: string;
}

type JournaledPid = { pid: number; start: string };

/** The wait between SIGTERM and SIGKILL (spec §12). */
const REAP_WAIT_MS = 3_000;
/**
 * `ps` in a clean env with a C locale, which keeps `lstart` in one format between the snapshot and the reap. `env -i`
 * because the Connection's `run` takes no env.
 */
const PS = ["env", "-i", `PATH=${process.env.PATH ?? "/usr/bin:/bin"}`, "LC_ALL=C", "ps"];
/** `ps` runs inside the agent's job: a hung one must not block the agent. */
const PS_TIMEOUT_MS = 5_000;

/** `lstart` pads single-digit days ("Nov  9"); collapse runs of whitespace so the comparison is exact. */
const norm = (s: string) => s.trim().replace(/\s+/g, " ");

const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(\S.*?)\s*$/;

export function parsePs(out: string): PsRow[] {
  const rows: PsRow[] = [];
  for (const line of out.split("\n")) {
    const m = PS_LINE.exec(line);
    if (!m) continue;
    rows.push({ pid: Number(m[1]), ppid: Number(m[2]), start: norm(m[3] ?? "") });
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

/** A pid we may ever signal: a real process, never init, never a process group, never the server itself. */
const signallable = (p: JournaledPid) =>
  Number.isSafeInteger(p.pid) && p.pid > 1 && p.pid !== process.pid && p.start.length > 0;

type Run = Pick<RunnerConnection, "run">;

async function psOver(connection: Run): Promise<string> {
  const r = await connection.run([...PS, "-A", "-o", "pid=,ppid=,lstart="], {
    timeoutMs: PS_TIMEOUT_MS,
  });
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

/**
 * The local runtime's process journal (spec §12): snapshots the harness's process tree with start times, and reaps
 * it, signalling a journaled pid only while its start time still matches (a reused pid is never ours).
 */
export class ProcessJournal {
  private readonly ps: () => Promise<string>;
  private readonly startOf: (pid: number) => Promise<string | undefined>;
  private readonly kill: (pid: number, sig: NodeJS.Signals) => void;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly parentPid: number;

  constructor(
    d: {
      /** Where `ps` runs (the runner's Connection); this machine by default. */
      connection?: Run;
      ps?: () => Promise<string>;
      startOf?: (pid: number) => Promise<string | undefined>;
      kill?: (pid: number, sig: NodeJS.Signals) => void;
      sleep?: (ms: number) => Promise<void>;
      /** The harness's expected parent: the server, which spawns it directly (the local transport). */
      parentPid?: number;
    } = {},
  ) {
    const connection = d.connection ?? { run: thisMachineRun };
    this.ps = d.ps ?? (() => psOver(connection));
    this.startOf = d.startOf ?? ((pid) => startOver(connection, pid));
    this.kill = d.kill ?? ((pid, sig) => process.kill(pid, sig));
    this.sleep = d.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.parentPid = d.parentPid ?? process.pid;
  }

  /**
   * The harness process and its descendants now. Throws when its pid isn't running, or isn't the server's child: once the
   * server reaped it its pid may be reused, and a stranger's tree must never be journaled (so never reaped).
   */
  async snapshot(harnessPid: number): Promise<{
    proc: { pid: number; start: string };
    descendants: { pid: number; start: string }[];
  }> {
    const rows = parsePs(await this.ps());
    const proc = rows.find((r) => r.pid === harnessPid);
    if (!proc) throw new Error(`process ${harnessPid} is not running`);
    if (proc.ppid !== this.parentPid)
      throw new Error(`process ${harnessPid} is not the server's child (parent ${proc.ppid})`);
    return {
      proc: { pid: proc.pid, start: proc.start },
      descendants: descendants(rows, harnessPid).map(({ pid, start }) => ({ pid, start })),
    };
  }

  /** SIGTERM every journaled pid whose start time still matches; 3 s; SIGKILL survivors that still match. Returns how many were signalled. */
  async reap(j: Pick<RuntimeJournal, "proc" | "descendants">): Promise<number> {
    const seen = new Set<number>();
    const journaled = [...(j.proc ? [j.proc] : []), ...(j.descendants ?? [])].filter((p) => {
      if (!signallable(p) || seen.has(p.pid)) return false;
      seen.add(p.pid);
      return true;
    });
    const signalled: JournaledPid[] = [];
    for (const p of journaled)
      if (await this.matches(p)) if (this.signal(p.pid, "SIGTERM")) signalled.push(p);
    if (!signalled.length) return 0;
    await this.sleep(REAP_WAIT_MS);
    for (const p of signalled) if (await this.matches(p)) this.signal(p.pid, "SIGKILL");
    return signalled.length;
  }

  private async matches(p: JournaledPid): Promise<boolean> {
    const now = await this.startOf(p.pid);
    return now !== undefined && norm(now) === norm(p.start);
  }

  /** False when the process is already gone (or not ours to signal). */
  private signal(pid: number, sig: NodeJS.Signals): boolean {
    try {
      this.kill(pid, sig);
      return true;
    } catch {
      return false;
    }
  }
}
