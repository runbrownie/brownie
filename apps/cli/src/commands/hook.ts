// `bwn hook antigravity`: the command agy's generated `brownie` hook runs (Antigravity spec §5.1). It reads agy's hook
// input from stdin, keeps only the allowlisted short fields, and POSTs them to the agent listener's
// `/api/harness-hooks` with the agent's token. No prompt data travels: `lastUserInput`, `result`, `transcriptPath` and
// every other arg are never read into the payload. It prints `{}` and exits 0 on every path, so agy never blocks on it
// (hooks fail open); nothing else is printed, not even an error.

import { harnessHookPayloadSchema } from "@brownie/shared";
import type { Io } from "../commands.ts";

const MAX_INPUT_BYTES = 256 * 1024;
const TIMEOUT_MS = 3000;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown, max?: number) =>
  typeof v === "string" ? (max === undefined ? v : v.slice(0, max)) : undefined;
const num = (v: unknown) => (typeof v === "number" ? v : undefined);
const bool = (v: unknown) => (typeof v === "boolean" ? v : undefined);

/**
 * Spec §5.1's fixed per-tool allowlist of short args, each cut to the shared schema's limit (`harness-hooks.ts`) so a
 * long value never makes the whole hook fail its parse. A conversation id is never cut (that would name another one):
 * one over the limit is dropped, and the list keeps its first 50.
 */
function pickArgs(a: Obj): Obj {
  return {
    CommandLine: str(a.CommandLine, 500),
    Role: str(a.Role, 200),
    TypeName: str(a.TypeName, 100),
    Action: str(a.Action, 100),
    ConversationIds: Array.isArray(a.ConversationIds)
      ? a.ConversationIds.filter((c) => typeof c === "string" && c.length <= 200).slice(0, 50)
      : undefined,
    DurationSeconds: num(a.DurationSeconds),
    CronExpression: str(a.CronExpression, 100),
    IsDaemon: bool(a.IsDaemon),
    WaitMsBeforeAsync: num(a.WaitMsBeforeAsync),
  };
}

/** Live agy 1.6.4 sends `error` as a string: a non-empty one is `true`, an empty or absent one is omitted. */
function mapError(v: unknown): true | false | undefined {
  if (typeof v === "boolean") return v;
  if (typeof v === "string" && v !== "") return true;
  return undefined;
}

/** Only the allowlisted fields, read one by one: nothing else of the input is ever copied. */
function pick(p: Obj): Obj {
  const tc = isObj(p.toolCall) ? p.toolCall : undefined;
  return {
    hookEventName: p.hookEventName,
    conversationId: p.conversationId,
    rootConversationId: p.rootConversationId,
    ...(tc
      ? {
          toolCall: {
            id: tc.id,
            name: tc.name,
            ...(isObj(tc.args) ? { args: pickArgs(tc.args) } : {}),
          },
        }
      : {}),
    error: mapError(p.error),
    fullyIdle: bool(p.fullyIdle),
    terminationReason: str(p.terminationReason, 100),
  };
}

async function forward(args: string[], io: Io): Promise<void> {
  if (args[0] !== "antigravity") return;
  const rawUrl = io.env.BROWNIE_URL;
  const token = io.env.BROWNIE_AGENT_TOKEN;
  if (!rawUrl || !token) return;
  const text = (await io.stdin?.()) ?? "";
  if (Buffer.byteLength(text, "utf8") > MAX_INPUT_BYTES) return;
  const input: unknown = JSON.parse(text);
  if (!isObj(input)) return;
  const parsed = harnessHookPayloadSchema.safeParse(pick(input));
  if (!parsed.success) return;
  await io.fetch(`${rawUrl.replace(/\/+$/, "")}/api/harness-hooks`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(parsed.data),
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

export async function hook(args: string[], io: Io): Promise<number> {
  try {
    await forward(args, io);
  } catch {
    // Unreachable, refused, timed out or malformed input: the hook fails open.
  }
  io.out("{}");
  return 0;
}
