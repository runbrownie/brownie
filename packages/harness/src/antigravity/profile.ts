import type { Command } from "@brownie/shared";
import { createAcpDriver } from "../acp/driver.ts";
import type { AcpProfile, AcpUsage } from "../acp/profile.ts";
import type { DriverLog } from "../process-support.ts";
import type { HarnessDriver } from "../types.ts";
import { classifyAgyFinal, classifyAgyRpcError, classifyAgyToolFailure } from "./refusals.ts";
import { agyToolArgs, splitAgyCallId } from "./tools.ts";
import { AgyTracker } from "./waiting.ts";

/** The fixed argv for `agy`; the profile appends `--gemini-dir <BROWNIE_AGY_HOME>`. */
export const AGY_ARGS: readonly string[] = ["acp", "--disable-telemetry"];

const builtin = (name: string, description: string): Command => ({
  name,
  description,
  argumentHint: "",
  builtin: true,
});

/** The command list agy 1.6.4 sends right after `session/new` (F§1), used until `available_commands_update` arrives. */
export const AGY_COMMANDS: Command[] = [
  builtin("browser", "Invoke a browser agent for web tasks."),
  builtin(
    "compact",
    "Compact the conversation now (summarize history to free up the context window).",
  ),
  builtin("goal", "Run until the specified goal is completely finished."),
  builtin("grill-me", "Interview me to align on a plan."),
  builtin(
    "learn",
    "Reflect on recent successes or corrections to capture reusable skills or rules.",
  ),
  builtin("plan", "Plan carefully before executing a task."),
  builtin("schedule", "Run an instruction on a recurring schedule or as a one-time timer."),
  builtin(
    "swarm",
    "(Preview & Quota Heavy) Run a swarm: several agents working in parallel on one task, each in its own conversation, collaborating through a shared message board. Use when the work splits into pieces that can be done at the same time, or when a second pair of eyes should check the first pair's work.",
  ),
  builtin("usage", "Show session token usage and account quota"),
];

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

export const agyProfile: AcpProfile = {
  harness: "antigravity",
  label: "Antigravity",
  args: (spec) => {
    const home = spec.env.BROWNIE_AGY_HOME;
    if (!home) throw new Error("BROWNIE_AGY_HOME is missing");
    return [...AGY_ARGS, "--gemini-dir", home];
  },
  afterInitialize: async (call, spec) => {
    if (spec.env.GEMINI_API_KEY) await call("authenticate", { methodId: "gemini-api-key" });
  },
  // The instructions are the gemini dir's AGENTS.md.
  sessionMeta: () => undefined,
  forkMeta: (messageId) => ({ jetbrains: { air: { fork: { messageId } } } }),
  configOptions: (spec) => {
    const out: [string, string][] = [];
    if (spec.model) out.push(["model", spec.model]);
    if (spec.effort) out.push(["thought_level", spec.effort]);
    return out;
  },
  splitCallId: splitAgyCallId,
  toolArgs: agyToolArgs,
  classifyFinal: classifyAgyFinal,
  usageMeta: (u): AcpUsage | undefined => {
    const meta = u._meta as { antigravity?: { turnUsage?: Record<string, unknown> } } | undefined;
    const t = meta?.antigravity?.turnUsage;
    if (!t || typeof t !== "object") return undefined;
    return {
      inputTokens: num(t.inputTokens),
      cachedReadTokens: num(t.cachedReadTokens),
      cachedWriteTokens: num(t.cachedWriteTokens),
      outputTokens: num(t.outputTokens),
      thoughtTokens: num(t.thoughtTokens),
    };
  },
  classifyToolFailure: classifyAgyToolFailure,
  classifyRpcError: classifyAgyRpcError,
  // F§6: "Failed to read session" (-32603) usually works on a second try; spec §6 counts the second failure.
  retryResume: (err) => err.code === -32603,
  createTracker: () => new AgyTracker(),
  commands: AGY_COMMANDS,
};

export function createAgyDriver(d: { log: DriverLog }): HarnessDriver {
  return createAcpDriver(agyProfile, d);
}
