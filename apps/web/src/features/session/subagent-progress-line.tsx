import type { SubagentProgress } from "@brownie/shared";
import { memo } from "react";
import { visibleControls } from "@/components/untrusted-text";
import { formatTarget } from "./activity";
import { toolPhrase } from "./activity-line";
import { formatTokens } from "./format";
import type { ToolRow } from "./rows";
import { useSampled } from "./use-sampled";

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "4 tool calls · 23k tokens · Reading `x`" ("4 tool calls · Running `x`" with no tokens): counters first, tabular, never a ticking timer, updated
 *  at most twice a second (U3 §12). Memoized on its progress entry, so another card's frame skips it. */
export const SubagentProgressLine = memo(function SubagentProgressLine({
  progress,
  tool,
}: {
  progress: Pick<SubagentProgress, "toolUses" | "tokens" | "lastTool">;
  /** The newest nested call, when the transcript has one: its target beats `lastTool`'s bare name. */
  tool?: ToolRow | undefined;
}) {
  // No token figure from the harness (Antigravity): the line drops the unit, never "0 tokens".
  const calls = plural(progress.toolUses, "tool call", "tool calls");
  const counters =
    progress.tokens === undefined ? calls : `${calls} · ${formatTokens(progress.tokens)} tokens`;
  const name = tool?.call.name ?? progress.lastTool;
  const phrase =
    name === undefined
      ? undefined
      : toolPhrase(tool?.call.args.op, name, tool ? formatTarget(tool.call.args) : undefined);
  const text = useSampled(
    phrase
      ? `${counters}\u0000${phrase.verb ?? ""}\u0000${visibleControls(phrase.code)}`
      : counters,
  );
  const [count, verb, code] = text.split("\u0000");
  return (
    <p
      data-subagent-live
      aria-hidden="true"
      className="flex min-w-0 text-[0.8125rem] leading-[1.125rem] text-muted-foreground"
    >
      <span className="shrink-0 whitespace-pre tabular-nums">{count}</span>
      {code !== undefined && (
        <span className="min-w-0 truncate whitespace-pre">
          {" · "}
          {verb ? `${verb} ` : ""}
          <span dir="ltr" className="font-mono [unicode-bidi:isolate]">
            {code}
          </span>
        </span>
      )}
    </p>
  );
});
