import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { chmod, mkdir, mkdtemp, open, rm } from "node:fs/promises";
import path from "node:path";
import { type DriveClient, isOutsideFolder } from "../../../drive/client.ts";
import { AGY_TOKEN_FILE, agyAccountFolder, agyAccountTokenFile } from "../../../drive/layout.ts";
import type { DockerClient } from "../../../runtime/docker/client.ts";
import { findExecutable } from "../../../runtime/find-executable.ts";
import { ensurePrivateDir, runtimeDir, writeSecretFile } from "../../../runtime-dir.ts";
import { runThrowaway, THROWAWAY_HOME } from "../../throwaway.ts";
import { isAgyAccountKey } from "./accounts.ts";
import { AGY_LOGIN_ENV, agyBridgeEnv } from "./pty.ts";

// Spec §8, §16 S3, §17: Verify runs `agy login --status` on a private copy of the account's token file, in a throwaway
// container (Docker ready) or a fresh 0700 HOME on the host, and the copy never outlives the call. The token's bytes are
// opaque: compared for equality only, never parsed, logged, put in an error or returned. agy's output (it names the
// email) is never read: only the exit code counts. Log lines carry the account key only.

/**
 * What one check came to: signed in (exit 0), not signed in (any other exit), or no answer (it never ran to an exit).
 * `refused`: the drive refused the account's file, which says nothing about the sign-in.
 */
export type AgyStatus = "ok" | "lost" | "failed" | "refused";

/**
 * One check's verdict and the etag of the token file it is about (the one read, or the one its write-back left; unset:
 * no file). A lost verdict marks the sign-in lost only while the file is still that one (`SignInLost.raise`).
 */
export type AgyStatusResult = { status: AgyStatus; etag?: string };

/** One `agy login --status` on a copy of a token file: its exit code (or a timeout), and the copy as agy left it. */
export type AgyStatusRun = (
  token: Buffer,
) => Promise<{ code: number | null; copy?: Buffer | undefined } | "timeout">;

/** How long one check may take. */
const STATUS_MS = 30_000;
/** A throwaway's time beyond the check's own: the container's start and the copy's way out. */
const THROWAWAY_MARGIN_MS = 30_000;
const KILL_GRACE_MS = 2_000;
/** The most a token file may hold (as the sign-in reads it). */
const MAX_TOKEN_BYTES = 64 * 1024;

type Log = { info(o: object, msg: string): void; warn(o: object, msg: string): void };

/**
 * `(accountKey) => status`: the account's token file is read from the drive, checked on a copy (`run`), and when agy
 * left the copy with other bytes they are written back to the account file in place, under the etag the check read
 * (`ChatgptRefresh.writeBack`'s guard): a 412 means a newer file landed meanwhile (a sign-in again), which is kept.
 * The file is read and written with a token for the account's folder.
 *
 * Live smoke (agy 1.6.4, PR 3): `agy login --status` does not rewrite the token file (mtime, size and inode unchanged),
 * so the write-back is a cheap guard against an agy that starts rotating refresh tokens there, never the common path.
 */
