import {
  type AgentStatus,
  backgroundCounts,
  type ConfigSnapshot,
  type DockerInsideState,
  errorKindSchema,
  type QueueItem,
} from "@brownie/shared";
import { mentionOf } from "@brownie/shared/mentions";
import type { BrowserPort } from "../browser/manager.ts";
import { chiefOfStaffId } from "../chief-of-staff/chief-of-staff-service.ts";
import { type AclSync, orgChangeJobs } from "../drive/acl-sync.ts";
import type { HarnessRegistry } from "../harnesses/types.ts";
import type { AgentTokens } from "../mcp/tokens.ts";
import type { Forward } from "../messaging/forwarder.ts";
import type { AgentRecord } from "../principals/principal-store.ts";
import type { Viewer } from "../principals/viewer.ts";
import type { RunnerRegistry } from "../runners/registry.ts";
import type { Runner } from "../runners/types.ts";
import { dockerStartError, dockerUnreachable } from "../runtime/docker/errors.ts";
import type { SysboxPort } from "../runtime/docker/sysbox.ts";
import { WorkspaceHosts } from "../runtime/workspace-host.ts";
import type { WakeReason } from "../supervisor/slots.ts";
import { type ImageOnRunner, Supervisor } from "../supervisor/supervisor.ts";
import type { HandoffPort } from "../viewports/handoffs.ts";
import {
  AgentRuntime,
  cronZoneOf,
  liveBrowser,
  type RuntimeDeps,
  type RuntimeLog,
  runnerDisabled,
  sysboxDockerInside,
} from "./agent-runtime.ts";
import type { ConfigResolver, Effective } from "./config-resolver.ts";
import type { AgentConfigStore } from "./config-store.ts";
import { AgentArchivedError, AgentStartError, AgentTerminatedError } from "./errors.ts";
import type { EventBus } from "./event-bus.ts";
import type { EventStore, PendingRow } from "./event-store.ts";
import { notices } from "./notices.ts";
import type { PrepareStart } from "./start.ts";

export interface RuntimesDeps {
  store: EventStore;
  /** The move every start runs first (runners spec §6.6), passed to every runtime. */
  moveOnStart?: RuntimeDeps["moveOnStart"];
  /** This server's id, for every start's server-address check (runners spec §9.3), passed to every runtime. */
  serverId?: RuntimeDeps["serverId"];
  /** A lost ChatGPT sign-in's state and Inbox item (runners spec §10.3), passed to every runtime. */
  signInLost?: RuntimeDeps["signInLost"];
  /** Viewport spec §6 (D38): each runtime reads its open handoff request at load, and resolves it. */
  handoffs?: HandoffPort;
  /** The built-in browser's hooks (browser spec §4), passed to every runtime. */
  browser?: BrowserPort;
  /** T-11 ruling §3: the host's Sysbox reading, passed to every runtime (a Docker agent's Docker inside state before a start). */
  sysbox?: SysboxPort;
  /**
   * The runner of record (agent.yaml's `runner`), read when a runtime loads and for the next start's checks; and the
   * Browser setting, read when a runtime loads and for an unloaded agent's `live.browser` (unknown without it).
   */
  configs: Pick<AgentConfigStore, "runnerOf"> &
    Partial<Pick<AgentConfigStore, "browserOf" | "dockerOf">>;
  /** Writes the drive's lists when an owner is disabled or enabled; absent (a test): no list is written. */
  acl?: Pick<AclSync, "attempt">;
  bus: EventBus;
  harnesses: HarnessRegistry;
  prepareStart: PrepareStart;
  tokens: Pick<AgentTokens, "mint" | "revoke">;
  log: RuntimeLog;
  holdTimeoutMs?: number;
  /** The team default warm window in minutes, read live (S10 §8.2); the runtime's 70 when unset. */
  defaultWarmWindowMinutes?: () => number;
  /** S6 §9.1: every runtime's forwarding port (the Router's `forward`). */
  forward: (f: Forward) => Promise<void>;
  /** B2 §7.5 step 5: a forked session's first-turn check (the SessionService's), passed to every runtime. */
  forkGuard?: RuntimeDeps["forkGuard"];
  /** A From-main session's kept-snapshot fork when a start finds none pending (the SessionService's). */
  keptFork?: RuntimeDeps["keptFork"];
  /** Start over's move of main's conversation to an ended session (`moveToEndedSession`), passed to every runtime. */
  moveToEndedSession?: RuntimeDeps["moveToEndedSession"];
  /** A restored ex-main's failed resume, which ends it again (`AgentService.rearchiveExMain`), passed to every runtime. */
  onExMainResumeFailed?: RuntimeDeps["onExMainResumeFailed"];
  /** The server's own env; only its PATH and HOME reach the version check. */
  serverEnv?: NodeJS.ProcessEnv;
  /**
   * The live runners (runners spec §5.2): every runtime starts on the runner its prepare resolved and cleans up through
   * runner isolations (`ensure`, `stop`, `remove`); a runner that isn't sandboxed and is unavailable shows as turned
   * off. Absent (a test): a cleanup with no process of this server does nothing.
   */
  runners?: Pick<RunnerRegistry, "byId" | "all" | "get" | "status">;
  /**
   * The live processes of each workspace (B1): the one handle `prepareStart` and the isolations share. Absent: the
   * runtimes keep their own (a test that wires no shared one).
   */
  hosts?: WorkspaceHosts;
  /**
   * Docker images (spec §11.2): the check-and-pull before a start's grant, on the agent's runner (its isolation's
   * `ensureImage`), and the image a loaded agent's next start is expected to use (I2 §6.2: its `nextImage`, from its
   * effective config at load).
   */
  images?: {
    resolver: Pick<ConfigResolver, "effective">;
  };
}

