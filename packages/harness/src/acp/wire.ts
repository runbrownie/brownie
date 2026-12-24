import { z } from "zod";
import type { AcpToolCall } from "./profile.ts";

/**
 * The ACP `session/update` bodies and the prompt result the driver reads, parsed at the boundary. Lenient: only what
 * the mapper uses is checked, extra fields pass, and a `sessionUpdate` kind it does not know parses as `unknown`.
 */

const toolStatus = z.enum(["pending", "in_progress", "completed", "failed"]);

const toolCallSchema = z.object({
  toolCallId: z.string(),
  name: z.string().optional(),
  kind: z.string().optional(),
  title: z.string().optional(),
  status: toolStatus.optional().catch(undefined),
  rawInput: z.unknown().optional(),
  rawOutput: z.unknown().optional(),
  content: z.array(z.unknown()).optional().catch(undefined),
});

const contentBlock = z.object({ type: z.string(), text: z.string().optional() });

const chunkSchema = z.object({
  content: contentBlock,
  messageId: z.string().nullish(),
});

const usageUpdateSchema = z.object({
  used: z.number(),
  size: z.number(),
  _meta: z.unknown().optional(),
});

const commandsSchema = z.object({
  availableCommands: z.array(
    z.object({
      name: z.string(),
      description: z.string().nullish(),
      input: z.unknown().optional(),
    }),
  ),
});

const planSchema = z.object({
  entries: z.array(
    z.object({
      content: z.string(),
      status: z.enum(["pending", "in_progress", "completed"]).catch("pending"),
    }),
  ),
});

const configOptionsSchema = z.object({ configOptions: z.array(z.unknown()) });

export type AcpAvailableCommand = z.infer<typeof commandsSchema>["availableCommands"][number];

export type AcpPlanEntry = z.infer<typeof planSchema>["entries"][number];

export type AcpUpdate =
  | { sessionUpdate: "agent_message_chunk"; text: string; messageId?: string }
  | { sessionUpdate: "agent_thought_chunk"; text: string; messageId?: string }
  | { sessionUpdate: "user_message_chunk"; text: string; messageId?: string }
  | { sessionUpdate: "tool_call"; call: AcpToolCall }
  | { sessionUpdate: "tool_call_update"; call: AcpToolCall }
  | { sessionUpdate: "usage_update"; used: number; size: number; _meta?: unknown }
  | { sessionUpdate: "available_commands_update"; commands: AcpAvailableCommand[] }
  | { sessionUpdate: "config_option_update"; configOptions: unknown[] }
  | { sessionUpdate: "plan"; entries: AcpPlanEntry[] }
  | { sessionUpdate: string };

const envelopeSchema = z.object({
  sessionId: z.string().optional(),
  update: z.object({ sessionUpdate: z.string() }).loose(),
});

/** A `session/update` notification's params → its sessionId and the update; undefined when it is not shaped like one. */
export function parseSessionUpdate(
  params: unknown,
): { sessionId?: string; update: AcpUpdate } | undefined {
  const env = envelopeSchema.safeParse(params);
  if (!env.success) return undefined;
  const { sessionId, update: raw } = env.data;
  const kind = raw.sessionUpdate;
  const unknown = { sessionId, update: { sessionUpdate: kind } };
  switch (kind) {
    case "agent_message_chunk":
    case "agent_thought_chunk":
    case "user_message_chunk": {
      const c = chunkSchema.safeParse(raw);
      if (!c.success) return unknown;
      return {
        sessionId,
        update: {
          sessionUpdate: kind,
          text: c.data.content.type === "text" ? (c.data.content.text ?? "") : "",
          ...(c.data.messageId ? { messageId: c.data.messageId } : {}),
        },
      };
    }
    case "tool_call":
    case "tool_call_update": {
      const t = toolCallSchema.safeParse(raw);
      if (!t.success) return unknown;
      return { sessionId, update: { sessionUpdate: kind, call: compact(t.data) } };
    }
    case "usage_update": {
      const u = usageUpdateSchema.safeParse(raw);
      if (!u.success) return unknown;
      return {
        sessionId,
        update: {
          sessionUpdate: kind,
          used: u.data.used,
          size: u.data.size,
          ...(u.data._meta === undefined ? {} : { _meta: u.data._meta }),
        },
      };
    }
    case "available_commands_update": {
      const c = commandsSchema.safeParse(raw);
      if (!c.success) return unknown;
      return { sessionId, update: { sessionUpdate: kind, commands: c.data.availableCommands } };
    }
    case "config_option_update": {
      const c = configOptionsSchema.safeParse(raw);
      if (!c.success) return unknown;
      return { sessionId, update: { sessionUpdate: kind, configOptions: c.data.configOptions } };
    }
    case "plan": {
      const p = planSchema.safeParse(raw);
      if (!p.success) return unknown;
      return { sessionId, update: { sessionUpdate: kind, entries: p.data.entries } };
    }
    default:
      return unknown;
  }
}

const compact = (t: z.infer<typeof toolCallSchema>): AcpToolCall => {
  const out: AcpToolCall = { toolCallId: t.toolCallId };
  if (t.name !== undefined) out.name = t.name;
  if (t.kind !== undefined) out.kind = t.kind;
  if (t.title !== undefined) out.title = t.title;
  if (t.status !== undefined) out.status = t.status;
  if (t.rawInput !== undefined) out.rawInput = t.rawInput;
  if (t.rawOutput !== undefined) out.rawOutput = t.rawOutput;
  if (t.content !== undefined) out.content = t.content;
  return out;
};

const promptResultSchema = z.object({
  stopReason: z.string(),
  usage: z.unknown().optional(),
});

/** The `session/prompt` result: why it stopped, and the raw usage if it carried any. */
export function parsePromptResult(
  result: unknown,
): { stopReason: string; usage?: unknown } | undefined {
  const r = promptResultSchema.safeParse(result);
  if (!r.success) return undefined;
  return r.data.usage === undefined
    ? { stopReason: r.data.stopReason }
    : { stopReason: r.data.stopReason, usage: r.data.usage };
}
