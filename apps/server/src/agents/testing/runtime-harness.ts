import type { TransportFactory } from "@brownie/harness";
import type { ServerMessage, SessionEvent } from "@brownie/shared";
import { vi } from "vitest";
import type { Forward } from "../../messaging/forwarder.ts";
import { RunnerRegistry } from "../../runners/registry.ts";
import { createFakeRunner, FakeIsolation } from "../../runners/testing/fake-runner.ts";
import type { ProcessTree, Runner, WorkloadSpec } from "../../runners/types.ts";
import type { SlotPort } from "../../supervisor/slots.ts";
import { createTestDb } from "../../test/helpers.ts";
import { principalSql } from "../../test/principals.ts";
import { AgentRuntime, type RuntimeDeps } from "../agent-runtime.ts";
import type { AgentRunConfig, Effective } from "../config-resolver.ts";
import { EventBus } from "../event-bus.ts";
import { EventStore, type PendingRow } from "../event-store.ts";
import type { PreparedSpec } from "../start.ts";
import { ownCapabilities } from "./capabilities.ts";
import { ev, FakeDriver } from "./fake-driver.ts";
import { testHarnesses } from "./harnesses.ts";
import { insertAgent } from "./rows.ts";
import { RecordingSlots } from "./slots.ts";

/** A human's committed message row for `rt`, as the Router writes it before the hand-off (S6 §7.3). */
export function humanRow(
  store: EventStore,
  rt: AgentRuntime,
  m: { fromUserId: string; body: string; urgent: boolean },
) {
  return store.createMessage({
    from: { userId: m.fromUserId },
    toAgentId: rt.agent.id,
    recipientIds: [rt.agent.id],
    body: m.body,
    urgent: m.urgent,
  });
}

/** The hand-off of a human's row: the recipient's delivery job, enqueued synchronously. */
export const deliverHuman = (rt: AgentRuntime, row: PendingRow) =>
  rt.deliver(row, { sender: "human", fromLabel: `@${row.fromHandle}` });

/**
 * A human's message as the Router sends it: the committed row, then the delivery job (awaited by the caller, like
 * the REST route). `fromHandle` is ignored: the label comes from the joined row. Tests that need the job enqueued
 * at a precise moment use `humanRow` and `deliverHuman` instead.
 */
export async function sendAs(
  store: EventStore,
  rt: AgentRuntime | undefined,
  m: { fromUserId: string; fromHandle?: string; body: string; urgent: boolean },
) {
  if (!rt) throw new Error("no runtime");
  return deliverHuman(rt, await humanRow(store, rt, m));
}

export const silentLog = { debug() {}, info() {}, warn() {}, error() {} };

/** A token port for tests that don't look at tokens. */
/** A forwarding port for tests that don't look at forwarding (S6 §9.1): nothing is persisted. */
export const noForward = async (): Promise<void> => {};

export const noopTokens = {
  mint: () => ({ token: "tok", generation: 1 }),
  revoke: () => {},
};

/**
 * An effective config for a fake start (I2 §6.2): a local agent with nothing in it; `config` overrides fields. The run
 * settings a real resolve always fills (image, warm window, credential) are left out unless given, so a runtime reads
 * the team settings live.
 */
export const testEffective = (config: Partial<AgentRunConfig> = {}): Effective => ({
  doc: { yaml: {}, settings: {}, mcp: { mcpServers: {} } },
  config: {
    runner: "this-machine-host",
    permissionMode: "auto",
    maySpawn: [],
    skills: [],
    env: {},
    secrets: {},
    ...config,
  } as AgentRunConfig,
  sources: {
    // A window in `config` is the agent's own; without one the runtime reads the team default live.
    warmWindowMinutes: config.warmWindowMinutes === undefined ? "default" : "agent",
    image: config.image === undefined ? "default" : "agent",
  },
  persona: null,
  library: { skills: {} },
  capabilities: ownCapabilities(),
});

/** What a test's `prepareStart` returns: the harness adds the runner (its own) and the workload unless given. */
export type TestSpec = Omit<PreparedSpec, "runner" | "workload"> &
  Partial<Pick<PreparedSpec, "runner" | "workload">>;

/** The workload a fake start asks its runner for: the agent's own, Docker inside off, and no image unless given. */
export const testWorkload = (
  a: { id: string; ref?: string },
  over: Partial<WorkloadSpec> = {},
): WorkloadSpec => ({
  ownerId: a.id,
  ownerRef: a.ref ?? a.id,
  agentId: a.id,
  dockerInside: "off",
  env: {},
  driveToken: "",
  ...over,
});