/** The sender as the urgent interrupt's `by` stores it: a principal's `<@ref>`; the scheduler and Brownie stay words. */
function senderLabel(row: PendingRow): string {
  if (row.fromRef) return mentionOf(row.fromRef);
  if (row.kind === "scheduled") return "@scheduler";
  // S8: `task_assigned` and `task_update` have no sender columns; they are from Brownie (spec §7.4).
  if (row.kind !== "message") return "@brownie";
  throw new Error(`message ${row.id} has no sender`);
}

/**
 * S7 §8 step 5, from what is known without asking Docker: a terminated agent with no stop under way (a loaded
 * runtime's; an unloaded one has none) whose stop failed, whose journal still names processes, or whose container the
 * sweep's last list still showed. A termination still stopping is never stuck.
 */
function terminationStuck(
  row: { errorKind?: string | null; runtimeJournal?: AgentRecord["runtimeJournal"] },
  rt: AgentRuntime | undefined,
): boolean {
  if (rt?.terminationSettling()) return false;
  const j = row.runtimeJournal;
  return (
    row.errorKind === "stop_failed" ||
    Boolean(j?.proc || j?.descendants?.length) ||
    Boolean(rt?.containerLeftListed())
  );
}

export type LiveFields = ReturnType<AgentRuntime["live"]>;

export class AgentRuntimes {
  private readonly inits = new Map<string, Promise<AgentRuntime>>();
  /** The runtimes whose init finished: the Supervisor's synchronous view. */
  private readonly loaded = new Map<string, AgentRuntime>();
  /** The one owner of the running set; every runtime starts through it. */
  readonly supervisor: Supervisor;
  /** The live processes of each workspace: the one `RuntimesDeps.hosts`, or this server's own. */
  private readonly hosts: WorkspaceHosts;
  constructor(private readonly d: RuntimesDeps) {
    this.hosts = d.hosts ?? new WorkspaceHosts();
    this.supervisor = new Supervisor({
      runtimes: { get: (id) => this.loaded.get(id), all: () => this.loaded.values() },
      bus: d.bus,
      log: d.log,
      // The credential its current or last process started on (run state). "" names none: an unloaded runtime, one that
      // never started, or a terminated one whose credential was deleted is never paused by, nor counted under, any
      // real credential's rate limit.
      credentialOf: (id) => this.loaded.get(id)?.agent.startedCredentialId ?? "",
      rateLimits: d.store,
      load: (id) => this.load(id),
      ...(d.images ? { images: this.images() } : {}),
    });
  }

