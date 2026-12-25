import type { AcpProfile } from "./profile.ts";
import { noTracker } from "./profile.ts";

/** A small profile for tests of the generic driver: child call ids are `<child>:<local>`, and `DENIED` marks a denial. */
export const testProfile: AcpProfile = {
  harness: "antigravity",
  label: "Test agent",
  args: () => ["acp"],
  forkMeta: (messageId) => ({ forkAfter: messageId }),
  configOptions: () => [],
  splitCallId: (id) => {
    const at = id.indexOf(":");
    return at === -1 ? undefined : { child: id.slice(0, at), local: id.slice(at + 1) };
  },
  toolArgs: (call) => ({ op: "shell", command: call.name ?? call.toolCallId }),
  classifyFinal: () => undefined,
  usageMeta: (u) => {
    const m = u._meta as { test?: { usage?: Record<string, number> } } | undefined;
    const t = m?.test?.usage;
    if (!t) return undefined;
    return {
      inputTokens: t.input ?? 0,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      outputTokens: t.output ?? 0,
      thoughtTokens: 0,
    };
  },
  classifyToolFailure: (text) =>
    text.includes("DENIED") ? { reasonType: "policy", reason: text } : undefined,
  classifyRpcError: (err, during) => ({
    type: "error",
    source: during === "resume" ? "resume" : "spawn",
    message: err.message,
  }),
  createTracker: noTracker,
  commands: [],
};
