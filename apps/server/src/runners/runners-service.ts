import { randomUUID } from "node:crypto";
import { type Db, schema } from "@brownie/db";
import {
  type AddedRunner,
  type addRunnerSchema,
  HOST_RUNNER_RISK_UNACKNOWLEDGED,
  HOST_RUNNERS_OFF,
  isReservedRunnerName,
  RUNNER_AGENTS_PAGE,
  RUNNER_NAME,
  RUNNER_NOT_CONNECTED,
  type RunnerAgent,
  type RunnerCheckDto,
  runnerNameFromHost,
  THIS_MACHINE_DOCKER,
  THIS_MACHINE_HOST,
} from "@brownie/shared";
import { and, eq, isNotNull, isNull, ne, or } from "drizzle-orm";
import ssh2 from "ssh2";
import type { z } from "zod";
import { storedRunner } from "../agents/config-store.ts";
import type { Vault } from "../crypto/vault.ts";
import { ApiError } from "../errors.ts";
import { withTimeout } from "../with-timeout.ts";
import {
  CONNECTING,
  fetchHostKey,
  formatHostKey,
  HOST_KEY_CHANGED,
  type HostKey,
  parseHostKey,
  SshConnection,
  type SshLog,
  type SshTunnelTargets,
} from "./connection/ssh.ts";
import {
  NO_DOCKER_ENGINE,
  type RegisteredRunner,
  RunnerRegistry,
  type RunnerRow,
  UNKNOWN_RUNNER,
} from "./registry.ts";
import type { SshDockerRunner } from "./ssh-docker.ts";
import type { ConnectionState, Runner, RunnerConnection, RunnerIsolation } from "./types.ts";

/** An SSH Host runner as its row has it, for its isolation (`SshHostIsolation`). */
export type SshHostRunner = { id: string; name: string; user: string; connection: SshConnection };

/**
 * What an SSH runner is built with besides its row: the server's ends of its way back (the agent listener and the
 * drive: Docker's relay reaches them through the reverse socket tunnel, Host's agents through loopback TCP forwards),
 * and its isolation on Docker (`sshDockerIsolation` with the server's shared parts) or on Host (`SshHostIsolation`).
 */