  /**
   * The Supervisor's image port (spec §11.2): the image a loaded agent's next start on an image runner is expected to use (I2 §6.2:
   * its `nextImage`, undefined when its config was invalid at load, so that start fails closed) with the runner it
   * starts on, and a check-and-pull on that runner. A runner that isn't live or can't pull is no pull: the start then
   * fails, or goes ahead, on its own.
   */
  private images() {
    return {
      // Only a runner that takes an image ever sets nextImage (at load and through `imageRef`), so it alone is read.
      refOf: (id: string): ImageOnRunner | undefined => {
        const rt = this.loaded.get(id);
        return rt?.nextImage === undefined || rt.nextImageRunner === undefined
          ? undefined
          : { runner: rt.nextImageRunner, ref: rt.nextImage };
      },
      ensure: async ({ runner, ref }: ImageOnRunner, signal: AbortSignal) => {
        const isolation = this.d.runners?.get(runner)?.isolation;
        if (!isolation?.ensureImage) return;
        try {
          await isolation.ensureImage(ref, signal);
        } catch (err) {
          // The registry's own error goes to the log (the Supervisor warns with it); the start fails with the same
          // words whatever the cause. Only an unreachable daemon is named as such.
          if (dockerUnreachable(err)) throw dockerStartError(err);
          throw new AgentStartError(
            `Image \`${ref}\` isn't available locally and couldn't be pulled.`,
          );
        }
      },
    };
  }

  /**
   * The runtime of the agent with this ref (already normalised) if `viewer` may see it, created and initialised on
   * first use.
   */
  async byRef(ref: string, viewer: Viewer): Promise<AgentRuntime | undefined> {
    const row = await this.d.store.agentByRef(ref, viewer);
    return row ? this.runtimeOf(row) : undefined;
  }

  /** `byRef` by id: the runtime, created and initialised on first use. */
  async load(agentId: string): Promise<AgentRuntime | undefined> {
    const loaded = this.inits.get(agentId);
    if (loaded) return loaded;
    const row = await this.d.store.agentByIdSystem(agentId);
    return row ? this.runtimeOf(row) : undefined;
  }

  /**
   * A user was disabled or enabled: their Chiefs of Staff act for them, so a disabled owner's stops (nothing starts
   * while the flag is set; its queue is kept) and an enabled owner's may start again on the next wake.
   * The drive's lists of the Chief of Staff and what it spawned are queued first, and not waited for: a drive that
   * hangs or a stop that takes long holds up neither. Each job reads the owner's state when it runs, and is tried again
   * until it works.
   */
  async ownerDisabledChanged(userId: string, _disabled: boolean): Promise<void> {
    // The commit is done: nothing here may fail the disable/enable (the flag already holds it), so each step is
    // logged on failure and the rest carries on.
    const ids = await this.d.store.chiefIdsOf(userId).catch((err) => {
      this.d.log.error({ err, user: userId }, "listing a user's Chiefs of Staff failed");
      // Its id follows from the owner's, so the access still goes.
      return [chiefOfStaffId(userId)];
    });
    for (const id of ids)
      void this.d.acl?.attempt(orgChangeJobs(id, { reports: true, shared: true }));
    for (const id of ids) {
      try {
        const rt = await this.load(id);
        if (!rt) continue;
        // The DB is the truth, not the argument: a disable and an enable can race, and the later hook to run may
        // carry the older state.
        const now = await this.d.store.chiefOwnerDisabled(id);
        rt.setOwnerDisabled(now);
        if (now) await rt.stop();
      } catch (err) {
        this.d.log.error(
          { err, agent: id },
          "updating a Chief of Staff for its owner's state failed",
        );
      }
    }
  }

  /** A runtime whose init finished, synchronously (the handoff service's `handoffChanged`); never creates one. */
  byId(agentId: string): AgentRuntime | undefined {
    return this.loaded.get(agentId);
  }

  /**
   * A spawner's move stops this agent's running process through its runtime (runners spec §6.6), so no crash is seen.
   * False when no runtime is loaded or none ran: nothing of it was stopped.
   */
  async stopForMove(agentId: string, move: { runner: string; by: string }): Promise<boolean> {
    return (await this.byId(agentId)?.stopForMove(move)) ?? false;
  }

