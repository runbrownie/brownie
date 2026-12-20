import { type Db, schema } from "@brownie/db";
import {
  RUNNER_AGENTS_PAGE,
  type RunnerAgent,
  type RunnerCheckDto,
  THIS_MACHINE_DOCKER,
  THIS_MACHINE_HOST,
} from "@brownie/shared";
import { and, eq, isNotNull, isNull, ne, or } from "drizzle-orm";
import { storedRunner } from "../agents/config-store.ts";
import { HOST_RUNNERS_OFF } from "../config.ts";
import { withTimeout } from "../with-timeout.ts";
import {
  NO_DOCKER_ENGINE,
  type RegisteredRunner,
  RunnerRegistry,
  type RunnerRow,
} from "./registry.ts";
import type { Runner, RunnerConnection, RunnerIsolation } from "./types.ts";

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

/**
 * The order of a runner's check rows (runners spec §13.3, both isolations merged: a runner has one list, so they never
 * clash). A row this list doesn't know comes after the known ones, in the order it came.
 */
const CHECK_ORDER = [
  "connection",
  "linux",
  "docker",
  "streamlocal",
  "fusermount",
  "mindmount",
  "bwn",
  "harness_claude",
  "harness_codex",
  "glibc",
  "fuse",
  "shared_root",
  "storage_private",
  "sysbox",
  "server_address",
  "lan",
  "plain_http",
];

/** Rows in the spec's order, whatever order the isolation produced them in. */
export function inSpecOrder(rows: RunnerCheckDto[]): RunnerCheckDto[] {
  const rank = (id: string) => {
    const i = CHECK_ORDER.indexOf(id);
    return i === -1 ? CHECK_ORDER.length : i;
  };
  return rows
    .map((row, i) => ({ row, i }))
    .sort((a, b) => rank(a.row.id) - rank(b.row.id) || a.i - b.i)
    .map((x) => x.row);
}

export type CheckState = {
  checks: RunnerCheckDto[];
  lastCheckedAt: Date | null;
  checking: boolean;
};

/** A check that hasn't ended after this long is given up (its connection may hang); the previous rows stay. */
export const RUNNER_CHECK_TIMEOUT_MS = 5 * 60_000;

/**
 * Each runner's last check result, kept in memory (runners spec §13.3): rows in the spec's order and when they were
 * taken. A check runs in the background; a second request while one runs joins it. A check that throws, or outlasts
 * `timeoutMs`, leaves the previous rows and their time as they were. A check still running when its runner is
 * forgotten (deleted) writes nothing when it ends.
 */
export class RunnerChecks {
  private readonly last = new Map<string, { checks: RunnerCheckDto[]; at: Date }>();
  private readonly running = new Map<string, { run: Promise<void>; forgotten: boolean }>();
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly d: {
      now?: () => Date;
      onError?: (err: unknown) => void;
      timeoutMs?: number;
    } = {},
  ) {}

  get(name: string): CheckState {
    const l = this.last.get(name);
    return {
      checks: l?.checks ?? [],
      lastCheckedAt: l?.at ?? null,
      checking: this.running.has(name),
    };
  }

  /** How many rows of the last check warn and how many failed (a failed row also makes the runner's status). */
  counts(name: string): { warnings: number; failed: number } {
    const rows = this.last.get(name)?.checks ?? [];
    return {
      warnings: rows.filter((c) => c.status === "warning").length,
      failed: rows.filter((c) => c.status === "failed").length,
    };
  }

  /** The last check's first failed row, in the spec's order (runners spec §6.4: the runner isn't ready). */
  firstFailed(name: string): RunnerCheckDto | undefined {
    return this.last.get(name)?.checks.find((c) => c.status === "failed");
  }

  /** Called each time a runner's rows change (a check ended, or the runner was forgotten); returns the unsubscribe. */
  onResult(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  /** Starts the runner's check in the background; resolves when it ends (the route doesn't wait). */
  start(runner: Pick<Runner, "name" | "isolation">): Promise<void> {
    const running = this.running.get(runner.name);
    if (running) return running.run;
    const entry = { run: Promise.resolve(), forgotten: false };
    entry.run = (async () => {
      try {
        const rows = await withTimeout(
          Promise.resolve().then(() => runner.isolation.check()),
          this.d.timeoutMs ?? RUNNER_CHECK_TIMEOUT_MS,
          `The check of ${runner.name} didn't end in time.`,
        );
        if (!entry.forgotten) {
          this.last.set(runner.name, {
            checks: inSpecOrder(rows),
            at: this.d.now?.() ?? new Date(),
          });
          this.changed();
        }
      } catch (err) {
        this.d.onError?.(err);
      } finally {
        if (this.running.get(runner.name) === entry) this.running.delete(runner.name);
      }
    })();
    this.running.set(runner.name, entry);
    return entry.run;
  }

  /** Drops the runner's rows; a check of it still running ends without writing any. */
  forget(name: string): void {
    if (this.last.delete(name)) this.changed();
    const running = this.running.get(name);
    if (running) {
      running.forgotten = true;
      this.running.delete(name);
    }
  }

  private changed(): void {
    for (const fn of this.listeners) fn();
  }
}