export function agyStatusCheck(o: {
  /** The drive with the admin token. */
  drive: Pick<DriveClient, "within">;
  /** Where agy runs now: a throwaway container when This machine (Docker) is ready, else the host binary. */
  run: () => AgyStatusRun;
  log: Log;
}): (accountKey: string) => Promise<AgyStatusResult> {
  /** A refusal of the account's file, logged; any other error is thrown on. */
  const refused = (accountKey: string, err: unknown): "refused" => {
    if (!isOutsideFolder(err)) throw err;
    o.log.warn({ err, account: accountKey }, "google.account_refused");
    return "refused";
  };
  return async (accountKey) => {
    if (!isAgyAccountKey(accountKey)) return { status: "lost" };
    const file = agyAccountTokenFile(accountKey);
    const drive = o.drive.within([agyAccountFolder(accountKey)]);
    const cur = await drive.read(file).catch((err: unknown) => refused(accountKey, err));
    if (cur === "refused") return { status: cur };
    if (!cur) {
      o.log.info({ account: accountKey }, "google.account_file_missing");
      return { status: "lost" };
    }
    if (cur.body.length === 0) {
      o.log.info({ account: accountKey }, "google.account_file_missing");
      return { status: "lost", etag: cur.etag };
    }
    let etag = cur.etag;
    let r: Awaited<ReturnType<AgyStatusRun>>;
    try {
      r = await o.run()(cur.body);
    } catch {
      // The error is dropped: it may name the copy's path.
      o.log.warn({ account: accountKey, reason: "run_failed" }, "google.status_failed");
      return { status: "failed", etag };
    }
    if (r === "timeout") {
      o.log.warn({ account: accountKey, reason: "timeout" }, "google.status_failed");
      return { status: "failed", etag };
    }
    const copy = r.copy;
    if (copy && copy.length > 0 && copy.length <= MAX_TOKEN_BYTES && !copy.equals(cur.body)) {
      try {
        etag = (await drive.write(file, copy, { ifMatch: cur.etag })).etag;
        o.log.info({ account: accountKey }, "google.written_back");
      } catch (err) {
        if (isOutsideFolder(err)) return { status: refused(accountKey, err), etag };
        if ((err as { code?: string }).code === "stale")
          o.log.info({ account: accountKey }, "google.status_raced");
        else o.log.warn({ account: accountKey }, "google.write_back_failed");
      }
    }
    if (r.code === null) {
      o.log.warn({ account: accountKey, reason: "no_exit" }, "google.status_failed");
      return { status: "failed", etag };
    }
    return { status: r.code === 0 ? "ok" : "lost", etag };
  };
}

/** The copy in a host HOME, never through a link. */
async function readCopy(file: string): Promise<Buffer | undefined> {
  try {
    const fh = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = await fh.stat();
      if (!st.isFile() || st.size > MAX_TOKEN_BYTES) return undefined;
      return await fh.readFile();
    } finally {
      await fh.close();
    }
  } catch {
    return undefined;
  }
}

/**
 * The host binary (`bin`, resolved to its absolute path at each run; none found is a run that throws), when Docker isn't
 * ready: a fresh 0700 HOME under the server's runtime folder (`parent`), the copy
 * written into its gemini dir (0600), `<bin> login --status` with agy's allow-listed env (`agyBridgeEnv`, never the
 * server's) and its output dropped unread. The copy is read once agy has exited, then the HOME is deleted whatever
 * happens.
 */
export function hostAgyStatusRun(o: {
  bin: string;
  /** Where the HOME is made; unset: the server's runtime folder. */
  parent?: string;
  timeoutMs?: number;
  serverEnv?: NodeJS.ProcessEnv;
  spawnFn?: typeof spawn;
}): AgyStatusRun {
  return async (token) => {
    // By its absolute path, found now (#362): never a bare name the child's PATH resolves.
    const serverEnv = o.serverEnv ?? process.env;
    const bin = await findExecutable(o.bin, { pathEnv: serverEnv.PATH });
    if (!bin) throw new Error("agy isn't installed");
    const root = o.parent ? await ensurePrivateDir(o.parent) : await runtimeDir("agy-status");
    const home = await mkdtemp(path.join(root, "agy-status-"));
    try {
      await chmod(home, 0o700);
      const file = path.join(home, ".gemini", AGY_TOKEN_FILE);
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await writeSecretFile(file, token);
      const code = await runToExit(
        (o.spawnFn ?? spawn)(bin, ["login", "--status"], {
          cwd: home,
          env: agyBridgeEnv(serverEnv, home),
          stdio: ["ignore", "ignore", "ignore"],
          detached: true,
        }),
        o.timeoutMs ?? STATUS_MS,
      );
      if (code === "timeout") return "timeout";
      return { code, copy: await readCopy(file) };
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  };
}

/** The child's exit code, or `"timeout"` once `ms` passes (it and its group are killed then). */
function runToExit(
  child: ReturnType<typeof spawn>,
  ms: number,
): Promise<number | null | "timeout"> {
  return new Promise((resolve) => {
    let done = false;
    const kill = (sig: NodeJS.Signals) => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, sig);
      } catch {}
    };
    const timer = setTimeout(() => {
      kill("SIGTERM");
      const hard = setTimeout(() => kill("SIGKILL"), KILL_GRACE_MS);
      hard.unref?.();
      finish("timeout");
    }, ms);
    const finish = (v: number | null | "timeout") => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(v);
    };
    child.once("error", () => finish(null));
    child.once("exit", (code) => finish(code));
  });
}

