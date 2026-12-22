import { spawn } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { mindmountCacheDir, writeTokenFileSync } from "../runners/isolation/host-shared.ts";
import type { DriveTokens } from "./tokens.ts";

/** How often the token file is rewritten: `DriveTokens.admin` renews its token a minute before it expires. */
const REFRESH_MS = 30_000;

const USAGE = "Usage: pnpm drive-mount [folder] [--write]";

export function parseAdminMountArgs(args: string[], home: string) {
  const folders = args.filter((a) => !a.startsWith("-"));
  if (folders.length > 1 || args.some((a) => a.startsWith("-") && a !== "--write"))
    throw new Error(USAGE);
  return {
    mountPoint: path.resolve(folders[0] ?? path.join(home, "brownie-admin")),
    write: args.includes("--write"),
  };
}

/**
 * `pnpm drive-mount`: the whole drive mounted on this machine with the server's admin token, read-only unless `write`,
 * until `signal` aborts or the mount ends. Returns the mount's exit code. The token is short-lived and kept in an
 * owner-only file that the mount reads again when it changes.
 */
export async function runAdminMount(o: {
  mountPoint: string;
  write: boolean;
  url: string;
  mindmountBin: string;
  tokens: Pick<DriveTokens, "admin">;
  home: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  refreshMs?: number;
}): Promise<number> {
  const runDir = path.join(o.home, ".brownie", "run");
  const tokenFile = path.join(runDir, `admin-mount-${process.pid}.token`);
  const cacheDir = mindmountCacheDir(o.home, o.env.XDG_CACHE_HOME);
  await mkdir(runDir, { recursive: true, mode: 0o700 });
  await mkdir(cacheDir, { recursive: true, mode: 0o700 });
  writeTokenFileSync(tokenFile, await o.tokens.admin());
  const refresh = setInterval(() => {
    void o.tokens.admin().then((t) => writeTokenFileSync(tokenFile, t));
  }, o.refreshMs ?? REFRESH_MS);
  try {
    const child = spawn(
      o.mindmountBin,
      [
        "mount",
        o.mountPoint,
        "--server",
        o.url,
        "--token-file",
        tokenFile,
        "--cache-dir",
        cacheDir,
        ...(o.write ? [] : ["--read-only"]),
      ],
      // Its own process group: a Ctrl-C reaches only this process, which stops the mount once. mindmount takes a second
      // signal as "quit now" and can leave the mount behind.
      { stdio: "inherit", detached: true },
    );
    // SIGTERM is the mount's own clean stop: it flushes and unmounts.
    const stop = () => child.kill("SIGTERM");
    o.signal.addEventListener("abort", stop, { once: true });
    if (o.signal.aborted) stop();
    return await new Promise<number>((resolve, reject) => {
      child.once("error", (e) =>
        reject(
          new Error(
            `Couldn't run ${o.mindmountBin}: ${e.message}. Install mindmount or set BROWNIE_MINDMOUNT_BIN.`,
          ),
        ),
      );
      child.once("exit", (code) => resolve(code ?? (o.signal.aborted ? 0 : 1)));
    });
  } finally {
    clearInterval(refresh);
    await rm(tokenFile, { force: true });
  }
}
