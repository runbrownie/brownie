import { chmodSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const PREFIX = "bwn-vitest-";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** Tests leave read-only folders (the library's GitHub checkouts): make every folder writable, then remove. */
const writable = (dir: string) => {
  chmodSync(dir, 0o700);
  for (const e of readdirSync(dir, { withFileTypes: true }))
    if (e.isDirectory()) writable(path.join(dir, e.name));
};

const remove = (dir: string) => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    writable(dir);
    rmSync(dir, { recursive: true, force: true });
  }
};

/** Every temp file a run makes (tests, fake Claude, git) goes in one folder that the run removes, so the OS
 *  temp dir doesn't keep growing. Workers start after this and inherit TMPDIR. An interrupted run skips the
 *  teardown, so each run also removes the folders of runs whose process is gone. */
export default function setup() {
  // Pin the time zone and locale for every worker of the run: the parity goldens read local times
  // through toLocaleTimeString([]), so they must not depend on the machine. Set before workers start;
  // ICU reads the locale from the environment at process start, so the workers must inherit it.
  process.env.TZ = "UTC";
  process.env.LANG = "en_US.UTF-8";
  process.env.LC_ALL = "en_US.UTF-8";
  const root = tmpdir();
  for (const name of readdirSync(root)) {
    const pid = Number(new RegExp(`^${PREFIX}(\\d+)-`).exec(name)?.[1]);
    if (pid && !alive(pid)) remove(path.join(root, name));
  }
  const dir = mkdtempSync(path.join(root, `${PREFIX}${process.pid}-`));
  process.env.TMPDIR = dir;
  // The server's runtime folder (`runtimeRootPath`) is then `<this run's folder>/brownie-<uid>`: a test app never
  // writes into the user's real `$XDG_RUNTIME_DIR` (the Host `bwn` launcher, sign-in folders, the drive socket).
  delete process.env.XDG_RUNTIME_DIR;
  return () => {
    // #249: a fake Codex's wrapper holds the test env in plaintext, and runs outside this folder (a vitest run from a
    // package directory, without this setup) leave it in the OS temp dir: every test removes its own (`cleanup()`).
    const left = readdirSync(dir).filter((name) => name.startsWith("fake-codex-"));
    remove(dir);
    if (left.length)
      throw new Error(
        `${left.length} fake-codex-* director${left.length === 1 ? "y was" : "ies were"} left behind: call the createFakeCodex result's cleanup() in the test that made it.`,
      );
  };
}
