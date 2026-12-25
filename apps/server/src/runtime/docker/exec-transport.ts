import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import {
  type AgentRuntimeSpec,
  AsyncQueue,
  ProcessNotRunningError,
  type Transport,
  type TransportExit,
} from "@brownie/harness";
import type { HarnessId } from "@brownie/shared";
import type { AgyCustomizationKind, HomeScrubEntry } from "../../harnesses/types.ts";
import type { ContainerManager } from "../../runners/isolation/docker/agent-container.ts";
import { ROOT_EXEC_ENV } from "../../runners/isolation/docker/container-spec.ts";
import type { WorkspaceHosts } from "../workspace-host.ts";
import type { DockerClient, ExecStream } from "./client.ts";

/** A start refused with its own user-facing copy: its spawn error is shown as is (`refusal`). */
class StartRefused extends Error {}

/** A ref that is safe in a path and inside the wrapper's single quotes. */
const PLAIN_REF = /^[A-Za-z0-9_-]+$/;
/**
 * Each process's own pid file (B1: a workspace's container runs several processes). Lives in the container's own
 * `/tmp`: `/run/brownie` is root-owned and not writable by `agent` (V4). Throws on a ref that isn't plain.
 */
export const harnessPidFile = (ref: string): string => {
  if (!PLAIN_REF.test(ref)) throw new Error("Not a plain ref for a pid file.");
  return `/tmp/brownie-harness-${ref}.pid`;
};
/**
 * A fixed script (spec §11.3): the harness path and its arguments are argv entries (`$0`, `$@`), never interpolated;
 * the pid file path comes from `harnessPidFile`. The harness runs in a new session, so it leads a process group its
 * shells share, and the pid is written from inside that session. The outer `sh` forks `setsid`, which therefore never
 * leads a process group and never forks itself (a forked `setsid` would end the exec, and record the wrong pid).
 */
export const HARNESS_WRAPPER = (pidFile: string): string =>
  `/usr/bin/setsid /bin/sh -c 'echo $$ > ${pidFile}; exec "$0" "$@"' "$0" "$@"`;
/** The entrypoint's privilege drop (images/base/entrypoint.sh) sets these; every Docker exec sets them explicitly. */
const AGENT_HOME = "/home/agent";
const AGENT_IDENTITY_ENV = {
  HOME: AGENT_HOME,
  USER: "agent",
  LOGNAME: "agent",
  SHELL: "/bin/bash",
} as const;
/**
 * Removes each `$HOME/<path>` that exists (argv entries, never interpolated) as the agent, before the harness starts,
 * and prints each path it removed, one per line (Antigravity spec §3.1). Runs under `/bin/sh` with the fixed root-exec
 * `PATH`: `[` and `printf` are builtins and the bare `rm` is `/usr/bin/rm`, never an agent-planted one. `-L` catches a
 * dangling link; `rc` keeps an earlier `rm` failure from being hidden by a later success.
 */
export const HOME_SCRUB =
  'rc=0; for p in "$@"; do if [ -e "$HOME/$p" ] || [ -L "$HOME/$p" ]; then if rm -rf -- "$HOME/$p"; then printf \'%s\\n\' "$p"; else rc=1; fi; fi; done; exit $rc';
/** `HOME_SCRUB`'s loop without the `rm`: prints each path that exists (a joined start's check, spec §3.1). */
export const HOME_CHECK =
  'for p in "$@"; do if [ -e "$HOME/$p" ] || [ -L "$HOME/$p" ]; then printf \'%s\\n\' "$p"; fi; done';
const SCRUB_FAILED = "Could not clear the harness's user folders in the container.";
/** terminate never hangs a stop on a daemon that doesn't answer: past this it reports failure. */
export const TERMINATE_BOUND_MS = 5_000;
/** The start's verification reads the pid file and comm up to this many times, this far apart (within the bound). */
const VERIFY_TRIES = 20;
const VERIFY_RETRY_MS = 100;

/**
 * A pid above 1 of at most 10 digits, nothing else (fails closed on anything the agent could have written). Never 1:
 * `kill -- -1` would signal every process the uid may signal.
 */
export function parsePid(s: string): number | undefined {
  const t = s.trim();
  return /^(?:[2-9]|[1-9][0-9]{1,9})$/.test(t) ? Number(t) : undefined;
}

/** The exec env: the caller's env with the identity variables on top (explicit values win for those four). */
const identityEnv = (extra: Readonly<Record<string, string>> = {}): string[] =>
  Object.entries({ ...extra, ...AGENT_IDENTITY_ENV }).map(([k, v]) => `${k}=${v}`);

