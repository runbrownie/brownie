import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { isAccountId } from "./accounts";

export const UNUSABLE_LOGIN = "The sign-in didn't produce a usable login. Try again.";

const MAX_BYTES = 64 * 1024;

const token = z.string().min(1);

// `auth_mode` is deliberately not asserted to a literal: the ChatGPT value is
// unverified (spec section 14 lists this flow as untested).
const authSchema = z
  .object({
    OPENAI_API_KEY: z.null().optional(),
    tokens: z
      .object({
        account_id: z.string().refine(isAccountId),
        id_token: token.optional(),
        access_token: token.optional(),
        refresh_token: token.optional(),
      })
      .refine((t) => Boolean(t.id_token || t.access_token || t.refresh_token)),
  })
  .passthrough();

export type AuthReadResult = { ok: true; accountId: string; bytes: Buffer } | { ok: false };

/** Checks the bytes of a Codex `auth.json` (its size and shape). Every failure is `{ ok: false }`, with no detail. */
export function checkAuthBytes(bytes: Buffer): AuthReadResult {
  if (bytes.length > MAX_BYTES) return { ok: false };
  try {
    const parsed = authSchema.safeParse(JSON.parse(bytes.toString("utf8")));
    if (!parsed.success) return { ok: false };
    return { ok: true, accountId: parsed.data.tokens.account_id, bytes };
  } catch {
    return { ok: false };
  }
}

/**
 * Reads a Codex `auth.json` back without following links. Every failure is
 * `{ ok: false }`; no error text or file content ever leaves this function.
 * `file` must already be realpath-resolved (the login dir is realpath'd when
 * the server builds `CodexDeviceLogin`, apps/server/src/app.ts).
 */
export async function readAuthFile(file: string, owner: { uid: number }): Promise<AuthReadResult> {
  try {
    const abs = path.resolve(file);
    // Refuse a link at any component, ancestors included.
    const parts = abs.split(path.sep).filter(Boolean);
    let cur: string = path.sep;
    for (const part of parts) {
      cur = path.join(cur, part);
      if ((await lstat(cur)).isSymbolicLink()) return { ok: false };
    }
    const fh = await open(abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = await fh.stat();
      if (!st.isFile() || st.nlink !== 1 || st.uid !== owner.uid) return { ok: false };
      if ((st.mode & 0o777) !== 0o600 || st.size > MAX_BYTES) return { ok: false };
      const buf = Buffer.alloc(MAX_BYTES + 1);
      let len = 0;
      while (len < buf.length) {
        const { bytesRead } = await fh.read(buf, len, buf.length - len, len);
        if (bytesRead === 0) break;
        len += bytesRead;
      }
      if (len > MAX_BYTES) return { ok: false };
      return checkAuthBytes(Buffer.from(buf.subarray(0, len)));
    } finally {
      await fh.close().catch(() => undefined);
    }
  } catch {
    return { ok: false };
  }
}
