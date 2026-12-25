import { expect, test, vi } from "vitest";
import { FakeTransport } from "../../testing/index.ts";
import type { AgentRuntimeSpec } from "../types.ts";
import { buildClaudeArgs } from "./args.ts";
import { createClaudeDriver } from "./driver.ts";

const spec = (p: Partial<AgentRuntimeSpec> = {}): AgentRuntimeSpec => ({
  agentId: "a",
  ref: "a",
  cwd: "/w",
  env: {},
  bin: "claude",
  harness: { id: "claude", permissionMode: "auto" },
  mounts: [],
  ...p,
});

test("auto mode", () => {
  expect(
    buildClaudeArgs(spec({ model: "haiku", effort: "high" }), { resumeSessionId: "s1" }),
  ).toEqual([
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--setting-sources",
    "user",
    "--strict-mcp-config",
    "--permission-mode",
    "auto",
    "--resume",
    "s1",
    "--model",
    "haiku",
    "--effort",
    "high",
  ]);
  // no resume and no model: only the fixed flags
  expect(buildClaudeArgs(spec(), {})).toEqual([
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--setting-sources",
    "user",
    "--strict-mcp-config",
    "--permission-mode",
    "auto",
  ]);
});

test("Claude is started with user settings only and the strict MCP config", () => {
  const dir = "/home/agent/brownie/agents/a/.claude-config";
  const a = buildClaudeArgs(spec({ env: { CLAUDE_CONFIG_DIR: dir } }), {});
  const at = (flag: string) => a.slice(a.indexOf(flag), a.indexOf(flag) + 2);
  expect(at("--setting-sources")).toEqual(["--setting-sources", "user"]);
  expect(at("--mcp-config")).toEqual(["--mcp-config", `${dir}/mcp.json`]);
  expect(a).toContain("--strict-mcp-config");
  expect(a.filter((x) => x === "--mcp-config")).toHaveLength(1);
});

test("bypass uses --dangerously-skip-permissions and no --permission-mode", () => {
  const a = buildClaudeArgs(spec({ harness: { id: "claude", permissionMode: "bypass" } }), {});
  expect(a).toContain("--dangerously-skip-permissions");
  expect(a).not.toContain("--permission-mode");
  expect(a).toContain("--include-partial-messages");
});

test("a fork start passes --resume <snapshot> --fork-session", () => {
  const a = buildClaudeArgs(spec({ model: "haiku" }), { resumeSessionId: "snap-1", fork: true });
  expect(a.slice(a.indexOf("--resume"))).toEqual([
    "--resume",
    "snap-1",
    "--fork-session",
    "--model",
    "haiku",
  ]);
  // A plain resume never forks.
  expect(buildClaudeArgs(spec(), { resumeSessionId: "s1" })).not.toContain("--fork-session");
  // The driver turns a snapshot fork point into those flags.
  const factory = vi.fn((_s: AgentRuntimeSpec, _args: string[]) => new FakeTransport());
  createClaudeDriver().start(spec(), {
    transport: factory,
    fork: { snapshotId: "snap-2" },
  });
  const args = factory.mock.calls[0]?.[1] ?? [];
  expect(args.slice(args.indexOf("--resume"))).toEqual(["--resume", "snap-2", "--fork-session"]);
  // A Codex fork point isn't Claude's to start.
  expect(() =>
    createClaudeDriver().start(spec(), {
      transport: factory,
      fork: { threadId: "t", lastTurnId: "u" },
    }),
  ).toThrow(/Claude Code forks from a snapshot/);
  // Nor is an ACP one.
  expect(() =>
    createClaudeDriver().start(spec(), {
      transport: factory,
      fork: { sessionId: "s", messageId: "m" },
    }),
  ).toThrow(/Claude Code forks from a snapshot/);
});
