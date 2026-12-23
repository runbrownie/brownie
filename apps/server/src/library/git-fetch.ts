/**
 * Pinned GitHub fetch into a read-only cache (spec §6.2, §6.3). Everything git runs through the
 * hardened `runGit`; the only bound on the download itself is the 180 s operation budget. A fetch is a
 * partial clone (`blob:none`) with a sparse checkout, so only the files of the folders a step needs come down.
 */
import { chmod, lstat, mkdir, readdir, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { checkBranchName } from "@brownie/shared";
import type { DriveClient } from "../drive/client.ts";
import { COMMIT_PATTERN as SHA } from "./common.ts";
import { filesToWrite, readInstall, writeInstall, writeLocalFolder } from "./drive-sync.ts";
import { GitError, runGit } from "./git.ts";

const OPERATION_BUDGET_MS = 180_000;

export interface GitFetchOptions {
  allowFile: boolean;
  signal?: AbortSignal;
  gitBin?: string;
  /** Names the repo in messages, such as `acme/x`. Defaults to the url. */
  label?: string;
  /** The per-operation time budget; tests shorten it. */
  budgetMs?: number;
}

export function repoUrl(base: string, r: { owner: string; repo: string }): string {
  return `${base}/${r.owner}/${r.repo}.git`;
}

/** Joins repo-relative parts with no leading slash; an empty part is skipped. */
export function joinRepoPath(...parts: string[]): string {
  return parts.filter((p) => p !== "").join("/");
}

/** Runs `fn` with one signal that covers the whole operation: its time budget and the caller's. */
async function withBudget<T>(o: GitFetchOptions, fn: (git: GitCall) => Promise<T>): Promise<T> {
  const budgetMs = o.budgetMs ?? OPERATION_BUDGET_MS;
  const budget = AbortSignal.timeout(budgetMs);
  const signal = o.signal ? AbortSignal.any([budget, o.signal]) : budget;
  const start = Date.now();
  // The per-command default (60 s) must not cut a legal download short: the budget is the bound.
  const git: GitCall = (args, cwd) =>
    runGit(args, {
      cwd,
      allowFile: o.allowFile,
      gitBin: o.gitBin,
      signal,
      timeoutMs: Math.max(1, budgetMs - (Date.now() - start)),
    });
  try {
    return await fn(git);
  } catch (e) {
    if (budget.aborted && !o.signal?.aborted && e instanceof GitError) {
      throw new GitError(`git timed out after ${budgetMs / 1000} s.`, e.output);
    }
    throw e;
  }
}

type GitCall = (args: string[], cwd?: string) => Promise<{ stdout: string }>;

/** `ls-remote` tail-matches patterns, so only a line whose ref equals the requested one counts. */
export async function resolveRef(
  url: string,
  branch: string | null,
  o: GitFetchOptions,
): Promise<{ sha: string; branch: string }> {
  return withBudget(o, async (git) => {
    const label = o.label ?? url;
    if (branch === null) {
      const { stdout } = await git(["ls-remote", "--symref", url, "HEAD"]);
      let name: string | undefined;
      let sha: string | undefined;
      for (const line of stdout.split("\n")) {
        const sym = /^ref: refs\/heads\/(\S+)\tHEAD$/.exec(line);
        if (sym) name = sym[1];
        const m = /^([0-9a-f]+)\tHEAD$/.exec(line);
        if (m) sha = m[1];
      }
      if (!name || !checkBranchName(name) || !sha || !SHA.test(sha))
        throw new GitError(`${label} has no default branch.`, "");
      return { sha, branch: name };
    }
    const ref = `refs/heads/${branch}`;
    const { stdout } = await git(["ls-remote", url, ref]);
    for (const line of stdout.split("\n")) {
      const [sha, name] = line.split("\t");
      if (name === ref && sha && SHA.test(sha)) return { sha, branch };
    }
    throw new GitError(`No branch ${branch} in ${label}.`, "");
  });
}

/** The fetched HEAD is not the commit asked for (spec §10.4's form-level "another commit"). */
export class CommitMismatchError extends GitError {
  constructor(message: string) {
    super(message, "");
    this.name = "CommitMismatchError";
  }
}

/**
 * What a checkout holds: the whole subpath (to list the skills in it), or only the picked `skills` of it (to install or
 * compare them). A subpath that is itself one skill is checked out whole either way; an empty subpath with no `skills`
 * is the whole repo.
 */
export type CheckoutScope = { subpath: string; skills?: readonly string[] };

/** The names in a tree listing (`ls-tree -z`), each with its object type (`blob`, `tree`, `commit` for a gitlink). */
function treeEntries(stdout: string): Array<{ name: string; type: string }> {
  return stdout
    .split("\0")
    .filter((l) => l !== "")
    .map((l) => {
      const tab = l.indexOf("\t");
      return { name: l.slice(tab + 1), type: l.slice(0, tab).split(" ")[1] ?? "" };
    });
}

/** A SKILL.md file (a folder or a gitlink of that name isn't one), at `name`'s end. */
const isSkillMd = (e: { name: string; type: string }, name = "SKILL.md") =>
  e.name === name && e.type === "blob";

/** How many paths one `ls-tree` is given, so a folder of countless subfolders stays within argv and output limits. */
const LS_TREE_BATCH = 500;

/** `<sha>:<subpath>`, or the commit itself for the top of the repo. */
const treeOf = (sha: string, subpath: string) => (subpath === "" ? sha : `${sha}:${subpath}`);

/** The tree at the subpath holds a SKILL.md: the subpath is itself the one skill. */
async function subpathIsSkill(git: GitCall, co: string, sha: string, subpath: string) {
  const { stdout } = await git(["ls-tree", "-z", treeOf(sha, subpath)], co);
  return treeEntries(stdout).some((e) => isSkillMd(e));
}

/** The folders a sparse checkout of `scope` holds, or null for the whole repo. */
async function sparseFolders(
  git: GitCall,
  co: string,
  sha: string,
  scope: CheckoutScope,
): Promise<string[] | null> {
  const whole = scope.subpath === "" ? null : [scope.subpath];
  if (scope.skills === undefined) return whole;
  // A subpath git can't list (missing, a file) is checked out as asked, so the caller's subpath check refuses it.
  const one = await subpathIsSkill(git, co, sha, scope.subpath).catch(() => true);
  return one ? whole : scope.skills.map((n) => joinRepoPath(scope.subpath, n));
}

/**
 * Fetches one commit into `into` (made if missing) and checks out what `scope` asks for, failing closed on a mismatch.
 * The fetch brings the commit and its trees; the checkout downloads the contents of the checked-out files only.
 */
export async function fetchCommit(
  url: string,
  sha: string,
  into: string,
  scope: CheckoutScope,
  o: GitFetchOptions,
): Promise<{ committedAt: string; subject: string }> {
  if (!SHA.test(sha)) throw new GitError("git failed: invalid commit.", "");
  return withBudget(o, async (git) => {
    await mkdir(into, { recursive: true });
    await git(["init", "-q"], into);
    // A promisor remote, so the checkout can fetch the contents the partial clone left out.
    await git(["remote", "add", "origin", url], into);
    await git(["config", "remote.origin.promisor", "true"], into);
    await git(["config", "remote.origin.partialclonefilter", "blob:none"], into);
    await git(["fetch", "--filter=blob:none", "--depth", "1", "--no-tags", "origin", sha], into);
    const folders = await sparseFolders(git, into, sha, scope);
    if (folders) {
      // Cone mode takes folders; `./` keeps a name that starts with a dash from reading as an option, and
      // `--skip-checks` lets a name with `*?[]\` through (git escapes it in the pattern).
      await git(
        ["sparse-checkout", "set", "--cone", "--skip-checks", ...folders.map((f) => `./${f}`)],
        into,
      );
    }
    await git(["checkout", "-q", "--detach", "FETCH_HEAD"], into);
    const head = (await git(["rev-parse", "HEAD"], into)).stdout.trim();
    if (head !== sha) {
      throw new CommitMismatchError(`${o.label ?? url} didn't return commit ${sha.slice(0, 7)}.`);
    }
    const [committedAt = "", subject = ""] = (
      await git(["log", "-1", "--format=%cI%x00%s"], into)
    ).stdout
      .replace(/\n$/, "")
      .split("\0");
    return { committedAt, subject };
  });
}

/**
 * The folders under `subpath` at `sha` that hold a SKILL.md, read from git's trees (a sparse checkout lacks the others),
 * sorted; none when the subpath is itself one skill.
 */
export async function skillFolders(
  co: string,
  sha: string,
  subpath: string,
  o: Pick<GitFetchOptions, "signal" | "gitBin" | "budgetMs"> = {},
): Promise<string[]> {
  if (!SHA.test(sha)) throw new GitError("git failed: invalid commit.", "");
  return withBudget({ allowFile: false, ...o }, async (git) => {
    const top = treeEntries((await git(["ls-tree", "-z", treeOf(sha, subpath)], co)).stdout);
    if (top.some((e) => isSkillMd(e))) return [];
    const dirs = top.filter((e) => e.type === "tree" && e.name !== ".git").map((e) => e.name);
    const out: string[] = [];
    for (let i = 0; i < dirs.length; i += LS_TREE_BATCH) {
      const batch = dirs.slice(i, i + LS_TREE_BATCH);
      const { stdout } = await git(
        ["ls-tree", "-z", treeOf(sha, subpath), ...batch.map((d) => `./${d}/SKILL.md`)],
        co,
      );
      for (const e of treeEntries(stdout)) {
        const d = e.name.slice(0, -"/SKILL.md".length);
        if (isSkillMd(e, `${d}/SKILL.md`)) out.push(d);
      }
    }
    return out.sort();
  });
}

/**
 * Tree sha of each repo-relative path at `sha` (`<sha>:<path>`, no leading slash), all within one operation budget.
 * Fails closed: an answer that isn't a full object id is an error, never a recorded pin.
 */
export async function treeShas(
  co: string,
  sha: string,
  paths: string[],
  o: Pick<GitFetchOptions, "signal" | "gitBin" | "budgetMs"> = {},
): Promise<Record<string, string>> {
  if (!SHA.test(sha)) throw new GitError("git failed: invalid commit.", "");
  return withBudget({ allowFile: false, ...o }, async (git) => {
    const out: Record<string, string> = {};
    for (const p of paths) {
      const tree = (await git(["rev-parse", `${sha}:${p}`], co)).stdout.trim();
      if (!SHA.test(tree)) throw new GitError(`git returned no tree for ${p}.`, "");
      out[p] = tree;
    }
    return out;
  });
}

const inside = (root: string, p: string) => p === root || p.startsWith(root + path.sep);

/**
 * Writes the picked skills of the subtree at `subpath` (no `.git`) of a checkout to the source's folder on the drive,
 * `<into>/<skill>/…`, then records the commit and the executables beside them. The subpath must stay inside `co`,
 * lexically and by realpath, and may not name `.git`. A subtree that holds a `SKILL.md` is one skill, whatever its
 * name. `keepExisting` adds to what the folder holds (a later pick); without it the folder is replaced.
 */
export async function installSkills(
  drive: DriveClient,
  co: string,
  subpath: string,
  into: string,
  sourceId: string,
  skills: string[],
  commit: string,
  o: { keepExisting?: boolean } = {},
): Promise<void> {
  if (subpath.split(/[\\/]/).some((seg) => seg.toLowerCase() === ".git")) {
    throw new Error("The path must stay inside the repository.");
  }
  const root = path.resolve(co);
  const src = path.resolve(root, subpath);
  if (path.isAbsolute(subpath) || !inside(root, src)) {
    throw new Error("The path must stay inside the repository.");
  }
  const realRoot = await realpath(root);
  const realSrc = await realpath(src);
  if (!inside(realRoot, realSrc)) throw new Error("The path must stay inside the repository.");
  if (!(await lstat(realSrc)).isDirectory()) throw new Error("The path must be a folder.");

  const one = await lstat(path.join(realSrc, "SKILL.md")).then(
    (st) => st.isFile(),
    () => false,
  );
  const from = (n: string) => (one ? realSrc : path.join(realSrc, n));
  // Every skill is checked before the drive is touched: a file too large for it leaves the install as it was.
  for (const n of skills) {
    if (!(await lstat(from(n))).isDirectory()) throw new Error(`${n} is not a folder.`);
    await filesToWrite(from(n), n, true);
  }
  const kept = o.keepExisting ? await readInstall(drive, sourceId) : null;
  const exec: Record<string, string> = { ...(kept?.exec ?? {}) };
  if (!o.keepExisting) await drive.removeFolder(into);
  for (const n of skills) {
    await drive.removeFolder(`${into}/${n}`);
    const r = await writeLocalFolder(drive, from(n), `${into}/${n}`, true);
    for (const [rel, h] of Object.entries(r.exec)) exec[`${n}/${rel}`] = h;
  }
  await writeInstall(drive, sourceId, { commit, exec, one });
}

/** Removes a local tree, making folders writable first. Missing is fine. */
export async function removeTree(dir: string): Promise<void> {
  await makeWritable(dir).catch(() => {});
  await rm(dir, { recursive: true, force: true });
}

async function makeWritable(dir: string): Promise<void> {
  await chmod(dir, 0o755);
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (e.isDirectory()) await makeWritable(path.join(dir, e.name));
  }
}
