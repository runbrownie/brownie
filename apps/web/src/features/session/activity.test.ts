import type { Op, ToolArgs } from "@brownie/shared";
import { expect, test } from "vitest";
import { toolCallEv } from "@/test/session-fixtures";
import { activityKey, deriveActivity, formatTarget } from "./activity";
import type { SubagentRow, ToolRow } from "./rows";

let n = 0;
const tool = (name: string, input: unknown, args: ToolArgs): ToolRow => {
  n++;
  return {
    kind: "tool",
    seq: n,
    at: "2026-11-21T10:00:00.000Z",
    call: toolCallEv({ type: "tool_call", callId: `tu-${n}`, name, input, args }),
    state: "running",
    children: [],
    key: `${n}`,
  };
};
const bash = (command: string, description?: string) =>
  tool("Bash", description === undefined ? { command } : { command, description }, {
    op: "shell",
    command,
    ...(description === undefined ? {} : { description }),
  });
const agentRow = (description: string): SubagentRow => {
  const { kind: _, ...rest } = tool(
    "Agent",
    { description, prompt: "…" },
    { op: "subagent", description, prompt: "…" },
  );
  return { ...rest, kind: "subagent", state: "running", async: false };
};

test("priority: subagents, then the newest open tool, then working", () => {
  expect(
    deriveActivity(
      { openSubagents: [agentRow("Draft the request")], newestOpenTool: bash("pnpm test") },
      undefined,
    ),
  ).toEqual({ kind: "subagent", target: "Draft the request" });
  const a1 = agentRow("One");
  const a2 = agentRow("Two");
  const a3 = agentRow("Three");
  expect(deriveActivity({ openSubagents: [a1, a2, a3] }, undefined)).toEqual({
    kind: "subagents",
    target: "Three",
    more: 2,
  });
  expect(
    deriveActivity(
      { openSubagents: [], newestOpenTool: bash("pnpm test", "Run the tests") },
      undefined,
    ),
  ).toEqual({ kind: "tool", op: "shell", tool: "Bash", target: "Run the tests", prose: true });
  expect(deriveActivity({ openSubagents: [] }, undefined)).toEqual({ kind: "working" });
  expect(deriveActivity(undefined, undefined)).toEqual({ kind: "working" });
});

test("live inputs outrank rows (PR4 shape); thinking, then live text, then working", () => {
  const open = { openSubagents: [agentRow("Draft")], newestOpenTool: bash("ls") };
  expect(
    deriveActivity(open, {
      toolInput: { op: "edit", name: "Write", target: "src/app.ts" },
      texts: [],
    }),
  ).toEqual({ kind: "tool_input", op: "edit", tool: "Write", target: "app.ts" });
  expect(deriveActivity(undefined, { thinking: { tokens: 10 }, texts: ["x"] })).toEqual({
    kind: "thinking",
  });
  expect(deriveActivity(undefined, { thinking: { tokens: 0 }, texts: [] }).kind).toBe("thinking");
  expect(deriveActivity(undefined, { texts: ["x"] })).toEqual({ kind: "text" });
  expect(deriveActivity(undefined, { texts: [] })).toEqual({ kind: "working" });
});

test("formatTarget: an empty or blank shell description falls through to the command", () => {
  expect(formatTarget({ op: "shell", command: "pnpm test", description: "" })).toBe("pnpm test");
  expect(formatTarget({ op: "shell", command: "pnpm test", description: "  \n" })).toBe(
    "pnpm test",
  );
});

test("formatTarget: a shell description else the command's first line; files by name; patterns; web; MCP", () => {
  expect(formatTarget({ op: "shell", command: "pnpm test\n--watch" })).toBe("pnpm test");
  expect(formatTarget({ op: "shell", command: "ls", description: "List files" })).toBe(
    "List files",
  );
  expect(formatTarget({ op: "read", path: "/w/src/retry.ts" })).toBe("retry.ts");
  expect(formatTarget({ op: "edit", files: [{ path: "src/a.ts", change: "update" }] })).toBe(
    "a.ts",
  );
  expect(formatTarget({ op: "edit", files: [{ path: "b.md", change: "create" }] })).toBe("b.md");
  expect(formatTarget({ op: "search", mode: "content", pattern: "TODO\\(" })).toBe("TODO\\(");
  expect(formatTarget({ op: "search", mode: "files", pattern: "**/*.ts" })).toBe("**/*.ts");
  expect(
    formatTarget({ op: "mcp", server: "github", tool: "create_pull_request", arguments: {} }),
  ).toBe("github · create_pull_request");
  expect(formatTarget({ op: "web", url: "https://x" })).toBe("https://x");
  expect(formatTarget({ op: "web", query: "vitest", url: "https://x" })).toBe("vitest");
  expect(formatTarget({ op: "other" })).toBeUndefined();
  expect(formatTarget({ op: "edit", files: [] })).toBeUndefined();
});

const uncertainRow = (description: string): SubagentRow => ({
  ...agentRow(description),
  child: { uncertain: true },
});