/**
 * The throwaway's script (`/bin/sh -c SCRIPT sh <agy>`): stdin is the token file in base64 (opaque bytes on one line),
 * decoded into the tmpfs gemini dir; then `agy login --status` with its output dropped, the marker
 * `BWN-STATUS-EXIT <code>`, and the copy as agy left it in base64 after `BWN-COPY `. Programs by absolute path (#362).
 */
export const AGY_STATUS_SCRIPT = [
  "set -u",
  "umask 077",
  `d="$HOME/.gemini/${AGY_TOKEN_FILE.slice(0, AGY_TOKEN_FILE.lastIndexOf("/"))}"`,
  `f="$HOME/.gemini/${AGY_TOKEN_FILE}"`,
  '/usr/bin/mkdir -p "$d"',
  '/usr/bin/base64 -d > "$f" || exit 97',
  "c=0",
  '"$1" login --status </dev/null >/dev/null 2>&1 || c=$?',
  "printf '\\nBWN-STATUS-EXIT %s\\n' \"$c\"",
  "printf 'BWN-COPY '",
  '/usr/bin/base64 -w0 "$f" 2>/dev/null || true',
  "printf '\\n'",
].join("\n");

/** The throwaway's stdout: the exit marker and the copy; a missing marker is no answer. */
export function readStatusOutput(stdout: string): { code: number | null; copy?: Buffer } {
  let code: number | null = null;
  let copy: Buffer | undefined;
  for (const line of stdout.split("\n")) {
    const exit = /^BWN-STATUS-EXIT (\d+)$/.exec(line.trim());
    if (exit) code = Number(exit[1]);
    const c = /^BWN-COPY ([A-Za-z0-9+/=]*)$/.exec(line.trim());
    if (c?.[1]) copy = Buffer.from(c[1], "base64");
  }
  return { code, ...(copy?.length ? { copy } : {}) };
}

/**
 * The base image's agy in a throwaway container (`runThrowaway`: hardened, a tmpfs HOME, no drive, removed after), when
 * This machine (Docker) is ready. The token goes in on stdin and the copy comes back on stdout, both base64, never in
 * env, on a disk or on the drive there.
 */
export function containerAgyStatusRun(o: {
  docker: DockerClient;
  image: string;
  serverId: () => Promise<string>;
  /** agy in the image. */
  bin: string;
  timeoutMs?: number;
  log?: { warn(o: object, msg: string): void };
}): AgyStatusRun {
  return async (token) => {
    const r = await runThrowaway(o.docker, {
      image: o.image,
      serverId: await o.serverId(),
      cmd: ["/bin/sh", "-c", AGY_STATUS_SCRIPT, "sh", o.bin],
      env: [
        `TMPDIR=${THROWAWAY_HOME}`,
        ...Object.entries(AGY_LOGIN_ENV).map(([k, v]) => `${k}=${v}`),
      ],
      stdin: `${token.toString("base64")}\n`,
      timeoutMs: (o.timeoutMs ?? STATUS_MS) + THROWAWAY_MARGIN_MS,
      ...(o.log ? { log: o.log } : {}),
    });
    if (r === "timeout") return "timeout";
    return readStatusOutput(r.stdout);
  };
}
