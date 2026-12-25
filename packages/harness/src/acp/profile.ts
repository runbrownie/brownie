import type {
  Command,
  HarnessEvent,
  HarnessHookPayload,
  HarnessId,
  ToolArgs,
} from "@brownie/shared";
import type { RpcError } from "../jsonrpc.ts";
import type { LiveEventBody } from "../live.ts";
import type { AgentRuntimeSpec } from "../types.ts";

export type AcpToolCall = {
  toolCallId: string;
  name?: string;
  kind?: string;
  title?: string;
  status?: "pending" | "in_progress" | "completed" | "failed";
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: unknown[];
};
export type AcpMcpServer =
  | { name: string; command: string; args: string[]; env: { name: string; value: string }[] }
  | { type: "http"; name: string; url: string; headers: { name: string; value: string }[] };
export type AcpRefusal =
  | Extract<HarnessEvent, { type: "error" }>
  | Extract<HarnessEvent, { type: "rate_limited" }>;

export type AcpUsage = {
  inputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  model?: string;
};

/** A harness's background and Waiting rules. The generic default (`noTracker`) emits nothing and never holds a wait. */
export interface AcpTracker {
  /** Every tool_call / tool_call_update, after its own event; returns events to emit after it. */
  onTool(call: AcpToolCall, parentCallId: string | undefined): HarnessEvent[];
  /** A hook from `HarnessProcess.hook`. `ownStop`: the session's own agent stopped (a `Stop` whose `conversationId` is the root's, not a child's). `live`: never-persisted progress (a subagent card's counters). */
  onHook(p: HarnessHookPayload): {
    events: HarnessEvent[];
    live?: LiveEventBody[];
    ownStop: boolean;
  };
  /** Whether open tasks hold agy's prompt open (shells, timers, subagents; not daemons), and the `waiting` event to emit after the turn ends (none for shells alone). */
  waitState(): { holds: boolean; event?: Extract<HarnessEvent, { type: "waiting" }> };
  /** What woke a self-started turn: "background_task" or "cron" (spec §4), from the last finished task; goes to `turn_end.originKind`. Read once per self turn: reading it consumes it. */
  wakeOrigin(): string | undefined;
  /** A turn opened: `self` for a self-started one, false for a user prompt (a user turn clears any pending wake origin). */
  turnStarted?(self: boolean): void;
  /** Cancel, close or exit: every open task and cron ends (`stopped`). */
  onStop(): HarnessEvent[];
  /** The subagent card key (`<invokeCallId>/<childConversationId>`, spec §5) a child conversation belongs to, once learned. */
  parentOf(childConversationId: string): string | undefined;
}

export interface AcpProfile {
  harness: HarnessId;
  /** Words in spawn errors: "Could not start Antigravity: …". */
  label: string;
  /** argv after the binary. */
  args(spec: AgentRuntimeSpec): string[];
  /** After `initialize`, before any session call (Antigravity: `authenticate` for an API key). */
  afterInitialize?(
    call: (method: string, params: unknown) => Promise<unknown>,
    spec: AgentRuntimeSpec,
  ): Promise<void>;
  /** `_meta` for session/new, resume and fork; undefined for none. */
  sessionMeta?(spec: AgentRuntimeSpec): Record<string, unknown> | undefined;
  /** The `_meta` that makes session/fork cut after `messageId`. */
  forkMeta(messageId: string): Record<string, unknown>;
  /** `[configId, value]` set after new, resume and fork, in order (model, then thought level). */
  configOptions(spec: AgentRuntimeSpec): [string, string][];
  /** A child's tool-call id → its conversation and local id; undefined for the session's own calls. */
  splitCallId(id: string): { child: string; local: string } | undefined;
  toolArgs(call: AcpToolCall): ToolArgs;
  /** The prompt's final assistant text → a refusal; `hadUsage` is whether the result carried usage. */
  classifyFinal(text: string, hadUsage: boolean): AcpRefusal | undefined;
  /** The turn's usage from a usage_update's `_meta` (Antigravity: `_meta.antigravity.turnUsage`). */
  usageMeta(u: { _meta?: unknown }): AcpUsage | undefined;
  /** A failed tool call's text → a denial (`permission_denied`), if it is one. */
  classifyToolFailure(text: string): { reasonType: string; reason: string } | undefined;
  /** A session call's JSON-RPC error → its `error` event (source `spawn` for new/fork, `resume` for resume). */
  classifyRpcError(
    err: RpcError,
    during: "new" | "resume" | "fork",
  ): Extract<HarnessEvent, { type: "error" }>;
  /** A resume error worth one more `session/resume` in the same process before it counts (Antigravity: -32603). */
  retryResume?(err: RpcError): boolean;
  createTracker(): AcpTracker;
  /** The command list before `available_commands_update` arrives. */
  commands: Command[];
}

const emptyTracker = (): AcpTracker => ({
  onTool: () => [],
  onHook: () => ({ events: [], ownStop: false }),
  waitState: () => ({ holds: false }),
  wakeOrigin: () => undefined,
  onStop: () => [],
  parentOf: () => undefined,
});

export const noTracker: () => AcpTracker = emptyTracker;
