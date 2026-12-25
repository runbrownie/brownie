import type { HarnessEvent } from "@brownie/shared";
import type { AcpRefusal } from "../acp/profile.ts";
import type { RpcError } from "../jsonrpc.ts";

type ErrorEvent = Extract<HarnessEvent, { type: "error" }>;

/** Keys and key-bearing URLs never reach an event: `AIza…` keys and `key=` query values. */
export function scrubAgyText(text: string): string {
  return text.replace(/AIza[0-9A-Za-z_-]+/g, "AIza…").replace(/key=[^&\s]+/g, "key=…");
}

/** "resets in 2h3m", "resets in 1h 2m 3s", "resets in 45s" → seconds; undefined when absent. */
function resetSeconds(text: string): number | undefined {
  const m = /resets? in\s+((?:\d+\s*[hms]\s*)+)/i.exec(text);
  if (!m?.[1]) return undefined;
  let total = 0;
  for (const part of m[1].matchAll(/(\d+)\s*([hms])/gi)) {
    const n = Number(part[1]);
    const unit = part[2]?.toLowerCase();
    total += unit === "h" ? n * 3600 : unit === "m" ? n * 60 : n;
  }
  return total > 0 ? total : undefined;
}

const RATE_LIMIT = /RESOURCE_EXHAUSTED|\b(?:code|error|status)\s*:?\s*429\b|\b429\b/i;
const OUT_OF_QUOTA =
  /\b402\b|credits? (?:are |is )?(?:depleted|exhausted)|credits? balance (?:is )?too low|individual quota (?:reached|exceeded)|out of credits/i;
const SIGN_IN =
  /Authentication required|VALIDATION_REQUIRED|verification required|do not have a valid license/i;
const KEY_REJECTED = /API_KEY_INVALID|API key not valid/i;

/**
 * The prompt's final text → a refusal (spec §6). Only a turn with no usage, or text that starts with `⚠`, can be one;
 * a normal answer that happens to say "429" is not. The `fix` is the server's call (`classifyCredentialError`).
 */
export function classifyAgyFinal(text: string, hadUsage: boolean): AcpRefusal | undefined {
  const body = text.replace(/^\n+/, "");
  const warned = body.startsWith("⚠");
  if (hadUsage && !warned) return undefined;
  if (!warned && !hadUsage && body.trim() === "") return undefined;
  const clean = scrubAgyText(body.replace(/^⚠\s*/, "").trim());
  if (
    !warned &&
    !RATE_LIMIT.test(clean) &&
    !OUT_OF_QUOTA.test(clean) &&
    !SIGN_IN.test(clean) &&
    !KEY_REJECTED.test(clean)
  )
    return undefined;
  if (KEY_REJECTED.test(clean))
    return {
      type: "error",
      source: "api",
      code: "agy_key_rejected",
      fix: "credentials",
      message: clean,
    };
  if (SIGN_IN.test(clean))
    return {
      type: "error",
      source: "api",
      code: "agy_sign_in",
      fix: "credentials",
      message: clean,
    };
  if (OUT_OF_QUOTA.test(clean))
    return {
      type: "error",
      source: "api",
      code: "agy_out_of_quota",
      fix: "credentials",
      message: clean,
    };
  if (RATE_LIMIT.test(clean)) {
    const secs = resetSeconds(clean);
    // No reset time → 0, which the server treats as "unknown" and pauses inexactly (30 minutes).
    const resetsAt = secs === undefined ? 0 : Math.floor(Date.now() / 1000) + secs;
    return { type: "rate_limited", status: "rejected", resetsAt, rateLimitType: "quota" };
  }
  return { type: "error", source: "api", message: clean };
}

/** A failed tool call's text → a denial by the user's own deny rule. */
export function classifyAgyToolFailure(
  text: string,
): { reasonType: "deny_rule"; reason: string } | undefined {
  if (!text.includes("Matches user-configured deny rule.")) return undefined;
  return { reasonType: "deny_rule", reason: scrubAgyText(text).slice(0, 500) };
}

/** A session call's JSON-RPC error → its `error` event; the codes `resume_*` feed the server's `isResumeUnrecoverable`. */
export function classifyAgyRpcError(err: RpcError, during: "new" | "resume" | "fork"): ErrorEvent {
  const source = during === "resume" ? "resume" : "spawn";
  const message = scrubAgyText(err.message);
  if (err.code === -32000)
    return { type: "error", source, code: "agy_sign_in", fix: "credentials", message };
  if (during === "resume" && err.code === -32002)
    return { type: "error", source, code: "resume_missing", message };
  if (during === "resume" && err.code === -32603 && /Failed to read session/i.test(err.message))
    return { type: "error", source, code: "resume_unreadable", message };
  return { type: "error", source, code: `agy_rpc_${err.code}`, message };
}
