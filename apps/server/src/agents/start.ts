import { type Db, schema } from "@brownie/db";
import type { AgentRuntimeSpec } from "@brownie/harness";
import { namesServerId, type SysboxSupport, type UnsupportedReason } from "@brownie/shared";
import { type MentionPrincipal, mentionOf, renderMentions } from "@brownie/shared/mentions";
import { eq } from "drizzle-orm";
import {
  AGENT_BROWSER_VERSION,
  agentBrowserNotice,
  checkAgentBrowser,
  type RunBin,
  runBin,
} from "../browser/agent-browser-check.ts";
import type { Config } from "../config.ts";
import { googleOwnerIssue, owningUserId } from "../credentials/google-owner.ts";
import { type Vault, VaultError } from "../crypto/vault.ts";
import { onRunner } from "../drive/folders.ts";
import { EVERYONE, projectFolder } from "../drive/layout.ts";
import type { DrivePrepare, Prepared } from "../drive/prepare.ts";
import { projectsOfAgent } from "../drive/project-subjects.ts";
import { agySignInAgain } from "../harnesses/antigravity/credential.ts";
import type { HarnessRegistry } from "../harnesses/types.ts";
import type { Neighborhood } from "../messaging/neighborhood.ts";
import {
  type AgentRecord,
  agentRecords,
  principalById,
  principalsByIds,
} from "../principals/principal-store.ts";
import { mentionLookupFor } from "../principals/principal-text.ts";
import { SYSTEM, viewerOfAgent } from "../principals/viewer.ts";
import type { DockerInsideMode } from "../runners/isolation/docker/container-spec.ts";
import { AGENT_RELAY_URL } from "../runners/isolation/docker/relay.ts";
import { RUNNER_UNREACHABLE, type RunnerRegistry, UNKNOWN_RUNNER } from "../runners/registry.ts";
import { listenerUrlOf } from "../runners/server-url.ts";
import type { Runner, Workload, WorkloadSpec } from "../runners/types.ts";
import { dockerStartError, dockerUnreachable } from "../runtime/docker/errors.ts";
import type { WorkspaceHosts } from "../runtime/workspace-host.ts";
import { MAX_AGENT_SCHEDULES, MIN_AGENT_GAP_MINUTES } from "../scheduling/limits.ts";
import { openGrantedSecrets } from "../secrets/granted.ts";
import { maySpawn } from "../spawning/may-spawn.ts";
import { AccountLostError, WorkspaceError } from "../workspace/errors.ts";
import type { ManagerRef, Mentioned } from "../workspace/instructions.ts";
import type { KeyedMutex } from "../workspace/lock.ts";
import { type ConfigResolver, type Effective, spawnerUnreadable } from "./config-resolver.ts";
import { credentialHarnessIssue } from "./config-validate.ts";
import { AgentArchivedError, AgentStartError, SignInLostStartError } from "./errors.ts";
import { notices } from "./notices.ts";
import { buildAgentEnv, buildRuntimeSpec } from "./runtime-spec.ts";
import { ownerRef, workspaceOwner } from "./workspace-owner.ts";

/**
 * T-11 §6.7 (Q6, Q7): a sandboxed start's Docker inside mode. The setting is read from agent.yaml and Sysbox fresh, so
 * a start never runs on a stale reading; `unknown` is never taken for present. Outside a sandbox it is `off` (the caller).
 */
async function dockerInsideMode(
  d: {
    dockerSetting?: (ref: string) => Promise<boolean>;
    sysbox?: (o: { fresh: true }) => Promise<SysboxSupport>;
  },
  ref: string,
): Promise<DockerInsideMode> {
  if (!(await d.dockerSetting?.(ref))) return "off";
  const sysbox: SysboxSupport = (await d.sysbox?.({ fresh: true })) ?? "unknown";
  if (sysbox === "absent") return "unavailable:no_sysbox";
  if (sysbox === "unknown") return "unavailable:unknown";
  return "on";
}

