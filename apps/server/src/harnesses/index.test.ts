import { beforeEach, expect, test, vi } from "vitest";
import { FakeDriver } from "../agents/testing/fake-driver.ts";
import * as claudeModule from "./claude/index.ts";
import { buildHarnessRegistry } from "./index.ts";

const created: ({ log?: unknown } | undefined)[] = [];
const drivers: unknown[] = [];
vi.mock("@brownie/harness", async (orig) => {
  const real = await orig<typeof import("@brownie/harness")>();
  return {
    ...real,
    createClaudeDriver: (o?: { log?: unknown }) => {
      created.push(o);
      const d = real.createClaudeDriver(o as never);
      drivers.push(d);
      return d;
    },
  };
});

beforeEach(() => {
  created.length = 0;
  drivers.length = 0;
});

const base = () => ({
  bins: {
    claude: { host: "claude", docker: "/usr/local/bin/claude" },
    codex: { host: "codex", docker: "/usr/local/bin/codex" },
    antigravity: { host: "agy", docker: "/usr/local/bin/agy" },
  },
  image: { docker: { imageLabels: async () => ({}) } as never, ref: "img" },
});

test("the real verify driver is separate and has no logger", () => {
  const log = { debug() {}, info() {}, warn() {}, error() {} } as never;
  buildHarnessRegistry({ ...base(), log });
  expect(created).toHaveLength(2);
  expect(created[0]?.log).toBe(log);
  expect(created[1]?.log).toBeUndefined();
});

test("the credential check runs on the second, no-logger driver, not the run driver", async () => {
  const adapter = vi.spyOn(claudeModule, "createClaudeAdapter");
  buildHarnessRegistry({
    ...base(),
    log: { debug() {}, info() {}, warn() {}, error() {} } as never,
  });
  const passed = adapter.mock.calls[0]?.[0];
  expect(passed?.driver).toBe(drivers[0]);
  expect(passed?.verifyDriver).toBe(drivers[1]);
  expect(passed?.verifyDriver).not.toBe(passed?.driver);
  adapter.mockRestore();
});

test("an overridden driver is the adapter's driver and stands in for the verify driver too", () => {
  const fake = new FakeDriver();
  const registry = buildHarnessRegistry({ ...base(), overrides: { claude: { driver: fake } } });
  expect(registry.get("claude").driver).toBe(fake);
  // Only the real run driver was built: no second, real, verify driver beside the injected one.
  expect(created).toHaveLength(1);
});

test("with a driver override the one overridden driver is the adapter's verifyDriver", () => {
  const fake = new FakeDriver();
  const adapter = vi.spyOn(claudeModule, "createClaudeAdapter");
  buildHarnessRegistry({ ...base(), overrides: { claude: { driver: fake } } });
  expect(adapter.mock.calls[0]?.[0].verifyDriver).toBe(fake);
  adapter.mockRestore();
});

test("get of an unregistered id throws", () => {
  const registry = buildHarnessRegistry(base());
  expect(() => registry.get("gemini" as never)).toThrow("No harness adapter for gemini.");
});

test("the registry's antigravity adapter is the real one: it delivers a key and doesn't refuse a start", () => {
  const registry = buildHarnessRegistry(base());
  const a = registry.get("antigravity");
  expect(a.binary).toEqual({
    name: "agy",
    host: "agy",
    docker: "/usr/local/bin/agy",
    imageLabel: "io.brownie.agy.version",
  });
  expect(a.deliverCredential({ kind: "api_key", value: "AIzaFAKE-registry" }).env).toEqual({
    GEMINI_API_KEY: "AIzaFAKE-registry",
  });
  expect(a.instructions.notes).toHaveLength(3);
  expect(a.preStartCommands.length).toBeGreaterThan(0);
  // The real driver needs its gemini dir; the stub refused with "isn't installed" before looking at the spec.
  expect(() => a.driver.start({ env: {} } as never, { transport: () => ({}) as never })).toThrow(
    "BROWNIE_AGY_HOME is missing",
  );
});