/**
 * A local spec on the credential `cred-<id>` (the one `insertAgent` creates) the fake resolves for every start;
 * `config` goes into the effective config it started with (`started`).
 */
export const okSpec = (
  a: { id: string; handle: string },
  config: Partial<AgentRunConfig> = {},
): TestSpec => ({
  credentialId: `cred-${a.id}`,
  credentialGeneration: 0,
  agentId: a.id,
  ref: a.id,
  cwd: "/w",
  env: { TOKEN_SEEN: "yes" },
  bin: "claude",
  harness: { id: "claude", permissionMode: "auto" },
  mounts: [],
  effective: testEffective(config),
});

/** The runner and workload of a start built outside the harness: a fresh fake This machine (Host). */
export const hostRun = (a: {
  id: string;
  ref?: string;
}): Pick<PreparedSpec, "runner" | "workload"> => ({
  runner: createFakeRunner({ isolation: "host" }),
  workload: testWorkload(a),
});

/** A Docker start on `image`: the effective config says Docker, and the workload carries the image (`nextImage`). */
export const dockerSpec = (
  a: { id: string; handle: string },
  image: string,
): TestSpec & Pick<PreparedSpec, "workload"> => ({
  ...okSpec(a),
  effective: testEffective({ runner: "this-machine-docker", image }),
  workload: testWorkload(a, { image }),
});

/**
 * One test DB and a fresh runtime per `makeRuntime()` call, over the fake driver. Call `setup()` in `beforeAll`
 * and `close()` in `afterAll`. `startError`, when set, is thrown by `prepareStart` at the next start.
 */

/** The agent's `send_message` to the human `to` (default `u1`), after the clock has moved past the last delivery. */
export async function replyAsAgent(
  store: EventStore,
  agentId: string,
  tick: () => Promise<unknown> = () =>
    vi.isFakeTimers() ? vi.advanceTimersByTimeAsync(2) : new Promise((r) => setTimeout(r, 5)),
  to = "u1",
) {
  await tick();
  await store.createMessage({
    from: { agentId },
    toAgentId: to,
    recipientIds: [to],
    body: "reply",
    urgent: false,
  });
}

export class RuntimeHarness {
  t!: Awaited<ReturnType<typeof createTestDb>>;
  store!: EventStore;
  driver!: FakeDriver;
  bus!: EventBus;
  frames: ServerMessage[] = [];
  rt!: AgentRuntime;
  agentId = "";
  startError: Error | undefined;
  /** When set, `prepareStart` waits for it (a slow prepare). */
  prepareGate: Promise<void> | undefined;
  prepareCalls = 0;
  private prepareWaiters: { n: number; resolve: () => void }[] = [];
  /** Every token mint and revoke of the current runtime, in order. Reset by `makeRuntime`. */
  tokenCalls: ["mint" | "revoke", string, number][] = [];
  /** The `agentToken` the last `prepareStart` received. */
  lastAgentToken: string | undefined;
  /** The runner the current runtime's starts run on (a fake by default: it records ensure, stop and remove). */
  runner!: Runner;
  /** Everything the runtimes forwarded (S6 §9.1), in order. Not reset by `makeRuntime`. */
  forwarded: Forward[] = [];
  /** When set, `forward` rejects with it (a failed insert). Reset by `makeRuntime`. */
  forwardError: Error | undefined;
  private minted = 0;
  private n = 0;

  /** Resolves once `prepareStart` has been entered `n` times (it may still be suspended in `prepareGate`). */
  prepared(n: number): Promise<void> {
    if (this.prepareCalls >= n) return Promise.resolve();
    return new Promise((resolve) => this.prepareWaiters.push({ n, resolve }));
  }

  async setup() {
    this.t = await createTestDb();
    this.store = new EventStore(this.t.db);
    await this.t.sql.unsafe(principalSql("u1", "human", "or"));
    await this.t.sql`insert into users (id, name, email) values ('u1', 'Or', 'or@x.io')`;
  }

  async close() {
    if (this.rt) await this.rt.stop();
    await this.t.close();
  }

