import type { Agent } from "node:http";
import { PassThrough, type Readable, type Writable } from "node:stream";
import Docker, { type ContainerCreateOptions } from "dockerode";

// The only dockerode import outside tests (spec §4): everything else talks to Docker through `DockerClient`.
export type { ContainerCreateOptions };

export interface ContainerInfo {
  id: string;
  running: boolean;
  labels: Record<string, string>;
}

/** One hijacked exec (spec §11.3): stdin is the raw stream, stdout/stderr are demultiplexed. */
export interface ExecStream {
  /** NDJSON goes here. */
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  /** Half-closes the stream: Claude sees stdin EOF (V2). */
  closeStdin(): void;
  /** Resolves when the stream ends, with the exec's `ExitCode` (null when Docker can't tell). */
  readonly exit: Promise<number | null>;
}

/**
 * A container's own process with its stdio attached as streams (a throwaway that talks while it runs): `exit` resolves
 * with the container's exit code (null when Docker can't tell, or it was killed before it answered) once the process
 * is gone and the last of stdout and stderr is out (bounded).
 */
export interface AttachedRun extends ExecStream {
  /** The container's id: a short exec in it while it runs (a file it wrote), then its removal. */
  readonly id: string;
  /** SIGKILLs the container's process; `exit` then resolves. One already stopped or gone is fine. */
  kill(): Promise<void>;
}

