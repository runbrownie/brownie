import type { schema } from "@brownie/db";
import { runnerLabel, THIS_MACHINE_DOCKER } from "@brownie/shared";
import type { RunnerChecks } from "./runners-service.ts";
import type { ConnectionState, Runner } from "./types.ts";

/** A `runners` row as the database holds it. */
export type RunnerRow = typeof schema.runners.$inferSelect;

/** An agent, profile or kit names a runner this server has no row for (runners spec §6.3): never a fallback. */
export const UNKNOWN_RUNNER = (n: string) => `Runner \`${n}\` doesn't exist on this server.`;
/** This machine (Docker)'s reason when the Docker Engine doesn't answer (runners spec §6.2). */
export const NO_DOCKER_ENGINE = "This machine has no Docker Engine.";
/**
 * Waking an agent whose runner isn't reachable fails with this (runners spec §6.4, cl.48); there is no failover. It
 * names the runner by its label, written into the error when it happens, so every row it holds reads the same.
 */
export const RUNNER_UNREACHABLE = (name: string) => `${runnerLabel(name)} is unreachable`;

/**
 * A live runner as the registry holds it. `unavailable` is this machine's missing precondition (no Docker Engine, the
 * Host gate off), read at every status; `recheck` asks for it again (the Docker Engine came up after boot).
 */
export type RegisteredRunner = {
  runner: Runner;
  unavailable?: () => string | undefined;
  recheck?: () => Promise<void>;
};

/**
 * The runner an agent gets, resolved once at its creation and written into its agent.yaml (runners spec §6.3): the
 * New agent choice, else the profile's, else the first kit that sets one, else the team's default, else This machine
 * (Docker). Later changes to the default, a profile or a kit move no existing agent.
 */
export function resolveRunnerAtCreate(i: {
  chosen?: string;
  profile?: string;
  kits: (string | undefined)[];
  teamDefault?: string;
}): string {
  return (
    i.chosen ??
    i.profile ??
    i.kits.find((k) => k !== undefined) ??
    i.teamDefault ??
    THIS_MACHINE_DOCKER
  );
}

/**
 * The live runners (runners spec §5.2): built from the `runners` rows, one Connection each, rebuilt by `reload` when
 * the rows change. Each runner's status is its Connection's state, unless this machine's precondition is missing.
 */
export class RunnerRegistry {
  private entries = new Map<string, RegisteredRunner>();
  private readonly listeners = new Set<() => void>();
  private stateUnsubs = new Map<string, () => void>();
  private checks?: Pick<RunnerChecks, "firstFailed" | "onResult">;

  constructor(
    private readonly d: {
      load: () => Promise<RunnerRow[]>;
      /** The live runner for a row; undefined for a row this server can't run yet (an SSH runner before Stack 2). */
      build: (row: RunnerRow) => RegisteredRunner | undefined;
    },
  ) {}

  /** A registry of these runners alone, with no rows behind it (a test's). `reload` keeps them. */
  static fixed(entries: RegisteredRunner[]): RunnerRegistry {
    const byId = new Map(entries.map((e) => [e.runner.id, e]));
    const registry = new RunnerRegistry({
      load: async () => entries.map((e) => ({ id: e.runner.id, name: e.runner.name }) as RunnerRow),
      build: (row) => byId.get(row.id),
    });
    registry.replace(entries);
    return registry;
  }

  get(name: string): Runner | undefined {
    return this.entries.get(name)?.runner;
  }

  byId(id: string): Runner | undefined {
    for (const e of this.entries.values()) if (e.runner.id === id) return e.runner;
    return undefined;
  }

  /** Every live runner, by name. */
  all(): Runner[] {
    return [...this.entries.values()]
      .map((e) => e.runner)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * The runners' last check results (runners spec §6.4, §13.3): a ready runner whose last check has a failed row isn't
   * ready. Each new result is a change of status for the listeners.
   */
  useChecks(checks: Pick<RunnerChecks, "firstFailed" | "onResult">): void {
    this.checks = checks;
    checks.onResult(() => this.emit());
  }

  /**
   * The runner's status (runners spec §6.4); a name with no runner is unavailable with `UNKNOWN_RUNNER`. A runner whose
   * last check has a failed row is unreachable (SSH) or unavailable (this machine), with that row's sentence; the
   * Connection's own state and this machine's precondition come first.
   */
  status(name: string): ConnectionState {
    const e = this.entries.get(name);
    if (!e) return { state: "unavailable", reason: UNKNOWN_RUNNER(name) };
    const reason = e.unavailable?.();
    if (reason) return { state: "unavailable", reason };
    const state = e.runner.connection.state;
    if (state.state !== "ready") return state;
    const failed = this.checks?.firstFailed(name);
    if (!failed) return state;
    return {
      state: e.runner.connection.kind === "ssh" ? "unreachable" : "unavailable",
      reason: failed.title,
    };
  }

  /** Asks the runner's precondition again (a start does, so a Docker Engine started after boot is found), then its status. */
  async recheck(name: string): Promise<ConnectionState> {
    const e = this.entries.get(name);
    const before = this.status(name);
    await e?.recheck?.();
    const after = this.status(name);
    if (before.state !== after.state) this.emit();
    return after;
  }

  /** Re-reads the rows: a new row gets its runner, a removed one's Connection is closed, a kept one stays open. */
  async reload(): Promise<void> {
    const rows = await this.d.load();
    const kept = new Map([...this.entries.values()].map((e) => [e.runner.id, e]));
    const next: RegisteredRunner[] = [];
    for (const row of rows) {
      const e = kept.get(row.id) ?? this.d.build(row);
      kept.delete(row.id);
      if (e) next.push(e);
    }
    for (const gone of kept.values()) await gone.runner.connection.close();
    this.replace(next);
    this.emit();
  }

  /** Called on every change of the runners or of a status; returns the unsubscribe. */
  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private replace(entries: RegisteredRunner[]): void {
    for (const unsub of this.stateUnsubs.values()) unsub();
    this.stateUnsubs = new Map();
    this.entries = new Map(entries.map((e) => [e.runner.name, e]));
    for (const e of entries)
      this.stateUnsubs.set(
        e.runner.id,
        e.runner.connection.onState(() => this.emit()),
      );
  }

  private emit(): void {
    for (const fn of this.listeners) fn();
  }
}
