import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import type Docker from "dockerode";
import { THROWAWAY_HOME, THROWAWAY_KEEP_SCRIPT } from "../../../harnesses/throwaway.ts";
import {
  DOCKER_FAILED_MARKER,
  DOCKER_INSIDE_ANSWER_CHECK,
} from "../../../runners/isolation/docker/agent-container.ts";
import { MOUNT_STATUS_FILE, MOUNT_TOKEN_FILE } from "../../../runners/isolation/docker/sidecar.ts";
import {
  type AttachedRun,
  type ContainerCreateOptions,
  type ContainerInfo,
  type DockerClient,
  dockerodeClient,
  type ExecStream,
} from "../client.ts";

export type Call = { op: string; args: unknown[] };

export interface HelperRun {
  delayMs?: number;
  code?: number;
  stdout?: string;
  /** Files it wrote at once, by path (an attached container's: read with `/bin/cat` while it runs). */
  files?: Record<string, string>;
  /** An attached container's output comes in pieces of this many bytes (else in one). */
  chunkBytes?: number;
}

export interface FakeContainer {
  id: string;
  name: string;
  running: boolean;
  labels: Record<string, string>;
  opts: ContainerCreateOptions;
  /** Published host ports by container port, re-rolled on every `start` (F7). */
  ports?: Record<string, number>;
  /** The networks it is on (its `NetworkMode`, its endpoints, and every `networkConnect`), each with its address. */
  networks?: Record<string, string>;
  /** Networks it is still on that were removed under it: as the daemon, it can't start until it leaves them. */
  goneNetworks?: Set<string>;
}

/**
 * A Docker daemon in memory that records every call. Containers and images are plain records. `execStream` runs the
 * exec'd command as a local child process (the claude path and its argv after the fixed wrapper script, or a
 * `node -e` script with its argv, in the exec's workdir when this machine has it, with exactly the exec's env), and every such child, plus any
 * process `track`ed into a container, dies
 * with SIGKILL when that container stops, as a real container stop kills its namespace (V8).
 */