  /** After its spawner's move, a spawned agent the move stopped wakes (runners spec §6.6); none loaded: nothing. */
  async wakeAfterMove(agentId: string): Promise<void> {
    await this.byId(agentId)?.wakeAfterMove();
  }

  /**
   * Why the next start of the agent with this ref can't go ahead (I7 §9.2, runners spec §6.2): its runner of record
   * isn't sandboxed and is turned off (`runnerDisabled`). Undefined otherwise; an unknown runner's start fails closed
   * on its own.
   */
  async runnerTurnedOff(ref: string): Promise<string | undefined> {
    return runnerDisabled(this.d.runners, await this.d.configs.runnerOf(ref)).runnerOff;
  }

  /** The runner of record of the agent with this ref (agent.yaml's `runner`); undefined when unknown or not live. */
  async recordedRunner(ref: string): Promise<Runner | undefined> {
    const name = await this.d.configs.runnerOf(ref);
    return name === undefined ? undefined : this.d.runners?.get(name);
  }

  /** The capabilities of the runner named `name` (runners spec §5.3); undefined when it isn't a live runner. */
  private capabilitiesOf(name: string | undefined) {
    return name === undefined ? undefined : this.d.runners?.get(name)?.isolation.capabilities;
  }

  private runtimeOf(row: AgentRecord): Promise<AgentRuntime> {
    let rt = this.inits.get(row.id);
    if (!rt) {
      const pending: Promise<AgentRuntime> = Promise.all([
        this.browserOn(row.ref),
        this.dockerOn(row.ref),
        this.d.configs.runnerOf(row.ref),
      ])
        .then(([browserOn, dockerOn, runner]) => this.create(row, browserOn, dockerOn, runner))
        .then((runtime) => {
          if (this.inits.get(row.id) === pending) this.loaded.set(row.id, runtime);
          return runtime;
        });
      rt = pending;
      this.inits.set(row.id, pending);
      // Evict a failed init (e.g. a DB blip) so a later lookup retries instead of failing forever.
      pending.catch(() => {
        if (this.inits.get(row.id) === pending) this.inits.delete(row.id);
      });
    }
    return rt;
  }

  /** An unloaded agent's `live.browser`: agent.yaml is read only when the state and the agent need it. */
  private async unloadedBrowser(
    agentId: string,
    row: { ref: string; browserOn?: boolean; terminatedAt?: Date | null; archivedAt?: Date | null },
  ): Promise<ReturnType<typeof liveBrowser>> {
    const state = this.d.browser?.state?.(agentId);
    const ended = Boolean(row.terminatedAt || row.archivedAt);
    const on =
      state === undefined || ended ? undefined : (row.browserOn ?? (await this.browserOn(row.ref)));
    return liveBrowser(state, { ended, on });
  }

  /** The Browser setting (agent.yaml's `browser.enabled`); unknown without a config store that reads it. */
  private async browserOn(ref: string): Promise<boolean | undefined> {
    return this.d.configs.browserOf ? (await this.d.configs.browserOf(ref)).enabled : undefined;
  }

  /** The Docker inside setting (agent.yaml's `docker.enabled`); unknown without a config store that reads it. */
  private async dockerOn(ref: string): Promise<boolean | undefined> {
    return this.d.configs.dockerOf ? (await this.d.configs.dockerOf(ref)).enabled : undefined;
  }

