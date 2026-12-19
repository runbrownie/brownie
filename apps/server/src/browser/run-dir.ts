import { rm } from "node:fs/promises";
import path from "node:path";
import { runtimeRootPath } from "../runtime-dir.ts";

/** The folder name of the browsers' run state in the server's runtime folder (`runtimeDir`). */
export const BROWSER_RUN = "browser-run";
/** The server's runtime folder for the browsers' run state: `<runtime root>/browser-run`. Never the data folder. */
export const browserRunRoot = () => path.join(runtimeRootPath(), BROWSER_RUN);

/** One agent's token and proxy.conf, mounted read-only into its browser container at `/run/browser`. */
export const browserRunDir = (root: string, ref: string) => path.join(root, ref);

/** Deletes an agent's run state: no token and no proxy password stays behind a removed browser. */
export const removeRunDir = (runDir: string) => rm(runDir, { recursive: true, force: true });