export interface DockerClient {
  /** The local image id, undefined when the image isn't present. */
  imageId(ref: string): Promise<string | undefined>;
  /** Rejects with the registry's error verbatim. */
  pull(ref: string, signal: AbortSignal): Promise<void>;
  imageLabel(ref: string, label: string): Promise<string | undefined>;
  /** The container with exactly this name, running or not. */
  findContainer(name: string): Promise<ContainerInfo | undefined>;
  listByLabel(label: string): Promise<ContainerInfo[]>;
  /** Every container, running or not, that mounts this volume (a volume in use can't be removed). */
  listByVolume(volume: string): Promise<ContainerInfo[]>;
  create(opts: ContainerCreateOptions): Promise<string>;
  start(id: string): Promise<void>;
  stop(id: string, t: number): Promise<void>;
  /** `force` kills a running container first (the last resort of spec §9.6). */
  remove(id: string, opts?: { force?: boolean }): Promise<void>;
  /** A short exec, collected. `stdin` is written to the exec's stdin, which is then closed (a token into a sidecar). */
  execRun(
    id: string,
    o: { cmd: string[]; user: string; env?: string[]; stdin?: string },
  ): Promise<{ code: number; stdout: string }>;
  execStream(
    id: string,
    o: { cmd: string[]; user: string; workdir: string; env: string[] },
  ): Promise<ExecStream>;
  /**
   * Creates a container and runs its own process with stdin, stdout and stderr attached as streams (stdout and stderr
   * demultiplexed), attached before the start so nothing is lost, and never read from its logs. Closing stdin is the
   * process's EOF. `signal` aborting kills it (before the start: rejects with its reason, and nothing is left). The
   * container is never removed here: the caller reads what it needs from it while it runs, then removes it
   * (`remove(id, { force: true })`). A failed attach or start removes it and rejects.
   */
  runAttached(opts: ContainerCreateOptions, o?: { signal?: AbortSignal }): Promise<AttachedRun>;
  /** An exec started and left running in the container (nothing attached, never waited for): the relay's listeners. */
  execDetached(id: string, o: { cmd: string[]; user: string; env?: string[] }): Promise<void>;
  logsTail(id: string, n: number): Promise<string>;
  /** Creates the network when missing (inter-container traffic off when `iccOff`); never recreates an existing one. */
  ensureNetwork(name: string, opts: { iccOff: boolean }): Promise<void>;
  /** Joins a container to one more network, with the aliases it answers to there (the relay's second network). */
  networkConnect(
    containerId: string,
    network: string,
    opts?: { aliases?: string[] },
  ): Promise<void>;
  /** Takes a container off a network (by force); one that isn't on it, or a missing network, is fine. */
  networkDisconnect(containerId: string, network: string): Promise<void>;
  /** The networks a container is on, by name, each with the container's IPv4 address there ("" until it runs). */
  containerNetworks(id: string): Promise<Record<string, string>>;
  /** The host port published for a container port (from inspect `NetworkSettings.Ports`), read after each start. */
  hostPort(containerId: string, containerPort: "9410/tcp"): Promise<number | undefined>;
  /**
   * Whether the daemon is rootless (`SecurityOptions` contains `name=rootless`), the runtimes it lists (`Runtimes`),
   * and its storage root (`DockerRootDir`, "" when it gives none).
   */
  info(): Promise<{ rootless: boolean; runtimes: string[]; rootDir: string }>;
  /** A container's main pid on the daemon's machine (inspect `State.Pid`); 0 when it isn't running. */
  containerPid(id: string): Promise<number>;
  /**
   * A container's user namespace maps (`uid_map`, `gid_map`) read with a root exec inside it, relative to the daemon's
   * ids; the identity map (`0 0 4294967295`) for a container with no user namespace of its own. Only where the
   * daemon's `/proc` can't be read from the machine (Docker's VM on macOS, which has no Docker inside): anywhere else a
   * root inside the container could answer for it, and the maps are read from the machine at `/proc/<pid>`.
   */
  idMapsInContainer(id: string): Promise<{ uidMap: string; gidMap: string }>;
  /** Creates a volume with these labels; an existing volume of that name is left as it is. */
  volumeCreate(name: string, labels: Record<string, string>): Promise<void>;
  /** Removes a volume; a missing one is fine. */
  volumeRemove(name: string): Promise<void>;
  /** The volume's labels, or undefined when there is none of that name. */
  volumeInspect(
    name: string,
  ): Promise<{ name: string; labels: Record<string, string> } | undefined>;
  /** Every volume carrying the label (any value). */
  listVolumesByLabel(label: string): Promise<{ name: string; labels: Record<string, string> }[]>;
  /** Each volume's size in bytes, from the daemon's disk usage (`GET /system/df?type=volume`). */
  volumeSizes(): Promise<Map<string, number>>;
  /**
   * Creates a bridge network with these labels; an existing one of that name is left as it is. `internal` cuts it off
   * from everything outside it: its containers reach each other and nothing else. `subnet` is its IPv4 range (else
   * Docker's default pools pick one), and `options` its driver options (the bridge's name, ICC). A subnet that
   * overlaps another network's fails with Docker's error (`isSubnetOverlap`).
   */
  networkCreate(
    name: string,
    opts: {
      labels: Record<string, string>;
      internal?: boolean;
      subnet?: string;
      options?: Record<string, string>;
    },
  ): Promise<void>;
  /**
   * A network's `internal` flag, its IPv4 subnet ("" when it lists none) and the containers (ids) attached to it;
   * undefined when there is no such network.
   */
  networkInfo(
    name: string,
  ): Promise<{ internal: boolean; subnet: string; containerIds: string[] } | undefined>;
  /** Removes a network; a missing one is fine. */
  networkRemove(name: string): Promise<void>;
  /** Waits for the container to exit, or gives up after `timeoutMs`. */
  wait(containerId: string, timeoutMs: number): Promise<"exited" | "timeout">;
  /**
   * Runs a short-lived container to its exit and reads its stdout from the attach stream (never its logs), then removes
   * it (T-11 §6.6 helper containers). The image must be present. "timeout" when it runs past `timeoutMs`; the container
   * is removed either way. A failed
   * removal never replaces the run's result or error: it goes to `onRemoveError` (a container already gone is removed).
   * `stdin` is written to the container's stdin, which is then closed (a throwaway's input that must not be in env).
   */
  runToExit(
    opts: ContainerCreateOptions,
    timeoutMs: number,
    o?: { onRemoveError?: (err: unknown) => void; stdin?: string },
  ): Promise<{ code: number | null; stdout: string } | "timeout">;
}

/** How long `runToExit` waits, after the exit, for the attach stream to deliver the last of stdout. */
const ATTACH_DRAIN_MS = 5_000;

const statusOf = (err: unknown) => (err as { statusCode?: number } | null)?.statusCode;

/** Docker refused a network's subnet because another network (or a host route it knows) already uses part of it. */
export function isSubnetOverlap(err: unknown): boolean {
  return /overlaps with other one|pool overlaps/i.test((err as Error | null)?.message ?? "");
}

/** Splits Docker's multiplexed log/exec framing (8-byte header: stream, 0, 0, 0, size BE). */
export function demuxBuffer(buf: Buffer): { stdout: string; stderr: string; all: string } {
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  const all: Buffer[] = [];
  let i = 0;
  while (i + 8 <= buf.length) {
    const type = buf[i];
    const size = buf.readUInt32BE(i + 4);
    const chunk = buf.subarray(i + 8, i + 8 + size);
    (type === 2 ? err : out).push(chunk);
    all.push(chunk);
    i += 8 + size;
  }
  const text = (b: Buffer[]) => Buffer.concat(b).toString("utf8");
  return { stdout: text(out), stderr: text(err), all: text(all) };
}

