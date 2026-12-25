import { randomUUID } from "node:crypto";
import { type Duplex, PassThrough } from "node:stream";
import type { AgentRuntimeSpec, Transport, TransportFactory } from "@brownie/harness";
import { FakeTransport } from "@brownie/harness/testing";
import type { HarnessId } from "@brownie/shared";
import type { DockerClient } from "../../runtime/docker/client.ts";
import type {
  ConnectionState,
  IsolationCapabilities,
  ProbeResult,
  ProcessTree,
  Runner,
  RunnerBrowser,
  RunnerCheck,
  RunnerConnection,
  RunnerIsolation,
  RunResult,
  ServerEndpoint,
  ServerProbe,
  StopResult,
  Workload,
  WorkloadInfo,
  WorkloadRef,
  WorkloadSpec,
} from "../types.ts";

/** This machine's capabilities per isolation, as the real ones declare them. */
const CAPABILITIES: Record<"host" | "docker", IsolationCapabilities> = {
  host: {
    sandboxed: false,
    image: false,
    dockerInside: false,
    browser: true,
    clock: "host",
    home: "user",
  },
  docker: {
    sandboxed: true,
    image: true,
    dockerInside: true,
    browser: true,
    clock: "utc",
    home: "owned",
  },
};

/** A Connection that reaches nothing: `run` answers from a script, `spawn` hands out fake transports. */
export class FakeConnection implements RunnerConnection {
  readonly kind: "this_machine" | "ssh";
  readonly runs: string[][] = [];
  /** Every path `readFile` was asked for, in order. */
  readonly reads: string[] = [];
  readonly spawned: { cmd: string[]; transport: FakeTransport }[] = [];
  /** Every `connectTcp`, in order. */
  readonly tcp: { host: string; port: number }[] = [];
  private current: ConnectionState = { state: "ready" };
  private readonly listeners = new Set<(s: ConnectionState) => void>();

  constructor(
    private readonly o: {
      onRun?: (cmd: string[]) => RunResult;
      /**
       * The machine's files (`readFile`); a path it doesn't answer can't be read. Without it, a fake Docker's
       * `hostFile` answers.
       */
      onReadFile?: (path: string) => string | undefined;
      docker?: DockerClient;
      endpoint?: ServerEndpoint;
      /** What a `connectTcp` reaches (a fake forwarder); by default a stream to nothing. */
      connectTcp?: (host: string, port: number) => Promise<Duplex>;
      /** How the runner is reached; This machine by default. */
      kind?: "this_machine" | "ssh";
    } = {},
  ) {
    this.kind = o.kind ?? "this_machine";
  }

  get state() {
    return this.current;
  }
  /** Changes the state and tells the listeners, as a dropped or restored connection would. */
  setState(s: ConnectionState) {
    this.current = s;
    for (const fn of this.listeners) fn(s);
  }
  /** How many state listeners are subscribed. */
  get stateListeners() {
    return this.listeners.size;
  }
  onState(fn: (s: ConnectionState) => void) {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }
  spawn(cmd: string[]) {
    const transport = new FakeTransport();
    this.spawned.push({ cmd, transport });
    return transport;
  }
  async run(cmd: string[]) {
    this.runs.push(cmd);
    return this.o.onRun?.(cmd) ?? { code: 0, stdout: "", stderr: "" };
  }
  async readFile(path: string) {
    this.reads.push(path);
    // Unscripted, a fake Docker's machine answers for its containers' `/proc/<pid>` maps.
    const docker = this.o.docker as { hostFile?: (path: string) => string | undefined } | undefined;
    const text = this.o.onReadFile ? this.o.onReadFile(path) : docker?.hostFile?.(path);
    if (text === undefined)
      throw Object.assign(new Error(`ENOENT: no such file, open '${path}'`), { code: "ENOENT" });
    return text;
  }
  docker() {
    return this.o.docker;
  }
  async connectTcp(host: string, port: number): Promise<Duplex> {
    this.tcp.push({ host, port });
    return this.o.connectTcp ? this.o.connectTcp(host, port) : new PassThrough();
  }
  serverEndpoint() {
    return this.o.endpoint ?? { kind: "tcp" as const, host: "127.0.0.1", port: 0 };
  }
  async close() {}
}

/**
 * An SSH runner's Connection for the Docker isolation's tests: a `FakeConnection` with the reverse tunnel's ends as
 * `SshConnection` gives them (the user's ids read at connect, `drive.sock` and `agent.sock` in the server's run folder,
 * a tunnel id per connect). `tunnel` says whether this connect's tunnel was made; `dockerNow` is the client of this
 * connect (a reconnect replaces it), undefined while it has none.
 */
