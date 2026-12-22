import { type Db, schema } from "@brownie/db";
import { THIS_MACHINE_DOCKER, THIS_MACHINE_HOST } from "@brownie/shared";
import { and, eq, isNull, ne, or } from "drizzle-orm";
import { storedRunner } from "../agents/config-store.ts";
import { HOST_RUNNERS_OFF } from "../config.ts";
import {
  NO_DOCKER_ENGINE,
  type RegisteredRunner,
  RunnerRegistry,
  type RunnerRow,
} from "./registry.ts";
import type { RunnerConnection, RunnerIsolation } from "./types.ts";

/** This machine's two rows, upserted at every boot (runners spec §6.2). */
const THIS_MACHINE_ROWS = [
  { name: THIS_MACHINE_DOCKER, isolation: "docker" },
  { name: THIS_MACHINE_HOST, isolation: "host" },
] as const;

/** Inserts the two this-machine rows when missing; an existing row is left as it is (its id is the runner of record). */
export async function upsertThisMachineRunners(db: Pick<Db, "insert">): Promise<void> {
  await db
    .insert(schema.runners)
    .values(THIS_MACHINE_ROWS.map((r) => ({ ...r, connection: "this_machine" as const })))
    .onConflictDoNothing({ target: schema.runners.name });
}

/**
 * Why one of this machine's runners is unavailable, or undefined when it is usable (runners spec §6.2): Docker needs
 * an answering Docker Engine; Host needs `BROWNIE_ALLOW_HOST_RUNNERS=true`.
 */
export function thisMachineUnavailable(i: {
  isolation: "host" | "docker";
  dockerAnswered: boolean;
  allowHostRunners: boolean;
}): string | undefined {
  if (i.isolation === "host") return i.allowHostRunners ? undefined : HOST_RUNNERS_OFF;
  return i.dockerAnswered ? undefined : NO_DOCKER_ENGINE;
}

/**
 * Boot (runners spec §6.2): asks this machine's Docker Engine once (`checkDocker`), upserts the two this-machine rows
 * and builds the registry from every row. Both rows are always listed; each is usable only when available.
 */
export async function bootRunners(d: {
  db: Db;
  /** This machine's one Connection, shared by its two runners. */
  connection: RunnerConnection & { checkDocker(): Promise<boolean> };
  isolations: { host: RunnerIsolation; docker: RunnerIsolation };
  /** `BROWNIE_ALLOW_HOST_RUNNERS`, read at each status (the config's, as every other reader of it). */
  allowHostRunners: () => boolean;
}): Promise<RunnerRegistry> {
  let dockerAnswered = await d.connection.checkDocker();
  await upsertThisMachineRunners(d.db);
  const build = (row: RunnerRow): RegisteredRunner | undefined => {
    // SSH runners are built from Stack 2 on.
    if (row.connection !== "this_machine") return undefined;
    const isolation = recordingRunnerOfRecord(
      row.isolation === "host" ? d.isolations.host : d.isolations.docker,
      (ownerId) => recordWorkloadRunner(d.db, ownerId, row.id),
    );
    return {
      runner: { id: row.id, name: row.name, connection: d.connection, isolation },
      unavailable: () =>
        thisMachineUnavailable({
          isolation: row.isolation,
          dockerAnswered,
          allowHostRunners: d.allowHostRunners(),
        }),
      ...(row.isolation === "docker"
        ? {
            recheck: async () => {
              dockerAnswered = await d.connection.checkDocker();
            },
          }
        : {}),
    };
  };
  const registry = new RunnerRegistry({
    load: () => d.db.select().from(schema.runners),
    build,
  });
  await registry.reload();
  return registry;
}

/**
 * The agent's runner of record (`agents.workload_runner_id`, the runner its workload lives on) becomes this runner,
 * unless it already is. Reconcile reads it (spec §6.5); a move writes it too (spec §6.6).
 */
export async function recordWorkloadRunner(
  db: Pick<Db, "update">,
  ownerId: string,
  runnerId: string,
): Promise<void> {
  await db
    .update(schema.agents)
    .set({ workloadRunnerId: runnerId })
    .where(
      and(
        eq(schema.agents.id, ownerId),
        or(isNull(schema.agents.workloadRunnerId), ne(schema.agents.workloadRunnerId, runnerId)),
      ),
    );
}

/**
 * The isolation as a registry runner holds it: every `ensure` first records the runner as the owner's runner of
 * record, before anything is created there, so a workload never exists on a runner its agent doesn't name. Everything
 * else is the isolation's own.
 */
export function recordingRunnerOfRecord(
  isolation: RunnerIsolation,
  record: (ownerId: string) => Promise<void>,
): RunnerIsolation {
  return new Proxy(isolation, {
    get(target, prop) {
      if (prop === "ensure")
        return async (...[w, signal]: Parameters<RunnerIsolation["ensure"]>) => {
          await record(w.ownerId);
          return target.ensure(w, signal);
        };
      const v = Reflect.get(target, prop, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

/**
 * How many agents name each runner (runners spec §14): agent.yaml's `runner` of every agent that isn't terminated or
 * deleted, read leniently. A session has no agent.yaml of its own, so it isn't counted.
 */
export async function agentsPerRunner(db: Db): Promise<Map<string, number>> {
  const rows = await db
    .select({ content: schema.configDocuments.content })
    .from(schema.configDocuments)
    .innerJoin(schema.agents, eq(schema.agents.id, schema.configDocuments.ownerId))
    .where(
      and(
        eq(schema.configDocuments.ownerKind, "agent"),
        eq(schema.configDocuments.name, "agent.yaml"),
        isNull(schema.agents.terminatedAt),
        isNull(schema.agents.deletedAt),
      ),
    );
  const counts = new Map<string, number>();
  for (const { content } of rows) {
    const name = storedRunner(content);
    if (name !== null) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return counts;
}
