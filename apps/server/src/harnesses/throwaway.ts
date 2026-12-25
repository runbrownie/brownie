import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { AsyncQueue, ProcessNotRunningError, type Transport } from "@brownie/harness";
import {
  AGENT_SYSTEM_PATH,
  AGENT_USER,
  LABEL_SERVER,
  SECURITY_OPT,
} from "../runners/isolation/docker/container-spec.ts";
import type {
  AttachedRun,
  ContainerCreateOptions,
  DockerClient,
} from "../runtime/docker/client.ts";

/** The throwaway's only writable folder: its `HOME` and `CODEX_HOME`, in memory, the agent user's alone. */
export const THROWAWAY_HOME = "/run/throwaway";
/**
 * The PATH a throwaway runs with: the agent's system PATH (the image's root-owned mise shims, so `bwn` finds Node,
 * then system folders), never the image's (it starts with folders an agent can write in its home, and a throwaway
 * shares no home, but nothing it runs is looked up anywhere else).
 */
export const THROWAWAY_PATH = AGENT_SYSTEM_PATH;
/** Every throwaway carries it, with the server's id, so the boot sweep finds what a crash left. */
export const LABEL_THROWAWAY = "io.brownie.throwaway";

/** What a throwaway is: its image, command and env, and where it may go. */
export type ThrowawayInput = {
  image: string;
  /** The server's id, labelled so only this server's boot sweep removes it. */
  serverId: string;
  cmd: string[];
  env?: string[];
  /** The one network it joins; default Docker's bridge. */
  network?: string;
  /** Its container's name (a runner check's probe, a sign-in's); default Docker's own. */
  name?: string;
};

/**
 * A throwaway's container (runners spec §12.3): the §8.2 hardening (the agent user, no capabilities, no new
 * privileges, a read-only root), a tmpfs `HOME`, and no drive: no bind, no volume, and only Docker's default bridge (or
 * the one `network` it is given, a probe's), never the drive's network, so it reaches the internet and nothing of
 * Brownie's. It keeps no logs (its output may carry a token). `cmd` names its programs by absolute path.
 */
export function throwawayOptions(i: ThrowawayInput): ContainerCreateOptions {
  return {
    ...(i.name ? { name: i.name } : {}),
    Image: i.image,
    Cmd: i.cmd,
    User: AGENT_USER,
    WorkingDir: THROWAWAY_HOME,
    Env: [THROWAWAY_PATH, `HOME=${THROWAWAY_HOME}`, ...(i.env ?? [])],
    Labels: { [LABEL_THROWAWAY]: "1", [LABEL_SERVER]: i.serverId },
    HostConfig: {
      CapDrop: ["ALL"],
      SecurityOpt: SECURITY_OPT,
      ReadonlyRootfs: true,
      NetworkMode: i.network ?? "bridge",
      Tmpfs: { [THROWAWAY_HOME]: "rw,nosuid,nodev,size=16m,mode=0700,uid=1000,gid=1000" },
      PidsLimit: 256,
      LogConfig: { Type: "none", Config: {} },
      AutoRemove: false,
    },
  };
}

type ThrowawayRun = ThrowawayInput & {
  stdin?: string;
  timeoutMs: number;
  log?: { warn(o: object, msg: string): void };
};
export type ThrowawayResult = { code: number | null; stdout: string } | "timeout";

/**
 * The script a throwaway that hands back files runs as its own process (`/bin/sh -c SCRIPT sh <mark> <cmd…>`): the
 * command, then the mark and its exit code on a line of their own on stdout, then a sleep that keeps the container, and
 * its tmpfs, until the server has read the files out and removed it.
 */
export const THROWAWAY_KEEP_SCRIPT =
  'm=$1; shift; c=0; "$@" || c=$?; printf \'\\n%s %s\\n\' "$m" "$c"; exec /usr/bin/sleep 3600';

