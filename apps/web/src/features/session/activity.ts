import type { Op, ToolArgs } from "@brownie/shared";
import type { OpenTurnRows, SubagentRow, ToolRow } from "./rows";

/** What the agent is doing now (U3 §5.1): data only; `ActivityLine` formats it. */
export type ActivityKind =
  | "tool_input"
  | "tool"
  | "subagent"
  | "subagents"
  | "thinking"
  | "text"
  | "working"
  | "compacting";
export type Activity = {
  kind: ActivityKind;
  /** What the tool did; the verb and the path styling follow it. */
  op?: Op;
  /** The harness's own name for the tool: the label's fallback when there is no target. */
  tool?: string;
  target?: string;
  more?: number;
  /** The target is the agent's own words (a shell `description`): it reads as prose, with no verb. */
  prose?: true;
  /** An edit that creates its first file: the verb is "Writing", as the Write tool's was. A landed
   *  call knows it from its change kind, a live one from the adapter's create hint. */
  create?: true;
  /** A landed MCP call's server and tool: the row reads them as `McpName`, the server truncating
   *  first. A live call has only its formatted `target`, which reads as it is. */
  mcp?: { server: string; tool: string };
};

/** The live state's parts the activity reads (PR4's `LiveState` satisfies it; PR1 passes nothing). */
export type ActivityLive = {
  /** `target` is the raw file path, command or pattern the adapter parsed early (U3 §11.1). */
  toolInput?: {
    callId?: string;
    op: Op;
    name: string;
    target?: string;
    bytes?: number;
    create?: true;
  };
  thinking?: { tokens: number };
  texts: readonly unknown[];
};

export const WORKING: Activity = { kind: "working" };
/** A compaction is running: it isn't a tool call or a reply, and it can't be interrupted (D5). */
export const COMPACTING: Activity = { kind: "compacting" };

const firstLine = (s: string) => s.split("\n", 1)[0]?.trim() || undefined;
const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1) || undefined;

/** The short target of a tool call, shared by the open tool and the subagent's live line: a shell
 *  call's `description` else the command's first line, a file's name, a search's pattern, a web
 *  query or URL, and an MCP tool's "server · tool". Undefined when the call has none of these. */
export function formatTarget(args: ToolArgs): string | undefined {
  switch (args.op) {
    case "shell":
      return (args.description && firstLine(args.description)) || firstLine(args.command);
    case "read":
      return baseName(args.path);
    case "edit": {
      const p = args.files[0]?.path;
      return p ? baseName(p) : undefined;
    }
    case "search":
      return firstLine(args.pattern ?? "");
    case "web":
      return firstLine(args.query ?? args.url ?? "");
    case "mcp":
      return `${args.server} · ${args.tool}`;
    default:
      return undefined;
  }
}

/** A live tool input's raw target (a path, a command, a pattern, as the adapter scanned it) in the
 *  same short form a landed call gets, so the label doesn't change when the call lands. */
export function formatLiveTarget(op: Op, raw: string): string | undefined {
  return op === "read" || op === "edit"
    ? baseName(raw)
    : op === "shell" || op === "search"
      ? firstLine(raw)
      : raw || undefined;
}

/** A landed edit whose first file is new (`change: "create"`): the Write tool's call, as the edit op. */
export const isCreate = (args: ToolArgs) =>
  args.op === "edit" && args.files[0]?.change === "create";

/** A shell call the agent described: its description already says what it does ("Run the tests"). */
const described = (r: ToolRow) => r.call.args.op === "shell" && !!r.call.args.description?.trim();

/** The card's own name for the subagent, or undefined when the card holds it back (an uncertain
 *  child, D27, names nothing: which call it belongs to isn't known). */
const subagentName = (r: SubagentRow) => {
  if (r.child?.uncertain) return undefined;
  const d = r.call.args.op === "subagent" ? r.call.args.description : undefined;
  return d?.trim() ? firstLine(d) : r.call.name;
};

/** The first that applies: live tool input, open subagents, the newest open tool, thinking, live
 *  text, else "Working" (U3 §5.1). */
export function deriveActivity(
  open: OpenTurnRows | undefined,
  live: ActivityLive | undefined,
): Activity {
  if (live?.toolInput) {
    const { op, name, target: raw, create } = live.toolInput;
    // The raw target through the same short form: the label stays put when the call lands for file
    // and search tools. A shell call is the accepted exception (review m3): live input carries only
    // the command, and the landed call's `description`, when it has one, takes over ("Running
    // `pnpm test`" becomes "Running the tests").
    const target = raw === undefined ? undefined : formatLiveTarget(op, raw);
    const extra = create ? { create: true as const } : {};
    return target === undefined
      ? { kind: "tool_input", op, tool: name, ...extra }
      : { kind: "tool_input", op, tool: name, target, ...extra };
  }
  const subs = open?.openSubagents ?? [];
  const newest = subs.at(-1);
  if (newest) {
    // The line follows the card: an uncertain subagent is never named, only counted.
    const named = subs.findLast((r) => !r.child?.uncertain);
    const target = named && subagentName(named);
    if (subs.length === 1) return target ? { kind: "subagent", target } : { kind: "subagent" };
    return target
      ? { kind: "subagents", target, more: subs.length - 1 }
      : { kind: "subagents", more: subs.length };
  }
  const tool = open?.newestOpenTool;
  if (tool) {
    const { name } = tool.call;
    const op = tool.call.args.op;
    const target = formatTarget(tool.call.args);
    const a = tool.call.args;
    const extra = {
      ...(isCreate(a) ? { create: true as const } : {}),
      ...(a.op === "mcp" ? { mcp: { server: a.server, tool: a.tool } } : {}),
    };
    if (target === undefined) return { kind: "tool", op, tool: name, ...extra };
    return described(tool)
      ? { kind: "tool", op, tool: name, target, prose: true, ...extra }
      : { kind: "tool", op, tool: name, target, ...extra };
  }
  if (live?.thinking) return { kind: "thinking" };
  if (live && live.texts.length > 0) return { kind: "text" };
  return WORKING;
}

/** A primitive per distinct activity, for memo and hold keys. */
export const activityKey = (a: Activity) =>
  `${a.kind}:${a.op ?? ""}:${a.tool ?? ""}:${a.target ?? ""}:${a.more ?? ""}:${a.prose ? "p" : ""}:${a.create ? "c" : ""}`;