export class FakeSshConnection extends FakeConnection {
  tunnel: { ok: true } | { ok: false; reason: string } = { ok: true };
  ids = { uid: 1001, gid: 1002 };
  id = "tunnel-1";
  dockerNow: DockerClient | undefined;
  readonly runFolder = "/home/ubuntu/.brownie/run/abc123";

  constructor(o: ConstructorParameters<typeof FakeConnection>[0] = {}) {
    super({ ...o, kind: "ssh" });
    this.dockerNow = o.docker;
  }
  override docker() {
    return this.dockerNow;
  }
  tunnelState() {
    return this.tunnel;
  }
  remoteIds() {
    return this.ids;
  }
  tunnelId() {
    return this.id;
  }
  driveSocketPath() {
    if (!this.tunnel.ok) throw new Error(`The reverse tunnel failed: ${this.tunnel.reason}`);
    return `${this.runFolder}/drive.sock`;
  }
  override serverEndpoint(): ServerEndpoint {
    if (!this.tunnel.ok) throw new Error(`The reverse tunnel failed: ${this.tunnel.reason}`);
    return { kind: "unix", path: `${this.runFolder}/agent.sock` };
  }
}

/** An Isolation that records `ensure`/`stop`/`remove` and hands each harness start a FakeTransport. */
export class FakeIsolation implements RunnerIsolation {
  readonly capabilities: IsolationCapabilities;
  /** How many times the registry disposed of it. */
  disposed = 0;
  readonly ensureCalls: WorkloadSpec[] = [];
  /** Every `stop`, with the process that left (`agentId`) when one did. */
  readonly stopCalls: (WorkloadRef & { agentId?: string })[] = [];
  /** Every `remove`, with its options. */
  readonly removeCalls: (WorkloadRef & { agentId?: string; force?: true })[] = [];
  /** Every `forget`. */
  readonly forgetCalls: WorkloadRef[] = [];
  readonly transports: {
    workload: Workload;
    spec: AgentRuntimeSpec;
    args: string[];
    transport: FakeTransport;
  }[] = [];
  /** The live workloads by owner id: `ensure` adds, `remove` deletes, `stop` marks stopped. */
  readonly workloads = new Map<string, { workload: Workload; running: boolean }>();
  /** What `baseEnv` answers (a copy each time); none by default. */
  base: Record<string, string> = {};
  /** What `probeHarness` answers; a version by default. */
  probe: ProbeResult = { ok: true, version: "0.0.0-fake" };
  checks: RunnerCheck[] = [];
  /** Every `runAsAgent`, with its command and env. */
  readonly agentRuns: { workload: Workload; cmd: string[]; env: Record<string, string> }[] = [];
  /** What `runAsAgent` answers; undefined: exit 0 naming the server it was asked about, as `bwn` does for this server. */
  agentRun: RunResult | undefined;
  /** What `probeServer` answers, or throws (a probe that couldn't run). */
  serverProbe: ServerProbe | Error = "match";
  /** The next transport's options (exit on stdin EOF, a scripted peer); applied to each `transport` call. */
  transportOptions: ConstructorParameters<typeof FakeTransport>[0] = {};
  /** When set, the harness runs through it instead of a FakeTransport (a real fake binary over `localTransport`). */
  transportFactory: TransportFactory | undefined;
  /** When set, `ensure` throws it (after recording the call). */
  ensureError: Error | undefined;
  /**
   * When set, `stop` answers with it instead of the default (a Docker workload: stopped if it ran; a Host one: nothing
   * journaled); a throw is a failed stop.
   */
  onStop: ((owner: WorkloadRef, agentId?: string) => Promise<StopResult>) | undefined;
  /** When set, `remove` answers with it instead of the default (removed if there was one); a throw is a failed remove. */
  onRemove:
    | ((owner: WorkloadRef, o: { agentId?: string; force?: true }) => Promise<StopResult>)
    | undefined;
  /** The process tree `snapshot` answers (the isolation tracks processes only when set, as Host does). */
  snapshot?: (harnessPid: number) => Promise<ProcessTree>;
  /** The runner's browser, when a test gives it one (none by default). */
  browser?: RunnerBrowser;

  constructor(
    readonly kind: "host" | "docker",
    capabilities?: Partial<IsolationCapabilities>,
    o: { snapshot?: (harnessPid: number) => Promise<ProcessTree> } = {},
  ) {
    this.capabilities = { ...CAPABILITIES[kind], ...capabilities };
    if (o.snapshot) this.snapshot = o.snapshot;
  }

