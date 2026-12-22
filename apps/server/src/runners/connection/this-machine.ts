import { type ExecFileException, execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import net from "node:net";
import type { Duplex } from "node:stream";
import { spawnTransport, type Transport } from "@brownie/harness";
import type { DockerClient } from "../../runtime/docker/client.ts";
import type { ConnectionState, RunnerConnection, RunResult, ServerEndpoint } from "../types.ts";

/** A short command's bound when the caller names none. */
const RUN_TIMEOUT_MS = 30_000;
/** A `ps -A` of a busy machine fits easily. */
const RUN_MAX_BUFFER = 16 * 1024 * 1024;
const READY: ConnectionState = { state: "ready" };

/**
 * A short command on this machine, collected: `execFile` (no shell) with the server's env and a timeout. Never throws
 * for the command's own failure: a non-zero exit is its `code`, a missing binary a null code with the error in
 * `stderr`, and a command past its timeout is killed and marked `timedOut`.
 */
export function thisMachineRun(
  cmd: string[],
  o: { stdin?: string; timeoutMs?: number } = {},
): Promise<RunResult> {
  const [file, ...args] = cmd;
  if (file === undefined) return Promise.reject(new Error("run needs a command."));
  return new Promise((resolve) => {
    const child = execFile(
      file,
      args,
      { timeout: o.timeoutMs ?? RUN_TIMEOUT_MS, maxBuffer: RUN_MAX_BUFFER, encoding: "utf8" },
      (err: ExecFileException | null, stdout, stderr) => {
        if (!err) return resolve({ code: 0, stdout, stderr });
        resolve({
          code: typeof err.code === "number" ? err.code : null,
          stdout,
          stderr: stderr || err.message,
          ...(err.killed ? { timedOut: true as const } : {}),
        });
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(o.stdin);
  });
}

/**
 * This machine (spec §5.4): `child_process`, the local Docker Engine (`DOCKER_HOST` honoured by the one
 * `dockerodeClient`) and `net.connect`. Always ready: the server runs here.
 */
export class ThisMachineConnection implements RunnerConnection {
  readonly kind = "this_machine" as const;
  readonly state = READY;
  /** The last Docker Engine check: undefined before any (Docker is used as today, lazily), false when `info()` failed. */
  private dockerReachable: boolean | undefined;

  constructor(
    private readonly d: {
      /** The one Docker client of the server (dockerode connects lazily: building it makes no call). */
      docker: DockerClient;
      /** The agent listener's port (`config.agentPort`), read live: known once the listener is bound. */
      agentPort: () => number;
    },
  ) {}

  onState(_fn: (s: ConnectionState) => void): () => void {
    return () => {};
  }

  spawn(cmd: string[], o: { env: Record<string, string>; cwd: string }): Transport {
    return spawnTransport(cmd, o);
  }

  run(cmd: string[], o?: { stdin?: string; timeoutMs?: number }): Promise<RunResult> {
    return thisMachineRun(cmd, o);
  }

  readFile(path: string): Promise<string> {
    return readFile(path, "utf8");
  }

  docker(): DockerClient | undefined {
    return this.dockerReachable === false ? undefined : this.d.docker;
  }

  /** Asks the Docker Engine (`info()`); `docker()` is undefined until a later check succeeds. True when it answered. */
  async checkDocker(): Promise<boolean> {
    try {
      await this.d.docker.info();
      this.dockerReachable = true;
    } catch {
      this.dockerReachable = false;
    }
    return this.dockerReachable;
  }

  connectTcp(host: string, port: number): Promise<Duplex> {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host, port });
      socket.once("connect", () => {
        socket.off("error", reject);
        resolve(socket);
      });
      socket.once("error", reject);
    });
  }

  serverEndpoint(): ServerEndpoint {
    return { kind: "tcp", host: "127.0.0.1", port: this.d.agentPort() };
  }

  async close(): Promise<void> {}
}
