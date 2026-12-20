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
  /** The user an SSH runner connects as, named in the payloads so the web can say who an agent runs as. */
  sshUser?: string;
  /** The row changed in a way the live runner can't follow (an SSH runner's pinned host key): `reload` builds it again. */
  stale?: (row: RunnerRow) => boolean;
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
  private checks?: Pick<RunnerChecks, "firstFailed" | "onResult" | "start">;
  /** The reload running or last run: reloads run one after another, so none builds a Connection another one drops. */
  private reloading: Promise<void> = Promise.resolve();

  constructor(
    private readonly d: {
      load: () => Promise<RunnerRow[]>;
      /** The live runner for a row; undefined for a row it can't make one from (an SSH row with no host or user). */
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

  /** The user an SSH runner connects as; undefined for a runner of this machine and for a name with none. */
  sshUser(name: string): string | undefined {
    return this.entries.get(name)?.sshUser;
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
   * ready. Each new result is a change of status for the listeners. An SSH runner is checked again each time its
   * connection becomes ready (a trust, a re-pin, a reconnect).
   */
  useChecks(checks: Pick<RunnerChecks, "firstFailed" | "onResult" | "start">): void {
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
    if (failed)
      return {
        state: e.runner.connection.kind === "ssh" ? "unreachable" : "unavailable",
        reason: failed.title,
      };
    return state;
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

  /**
   * Re-reads the rows: a new row gets its runner, a removed one's isolation is disposed of and its Connection closed, a
   * kept one stays open unless its row changed under it (`stale`): that one is disposed of, closed and built again. A reload asked for while one runs starts
   * after it, reading the rows then.
   */
  reload(): Promise<void> {
    const run = this.reloading.then(() => this.reloadOnce());
    this.reloading = run.catch(() => {});
    return run;
  }

  private async reloadOnce(): Promise<void> {
    const rows = await this.d.load();
    const kept = new Map([...this.entries.values()].map((e) => [e.runner.id, e]));
    const next: RegisteredRunner[] = [];
    const closing: RegisteredRunner[] = [];
    for (const row of rows) {
      const live = kept.get(row.id);
      kept.delete(row.id);
      if (live?.stale?.(row)) closing.push(live);
      const e = live && !live.stale?.(row) ? live : this.d.build(row);
      if (e) next.push(e);
    }
    closing.push(...kept.values());
    // Unsubscribed first, so a closing Connection's last state change isn't taken for a reconnect.
    this.replace(next);
    for (const gone of closing) {
      await disposed(gone.runner);
      await gone.runner.connection.close();
    }
    this.emit();
  }

  /** Disposes of every runner's isolation and closes its Connection (the server's shutdown). */
  async close(): Promise<void> {
    for (const unsub of this.stateUnsubs.values()) unsub();
    this.stateUnsubs = new Map();
    // Each isolation is done (an SSH Host's mounts told to stop) while its Connection still carries it.
    await Promise.all([...this.entries.values()].map((e) => disposed(e.runner)));
    const connections = new Set([...this.entries.values()].map((e) => e.runner.connection));
    for (const c of connections) await c.close();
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
        e.runner.connection.onState((s) => {
          // An SSH runner is checked on each (re)connect (runners spec §13.3).
          if (s.state === "ready" && e.runner.connection.kind === "ssh")
            void this.checks?.start(e.runner);
          this.emit();
        }),
      );
  }

  private emit(): void {
    for (const fn of this.listeners) fn();
  }
}

/** The runner's isolation disposed of (`dispose`, awaited); a failure there never keeps its Connection open. */
async function disposed(runner: Runner): Promise<void> {
  try {
    await runner.isolation.dispose?.();
  } catch {
    // Nothing more to do for it: its Connection closes next.
  }
}