export class FakeDockerClient implements DockerClient {
  calls: Call[] = [];
  images = new Map<string, { id: string; labels: Record<string, string> }>();
  containers = new Map<string, FakeContainer>();
  pullError: Error | undefined;
  /** The signal of every pull, in order. */
  readonly pullSignals: AbortSignal[] = [];
  /** When set, `pull` waits for it. */
  pullGate: Promise<void> | undefined;
  /** When set, every call that reaches the daemon throws it (an unreachable daemon). */
  down: Error | undefined;
  /** When set, `remove` throws it. */
  removeError: Error | undefined;
  /** When set, `stop` throws it. */
  stopError: Error | undefined;
  /** When set, `execStream` throws it (after recording the call). */
  execError: Error | undefined;
  /** What a start's answer check (`/usr/bin/true`, as the agent) answers. */
  ready: (c: FakeContainer) => boolean = () => true;
  /** Whether the entrypoint's failed-dockerd marker exists in a container (`test -f`, T-11 proxy C1). */
  dockerFailed: (c: FakeContainer) => boolean = () => false;
  /** Whether a Docker-inside container's daemon answers on its socket (the start's wait, as the agent). */
  dockerAnswers: (c: FakeContainer) => boolean = () => true;
  /** Overrides what `cat <pid file>` answers (the agent can write anything there). */
  pidFile: string | undefined;
  logs = "";
  /** Networks by name, with the options they were created with. */
  networks = new Map<
    string,
    {
      iccOff: boolean;
      labels?: Record<string, string>;
      internal?: boolean;
      subnet?: string;
      options?: Record<string, string>;
    }
  >();
  /** Subnets the daemon already routes outside Brownie's networks (another network, a VPN): a create on them overlaps. */
  foreignSubnets: string[] = [];
  /** Volumes by name, with their labels. */
  volumes = new Map<string, Record<string, string>>();
  /** What `volumeSizes` reports, by volume name. */
  volumeBytes = new Map<string, number>();
  /**
   * Each container's `uid_map` and `gid_map` as the machine reads them at `/proc/<pid>` (`hostFile`); the identity map
   * by default.
   */
  idMap: (c: FakeContainer) => string = () => "0 0 4294967295";
  /** What a root `/bin/cat` inside the container prints for its maps (`idMapsInContainer`); default `idMap`. */
  idMapInContainer?: (c: FakeContainer) => string;
  /** Each container's main pid, by id, given at its first `containerPid`. */
  private readonly pids = new Map<string, number>();
  /** The tokens written into each container's mount token file since its last start, by container id. */
  readonly tokens = new Map<string, string[]>();
  /**
   * Whether a sidecar's mount answers its status check. By default: once a token was written since the container's
   * last start (a restarted sidecar's tmpfs is empty again).
   */
  mountReady: (c: FakeContainer) => boolean = (c) => (this.tokens.get(c.id)?.length ?? 0) > 0;
  /** What `info` answers. */
  rootless = false;
  /** The runtimes `info` lists (`Runtimes` keys): a stock daemon has runc. */
  runtimes = ["runc"];
  /** `info`'s `DockerRootDir`. */
  rootDir = "/var/lib/docker";
  /** When set, `start` publishes this host port for every bound port instead of a random one (a fake CDP's port). */
  portFor: ((c: FakeContainer) => number | undefined) | undefined;
  private waiters = new Map<string, Set<() => void>>();
  private nextPort = 40000;
  /**
   * The process `runAttached` runs for a container, by its create options: a local child standing in for it (a fake
   * Codex app-server), dying with the container. Unset or undefined: the container is a `helperRun`, its stdin read to
   * the end first.
   */
  attachedProcess: ((opts: ContainerCreateOptions) => ChildProcess | undefined) | undefined;
  /** Files a container's process wrote, by container id and path: what `/bin/cat <path>` reads while it runs. */
  readonly files = new Map<string, Map<string, string>>();
  /** Ends each attached `helperRun` still running, by container id (its container stopped or removed). */
  private readonly helperKills = new Map<string, () => void>();
  /** Processes running "in" each container, by container id. */
  readonly procs = new Map<string, Set<ChildProcess>>();
  /** The process group of each process (by child), as `setsid` would have made it: a harness leads its own. */
  private readonly groups = new Map<ChildProcess, number>();
  /** Each harness exec's own pid file (`<container>\0<path>`), as the wrapper would have written it. */
  private readonly pidFiles = new Map<string, ChildProcess>();
  private seq = 0;

  private rec(op: string, ...args: unknown[]) {
    this.calls.push({ op, args });
    if (this.down) throw this.down;
  }
  ops() {
    return this.calls.map((c) => c.op);
  }
  /** Records a marker in the call log (e.g. when `prepare` ran), for ordering assertions. */
  mark(op: string) {
    this.calls.push({ op, args: [] });
  }
  private byId(id: string) {
    const c = [...this.containers.values()].find((x) => x.id === id);
    if (!c) throw Object.assign(new Error("no such container"), { statusCode: 404 });
    return c;
  }
  private toInfo(c: FakeContainer): ContainerInfo {
    return { id: c.id, running: c.running, labels: c.labels };
  }

  /**
   * A process that runs inside the container (a background `sleep` an agent left), in process group `group` when
   * given (a harness's shell shares the group its harness leads).
   */
  track(containerId: string, child: ChildProcess, group?: number) {
    if (group !== undefined) this.groups.set(child, group);
    let set = this.procs.get(containerId);
    if (!set) {
      set = new Set();
      this.procs.set(containerId, set);
    }
    set.add(child);
    child.on("exit", () => set?.delete(child));
  }
  /** Kills every child this fake started (test teardown). */
  killAll() {
    for (const set of this.procs.values()) for (const c of set) c.kill("SIGKILL");
  }
  /** The live Claude exec children of a container. */
  live(containerId: string): ChildProcess[] {
    return [...(this.procs.get(containerId) ?? [])].filter((c) => c.exitCode === null && !c.killed);
  }

