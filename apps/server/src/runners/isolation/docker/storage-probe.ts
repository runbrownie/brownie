import { LABEL_THROWAWAY } from "../../../harnesses/throwaway.ts";
import type { ContainerCreateOptions, DockerClient } from "../../../runtime/docker/client.ts";
import type { RunnerConnection } from "../../types.ts";
import { LABEL_SERVER, ROOT_EXEC_ENV, SECURITY_OPT } from "./container-spec.ts";
import { PROBE_MS, probeContainerName, removeLeftover } from "./server-probe.ts";

/** The storage roots besides Docker's own (`DockerRootDir`): containerd's and Sysbox's (runners spec §13.3, check 5). */
export const OTHER_STORAGE_ROOTS = ["/var/lib/containerd", "/var/lib/sysbox"];
/** Who the helper is: `nobody`, an unprivileged user that owns nothing on the host, so it sees what others see. */
export const NOBODY = "65534:65534";
/** Where the helper sees the roots: `/check/<n>`, the n-th root it was given. */
const CHECK_DIR = "/check";
/** The helper's script: each folder it can traverse (search permission, as `nobody`), one per line. */
export const STORAGE_SCRIPT = 'for d in "$@"; do if test -x "$d"; then echo "$d"; fi; done';

/**
 * The storage helper's create options: `nobody` in the given image, no capabilities, no new privileges, a read-only
 * root, no network, the fixed system PATH, and each root bound read-only on its own (never the mounts under it).
 */
export function storageProbeSpec(i: {
  name: string;
  image: string;
  serverId: string;
  roots: string[];
}): ContainerCreateOptions {
  return {
    name: i.name,
    Image: i.image,
    User: NOBODY,
    WorkingDir: "/",
    Entrypoint: ["/bin/sh", "-c", STORAGE_SCRIPT, "sh"],
    Cmd: i.roots.map((_, n) => `${CHECK_DIR}/${n}`),
    Env: [...ROOT_EXEC_ENV],
    Labels: { [LABEL_THROWAWAY]: "1", [LABEL_SERVER]: i.serverId },
    HostConfig: {
      CapDrop: ["ALL"],
      SecurityOpt: SECURITY_OPT,
      ReadonlyRootfs: true,
      NetworkMode: "none",
      PidsLimit: 64,
      LogConfig: { Type: "none", Config: {} },
      AutoRemove: false,
      // A bind mount, unlike `Binds`, never creates a missing source on the host; each root is checked first.
      Mounts: i.roots.map((root, n) => ({
        Type: "bind" as const,
        Source: root,
        Target: `${CHECK_DIR}/${n}`,
        ReadOnly: true,
        // Docker refuses a private bind of its own root; a slave one sees nothing the helper could change.
        BindOptions: { Propagation: "rslave", NonRecursive: true } as { Propagation: "rslave" },
      })),
    },
  };
}

/**
 * The storage roots others can traverse (runners spec §13.3, "Docker's storage is private"): `DockerRootDir` from
 * `docker info`, containerd's and Sysbox's. Each one the machine has (`/usr/bin/test -d` through the Connection) is
 * bound into a helper container that tries to traverse it as `nobody`; the helper is removed after. Throws when the
 * probe couldn't run.
 */
export async function probeStorage(
  docker: DockerClient,
  connection: Pick<RunnerConnection, "run">,
  i: {
    serverId: string;
    sid6: string;
    prefix: string;
    image: string;
    ensureImage: (image: string, signal: AbortSignal) => Promise<void>;
  },
): Promise<string[]> {
  const { rootDir } = await docker.info();
  const roots: string[] = [];
  for (const root of [rootDir, ...OTHER_STORAGE_ROOTS]) {
    if (!root.startsWith("/") || roots.includes(root)) continue;
    const r = await connection.run(["/usr/bin/test", "-d", root], { timeoutMs: 5_000 });
    if (r.code === 0) roots.push(root);
  }
  if (!roots.length) return [];
  await i.ensureImage(i.image, AbortSignal.timeout(5 * 60_000));
  const name = probeContainerName(i.sid6, i.prefix, "storage");
  await removeLeftover(docker, name);
  const r = await docker.runToExit(
    storageProbeSpec({ name, image: i.image, serverId: i.serverId, roots }),
    PROBE_MS,
  );
  if (r === "timeout" || r.code !== 0)
    throw new Error(
      `The storage probe failed (${r === "timeout" ? "timed out" : `exit ${r.code}`}).`,
    );
  const open = new Set(r.stdout.split("\n").filter(Boolean));
  return roots.filter((_, n) => open.has(`${CHECK_DIR}/${n}`));
}
