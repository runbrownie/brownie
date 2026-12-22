// A small git repo served over git:// from a container, for the smoke scripts: agents can't reach a host path, so they
// clone it over the network instead. The repo's files are written into a volume by a seed container that runs to its
// exit; a `git daemon` container then serves that volume read-only. The caller joins the daemon to an agent's own
// network with the alias `repo` (see `joinRepo`) and takes it off again before that agent is removed.
import type { DockerClient } from "../src/runtime/docker/client.ts";

/** The path of the one repo, under the daemon's base path. */
export const REPO_PATH = "test.git";
const GIT_PORT = 9418;
/** Absolute paths, never an image PATH. */
const ROOT_PATH_ENV = "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

export interface RepoServer {
  /** The daemon container's name and id, and the volume's name: removed by exact name. */
  name: string;
  id: string;
  volume: string;
  /** The loopback port the daemon is published on, when asked (for agents on the host). */
  port?: number;
}

/** One commit on `main` with README.md, as a bare repo at /srv/git/test.git, owned by the daemon's user. */
const SEED = [
  "set -e",
  "cd /tmp",
  "/usr/bin/git init -q -b main w",
  "cd w",
  "echo '# app' > README.md",
  "/usr/bin/git add -A",
  "/usr/bin/git -c user.name=smoke -c user.email=smoke@example.invalid -c commit.gpgsign=false commit -q -m init",
  `/usr/bin/git clone -q --bare . /srv/git/${REPO_PATH}`,
  "/bin/chown -R 1000:1000 /srv/git",
].join("\n");

/**
 * Creates the volume, seeds it and starts the daemon on the default bridge (it joins an agent's network later).
 * Everything is named `<prefix>-repo`. The image must have git (the base image does) and be present.
 */
export async function startRepo(
  docker: DockerClient,
  o: { image: string; prefix: string; publish?: boolean },
): Promise<RepoServer> {
  const name = `${o.prefix}-repo`;
  const volume = `${o.prefix}-repo`;
  await docker.volumeCreate(volume, {});
  const seeded = await docker.runToExit(
    {
      name: `${name}-seed`,
      Image: o.image,
      Entrypoint: ["/bin/sh", "-c", SEED],
      User: "0:0",
      Env: [ROOT_PATH_ENV],
      HostConfig: {
        Binds: [`${volume}:/srv/git`],
        NetworkMode: "none",
        CapDrop: ["ALL"],
        CapAdd: ["CHOWN"],
        SecurityOpt: ["no-new-privileges:true"],
      },
    },
    60_000,
  );
  if (seeded === "timeout" || seeded.code !== 0)
    throw new Error(
      `seeding the repo volume failed: ${seeded === "timeout" ? "timeout" : seeded.stdout}`,
    );
  const id = await docker.create({
    name,
    Image: o.image,
    Entrypoint: [
      "/usr/bin/git",
      "daemon",
      "--export-all",
      "--base-path=/srv/git",
      `--port=${GIT_PORT}`,
      "--reuseaddr",
      "/srv/git",
    ],
    User: "1000:1000",
    Env: [ROOT_PATH_ENV],
    ExposedPorts: { [`${GIT_PORT}/tcp`]: {} },
    HostConfig: {
      Binds: [`${volume}:/srv/git:ro`],
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges:true"],
      ReadonlyRootfs: true,
      ...(o.publish
        ? { PortBindings: { [`${GIT_PORT}/tcp`]: [{ HostIp: "127.0.0.1", HostPort: "" }] } }
        : {}),
    },
  });
  try {
    await docker.start(id);
    if (!o.publish) return { name, id, volume };
    const port = await docker.hostPort(id, `${GIT_PORT}/tcp` as never);
    if (!port) throw new Error("the repo daemon has no published port");
    return { name, id, volume, port };
  } catch (err) {
    await docker.remove(id, { force: true }).catch(() => undefined);
    throw err;
  }
}

/** Joins the daemon to an agent's network as `repo`. */
export function joinRepo(docker: DockerClient, repo: RepoServer, network: string): Promise<void> {
  return docker.networkConnect(repo.id, network, { aliases: ["repo"] });
}

/** Takes the daemon off a network; one it isn't on is fine. */
export function leaveRepo(docker: DockerClient, repo: RepoServer, network: string): Promise<void> {
  return docker.networkDisconnect(repo.id, network);
}

/** Removes the daemon and its volume by exact name (a missing one is fine). */
export async function removeRepo(docker: DockerClient, repo: RepoServer): Promise<void> {
  const c = await docker.findContainer(repo.name);
  if (c) await docker.remove(c.id, { force: true });
  await docker.volumeRemove(repo.volume);
}