/**
 * One short harness call on this machine, in a throwaway container of the base image (`throwawayOptions`). Its input
 * comes on stdin, never in env (an inspect shows env), and its result on stdout, read from the attach stream. The
 * container is removed after it exits or times out (`"timeout"`); one a crash left is removed at the next boot
 * (`sweepThrowaways`).
 *
 * With `files`, the container is kept past the command (`THROWAWAY_KEEP_SCRIPT`), and the files named (absolute paths
 * in its tmpfs, Codex's `auth.json`) are read out of it before it is removed, on a timeout as after the command's exit:
 * a file the command changed comes back either way. A file that can't be read is missing from `files`.
 */
export function runThrowaway(docker: DockerClient, i: ThrowawayRun): Promise<ThrowawayResult>;
export function runThrowaway(
  docker: DockerClient,
  i: ThrowawayRun & { files: string[] },
): Promise<{ result: ThrowawayResult; files: Map<string, Buffer> }>;
export async function runThrowaway(
  docker: DockerClient,
  i: ThrowawayRun & { files?: string[] },
): Promise<ThrowawayResult | { result: ThrowawayResult; files: Map<string, Buffer> }> {
  if (i.files) return runKeepingFiles(docker, { ...i, files: i.files });
  return docker.runToExit(throwawayOptions(i), i.timeoutMs, {
    ...(i.stdin !== undefined ? { stdin: i.stdin } : {}),
    onRemoveError: (err) => i.log?.warn({ err }, "removing a throwaway container failed"),
  });
}

async function runKeepingFiles(
  docker: DockerClient,
  i: ThrowawayRun & { files: string[] },
): Promise<{ result: ThrowawayResult; files: Map<string, Buffer> }> {
  // A fresh mark per run, so nothing the command prints can pass for it.
  const mark = `--brownie-done-${randomBytes(8).toString("hex")}--`;
  const run = await startThrowaway(docker, {
    ...i,
    cmd: ["/bin/sh", "-c", THROWAWAY_KEEP_SCRIPT, "sh", mark, ...i.cmd],
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    // The output so far, decoded as it comes (a character split across chunks waits for its rest), and searched for
    // the mark only where a mark not yet found could be: from the last mark's length before the old end.
    const decoder = new StringDecoder("utf8");
    let text = "";
    const done = new Promise<{ code: number | null; stdout: string }>((resolve) => {
      const at = new RegExp(`\\n${mark} (\\d+)\\n`, "g");
      run.stdout.on("data", (c: Buffer) => {
        at.lastIndex = Math.max(0, text.length - (mark.length + 16));
        text += decoder.write(c);
        const m = at.exec(text);
        if (m) resolve({ code: Number(m[1]), stdout: text.slice(0, m.index) });
      });
      // The keeper itself gone (killed, or no shell): what came out is all there is.
      void run.exit.then((code) => resolve({ code, stdout: text + decoder.end() }));
    });
    run.stderr.resume();
    if (i.stdin !== undefined) run.stdin.write(i.stdin);
    run.closeStdin();
    const result = await Promise.race([
      done,
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), i.timeoutMs);
      }),
    ]);
    clearTimeout(timer);
    const files = new Map<string, Buffer>();
    for (const f of i.files) {
      const bytes = await readThrowawayFile(docker, run.id, f);
      if (bytes) files.set(f, bytes);
    }
    return { result, files };
  } finally {
    clearTimeout(timer);
    await docker
      .remove(run.id, { force: true })
      .catch((err: unknown) => i.log?.warn({ err }, "removing a throwaway container failed"));
  }
}

/**
 * A throwaway that talks while it runs (`throwawayOptions`, through `runAttached`): its stdin, stdout and stderr are
 * streams, and a file it wrote is read with `readThrowawayFile` while it runs. The caller removes it
 * (`docker.remove(id, { force: true })`); one a crash left is removed at the next boot (`sweepThrowaways`).
 */
export function startThrowaway(
  docker: DockerClient,
  i: ThrowawayInput,
  o?: { signal?: AbortSignal },
): Promise<AttachedRun> {
  return docker.runAttached(throwawayOptions(i), o);
}