  async makeRuntime(
    opts: {
      startError?: Error;
      errorKind?: string;
      sessionId?: string;
      status?: string;
      slots?: SlotPort;
      /** Pins the warm window in the started config (the default spec's); omitted (the team default) by default. */
      warmWindowMinutes?: number;
      /**
       * The runner every start runs on (default: a fake This machine (Host) that tracks no processes). Pair a Docker one
       * with `spec` returning a Docker spec (`dockerSpec`). The options below that shape the isolation apply to a fake.
       */
      runner?: Runner;
      /** The runners the runtime knows besides `runner` (a cleanup with nothing recorded goes through all of them). */
      otherRunners?: Runner[];
      /** The runner isolation's `stop` (the cleanup of what a process left); a throw is a failed stop. */
      cleanup?: FakeIsolation["onStop"];
      /** The runner isolation's `remove` (termination); a throw is a failed remove. */
      remove?: FakeIsolation["onRemove"];
      /** The runner's transport (default: a FakeTransport per start; `localTransport` runs a real fake binary). */
      transport?: TransportFactory;
      /** The process tree the runner journals: the runner tracks processes (as Host does) only with it. */
      journal?: { snapshot: (harnessPid: number) => Promise<ProcessTree> };
      /** The team default warm window, read live (the runtime's 70 when absent). */
      defaultWarmWindowMinutes?: () => number;
      /** What `prepareStart` returns (default: `okSpec`, a local spec); the runner and workload are added if absent. */
      spec?: (a: { id: string; handle: string }) => TestSpec;
      /** Runs after the agent row exists and before `init()` (rows a boot would find pending). */
      seed?: (agentId: string) => Promise<void>;
      /** The interrupt hold's fallback (200ms by default). */
      holdTimeoutMs?: number;
      /** I2 §6.2: the runtime's `nextImage` (what `AgentRuntimes` sets at load); pair it with a Docker spec. */
      nextImage?: string;
      /** The runner of record at load (agent.yaml's `runner`); the start's runner by default. */
      recordedRunner?: string;
      /** The registry the runtime reads its adapters from (default: Claude Code over the fake driver). */
      harnesses?: RuntimeDeps["harnesses"];
      /** The handoff port (viewport spec §6): the open request read at init, and its resolution. */
      handoffs?: RuntimeDeps["handoffs"];
      /** The built-in browser's hooks (browser spec §4.2, §6.5). */
      browser?: RuntimeDeps["browser"];
      /** The runtime's log (silent by default). */
      log?: RuntimeDeps["log"];
      /** Start over's move to an ended session (default: a stub that moves nothing and names `ended-<ref>`). */
      moveToEndedSession?: RuntimeDeps["moveToEndedSession"];
      /** The move every start runs first (runners spec §6.6); absent: nothing moves. */
      moveOnStart?: RuntimeDeps["moveOnStart"];
      /** A lost ChatGPT sign-in's state and Inbox item (runners spec §10.3); absent: none. */
      signInLost?: RuntimeDeps["signInLost"];
    } = {},
  ) {
    // The previous test's runtime stops first: a timer it left (an interrupt hold, a retry) must not write into the
    // next test, through the store they share.
    if (this.rt) await this.rt.stop();
    this.n += 1;
    this.agentId = `a${this.n}`;
    this.startError = opts.startError;
    this.forwardError = undefined;
    this.prepareGate = undefined;
    this.prepareCalls = 0;
    this.prepareWaiters = [];
    this.tokenCalls = [];
    this.lastAgentToken = undefined;
    this.minted = 0;
    await insertAgent(this.t.sql, {
      id: this.agentId,
      handle: `dev${this.n}`,
      ...(opts.errorKind ? { errorKind: opts.errorKind } : {}),
      ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      ...(opts.status ? { status: opts.status } : {}),
    });
    this.driver = new FakeDriver();
    const runner = opts.runner ?? createFakeRunner({ isolation: "host" });
    if (runner.isolation instanceof FakeIsolation) {
      if (opts.cleanup) runner.isolation.onStop = opts.cleanup;
      if (opts.remove) runner.isolation.onRemove = opts.remove;
      if (opts.journal) runner.isolation.snapshot = opts.journal.snapshot;
      if (opts.transport) runner.isolation.transportFactory = opts.transport;
    }
    this.runner = runner;
    const runners = RunnerRegistry.fixed(
      [runner, ...(opts.otherRunners ?? [])].map((r) => ({ runner: r })),
    );
    this.bus = new EventBus();
    const frames: ServerMessage[] = [];
    this.frames = frames;
    this.bus.subscribeAll((m) => frames.push(m));
    const agent = await this.store.agentByIdSystem(this.agentId);
    if (!agent) throw new Error("no agent");
    this.bus.subscribe(agent.id, (m) => frames.push(m));
    this.rt = new AgentRuntime({
      agent,
      runner: opts.recordedRunner ?? runner.name,
      store: this.store,
      bus: this.bus,
      harnesses: opts.harnesses ?? testHarnesses(this.driver),
      tokens: {
        mint: (id) => {
          this.minted += 1;
          this.tokenCalls.push(["mint", id, this.minted]);
          return { token: `tok-${this.minted}`, generation: this.minted };
        },
        revoke: (id, generation) => {
          this.tokenCalls.push(["revoke", id, generation]);
        },
      },
      prepareStart: async (a, extra) => {
        this.prepareCalls += 1;
        this.prepareWaiters = this.prepareWaiters.filter((w) => {
          if (this.prepareCalls < w.n) return true;
          w.resolve();
          return false;
        });
        this.lastAgentToken = extra.agentToken;
        if (this.prepareGate) await this.prepareGate;
        if (this.startError) throw this.startError;
        const spec = opts.spec
          ? opts.spec(a)
          : okSpec(
              a,
              opts.warmWindowMinutes !== undefined
                ? { warmWindowMinutes: opts.warmWindowMinutes }
                : {},
            );
        return { runner, workload: testWorkload(a), ...spec };
      },
      log: opts.log ?? silentLog,
      forward: async (f) => {
        if (this.forwardError) throw this.forwardError;
        this.forwarded.push(f);
      },
      holdTimeoutMs: opts.holdTimeoutMs ?? 200,
      moveToEndedSession:
        opts.moveToEndedSession ??
        (async (main) => ({
          ex: { ...main, ref: `ended-${main.ref}` },
          marker: {
            seq: 1,
            at: new Date().toISOString(),
            ref: main.ref,
            type: "session_reset",
            by: "test",
            endedSession: `ended-${main.ref}`,
          } as unknown as SessionEvent,
        })),
      slots: opts.slots ?? new RecordingSlots(),
      runners,
      ...(opts.moveOnStart ? { moveOnStart: opts.moveOnStart } : {}),
      ...(opts.signInLost ? { signInLost: opts.signInLost } : {}),
      ...(opts.handoffs ? { handoffs: opts.handoffs } : {}),
      ...(opts.browser ? { browser: opts.browser } : {}),
      ...(opts.defaultWarmWindowMinutes
        ? { defaultWarmWindowMinutes: opts.defaultWarmWindowMinutes }
        : {}),
    });
    this.rt.nextImage = opts.nextImage;
    // As `AgentRuntimes` keeps it: the runner the image is pulled on, the one the start resolves.
    if (opts.nextImage !== undefined) this.rt.nextImageRunner = runner.name;
    await opts.seed?.(this.agentId);
    await this.rt.init();
    return this.rt;
  }