  async imageId(ref: string) {
    this.rec("imageId", ref);
    return this.images.get(ref)?.id;
  }
  async pull(ref: string, _signal: AbortSignal) {
    this.rec("pull", ref);
    this.pullSignals.push(_signal);
    if (this.pullGate) await this.pullGate;
    if (this.pullError) throw this.pullError;
    this.images.set(ref, { id: "sha256:pulled", labels: {} });
  }
  async imageLabel(ref: string, label: string) {
    this.rec("imageLabel", ref, label);
    const img = this.images.get(ref) ?? [...this.images.values()].find((x) => x.id === ref);
    return img?.labels[label];
  }
  async findContainer(name: string) {
    this.rec("findContainer", name);
    const c = this.containers.get(name);
    return c && this.toInfo(c);
  }
  async listByLabel(label: string) {
    this.rec("listByLabel", label);
    return [...this.containers.values()]
      .filter((c) => hasLabel(c.labels, label))
      .map((c) => this.toInfo(c));
  }
  /** The containers that mount a volume, by their create options (`Mounts` of type volume, or a named `Binds`). */
  private usingVolume(volume: string): FakeContainer[] {
    return [...this.containers.values()].filter(
      (c) =>
        c.opts.HostConfig?.Mounts?.some((m) => m.Type === "volume" && m.Source === volume) ||
        c.opts.HostConfig?.Binds?.some((b) => b.startsWith(`${volume}:`)),
    );
  }
  async listByVolume(volume: string) {
    this.rec("listByVolume", volume);
    return this.usingVolume(volume).map((c) => this.toInfo(c));
  }
  async create(opts: ContainerCreateOptions) {
    this.rec("create", opts);
    const id = `c${++this.seq}`;
    const name = opts.name ?? id;
    // As the daemon: a name is one container's.
    if (this.containers.has(name))
      throw Object.assign(new Error(`name ${name} is already in use`), { statusCode: 409 });
    const nets = new Set([
      ...(opts.HostConfig?.NetworkMode ? [opts.HostConfig.NetworkMode] : []),
      ...Object.keys(opts.NetworkingConfig?.EndpointsConfig ?? {}),
    ]);
    this.containers.set(name, {
      id,
      name,
      running: false,
      labels: opts.Labels ?? {},
      opts,
      ports: {},
      networks: Object.fromEntries([...nets].map((n) => [n, this.addressOn(n)])),
    });
    return id;
  }
  async start(id: string) {
    this.rec("start", id);
    const c = this.byId(id);
    const gone = [...(c.goneNetworks ?? [])][0];
    if (gone) throw Object.assign(new Error(`network ${gone} not found`), { statusCode: 404 });
    if (!c.running) this.tokens.delete(id); // a new start: its tmpfs is empty
    c.running = true;
    // A new random host port per start, for every port the create options publish.
    c.ports = {};
    const fixed = this.portFor?.(c);
    for (const key of Object.keys(c.opts.HostConfig?.PortBindings ?? {}))
      c.ports[key] = fixed ?? this.nextPort++ + Math.floor(Math.random() * 1000) * 10;
  }
  async stop(id: string, t: number) {
    this.rec("stop", id, t);
    if (this.stopError) throw this.stopError;
    this.exit(id);
  }
  /** `docker restart` from outside (not recorded as a call): the tmpfs is empty again, the container runs. */
  restart(id: string) {
    this.exit(id);
    this.tokens.delete(id);
    this.byId(id).running = true;
  }
  /** The container's main process exits by itself (not recorded as a call): `wait` resolves. */
  exit(id: string) {
    this.byId(id).running = false;
    for (const c of this.procs.get(id) ?? []) c.kill("SIGKILL");
    this.helperKills.get(id)?.();
    for (const w of this.waiters.get(id) ?? []) w();
  }
  async remove(id: string, opts?: { force?: boolean }) {
    this.rec("remove", id, opts);
    if (this.removeError) throw this.removeError;
    const c = this.byId(id);
    if (c.running && !opts?.force)
      throw Object.assign(new Error("container is running"), { statusCode: 409 });
    for (const p of this.procs.get(id) ?? []) p.kill("SIGKILL");
    this.helperKills.get(id)?.();
    this.files.delete(id);
    this.containers.delete(c.name);
  }
  /** What the token write into a sidecar exits with (not 0: its mount stopped under it, and nothing is written). */
  tokenWriteCode = 0;
  /** What `bwn status --server-id` exits with in any container: 0 (this server), 2 (another) or 1 (no answer). */
  serverCheckCode = 0;
  /** What it prints; undefined: what `bwn` prints (`ok <id>` on exit 0, else nothing). */
  serverCheckStdout: string | undefined;
  /** Answers an exec before the built-in ones (an image's own script, the browser's provisioning); undefined: not it. */
  execHook:
    | ((
        c: FakeContainer,
        o: { cmd: string[]; user: string; env?: string[]; stdin?: string },
      ) => { code: number; stdout: string } | undefined)
    | undefined;
  async execRun(id: string, o: { cmd: string[]; user: string; env?: string[]; stdin?: string }) {
    this.rec("execRun", id, o);
    const c = this.byId(id);
    if (!c.running) throw Object.assign(new Error("container is not running"), { statusCode: 409 });
    const hooked = this.execHook?.(c, o);
    if (hooked) return hooked;
    // A command under `/usr/bin/timeout -s KILL <n>s` runs as itself here.
    const cmd = o.cmd[0] === "/usr/bin/timeout" ? o.cmd.slice(4) : o.cmd;
    const [bin, arg, arg2] = cmd;
    if (bin === "/bin/sh" && arg === "-c" && arg2 === `/bin/cat > ${MOUNT_TOKEN_FILE}`) {
      if (this.tokenWriteCode !== 0) return { code: this.tokenWriteCode, stdout: "" };
      this.tokens.set(id, [...(this.tokens.get(id) ?? []), o.stdin ?? ""]);
      return { code: 0, stdout: "" };
    }
    if (bin === "/usr/bin/grep" && o.cmd.at(-1) === MOUNT_STATUS_FILE)
      return { code: this.mountReady(c) ? 0 : 1, stdout: "" };
    // `bwn status --server-id <id>` as the agent (the start's server-address check): exit 0, 2 or 1.
    if (arg === "status" && arg2 === "--server-id")
      return {
        code: this.serverCheckCode,
        stdout: this.serverCheckStdout ?? bwnStatusStdout(this.serverCheckCode, cmd),
      };
    if (bin === "/usr/bin/test" && arg === "-f" && arg2 === DOCKER_FAILED_MARKER)
      return { code: this.dockerFailed(c) ? 0 : 1, stdout: "" };
    if (bin === "/bin/sh" && arg === "-c" && arg2 === DOCKER_INSIDE_ANSWER_CHECK.cmd[2])
      return { code: this.dockerFailed(c) || this.dockerAnswers(c) ? 0 : 1, stdout: "" };
    if (bin === "/bin/cat" && arg && /^\/tmp\/brownie-harness-[^/]+\.pid$/.test(arg)) {
      const claude = this.pidFiles.get(`${id}\0${arg}`);
      const live = claude && this.live(id).includes(claude) ? claude : undefined;
      return { code: 0, stdout: this.pidFile ?? `${live?.pid ?? ""}\n` };
    }
    if (bin === "/bin/rm" && arg === "-f" && arg2 === "--") {
      this.pidFiles.delete(`${id}\0${o.cmd[3]}`);
      return { code: 0, stdout: "" };
    }
    // A file the container's process wrote; one missing in a throwaway's tmpfs fails the cat.
    const written = bin === "/bin/cat" && arg ? this.files.get(id)?.get(arg) : undefined;
    if (written !== undefined) return { code: 0, stdout: written };
    if (bin === "/bin/cat" && arg?.startsWith(`${THROWAWAY_HOME}/`)) return { code: 1, stdout: "" };
    if (bin === "/bin/cat" && arg?.startsWith("/proc/")) {
      const pid = Number(arg.split("/")[2]);
      return { code: 0, stdout: this.live(id).some((p) => p.pid === pid) ? "claude\n" : "sh\n" };
    }
    // ["/bin/kill", "-TERM" | "-KILL", "--", "-<pgid>"]: every live member of the group (ESRCH, 1, when empty).
    if (bin === "/bin/kill" && (arg === "-TERM" || arg === "-KILL") && arg2 === "--") {
      const members = this.live(id).filter((p) => `-${this.groups.get(p)}` === o.cmd[3]);
      if (!members.length) return { code: 1, stdout: "" };
      for (const p of members) p.kill(arg === "-KILL" ? "SIGKILL" : "SIGTERM");
      return { code: 0, stdout: "" };
    }
    return { code: this.ready(c) ? 0 : 1, stdout: "" };
  }
  async execStream(
    id: string,
    o: { cmd: string[]; user: string; workdir: string; env: string[] },
  ): Promise<ExecStream> {
    this.rec("execStream", id, o);
    if (this.execError) throw this.execError;
    const c = this.byId(id);
    if (!c.running) throw Object.assign(new Error("container is not running"), { statusCode: 409 });
    const env = Object.fromEntries(
      o.env.map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]),
    );
    // cmd = ["/bin/sh", "-c", <wrapper>, claudeBin, ...args]: run the claude path with its argv, like the wrapper's exec.
    const [bin, ...args] = o.cmd.slice(3);
    if (!bin) throw new Error("no claude path in the exec");
    // A container's own path (its home, `/home/agent`) isn't on this machine: the child runs in the temp folder then.
    const cwd = existsSync(o.workdir) ? o.workdir : tmpdir();
    const child = spawn(bin, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    this.track(id, child, child.pid);
    const pidFile = /echo \$\$ > (\S+);/.exec(o.cmd[2] ?? "")?.[1];
    if (pidFile) this.pidFiles.set(`${id}\0${pidFile}`, child);
    const { stdin, stdout, stderr } = child;
    if (!stdin || !stdout || !stderr) throw new Error("no stdio");
    const exit = new Promise<number | null>((resolve) => {
      child.on("close", (code) => resolve(code)); // null when killed by a signal, like Docker's "can't tell"
      child.on("error", () => resolve(null));
    });
    return { stdin, stdout, stderr, closeStdin: () => stdin.end(), exit };
  }
  async runAttached(
    opts: ContainerCreateOptions,
    o?: { signal?: AbortSignal },
  ): Promise<AttachedRun> {
    this.rec("runAttached", opts);
    o?.signal?.throwIfAborted();
    const id = await this.create(opts);
    await this.start(id);
    const child = this.attachedProcess?.(opts);
    let run: AttachedRun;
    if (child) {
      this.track(id, child);
      const { stdin, stdout, stderr } = child;
      if (!stdin || !stdout || !stderr) throw new Error("no stdio");
      stdin.on("error", () => {});
      const exit = new Promise<number | null>((resolve) => {
        child.on("close", (code) => resolve(code));
        child.on("error", () => resolve(null));
      }).then((code) => {
        const c = this.containers.get(opts.name ?? id);
        if (c?.id === id) c.running = false;
        return code;
      });
      run = {
        id,
        stdin,
        stdout,
        stderr,
        closeStdin: () => stdin.end(),
        exit,
        kill: async () => {
          this.rec("kill", id);
          child.kill("SIGKILL");
        },
      };
    } else run = this.helperAttached(id, opts);
    const signal = o?.signal;
    if (signal) {
      const onAbort = () => void run.kill();
      signal.addEventListener("abort", onAbort, { once: true });
      void run.exit.then(() => signal.removeEventListener("abort", onAbort));
    }
    return run;
  }

  /** A `helperRun` behind an attached container: its stdin read to the end, then its output, then its exit. */
  private helperAttached(id: string, opts: ContainerCreateOptions): AttachedRun {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const input: Buffer[] = [];
    stdin.on("data", (c: Buffer) => input.push(c));
    let done!: (code: number | null) => void;
    const exit = new Promise<number | null>((resolve) => {
      done = resolve;
    });
    let over = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (code: number | null) => {
      if (over) return;
      over = true;
      this.helperKills.delete(id);
      clearTimeout(timer);
      stdout.end();
      stderr.end();
      const c = [...this.containers.values()].find((x) => x.id === id);
      if (c) c.running = false;
      done(code);
    };
    this.helperKills.set(id, () => finish(null));
    stdin.on("finish", () => {
      void (async () => {
        const run = (await this.helperRun?.(opts, Buffer.concat(input).toString("utf8"))) ?? {};
        if (over) return;
        if (run.files) this.files.set(id, new Map(Object.entries(run.files)));
        timer = setTimeout(() => {
          if (over) return;
          // A throwaway kept for its files (`THROWAWAY_KEEP_SCRIPT`): the mark and the code, then it runs on.
          const [, , script, , mark] = opts.Cmd ?? [];
          const keep = script === THROWAWAY_KEEP_SCRIPT;
          const out = Buffer.from(
            `${run.stdout ?? ""}${keep ? `\n${mark} ${run.code ?? 0}\n` : ""}`,
          );
          const size = run.chunkBytes ?? Math.max(out.length, 1);
          for (let at = 0; at < out.length; at += size) stdout.write(out.subarray(at, at + size));
          if (!keep) finish(run.code ?? 0);
        }, run.delayMs ?? 0);
      })();
    });
    return {
      id,
      stdin,
      stdout,
      stderr,
      closeStdin: () => stdin.end(),
      exit,
      kill: async () => {
        this.rec("kill", id);
        finish(null);
      },
    };
  }
  async logsTail(id: string, n: number) {
    this.rec("logsTail", id, n);
    return this.logs;
  }

  async ensureNetwork(name: string, opts: { iccOff: boolean }) {
    this.rec("ensureNetwork", name, opts);
    if (!this.networks.has(name)) this.networks.set(name, { iccOff: opts.iccOff });
  }
  async networkConnect(containerId: string, network: string, opts?: { aliases?: string[] }) {
    this.rec("networkConnect", containerId, network, opts);
    const c = this.byId(containerId);
    if (!this.networks.has(network))
      throw Object.assign(new Error("no such network"), { statusCode: 404 });
    // As the daemon: a container is on a network once.
    c.networks ??= {};
    if (network in c.networks)
      throw Object.assign(
        new Error(`endpoint with name ${c.name} already exists in network ${network}`),
        {
          statusCode: 403,
        },
      );
    c.networks[network] = this.addressOn(network);
  }
  async networkDisconnect(containerId: string, network: string) {
    this.rec("networkDisconnect", containerId, network);
    // Through the real client, so its handling of the daemon's refusals runs in every test that takes one off.
    await dockerodeClient(this.networkDaemon()).networkDisconnect(containerId, network);
  }
  /** The daemon's side of a forced disconnect, with its real answers: one not on the network is a 500. */
  private networkDaemon(): Docker {
    return {
      getNetwork: (network: string) => ({
        disconnect: async ({ Container: id }: { Container: string }) => {
          const c = this.byId(id);
          if (!(network in (c.networks ?? {}))) {
            const the = c.running && this.networks.has(network) ? "" : "the ";
            throw Object.assign(
              new Error(
                `(HTTP code 500) server error - container ${id} is not connected to ${the}network ${network}`,
              ),
              { statusCode: 500 },
            );
          }
          delete c.networks?.[network];
          c.goneNetworks?.delete(network);
        },
      }),
      getContainer: (id: string) => ({
        inspect: async () => {
          const networks = Object.entries(this.byId(id).networks ?? {});
          return {
            NetworkSettings: {
              Networks: Object.fromEntries(networks.map(([n, ip]) => [n, { IPAddress: ip }])),
            },
          };
        },
      }),
    } as unknown as Docker;
  }
  async containerNetworks(id: string) {
    this.rec("containerNetworks", id);
    return { ...this.byId(id).networks };
  }
  /** Each network's next address: from its subnet (after the gateway), else from a made-up /24 of its own. */
  private nextAddress = new Map<string, number>();
  private addressOn(network: string): string {
    const n = (this.nextAddress.get(network) ?? 1) + 1;
    this.nextAddress.set(network, n);
    const subnet = this.networks.get(network)?.subnet;
    if (subnet) {
      const base = (subnet.split("/")[0] ?? "").split(".").map(Number);
      return [base[0], base[1], base[2], (base[3] ?? 0) + n].join(".");
    }
    const index = [...this.networks.keys()].indexOf(network);
    return `172.31.${index < 0 ? 255 : index}.${n}`;
  }
  /** Every detached exec, by container id: what it runs. */
  detached = new Map<string, string[][]>();
  async execDetached(id: string, o: { cmd: string[]; user: string; env?: string[] }) {
    this.rec("execDetached", id, o);
    const c = this.byId(id);
    if (!c.running) throw Object.assign(new Error("container is not running"), { statusCode: 409 });
    this.detached.set(id, [...(this.detached.get(id) ?? []), o.cmd]);
  }
  async hostPort(containerId: string, containerPort: "9410/tcp") {
    this.rec("hostPort", containerId, containerPort);
    return this.byId(containerId).ports?.[containerPort];
  }
  async containerPid(id: string) {
    this.rec("containerPid", id);
    if (!this.byId(id).running) return 0;
    const pid = this.pids.get(id) ?? 4242 + this.pids.size;
    this.pids.set(id, pid);
    return pid;
  }
  async idMapsInContainer(id: string) {
    this.rec("idMapsInContainer", id);
    const c = this.byId(id);
    const map = (this.idMapInContainer ?? this.idMap)(c);
    return { uidMap: map, gidMap: map };
  }
  /** A file of the daemon's machine this fake knows: a container's `/proc/<pid>/uid_map` or `gid_map`. */
  hostFile(path: string): string | undefined {
    const m = path.match(/^\/proc\/(\d+)\/(uid|gid)_map$/);
    const id = [...this.pids].find(([, pid]) => String(pid) === m?.[1])?.[0];
    const c = id ? [...this.containers.values()].find((x) => x.id === id) : undefined;
    return c ? this.idMap(c) : undefined;
  }
  async volumeCreate(name: string, labels: Record<string, string>) {
    this.rec("volumeCreate", name, labels);
    if (!this.volumes.has(name)) this.volumes.set(name, labels);
  }
  async volumeRemove(name: string) {
    this.rec("volumeRemove", name);
    // As the daemon: a volume a container (running or stopped) mounts is in use.
    if (this.volumes.has(name) && this.usingVolume(name).length)
      throw Object.assign(new Error(`volume ${name} is in use`), { statusCode: 409 });
    this.volumes.delete(name);
  }
  async volumeInspect(name: string) {
    this.rec("volumeInspect", name);
    const labels = this.volumes.get(name);
    return labels ? { name, labels } : undefined;
  }
  async listVolumesByLabel(label: string) {
    this.rec("listVolumesByLabel", label);
    return [...this.volumes.entries()]
      .filter(([, labels]) => hasLabel(labels, label))
      .map(([name, labels]) => ({ name, labels }));
  }
  async volumeSizes() {
    this.rec("volumeSizes");
    return new Map(this.volumeBytes);
  }
  async networkCreate(
    name: string,
    opts: {
      labels: Record<string, string>;
      internal?: boolean;
      subnet?: string;
      options?: Record<string, string>;
    },
  ) {
    this.rec("networkCreate", name, opts);
    if (this.networks.has(name)) return;
    const { subnet } = opts;
    if (subnet) {
      const taken = [
        ...this.foreignSubnets,
        ...[...this.networks.values()].flatMap((n) => (n.subnet ? [n.subnet] : [])),
      ];
      if (taken.some((t) => cidrsOverlap(t, subnet)))
        throw Object.assign(
          new Error(
            "(HTTP code 403) unexpected - invalid pool request: Pool overlaps with other one on this address space",
          ),
          { statusCode: 403 },
        );
    }
    this.networks.set(name, {
      iccOff: false,
      labels: opts.labels,
      ...(opts.internal ? { internal: true } : {}),
      ...(subnet ? { subnet } : {}),
      ...(opts.options ? { options: opts.options } : {}),
    });
  }
  async networkInfo(name: string) {
    this.rec("networkInfo", name);
    const n = this.networks.get(name);
    if (!n) return undefined;
    // A network made with no subnet has the made-up /24 its addresses come from (`addressOn`).
    const index = [...this.networks.keys()].indexOf(name);
    return {
      internal: n.internal === true,
      subnet: n.subnet ?? `172.31.${index}.0/24`,
      containerIds: [...this.containers.values()]
        .filter((c) => name in (c.networks ?? {}))
        .map((c) => c.id),
    };
  }
  async networkRemove(name: string) {
    this.rec("networkRemove", name);
    // As the daemon: a network a running container is on (its own, or joined) has active endpoints.
    if (
      [...this.containers.values()].some(
        (c) => c.running && (name in (c.networks ?? {}) || c.opts.HostConfig?.NetworkMode === name),
      )
    )
      throw Object.assign(new Error(`network ${name} has active endpoints`), { statusCode: 403 });
    // A stopped container keeps its endpoint config for the removed network (a network made again is another one).
    if (this.networks.delete(name))
      for (const c of this.containers.values())
        if (name in (c.networks ?? {})) {
          c.goneNetworks ??= new Set();
          c.goneNetworks.add(name);
        }
  }
  async info() {
    this.rec("info");
    return { rootless: this.rootless, runtimes: this.runtimes, rootDir: this.rootDir };
  }
  async wait(containerId: string, timeoutMs: number): Promise<"exited" | "timeout"> {
    this.rec("wait", containerId, timeoutMs);
    if (!this.byId(containerId).running) return "exited";
    return new Promise((resolve) => {
      const set = this.waiters.get(containerId) ?? new Set<() => void>();
      this.waiters.set(containerId, set);
      const done = () => {
        clearTimeout(timer);
        set.delete(done);
        resolve("exited");
      };
      const timer = setTimeout(() => {
        set.delete(done);
        resolve("timeout");
      }, timeoutMs);
      set.add(done);
    });
  }

  /**
   * What a short-lived helper container (`runToExit`) does, by its create options and what was written to its stdin:
   * how long it runs, its exit code and its stdout. Unset: it exits 0 at once with no output.
   */
  helperRun:
    | ((opts: ContainerCreateOptions, stdin?: string) => HelperRun | Promise<HelperRun> | undefined)
    | undefined;
  async runToExit(opts: ContainerCreateOptions, timeoutMs: number, o?: { stdin?: string }) {
    this.rec("runToExit", opts, timeoutMs);
    const run = (await this.helperRun?.(opts, o?.stdin)) ?? {};
    const delayMs = run.delayMs ?? 0;
    await new Promise((resolve) => setTimeout(resolve, Math.min(delayMs, timeoutMs)));
    if (delayMs > timeoutMs) return "timeout" as const;
    const code = run.code ?? 0;
    return { code, stdout: run.stdout ?? bwnStatusStdout(code, opts.Cmd ?? []) };
  }
}

