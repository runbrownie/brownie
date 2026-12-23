import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HARNESSES } from "@brownie/shared";
import { expect, test } from "vitest";
import { FakeDriver } from "../agents/testing/fake-driver.ts";
import { createClaudeAdapter } from "./claude/index.ts";
import { createHarnessRegistry } from "./registry.ts";

const adapter = () =>
  createClaudeAdapter({
    bins: { host: "claude", docker: "/usr/local/bin/claude" },
    driver: new FakeDriver(),
    verifyDriver: new FakeDriver(),
  });

test("a test override replaces only the overridden parts of an adapter", async () => {
  const real = adapter();
  const registry = createHarnessRegistry([real], {
    claude: { harnessCapabilities: { ...HARNESSES.claude.capabilities, crons: false } },
  });
  const a = registry.get("claude");
  expect(a.label).toBe("Claude Code");
  expect(a.verifyCredential).toBe(real.verifyCredential);
  expect(a.driver).toBe(real.driver);
  expect(a.harnessCapabilities.crons).toBe(false);
  expect(a.harnessCapabilities.interrupt).toBe(true);
  expect(registry.all()).toEqual([a]);
});

test("the Claude adapter's fixed values", async () => {
  const a = adapter();
  expect(a.binary).toEqual({
    name: "claude",
    host: "claude",
    docker: "/usr/local/bin/claude",
    imageLabel: "io.brownie.claude.version",
  });
  expect(a.contextFile("/w/a/.claude-config")).toBe("/w/a/.claude-config/CLAUDE.md");
  expect(a.deliverCredential({ kind: "api_key", value: "k" })).toMatchObject({
    env: { ANTHROPIC_API_KEY: "k" },
    unset: ["CLAUDE_CODE_OAUTH_TOKEN"],
  });
  expect(a.deliverCredential({ kind: "oauth_token", value: "t" }).env).toEqual({
    CLAUDE_CODE_OAUTH_TOKEN: "t",
  });
  expect(a.efforts()).toEqual(["low", "medium", "high", "xhigh", "max"]);
  // The current family (Claude Code 2.1.356's own list, and the API's `GET /v1/models`, 2026-12-23).
  expect((await a.models()).map((m) => m.id)).toEqual([
    "fable",
    "opus",
    "sonnet",
    "haiku",
    "claude-fable-5-2",
    "claude-opus-5-6",
    "claude-sonnet-5-6",
    "claude-haiku-5-5",
  ]);
});

const dockerWith = (o: {
  id?: string | undefined;
  label?: string | undefined;
  down?: boolean;
}) => ({
  imageId: async () => {
    if (o.down) throw new Error("connect ENOENT /var/run/docker.sock");
    return o.id;
  },
  imageLabel: async () => o.label,
});
const probed = async (hostOk: boolean, docker: ReturnType<typeof dockerWith>) => {
  const r = createHarnessRegistry(
    [adapter()],
    {},
    { docker, image: "img", binaryAnswers: async () => hostOk },
  );
  expect(r.installed("claude")).toBe(false);
  await r.probe();
  return r.installed("claude");
};

test("installed is the host binary answering and the image carrying the label", async () => {
  expect(await probed(true, dockerWith({ id: "sha", label: "2.1.0" }))).toBe(true);
  expect(await probed(true, dockerWith({ id: "sha" }))).toBe(false);
  expect(await probed(false, dockerWith({ id: "sha", label: "2.1.0" }))).toBe(false);
});

test("a missing Docker daemon or an unpulled image leaves the image check unknown, not false", async () => {
  expect(await probed(true, dockerWith({ down: true }))).toBe(true);
  expect(await probed(true, dockerWith({}))).toBe(true);
  expect(await probed(false, dockerWith({ down: true }))).toBe(false);
});

test("a host --version that ignores SIGTERM and sleeps can't hang the boot probe", async () => {
  const dir = mkdtempSync(join(tmpdir(), "harness-probe-"));
  try {
    const bin = join(dir, "claude-stub");
    // exec so the sleep is the process the probe SIGKILLs; nothing is left behind.
    writeFileSync(bin, "#!/bin/sh\ntrap '' TERM\nexec sleep 60\n");
    chmodSync(bin, 0o755);
    const stub = createClaudeAdapter({
      bins: { host: bin, docker: "/usr/local/bin/claude" },
      driver: new FakeDriver(),
      verifyDriver: new FakeDriver(),
    });
    const registry = createHarnessRegistry(
      [stub],
      {},
      { docker: dockerWith({ id: "sha", label: "2.1.0" }), image: "img", hostTimeoutMs: 200 },
    );
    const started = Date.now();
    await expect(registry.probe()).resolves.toBeUndefined();
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(registry.installed("claude")).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 10_000);