  /** As the real isolations lay them out: Docker's home, and Host's mount point under a fake home. */
  paths(ownerRef: string) {
    if (this.kind === "docker")
      return {
        cwd: "/home/agent",
        driveRoot: "/home/agent/brownie",
        bwn: "/usr/local/bin/bwn",
        home: "/home/agent",
      };
    const driveRoot = `/fake/${ownerRef}/brownie`;
    return {
      cwd: `${driveRoot}/agents/${ownerRef}`,
      driveRoot,
      bwn: "/fake/bin/bwn",
      home: `/fake/${ownerRef}/home`,
    };
  }

  async ensure(w: WorkloadSpec, signal: AbortSignal) {
    signal.throwIfAborted();
    this.ensureCalls.push(w);
    if (this.ensureError) throw this.ensureError;
    const existing = this.workloads.get(w.ownerId);
    const workload: Workload = existing?.workload ?? {
      ownerId: w.ownerId,
      ownerRef: w.ownerRef,
      cwd: this.paths(w.ownerRef).cwd,
      driveRoot: this.paths(w.ownerRef).driveRoot,
      home: `/fake/${w.ownerRef}/home`,
      ...(this.kind === "docker" ? { containerId: `fake-${randomUUID()}` } : {}),
    };
    this.workloads.set(w.ownerId, { workload, running: true });
    return workload;
  }
  transport(workload: Workload, spec: AgentRuntimeSpec, args: string[]): Transport {
    if (this.transportFactory) return this.transportFactory(spec, args);
    const transport = new FakeTransport(this.transportOptions);
    this.transports.push({ workload, spec, args, transport });
    return transport;
  }
  async stop(owner: WorkloadRef, agentId?: string): Promise<StopResult> {
    this.stopCalls.push({ ...owner, ...(agentId !== undefined ? { agentId } : {}) });
    if (this.onStop) return this.onStop(owner, agentId);
    const entry = this.workloads.get(owner.ownerId);
    if (!entry) return undefined;
    const ran = entry.running;
    entry.running = false;
    return this.kind === "docker" && ran ? { container: "stopped" } : undefined;
  }
  async remove(
    owner: WorkloadRef,
    o: { agentId?: string; force?: true } = {},
  ): Promise<StopResult> {
    this.removeCalls.push({ ...owner, ...o });
    if (this.onRemove) return this.onRemove(owner, o);
    const had = this.workloads.delete(owner.ownerId);
    return this.kind === "docker" && had ? { container: "removed" } : undefined;
  }
  async runAsAgent(workload: Workload, cmd: string[], o: { env: Record<string, string> }) {
    this.agentRuns.push({ workload, cmd, env: o.env });
    return this.agentRun ?? { code: 0, stdout: `ok ${cmd.at(-1) ?? ""}\n`, stderr: "" };
  }
  async probeServer(): Promise<ServerProbe> {
    if (this.serverProbe instanceof Error) throw this.serverProbe;
    return this.serverProbe;
  }
  forget(owner: WorkloadRef): void {
    this.forgetCalls.push(owner);
  }
  dispose(): void {
    this.disposed++;
  }
  async list(): Promise<WorkloadInfo[]> {
    return [...this.workloads.values()].map(({ workload, running }) => ({
      ownerId: workload.ownerId,
      ownerRef: workload.ownerRef,
      listedId: workload.containerId ?? workload.ownerId,
      running,
      complete: true as const,
    }));
  }
  baseEnv() {
    return { ...this.base };
  }
  async probeHarness(_h: HarnessId, _image?: string) {
    return this.probe;
  }
  async check() {
    return this.checks;
  }
}

export class FakeRunner implements Runner {
  constructor(
    readonly id: string,
    readonly name: string,
    readonly connection: FakeConnection,
    readonly isolation: FakeIsolation,
  ) {}
}

/**
 * A runner for tests: This machine with the given isolation, recording workload calls and handing out fake-harness
 * transports. The browser stays absent until PR7 gives `RunnerBrowser` a shape.
 */
export function createFakeRunner(o: {
  isolation: "host" | "docker";
  capabilities?: Partial<IsolationCapabilities>;
  id?: string;
  name?: string;
  connection?: ConstructorParameters<typeof FakeConnection>[0];
  /** The process tree the isolation journals (it tracks processes, as Host does, only when given). */
  snapshot?: (harnessPid: number) => Promise<ProcessTree>;
}): FakeRunner {
  return new FakeRunner(
    o.id ?? randomUUID(),
    o.name ?? (o.isolation === "host" ? "This machine (Host)" : "This machine (Docker)"),
    new FakeConnection(o.connection),
    new FakeIsolation(o.isolation, o.capabilities, o.snapshot ? { snapshot: o.snapshot } : {}),
  );
}
