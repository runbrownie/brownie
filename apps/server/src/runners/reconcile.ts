import { type Db, schema } from "@brownie/db";
import { and, eq, inArray, isNotNull, notInArray, or } from "drizzle-orm";
import type { Runner } from "./types.ts";

type Log = {
  info(o: object, msg: string): void;
  warn(o: object, msg: string): void;
  error(o: object, msg: string): void;
};

export type RunnerReconcile = {
  stopped: number;
  removed: number;
  /** False when the runner couldn't be listed: nothing was stopped or removed, and the next reconcile lists it again. */
  listed: boolean;
  /** The owners (agent ids) whose running workload this stopped. */
  stoppedOwners: string[];
  /** The agents whose workload was due to be removed and whose removal failed. */
  removalFailed: string[];
};

/**
 * One runner's leftover workloads, at boot and whenever the runner turns `ready` (runners spec §10.3). The runner's
 * own `list()` names this server's workloads (Docker: the agent containers, and the owners a removal left a sidecar or
 * volumes of, by this server's label and of an agent this database knows, so another server's are never listed; a
 * workload of an owner this database has no agent for is left alone here too). A removal that failed part-way is
 * listed again, so the next reconcile removes the rest.
 *
 * - A workload of a terminated agent, or of an agent recorded on a different runner (it moved away and the old
 *   workload outlived the move), is force-removed, running or stopped. A moved agent's old workload must never keep
 *   running beside the new one, and a workload of the agent's current runner is never removed here.
 * - Any other running workload is stopped (a process lost its client and may still be draining background work).
 * - A workload that isn't running gives back what it holds only while it runs (`freeStopped`: Docker's network and
 *   /28, kept while a browser of it runs), unless its agent has a live process.
 * - A running workload whose agent has a live process (`live`, a runner that came back) is left running.
 * - A runner that throws on `list()` is skipped: with no listing, nothing is stopped or removed.
 *
 * An agent with no runner recorded yet (it never started since the column exists) is not moved: its workload is
 * stopped, never removed. `serverId` names this server in the log lines.
 *
 * After a complete listing, a terminated agent recorded on this runner holds it no longer once its workload was
 * removed here or isn't listed at all (its removal finished while the runner was away): `workload_runner_id` is
 * cleared, so a terminated agent never keeps a runner from being deleted. A failed removal keeps it.
 */
export async function reconcileRunner(d: {
  runner: Runner;
  db: Pick<Db, "select" | "update">;
  serverId: string;
  log: Log;
  /** Whether an agent runs on this runner (a failed listing is then a warning, else an info). */
  inUse?: boolean;
  /** An agent with a live process on its workload: its running workload is never stopped (a runner back ready). */
  live?: (agentId: string) => boolean;
}): Promise<RunnerReconcile> {
  const { runner, log } = d;
  const result: RunnerReconcile = {
    stopped: 0,
    removed: 0,
    listed: true,
    stoppedOwners: [],
    removalFailed: [],
  };
  let listed: Awaited<ReturnType<Runner["isolation"]["list"]>>;
  try {
    listed = await runner.isolation.list();
  } catch (err) {
    const msg = `${runner.name} couldn't be listed; its leftover workloads were not checked`;
    (d.inUse ? log.warn : log.info).call(log, { err, server: d.serverId }, msg);
    return { ...result, listed: false };
  }
  if (!listed.every((w) => w.complete)) return { ...result, listed: false };
  const owners = [...new Set(listed.map((w) => w.ownerId))];
  const rows = owners.length
    ? await d.db
        .select({
          id: schema.agents.id,
          terminatedAt: schema.agents.terminatedAt,
          workloadRunnerId: schema.agents.workloadRunnerId,
        })
        .from(schema.agents)
        .where(inArray(schema.agents.id, owners))
    : [];
  const agents = new Map(rows.map((a) => [a.id, a]));
  const removedTerminated: string[] = [];
  await Promise.all(
    listed.map(async (w) => {
      const a = agents.get(w.ownerId);
      if (!a) return;
      const movedAway = a.workloadRunnerId !== null && a.workloadRunnerId !== runner.id;
      if (a.terminatedAt || movedAway) {
        try {
          // Counted only when the isolation removed something (a forced Host remove has nothing to remove).
          if (await runner.isolation.remove(w, { force: true })) result.removed++;
          if (a.terminatedAt) removedTerminated.push(a.id);
        } catch (err) {
          log.error(
            { err, agent: a.id, runner: runner.name, server: d.serverId },
            "removing an agent's leftover workload failed; the sweep retries",
          );
          result.removalFailed.push(a.id);
        }
        return;
      }
      if (d.live?.(a.id)) return;
      if (!w.running) {
        // Stopped by something else than Brownie (a crash, a reboot): its network and /28 go back to the pool.
        await runner.isolation.freeStopped?.(w).catch((err: unknown) => {
          // Kept until the next reconcile or stop; its next start uses it.
          log.warn(
            { err, agent: a.id, runner: runner.name },
            "freeing a stopped workload's network failed",
          );
        });
        return;
      }
      try {
        // A stop that did nothing (a Host workload has no container) isn't counted: only a workload really stopped is.
        if ((await runner.isolation.stop(w))?.container === "stopped") {
          result.stopped++;
          result.stoppedOwners.push(a.id);
        }
      } catch (err) {
        // The agent's next start stops it before anything else (spec §10 step 2).
        log.error({ err, agent: a.id, runner: runner.name }, "stopping a leftover workload failed");
      }
    }),
  );
  await d.db
    .update(schema.agents)
    .set({ workloadRunnerId: null })
    .where(
      and(
        eq(schema.agents.workloadRunnerId, runner.id),
        isNotNull(schema.agents.terminatedAt),
        or(inArray(schema.agents.id, removedTerminated), notInArray(schema.agents.id, owners)),
      ),
    );
  return result;
}
