import type { Op } from "@brownie/shared";

/**
 * Token streaming (U3 spec §11.1): what a harness's partial-output stream adds, never persisted
 * and never a `HarnessEvent`. `itemKey` is the reconcile key with the persisted item it becomes
 * (opaque to consumers; a harness picks a scheme where every item of one message shares the
 * `itemKeyPrefix` of its `message_stop`). `line` is the stdout line it came from, for ordering
 * against the persisted events (§11.2).
 */
export type LiveEventBody =
  | { type: "text_start"; itemKey: string }
  | { type: "text_delta"; itemKey: string; text: string }
  | {
      type: "tool_start";
      itemKey: string;
      callId: string;
      op: Op;
      name: string;
      target?: string;
      create?: true;
    }
  | { type: "tool_input"; itemKey: string; bytes: number; target?: string }
  | { type: "thinking_start"; estimatedTokens?: number }
  | { type: "thinking_stop" }
  | {
      type: "subagent_progress";
      callId: string;
      description: string;
      subagentType: string;
      toolUses: number;
      /** Absent when the harness reports none per subagent (Antigravity). */
      tokens?: number;
      durationMs: number;
      lastTool?: string;
    }
  | { type: "message_stop"; itemKeyPrefix: string };

export type LiveEvent = LiveEventBody & { line: number };