test("the line never names a subagent the card holds back", () => {
  const secret = "SecretRole";
  expect(deriveActivity({ openSubagents: [uncertainRow(secret)] }, undefined)).toEqual({
    kind: "subagent",
  });
  expect(
    deriveActivity({ openSubagents: [uncertainRow(secret), uncertainRow("Other")] }, undefined),
  ).toEqual({ kind: "subagents", more: 2 });
  expect(
    deriveActivity({ openSubagents: [agentRow("Named"), uncertainRow(secret)] }, undefined),
  ).toEqual({ kind: "subagents", target: "Named", more: 1 });
  expect(
    deriveActivity(
      { openSubagents: [agentRow("A"), agentRow("B"), uncertainRow(secret)] },
      undefined,
    ),
  ).toEqual({ kind: "subagents", target: "B", more: 2 });
  expect(deriveActivity({ openSubagents: [agentRow("Solo")] }, undefined)).toEqual({
    kind: "subagent",
    target: "Solo",
  });
});

test("activityKey is a primitive per distinct activity", () => {
  expect(activityKey({ kind: "working" })).toBe(activityKey({ kind: "working" }));
  expect(activityKey({ kind: "subagents", target: "a", more: 2 })).not.toBe(
    activityKey({ kind: "subagents", target: "a", more: 3 }),
  );
});

test("a landed MCP call carries its server and tool; a live one only the formatted target", () => {
  const landed = deriveActivity(
    {
      openSubagents: [],
      newestOpenTool: tool(
        "mcp__github__create_pr",
        {},
        { op: "mcp", server: "github", tool: "create_pr", arguments: {} },
      ),
    },
    undefined,
  );
  expect(landed).toMatchObject({
    op: "mcp",
    target: "github · create_pr",
    mcp: { server: "github", tool: "create_pr" },
  });
  const live = deriveActivity(undefined, {
    toolInput: { op: "mcp", name: "mcp__github__create_pr", target: "github · create_pr" },
    texts: [],
  });
  expect(live).toEqual({
    kind: "tool_input",
    op: "mcp",
    tool: "mcp__github__create_pr",
    target: "github · create_pr",
  });
});

test("live tool input reads through the same short form, so the label doesn't change when the call lands", () => {
  const cases: [Op, string, string, Record<string, string>, ToolArgs][] = [
    [
      "edit",
      "Write",
      "/w/src/app.ts",
      { file_path: "/w/src/app.ts" },
      { op: "edit", files: [{ path: "/w/src/app.ts", change: "create" }] },
    ],
    [
      "shell",
      "Bash",
      "pnpm test\n--watch",
      { command: "pnpm test\n--watch" },
      { op: "shell", command: "pnpm test\n--watch" },
    ],
    [
      "search",
      "Grep",
      "TODO",
      { pattern: "TODO" },
      { op: "search", mode: "files", pattern: "TODO" },
    ],
  ];
  for (const [op, name, target, input, args] of cases) {
    const live = deriveActivity(undefined, { toolInput: { op, name, target }, texts: [] });
    const landed = deriveActivity(
      { openSubagents: [], newestOpenTool: tool(name, input, args) },
      undefined,
    );
    expect(live.target).toBe(landed.target);
    expect(live.kind).toBe("tool_input");
  }
  // No target parsed yet: the tool's name alone.
  expect(
    deriveActivity(undefined, { toolInput: { op: "edit", name: "Write" }, texts: [] }),
  ).toEqual({ kind: "tool_input", op: "edit", tool: "Write" });
});

test("a live edit with the adapter's create hint reads as a create; without it, an update", () => {
  const live = (create?: true) =>
    deriveActivity(undefined, {
      toolInput: { op: "edit", name: "Write", target: "/w/new.ts", ...(create ? { create } : {}) },
      texts: [],
    });
  expect(live(true)).toEqual({
    kind: "tool_input",
    op: "edit",
    tool: "Write",
    target: "new.ts",
    create: true,
  });
  expect(live()).toEqual({ kind: "tool_input", op: "edit", tool: "Write", target: "new.ts" });
  expect(activityKey(live(true))).not.toBe(activityKey(live()));
});

test("a landed create keeps the Writing verb (flagged create); a landed update and a live edit stay Editing", () => {
  const landed = (name: string) =>
    deriveActivity(
      {
        openSubagents: [],
        newestOpenTool: tool(
          name,
          { file_path: "/w/new.ts" },
          {
            op: "edit",
            files: [{ path: "/w/new.ts", change: name === "Write" ? "create" : "update" }],
          },
        ),
      },
      undefined,
    );
  expect(landed("Write")).toEqual({
    kind: "tool",
    op: "edit",
    tool: "Write",
    target: "new.ts",
    create: true,
  });
  expect(landed("Edit")).toEqual({ kind: "tool", op: "edit", tool: "Edit", target: "new.ts" });
  // Live input has no change kind, so a live Write reads Editing until the call lands.
  expect(
    deriveActivity(undefined, {
      toolInput: { op: "edit", name: "Write", target: "/w/new.ts" },
      texts: [],
    }),
  ).toEqual({ kind: "tool_input", op: "edit", tool: "Write", target: "new.ts" });
  expect(activityKey(landed("Write"))).not.toBe(activityKey(landed("Edit")));
});
