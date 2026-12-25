import type { AgyCustomizationKind, HomeScrubEntry } from "../types.ts";

export type AgyCustomization = { path: string; adds: AgyCustomizationKind };

type CheckFs = {
  exists(p: string): Promise<boolean>;
  isDir(p: string): Promise<boolean>;
  /** A link is reported itself (the drive's stat is an lstat), so one to a folder is not `isDir`. */
  isLink(p: string): Promise<boolean>;
};

const FOLDERS = [".agents", ".agent", "_agents", "_agent"];
const FILES: [string, AgyCustomizationKind, "file" | "dir"][] = [
  ["hooks.json", "hooks", "file"],
  ["mcp_config.json", "MCP servers", "file"],
  ["agents", "agents", "dir"],
  ["plugins", "plugins", "dir"],
];
/** Antigravity's environment variables file. */
const ENV_FILE: AgyCustomization = { path: ".gemini/config.json", adds: "environment variables" };

/**
 * The same files under the Docker home (spec §3.1, D38): removed by the first live process's scrub, and checked by a
 * start that joins a live workspace. Built from the table the walk uses, so the two can't drift.
 */
export const AGY_HOME_SCRUB: readonly HomeScrubEntry[] = [
  ...FOLDERS.flatMap((f) => FILES.map(([name, adds]) => ({ path: `${f}/${name}`, adds }))),
  ENV_FILE,
];

const join = (dir: string, name: string) => (dir === "/" ? `/${name}` : `${dir}/${name}`);
const parent = (dir: string) => dir.slice(0, dir.lastIndexOf("/")) || "/";

/**
 * Antigravity loads hooks, MCP servers, agents and plugins from a repo's `.agents/` (and its spellings) and
 * environment variables from `.gemini/config.json`, all of which would run beside Brownie's own (spec §3.1). Walks from
 * `cwd` up to the repository root (the first folder with `.git`, or with a `.jj` that has no `.git` beside it; with
 * none, only `cwd`) and returns the first hit (a link named like a folder counts as one), its path relative to `cwd` or, above it, to the repository root.
 */
export async function findAgyCustomization(
  cwd: string,
  fs: CheckFs,
): Promise<AgyCustomization | undefined> {
  const levels: string[] = [];
  let root: string | undefined;
  for (let dir = cwd; ; dir = parent(dir)) {
    levels.push(dir);
    if ((await fs.exists(join(dir, ".git"))) || (await fs.exists(join(dir, ".jj")))) {
      root = dir;
      break;
    }
    if (dir === "/") break;
  }
  const dirs = root === undefined ? [cwd] : levels;
  for (const dir of dirs) {
    // Relative to the workspace, or to the repository root for a hit above it.
    const sub = dir === cwd || root === undefined ? "" : dir.slice(root.length).replace(/^\//, "");
    const rel = (p: string) => (sub ? `${sub}/${p}` : p);
    for (const f of FOLDERS) {
      for (const [name, adds, kind] of FILES) {
        const p = join(join(dir, f), name);
        if (
          kind === "dir"
            ? (await fs.isDir(p)) || (await fs.isLink(p))
            : (await fs.exists(p)) && !(await fs.isDir(p))
        ) {
          return { path: rel(`${f}/${name}`), adds };
        }
      }
    }
    if (await fs.exists(join(dir, ENV_FILE.path))) {
      return { path: rel(ENV_FILE.path), adds: ENV_FILE.adds };
    }
  }
  return undefined;
}

export const agyCustomizationMessage = (c: AgyCustomization) =>
  `Antigravity won't start: the workspace has ${c.path}, which would add ${c.adds} Brownie doesn't control. Remove it, then Restart.`;
