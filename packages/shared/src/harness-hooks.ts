import { z } from "zod";

/**
 * Spec §5.1: the hook payload `bwn hook antigravity` forwards to `POST /api/harness-hooks`, and the route hands to
 * `HarnessProcess.hook`. Only allowlisted, short fields travel; every object strips unknown keys rather than refusing them.
 */
export const AGY_HOOK_EVENTS = [
  "SessionStart",
  "PreToolUse",
  "PostToolUse",
  "PreInvocation",
  "PostInvocation",
  "Stop",
] as const;

const id = z.string().max(200);
const name = z.string().max(100);

const agyHookArgsSchema = z
  .object({
    CommandLine: z.string().max(500),
    Role: z.string().max(200),
    TypeName: name,
    Action: name,
    ConversationIds: z.array(id).max(50),
    DurationSeconds: z.number(),
    CronExpression: z.string().max(100),
    IsDaemon: z.boolean(),
    WaitMsBeforeAsync: z.number(),
    Subagents: z
      .array(
        z
          .object({ Role: z.string().max(200), TypeName: name })
          .partial()
          .strip(),
      )
      .max(20),
  })
  .partial()
  .strip();

export type AgyHookArgs = z.infer<typeof agyHookArgsSchema>;

export const harnessHookPayloadSchema = z
  .object({
    hookEventName: z.enum(AGY_HOOK_EVENTS),
    conversationId: id,
    rootConversationId: id,
    toolCall: z.object({ id, name, args: agyHookArgsSchema.optional() }).strip().optional(),
    error: z.boolean().optional(),
    fullyIdle: z.boolean().optional(),
    terminationReason: z.string().max(100).optional(),
    /** A child's `SessionStart` only: sha256(lastUserInput)[:16]; the text itself never travels (spec §5). */
    promptHash: z
      .string()
      .regex(/^[0-9a-f]{16}$/)
      .optional(),
  })
  .strip()
  .superRefine((p, ctx) => {
    if (
      p.promptHash !== undefined &&
      (p.hookEventName !== "SessionStart" || p.conversationId === p.rootConversationId)
    )
      ctx.addIssue({
        code: "custom",
        path: ["promptHash"],
        message: "promptHash is only for a child's SessionStart",
      });
  });

export type HarnessHookPayload = z.infer<typeof harnessHookPayloadSchema>;