/**
 * The spec of one start, with the runner it runs on and the workload its isolation still has to ensure outside the
 * workspace lock (spec §10 step 4; Docker: the image). `credentialId` is the credential the process runs on: the effective config's (a spawned agent's is its
 * spawner's current one), which the start also records as the row's `started_credential_id`. None of these is passed
 * to the driver.
 */
export type PreparedSpec = AgentRuntimeSpec & {
  runner: Runner;
  workload: WorkloadSpec;
  credentialId: string;
  /** The credential's `generation` when its value was read: events from this process are void once a replace bumps it. */
  credentialGeneration: number;
  /** A ChatGPT sign-in's account file's etag as this start read it (runners spec §10.3). */
  accountEtag?: string;
  /** The config this start prepared; the runtime keeps it as `started` (spec §6.2). It holds env values: never log it. */
  effective: Effective;
  /** A passive notice for the runtime to queue before the launch (browser spec §4.5, §6.1); never fails the start. */
  browserNotice?: { type: "browser_tool_missing" | "browser_unsupported"; text: string };
  /** A passive notice naming the MCP servers this start left out (secret blast radius §5.5); queued like `browserNotice`. */
  mcpNotice?: { type: "mcp_left_out"; text: string };
};

/** `extra.agentToken` is this launch's token (spec §5.2): it goes to the process env and nowhere else. */
export type PrepareStart = (
  agent: AgentRecord,
  extra: { agentToken: string },
) => Promise<PreparedSpec>;

/** The credential a start runs on, by its name in the effective config; a missing one fails the start. */
async function credentialNamed(db: Db, name: string) {
  const [cred] = await db
    .select()
    .from(schema.credentials)
    .where(eq(schema.credentials.name, name));
  if (!cred) {
    const diagnosis = `Credential ${name} no longer exists.`;
    throw new AgentStartError(
      `${diagnosis} Configure the agent and choose a credential.`,
      "credential",
      diagnosis,
    );
  }
  return cred;
}

/** A spawned agent's spawner, which must exist and be active: anything else fails the child's start closed. */
export async function activeSpawnerOf(db: Db, agent: AgentRecord): Promise<AgentRecord> {
  const child = `@${agent.handle}`;
  const [spawner] = agent.reportsTo
    ? await agentRecords(db, SYSTEM, eq(schema.agents.id, agent.reportsTo))
    : [];
  if (!spawner)
    throw new AgentStartError(
      `The agent that spawned ${child} no longer exists, so ${child} can't start.`,
    );
  if (spawner.archivedAt || spawner.terminatedAt)
    throw new AgentStartError(
      `@${spawner.handle}, which spawned ${child}, isn't active, so ${child} can't start.`,
    );
  return spawner;
}

/**
 * Runners spec §5.3: a spawned agent's runner is fixed at its spawn (its spawner's then), so a start refuses one whose
 * spawner is on another runner now: the child's home is where it was spawned.
 */
export const SPAWNER_MOVED =
  "This agent's spawner moved to another runner, so it can't start here. Its spawner can spawn it again.";

/**
 * S7 §6.3: a spawned agent's spawner, checked at every start: it must be there and active, its config readable (else
 * the start fails closed) and on the child's runner. Permissions and secrets aren't inherited: a child's are its own
 * config's (the profile's copy, spec §9.3).
 */
export async function checkSpawner(
  d: {
    db: Db;
    resolver: ConfigResolver;
  },
  agent: AgentRecord,
  effective: Effective,
): Promise<{ spawner: AgentRecord }> {
  const spawner = await activeSpawnerOf(d.db, agent);
  let current: Effective;
  try {
    current = await d.resolver.effective(spawner);
  } catch (err) {
    if (err instanceof AgentStartError) throw spawnerUnreadable(spawner, agent);
    throw err;
  }
  if (current.config.runner !== effective.config.runner) throw new AgentStartError(SPAWNER_MOVED);
  return { spawner };
}

/** The server-address check's failures (runners spec §9.3): the runner reaches another server, or none. */
export const WRONG_SERVER = "This runner reaches a different Brownie server";
export const NO_SERVER = "This runner can't reach Brownie";
/** How long the check may run: the same bound as a start's mount wait. */
export const SERVER_CHECK_MS = 15_000;
/** `bwn status --server-id` exits 2 for another server's id. */
const EXIT_WRONG_SERVER = 2;

