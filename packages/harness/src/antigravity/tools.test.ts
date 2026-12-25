import type { ToolArgs } from "@brownie/shared";
import { describe, expect, test } from "vitest";
import { agyToolArgs, splitAgyCallId } from "./tools.ts";

const call = (name: string, rawInput: unknown) => ({ toolCallId: "call_1", name, rawInput });

const CASES: [string, unknown, ToolArgs][] = [
  [
    "run_command",
    { CommandLine: "ls -la", Cwd: "/work/proj", WaitMsBeforeAsync: 0 },
    { op: "shell", command: "ls -la", background: false },
  ],
  [
    "run_command",
    { CommandLine: "sleep 30", WaitMsBeforeAsync: 500 },
    { op: "shell", command: "sleep 30", background: true },
  ],
  [
    "run_command",
    { CommandLine: "node server.js", IsDaemon: true },
    { op: "shell", command: "node server.js", background: true },
  ],
  ["view_file", { AbsolutePath: "/work/proj/a.ts" }, { op: "read", path: "/work/proj/a.ts" }],
  [
    "view_file_outline",
    { AbsolutePath: "/work/proj/a.ts" },
    { op: "read", path: "/work/proj/a.ts" },
  ],
  [
    "write_to_file",
    { TargetFile: "/work/proj/b.ts", CodeContent: "x" },
    { op: "edit", files: [{ path: "/work/proj/b.ts", change: "update" }] },
  ],
  [
    "replace_file_content",
    { TargetFile: "/work/proj/b.ts" },
    { op: "edit", files: [{ path: "/work/proj/b.ts", change: "update" }] },
  ],
  [
    "multi_replace_file_content",
    { TargetFile: "/work/proj/b.ts" },
    { op: "edit", files: [{ path: "/work/proj/b.ts", change: "update" }] },
  ],
  [
    "grep_search",
    { Query: "foo", SearchPath: "/work/proj" },
    { op: "search", mode: "content", pattern: "foo", path: "/work/proj" },
  ],
  [
    "find_by_name",
    { Pattern: "*.ts", SearchDirectory: "/work/proj" },
    { op: "search", mode: "files", pattern: "*.ts", path: "/work/proj" },
  ],
  [
    "list_dir",
    { DirectoryPath: "/work/proj" },
    { op: "search", mode: "files", path: "/work/proj" },
  ],
  ["read_url_content", { Url: "https://example.com" }, { op: "web", url: "https://example.com" }],
  ["search_web", { query: "vitest" }, { op: "web", query: "vitest" }],
  [
    "invoke_subagent",
    { Subagents: [{ Prompt: "do it", Role: "worker", TypeName: "self" }] },
    { op: "subagent", description: "worker", prompt: "do it" },
  ],
  [
    "invoke_subagent",
    { Subagents: [{ Prompt: "do it", Role: "worker", TypeName: "reviewer" }] },
    { op: "subagent", description: "worker", prompt: "do it", subagentType: "reviewer" },
  ],
  [
    "invoke_subagent",
    {
      Subagents: [
        { Prompt: "a", Role: "r1", TypeName: "self" },
        { Prompt: "b", Role: "r2", TypeName: "self" },
      ],
    },
    { op: "subagent", description: "2 subagents", prompt: "a" },
  ],
  [
    "invoke_subagent",
    { Prompt: "do it", Role: "worker", TypeName: "self" },
    { op: "subagent", description: "worker", prompt: "do it" },
  ],
  [
    "invoke_subagent",
    { Prompt: "do it", Role: "worker", TypeName: "reviewer" },
    { op: "subagent", description: "worker", prompt: "do it", subagentType: "reviewer" },
  ],
  [
    "call_mcp_tool",
    { ServerName: "srv", ToolName: "t", Arguments: { a: 1 } },
    { op: "mcp", server: "srv", tool: "t", arguments: { a: 1 } },
  ],
];

describe("agyToolArgs", () => {
  test.each(CASES)("%s maps %j", (name, rawInput, expected) => {
    expect(agyToolArgs(call(name, rawInput))).toEqual(expected);
  });

  test("an unknown tool is other with its name", () => {
    expect(agyToolArgs(call("frobnicate", {}))).toEqual({ op: "other" });
  });

  test("missing or malformed rawInput degrades without throwing", () => {
    expect(agyToolArgs({ toolCallId: "c", name: "run_command" })).toEqual({
      op: "shell",
      command: "",
      background: false,
    });
    expect(agyToolArgs(call("invoke_subagent", "nope"))).toEqual({ op: "subagent" });
  });
});

describe("splitAgyCallId", () => {
  test("a prefixed child id splits", () => {
    const child = "0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0";
    expect(splitAgyCallId(`${child}:call_abc123`)).toEqual({ child, local: "call_abc123" });
  });

  test("call_123 doesn't split", () => {
    expect(splitAgyCallId("call_123")).toBeUndefined();
  });
});
