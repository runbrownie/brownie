import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdtemp, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { LABEL_THROWAWAY, THROWAWAY_HOME, THROWAWAY_PATH } from "../../harnesses/throwaway.ts";
import {
  AGENT_USER,
  LABEL_SERVER,
  SECURITY_OPT,
} from "../../runners/isolation/docker/container-spec.ts";
import type { DockerClient } from "../../runtime/docker/client.ts";
import { findDockerCli } from "../../runtime/find-executable.ts";
import { ensurePrivateDir } from "../../runtime-dir.ts";
import { sid6 } from "../../settings/team-settings.ts";
import { PTY_BRIDGE } from "./pty-bridge.ts";

// Spec §5.2. Nothing in this file logs: the bridge's output can carry the sign-in URL, code and token.

export interface PtyRun {
  /** Decoded UTF-8 from the CLI's terminal. Output that arrives before the first callback is held for it. */
  onData(cb: (chunk: string) => void): void;
  write(s: string): void;
  /** Idempotent: close stdin, SIGTERM the bridge after 1 s, then SIGKILL it and the CLI's group 2 s later. */
  kill(): void;
  /** Settles once the bridge has closed and the temp dir is removed. */
  readonly exit: Promise<{ code: number | null }>;
  readonly dir: string;
}

export class PtyUnavailable extends Error {}

const DIR_PREFIX = "bwn-sign-in-";
const STALE_MS = 15 * 60_000;
const PROBE_MS = 5_000;

export function bridgeSpawnArgs(bin: string, command: string[] = [bin, "setup-token"]): string[] {
  return ["-I", "-S", "-c", PTY_BRIDGE, ...command];
}

/** An allow-list, never the server env: no server secret or Claude credential reaches the CLI. */
export function bridgeEnv(serverEnv: NodeJS.ProcessEnv, dir: string): Record<string, string> {
  const env: Record<string, string> = {};
  if (serverEnv.PATH) env.PATH = serverEnv.PATH;
  if (serverEnv.LANG) env.LANG = serverEnv.LANG;
  return {
    ...env,
    TERM: "xterm-256color",
    HOME: dir,
    CLAUDE_CONFIG_DIR: dir,
    BROWSER: "true",
    ANTHROPIC_API_KEY: "",
    ANTHROPIC_AUTH_TOKEN: "",
    CLAUDE_CODE_OAUTH_TOKEN: "",
  };
}

const killGroup = (pid: number | undefined) => {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {}
};

