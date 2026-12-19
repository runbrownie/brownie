import { AGENT_USER, SECURITY_OPT } from "../runners/isolation/docker/container-spec.ts";
import type { ContainerCreateOptions, DockerClient } from "../runtime/docker/client.ts";

/** The throwaway's only writable folder: its `HOME` and `CODEX_HOME`, in memory, the agent user's alone. */
export const THROWAWAY_HOME = "/run/throwaway";
/**
 * The PATH a throwaway runs with: system folders only, never the image's (it starts with folders an agent can write
 * in its home, and a throwaway shares no home, but nothing it runs is looked up anywhere else).
 */
export const THROWAWAY_PATH = "PATH=/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/**
 * One short harness call on this machine, in a container of the base image (runners spec §12.3): the §8.2 hardening
 * (the agent user, no capabilities, no new privileges, a read-only root), a tmpfs `HOME`, and no drive: no bind, no
 * volume, and only Docker's default bridge, never the drive's network, so it reaches the internet and nothing of
 * Brownie's. Its input comes on stdin, never in env (an inspect shows env), and its result on stdout. The container is
 * removed after it exits or times out (`"timeout"`). `cmd` names its programs by absolute path.
 */
export async function runThrowaway(
  docker: DockerClient,
  i: {
    image: string;
    cmd: string[];
    env?: string[];
    stdin?: string;
    timeoutMs: number;
    log?: { warn(o: object, msg: string): void };
  },
): Promise<{ code: number | null; stdout: string } | "timeout"> {
  const opts: ContainerCreateOptions = {
    Image: i.image,
    Cmd: i.cmd,
    User: AGENT_USER,
    WorkingDir: THROWAWAY_HOME,
    Env: [THROWAWAY_PATH, `HOME=${THROWAWAY_HOME}`, ...(i.env ?? [])],
    Labels: { "io.brownie.throwaway": "1" },
    HostConfig: {
      CapDrop: ["ALL"],
      SecurityOpt: SECURITY_OPT,
      ReadonlyRootfs: true,
      NetworkMode: "bridge",
      Tmpfs: { [THROWAWAY_HOME]: "rw,nosuid,nodev,size=16m,mode=0700,uid=1000,gid=1000" },
      PidsLimit: 256,
      AutoRemove: false,
    },
  };
  return docker.runToExit(opts, i.timeoutMs, {
    ...(i.stdin !== undefined ? { stdin: i.stdin } : {}),
    onRemoveError: (err) => i.log?.warn({ err }, "removing a throwaway container failed"),
  });
}