/**
 * Docker's multiplexed framing split as it streams in (a frame may arrive in pieces): stream 2 goes to `stderr`, any
 * other to `stdout`.
 */
export function demuxInto(src: NodeJS.ReadableStream, stdout: Writable, stderr: Writable): void {
  let buf = Buffer.alloc(0);
  src.on("data", (chunk: Buffer | string) => {
    const c = Buffer.from(chunk);
    buf = buf.length ? Buffer.concat([buf, c]) : c;
    while (buf.length >= 8) {
      const size = buf.readUInt32BE(4);
      if (buf.length < 8 + size) break;
      (buf[0] === 2 ? stderr : stdout).write(buf.subarray(8, 8 + size));
      buf = buf.subarray(8 + size);
    }
  });
}

const toInfo = (c: Docker.ContainerInfo): ContainerInfo => ({
  id: c.Id,
  running: c.State === "running",
  labels: c.Labels ?? {},
});

/**
 * A Docker Engine reached only through `agent` (an SSH runner's streamlocal forward to its `docker.sock`): plain HTTP
 * on a socket path, whatever this server's own `DOCKER_HOST` says, so dockerode's defaults (an ssh:// or TLS host)
 * never replace the agent. Hijacked execs upgrade on the same agent's streams.
 */
export function dockerOverAgent(agent: Agent): DockerClient {
  return dockerodeClient(
    new Docker({
      agent,
      socketPath: "/var/run/docker.sock",
      host: undefined,
      port: undefined,
      protocol: "http",
      // dockerode hands `agent` to docker-modem, which uses it for every request; its types omit it.
    } as Docker.DockerOptions),
  );
}

/**
 * The dockerode adapter. Honours `DOCKER_HOST` through dockerode's defaults; no docker CLI on the host. `docker` is
 * for tests (a stand-in for the calls under test).
 */
