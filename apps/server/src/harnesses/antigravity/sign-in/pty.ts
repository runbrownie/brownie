import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import {
  type PtyRun,
  startDockerPty,
  startHostPty,
} from "../../../credentials/sign-in/host-pty.ts";
import { AGY_TOKEN_FILE } from "../../../drive/layout.ts";
import {
  AGENT_USER,
  LABEL_SERVER,
  SECURITY_OPT,
} from "../../../runners/isolation/docker/container-spec.ts";
import type { DockerClient } from "../../../runtime/docker/client.ts";
import { findDockerCli } from "../../../runtime/find-executable.ts";
import {
  LABEL_THROWAWAY,
  readThrowawayFile,
  THROWAWAY_HOME,
  THROWAWAY_PATH,
} from "../../throwaway.ts";
import { AGY_LOGIN_SCRIPT } from "./script.ts";

// Spec §8, F§7. Nothing in this file logs: the PTY carries the sign-in URL, the code and the email, and the token file's
// bytes are opaque (never parsed, logged or put in an error).

/** The login PTY, and the token its HOME holds once `BWN-TOKEN yes` is printed; undefined when it can't be read. */
export type AgyLoginPty = PtyRun & { readToken(): Promise<Buffer | undefined> };

/** The most a token file may hold. */
const MAX_TOKEN_BYTES = 64 * 1024;

/** agy's own env for a headless sign-in (F§7): file token storage, no auto-update, and no key to fall back on. */
export const AGY_LOGIN_ENV = {
  AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
  AGY_ACP_FORCE_FILE_STORAGE: "1",
  AGY_CLI_DISABLE_AUTO_UPDATE: "1",
  GEMINI_API_KEY: "",
} as const;

/** `bridgeEnv` for agy: an allow-list, never the server env, so no server secret or Google key reaches the CLI. */
export function agyBridgeEnv(serverEnv: NodeJS.ProcessEnv, dir: string): Record<string, string> {
  const env: Record<string, string> = {};
  if (serverEnv.PATH) env.PATH = serverEnv.PATH;
  if (serverEnv.LANG) env.LANG = serverEnv.LANG;
  return { ...env, TERM: "xterm-256color", HOME: dir, BROWSER: "true", ...AGY_LOGIN_ENV };
}

/**
 * `dockerSetupTokenArgs` for agy: `docker run -it` of the base image, hardened as a throwaway, with a tmpfs `HOME` (and
 * `TMPDIR`), the fixed system PATH and the host's agy env, running `AGY_LOGIN_SCRIPT`. No `--rm`: the container is kept
 * past the script's status for the token read, and removed once the PTY has closed.
 */
export function dockerAgyLoginArgs(i: {
  image: string;
  bin: string;
  serverId: string;
  name: string;
}): string[] {
  return [
    "run",
    "-it",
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
    // The root fs is read-only: temp files go in the tmpfs HOME (as `containerAgyStatusRun`'s do).
    `--env=TMPDIR=${THROWAWAY_HOME}`,
    "--env=TERM=xterm-256color",
    "--env=BROWSER=true",
    ...Object.entries(AGY_LOGIN_ENV).map(([k, v]) => `--env=${k}=${v}`),
    "--entrypoint=/bin/sh",
    i.image,
    "-c",
    AGY_LOGIN_SCRIPT(i.bin),
  ];
}

/** The token file in a host HOME: a regular file, never through a link, at most `MAX_TOKEN_BYTES`. */
async function readHostToken(home: string): Promise<Buffer | undefined> {
  const file = path.join(home, ".gemini", AGY_TOKEN_FILE);
  let fh: Awaited<ReturnType<typeof open>> | undefined;
  try {
    fh = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const st = await fh.stat();
    if (!st.isFile() || st.size > MAX_TOKEN_BYTES) return undefined;
    const bytes = await fh.readFile();
    return bytes.length <= MAX_TOKEN_BYTES ? bytes : undefined;
  } catch {
    return undefined;
  } finally {
    await fh?.close().catch(() => {});
  }
}

type DockerInput = Omit<Parameters<typeof startDockerPty>[0], "dockerBin" | "args" | "docker"> & {
  docker: Pick<DockerClient, "remove" | "execRun">;
};

/**
 * Where `agy login` runs, as `startSetupTokenPty` chooses: in a throwaway of the base image when This machine (Docker)
 * is ready and has a Docker CLI, else on the host PTY in a fresh 0700 HOME. Both run `AGY_LOGIN_SCRIPT`, so the login,
 * the status and the token read share one HOME, which is gone once the PTY has closed.
 */
export async function startAgyLoginPty(d: {
  dockerReady: () => boolean;
  docker: () => Promise<DockerInput>;
  /** The host's agy (an absolute path: `AGY_LOGIN_SCRIPT` names it so) and where its HOME is made. */
  host: () =>
    | Omit<Parameters<typeof startHostPty>[0], "command" | "env">
    | Promise<Omit<Parameters<typeof startHostPty>[0], "command" | "env">>;
  /** Tests: the Docker CLI lookup. */
  findDockerCli?: () => Promise<string | undefined>;
}): Promise<AgyLoginPty> {
  const cli = d.dockerReady() ? await (d.findDockerCli ?? findDockerCli)() : undefined;
  if (cli) {
    const i = await d.docker();
    const run = await startDockerPty({
      ...i,
      dockerBin: cli,
      args: (name) => dockerAgyLoginArgs({ ...i, name }),
    });
    return {
      ...run,
      readToken: () =>
        readThrowawayFile(i.docker, run.name, `${THROWAWAY_HOME}/.gemini/${AGY_TOKEN_FILE}`, {
          bytes: "exact",
        }),
    };
  }
  const h = await d.host();
  const run = await startHostPty({
    ...h,
    command: ["/bin/sh", "-c", AGY_LOGIN_SCRIPT(h.bin)],
    env: agyBridgeEnv,
  });
  return { ...run, readToken: () => readHostToken(run.dir) };
}