/**
 * Runs `bwn status --server-id` as the agent in its ready workload, through the runner's isolation, before the
 * harness (runners spec §9.3). It passes only on exit 0 with stdout naming this server (`namesServerId`), so a `bwn`
 * that doesn't know the flag never passes. A start whose runner reaches another server fails with `WRONG_SERVER`, and
 * one that gets no answer (or whose check couldn't run) with `NO_SERVER`.
 */
export async function checkServerAddress(
  runner: Runner,
  workload: Workload,
  i: { serverId: string; url: string },
): Promise<void> {
  let code: number | null;
  let stdout = "";
  try {
    const r = await runner.isolation.runAsAgent(
      workload,
      [runner.isolation.paths(workload.ownerRef).bwn, "status", "--server-id", i.serverId],
      { env: { BROWNIE_URL: i.url }, timeoutMs: SERVER_CHECK_MS },
    );
    code = r.timedOut ? null : r.code;
    stdout = r.stdout;
  } catch {
    code = null;
  }
  if (code === 0 && namesServerId(stdout, i.serverId)) return;
  throw new AgentStartError(code === EXIT_WRONG_SERVER ? WRONG_SERVER : NO_SERVER, "runner");
}

/**
 * Builds the spec for one process start. Holds the agent's workspace lock (keyed by ref)
 * around the whole thing, since `DrivePrepare` takes no lock itself.
 * Never log the spec or its env: it carries the decrypted credential and the agent token.
 */
