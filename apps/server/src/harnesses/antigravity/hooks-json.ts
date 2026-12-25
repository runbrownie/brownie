const EVENTS_WITH_MATCHER = ["PreToolUse", "PostToolUse"] as const;
const EVENTS = ["SessionStart", "PreInvocation", "PostInvocation", "Stop"] as const;

/**
 * `<gemini dir>/config/hooks.json` (spec §5.1): one hook named `brownie` that runs `bwn hook antigravity` on the six
 * events agy emits. The tool events take a `*` matcher.
 */
export function agyHooksJson(bwnPath: string): string {
  const cmd = { type: "command", command: `${bwnPath} hook antigravity` };
  const brownie: Record<string, unknown[]> = {};
  for (const e of EVENTS) brownie[e] = [cmd];
  for (const e of EVENTS_WITH_MATCHER) brownie[e] = [{ matcher: "*", hooks: [cmd] }];
  return `${JSON.stringify({ brownie })}\n`;
}
