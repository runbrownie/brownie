import type { ToolArgs } from "@brownie/shared";
import type { AcpToolCall } from "../acp/profile.ts";

type Input = Record<string, unknown>;

function asInput(raw: unknown): Input {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Input) : {};
}

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function edit(i: Input): ToolArgs {
  return { op: "edit", files: [{ path: str(i.TargetFile) ?? "", change: "update" }] };
}

function subagent(i: Input): ToolArgs {
  // Live agy 1.6.4 sends one flat `{Prompt, Role, TypeName}`; a `Subagents[]` list is still read.
  const list = Array.isArray(i.Subagents)
    ? i.Subagents.map(asInput)
    : i.Prompt !== undefined || i.Role !== undefined
      ? [i]
      : [];
  const first = list[0];
  if (!first) return { op: "subagent" };
  const type = str(first.TypeName);
  return {
    op: "subagent",
    description: list.length > 1 ? `${list.length} subagents` : str(first.Role),
    prompt: str(first.Prompt),
    ...(type && type !== "self" ? { subagentType: type } : {}),
  };
}

/**
 * Antigravity's tool name and `rawInput` → the neutral `ToolArgs`. `invoke_subagent`, `run_command` and
 * `send_message` names/keys are confirmed by the live smoke (agy 1.6.4); the rest are still from agy's
 * tool docs and unconfirmed.
 */
export function agyToolArgs(call: AcpToolCall): ToolArgs {
  const i = asInput(call.rawInput);
  switch (call.name) {
    case "run_command":
      return {
        op: "shell",
        command: str(i.CommandLine) ?? "",
        background: !!i.WaitMsBeforeAsync || i.IsDaemon === true,
      };
    case "view_file":
    case "view_file_outline":
      return { op: "read", path: str(i.AbsolutePath) ?? "" };
    case "write_to_file":
    case "replace_file_content":
    case "multi_replace_file_content":
      return edit(i);
    case "grep_search":
      return { op: "search", mode: "content", pattern: str(i.Query), path: str(i.SearchPath) };
    case "find_by_name":
      return {
        op: "search",
        mode: "files",
        pattern: str(i.Pattern),
        path: str(i.SearchDirectory),
      };
    case "list_dir":
      return { op: "search", mode: "files", path: str(i.DirectoryPath) };
    case "read_url_content":
      return { op: "web", url: str(i.Url) };
    case "search_web":
      return { op: "web", query: str(i.query) ?? str(i.Query) };
    case "invoke_subagent":
      return subagent(i);
    case "call_mcp_tool":
      return {
        op: "mcp",
        server: str(i.ServerName) ?? "",
        tool: str(i.ToolName) ?? "",
        arguments: i.Arguments,
      };
    default:
      return { op: "other" };
  }
}

const CHILD_ID = /^([0-9a-f-]{36}):(call_.+)$/;

/** A child conversation's call id (`<childConversationId>:call_…`) → its parts; plain ids don't split. */
export function splitAgyCallId(id: string): { child: string; local: string } | undefined {
  const m = CHILD_ID.exec(id);
  return m?.[1] && m[2] ? { child: m[1], local: m[2] } : undefined;
}