export function createPrepareStart(d: {
  db: Db;
  config: Config;
  harnesses: HarnessRegistry;
  vault: Vault;
  /** Writes the start's files to the drive (runners spec §7.6). */
  prepare: Pick<DrivePrepare, "prepare">;
  resolver: ConfigResolver;
  lock: KeyedMutex;
  /**
   * The live runners: a start runs on the agent's runner, and fails while it isn't ready (runners spec §6.4). Its
   * leftovers there are stopped, and on every other runner removed, through their isolations before the prepare.
   */
  runners: Pick<RunnerRegistry, "get" | "status" | "recheck" | "all">;
  /**
   * The live processes of each workspace (B1), shared with the runtimes and the isolations. A start takes its place
   * here, under the workspace lock; the runtime gives it back. Absent: no process is counted (a test).
   */
  hosts?: Pick<WorkspaceHosts, "acquire" | "release">;
  neighborhood: Neighborhood;
  /** Runs `agent-browser --version` for the check outside a sandbox (a test injects it). */
  agentBrowserRun?: RunBin;
  /** The expected agent-browser version (a test injects it). */
  agentBrowserPin?: string;
  /**
   * Whether the agent's runner, by name, can run the built-in browser (browser spec §4.5, runners spec §11); absent:
   * supported. A throw counts as supported.
   */
  browserSupported?: (
    runner: string,
  ) => Promise<{ ok: true } | { ok: false; reason: UnsupportedReason }>;
  /** The agent's Docker inside setting as its agent.yaml has it (T-11 §6.7); absent: off. */
  dockerSetting?: (ref: string) => Promise<boolean>;
  /** The host's Sysbox reading (T-11 §4); a start asks with `fresh: true`. Absent: unknown. */
  sysbox?: (o: { fresh: true }) => Promise<SysboxSupport>;
}): PrepareStart {
  return async (stale, { agentToken }) => {
    // The lock is named by the workspace owner's ref, which `principals` holds and a rename never changes: every
    // process of one workspace takes the same lock.
    if (!(await principalById(d.db, stale.id)))
      throw new AgentStartError(`Agent @${stale.handle} no longer exists.`);
    const lockRef = await ownerRef(d.db, stale);
    const owner = workspaceOwner(stale);
    // Set once this start has taken its place in the workspace's count: a prepare that then fails gives it back (the
    // workload is left as it is, as before B1).
    let acquired = false;
    const prepareLocked = async (): Promise<PreparedSpec> => {
      const [agent] = await agentRecords(d.db, SYSTEM, eq(schema.agents.id, stale.id));
      if (!agent) throw new AgentStartError(`Agent @${stale.handle} no longer exists.`);
      if (agent.archivedAt) throw new AgentArchivedError(agent.handle);
      // A spawned agent's credential comes from its spawner (spec §9): it must be there and active.
      const spawnerRow =
        agent.kind === "ephemeral" ? await activeSpawnerOf(d.db, agent) : undefined;
      const resolved = await d.resolver.effective(agent, spawnerRow);
      // Runners spec §6.4: the agent's runner must exist and be ready, checked before anything is touched (no prepare,
      // no mounts, no process). Unreachable is "<runner> is unreachable"; this machine's unavailable runner gives its reason
      // (the Host gate off, no Docker Engine). There is no failover.
      const runner = d.runners.get(resolved.config.runner);
      if (!runner) throw new AgentStartError(UNKNOWN_RUNNER(resolved.config.runner), "runner");
      let status = d.runners.status(runner.name);
      if (status.state !== "ready") status = await d.runners.recheck(runner.name);
      if (status.state === "unreachable")
        throw new AgentStartError(RUNNER_UNREACHABLE(runner.name), "runner");
      if (status.state === "unavailable") throw new AgentStartError(status.reason, "runner");
      const effective = resolved;
      const config = effective.config;
      const spawned = spawnerRow ? await checkSpawner(d, agent, effective) : null;
      const { capabilities } = runner.isolation;
      // Where the process reaches the agent listener (spec §9.1): a sandboxed workload through the relay on its own
      // network, a Host one at the address its Connection gives.
      const listenerUrl = capabilities.sandboxed
        ? AGENT_RELAY_URL
        : listenerUrlOf(runner.connection.serverEndpoint());
      const browserOn = config.browser?.enabled === true;
      // Browser spec §4.5/§6.1: started here, before the credential work, and awaited after it, so a slow check overlaps
      // that work instead of following it. It never rejects: a failed check only costs a notice.
      const checkBrowser = async (): Promise<PreparedSpec["browserNotice"]> => {
        try {
          const support = await d.browserSupported?.(runner.name);
          if (support && !support.ok)
            return {
              type: "browser_unsupported",
              text: notices.browserUnsupported({ runner: runner.name, cause: support.reason }),
            };
          // A sandboxed workload's image carries agent-browser; elsewhere the agent runs the machine's own.
          if (capabilities.sandboxed) return undefined;
          const pin = d.agentBrowserPin ?? AGENT_BROWSER_VERSION;
          const r = await checkAgentBrowser(d.agentBrowserRun ?? runBin, pin);
          return r.ok
            ? undefined
            : { type: "browser_tool_missing", text: agentBrowserNotice(r, pin) };
        } catch {
          return undefined;
        }
      };
      const browserCheck: Promise<PreparedSpec["browserNotice"]> = browserOn
        ? checkBrowser()
        : Promise.resolve(undefined);
      // The effective credential: the agent's own; a spawned agent's is its spawner's (§9).
      const adapter = d.harnesses.get(config.harness);
      const cred = await credentialNamed(d.db, config.credential);
      // A credential is for one harness (spec §8): a spawned agent takes its spawner's, which may be the other
      // harness's. Refuse before the vault opens it: it must never reach the other provider.
      const mismatch = credentialHarnessIssue(cred, `@${agent.handle}`, config.harness);
      if (mismatch) throw new AgentStartError(mismatch, "credentials");
      // Spec §16 M3: a Google sign-in is its adder's own; an agent of another user can't start on it.
      const owningUser = await owningUserId(d.db, agent);
      // Fails closed: an owner that can't be resolved can't use a Google sign-in.
      const notYours = googleOwnerIssue(cred, owningUser ?? null);
      if (notYours) throw new AgentStartError(notYours, "credentials");
      const credentialId = cred.id;
      let credentialValue: string | undefined;
      try {
        credentialValue =
          cred.valueEnc === null
            ? undefined
            : d.vault.open(cred.valueEnc, `credentials:${cred.id}`);
      } catch (err) {
        if (err instanceof VaultError) {
          throw new AgentStartError(
            `Can't decrypt credential ${cred.name}. Was BROWNIE_SECRET_KEY changed?`,
            "credentials",
          );
        }
        throw err;
      }

      // Spec §5.5, §7.2, §9: the effective env (the default kit, the kits in order, the agent's own; the last layer
      // wins), a spawned agent's included (its own kits and copied profile map; the spawner's secrets are never read).
      // A literal goes into the env as it is. An `ENV: key` is opened only to check it (a missing or undecryptable one
      // fails the start, naming the env var, never the key): its value is dropped here and never reaches the agent's
      // env; the agent fetches it through `bwn run`. Only the names go on, to the instructions.
      const literals: Record<string, string> = {};
      for (const { key: env, value } of effective.capabilities.env) {
        if (value.kind === "literal") literals[env] = value.value;
      }
      const secretNames = (await openGrantedSecrets(d, effective.capabilities.env)).map(
        (g) => g.env,
      );

      // "Your org" is what the agent itself sees (vis §6.2): its own viewer, so no hidden Chief of Staff is a peer.
      const viewer = await viewerOfAgent(d.db, agent.id);
      const hood = await d.neighborhood.of(agent.id, viewer);
      // Its own projects alone: a session's are its agent's, a Chief of Staff's are all of them.
      const projects = await projectsOfAgent(d.db, agent.id);
      const humans = await d.neighborhood.humans();
      // Every principal this file names, in one query: mentions show the current handle.
      const spawnerId = spawned?.spawner.id;
      // As the system: ids from rows the file already names. A description's writer may be a hidden Chief of Staff:
      // only its ref is read here, and it is shown through the agent's own lookup below (`writerOf`).
      const named = await principalsByIds(
        d.db,
        [
          ...new Set([
            agent.id,
            agent.reportsTo,
            ...(spawnerId ? [spawnerId] : []),
            ...[agent, ...hood.peers, ...hood.reports].flatMap((a) =>
              a.descriptionBy ? [a.descriptionBy] : [],
            ),
            ...hood.peers.map((a) => a.id),
            ...hood.reports.map((a) => a.id),
          ]),
        ],
        SYSTEM,
      );
      const mentioned = (id: string): Mentioned => {
        const p = named.get(id);
        if (!p) throw new Error(`No principal ${id}`);
        return { ref: p.ref, handle: p.handle };
      };
      const self = mentioned(agent.id);
      // `ref` names this process (its key file, its container exec); `workRef` the workspace it runs in: its folder on
      // the drive and its workload (the same for every process of the workspace, so the container spec never differs).
      const ref = self.ref;
      const workRef = lockRef;
      const isOwner = workspaceOwner(agent) === agent.id;
      // Where the workload works and sees the drive on its runner (spec §7.3): every path the agent is shown is these.
      const paths = runner.isolation.paths(workRef);
      let manager: ManagerRef | undefined;
      const [m] = await d.db
        .select({ displayName: schema.agents.displayName })
        .from(schema.agents)
        .where(eq(schema.agents.id, agent.reportsTo));
      if (m) manager = { kind: "agent", ...mentioned(agent.reportsTo), ...m };
      else {
        const [u] = await d.db
          .select({ name: schema.users.name })
          .from(schema.users)
          .where(eq(schema.users.id, agent.reportsTo));
        if (u) manager = { kind: "human", ...mentioned(agent.reportsTo), ...u };
      }
      if (!manager)
        throw new AgentStartError(
          `@${agent.handle}'s manager no longer exists, so it can't start.`,
        );
      // Descriptions are stored with `<@ref>` mentions, and their writers are principals: rendered once for the whole
      // file as this agent sees them, so a hidden Chief of Staff reads as its owner label (vis §5.1).
      const writerIds = [agent, ...hood.peers, ...hood.reports].flatMap((a) =>
        a.kind === "ephemeral" ? [a.reportsTo] : a.descriptionBy ? [a.descriptionBy] : [],
      );
      const descriptions = await mentionLookupFor(
        d.db,
        [
          agent.description,
          ...hood.peers.map((a) => a.description),
          ...hood.reports.map((a) => a.description),
          ...writerIds.map((id) => mentionOf(mentioned(id).ref)),
        ],
        viewer,
      );
      const show = (text: string) => renderMentions(text, descriptions, "agent");
      const writerOf = (id: string): MentionPrincipal => {
        const p = descriptions(mentioned(id).ref);
        if (!p) throw new Error(`No principal ${id}`);
        return p;
      };
      // The writer of a description is `description_by`, so a rename keeps the quoting (I7 §10).
      const writtenBy = (a: AgentRecord) =>
        a.descriptionBy ? writerOf(a.descriptionBy) : undefined;
      const entry = (a: AgentRecord) => {
        // A spawned agent's description was written by its spawner: every peer shares this agent's manager, so the
        // principal is always among the ones read above.
        const writer = a.kind === "ephemeral" ? writerOf(a.reportsTo) : writtenBy(a);
        return {
          ...mentioned(a.id),
          displayName: a.displayName,
          description: show(a.description),
          ...(writer ? { writtenBy: writer } : {}),
        };
      };

      // Spec §10 step 2: a sandboxed workload outlives its harness (Docker: the container), so one left running on the
      // agent's runner (a missed reconciliation, a dropped exec) is stopped before any host-side write, so nothing
      // inside it races the checks and no leftover Claude runs beside the new one. One left on another sandboxed runner
      // (agent.yaml's runner hand-edited) is removed, so no Claude runs in it beside this one and no stale container
      // stays; a runner that can't be reached runs nothing. An unsandboxed workload (Host) is the machine itself: what a
      // process left there is the journal's, reaped by the runtime before it launches (on the runner it recorded), so
      // it is not touched here. B1: the workload is the workspace owner's, and while another process of the workspace
      // runs in it, the isolation neither stops nor removes it (re-checked in the owner's container chain, Q72).
      const workloadRef = { ownerId: owner, ownerRef: workRef };
      if (capabilities.sandboxed)
        try {
          await runner.isolation.stop(workloadRef, agent.id);
        } catch (err) {
          throw dockerStartError(err);
        }
      for (const other of d.runners.all())
        if (other.id !== runner.id && other.isolation.capabilities.sandboxed)
          try {
            await other.isolation.remove(workloadRef, { agentId: agent.id });
          } catch (err) {
            if (!dockerUnreachable(err)) throw dockerStartError(err);
          }
      // Counted from here, under the workspace lock: another process's start then sees this one before its own stop.
      if (d.hosts) {
        d.hosts.acquire(owner, agent.id);
        acquired = true;
      }

      // The credential as the adapter delivers it (runners spec §10): env only. A ChatGPT sign-in's link to its
      // account file is the prepare's, which gets the credential without its value.
      const accountKey = cred.accountKey ?? undefined;
      const credential = adapter.deliverCredential({
        kind: cred.kind,
        value: credentialValue,
        ...(accountKey !== undefined ? { accountKey } : {}),
      });
      let prepared: Prepared;
      try {
        prepared = await d.prepare.prepare({
          ownerId: owner,
          ownerRef: workRef,
          ref,
          owner: isOwner,
          cwd: paths.cwd,
          driveRoot: paths.driveRoot,
          bwnPath: paths.bwn,
          home: paths.home,
          ...(paths.realHome ? { realHome: paths.realHome } : {}),
          handle: self.handle,
          displayName: agent.displayName,
          description: show(agent.description),
          effective,
          fromImage: capabilities.image,
          manager,
          self,
          peers: hood.peers.map(entry),
          reports: hood.reports.map(entry),
          humans,
          shared: {
            everyone: onRunner(paths.driveRoot, EVERYONE),
            projects: projects.map((p) => ({
              name: p.name,
              path: onRunner(paths.driveRoot, projectFolder(p.folder)),
              description: p.description,
            })),
            all: agent.chiefOfStaff,
          },
          kind: spawned ? "ephemeral" : agent.kind === "session" ? "session" : "persistent",
          spawner: spawned ? mentioned(spawned.spawner.id) : null,
          spawning: maySpawn(agent, config),
          // S9 §10.5: only persistent agents hold the schedule tools.
          scheduling: spawned
            ? null
            : {
                zone: d.config.teamTimezone,
                maxSchedules: MAX_AGENT_SCHEDULES,
                minGapMinutes: MIN_AGENT_GAP_MINUTES,
              },
          secretNames,
          descriptionWrittenBy: writtenBy(agent) ?? null,
          browser: browserOn,
          credential: { kind: cred.kind, ...(accountKey !== undefined ? { accountKey } : {}) },
          chiefOfStaff:
            agent.chiefOfStaff && manager.kind === "human" ? { ownerName: manager.name } : null,
          mcpUrl: `${listenerUrl}/mcp`,
        });
      } catch (err) {
        if (err instanceof AccountLostError) {
          // T-23 spec §8: a lost Google sign-in at a start names its credential, as a refusal does.
          const message = err.kind === "google" ? agySignInAgain(cred.name) : err.message;
          const diagnosis = err.kind === "google" ? message : err.diagnosis;
          throw new SignInLostStartError(message, diagnosis, cred.name, err.kind);
        }
        if (err instanceof WorkspaceError)
          throw new AgentStartError(err.message, err.fix, err.diagnosis);
        throw err;
      }

      // Docker inside is a sandboxed workload's; outside a sandbox the agent reaches its machine's own Docker.
      const dockerInside: DockerInsideMode = capabilities.sandboxed
        ? await dockerInsideMode(d, workRef)
        : "off";

      // Run state (spec §5): the credential this process starts on, recorded before it is spawned. The rate-limit
      // pause and the TTL sweep read it; what the agent *should* use stays its agent.yaml.
      await d.db
        .update(schema.agents)
        .set({ startedCredentialId: credentialId })
        .where(eq(schema.agents.id, agent.id));

      // Browser spec §6.1: an agent outside a sandbox has its machine's agent-browser checked before the launch; a miss
      // only queues a notice (T19).
      const browserNotice = await browserCheck;

      const spec = buildRuntimeSpec({
        agentId: agent.id,
        ref,
        workdir: paths.cwd,
        env: buildAgentEnv(runner.isolation.baseEnv(), {
          harnessEnv: prepared.env,
          credential,
          env: literals,
          listenerUrl,
          agentToken,
          ...(browserOn
            ? {
                browser: {
                  cdpUrl: `${listenerUrl.replace(/^http/, "ws")}/browser`,
                },
              }
            : {}),
        }),
        bin: adapter.binary.host,
        harness: { id: config.harness, permissionMode: config.permissionMode },
        config,
        mounts: [],
        ...(prepared.sessionMcpServers ? { sessionMcpServers: prepared.sessionMcpServers } : {}),
      });
      const withNotice = {
        ...(browserNotice ? { browserNotice } : {}),
        ...(prepared.mcpLeftOut.length
          ? {
              mcpNotice: {
                type: "mcp_left_out" as const,
                text: notices.mcpLeftOut(prepared.mcpLeftOut),
              },
            }
          : {}),
      };
      // The workload this start runs in: the image and the checked mounts where the runner takes an image (Docker).
      // Its env and drive token are the file model's (PR4).
      const workload: WorkloadSpec = {
        ...workloadRef,
        agentId: agent.id,
        dockerInside,
        env: {},
        driveToken: "",
        ...(runner.isolation.capabilities.image && config.image ? { image: config.image } : {}),
      };
      return {
        ...spec,
        ...withNotice,
        runner,
        workload,
        credentialId,
        credentialGeneration: cred.generation,
        ...(prepared.accountEtag !== undefined ? { accountEtag: prepared.accountEtag } : {}),
        effective,
      };
    };
    try {
      return await d.lock.run(lockRef, prepareLocked);
    } catch (err) {
      if (acquired) d.hosts?.release(owner, stale.id);
      throw err;
    }
  };
}