const lines = (input: Readable, queue: AsyncQueue<string>) =>
  new Promise<void>((resolve) => {
    const rl = createInterface({ input });
    rl.on("line", (l) => queue.push(l));
    rl.on("close", resolve);
    // A stream error must not crash the server; closing still lets `exit` settle.
    rl.on("error", () => rl.close());
  });

/**
 * The harness in the agent's container through one hijacked `docker exec -i -u <uid>:<gid> -w <workdir>` (spec §11.3).
 * Every Docker exec (the harness, the home scrub, the terminate's execs) runs as the numeric ids with the identity env.
 * Uses the workload's container (its id and the in-container harness binary), `spec.cwd` and `spec.env` (the complete
 * exec env). No container: the start fails closed, with no exec.
 */
/** The harness in a container: `TransportFactory` plus the container it execs in (the Docker workload's). */
export type DockerTransport = (
  spec: AgentRuntimeSpec,
  args: string[],
  container: { containerId: string; bin: string } | undefined,
) => Transport;

export function dockerTransport(d: {
  docker: DockerClient;
  containers: ContainerManager;
  /** The `/proc/<pid>/comm` of the process terminate may signal: the adapter's `binary.name`. */
  commOf: (harnessId: HarnessId) => string;
  /**
   * Folders under the container user's home the harness reads on its own (Codex's user-scope skills, spec §13.2),
   * emptied before every start so nothing the agent planted there persists into the next process. None: no exec.
   */
  homeScrubOf?: (harnessId: HarnessId) => readonly HomeScrubEntry[];
  /**
   * The customizations a start's scrub removed (the entries with `adds`), in the scrub list's order: told in a passive
   * notice (Antigravity spec §3.1). Not awaited; it never fails the start.
   */
  homeScrubbed?: (agentId: string, removed: { path: string; adds: AgyCustomizationKind }[]) => void;
  /**
   * The refusal a joined start gives when a customization is in the in-use home (Antigravity spec §3.1): shown to the
   * user as is. Absent: the start still fails, with SCRUB_FAILED.
   */
  customizationRefusal?: (hit: { path: string; adds: AgyCustomizationKind }) => string;
  /**
   * The workspace owner (id and ref) of an agent's process (B1): the container and its home are the owner's.
   * Absent or undefined: the agent is its own owner.
   */
  ownerOf?: (agentId: string) => { id: string; ref: string } | undefined;
  /**
   * The live processes of each workspace (B1). A process that joined a workspace another process was already live in
   * skips the home scrub: that home is in use. Absent: every start scrubs.
   */
  hosts?: Pick<WorkspaceHosts, "joined" | "othersLive" | "containerStop">;
}): DockerTransport {
  return (spec, args, container): Transport => {
    const stdout = new AsyncQueue<string>();
    const stderr = new AsyncQueue<string>();
    let settled = false;
    let inputEnded = false;
    let resolveExit!: (e: TransportExit) => void;
    const exit = new Promise<TransportExit>((r) => {
      resolveExit = r;
    });
    const settle = (e: TransportExit) => {
      if (settled) return;
      settled = true;
      stdout.end();
      stderr.end();
      resolveExit(e);
    };

    // A ref that isn't plain gets no pid file, and so no exec at all (fails closed).
    const pidFile = PLAIN_REF.test(spec.ref) ? harnessPidFile(spec.ref) : undefined;
    const scrub = d.homeScrubOf?.(spec.harness.id) ?? [];
    const owner = d.ownerOf?.(spec.agentId) ?? { id: spec.agentId, ref: spec.ref };
    /** The entries that are customizations: told when removed, and checked by a joined start (spec §3.1). */
    const told = scrub.flatMap((e) => (e.adds ? [{ path: e.path, adds: e.adds }] : []));
    /**
     * Runs `script` over the entries' paths (argv, never interpolated). `hits`: the entries whose path is exactly one of
     * its stdout lines, once each, in the entries' order; any other line is ignored (fails closed).
     */
    const homeExec = async <E extends HomeScrubEntry>(id: string, script: string, entries: E[]) => {
      const r = await d.docker.execRun(id, {
        cmd: ["/bin/sh", "-c", script, "sh", ...entries.map((e) => e.path)],
        user: d.containers.execUser(),
        env: [...ROOT_EXEC_ENV, ...identityEnv()],
      });
      const printed = new Set(r.stdout.split("\n"));
      return { ok: r.code === 0, hits: entries.filter((e) => printed.has(e.path)) };
    };
    const scrubbed = async (id: string) => {
      if (scrub.length === 0) return;
      // Only the first live process of the workspace scrubs, so a start never empties a home another process uses.
      // A joined start checks instead: a customization left there would be loaded, so it refuses (spec §3.1).
      if (d.hosts?.joined(owner.id, spec.agentId)) {
        if (told.length === 0) return;
        const r = await homeExec(id, HOME_CHECK, told);
        if (!r.ok) throw new Error(SCRUB_FAILED);
        const hit = r.hits[0];
        if (hit) {
          // No refusal copy wired: still refused, with the scrub's own failure.
          const copy = d.customizationRefusal?.(hit);
          throw copy ? new StartRefused(copy) : new Error(SCRUB_FAILED);
        }
        return;
      }
      const r = await homeExec(id, HOME_SCRUB, [...scrub]);
      if (!r.ok) throw new Error(SCRUB_FAILED);
      const removed = told.filter((e) => r.hits.some((h) => h.path === e.path));
      if (removed.length) d.homeScrubbed?.(spec.agentId, removed);
    };
    /**
     * The process group this process leads, recorded once its start is verified (see `verify`). Only with `hosts`: a
     * workspace without siblings never kills a group at exit.
     */
    let pgid: number | undefined;
    /** The exec's own exit was observed (before `settle`): verification stops. */
    let exited = false;
    /** Whether the pid file was removed before the exec, so a pid read from it after the exec is this process's own. */
    let fresh = false;
    const removeStalePidFile = async (id: string) => {
      if (!d.hosts || !pidFile) return;
      // Fails closed: a pid file that may be stale is never read for verification.
      fresh = await d.docker
        .execRun(id, {
          cmd: ["/bin/rm", "-f", "--", pidFile],
          user: d.containers.execUser(),
          env: [...ROOT_EXEC_ENV, ...identityEnv()],
        })
        .then(
          (r) => r.code === 0,
          () => false,
        );
    };
    const started: Promise<ExecStream | undefined> =
      container && pidFile
        ? scrubbed(container.containerId)
            .then(() => removeStalePidFile(container.containerId))
            .then(() =>
              d.docker.execStream(container.containerId, {
                cmd: ["/bin/sh", "-c", HARNESS_WRAPPER(pidFile), container.bin, ...args],
                user: d.containers.execUser(),
                workdir: spec.cwd,
                env: identityEnv(spec.env),
              }),
            )
            .then(
              (s) => {
                s.stdin.on("error", () => {});
                const verifying = verify();
                // On a clean exit (hibernate closes stdin) nothing else signals the group, and while a sibling keeps
                // the container up the exited harness's shells would survive: its own group is killed first.
                const groupGone = s.exit.then(async () => {
                  exited = true;
                  await verifying;
                  await killExitedGroup();
                });
                // Every line is queued before `exit` resolves (readline closes on the demuxed stream's end).
                void Promise.all([
                  lines(s.stdout, stdout),
                  lines(s.stderr, stderr),
                  s.exit,
                  groupGone,
                ]).then(([, , code]) => settle({ code, signal: null }));
                return s;
              },
              (err: unknown) => {
                settle({
                  code: null,
                  signal: null,
                  spawnError: {
                    message: err instanceof Error ? err.message : String(err),
                    ...(err instanceof StartRefused ? { refusal: true } : {}),
                  },
                });
                return undefined;
              },
            )
        : Promise.resolve().then(() => {
            settle({
              code: null,
              signal: null,
              spawnError: {
                message: container
                  ? "The agent's ref can't name a pid file."
                  : "No container was prepared for this Docker start.",
              },
            });
            return undefined;
          });

    /** Absolute binaries with the fixed root-exec `PATH`: the image's `PATH` starts with agent-writable tool dirs. */
    const run = (cmd: string[]) => {
      if (!container) throw new Error("no container");
      return d.docker.execRun(container.containerId, {
        cmd,
        user: d.containers.execUser(),
        env: [...ROOT_EXEC_ENV, ...identityEnv()],
      });
    };

    /** Runs `f` bounded by TERMINATE_BOUND_MS; false on the bound or on any error. `live()` turns false at the bound. */
    const bounded = async (f: (live: () => boolean) => Promise<boolean>): Promise<boolean> => {
      let expired = false;
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<boolean>((r) => {
        timer = setTimeout(() => {
          expired = true;
          r(false);
        }, TERMINATE_BOUND_MS);
      });
      try {
        return await Promise.race([f(() => !expired), timeout]);
      } catch {
        return false;
      } finally {
        clearTimeout(timer);
      }
    };

    /**
     * This process's own pid file, parsed strictly, if comm is the harness binary: the group the harness leads.
     * Undefined on anything else (fails closed). `live()` turns false once the bound has passed.
     */
    const harnessLeader = async (live: () => boolean): Promise<number | undefined> => {
      if (!pidFile || !live()) return undefined;
      const pid = parsePid((await run(["/bin/cat", pidFile])).stdout);
      // parsePid never returns 1; checked again here since `kill -- -1` reaches every process of the uid.
      if (!pid || pid <= 1 || !live()) return undefined;
      const comm = (await run(["/bin/cat", `/proc/${pid}/comm`])).stdout.trim();
      const expected = d.commOf(spec.harness.id);
      // Fail closed: an empty read or an empty expected name never matches.
      if (!comm || comm !== expected || !live()) return undefined;
      return pid;
    };

    /**
     * cat this process's own pid file, parse it strictly, require comm == the harness binary, then signal the process
     * group it leads (the harness and its shells, never the container) as agent. Argv only.
     * Trust boundary: the pid file and comm are agent-controlled. A forged value can only make Brownie signal a
     * group led by another harness-named `agent` process in this same container (own pid namespace, no root), which
     * the agent could signal itself; the stop then falls back as before. Each process reads only its own file.
     * `live()` turns false once the bound has passed, so a late-answering daemon gets no further exec.
     */
    const signalHarness = async (sig: "-TERM" | "-KILL", live: () => boolean): Promise<boolean> => {
      const s = await started;
      if (!s || settled || !live()) return false;
      const pid = await harnessLeader(live);
      if (!pid) return false;
      return (await run(["/bin/kill", sig, "--", `-${pid}`])).code === 0;
    };

    /**
     * Records the group the harness leads once its start is verified: the pid file (removed before the exec, so not a
     * previous process's) names a live leader whose comm is the harness. The wrapper writes the file and then execs
     * the harness, so an empty file or a `sh` comm is retried briefly. Bounded; records nothing if it can't verify.
     * Never runs at exit: once the leader is gone the comm check can't run.
     */
    const verify = async (): Promise<void> => {
      if (!d.hosts || !fresh) return;
      await bounded(async (live) => {
        for (let i = 0; i < VERIFY_TRIES && !exited && live(); i++) {
          const pid = await harnessLeader(() => live() && !exited);
          if (pid) {
            pgid = pid;
            return true;
          }
          await new Promise((r) => setTimeout(r, VERIFY_RETRY_MS));
        }
        return false;
      });
    };

    /**
     * The process exited by itself while another process of the workspace keeps the container up: SIGKILL the group
     * it led, as the agent (never root), with the fixed PATH. Without a sibling the container stop ends the shells, so
     * nothing is killed twice.
     * The group id was verified at start: after the leader exits the comm check can't run. While the group has
     * members Linux won't reuse its id, and an empty group gives ESRCH (harmless). A pid reused by a new session
     * leader within that moment is the one residual risk, bounded by the uid limit (agent-owned processes only).
     */
    const killExitedGroup = async () => {
      if (!pgid || !d.hosts?.othersLive(owner.id, spec.agentId)) return;
      const group = pgid;
      await bounded(async () => (await run(["/bin/kill", "-KILL", "--", `-${group}`])).code === 0);
    };

    return {
      // The pid inside the container means nothing on the host.
      pid: undefined,
      async write(line) {
        const s = inputEnded || settled ? undefined : await started;
        if (!s || settled || inputEnded || s.stdin.writableEnded || s.stdin.destroyed)
          throw new ProcessNotRunningError();
        return new Promise<void>((resolve, reject) =>
          s.stdin.write(`${line}\n`, (err) => (err ? reject(err) : resolve())),
        );
      },
      endInput() {
        if (inputEnded) return;
        inputEnded = true;
        void started.then((s) => s?.closeStdin());
      },
      stdout,
      stderr,
      exit,
      async terminate() {
        if (settled) return false;
        // The whole body is bounded, including waiting for the exec to start: a daemon that never answers
        // can't hang the stop (spec §9.6 escalation runs after termWaitMs).
        return bounded((live) => signalHarness("-TERM", live));
      },
      async forceKill() {
        // Exited already: the container may be running this agent's next process.
        if (settled) return;
        // SIGKILL this process's own group (same checks as terminate; bounded, failures fall through).
        await bounded((live) => signalHarness("-KILL", live));
        // Another process of the workspace runs in this container: it stays up.
        if (d.hosts?.othersLive(owner.id, spec.agentId)) return;
        // `container.stop({t: 5})`: Docker SIGTERMs tini, and the namespace goes with it (V8). The container is the
        // workspace owner's: found by its name and agent-id label. Q72: in the owner's container chain, skipped if
        // another process acquired before it ran.
        const stop = () => d.containers.stop(owner.id, owner.ref);
        await (d.hosts ? d.hosts.containerStop(owner.id, spec.agentId, stop) : stop());
      },
    };
  };
}