export type SshRunnerParts = {
  tunnel: SshTunnelTargets;
  /** This server's sid6: its tunnel sockets' folder on each SSH host. */
  serverSid6: string;
  /** `BROWNIE_SSH_MAX_SESSIONS`: each connection's exec-session cap; the connection's default when absent. */
  maxSessions?: number;
  docker: (runner: SshDockerRunner) => RunnerIsolation;
  host: (runner: SshHostRunner) => RunnerIsolation;
};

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
  /** Opens an SSH runner's sealed private key (AAD: its row id), in memory, at each connect. */
  vault: Pick<Vault, "open">;
  log?: SshLog;
  /** SSH runners (by row id) that wait for the person's Connect, however their pin stands (after a re-key). */
  awaitingConnect?: Set<string>;
  ssh: SshRunnerParts;
}): Promise<RunnerRegistry> {
  let dockerAnswered = await d.connection.checkDocker();
  await upsertThisMachineRunners(d.db);
  const build = (row: RunnerRow): RegisteredRunner | undefined => {
    if (row.connection === "ssh") return buildSshRunner(row, d);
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
 * An SSH runner (runners spec §13): its own Connection, connecting at once when its host key is pinned (none is never
 * connected: "Not connected"). Only the sealed key is held; it's opened into memory at each connect. On Docker it makes
 * the reverse tunnel at each connect and runs agents in containers (`d.ssh.docker`); on Host it makes the loopback
 * forwards at each connect and runs agents as the SSH user (`d.ssh.host`), and is unavailable while
 * `BROWNIE_ALLOW_HOST_RUNNERS` is off (spec §5.4: the same opt-in as This machine's Host, read at each status). Either
 * way its first ensure records it as the workload's runner of record.
 */
function buildSshRunner(
  row: RunnerRow,
  d: {
    db: Db;
    vault: Pick<Vault, "open">;
    allowHostRunners: () => boolean;
    log?: SshLog;
    awaitingConnect?: Set<string>;
    ssh: SshRunnerParts;
  },
): RegisteredRunner | undefined {
  if (!row.sshHost || !row.sshUser) return undefined;
  const sealed = row.sshKeyEnc;
  const serverAddress = row.serverAddress ?? { mode: "tunnel" };
  const docker = row.isolation === "docker";
  const connection = new SshConnection({
    runner: {
      id: row.id,
      name: row.name,
      host: row.sshHost,
      port: row.sshPort ?? 22,
      user: row.sshUser,
    },
    privateKey: () => {
      if (!sealed) throw new Error("The runner has no key.");
      return d.vault.open(sealed, row.id);
    },
    hostKey: row.sshHostKey ?? undefined,
    ...(d.log ? { log: d.log } : {}),
    ...(d.ssh.maxSessions !== undefined ? { maxSessions: d.ssh.maxSessions } : {}),
    // Docker's relay binds the tunnel's sockets; an SSH Host's agents reach Brownie at loopback forwards.
    ...(docker ? { tunnel: d.ssh.tunnel } : { loopback: d.ssh.tunnel }),
    serverAddress,
    serverSid6: d.ssh.serverSid6,
  });
  const pinned = row.sshHostKey;
  const waiting = () => d.awaitingConnect?.has(row.id) ?? false;
  if (pinned && !waiting()) void connection.connect();
  const isolation = recordingRunnerOfRecord(
    docker
      ? d.ssh.docker({ id: row.id, name: row.name, user: row.sshUser, serverAddress, connection })
      : d.ssh.host({ id: row.id, name: row.name, user: row.sshUser, connection }),
    (ownerId) => recordWorkloadRunner(d.db, ownerId, row.id),
  );
  return {
    runner: { id: row.id, name: row.name, connection, isolation },
    unavailable: () => {
      if (!docker && !d.allowHostRunners()) return HOST_RUNNERS_OFF;
      return pinned && !waiting() ? undefined : RUNNER_NOT_CONNECTED;
    },
    sshUser: row.sshUser,
    stale: (next) => next.sshHostKey !== pinned || !sameBytes(next.sshKeyEnc, sealed),
  };
}

/** Two `bytea` values hold the same bytes (each load reads a new Buffer). */
const sameBytes = (a: Buffer | null, b: Buffer | null) =>
  a === null || b === null ? a === b : a.equals(b);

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
  "ssh_forwarding",
  "fusermount",
  "mindmount",
  "bwn",
  "harness_claude",
  "harness_codex",
  "harness_antigravity",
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

// Adding an SSH runner (runners spec §13.1); the refusals' copy is CPO clarification 52, `name` the runner's name.

export const RUNNER_NAME_TAKEN = (name: string) =>
  `There's already a runner called ${name}. Choose another name.`;
export const RUNNER_NAME_RESERVED =
  "That name is reserved for This machine's runners. Choose another name.";
/** No name was given and none can be made from the host. */
export const RUNNER_NAME_FROM_HOST = "Enter a name for this runner.";
export const INVALID_SERVER_ADDRESS = "Enter a host and port, or a URL.";
/** API-only (the page never offers a host key step for This machine): plain, no copy. */
export const NOT_AN_SSH_RUNNER = "Not an SSH runner.";
/** The host offers another key than the one the person checked (trust or re-pin), or the pin changed meanwhile. */
export const HOST_KEY_MISMATCH = (name: string) =>
  `${name}'s host key changed while you were checking it. Check the new one.`;
export const HOST_KEY_ALREADY_TRUSTED = (name: string) => `${name}'s host key is already trusted.`;
/** Connect or re-pin before any host key was trusted. */
export const NO_HOST_KEY_TRUSTED = (name: string) => `Trust ${name}'s host key first.`;
/** A re-pin when the host still offers the pinned key. */
export const HOST_KEY_UNCHANGED = (name: string) => `${name}'s host key hasn't changed.`;

/**
 * A typed server address (runners spec §13.4) as stored: a URL with http or https, lowercased host, no trailing slash;
 * a bare `host:port` is `http://host:port`. Undefined for anything else (another scheme, credentials, a query).
 */
export function typedServerAddress(input: string): string | undefined {
  const s = input.trim();
  let url: URL;
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) url = new URL(s);
    else if (/^([A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\]):\d{1,5}$/.test(s)) url = new URL(`http://${s}`);
    else return undefined;
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  if (!url.hostname || url.username || url.password || url.search || url.hash) return undefined;
  if (url.port === "0") return undefined;
  // A bare host:port names its port; a default one (`:80`) is dropped by URL, so keep what was typed.
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s) && url.port === "") return `http://${s.toLowerCase()}`;
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
}

type AddInput = z.output<typeof addRunnerSchema>;
type RunnerServerAddress = NonNullable<RunnerRow["serverAddress"]>;

