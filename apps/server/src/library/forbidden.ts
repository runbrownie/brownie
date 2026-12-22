import { realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { MSG } from "@brownie/shared";
import { FieldError } from "../errors.ts";

export interface ForbiddenContext {
  home: string;
  dockerSockets: string[];
}

export interface Forbidden {
  path: string;
  name: string;
}

/** Canonical form of a path Brownie names. A missing tail keeps its spelling under the
 *  canonical form of its deepest existing ancestor (a not-yet-created socket still compares right). */
export async function canon(p: string): Promise<string> {
  const abs = path.resolve(p);
  const tail: string[] = [];
  for (let dir = abs; ; dir = path.dirname(dir)) {
    try {
      return path.join(await realpath(dir), ...tail.reverse());
    } catch {
      if (dir === path.dirname(dir)) return abs;
      tail.push(path.basename(dir));
    }
  }
}

export const isUnder = (child: string, parent: string) =>
  child !== parent && child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);

/** The account's home from the user database, which `$HOME` can't override. */
function userDbHome(): string | undefined {
  try {
    return os.userInfo().homedir || undefined;
  } catch {
    return undefined;
  }
}

/** `/var/run/docker.sock`, `~/.docker/run/docker.sock`, and the unix path of `DOCKER_HOST` when set. */
export function dockerSocketPaths(env: NodeJS.ProcessEnv, home: string): string[] {
  const sockets = ["/var/run/docker.sock", path.join(home, ".docker/run/docker.sock")];
  const host = env.DOCKER_HOST;
  if (host?.startsWith("unix://")) sockets.push(host.slice("unix://".length));
  return sockets;
}

/** Spec §6.1: what a skill folder source may not be or contain: the host home (`$HOME` and the user-db home) and
 *  each Docker socket. */
export async function forbiddenSet(ctx: ForbiddenContext): Promise<Forbidden[]> {
  const forbidden: Forbidden[] = [];
  const forbid = async (p: string, name: string) => {
    // Both spellings: the raw path is what a mount of an unresolvable or linked path would name.
    for (const q of new Set([path.resolve(p), await canon(p)])) forbidden.push({ path: q, name });
  };
  for (const h of new Set([ctx.home, userDbHome()]))
    if (h) await forbid(h, "the host home directory");
  for (const s of ctx.dockerSockets) await forbid(s, "a Docker socket");
  return forbidden;
}

/** Spec §6.1: refuses `/`, the home and its ancestors, and a Docker socket and its ancestors. `real` is the
 *  realpath of an existing folder. */
export async function checkSkillFolder(real: string, ctx: ForbiddenContext): Promise<void> {
  if (real === path.parse(real).root) throw new FieldError("path", MSG.folderShare);
  for (const f of await forbiddenSet(ctx)) {
    if (real !== f.path && !isUnder(f.path, real)) continue;
    throw new FieldError(
      "path",
      f.name === "the host home directory" ? MSG.folderHome : MSG.folderShare,
    );
  }
}
