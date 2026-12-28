import { tmpdir } from "node:os";
import path from "node:path";
import { createFakeCodex } from "@brownie/harness/testing";
import { expect, onTestFinished, test } from "vitest";
import { FakeDriver } from "../../agents/testing/fake-driver.ts";
import { buildInstructions } from "../../workspace/instructions.ts";
import { createClaudeAdapter } from "../claude/index.ts";
import { buildHarnessRegistry } from "../index.ts";
import type { HarnessAdapter } from "../types.ts";
import { createCodexAdapter } from "./adapter.ts";

const adapter = () =>
  createCodexAdapter({
    bins: { host: "codex", docker: "/usr/local/bin/codex" },
  });

test("a resume is unrecoverable only for a -32600 'no rollout found' resume error", () => {
  const a = adapter();
  const e = (over: object) => ({
    type: "error" as const,
    source: "resume" as const,
    message: "no rollout found for thread id t-1",
    code: "-32600",
    ...over,
  });
  expect(a.isResumeUnrecoverable(e({}))).toBe(true);
  expect(a.isResumeUnrecoverable(e({ code: "-32601" }))).toBe(false);
  expect(a.isResumeUnrecoverable(e({ code: undefined }))).toBe(false);
  expect(a.isResumeUnrecoverable(e({ source: "spawn" }))).toBe(false);
  expect(a.isResumeUnrecoverable(e({ message: "thread busy" }))).toBe(false);
});

/** A fake binary that answers the install probe, removed when the test ends (#249). */
const fakeBin = () => {
  const f = createFakeCodex({ scenario: "reply" });
  onTestFinished(f.cleanup);
  return f.bin;
};

const registry = (codexHost: string, label: string | undefined) =>
  buildHarnessRegistry({
    bins: {
      claude: { host: fakeBin(), docker: "claude" },
      codex: { host: codexHost, docker: "codex" },
      antigravity: { host: path.join(tmpdir(), "no-such-dir", "agy"), docker: "agy" },
    },
    image: {
      docker: {
        imageId: async () => "sha256:x",
        imageLabel: async (_ref, l) => (l === "io.brownie.codex.version" ? label : "2.1.0"),
      },
      ref: "img",
    },
  });

test("Codex is registered, and installed when its binary answers and the image carries its label", async () => {
  const r = registry(fakeBin(), "0.172.0");
  await r.probe();
  expect(r.all().map((a) => a.id)).toEqual(["claude", "codex", "antigravity"]);
  expect(r.installed("codex")).toBe(true);
});

test("Codex isn't installed when BROWNIE_CODEX_BIN is a missing file, or the image lacks the label", async () => {
  const missing = registry(path.join(tmpdir(), "no-such-dir", "codex"), "0.172.0");
  await missing.probe();
  expect(missing.installed("codex")).toBe(false);
  const unlabelled = registry(fakeBin(), undefined);
  await unlabelled.probe();
  expect(unlabelled.installed("codex")).toBe(false);
  expect(unlabelled.installed("claude")).toBe(true);
});

const instructionsFor = (a: HarnessAdapter) =>
  buildInstructions(
    {
      self: { ref: "a1b2c3d4", handle: "dev" },
      displayName: "Dev",
      description: "d",
      persona: null,
      manager: { kind: "human", ref: "h1", handle: "or", name: "Or" },
      workdir: "/w",
      notes: { path: "/w/AGENTS.md" },
      secretNames: [],
      peers: [],
      reports: [],
      humans: [],
      shared: { everyone: "/home/agent/brownie/shared/everyone", projects: [], all: false },
      kind: "persistent",
      spawner: null,
      spawning: false,
      chiefOfStaff: null,
      scheduling: null,
      descriptionWrittenBy: null,
    },
    { label: a.label, caps: a.harnessCapabilities, ...a.instructions },
  );

test("the adapter's instruction lines: Codex gets its notes and no CLAUDE.md line; Claude Code keeps it", () => {
  const codex = instructionsFor(adapter());
  expect(codex).toContain(
    "- Some commands are blocked by policy; if you need one, ask your manager.",
  );
  expect(codex).toContain(
    "- No one can answer here. Use send_message to ask your manager, or decide yourself.",
  );
  expect(codex).not.toContain("CLAUDE.md");
  const claude = instructionsFor(
    createClaudeAdapter({
      bins: { host: "claude", docker: "claude" },
      driver: new FakeDriver(),
      verifyDriver: new FakeDriver(),
    }),
  );
  expect(claude).toContain("A CLAUDE.md you create there is not loaded.");
  expect(claude).not.toContain("blocked by policy");
});

test("Configure's refusals match the start's: a granted secret's MCP reference is no error", () => {
  const own = { kind: "own" } as const;
  const mcpServers = [
    // biome-ignore lint/suspicious/noTemplateCurlyInString: intentional ${VAR} literal in a test fixture, not a template
    { key: "gh", value: { command: "gh-mcp", env: { GITHUB_TOKEN: "${GH_TOKEN}" } }, source: own },
    // biome-ignore lint/suspicious/noTemplateCurlyInString: intentional ${VAR} literal in a test fixture, not a template
    { key: "r", value: { url: "https://r", headers: { A: "x-${GH_TOKEN}" } }, source: own },
    // biome-ignore lint/suspicious/noTemplateCurlyInString: intentional ${VAR} literal in a test fixture, not a template
    { key: "bad", value: { command: "x", env: { FOO: "${BAR}" } }, source: own },
  ].map((e) => ({ ...e, overridden: [] }));
  const env = [
    { key: "GH_TOKEN", value: { kind: "secret", key: "gh" }, source: own, overridden: [] },
  ];
  expect(
    adapter().configIssues?.({ mcpServers, env } as unknown as Parameters<
      NonNullable<HarnessAdapter["configIssues"]>
    >[0]),
  ).toEqual([
    {
      severity: "error",
      file: "mcp.json",
      message: "MCP server bad in the agent's own mcp.json uses a header Codex can't express.",
    },
  ]);
});