/**
 * SSH runners' admin (runners spec §13.1): add one (an Ed25519 key sealed in the vault with the row id as AAD; the
 * public key returned), show its host's key, trust it on first connect (only the exact fingerprint shown) and re-pin a
 * changed one (only with the acknowledgement). A runner's name and isolation are fixed at add: nothing here changes
 * them. Removing one is the runner route's delete: the sealed key lives in the row, so deleting the row destroys it,
 * and the registry's reload closes its connection.
 */
export class SshRunners {
  constructor(
    private readonly d: {
      db: Db;
      vault: Pick<Vault, "seal">;
      runners: Pick<RunnerRegistry, "reload" | "get">;
      allowHostRunners: () => boolean;
      /** Shared with the registry's build: runners that wait for Connect (after a re-key). */
      awaitingConnect?: Set<string>;
      /** The host key a host offers (Task 1's handshake); a test may point it elsewhere. */
      fetchHostKey?: typeof fetchHostKey;
    },
  ) {}

  async add(i: AddInput): Promise<AddedRunner> {
    if (i.isolation === "host" && !this.d.allowHostRunners())
      throw new ApiError(400, "host_runners_off", HOST_RUNNERS_OFF);
    // Agents there run as the SSH user with no sandbox: the person adding it says they understand (runners spec §13.1).
    if (i.isolation === "host" && i.acknowledgedRisk !== true)
      throw new ApiError(400, "risk_not_acknowledged", HOST_RUNNER_RISK_UNACKNOWLEDGED);
    const name = i.name ?? runnerNameFromHost(i.host);
    if (!RUNNER_NAME.test(name)) throw new ApiError(400, "invalid_name", RUNNER_NAME_FROM_HOST);
    if (isReservedRunnerName(name)) throw new ApiError(400, "reserved_name", RUNNER_NAME_RESERVED);
    let serverAddress: RunnerServerAddress = { mode: "tunnel" };
    if (i.serverAddress !== undefined) {
      const url = typedServerAddress(i.serverAddress);
      if (!url) throw new ApiError(400, "invalid_server_address", INVALID_SERVER_ADDRESS);
      serverAddress = { mode: "typed", url };
    }
    // The id first: it's the sealed key's AAD, so a blob copied to another row can't be opened there.
    const id = randomUUID();
    const pair = ssh2.utils.generateKeyPairSync("ed25519", { comment: `brownie-${name}` });
    const inserted = await this.d.db
      .insert(schema.runners)
      .values({
        id,
        name,
        connection: "ssh",
        isolation: i.isolation,
        sshHost: i.host,
        sshPort: i.port,
        sshUser: i.user,
        sshKeyEnc: this.d.vault.seal(pair.private, id),
        sshPublicKey: pair.public,
        serverAddress,
      })
      .onConflictDoNothing({ target: schema.runners.name })
      .returning({ id: schema.runners.id });
    if (inserted.length === 0) throw new ApiError(409, "runner_exists", RUNNER_NAME_TAKEN(name));
    await this.d.runners.reload();
    return { name, publicKey: pair.public };
  }

  /**
   * A new Ed25519 key for the runner (`brownie-<name>`), sealed with the row id as AAD, replacing the old sealed key
   * and public key in one UPDATE: the old key is destroyed. The live connection is closed (every process on it ends) and
   * the runner is rebuilt without connecting: it reads "Not connected" until `connect`. The row, its agents and the
   * pinned host key stay.
   */
  async rekey(name: string): Promise<{ publicKey: string }> {
    const row = await this.sshRow(name);
    const pair = ssh2.utils.generateKeyPairSync("ed25519", { comment: `brownie-${row.name}` });
    const updated = await this.d.db
      .update(schema.runners)
      .set({ sshKeyEnc: this.d.vault.seal(pair.private, row.id), sshPublicKey: pair.public })
      .where(eq(schema.runners.id, row.id))
      .returning({ id: schema.runners.id });
    if (updated.length === 0) throw new ApiError(404, "not_found", UNKNOWN_RUNNER(name));
    this.d.awaitingConnect?.add(row.id);
    await this.d.runners.reload();
    return { publicKey: pair.public };
  }

  /** Connects with the pinned host key (no fingerprint step); a runner with no pin is refused. */
  async connect(name: string): Promise<ConnectionState> {
    const row = await this.sshRow(name);
    if (!row.sshHostKey || !parseHostKey(row.sshHostKey))
      throw new ApiError(409, "no_host_key", NO_HOST_KEY_TRUSTED(row.name));
    this.d.awaitingConnect?.delete(row.id);
    return this.started(row);
  }

  /** The key the runner's host offers now, as `ssh-keygen -lf` prints it. */
  async hostKey(name: string): Promise<HostKey> {
    return this.offered(await this.sshRow(name));
  }

