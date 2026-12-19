import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/** The server's runtime folder for the browsers' run state: `<os.tmpdir()>/brownie-<uid>/browser-run`. Never the data folder. */
export const browserRunRoot = () =>
  path.join(os.tmpdir(), `brownie-${process.getuid?.() ?? 0}`, "browser-run");

/** One agent's token and proxy.conf, mounted read-only into its browser container at `/run/browser`. */
export const browserRunDir = (root: string, ref: string) => path.join(root, ref);

/** Deletes an agent's run state: no token and no proxy password stays behind a removed browser. */
export const removeRunDir = (runDir: string) => rm(runDir, { recursive: true, force: true });
