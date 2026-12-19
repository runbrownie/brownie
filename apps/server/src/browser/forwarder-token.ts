import { randomBytes } from "node:crypto";
import { readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { ensurePrivateDir, writeSecretFile } from "../runtime-dir.ts";

/** The forwarder token's file in `browser-run/`, mounted at `/run/browser/token` (spec §6.3). */
const TOKEN_FILE = "token";

/**
 * Makes an agent's run folder and its parent (0700) when missing and tightens them when they aren't; a link or a
 * folder of another user fails closed (`ensurePrivateDir`).
 */
export async function ensureRunDir(runDir: string): Promise<void> {
  await ensurePrivateDir(path.dirname(runDir));
  await ensurePrivateDir(runDir);
}

/** Replaces `file` with `text` (0600) by a rename: the temp file is new, never a link or a leftover's. */
export async function replaceSecretFile(file: string, text: string): Promise<void> {
  const tmp = `${file}.${process.pid}.tmp`;
  await rm(tmp, { force: true });
  await writeSecretFile(tmp, text);
  await rename(tmp, file);
}

/**
 * Writes a fresh token (32 random bytes, base64url) before a start: a 0600 file replaced by a rename, so the container
 * never reads half a token and an older file's mode never carries over. Never log the result.
 */
export async function writeForwarderToken(runDir: string): Promise<string> {
  await ensureRunDir(runDir);
  const token = randomBytes(32).toString("base64url");
  await replaceSecretFile(path.join(runDir, TOKEN_FILE), token);
  return token;
}

/** The token a running container started with; undefined when there is none. */
export async function readForwarderToken(runDir: string): Promise<string | undefined> {
  try {
    return (await readFile(path.join(runDir, TOKEN_FILE), "utf8")).trim() || undefined;
  } catch {
    return undefined;
  }
}