export function dockerodeClient(docker: Docker = new Docker()): DockerClient {
  const exitCode = async (exec: Docker.Exec): Promise<number | null> => {
    try {
      const info = await exec.inspect();
      return typeof info.ExitCode === "number" ? info.ExitCode : null;
    } catch {
      return null;
    }
  };

  /** Whether the container is on the network, as far as Docker can tell: true when it can't be read, false when gone. */
  const mayBeOn = async (containerId: string, network: string): Promise<boolean> => {
    try {
      const info = await docker.getContainer(containerId).inspect();
      return network in (info.NetworkSettings?.Networks ?? {});
    } catch (err) {
      return statusOf(err) !== 404;
    }
  };

  return {
    async imageId(ref) {
      try {
        return (await docker.getImage(ref).inspect()).Id;
      } catch (err) {
        if (statusOf(err) === 404) return undefined;
        throw err;
      }
    },

    async pull(ref, signal) {
      signal.throwIfAborted();
      const stream: NodeJS.ReadableStream = await docker.pull(ref, { abortSignal: signal });
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          (stream as Readable).destroy?.();
          reject(signal.reason);
        };
        // An abort between the pull request and here would never fire the listener: check first.
        if (signal.aborted) return onAbort();
        signal.addEventListener("abort", onAbort, { once: true });
        docker.modem.followProgress(stream, (err: Error | null) => {
          signal.removeEventListener("abort", onAbort);
          if (signal.aborted) reject(signal.reason);
          else if (err) reject(err);
          else resolve();
        });
      });
    },

    async imageLabel(ref, label) {
      try {
        return (await docker.getImage(ref).inspect()).Config?.Labels?.[label] ?? undefined;
      } catch (err) {
        if (statusOf(err) === 404) return undefined;
        throw err;
      }
    },

    async findContainer(name) {
      // Docker's name filter matches substrings; keep the exact name only.
      const list = await docker.listContainers({ all: true, filters: { name: [name] } });
      const hit = list.find((c) => c.Names.includes(`/${name}`));
      return hit ? toInfo(hit) : undefined;
    },

    async listByLabel(label) {
      return (await docker.listContainers({ all: true, filters: { label: [label] } })).map(toInfo);
    },

    async listByVolume(volume) {
      return (await docker.listContainers({ all: true, filters: { volume: [volume] } })).map(
        toInfo,
      );
    },

    async create(opts) {
      return (await docker.createContainer(opts)).id;
    },

    async start(id) {
      try {
        await docker.getContainer(id).start();
      } catch (err) {
        if (statusOf(err) !== 304) throw err; // already started
      }
    },

    async stop(id, t) {
      try {
        await docker.getContainer(id).stop({ t });
      } catch (err) {
        const code = statusOf(err);
        if (code !== 304 && code !== 404) throw err; // already stopped / gone
      }
    },

    async remove(id, opts) {
      try {
        await docker.getContainer(id).remove({ force: opts?.force ?? false });
      } catch (err) {
        if (statusOf(err) !== 404) throw err;
      }
    },

    async execRun(id, o) {
      const withStdin = o.stdin !== undefined;
      const exec = await docker.getContainer(id).exec({
        Cmd: o.cmd,
        User: o.user,
        Env: o.env,
        AttachStdin: withStdin,
        AttachStdout: true,
        AttachStderr: true,
      });
      const stream = await exec.start({ hijack: true, stdin: withStdin });
      if (withStdin) stream.end(o.stdin);
      const chunks: Buffer[] = [];
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      stdout.on("data", (c: Buffer) => chunks.push(c));
      stderr.resume();
      docker.modem.demuxStream(stream, stdout, stderr);
      await new Promise<void>((resolve, reject) => {
        stream.on("end", resolve);
        stream.on("close", resolve);
        stream.on("error", reject);
      });
      return { code: (await exitCode(exec)) ?? -1, stdout: Buffer.concat(chunks).toString("utf8") };
    },

    async execStream(id, o) {
      const exec = await docker.getContainer(id).exec({
        Cmd: o.cmd,
        User: o.user,
        WorkingDir: o.workdir,
        Env: o.env,
        AttachStdin: true,
        AttachStdout: true,
        AttachStderr: true,
        Tty: false,
      });
      const stream = await exec.start({ hijack: true, stdin: true });
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      docker.modem.demuxStream(stream, stdout, stderr);
      const exit = new Promise<number | null>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          stdout.end();
          stderr.end();
          void exitCode(exec).then(resolve);
        };
        stream.on("end", finish);
        stream.on("close", finish);
        stream.on("error", finish);
      });
      return { stdin: stream, stdout, stderr, closeStdin: () => stream.end(), exit };
    },

    async runAttached(opts, o) {
      const signal = o?.signal;
      signal?.throwIfAborted();
      const container = await docker.createContainer({
        ...opts,
        AttachStdin: true,
        AttachStdout: true,
        AttachStderr: true,
        OpenStdin: true,
        StdinOnce: true,
        Tty: false,
      });
      let stream: NodeJS.ReadWriteStream | undefined;
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      let ended!: Promise<void>;
      try {
        stream = (await container.attach({
          stream: true,
          hijack: true,
          stdin: true,
          stdout: true,
          stderr: true,
        })) as NodeJS.ReadWriteStream;
        const s = stream;
        demuxInto(s, stdout, stderr);
        ended = new Promise<void>((resolve) => {
          s.once("end", resolve);
          s.once("close", resolve);
          s.once("error", () => resolve());
        }).then(() => {
          stdout.end();
          stderr.end();
        });
        signal?.throwIfAborted();
        await container.start();
      } catch (err) {
        (stream as { destroy?: () => void } | undefined)?.destroy?.();
        stdout.end();
        stderr.end();
        await container.remove({ force: true }).catch(() => {});
        throw err;
      }
      const input = stream;
      // A write after the process is gone must not crash the server: the caller sees `exit`.
      input.on("error", () => {});
      const kill = async () => {
        try {
          await container.kill({ signal: "SIGKILL" });
        } catch (err) {
          const code = statusOf(err);
          if (code !== 304 && code !== 404 && code !== 409) throw err; // not running / gone
        }
      };
      const onAbort = () => void kill().catch(() => {});
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
      const exit = container
        .wait()
        .then(
          (r: { StatusCode?: number }) => (typeof r.StatusCode === "number" ? r.StatusCode : null),
          () => null,
        )
        .then(async (code: number | null) => {
          signal?.removeEventListener("abort", onAbort);
          // The stream ends once the last output is out; bounded all the same.
          let timer: NodeJS.Timeout | undefined;
          await Promise.race([
            ended,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, ATTACH_DRAIN_MS);
            }),
          ]);
          clearTimeout(timer);
          (input as { destroy?: () => void }).destroy?.();
          stdout.end();
          stderr.end();
          return code;
        });
      return {
        id: container.id,
        stdin: input as unknown as Writable,
        stdout,
        stderr,
        closeStdin: () => input.end(),
        exit,
        kill,
      };
    },

    async execDetached(id, o) {
      const exec = await docker.getContainer(id).exec({
        Cmd: o.cmd,
        User: o.user,
        Env: o.env,
        AttachStdin: false,
        AttachStdout: false,
        AttachStderr: false,
      });
      await exec.start({ Detach: true });
    },

    async logsTail(id, n) {
      const buf = await docker
        .getContainer(id)
        .logs({ stdout: true, stderr: true, tail: n, follow: false });
      return demuxBuffer(Buffer.from(buf)).all; // stdout and stderr in the order they were written
    },

    async ensureNetwork(name, opts) {
      try {
        await docker.getNetwork(name).inspect();
        return;
      } catch (err) {
        if (statusOf(err) !== 404) throw err;
      }
      try {
        await docker.createNetwork({
          Name: name,
          Driver: "bridge",
          // Older daemons otherwise allow two networks of one name (a concurrent create); this makes it a 409.
          CheckDuplicate: true,
          Options: opts.iccOff ? { "com.docker.network.bridge.enable_icc": "false" } : {},
        });
      } catch (err) {
        if (statusOf(err) !== 409) throw err; // created concurrently
      }
    },

    async networkConnect(containerId, network, opts) {
      await docker.getNetwork(network).connect({
        Container: containerId,
        EndpointConfig: opts?.aliases ? { Aliases: opts.aliases } : undefined,
      });
    },

    async networkDisconnect(containerId, network) {
      try {
        await docker.getNetwork(network).disconnect({ Container: containerId, Force: true });
      } catch (err) {
        if (statusOf(err) === 404) return; // no such network or container
        // Forced, Docker answers a container that isn't on the network, or a missing network, with a 500 like any real
        // failure's: whether there was nothing to leave is read from the container, not from the message.
        if (await mayBeOn(containerId, network)) throw err;
      }
    },

    async containerNetworks(id) {
      const info = await docker.getContainer(id).inspect();
      return Object.fromEntries(
        Object.entries(info.NetworkSettings?.Networks ?? {}).map(([name, n]) => [
          name,
          n?.IPAddress ?? "",
        ]),
      );
    },

    async hostPort(containerId, containerPort) {
      const info = await docker.getContainer(containerId).inspect();
      const bound = info.NetworkSettings?.Ports?.[containerPort]?.[0]?.HostPort;
      const n = Number(bound);
      return bound && Number.isInteger(n) ? n : undefined;
    },

    async info() {
      const info = (await docker.info()) as {
        SecurityOptions?: string[];
        Runtimes?: Record<string, unknown>;
        DockerRootDir?: string;
      };
      return {
        rootless: (info.SecurityOptions ?? []).includes("name=rootless"),
        runtimes: Object.keys(info.Runtimes ?? {}),
        rootDir: info.DockerRootDir ?? "",
      };
    },

    async runToExit(opts, timeoutMs, o) {
      const withStdin = o?.stdin !== undefined;
      const container = await docker.createContainer({
        ...opts,
        AttachStdout: true,
        ...(withStdin ? { OpenStdin: true, StdinOnce: true, AttachStdin: true } : {}),
      });
      let timer: NodeJS.Timeout | undefined;
      let stream: NodeJS.ReadWriteStream | undefined;
      try {
        // Attached before the start, so nothing is lost: stdout is read from this stream, never from the container's
        // logs (a throwaway keeps none: its output may be a secret). Closing stdin is the process's EOF.
        stream = (await container.attach({
          stream: true,
          hijack: true,
          stdin: withStdin,
          stdout: true,
          stderr: false,
        })) as NodeJS.ReadWriteStream;
        const out: Buffer[] = [];
        const drained = new Promise<void>((resolve) => {
          stream?.on("data", (c: Buffer) => out.push(Buffer.from(c)));
          stream?.once("end", resolve);
          stream?.once("close", resolve);
          stream?.once("error", () => resolve());
        });
        await container.start();
        if (withStdin) stream.end(o?.stdin ?? "");
        const timeout = new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), timeoutMs);
        });
        const exited = await Promise.race([
          container.wait().then((r: { StatusCode: number }) => r.StatusCode),
          timeout,
        ]);
        if (exited === "timeout") return "timeout";
        // The stream ends once the process has exited and its last output is out; bounded all the same.
        clearTimeout(timer);
        await Promise.race([
          drained,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, ATTACH_DRAIN_MS);
          }),
        ]);
        return { code: exited, stdout: demuxBuffer(Buffer.concat(out)).stdout };
      } finally {
        clearTimeout(timer);
        (stream as { destroy?: () => void } | undefined)?.destroy?.();
        await container.remove({ force: true }).catch((err: unknown) => {
          if (statusOf(err) !== 404) o?.onRemoveError?.(err); // 404: already gone
        });
      }
    },

    async containerPid(id) {
      const info = await docker.getContainer(id).inspect();
      return info.State?.Pid ?? 0;
    },

    async idMapsInContainer(id) {
      const read = async (file: string) => {
        const r = await this.execRun(id, {
          cmd: ["/bin/cat", file],
          user: "0",
          env: ["PATH=/usr/sbin:/usr/bin:/sbin:/bin"],
        });
        if (r.code !== 0) throw new Error(`Reading ${file} in container ${id} failed.`);
        return r.stdout;
      };
      return {
        uidMap: await read("/proc/1/uid_map"),
        gidMap: await read("/proc/1/gid_map"),
      };
    },

    async volumeCreate(name, labels) {
      // Creating a volume that exists returns it unchanged (Docker's own idempotence).
      await docker.createVolume({ Name: name, Labels: labels });
    },

    async volumeRemove(name) {
      try {
        await docker.getVolume(name).remove();
      } catch (err) {
        if (statusOf(err) !== 404) throw err;
      }
    },

    async volumeInspect(name) {
      try {
        const v = await docker.getVolume(name).inspect();
        return { name: v.Name, labels: v.Labels ?? {} };
      } catch (err) {
        if (statusOf(err) === 404) return undefined;
        throw err;
      }
    },

    async listVolumesByLabel(label) {
      const r = await docker.listVolumes({ filters: { label: [label] } });
      return (r.Volumes ?? []).map((v) => ({ name: v.Name, labels: v.Labels ?? {} }));
    },

    async volumeSizes() {
      // Only the volumes' usage: dockerode's `df` takes no query, and the whole disk usage walks every image layer.
      const df = await new Promise<{
        Volumes?: { Name: string; UsageData?: { Size?: number } | null }[];
      }>((resolve, reject) =>
        docker.modem.dial(
          { path: "/system/df?type=volume", method: "GET", statusCodes: { 200: true } },
          (err: unknown, data: unknown) => (err ? reject(err) : resolve(data as never)),
        ),
      );
      const sizes = new Map<string, number>();
      for (const v of df.Volumes ?? []) {
        const size = v.UsageData?.Size;
        if (typeof size === "number" && size >= 0) sizes.set(v.Name, size);
      }
      return sizes;
    },

    async networkCreate(name, opts) {
      try {
        await docker.getNetwork(name).inspect();
        return;
      } catch (err) {
        if (statusOf(err) !== 404) throw err;
      }
      try {
        await docker.createNetwork({
          Name: name,
          Driver: "bridge",
          CheckDuplicate: true,
          Labels: opts.labels,
          ...(opts.internal ? { Internal: true } : {}),
          ...(opts.subnet
            ? { IPAM: { Driver: "default", Config: [{ Subnet: opts.subnet }] } }
            : {}),
          ...(opts.options ? { Options: opts.options } : {}),
        });
      } catch (err) {
        if (statusOf(err) !== 409) throw err; // created concurrently
      }
    },

    async networkInfo(name) {
      try {
        const info = await docker.getNetwork(name).inspect();
        const configs: { Subnet?: string }[] = info.IPAM?.Config ?? [];
        return {
          internal: info.Internal === true,
          subnet:
            configs.map((c) => c.Subnet ?? "").find((s) => /^\d+\.\d+\.\d+\.\d+\//.test(s)) ?? "",
          containerIds: Object.keys(info.Containers ?? {}),
        };
      } catch (err) {
        if (statusOf(err) === 404) return undefined;
        throw err;
      }
    },

    async networkRemove(name) {
      try {
        await docker.getNetwork(name).remove();
      } catch (err) {
        if (statusOf(err) !== 404) throw err;
      }
    },

    async wait(containerId, timeoutMs) {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), timeoutMs);
      });
      try {
        return await Promise.race([
          docker
            .getContainer(containerId)
            .wait()
            .then((): "exited" => "exited"),
          timeout,
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
