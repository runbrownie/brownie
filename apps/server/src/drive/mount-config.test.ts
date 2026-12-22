import { parse } from "smol-toml";
import { expect, test } from "vitest";
import { hostMountPoint, hostTokenFile, mountConfigToml } from "./mount-config.ts";
import { DRIVE_REJECTED_NAMES } from "./names.ts";

test("the mount config rejects the API's names and claims only lock files at once", () => {
  expect(parse(mountConfigToml())).toEqual({
    rejected_names: [...DRIVE_REJECTED_NAMES],
    immediate_claim_names: ["*.lock"],
  });
});

test("a Host workspace mounts at ~/.brownie/drive/<ref>", () => {
  expect(hostMountPoint("ada", "/home/u")).toBe("/home/u/.brownie/drive/ada");
});

test("a Host's token is under the runtime dir, else ~/.brownie/run", () => {
  expect(hostTokenFile("ada", { XDG_RUNTIME_DIR: "/run/user/1" }, "/home/u")).toBe(
    "/run/user/1/brownie/ada.token",
  );
  expect(hostTokenFile("ada", {}, "/home/u")).toBe("/home/u/.brownie/run/ada.token");
});

test("the mount config allows every name the harnesses create", () => {
  const { rejected_names } = parse(mountConfigToml()) as { rejected_names: string[] };
  const globs = rejected_names.map(
    (g) => new RegExp(`^${g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")}$`),
  );
  const refused = (p: string) => p.split("/").filter((s) => globs.some((re) => re.test(s)));
  // What check 1 saw Claude Code and Codex write in their config folders on the drive, and the generated files.
  const created = [
    "/agents/a/.claude-config/projects/-home-agent/3f1c2a9e-0d6b-4b1e-9a51-0c7e2f9d1a11.jsonl",
    "/agents/a/.claude-config/projects/-home-u-brownie-a-agents-a/memory/MEMORY.md",
    "/agents/a/.claude-config/shell-snapshots/snapshot-bash-1766150000000-abc123.sh",
    "/agents/a/.claude-config/todos/3f1c2a9e-agent-3f1c2a9e.json",
    "/agents/a/.claude-config/.claude.json",
    "/agents/a/.claude-config/.claude.json.backup",
    "/agents/a/.claude-config/statsig/statsig.cached.evaluations.abc",
    "/agents/a/.claude-config/CLAUDE.md",
    "/agents/a/.claude-config/settings.json",
    "/agents/a/.claude-config/mcp.json",
    "/agents/a/.claude-config-s1/skills/review",
    "/agents/a/.codex-home/sessions/2026/12/19/rollout-2026-12-19T10-00-00-0199a1b2-c3d4.jsonl",
    "/agents/a/.codex-home/state_5.sqlite",
    "/agents/a/.codex-home/state_5.sqlite-wal",
    "/agents/a/.codex-home/state_5.sqlite-shm",
    "/agents/a/.codex-home/logs_1.sqlite",
    "/agents/a/.codex-home/config.toml",
    "/agents/a/.codex-home/rules/brownie.rules",
    "/agents/a/.codex-home/AGENTS.md",
    "/agents/a/.codex-home/auth.json",
    "/agents/a/.codex-home/skills/.system/plan/SKILL.md",
    "/agents/a/.codex-home/version.json",
    "/agents/a/.codex-home/history.jsonl.lock",
    "/agents/a/AGENTS.md",
  ];
  expect(created.flatMap(refused)).toEqual([]);
  // The patterns do match what they're for, so the check above isn't vacuous.
  expect(refused("/agents/a/.cache/x.swp")).toEqual([".cache", "x.swp"]);
});