  /**
   * Constructs and initialises a runtime, with the runner of record and the Browser and Docker inside settings read at
   * load (`RuntimeDeps.runner`, `RuntimeDeps.browserOn`, `RuntimeDeps.dockerOn`).
   */
  private async create(
    row: AgentRecord,
    browserOn: boolean | undefined,
    dockerOn: boolean | undefined,
    runner: string | undefined,
  ): Promise<AgentRuntime> {
    const runtime = new AgentRuntime({
      agent: row,
      ...(runner !== undefined ? { runner } : {}),
      ...(browserOn !== undefined ? { browserOn } : {}),
      ...(dockerOn !== undefined ? { dockerOn } : {}),
      ...(this.d.sysbox ? { sysbox: this.d.sysbox } : {}),
      store: this.d.store,
      ...(this.d.handoffs ? { handoffs: this.d.handoffs } : {}),
      ...(this.d.browser ? { browser: this.d.browser } : {}),
      bus: this.d.bus,
      harnesses: this.d.harnesses,
      prepareStart: this.d.prepareStart,
      ...(this.d.moveOnStart ? { moveOnStart: this.d.moveOnStart } : {}),
      ...(this.d.serverId ? { serverId: this.d.serverId } : {}),
      ...(this.d.signInLost ? { signInLost: this.d.signInLost } : {}),
      tokens: this.d.tokens,
      log: this.d.log,
      holdTimeoutMs: this.d.holdTimeoutMs,
      ...(this.d.defaultWarmWindowMinutes
        ? { defaultWarmWindowMinutes: this.d.defaultWarmWindowMinutes }
        : {}),
      forward: this.d.forward,
      ...(this.d.forkGuard ? { forkGuard: this.d.forkGuard } : {}),
      ...(this.d.keptFork ? { keptFork: this.d.keptFork } : {}),
      ...(this.d.moveToEndedSession ? { moveToEndedSession: this.d.moveToEndedSession } : {}),
      ...(this.d.onExMainResumeFailed ? { onExMainResumeFailed: this.d.onExMainResumeFailed } : {}),
      slots: this.supervisor,
      ...(this.d.runners ? { runners: this.d.runners } : {}),
      hosts: this.hosts,
      onImageMissing: (image) => this.supervisor.forgetImage(image),
    });
    await runtime.init();
    if (this.d.images && this.capabilitiesOf(runner)?.image) {
      runtime.nextImage = await this.imageAtLoad(row, this.d.images);
      runtime.nextImageRunner = runner;
    }
    return runtime;
  }

  /**
   * I2 §6.2: the image the effective config resolves to when the runtime loads. Undefined when it can't be read (a
   * missing or invalid config file): the start then fails closed with the resolver's own error.
   */
  private async imageAtLoad(
    row: AgentRecord,
    docker: NonNullable<RuntimesDeps["images"]>,
  ): Promise<string | undefined> {
    try {
      return this.imageRef((await docker.resolver.effective(row)).config);
    } catch (err) {
      if (!(err instanceof AgentStartError))
        this.d.log.warn({ err, agent: row.handle }, "reading the config for the image failed");
      return undefined;
    }
  }

  /**
   * I2 §6.2: the image reference a config resolves to (what `setNextImage` takes); undefined when its runner takes no
   * image (`capabilities.image`).
   */
  imageRef(config: Pick<Effective["config"], "runner" | "image">): string | undefined {
    if (!this.capabilitiesOf(config.runner)?.image || !this.d.images) return undefined;
    return config.image;
  }

  /**
   * I2 §6.2: a loaded runtime's next image and the runner it is pulled on, the config's `runner` (`ConfigChanges`
   * refreshes them on every change); a no-op when not loaded.
   */
  setNextImage(agentId: string, ref: string | undefined, runner: string | undefined): void {
    const rt = this.loaded.get(agentId);
    if (!rt || (rt.nextImage === ref && rt.nextImageRunner === runner)) return;
    rt.nextImageRunner = runner;
    if (rt.nextImage === ref) return;
    rt.nextImage = ref;
    rt.publishStatus(); // the Image row shows it before any restart
  }

  /** What every loaded runtime's running process started with (the Library sweep reads its cache directories). */
  allStarted(): Effective[] {
    return [...this.loaded.values()].flatMap((rt) => (rt.started ? [rt.started] : []));
  }

  /** I2 §6.2: what a loaded runtime's running process started with; undefined when not loaded or not running. */
  startedOf(agentId: string): Effective | undefined {
    return this.loaded.get(agentId)?.started;
  }

