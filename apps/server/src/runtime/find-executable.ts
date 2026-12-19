import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import path from "node:path";

/** Whether `file` is a regular file this process may execute. */
async function executable(file: string): Promise<boolean> {
  try {
    if (!(await stat(file)).isFile()) return false;
    await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The absolute path of a program, looked up at call time: `bin` itself when it is a path, else each of `first`, then
 * each `PATH` entry (absolute entries only). Undefined when none is an executable file.
 */
export async function findExecutable(
  bin: string,
  o: { first?: readonly string[]; pathEnv?: string | undefined } = {},
): Promise<string | undefined> {
  if (bin.includes("/")) return (await executable(bin)) ? path.resolve(bin) : undefined;
  const dirs = (o.pathEnv ?? process.env.PATH ?? "")
    .split(path.delimiter)
    .filter((d) => path.isAbsolute(d));
  for (const file of [...(o.first ?? []), ...dirs.map((d) => path.join(d, bin))])
    if (await executable(file)) return file;
  return undefined;
}

/** Where the Docker CLI usually is; the server isn't promised one (it talks to Docker over its API). */
export const DOCKER_CLI_PATHS = ["/usr/bin/docker", "/usr/local/bin/docker"] as const;

/** The Docker CLI's absolute path (`DOCKER_CLI_PATHS`, then `PATH`), or undefined when this machine has none. */
export const findDockerCli = (pathEnv?: string): Promise<string | undefined> =>
  findExecutable("docker", { first: DOCKER_CLI_PATHS, pathEnv });