/** How long reading a file out of a running throwaway may take. */
const READ_FILE_MS = 10_000;
/** The most a file read out of a throwaway may hold. */
const MAX_FILE_BYTES = 64 * 1024;

/**
 * A file a running throwaway wrote, read as the agent user with `/bin/cat` and the throwaway's system PATH; undefined
 * when it can't be read (missing, too large, the container gone, or no answer within the bound). `bytes: "exact"`
 * reads it as base64 (`/usr/bin/base64 -w0`), so opaque bytes that aren't UTF-8 come back as they are.
 */
export async function readThrowawayFile(
  docker: Pick<DockerClient, "execRun">,
  id: string,
  file: string,
  o: { bytes?: "exact" } = {},
): Promise<Buffer | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const exact = o.bytes === "exact";
  try {
    const r = await Promise.race([
      docker.execRun(id, {
        cmd: exact ? ["/usr/bin/base64", "-w0", file] : ["/bin/cat", file],
        user: AGENT_USER,
        env: [THROWAWAY_PATH],
      }),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), READ_FILE_MS);
      }),
    ]);
    if (r?.code !== 0) return undefined;
    let bytes: Buffer;
    if (exact) {
      const text = r.stdout.trim();
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return undefined;
      bytes = Buffer.from(text, "base64");
    } else bytes = Buffer.from(r.stdout, "utf8");
    return bytes.length <= MAX_FILE_BYTES ? bytes : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

const lines = (input: Readable, queue: AsyncQueue<string>) =>
  new Promise<void>((resolve) => {
    const rl = createInterface({ input });
    rl.on("line", (l) => queue.push(l));
    rl.on("close", resolve);
    // A stream error must not crash the server; closing still lets `exit` settle.
    rl.on("error", () => rl.close());
  });

/**
 * A throwaway's own process as a harness `Transport` (one JSON line per message): `terminate` closes its stdin (the
 * app-server's EOF), `forceKill` kills the container. Removing the container stays the caller's.
 */
export function throwawayTransport(run: AttachedRun): Transport {
  const stdout = new AsyncQueue<string>();
  const stderr = new AsyncQueue<string>();
  let inputEnded = false;
  let exited = false;
  const exit = Promise.all([lines(run.stdout, stdout), lines(run.stderr, stderr), run.exit]).then(
    ([, , code]) => {
      exited = true;
      stdout.end();
      stderr.end();
      return { code, signal: null };
    },
  );
  const endInput = () => {
    if (inputEnded) return;
    inputEnded = true;
    run.closeStdin();
  };
  return {
    pid: undefined,
    async write(line) {
      if (inputEnded || exited || run.stdin.writableEnded || run.stdin.destroyed)
        throw new ProcessNotRunningError();
      await new Promise<void>((resolve, reject) =>
        run.stdin.write(`${line}\n`, (err) => (err ? reject(err) : resolve())),
      );
    },
    endInput,
    stdout,
    stderr,
    exit,
    async terminate() {
      if (exited) return false;
      endInput();
      return true;
    },
    async forceKill() {
      if (!exited) await run.kill();
    },
  };
}

/**
 * At boot, before any refresh runs: removes the throwaways a crash left (their stdin and tmpfs may hold an account
 * file), this server's only. Docker unreachable or a failed removal is logged; the next boot tries again.
 */
export async function sweepThrowaways(
  docker: DockerClient,
  serverId: string,
  log: { warn(o: object, msg: string): void },
): Promise<void> {
  let left: { id: string }[];
  try {
    left = (await docker.listByLabel(LABEL_THROWAWAY)).filter(
      (c) => c.labels[LABEL_SERVER] === serverId,
    );
  } catch (err) {
    log.warn({ err }, "listing leftover throwaway containers failed");
    return;
  }
  for (const c of left)
    await docker
      .remove(c.id, { force: true })
      .catch((err: unknown) => log.warn({ err }, "removing a leftover throwaway container failed"));
}