/** What `bwn status --server-id <id>` prints for its exit code: `ok <id>` on 0, else nothing (any other command: nothing). */
function bwnStatusStdout(code: number, cmd: string[]): string {
  const [, arg, arg2, id] = cmd;
  return code === 0 && arg === "status" && arg2 === "--server-id" && id ? `ok ${id}\n` : "";
}

/** The server id a test's `ContainerManager` names and labels its workloads with (sid6 `abc123`). */
export const TEST_SERVER_ID = "abc12300-0000-4000-8000-000000000001";
export const testServerId = async () => TEST_SERVER_ID;
/** The agent container's name for `ref` under `TEST_SERVER_ID`. */
export const testContainerName = (ref: string) => `brownie-abc123-${ref}`;
/** The labels an agent container of `TEST_SERVER_ID` carries for `agentId`, as `listOurs` finds them. */
export const testAgentLabels = (agentId: string) => ({
  "io.brownie.server": TEST_SERVER_ID,
  "io.brownie.agent-id": agentId,
});

/** A Docker label filter: `key` (any value) or `key=value`. */
function hasLabel(labels: Record<string, string>, filter: string): boolean {
  const eq = filter.indexOf("=");
  return eq < 0 ? filter in labels : labels[filter.slice(0, eq)] === filter.slice(eq + 1);
}

/** The adapters' image labels a `ContainerManager` under test reads (as in the real registry). */
export const testImageLabels = () => ({
  claude: "io.brownie.claude.version",
  codex: "io.brownie.codex.version",
  antigravity: "io.brownie.agy.version",
});

/** Whether two IPv4 CIDRs share an address. */
function cidrsOverlap(a: string, b: string): boolean {
  const range = (c: string) => {
    const [ip, bits] = c.split("/");
    const start = (ip ?? "").split(".").reduce((n, o) => n * 256 + Number(o), 0);
    return [start, start + 2 ** (32 - Number(bits)) - 1] as const;
  };
  const [a0, a1] = range(a);
  const [b0, b1] = range(b);
  return a0 <= b1 && b0 <= a1;
}