/** An agent that names a runner, with its id (for the viewer's filter; never sent). */
export type RunnerAgentRow = RunnerAgent & { id: string };

/** What names a runner (runners spec §14): agents, profiles and kits, each by its `runner:` read leniently. */
export type RunnerNames = { agents: RunnerAgentRow[]; profiles: string[]; kits: string[] };

export async function namedRunners(db: Pick<Db, "select">): Promise<Map<string, RunnerNames>> {
  const out = new Map<string, RunnerNames>();
  const of = (name: string) => {
    const n = out.get(name) ?? { agents: [], profiles: [], kits: [] };
    out.set(name, n);
    return n;
  };
  const agentRows = await db
    .select({
      content: schema.configDocuments.content,
      id: schema.agents.id,
      ref: schema.principals.ref,
      handle: schema.principals.handle,
      displayName: schema.agents.displayName,
    })
    .from(schema.configDocuments)
    .innerJoin(schema.agents, eq(schema.agents.id, schema.configDocuments.ownerId))
    .innerJoin(schema.principals, eq(schema.principals.id, schema.agents.id))
    .where(
      and(
        eq(schema.configDocuments.ownerKind, "agent"),
        eq(schema.configDocuments.name, "agent.yaml"),
        isNull(schema.agents.terminatedAt),
        isNull(schema.agents.deletedAt),
      ),
    );
  for (const { content, ...agent } of agentRows) {
    const name = storedRunner(content);
    if (name !== null) of(name).agents.push(agent);
  }
  const defs = await db
    .select({
      kind: schema.configDocuments.ownerKind,
      owner: schema.configDocuments.ownerId,
      content: schema.configDocuments.content,
    })
    .from(schema.configDocuments)
    .where(
      or(
        and(
          eq(schema.configDocuments.ownerKind, "profile"),
          eq(schema.configDocuments.name, "profile.yaml"),
        ),
        and(
          eq(schema.configDocuments.ownerKind, "kit"),
          eq(schema.configDocuments.name, "kit.yaml"),
        ),
      ),
    );
  for (const { kind, owner, content } of defs) {
    const name = storedRunner(content);
    if (name !== null) of(name)[kind === "profile" ? "profiles" : "kits"].push(owner);
  }
  for (const n of out.values()) {
    n.agents.sort((a, b) => a.handle.localeCompare(b.handle));
    n.profiles.sort();
    n.kits.sort();
  }
  return out;
}

/**
 * What keeps a runner from being deleted: what names it, and every agent that isn't terminated whose workload still
 * lives on it (`workload_runner_id`: one whose move hasn't happened yet), which the row can't outlive. A terminated
 * agent never holds a runner: its pending removal is `terminatedResidents`'.
 */
export async function runnerUsers(
  db: Pick<Db, "select">,
  runner: { id: string; name: string },
): Promise<RunnerNames> {
  const named = (await namedRunners(db)).get(runner.name) ?? { agents: [], profiles: [], kits: [] };
  const seen = new Set(named.agents.map((a) => a.id));
  const resident = await db
    .select({
      id: schema.agents.id,
      ref: schema.principals.ref,
      handle: schema.principals.handle,
      displayName: schema.agents.displayName,
    })
    .from(schema.agents)
    .innerJoin(schema.principals, eq(schema.principals.id, schema.agents.id))
    .where(and(eq(schema.agents.workloadRunnerId, runner.id), isNull(schema.agents.terminatedAt)));
  const agents = [...named.agents, ...resident.filter((a) => !seen.has(a.id))].sort((a, b) =>
    a.handle.localeCompare(b.handle),
  );
  return { ...named, agents };
}

/** The terminated agents still recorded on the runner: their workload's removal there hasn't finished. */
export async function terminatedResidents(
  db: Pick<Db, "select">,
  runnerId: string,
): Promise<{ ownerId: string; ownerRef: string }[]> {
  return db
    .select({ ownerId: schema.agents.id, ownerRef: schema.principals.ref })
    .from(schema.agents)
    .innerJoin(schema.principals, eq(schema.principals.id, schema.agents.id))
    .where(
      and(eq(schema.agents.workloadRunnerId, runnerId), isNotNull(schema.agents.terminatedAt)),
    );
}

/** One page of the runner's agents, five at a time. */
export const agentsPage = (agents: RunnerAgent[], offset: number): RunnerAgent[] =>
  agents
    .slice(offset, offset + RUNNER_AGENTS_PAGE)
    .map(({ ref, handle, displayName }) => ({ ref, handle, displayName }));
