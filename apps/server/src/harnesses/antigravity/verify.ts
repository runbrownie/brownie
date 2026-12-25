import { scrubAgyText } from "@brownie/harness";
import type { VerifyResult } from "../types.ts";

const MODELS_URL = "https://generativelanguage.googleapis.com/v1beta/models";
export const GEMINI_KEY_REJECTED = "Google rejected this key.";
export const GEMINI_UNVERIFIED = "Couldn't reach Google. Try again.";

/**
 * Spec §8: a free `GET /v1beta/models?key=…` with the key, 10 s at most. 200 verified, 400/403 rejected, anything
 * else (or a network error) "couldn't verify". The result carries fixed messages only; what reaches the log went
 * through `scrubAgyText`, so neither ever holds the key (it is in the URL, which an error may echo).
 */
export async function verifyGeminiKey(
  key: string,
  fetchFn: typeof fetch = fetch,
  log?: { warn(o: object, msg: string): void },
): Promise<VerifyResult> {
  try {
    const res = await fetchFn(`${MODELS_URL}?key=${encodeURIComponent(key)}`, {
      method: "GET",
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 200) return { ok: true };
    if (res.status === 400 || res.status === 403)
      return { ok: false, kind: "rejected", message: GEMINI_KEY_REJECTED };
    log?.warn({ status: res.status }, "gemini key check: unexpected status");
  } catch (err) {
    const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    log?.warn({ err: scrubAgyText(text) }, "gemini key check failed");
  }
  return { ok: false, kind: "unreachable", message: GEMINI_UNVERIFIED };
}