  /**
   * S6 §7.3: hands a committed `message` row to its recipient. A human's send awaits the job (S3's synchronous
   * `503 agent_start_failed` and `409 agent_archived`); an agent's only enqueues it: a slow start never blocks the
   * sender's tool call, and a failure leaves the row pending (or `rejected` when archived), logged, never thrown.
   * `reason` overrides an agent sender's `agent_message` wake (S7 §5.6: a spawned agent's brief wakes it `spawned`).
   */
  async deliver(
    row: PendingRow,
    sender: "human" | "agent",
    reason?: WakeReason,
  ): Promise<QueueItem | undefined> {
    const o = { sender, fromLabel: senderLabel(row), ...(reason ? { reason } : {}) };
    if (sender === "human") {
      const rt = await this.recipientOf(row);
      return rt.deliver(row, o);
    }
    // An agent's send already committed its row: a recipient that can't be loaded (a failed init) leaves it pending
    // for the next hand-off or boot, logged; it never reaches the sender, whose retry would duplicate the message.
    let rt: AgentRuntime;
    try {
      rt = await this.recipientOf(row);
    } catch (err) {
      this.d.log.error(
        { err, agentId: row.toId, message: row.id },
        "loading the recipient failed; the message stays pending",
      );
      return undefined;
    }
    void rt.deliver(row, o).catch((err: unknown) => {
      if (
        err instanceof AgentArchivedError ||
        err instanceof AgentTerminatedError ||
        err instanceof AgentStartError
      )
        this.d.log.info({ agent: rt.agent.handle, message: row.id }, err.message);
      else
        this.d.log.error(
          { err, agent: rt.agent.handle, message: row.id },
          "delivering a message failed",
        );
    });
    return undefined;
  }

  private async recipientOf(row: PendingRow): Promise<AgentRuntime> {
    if (!row.toId) throw new Error(`message ${row.id} has no agent recipient`);
    const rt = await this.load(row.toId);
    if (!rt) throw new Error(`message ${row.id}: recipient ${row.toId} not found`);
    return rt;
  }

  /** S6 §8: hands a committed system note (a fact) or peer event to its recipient; never awaited, never throws. */
  receive(row: PendingRow): void {
    const to = row.toId;
    if (!to) {
      this.d.log.error({ message: row.id }, "a system note or peer event has no agent recipient");
      return;
    }
    void this.load(to)
      .then((rt) => rt?.receive(row))
      .catch((err: unknown) =>
        this.d.log.error(
          { err, agentId: to, message: row.id },
          "handing over a system note or peer event failed",
        ),
      );
  }

  /** The live status of a loaded runtime; for one not loaded, what its row says (errored or hibernated). */
  statusOf(agent: Pick<AgentRecord, "id" | "status">): AgentStatus {
    const rt = this.loaded.get(agent.id);
    if (rt) return rt.statusFrame().status;
    return agent.status === "errored" ? "errored" : "hibernated";
  }

  /**
   * The background counts (`"1 shell, 1 monitor"`) of a loaded runtime that is waiting, or working with no open turn and
   * listed tasks. Counts only, never a command. Undefined otherwise, and when it is kept only by crons or ambient tasks.
   */
  backgroundOf(agent: Pick<AgentRecord, "id">): string | undefined {
    const rt = this.loaded.get(agent.id);
    if (!rt) return undefined;
    const live = rt.live();
    const { tasks } = live.background;
    const shown =
      live.status === "waiting" ||
      (live.status === "working" && !live.turnOpen && tasks.length > 0);
    return shown ? backgroundCounts(tasks) || undefined : undefined;
  }

  /** The runtime if it already exists. Never creates one. */
  async get(agentId: string): Promise<AgentRuntime | undefined> {
    return this.inits.get(agentId)?.catch(() => undefined);
  }

  /**
   * Refreshes a loaded runtime's row; a no-op when none is loaded. Then re-pumps the wake queue: a credential change
   * may have moved a queued agent off a paused credential (spec §5.2).
   */
  async refresh(agentId: string): Promise<void> {
    const rt = await this.get(agentId);
    if (!rt) return;
    await rt.reload();
    this.supervisor.recheckQueue();
  }

  /**
   * S10 §8.2: the default warm window changed. Every loaded runtime re-arms its warm timer in its own job queue; a
   * failure is logged, never thrown.
   */
  async settingsChanged(): Promise<void> {
    await Promise.all(
      [...this.loaded.values()].map((rt) =>
        rt
          .settingsChanged()
          .catch((err) =>
            this.d.log.error(
              { err, agent: rt.agent.handle },
              "re-arming after a settings change failed",
            ),
          ),
      ),
    );
  }

