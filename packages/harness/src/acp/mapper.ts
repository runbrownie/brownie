import type { Command, HarnessEvent } from "@brownie/shared";
import type { LiveEventBody } from "../live.ts";
import type { AcpProfile, AcpToolCall, AcpTracker, AcpUsage } from "./profile.ts";
import type { AcpUpdate } from "./wire.ts";

export interface AcpMapper {
  /** One `session/update` body. `line` is reserved for ordering by the caller; `sessionId` builds item keys. */
  update(
    u: AcpUpdate,
    line: number,
    sessionId?: string,
  ): { events: HarnessEvent[]; live: LiveEventBody[] };
  /** The open assistant text, at a prompt's resolution. */
  flush(): HarnessEvent[];
  /** `thinking_stop` when thinking is still on (at a turn's end or an exit), else nothing. */
  stopThinking(): LiveEventBody[];
  /** The turn's last assistant message id (its `cutId`); undefined when the turn had none. */
  lastMessageId(): string | undefined;
  /** The turn's final assistant text, for `classifyFinal`. */
  lastText(): string;
  context(): { tokens: number; window: number } | undefined;
  turnUsage(): AcpUsage | undefined;
  commands(): Command[] | undefined;
  resetTurn(): void;
}

type OpenText = { itemKey: string; text: string };

const contentText = (content: unknown[] | undefined, rawOutput: unknown): string => {
  const parts: string[] = [];
  for (const c of content ?? []) {
    if (!c || typeof c !== "object") continue;
    const o = c as { type?: unknown; text?: unknown; content?: unknown };
    if (o.type === "content" && o.content && typeof o.content === "object") {
      const inner = o.content as { type?: unknown; text?: unknown };
      if (inner.type === "text" && typeof inner.text === "string") parts.push(inner.text);
    } else if (o.type === "text" && typeof o.text === "string") parts.push(o.text);
  }
  if (parts.length > 0) return parts.join("\n");
  return typeof rawOutput === "string" ? rawOutput : "";
};

/** An available command's `input` (`{hint}` for free text) → its argument hint. */
const hintOf = (input: unknown): string =>
  input && typeof input === "object" && typeof (input as { hint?: unknown }).hint === "string"
    ? (input as { hint: string }).hint
    : "";

export function createAcpMapper(profile: AcpProfile, tracker: AcpTracker): AcpMapper {
  let open: OpenText | undefined;
  let openMessageId: string | undefined;
  let anonymous = 0;
  let thinking = false;
  let lastMessageId: string | undefined;
  let lastText = "";
  let context: { tokens: number; window: number } | undefined;
  let turnUsage: AcpUsage | undefined;
  let commands: Command[] | undefined;
  /** What a call said when it started, so a later update without a name or input still has them. */
  const known = new Map<string, AcpToolCall>();

  const flush = (): HarnessEvent[] => {
    if (!open) return [];
    const ev: HarnessEvent = { type: "assistant_text", text: open.text, itemKey: open.itemKey };
    open = undefined;
    openMessageId = undefined;
    return [ev];
  };

  const stopThinking = (live: LiveEventBody[]) => {
    if (!thinking) return;
    thinking = false;
    live.push({ type: "thinking_stop" });
  };

  const toolEvents = (
    kind: "tool_call" | "tool_call_update",
    incoming: AcpToolCall,
    sessionId: string,
  ) => {
    const call: AcpToolCall = { ...known.get(incoming.toolCallId), ...incoming };
    known.set(call.toolCallId, call);
    const split = profile.splitCallId(call.toolCallId);
    const parentCallId = split ? tracker.parentOf(split.child) : undefined;
    const parent = parentCallId === undefined ? {} : { parentCallId };
    const out: HarnessEvent[] = [];
    if (kind === "tool_call") {
      out.push({
        type: "tool_call",
        callId: call.toolCallId,
        name: call.name ?? call.title ?? call.kind ?? "tool",
        input: call.rawInput,
        args: profile.toolArgs(call),
        itemKey: `${sessionId}:${call.toolCallId}`,
        ...parent,
      });
    } else if (call.status === "completed" || call.status === "failed") {
      const failed = call.status === "failed";
      const text = contentText(call.content, call.rawOutput);
      out.push({ type: "tool_result", callId: call.toolCallId, isError: failed, text, ...parent });
      const denial = failed ? profile.classifyToolFailure(text) : undefined;
      if (denial) {
        out.push({
          type: "permission_denied",
          callId: call.toolCallId,
          toolName: call.name ?? call.title ?? "tool",
          ...denial,
        });
      }
    }
    out.push(...tracker.onTool(call, parentCallId));
    if (call.status === "completed" || call.status === "failed") known.delete(call.toolCallId);
    return out;
  };

  return {
    update(u, _line, sessionId = "") {
      const events: HarnessEvent[] = [];
      const live: LiveEventBody[] = [];
      if (u.sessionUpdate === "agent_thought_chunk") {
        if (!thinking) {
          thinking = true;
          live.push({ type: "thinking_start" });
        }
        return { events, live };
      }
      if (u.sessionUpdate !== "user_message_chunk") stopThinking(live);
      switch (u.sessionUpdate) {
        case "agent_message_chunk": {
          const c = u as Extract<AcpUpdate, { sessionUpdate: "agent_message_chunk" }>;
          const id = c.messageId ?? openMessageId ?? `anon-${++anonymous}`;
          if (open && openMessageId !== id) events.push(...flush());
          if (!open) {
            open = { itemKey: `${sessionId}:${id}`, text: "" };
            openMessageId = id;
            live.push({ type: "text_start", itemKey: open.itemKey });
          }
          open.text += c.text;
          lastMessageId = id;
          lastText = open.text;
          live.push({ type: "text_delta", itemKey: open.itemKey, text: c.text });
          break;
        }
        case "tool_call":
        case "tool_call_update": {
          const t = u as Extract<AcpUpdate, { sessionUpdate: "tool_call" | "tool_call_update" }>;
          if (t.sessionUpdate === "tool_call") events.push(...flush());
          events.push(...toolEvents(t.sessionUpdate, t.call, sessionId));
          break;
        }
        case "plan": {
          const p = u as Extract<AcpUpdate, { sessionUpdate: "plan" }>;
          events.push({
            type: "plan_updated",
            steps: p.entries.map((e) => ({ text: e.content, status: e.status })),
          });
          break;
        }
        case "usage_update": {
          const x = u as Extract<AcpUpdate, { sessionUpdate: "usage_update" }>;
          context = { tokens: x.used, window: x.size };
          const usage = profile.usageMeta(x);
          if (usage) turnUsage = usage;
          break;
        }
        case "available_commands_update": {
          const x = u as Extract<AcpUpdate, { sessionUpdate: "available_commands_update" }>;
          commands = x.commands.map((c) => ({
            name: c.name,
            description: c.description ?? "",
            argumentHint: hintOf(c.input),
          }));
          break;
        }
        default:
          break;
      }
      return { events, live };
    },
    flush,
    stopThinking() {
      const live: LiveEventBody[] = [];
      stopThinking(live);
      return live;
    },
    lastMessageId: () => lastMessageId,
    lastText: () => lastText,
    context: () => context,
    turnUsage: () => turnUsage,
    commands: () => commands,
    resetTurn() {
      turnUsage = undefined;
      lastMessageId = undefined;
      lastText = "";
      thinking = false;
    },
  };
}