  send = (body: string, urgent = false) =>
    sendAs(this.store, this.rt, { fromUserId: "u1", body, urgent });

  /** A committed human message row for the current runtime, not yet handed over. */
  row = (body: string, urgent = false) =>
    humanRow(this.store, this.rt, { fromUserId: "u1", body, urgent });

  /**
   * The agent's own message to the human, as a `send_message` leaves it (a reply that ends the end-of-loop reminder's
   * "owed"). `tick` moves the clock past the delivery's (default: a real pause, or a fake-timer advance).
   */
  reply = (tick?: () => Promise<unknown>) => replyAsAgent(this.store, this.agentId, tick);

  /**
   * One turn of an agent that finished its work: it starts the session, answers the human it was given (so no end-of-loop
   * reminder is owed), then ends the turn. The shared "started, idle process" helpers use it.
   */
  answeredTurn = async (sessionId = "sess-1", tick?: () => Promise<unknown>) => {
    this.driver.last.emit(ev.session(sessionId), ev.turn()); // the batch is written once the session starts
    await this.rt.settled();
    await this.reply(tick);
    this.driver.last.emit(ev.usage(), ev.end());
    await this.rt.settled();
  };

  /** Hands a system note or peer event to the runtime, as the Router does, and waits for its jobs. */
  receive = async (row: PendingRow) => {
    await this.rt.receive(row);
    await this.rt.settled();
  };
}