  /** A credential's value was replaced: its rate-limit pause (if any) is over, and its paused agents resume. */
  credentialReplaced(credentialId: string): void {
    this.supervisor.credentialReplaced(credentialId);
  }

  /**
   * Applies config changes at the next safe moment (spec §13); a no-op when no runtime is loaded. `changes` (I2 §7.3)
   * are shown as `restartChanges` while it is pending; `wake` is I7's and ignored in I2. `current` re-reads the
   * effective config inside the runtime's job, which restarts only when the running process started with another one
   * (see `AgentRuntime.requestRestart`).
   */
  async requestRestart(
    agentId: string,
    opts: {
      changes?: string[];
      wake?: boolean;
      current?: () => Promise<ConfigSnapshot | undefined>;
    } = {},
  ): Promise<void> {
    await (await this.get(agentId))?.requestRestart(opts);
  }

  /**
   * Browser spec §4.6, §9: the Browser setting was turned off or on, or its proxy changed, while no process runs. The
   * runtime, loaded if need be (an agent that never ran since boot may still have a stopped container), applies it at
   * once in its `requestRestart` job, which reads `current` there: the setting off removes the container, on clears the
   * manager's `off`, a proxy change sleeps it (`config`).
   */
  async browserChanged(
    agentId: string,
    current: () => Promise<ConfigSnapshot | undefined>,
    proxyChanged: boolean,
  ): Promise<void> {
    await (await this.load(agentId))?.requestRestart({
      current,
      ...(proxyChanged ? { browserProxyChanged: true } : {}),
    });
  }

  /**
   * I2 §7.3: records config change lines in the agent's one pending `config_changed` notice (merged), whatever its
   * state: through the runtime when one exists (a loading one is awaited first, so the two can't race), else through
   * the store. A runtime whose load began during that store write may have read its queue before the row committed,
   * so it adopts the row afterwards. The lines are `describeChanges` output: never a raw config value.
   */
  async recordConfigNotice(agentId: string, lines: string[]): Promise<void> {
    if (!lines.length) return;
    const rt = await this.get(agentId);
    if (rt) return rt.recordConfigNotice(lines);
    const row = await this.d.store.createNotice({
      toAgentId: agentId,
      notice: "config_changed",
      body: notices.configChanged(lines),
    });
    await (await this.get(agentId))?.adoptNotice(row.id);
  }

  /**
   * Hands a notice row that was written in another transaction (the loop guard's manager notices) to the agent's
   * runtime, without waking it. Nothing when the agent has no runtime.
   */
  async adoptNotice(agentId: string, rowId: string): Promise<void> {
    await (await this.get(agentId))?.adoptNotice(rowId);
  }

  /**
   * I7 §8.2: records an agent actor's change to `reportId`'s configuration in its manager's one pending
   * `report_config_changed` notice for that report (merged), through the manager's runtime when one exists, as
   * `recordConfigNotice` does. Nothing for an archived or terminated manager. The lines are `describeChanges` output.
   */
  async recordReportNotice(
    managerId: string,
    reportId: string,
    by: string,
    lines: string[],
  ): Promise<void> {
    if (!lines.length) return;
    const manager = await this.d.store.agentByIdSystem(managerId);
    if (!manager || manager.archivedAt || manager.terminatedAt) return;
    const rt = await this.get(managerId);
    if (rt) return rt.recordReportNotice(reportId, by, lines);
    const report = await this.d.store.agentByIdSystem(reportId);
    if (!report) return;
    const row = await this.d.store.createNotice({
      toAgentId: managerId,
      notice: "report_config_changed",
      body: notices.reportConfigChanged({
        by,
        report: await this.d.store.principalMention(reportId),
        lines,
      }),
      subjectAgentId: reportId,
    });
    await (await this.get(managerId))?.adoptNotice(row.id);
  }