export async function startHostPty(d: {
  bin: string;
  /** What the bridge runs; unset: `<bin> setup-token`. */
  command?: string[];
  /** Added to the allow-listed env (the Docker CLI's `DOCKER_HOST`). */
  extraEnv?: Record<string, string>;
  /** The allow-listed env for the CLI; unset: `bridgeEnv` (Claude's). */
  env?: (serverEnv: NodeJS.ProcessEnv, dir: string) => Record<string, string>;
  serverEnv?: NodeJS.ProcessEnv;
  spawnFn?: typeof spawn;
  /** Where the attempt's temp dir is made: the server's own folder, never the shared OS temp dir. */
  parent: string;
  /** Called synchronously once the bridge has closed, just before the temp dir is removed. Errors are dropped. */
  beforeRemove?: (dir: string) => void;
}): Promise<PtyRun> {
  // Made again if a temp cleaner removed it, and checked (never a link, never another user's).
  await ensurePrivateDir(d.parent);
  const dir = await mkdtemp(path.join(d.parent, DIR_PREFIX));
  await chmod(dir, 0o700);
  // Never rejects: a dir that can't be removed is left to the boot sweep, and must not keep
  // `exit` unsettled or replace the caller's error.
  const removeDir = () => rm(dir, { recursive: true, force: true }).catch(() => {});

  let child: ReturnType<typeof spawn>;
  try {
    // inside the try: spawn throws synchronously on bad arguments (e.g. a NUL in bin)
    child = (d.spawnFn ?? spawn)("python3", bridgeSpawnArgs(d.bin, d.command), {
      env: { ...(d.env ?? bridgeEnv)(d.serverEnv ?? process.env, dir), ...d.extraEnv },
      detached: true,
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
    const started = child;
    await new Promise<void>((resolve, reject) => {
      started.once("spawn", resolve);
      started.once("error", reject);
    });
  } catch (e) {
    await removeDir();
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new PtyUnavailable();
    throw e;
  }
  child.on("error", () => {}); // a failed signal to a gone bridge is not an error
  child.stdin?.on("error", () => {}); // EPIPE once the bridge is gone

  child.stderr?.resume(); // drained and dropped, never read

  let cliPid: number | undefined;
  let pidLine = "";
  const pidPipe = child.stdio[3];
  pidPipe?.on("error", () => {});
  pidPipe?.on("data", (b: Buffer) => {
    if (cliPid !== undefined || pidLine.length > 32) return;
    pidLine += b.toString("latin1");
    const nl = pidLine.indexOf("\n");
    if (nl >= 0 && /^\d+$/.test(pidLine.slice(0, nl))) cliPid = Number(pidLine.slice(0, nl));
  });

  const decoder = new TextDecoder("utf-8", { fatal: false });
  const listeners: ((chunk: string) => void)[] = [];
  const held: string[] = [];
  const emit = (s: string) => {
    if (!s) return;
    if (listeners.length === 0) held.push(s);
    else for (const cb of listeners) cb(s);
  };
  child.stdout?.on("data", (b: Buffer) => emit(decoder.decode(b, { stream: true })));

  let closed = false;
  let killing = false;
  const timers: NodeJS.Timeout[] = [];
  const exit = new Promise<{ code: number | null }>((resolve) => {
    child.once("close", (code: number | null) => {
      closed = true;
      for (const t of timers) clearTimeout(t);
      emit(decoder.decode());
      // The bridge kills the CLI's group on every exit it controls; this covers the one it can't
      // (SIGKILL of the bridge). Done now, never later: if the CLI is still alive its group can't
      // have been reused; after a normal exit the pgid is free for only the few ms before `close`.
      killGroup(cliPid);
      try {
        d.beforeRemove?.(dir);
      } catch {}
      void removeDir().then(() => resolve({ code }));
    });
  });

  return {
    dir,
    exit,
    onData(cb) {
      listeners.push(cb);
      if (listeners.length === 1) for (const s of held.splice(0)) cb(s);
    },
    write(s) {
      if (!closed && child.stdin?.writable) child.stdin.write(s);
    },
    kill() {
      if (closed || killing) return;
      killing = true;
      child.stdin?.end();
      timers.push(
        setTimeout(() => {
          child.kill("SIGTERM");
          timers.push(
            setTimeout(() => {
              child.kill("SIGKILL");
              killGroup(cliPid);
            }, 2_000),
          );
        }, 1_000),
      );
    },
  };
}

/**
 * `docker run -it` of the base image running `<bin> setup-token` (runners spec §12.3), as a throwaway is run
 * (`runThrowaway`): the agent user, no capabilities, no new privileges, a read-only root, a tmpfs `HOME`, no logs, only
 * Docker's default bridge, and no drive (no volume, no bind). Labelled so the boot sweep removes what a crash left.
 */
export function dockerSetupTokenArgs(i: {
  image: string;
  bin: string;
  serverId: string;
  name: string;
}): string[] {
  return [
    "run",
    "-it",
    "--rm",
    "--name",
    i.name,
    `--user=${AGENT_USER}`,
    "--cap-drop=ALL",
    ...SECURITY_OPT.map((o) => `--security-opt=${o}`),
    "--read-only",
    `--tmpfs=${THROWAWAY_HOME}:rw,nosuid,nodev,size=16m,mode=0700,uid=1000,gid=1000`,
    `--workdir=${THROWAWAY_HOME}`,
    "--network=bridge",
    "--pids-limit=256",
    "--log-driver=none",
    `--label=${LABEL_THROWAWAY}=1`,
    `--label=${LABEL_SERVER}=${i.serverId}`,
    `--env=${THROWAWAY_PATH}`,
    `--env=HOME=${THROWAWAY_HOME}`,
    `--env=CLAUDE_CONFIG_DIR=${THROWAWAY_HOME}`,
    "--env=TERM=xterm-256color",
    "--env=BROWSER=true",
    i.image,
    i.bin,
    "setup-token",
  ];
}

/** What the Docker CLI is told of where Docker is, from the server's env; nothing else of it. */
const DOCKER_ENV = ["DOCKER_HOST", "DOCKER_CERT_PATH", "DOCKER_TLS_VERIFY"] as const;

/**
 * The `setup-token` PTY in a container of the base image, when This machine (Docker) is ready (runners spec §12.3):
 * the same bridge as the host's, running the Docker CLI by its absolute path. The container is removed once the bridge
 * has closed, as a killed CLI leaves it running.
 */
export async function startDockerPty(d: {
  /** The Docker CLI's absolute path (`findDockerCli`). */
  dockerBin: string;
  image: string;
  /** The Claude binary in the image. */
  bin: string;
  serverId: string;
  docker: Pick<DockerClient, "remove">;
  parent: string;
  serverEnv?: NodeJS.ProcessEnv;
  spawnFn?: typeof spawn;
  /** The `docker` argv for the container named `name`; unset: `dockerSetupTokenArgs`. */
  args?: (name: string) => string[];
}): Promise<PtyRun & { readonly name: string }> {
  const name = `brownie-${sid6(d.serverId)}-throwaway-${randomBytes(4).toString("hex")}`;
  const serverEnv = d.serverEnv ?? process.env;
  const extraEnv: Record<string, string> = {};
  for (const k of DOCKER_ENV) {
    const v = serverEnv[k];
    if (v) extraEnv[k] = v;
  }
  const run = await startHostPty({
    bin: d.dockerBin,
    command: [d.dockerBin, ...(d.args ? d.args(name) : dockerSetupTokenArgs({ ...d, name }))],
    ...(Object.keys(extraEnv).length ? { extraEnv } : {}),
    parent: d.parent,
    ...(d.serverEnv ? { serverEnv: d.serverEnv } : {}),
    ...(d.spawnFn ? { spawnFn: d.spawnFn } : {}),
  });
  const exit = run.exit.then(async (r) => {
    await d.docker.remove(name, { force: true }).catch(() => {});
    return r;
  });
  return { ...run, exit, name };
}

/**
 * Where `setup-token` runs (runners spec §12.3): in a container of the base image when This machine (Docker) is ready
 * and this machine has a Docker CLI (looked up at call time: the server talks to Docker over its API and isn't promised
 * one), else on the host PTY.
 */
export async function startSetupTokenPty(d: {
  dockerReady: () => boolean;
  docker: () => Promise<Omit<Parameters<typeof startDockerPty>[0], "dockerBin">>;
  host: () => Parameters<typeof startHostPty>[0];
  /** Tests: the Docker CLI lookup. */
  findDockerCli?: () => Promise<string | undefined>;
}): Promise<PtyRun> {
  const cli = d.dockerReady() ? await (d.findDockerCli ?? findDockerCli)() : undefined;
  if (cli) return startDockerPty({ ...(await d.docker()), dockerBin: cli });
  return startHostPty(d.host());
}

/** `python3 -I -S -c "import pty"` within 5 s. The caller caches the answer for the process. */
export function probePython(spawnFn: typeof spawn = spawn): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const child = spawnFn("python3", ["-I", "-S", "-c", "import pty"], {
      env: process.env.PATH ? { PATH: process.env.PATH } : {},
      stdio: "ignore",
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(false);
    }, PROBE_MS);
    child.once("error", () => finish(false));
    child.once("close", (code: number | null) => finish(code === 0));
  });
}

/** Boot cleanup of a crashed server's attempt dirs: real directories directly in `parent` older than 15 min
 *  (lstat, so a symlink is never followed). A missing `parent` is nothing to sweep. */
export async function sweepStaleDirs(parent: string, now: number): Promise<void> {
  let names: string[];
  try {
    names = await readdir(parent);
  } catch {
    return;
  }
  for (const name of names) {
    const p = path.join(parent, name);
    try {
      const st = await lstat(p);
      if (st.isDirectory() && now - st.mtimeMs > STALE_MS)
        await rm(p, { recursive: true, force: true });
    } catch {}
  }
}