  /**
   * Pins the host's key on first connect, only when it is exactly the one the person was shown (fetched again now),
   * then connects (which starts the checks). A runner with a pin goes through `repin`.
   */
  async trust(name: string, sha256: string): Promise<ConnectionState> {
    const row = await this.sshRow(name);
    if (row.sshHostKey)
      throw new ApiError(409, "host_key_trusted", HOST_KEY_ALREADY_TRUSTED(row.name));
    const offered = await this.offered(row);
    if (offered.sha256 !== sha256)
      throw new ApiError(409, "host_key_mismatch", HOST_KEY_MISMATCH(row.name));
    return this.pin(row, offered, null);
  }

  /**
   * Replaces a pin the host no longer matches (design B6), with the person's acknowledgement (the route requires it),
   * only for the key the host offers now, and only when it differs from the pin.
   */
  async repin(name: string, sha256: string): Promise<ConnectionState> {
    const row = await this.sshRow(name);
    const pinned = row.sshHostKey ? parseHostKey(row.sshHostKey) : undefined;
    if (!row.sshHostKey || !pinned)
      throw new ApiError(409, "no_host_key", NO_HOST_KEY_TRUSTED(row.name));
    const offered = await this.offered(row);
    if (offered.type === pinned.type && offered.sha256 === pinned.sha256)
      throw new ApiError(409, "host_key_unchanged", HOST_KEY_UNCHANGED(row.name));
    if (offered.sha256 !== sha256)
      throw new ApiError(409, "host_key_mismatch", HOST_KEY_MISMATCH(row.name));
    return this.pin(row, offered, row.sshHostKey);
  }

  /** Writes the pin over `previous` (a concurrent change wins: 409), rebuilds the runner, and connects it. */
  private async pin(
    row: RunnerRow,
    offered: HostKey,
    previous: string | null,
  ): Promise<ConnectionState> {
    const updated = await this.d.db
      .update(schema.runners)
      .set({ sshHostKey: formatHostKey(offered) })
      .where(
        and(
          eq(schema.runners.id, row.id),
          previous === null
            ? isNull(schema.runners.sshHostKey)
            : eq(schema.runners.sshHostKey, previous),
        ),
      )
      .returning({ id: schema.runners.id });
    if (updated.length === 0)
      throw new ApiError(409, "host_key_mismatch", HOST_KEY_MISMATCH(row.name));
    this.d.awaitingConnect?.delete(row.id);
    await this.d.runners.reload();
    return this.started(row);
  }

  private started(row: RunnerRow): Promise<ConnectionState> {
    const live = this.d.runners.get(row.name)?.connection;
    if (!(live instanceof SshConnection))
      return Promise.resolve({ state: "unreachable", reason: CONNECTING(row.name) });
    return live.connect();
  }

  private async offered(row: RunnerRow): Promise<HostKey> {
    try {
      // The pinned type first, as the connection asks: a host with several keys shows the one that was trusted.
      const type = row.sshHostKey ? parseHostKey(row.sshHostKey)?.type : undefined;
      return await (this.d.fetchHostKey ?? fetchHostKey)({
        name: row.name,
        host: row.sshHost ?? "",
        port: row.sshPort ?? 22,
        ...(type ? { type } : {}),
      });
    } catch (err) {
      // The handshake's failure, in the connect failures' copy (CPO clarification 49).
      throw new ApiError(502, "runner_unreachable", (err as Error).message);
    }
  }

  private async sshRow(name: string): Promise<RunnerRow> {
    const [row] = await this.d.db
      .select()
      .from(schema.runners)
      .where(eq(schema.runners.name, name));
    if (!row) throw new ApiError(404, "not_found", UNKNOWN_RUNNER(name));
    if (row.connection !== "ssh") throw new ApiError(400, "this_machine_runner", NOT_AN_SSH_RUNNER);
    return row;
  }
}

/**
 * The host-key change the runner page shows (design B6): the pin and the key the host offered instead, while the
 * connection is blocked on it; undefined otherwise.
 */
export function hostKeyChangeOf(
  row: Pick<RunnerRow, "name" | "sshHostKey">,
  connection: RunnerConnection | undefined,
): { pinned: string; offered: string } | undefined {
  if (!(connection instanceof SshConnection) || !connection.offeredHostKey || !row.sshHostKey)
    return undefined;
  const s = connection.state;
  if (s.state === "ready" || s.reason !== HOST_KEY_CHANGED(row.name)) return undefined;
  return { pinned: row.sshHostKey, offered: formatHostKey(connection.offeredHostKey) };
}