  /**
   * Runtime-only fields; defaults for an agent that has no runtime yet. `runnerOff` comes from the row and the
   * config, not the runtime: spec §8.2 sends it for every local agent while the gate is off, loaded or not (after a
   * boot nothing is loaded until it is touched). So does the registered `viewport` (viewport spec §3.1).
   */
  async liveFields(
    agentId: string,
    row: {
      ref: string;
      /** The Browser setting when the caller already read agent.yaml; else it's read here. */
      browserOn?: boolean;
      status: string;
      lastError?: string | null;
      errorKind?: string | null;
      /** The runner of record (agent.yaml's `runner`): whether it is turned off, its clock and its Docker inside. */
      runner?: string;
      terminatedAt?: Date | null;
      archivedAt?: Date | null;
      runtimeJournal?: AgentRecord["runtimeJournal"];
    },
  ): Promise<LiveFields & { stuck?: true }> {
    const rt = await this.get(agentId);
    const stuck = row.terminatedAt && terminationStuck(row, rt) ? { stuck: true as const } : {};
    if (rt) return { ...rt.live(), ...stuck };
    const errored = row.status === "errored";
    const kind = errorKindSchema.safeParse(row.errorKind);
    return {
      // An unloaded terminated agent: nothing runs for it, so it shows as what it is.
      status: row.terminatedAt ? "terminated" : errored ? "errored" : "hibernated",
      ...(errored && row.lastError ? { lastError: row.lastError } : {}),
      ...(errored && kind.success ? { errorKind: kind.data } : {}),
      ...runnerDisabled(this.d.runners, row.runner),
      pendingMove: null,
      turnOpen: false,
      restartPending: false,
      restartWaitingOn: 0,
      restartChanges: [],
      background: { tasks: [], crons: 0 },
      crons: [],
      cronZone: cronZoneOf(this.capabilitiesOf(row.runner)?.clock),
      stopCronsPending: false,
      // Browser spec §4.1: the manager's state, as a loaded runtime shows it, with the setting read from agent.yaml.
      ...(await this.unloadedBrowser(agentId, row)),
      dockerInside: await this.unloadedDockerInside(row),
      ...stuck,
    };
  }

  /**
   * T-11 §8.2: an unloaded agent has no start to read (a loaded runtime with no start derives the same from the setting and
   * the host's Sysbox reading, via `peek`, never a daemon call). A cold reading is null, and nothing is asked here: the
   * runtime that loads later asks and publishes it.
   */
  private async unloadedDockerInside(row: {
    ref: string;
    runner?: string;
    terminatedAt?: Date | null;
    archivedAt?: Date | null;
  }): Promise<DockerInsideState | null> {
    if (row.terminatedAt || row.archivedAt || !this.d.configs.dockerOf) return null;
    const on = (await this.d.configs.dockerOf(row.ref)).enabled;
    // An agent outside a sandboxed runner reaches its machine's own Docker: the setting adds nothing there. A runner
    // that isn't known reads as the setting and the host's Sysbox reading alone.
    const capabilities = this.capabilitiesOf(row.runner);
    if (capabilities && !capabilities.sandboxed) return on ? "ignored" : "off";
    if (!on) return "off";
    const reading = this.d.sysbox?.peek();
    return reading === undefined ? null : sysboxDockerInside(reading);
  }

  /**
   * Shutdown (spec §5.6, §6.6): the closing latch first (the Supervisor's, then every runtime's, including those whose
   * init finished after it), so nothing can start once shutdown has begun; then `stopAll`.
   */
  async close(): Promise<void> {
    this.supervisor.close();
    for (const rt of await this.all()) rt.setNoStart();
    await this.stopAll();
  }

  /**
   * `hibernate("shutdown")` (or `"archived"`) on every runtime in parallel, each waiting for its exit and its job queue
   * to drain, so the shutdown budget doesn't grow with the number of agents. allSettled throughout: one failed init or
   * stop must not keep the other runtimes' processes running past shutdown.
   */
  async stopAll(): Promise<void> {
    const stops = await Promise.allSettled((await this.all()).map((rt) => rt.stop()));
    for (const r of stops)
      if (r.status === "rejected") this.d.log.error({ err: r.reason }, "Stopping an agent failed");
  }

  /** Every runtime whose init succeeded, once every init in flight has settled. */
  private async all(): Promise<AgentRuntime[]> {
    const inits = await Promise.allSettled(this.inits.values());
    return inits.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  }
}
