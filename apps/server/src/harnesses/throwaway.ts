import {
  AGENT_USER,
  LABEL_SERVER,
  SECURITY_OPT,
} from "../runners/isolation/docker/container-spec.ts";
import type { ContainerCreateOptions, DockerClient } from "../runtime/docker/client.ts";

/** The throwaway's only writable folder: its `HOME` and `CODEX_HOME`, in memory, the agent user's alone. */
export const THROWAWAY_HOME = "/run/throwaway";
/**
 * The PATH a throwaway runs with: system folders only, never the image's (it starts with folders an agent can write
 * in its home, and a throwaway shares no home, but nothing it runs is looked up anywhere else).
 */
export const THROWAWAY_PATH = "PATH=/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
/** Every throwaway carries it, with the server's id, so the boot sweep finds what a crash left. */
export const LABEL_THROWAWAY = "io.brownie.throwaway";

/**
 * One short harness call on this machine, in a container of the base image (runners spec §12.3): the §8.2 hardening
 * (the agent user, no capabilities, no new privileges, a read-only root), a tmpfs `HOME`, and no drive: no bind, no
 * volume, and only Docker's default bridge (or the one `network` it is given, a probe's), never the drive's network,
 * so it reaches the internet and nothing of Brownie's. Its input comes on stdin, never in env (an inspect shows env), and its result on stdout, read from the
 * attach stream: the container keeps no logs (its output may carry a token). The container is removed after it exits
 * or times out (`"timeout"`); one a crash left is removed at the next boot (`sweepThrowaways`). `cmd` names its programs
 * by absolute path.
 */
export async function runThrowaway(
  docker: DockerClient,
  i: {
    image: string;
    /** The server's id, labelled so only this server's boot sweep removes it. */
    serverId: string;
    cmd: string[];
    env?: string[];
    stdin?: string;
    timeoutMs: number;
    /** The one network it joins; default Docker's bridge. */
    network?: string;
    /** Its container's name (a runner check's probe); default Docker's own. */
    name?: string;
    log?: { warn(o: object, msg: string): void };
  },
): Promise<{ code: number | null; stdout: string } | "timeout"> {
  const opts: ContainerCreateOptions = {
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
  return docker.runToExit(opts, i.timeoutMs, {
    ...(i.stdin !== undefined ? { stdin: i.stdin } : {}),
    onRemoveError: (err) => i.log?.warn({ err }, "removing a throwaway container failed"),
  });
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
